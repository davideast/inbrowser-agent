import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type SqliteFs, createSqliteModule } from '../../src/sqlite';
import { readWasmCString } from '../../src/wasm-loader';

const req = createRequire(import.meta.url);
const wasmBuf = fs.readFileSync(req.resolve('node-sqlite3-wasm/dist/node-sqlite3-wasm.wasm'));

class SqliteSyncXhr {
  responseType: '' | 'arraybuffer' = '';
  status = 0;
  statusText = '';
  response: unknown = null;
  open(): void {}
  send(): void {
    const copy = new Uint8Array(wasmBuf.byteLength);
    copy.set(wasmBuf);
    this.response = copy.buffer;
    this.status = 200;
    this.statusText = 'OK';
  }
}

function makeSqlite(cwd = '/') {
  return createSqliteModule({ fs: fs as unknown as SqliteFs, cwd: () => cwd });
}

describe('sqlite and wasm cstring v24 parity regressions', () => {
  let tmpDir = '';

  beforeEach(() => {
    vi.stubGlobal('XMLHttpRequest', SqliteSyncXhr);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-sqlite-'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  });

  it('decodes UTF-8 in readWasmCString, column names, unicode db paths, and backup', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const encoded = new TextEncoder().encode('caf\u00e9 \u2603\0');
    new Uint8Array(mem.buffer).set(encoded, 16);
    expect(readWasmCString(mem, 16, 'fallback')).toBe('caf\u00e9 \u2603');
    // Leading BOM should be preserved, and out-of-range start returns fallback.
    const bom = new TextEncoder().encode('\ufeffhi\0');
    new Uint8Array(mem.buffer).set(bom, 64);
    expect(readWasmCString(mem, 64, 'fallback')).toBe('\ufeffhi');
    expect(readWasmCString(mem, mem.buffer.byteLength + 10, 'fallback')).toBe('fallback');

    const { DatabaseSync, backup } = makeSqlite(tmpDir);
    const dbPath = path.join(tmpDir, 'caf\u00e9.db');
    const db = new DatabaseSync(dbPath);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(db.location()).toBe(dbPath);
    expect(db.location('MAIN')).toBe(dbPath);
    expect(db.prepare('SELECT 1 AS caf\u00e9').get()).toEqual({ 'caf\u00e9': 1 });
    // Embedded BOM in text value survives UTF-8 decode.
    expect(db.prepare('SELECT ? AS v').get('\ufeffdata')).toEqual({ v: '\ufeffdata' });
    db.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1);');
    const bkpPath = path.join(tmpDir, 'b\u00e9.db');
    await backup(db, bkpPath);
    expect(fs.existsSync(bkpPath)).toBe(true);
    expect(fs.readdirSync(tmpDir).some((n) => n.endsWith('.tmp'))).toBe(false);
    db.close();
  });

  it('blocks re-entrant close in authorizer, UDF, and applyChangeset callbacks', () => {
    const { DatabaseSync, constants } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    db.setAuthorizer(() => {
      db.close();
      return constants.SQLITE_OK;
    });
    expect(() => db.prepare('SELECT 1')).toThrowError(
      expect.objectContaining({
        code: 'ERR_INVALID_STATE',
        message: 'database cannot be closed while in a callback',
      }),
    );
    expect(db.isOpen).toBe(true);
    db.setAuthorizer(null);

    db.function('boom', () => {
      db.close();
      return 1;
    });
    expect(() => db.prepare('SELECT boom()').run()).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_STATE' }),
    );
    expect(db.isOpen).toBe(true);

    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY);');
    const sess = db.createSession();
    db.exec('INSERT INTO t VALUES (1);');
    const cs = sess.changeset();
    sess.close();
    db.exec('DELETE FROM t;');
    expect(() =>
      db.applyChangeset(cs, {
        filter: () => {
          db.close();
          return true;
        },
      }),
    ).toThrowError(expect.objectContaining({ code: 'ERR_INVALID_STATE' }));
    expect(db.isOpen).toBe(true);
    expect(db.isTransaction).toBe(false);
    db.close();
  });

  it('skips FTS5 shadow tables in unfiltered sessions so inserts do not trap runtime', () => {
    const { DatabaseSync } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    db.exec(
      'CREATE VIRTUAL TABLE f USING fts5(body); CREATE TABLE real_t(id INTEGER PRIMARY KEY);',
    );
    const sess = db.createSession();
    db.exec("INSERT INTO f VALUES ('hello'); INSERT INTO real_t VALUES (7);");
    expect(sess.changeset().byteLength).toBeGreaterThan(0);
    expect(db.prepare("SELECT body FROM f WHERE f MATCH 'hello'").all()).toEqual([
      { body: 'hello' },
    ]);
    sess.close();
    // Explicit session targeting a shadow table fails cleanly instead of installing unsafe triggers.
    expect(() => db.createSession({ table: 'f_data' })).toThrowError(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
    db.close();
    const db2 = new DatabaseSync(':memory:');
    expect(db2.prepare('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
    db2.close();
  });

  it('truncates SQL at embedded NUL and enforces defensive/authorizer on direct variants', () => {
    const { DatabaseSync, constants } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    db.exec(
      "CREATE TABLE users(id INTEGER PRIMARY KEY, secret TEXT); INSERT INTO users VALUES (1, 'pw'); CREATE TABLE t(x);",
    );
    db.exec('SELECT 1\0; INSERT INTO t VALUES (9)');
    expect(db.prepare('SELECT * FROM t').all()).toEqual([]);

    // Single-quoted identifiers must not bypass defensive writable_schema / sqlite_master guards.
    db.exec("PRAGMA 'writable_schema' = ON");
    expect(() =>
      db.exec(
        "INSERT INTO 'sqlite_master'(type,name,tbl_name,rootpage,sql) VALUES ('table','evil','evil',2,'CREATE TABLE evil(x)')",
      ),
    ).toThrowError(/may not be modified/);

    // FTS5 shadow table cannot be modified via trailing NUL differential.
    db.exec("CREATE VIRTUAL TABLE docs USING fts5(body); INSERT INTO docs VALUES ('a');");
    expect(() => db.exec('DELETE FROM docs_data\0.innocent')).toThrowError(/may not be modified/);

    db.exec("CREATE TABLE pub(secret TEXT); INSERT INTO pub VALUES ('open');");
    db.exec("CREATE TABLE kv(key TEXT, text TEXT); INSERT INTO kv VALUES ('k', 'v');");
    db.exec('CREATE TABLE gen(base INT, secret INT GENERATED ALWAYS AS (base + 1) STORED);');
    db.exec('CREATE VIEW v AS SELECT secret AS pw FROM users;');
    db.exec('CREATE TEMP TRIGGER v AFTER INSERT ON t BEGIN SELECT 1; END;');

    db.setAuthorizer((action, arg1, arg2) => {
      if (action === constants.SQLITE_READ && arg1 === 'users' && arg2 === 'secret') {
        return constants.SQLITE_DENY;
      }
      if (action === constants.SQLITE_READ && arg1 === 'kv' && arg2 === 'key') {
        return constants.SQLITE_DENY;
      }
      if (action === constants.SQLITE_READ && arg1 === 'gen' && arg2 === 'secret') {
        return constants.SQLITE_DENY;
      }
      if (action === constants.SQLITE_UPDATE && arg1 === 'users' && arg2 === 'secret') {
        return constants.SQLITE_DENY;
      }
      if (action === constants.SQLITE_FUNCTION && arg2 === 'upper') {
        return constants.SQLITE_DENY;
      }
      if (action === constants.SQLITE_ATTACH) return constants.SQLITE_DENY;
      return constants.SQLITE_OK;
    });

    const denied = [
      'SELECT secret FROM users\0.other',
      "SELECT secret FROM 'users'",
      'SELECT secret FROM (users)',
      'SELECT (SELECT secret) AS s FROM users',
      'SELECT key, text FROM kv',
      'SELECT secret FROM gen',
      'SELECT main.users.secret FROM pub CROSS JOIN users',
      "UPDATE users NOT INDEXED SET secret = 'x'",
      "UPDATE pub SET secret = 'x' FROM users JOIN (SELECT 1) sub ON users.secret = 'pw'",
      "INSERT INTO users(id, secret) VALUES (1, 'x') ON CONFLICT(id) DO UPDATE SET secret = 'y'",
      'DELETE FROM users RETURNING *',
      'SELECT pw FROM v',
      'SELECT "upper"(\'hi\')',
      "VACUUM INTO ':memory:'",
    ];
    for (const sql of denied) {
      expect(() => db.prepare(sql).run(), sql).toThrowError(
        expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
      );
    }

    // replace/LIKE emit FUNCTION; pragma TVF emits PRAGMA; recursive without keyword emits RECURSIVE.
    const seen: Array<[number, string | null, string | null]> = [];
    db.setAuthorizer((c, a1, a2) => {
      seen.push([c, a1, a2]);
      return constants.SQLITE_OK;
    });
    db.prepare("SELECT replace('ab', 'a', 'c') WHERE 'x' LIKE 'x'").get();
    expect(seen.some((e) => e[0] === constants.SQLITE_FUNCTION && e[2] === 'replace')).toBe(true);
    expect(seen.some((e) => e[0] === constants.SQLITE_FUNCTION && e[2] === 'like')).toBe(true);
    seen.length = 0;
    db.prepare("SELECT * FROM pragma_table_info('users')").all();
    expect(seen.some((e) => e[0] === constants.SQLITE_PRAGMA && e[1] === 'table_info')).toBe(true);
    seen.length = 0;
    db.exec('PRAGMA cache_size = -2000');
    expect(seen.some((e) => e[0] === constants.SQLITE_PRAGMA && e[2] === '-2000')).toBe(true);
    seen.length = 0;
    db.prepare(
      'WITH c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 2) SELECT n FROM c',
    ).all();
    expect(seen.some((e) => e[0] === constants.SQLITE_RECURSIVE)).toBe(true);
    db.close();
  });

  it('handles SQLITE_IGNORE natively for select/function/view/star/update and rejects bad noop sql', () => {
    const { DatabaseSync, constants } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    // Malformed defensive pragma must syntax-error rather than creating an unbounded noop statement.
    expect(() => db.prepare('PRAGMA writable_schema(1) ?999999999')).toThrowError(/syntax error/);

    db.exec(
      "CREATE TABLE t(pub INT, sec TEXT, ign INT, out TEXT); INSERT INTO t VALUES (1, 'pw', 1, 'old');",
    );
    db.exec('CREATE VIEW v AS SELECT sec AS secret FROM t;');

    db.setAuthorizer((c, a1, a2) => {
      if (c === constants.SQLITE_FUNCTION && a2 === 'abs') return constants.SQLITE_IGNORE;
      if (c === constants.SQLITE_READ && a1 === 't' && a2 === 'sec') return constants.SQLITE_IGNORE;
      if (c === constants.SQLITE_UPDATE && a1 === 't' && a2 === 'ign')
        return constants.SQLITE_IGNORE;
      return constants.SQLITE_OK;
    });
    expect(db.prepare('SELECT abs(-5) AS x').get()).toEqual({ x: null });
    expect(db.prepare('SELECT secret FROM v').all()).toEqual([{ secret: null }]);
    expect(db.prepare('SELECT * FROM t JOIN (SELECT 9 AS extra) sub').all()).toEqual([
      { pub: 1, sec: null, ign: 1, out: 'old', extra: 9 },
    ]);
    db.prepare('UPDATE t SET ign = ?, out = ?').run(10, 'new');
    db.prepare('UPDATE t SET ign = 2, out = sec').run();
    db.setAuthorizer(null);
    expect(db.prepare('SELECT ign, out, sec FROM t').get()).toEqual({
      ign: 1,
      out: null,
      sec: 'pw',
    });

    db.setAuthorizer((c) =>
      c === constants.SQLITE_INSERT ? constants.SQLITE_IGNORE : constants.SQLITE_OK,
    );
    expect(() => db.prepare('INSERT INTO t(pub) VALUES (?99999)')).toThrowError(
      /variable number|too many/,
    );
    db.close();
  });

  it('scopes aggregate cleanup per statement and validates start', () => {
    const { DatabaseSync } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t(x); INSERT INTO t VALUES (10), (20), (30);');
    db.aggregate('mysum', {
      start: 0,
      step: (acc: unknown, v: unknown) => Number(acc) + Number(v),
    });
    db.function('probe', (v: unknown) => (db.prepare('SELECT ? AS z').get(v) as { z: number }).z);
    expect(db.prepare('SELECT mysum(x) AS s FROM t WHERE probe(x) > 0').get()).toEqual({ s: 60 });
    expect(() =>
      db.aggregate('bad', { start: undefined, step: (_a: unknown, v: unknown) => v }),
    ).toThrowError(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }));
    db.close();
  });

  it('supports ?NNN positional, digit-start named, embedded dollar idents, booleans, and detached blobs', () => {
    const { DatabaseSync } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    expect(db.prepare('SELECT ?1 AS x').get('a')).toEqual({ x: 'a' });
    expect(db.prepare('SELECT ?2 AS b, ? AS c, ?1 AS a').get('x', 'y', 'z')).toEqual({
      b: 'y',
      c: 'z',
      a: 'x',
    });
    expect(db.prepare('SELECT :a AS x, ?2 AS y').get({ a: 1 }, 2)).toEqual({ x: 1, y: 2 });
    expect(() => db.prepare('SELECT :a AS x, ?1 AS y').get({ '?1': 2 })).toThrowError(
      /Unknown named parameter/,
    );
    expect(db.prepare('SELECT :1 AS a, $2 AS b').get({ ':1': 'x', $2: 'y' })).toEqual({
      a: 'x',
      b: 'y',
    });
    db.exec('CREATE TABLE t(col$foo INTEGER); INSERT INTO t VALUES (9);');
    expect(db.prepare('SELECT col$foo AS v, ? AS p FROM t').get(1)).toEqual({ v: 9, p: 1 });

    const bs = db.prepare('SELECT typeof(?) AS t, ? AS v');
    expect(bs.get(true, false)).toEqual({ t: 'integer', v: 0 });
    expect(bs.expandedSQL).toBe('SELECT typeof(1) AS t, 0 AS v');

    // Lazy expandedSQL must snapshot bound blobs against post-bind caller mutation.
    const blob = new Uint8Array([0xab, 0xcd]);
    const bstmt = db.prepare('SELECT ? AS b');
    bstmt.get(blob);
    blob[0] = 0x00;
    expect(bstmt.expandedSQL).toBe("SELECT x'abcd' AS b");

    const ab = new ArrayBuffer(4);
    const u = new Uint8Array(ab);
    structuredClone(ab, { transfer: [ab] });
    expect(db.prepare('SELECT hex(?) AS h, length(?) AS l').get(u, u)).toEqual({ h: '', l: 0 });
    db.function('det', () => u);
    expect(db.prepare('SELECT length(det()) AS l').get()).toEqual({ l: 0 });
    db.close();
  });

  it('invalidates iterators on nested reuse, preserves stepping across policy+columns and tag eviction', () => {
    const { DatabaseSync } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1), (2), (3);');
    const s = db.prepare('SELECT x FROM t WHERE x >= ?');
    const it = s.iterate(1);
    expect(it.next().value).toEqual({ x: 1 });
    expect(s.get(3)).toEqual({ x: 3 });
    expect(() => it.next()).toThrowError(/iterator was invalidated/);
    expect((it.return as (v?: unknown) => { done: boolean; value: unknown })(99)).toEqual({
      done: true,
      value: null,
    });

    const it2 = s.iterate(1);
    expect(it2.next().value).toEqual({ x: 1 });
    db.enableDefensive(false);
    expect(s.columns()[0]?.name).toBe('x');
    expect(it2.next().value).toEqual({ x: 2 });
    it2.return?.();

    const sql = db.createTagStore(1);
    const out: number[] = [];
    for (const row of sql.iterate`SELECT x FROM t`) {
      const val = (row as { x: number }).x;
      if (out.length === 0) expect(sql.get`SELECT 99 AS n`).toEqual({ n: 99 });
      out.push(val);
    }
    expect(out).toEqual([1, 2, 3]);
    db.close();
  });

  it('resolves DQS literals per scope instead of rewriting first occurrence', () => {
    const { DatabaseSync } = makeSqlite();
    const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: true });
    db.exec(
      'CREATE TABLE other(a INT); INSERT INTO other VALUES (42); CREATE TABLE t(id INT); INSERT INTO t VALUES (1);',
    );
    expect(db.prepare('SELECT (SELECT "a" FROM other) AS x, "a" AS y FROM t').get()).toEqual({
      x: 42,
      y: 'a',
    });
    db.close();
  });

  it('backup preserves dest on abort and supports temp source, open dest, empty and URI dests', async () => {
    const { DatabaseSync, backup } = makeSqlite(tmpDir);
    const p = path.join(tmpDir, 'dest.db');
    const dstInit = new DatabaseSync(p);
    dstInit.exec('CREATE TABLE orig(v); INSERT INTO orig VALUES (1);');
    dstInit.close();

    const src = new DatabaseSync(':memory:');
    src.exec('CREATE TABLE big(data TEXT);');
    const ins = src.prepare('INSERT INTO big VALUES (?)');
    for (let i = 0; i < 20; i += 1) ins.run('x'.repeat(2000));

    await expect(
      backup(src, p, {
        rate: 1,
        progress: () => {
          throw new Error('abort-me');
        },
      }),
    ).rejects.toThrow('abort-me');

    const dst = new DatabaseSync(p);
    expect(dst.prepare('SELECT name FROM sqlite_master').all()).toEqual([{ name: 'orig' }]);

    await backup(src, p, { source: 'MAIN' });
    expect(dst.prepare('SELECT name FROM sqlite_master').all()).toEqual([{ name: 'big' }]);
    dst.close();

    expect(await backup(src, '')).toBeGreaterThan(0);

    const uriPath = path.join(tmpDir, 'uri.db');
    await backup(src, `file:${uriPath}?mode=rwc`);
    expect(fs.existsSync(uriPath)).toBe(true);
    await expect(backup(src, `file:${uriPath}?mode=ro`)).rejects.toMatchObject({
      code: 'ERR_SQLITE_ERROR',
      errcode: 8,
    });

    src.exec('CREATE TEMP TABLE tt(x); INSERT INTO tt VALUES (7);');
    const tmpOut = path.join(tmpDir, 'tmp.db');
    await backup(src, tmpOut, { source: 'temp' });
    const chk = new DatabaseSync(tmpOut, { readOnly: true });
    expect(chk.prepare('SELECT x FROM tt').all()).toEqual([{ x: 7 }]);
    chk.close();

    expect(() => backup({}, ':memory:')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    src.close();
  });

  it('applyChangeset cascades, detects rowid-colliding FK faults, and respects auth/defensive/affinity/null PKs', () => {
    const { DatabaseSync, constants } = makeSqlite();
    const mk = (setup: string, act: string): Uint8Array => {
      const d = new DatabaseSync(':memory:');
      d.exec(`PRAGMA foreign_keys = OFF; ${setup}`);
      const s = d.createSession();
      d.exec(act);
      const out = s.changeset();
      d.close();
      return out;
    };

    const delParent = mk(
      'CREATE TABLE p(id INTEGER PRIMARY KEY); INSERT INTO p VALUES (1);',
      'DELETE FROM p WHERE id = 1;',
    );
    const cascDb = new DatabaseSync(':memory:');
    cascDb.exec(
      'CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, pid INT REFERENCES p(id) ON DELETE CASCADE); INSERT INTO p VALUES (1); INSERT INTO c VALUES (10, 1);',
    );
    const seen: number[] = [];
    expect(
      cascDb.applyChangeset(delParent, {
        onConflict: (k: number) => {
          seen.push(k);
          return constants.SQLITE_CHANGESET_OMIT;
        },
      }),
    ).toBe(true);
    expect(seen).toEqual([]);
    expect(cascDb.prepare('SELECT * FROM c').all()).toEqual([]);
    cascDb.close();

    const updBad = mk(
      'CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, pid INT REFERENCES p(id)); INSERT INTO c VALUES (1, 999);',
      'UPDATE c SET pid = 888 WHERE id = 1;',
    );
    const fkDb = new DatabaseSync(':memory:');
    fkDb.exec(
      'PRAGMA foreign_keys = OFF; CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, pid INT REFERENCES p(id)); INSERT INTO c VALUES (1, 999); PRAGMA foreign_keys = ON;',
    );
    expect(() => fkDb.applyChangeset(updBad)).toThrowError(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR', errcode: 19 }),
    );
    expect(fkDb.prepare('SELECT pid FROM c').get()).toEqual({ pid: 999 });
    fkDb.close();

    const insCs = mk('CREATE TABLE p(id INTEGER PRIMARY KEY);', 'INSERT INTO p VALUES (1);');
    const authDb = new DatabaseSync(':memory:');
    authDb.exec('CREATE TABLE p(id INTEGER PRIMARY KEY);');
    authDb.setAuthorizer(() => constants.SQLITE_DENY);
    expect(() => authDb.applyChangeset(insCs)).toThrowError(
      expect.objectContaining({ errcode: 23 }),
    );
    authDb.setAuthorizer(null);
    expect(authDb.prepare('SELECT * FROM p').all()).toEqual([]);
    authDb.close();

    // Defensive blocks crafted changeset mutating an FTS5 shadow table.
    const ftsCs = mk(
      "CREATE TABLE f_data(id INTEGER PRIMARY KEY, block BLOB); INSERT INTO f_data VALUES (1, X'00');",
      'DELETE FROM f_data WHERE id = 1;',
    );
    const ftsDb = new DatabaseSync(':memory:');
    ftsDb.exec("CREATE VIRTUAL TABLE f USING fts5(body); INSERT INTO f VALUES ('hi');");
    expect(() =>
      ftsDb.applyChangeset(ftsCs, { onConflict: () => constants.SQLITE_CHANGESET_REPLACE }),
    ).toThrowError(expect.objectContaining({ code: 'ERR_SQLITE_ERROR', errcode: 1 }));
    ftsDb.close();

    // Null PK patchset delete must not wipe null-pk rows.
    const npk = new DatabaseSync(':memory:');
    npk.exec(
      'CREATE TABLE t(id INT PRIMARY KEY, v INT); INSERT INTO t VALUES (NULL, 1), (NULL, 2);',
    );
    const nullDel = Uint8Array.of(0x50, 2, 1, 0, 0x74, 0, 9, 0, 5);
    expect(npk.applyChangeset(nullDel)).toBe(false);
    expect(npk.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 2 });
    const nullIns = Uint8Array.of(0x54, 2, 1, 0, 0x74, 0, 18, 0, 5, 5);
    expect(npk.applyChangeset(nullIns)).toBe(true);
    expect(npk.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 3 });
    npk.close();

    // NOCASE, affinity, and REPLACE resetting extra default / pk case.
    const nocaseDel = mk(
      "CREATE TABLE t(k TEXT PRIMARY KEY COLLATE NOCASE, v INT); INSERT INTO t VALUES ('ABC', 1);",
      "DELETE FROM t WHERE k = 'ABC';",
    );
    const ncDb = new DatabaseSync(':memory:');
    ncDb.exec(
      "CREATE TABLE t(k TEXT PRIMARY KEY COLLATE NOCASE, v INT); INSERT INTO t VALUES ('abc', 1);",
    );
    expect(ncDb.applyChangeset(nocaseDel)).toBe(true);
    expect(ncDb.prepare('SELECT * FROM t').all()).toEqual([]);
    const nocaseIns = mk(
      'CREATE TABLE t(k TEXT PRIMARY KEY COLLATE NOCASE, v INT);',
      "INSERT INTO t VALUES ('ABC', 2);",
    );
    ncDb.exec("INSERT INTO t VALUES ('abc', 1);");
    expect(
      ncDb.applyChangeset(nocaseIns, { onConflict: () => constants.SQLITE_CHANGESET_REPLACE }),
    ).toBe(true);
    expect(ncDb.prepare('SELECT * FROM t').all()).toEqual([{ k: 'ABC', v: 2 }]);
    ncDb.close();

    const repIns = mk(
      'CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT);',
      "INSERT INTO t VALUES (1, 'new');",
    );
    const repDb = new DatabaseSync(':memory:');
    repDb.exec(
      "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT, extra TEXT DEFAULT 'd'); INSERT INTO t VALUES (1, 'old', 'stale');",
    );
    expect(
      repDb.applyChangeset(repIns, { onConflict: () => constants.SQLITE_CHANGESET_REPLACE }),
    ).toBe(true);
    expect(repDb.prepare('SELECT * FROM t').get()).toEqual({ id: 1, v: 'new', extra: 'd' });
    repDb.close();
  });

  it('sessions survive partial/zombie rollback, ALTER DROP/ADD, UPDATE OR REPLACE, sqlite* tables, and uppercase db', () => {
    const { DatabaseSync } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE a(id INTEGER PRIMARY KEY); CREATE TABLE b(id INTEGER PRIMARY KEY);');
    const s1 = db.createSession({ table: 'a' });
    db.exec('BEGIN;');
    const s2 = db.createSession({ table: 'b' });
    db.exec('ROLLBACK; INSERT INTO b VALUES (42);');
    expect(s2.changeset().byteLength).toBeGreaterThan(0);
    s2.close();
    db.exec('BEGIN;');
    s1.close();
    db.exec('ROLLBACK;');
    const s3 = db.createSession();
    s3.close();
    db.exec('INSERT INTO a VALUES (1);');
    expect(db.prepare('SELECT * FROM a').all()).toEqual([{ id: 1 }]);
    expect(
      db.prepare("SELECT name FROM temp.sqlite_master WHERE name LIKE '__inbrowser_sess_%'").all(),
    ).toEqual([]);

    db.exec(
      "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT, dropme TEXT); INSERT INTO t VALUES (1, 'a', 'z');",
    );
    const sDrop = db.createSession({ table: 't' });
    db.exec('ALTER TABLE t DROP COLUMN dropme;');
    expect(sDrop.changeset().byteLength).toBe(0);
    db.exec(
      "UPDATE t SET v = 'b'; ALTER TABLE t ADD COLUMN w TEXT DEFAULT 'def'; UPDATE t SET w = 'new';",
    );
    const addCs = sDrop.changeset();
    sDrop.close();
    const db2 = new DatabaseSync(':memory:');
    db2.exec(
      "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT, w TEXT DEFAULT 'def'); INSERT INTO t VALUES (1, 'a', 'def');",
    );
    expect(db2.applyChangeset(addCs)).toBe(true);
    expect(db2.prepare('SELECT * FROM t').get()).toEqual({ id: 1, v: 'b', w: 'new' });
    db2.close();

    // Incompatible DROP/RENAME after logged change errors.
    const sBad = db.createSession({ table: 't' });
    db.exec("UPDATE t SET v = 'c'; ALTER TABLE t RENAME TO t2;");
    expect(() => sBad.changeset()).toThrowError(
      expect.objectContaining({ code: 'ERR_SQLITE_ERROR' }),
    );
    sBad.close();

    // UPDATE OR REPLACE PK overwrite + sqlitestuff + uppercase MAIN.
    const udb = new DatabaseSync(':memory:');
    udb.exec(
      "CREATE TABLE u(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO u VALUES (1,'a'), (2,'b');",
    );
    udb.exec('CREATE TABLE sqlitestuff(id INTEGER PRIMARY KEY, v INT);');
    const su = udb.createSession({ db: 'MAIN' });
    udb.exec('UPDATE OR REPLACE u SET id = 2 WHERE id = 1; INSERT INTO sqlitestuff VALUES (5, 6);');
    const ucs = su.changeset();
    su.close();
    const udb2 = new DatabaseSync(':memory:');
    udb2.exec(
      "CREATE TABLE u(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO u VALUES (1,'a'), (2,'b'); CREATE TABLE sqlitestuff(id INTEGER PRIMARY KEY, v INT);",
    );
    expect(udb2.applyChangeset(ucs)).toBe(true);
    expect(udb2.prepare('SELECT * FROM u').all()).toEqual([{ id: 2, v: 'a' }]);
    expect(udb2.prepare('SELECT * FROM sqlitestuff').all()).toEqual([{ id: 5, v: 6 }]);
    udb.close();
    udb2.close();
    db.close();
  });

  it('allows overlapping shared readers and reports accurate columns/errcodes/misc edges', () => {
    const { DatabaseSync } = makeSqlite(tmpDir);
    const p = path.join(tmpDir, 'shared.db');
    const w = new DatabaseSync(p);
    w.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1), (2);');
    w.close();
    const r1 = new DatabaseSync(p, { readOnly: true });
    const r2 = new DatabaseSync(p, { readOnly: true });
    const it = r1.prepare('SELECT x FROM t').iterate();
    expect(it.next().value).toEqual({ x: 1 });
    expect(r2.prepare('SELECT x FROM t').all()).toEqual([{ x: 1 }, { x: 2 }]);
    it.return?.();
    r1.close();
    r2.close();

    const db = new DatabaseSync(':memory:', { allowExtension: true });
    db.exec(
      "CREATE TABLE t(id INTEGER PRIMARY KEY, a INT, b TEXT); ATTACH ':memory:' AS aux; CREATE TABLE aux.t(id TEXT);",
    );
    expect(db.prepare('SELECT id AS i FROM aux.t').columns()).toEqual([
      { column: 'id', database: 'aux', name: 'i', table: 't', type: 'TEXT' },
    ]);
    expect(db.prepare('SELECT a aa, rowid FROM main.t').columns()).toEqual([
      { column: 'a', database: 'main', name: 'aa', table: 't', type: 'INT' },
      { column: 'id', database: 'main', name: 'id', table: 't', type: 'INTEGER' },
    ]);
    expect(db.prepare('SELECT(b)AS a FROM main.t').columns()[0]).toMatchObject({
      column: 'b',
      name: 'a',
      type: 'TEXT',
    });
    db.exec('CREATE VIEW vv AS SELECT a AS vid FROM main.t;');
    expect(db.prepare('SELECT vid FROM vv').columns()[0]).toMatchObject({
      column: 'a',
      table: 't',
      type: 'INT',
    });

    // Empty prepare, tag embedded ?, PK errcode, enableLoadExtension(false), inherited bad option.
    expect(() => db.prepare('')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    const tag = db.createTagStore();
    expect(() => tag.get`SELECT ${1} AS a, ? AS b`).toThrowError(
      /must be bound using template literal placeholders/,
    );
    db.exec('INSERT INTO main.t(id) VALUES (1);');
    expect(() => db.exec('INSERT INTO main.t(id) VALUES (1);')).toThrowError(
      expect.objectContaining({ errcode: 1555 }),
    );
    (db as unknown as { enableLoadExtension(v: boolean): void }).enableLoadExtension(false);
    expect(() =>
      (db as unknown as { loadExtension(p: string): void }).loadExtension('/x.so'),
    ).toThrowError(
      expect.objectContaining({
        code: 'ERR_INVALID_STATE',
        message: 'extension loading is not allowed',
      }),
    );
    expect(() => new DatabaseSync(':memory:', Object.create({ readOnly: 'bad' }))).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    db.close();
  });

  it('prevents authorizer bypass via spoofed session trigger names and survives tight limits', () => {
    const { DatabaseSync, constants } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    db.exec(
      'CREATE TABLE pub(id INTEGER PRIMARY KEY, v INT);' +
        'CREATE TABLE secret(id INTEGER PRIMARY KEY, v INT);' +
        'INSERT INTO secret VALUES (1, 99);',
    );
    const sess = db.createSession({ table: 'pub' });
    db.setAuthorizer((_code, arg1) => {
      if (arg1 === 'secret') return constants.SQLITE_DENY;
      return constants.SQLITE_OK;
    });
    // CREATE TEMP TRIGGER only authorizes pub; forbidden body is checked on insert with arg4=trigger.
    db.exec(
      'CREATE TEMP TRIGGER __inbrowser_sess_foo AFTER INSERT ON pub BEGIN DELETE FROM secret; END;',
    );
    expect(() => db.exec('INSERT INTO pub VALUES (1, 1);')).toThrowError(
      expect.objectContaining({ errcode: 23 }),
    );
    db.setAuthorizer(null);
    expect(db.prepare('SELECT v FROM secret').all()).toEqual([{ v: 99 }]);
    db.exec('DROP TRIGGER temp.__inbrowser_sess_foo;');

    // Internal session hooks and serialize must not break when user sqlLength/functionArg are tiny.
    const lims = (db as unknown as { limits: Record<string, number> }).limits;
    lims.sqlLength = 40;
    lims.functionArg = 1;
    lims.exprDepth = 5;
    db.exec('INSERT INTO pub VALUES (2, 3);');
    expect(sess.changeset().byteLength).toBeGreaterThan(0);
    const snap = (db as unknown as { serialize(): Uint8Array }).serialize();
    expect(snap.byteLength).toBeGreaterThan(0);
    sess.close();
    db.close();
  });

  it('handles detached DataView bind, getter close during bind/iterate, and close across many UDFs', () => {
    const { DatabaseSync } = makeSqlite();
    const db = new DatabaseSync(':memory:');
    const ab = new ArrayBuffer(4);
    const dv = new DataView(ab);
    structuredClone(ab, { transfer: [ab] });
    expect(db.prepare('SELECT ? AS b').get(dv)).toEqual({ b: new Uint8Array(0) });

    const stmt = db.prepare('SELECT :x AS v');
    const malicious = {
      get x() {
        db.close();
        return 1;
      },
    };
    expect(() => stmt.run(malicious)).toThrowError(
      expect.objectContaining({
        code: 'ERR_INVALID_STATE',
        message: 'database cannot be closed while in a callback',
      }),
    );
    expect(() => stmt.iterate(malicious)).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_STATE' }),
    );
    expect(db.isOpen).toBe(true);

    // Register 32 functions (forces wasm table growth) and attempt close inside the last.
    for (let i = 0; i < 31; i += 1) {
      db.function(`fn${i}`, (v: number) => v + i);
    }
    db.function('fn31', () => {
      db.close();
      return 0;
    });
    expect(() => db.prepare('SELECT fn0(1) + fn31()').get()).toThrowError(
      expect.objectContaining({ message: 'database cannot be closed while in a callback' }),
    );
    expect(db.prepare('SELECT fn30(2) AS v').get()).toEqual({ v: 32 });

    // Deserialize aux then detach should not fail or retain broken state.
    db.exec("ATTACH ':memory:' AS aux; CREATE TABLE aux.a(x); INSERT INTO aux.a VALUES (7);");
    const dbExt = db as unknown as {
      serialize(name?: string): Uint8Array;
      deserialize(buf: Uint8Array, opts?: { dbName?: string }): void;
    };
    const auxBytes = dbExt.serialize('aux');
    dbExt.deserialize(auxBytes, { dbName: 'aux' });
    expect(db.prepare('SELECT x FROM aux.a').all()).toEqual([{ x: 7 }]);
    db.exec('DETACH DATABASE aux;');
    db.close();
  });
});
