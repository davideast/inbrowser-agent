import path from 'node:path';
import { constants, DatabaseSync, Session, backup } from 'node:sqlite';

function cap(fn) {
  try {
    return { ok: true, val: fn() };
  } catch (err) {
    return {
      ok: false,
      name: err?.name ?? null,
      code: err?.code ?? null,
      errcode: err?.errcode ?? null,
    };
  }
}

const root = process.env.CONFORMANCE_ROOT || '/work';
const bkpPath = path.join(root, 'backup-out.db');

// 0. Constructor, prototype descriptors, lengths, and invalid receiver checks
const sessionMeta = {
  ctorLen: Session.length,
  ctorName: Session.name,
  createSessionLen: DatabaseSync.prototype.createSession.length,
  applyChangesetLen: DatabaseSync.prototype.applyChangeset.length,
  newSessionErr: cap(() => new Session()),
  callSessionErr: cap(() => Session()),
  protoNames: Object.getOwnPropertyNames(Session.prototype).sort(),
  protoSyms: Object.getOwnPropertySymbols(Session.prototype).map(String),
  disposeEnum: Object.getOwnPropertyDescriptor(Session.prototype, Symbol.dispose)?.enumerable,
  badThisCs: cap(() => Session.prototype.changeset.call({})),
  badThisPs: cap(() => Session.prototype.patchset.call({})),
  badThisClose: cap(() => Session.prototype.close.call({})),
  badThisDispose: cap(() => Session.prototype[Symbol.dispose].call({})),
};

const src = new DatabaseSync(':memory:');
src.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);');

// 1. Session changeset + patchset + coalescing (insert+update, insert+delete) + run() isolation
const session = src.createSession();
const isSessionInstance = session instanceof Session;
const runIns1 = src.prepare("INSERT INTO items VALUES (1, 'alice', 1.5, X'dead')").run();
src.exec("INSERT INTO items VALUES (2, 'bob', 2.0, NULL);");
src.exec("UPDATE items SET name = 'alicia' WHERE id = 1;");
src.exec('DELETE FROM items WHERE id = 2;');
const cs = session.changeset();
const csRepeat = session.changeset();
const ps = session.patchset();
const nonDestructive = Buffer.from(cs).equals(Buffer.from(csRepeat));
session.close();
const closedSessionChecks = {
  closeAgain: cap(() => session.close()),
  disposeAfterClose: cap(() => session[Symbol.dispose]()),
  csAfterClose: cap(() => session.changeset()),
  psAfterClose: cap(() => session.patchset()),
};

// 2. Apply changeset to fresh target DB (plus Buffer & non-zero-offset subarray)
const dst = new DatabaseSync(':memory:');
dst.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);');
const applied1 = dst.applyChangeset(cs);
const dstRowsAfter1 = dst
  .prepare('SELECT id, name, score, hex(raw) AS rawHex FROM items ORDER BY id')
  .all();

const padded = new Uint8Array(cs.byteLength + 6);
padded.set(cs, 3);
const subDst = new DatabaseSync(':memory:');
subDst.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);');
const appliedSub = subDst.applyChangeset(padded.subarray(3, 3 + cs.byteLength));
const subRows = subDst.prepare('SELECT id, name FROM items').all();
subDst.close();

// 3. Conflict resolution: OMIT, REPLACE, ABORT, default, + table filter
dst.exec("UPDATE items SET name = 'local' WHERE id = 1;");
const s2 = src.createSession({ table: 'items' });
src.exec("UPDATE items SET name = 'remote' WHERE id = 1;");
const cs2 = s2.changeset();
const ps2 = s2.patchset();
s2[Symbol.dispose]();

const filterCalls = [];
const filteredOut = dst.applyChangeset(cs2, {
  filter: (tbl) => {
    filterCalls.push(tbl);
    return tbl !== 'items';
  },
});
const afterFilter = dst.prepare('SELECT name FROM items WHERE id = 1').get().name;
const defaultAbortRes = dst.applyChangeset(cs2);

const seenConflicts = [];
const omitRes = dst.applyChangeset(cs2, {
  onConflict: (kind) => {
    seenConflicts.push(kind);
    return constants.SQLITE_CHANGESET_OMIT;
  },
});
const afterOmit = dst.prepare('SELECT name FROM items WHERE id = 1').get().name;

const abortRes = dst.applyChangeset(cs2, {
  onConflict: () => constants.SQLITE_CHANGESET_ABORT,
});
const afterAbort = dst.prepare('SELECT name FROM items WHERE id = 1').get().name;

const replaceRes = dst.applyChangeset(cs2, {
  onConflict: () => constants.SQLITE_CHANGESET_REPLACE,
});
const afterReplace = dst.prepare('SELECT name FROM items WHERE id = 1').get().name;

// 4. Patchset apply (insert + update on diverged local skips DATA + delete)
const dstPs = new DatabaseSync(':memory:');
dstPs.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);');
const appliedPs = dstPs.applyChangeset(ps);
const dstPsRows = dstPs
  .prepare('SELECT id, name, score, hex(raw) AS rawHex FROM items ORDER BY id')
  .all();
dstPs.exec("UPDATE items SET name = 'diverged-local' WHERE id = 1;");
const psUpdConflicts = [];
const appliedPsUpd = dstPs.applyChangeset(ps2, {
  onConflict: (k) => {
    psUpdConflicts.push(k);
    return constants.SQLITE_CHANGESET_OMIT;
  },
});
const psUpdName = dstPs.prepare('SELECT name FROM items WHERE id = 1').get().name;

// 5. All storage classes (INT64_MIN, INT64_MAX, -0.0, UTF-8, empty str/blob, multi-byte varint)
const typeDb = new DatabaseSync(':memory:', { readBigInts: true });
typeDb.exec('CREATE TABLE tv (id INTEGER PRIMARY KEY, a TEXT, b REAL, c BLOB);');
const singleRowHexes = [];
for (const sql of [
  "INSERT INTO tv VALUES (1, '', 0.0, X'');",
  "INSERT INTO tv VALUES (-1, 'hi\u00e9', -3.5, X'00ff');",
  'INSERT INTO tv VALUES (9223372036854775807, NULL, 1e100, NULL);',
  "INSERT INTO tv VALUES (-9223372036854775808, 'min', -0.0, X'cafe');",
]) {
  const ts = typeDb.createSession();
  typeDb.exec(sql);
  singleRowHexes.push(Buffer.from(ts.changeset()).toString('hex'));
  ts.close();
}
const sBig = typeDb.createSession();
typeDb.prepare('INSERT INTO tv VALUES (5, ?, 2.5, ?)').run('x'.repeat(200), new Uint8Array(150));
const bigCs = sBig.changeset();
sBig.close();
const typeDst = new DatabaseSync(':memory:', { readBigInts: true });
typeDst.exec('CREATE TABLE tv (id INTEGER PRIMARY KEY, a TEXT, b REAL, c BLOB);');
for (const hex of singleRowHexes) {
  typeDst.applyChangeset(Buffer.from(hex, 'hex'));
}
typeDst.applyChangeset(bigCs);
const typeRoundtrip = typeDst
  .prepare(
    'SELECT id, typeof(a) AS ta, length(a) AS la, b, typeof(c) AS tc, length(c) AS lc FROM tv ORDER BY id',
  )
  .all()
  .map((r) => ({
    ...r,
    id: String(r.id),
    la: r.la === null ? null : Number(r.la),
    lc: r.lc === null ? null : Number(r.lc),
  }));
typeDst.close();
typeDb.close();

// 6. Composite PK, WITHOUT ROWID, generated cols, no-PK, NULL PK, case-insensitive table, ATTACH
const adv = new DatabaseSync(':memory:');
adv.exec(
  'CREATE TABLE comp (k2 TEXT, v INT, k1 INT, PRIMARY KEY (k1, k2));' +
    'CREATE TABLE wr (k TEXT PRIMARY KEY, v INT) WITHOUT ROWID;' +
    'CREATE TABLE nopk (x TEXT);' +
    'CREATE TABLE nullpk (id INT PRIMARY KEY, v TEXT);' +
    'CREATE TABLE gen (id INTEGER PRIMARY KEY, a INT, b INT GENERATED ALWAYS AS (a * 2) STORED, c INT GENERATED ALWAYS AS (a * 3) VIRTUAL);' +
    'CREATE TABLE MyCase (id INTEGER PRIMARY KEY, v TEXT);' +
    "ATTACH ':memory:' AS aux; CREATE TABLE aux.ext (id INTEGER PRIMARY KEY, v TEXT);",
);
const sComp = adv.createSession();
adv.exec("INSERT INTO comp VALUES ('b', 1, 2); UPDATE comp SET v = 2 WHERE k1 = 2 AND k2 = 'b';");
adv.exec("INSERT INTO wr VALUES ('w1', 42);");
adv.exec("INSERT INTO nopk VALUES ('ignored');");
adv.exec("INSERT INTO nullpk VALUES (NULL, 'ignored');");
adv.exec('INSERT INTO gen(id, a) VALUES (1, 5);');
const compHex = Buffer.from(sComp.changeset()).toString('hex');
sComp.close();

// No-op update, roundtrip update, delete+insert identical vs changed, update+delete patchset
const sCoal = adv.createSession({ table: 'comp' });
adv.exec("UPDATE comp SET v = 2 WHERE k1 = 2 AND k2 = 'b';");
const noopLen = sCoal.changeset().byteLength;
adv.exec(
  "UPDATE comp SET v = 99 WHERE k1 = 2 AND k2 = 'b'; UPDATE comp SET v = 2 WHERE k1 = 2 AND k2 = 'b';",
);
const rtLen = sCoal.changeset().byteLength;
adv.exec("DELETE FROM comp WHERE k1 = 2 AND k2 = 'b'; INSERT INTO comp VALUES ('b', 2, 2);");
const delInsSameLen = sCoal.changeset().byteLength;
adv.exec("DELETE FROM comp WHERE k1 = 2 AND k2 = 'b'; INSERT INTO comp VALUES ('b', 7, 2);");
const delInsDiffHex = Buffer.from(sCoal.changeset()).toString('hex');
sCoal.close();

const sUpdDel = adv.createSession({ table: 'comp' });
adv.exec(
  "UPDATE comp SET v = 88 WHERE k1 = 2 AND k2 = 'b'; DELETE FROM comp WHERE k1 = 2 AND k2 = 'b';",
);
const updDelCsHex = Buffer.from(sUpdDel.changeset()).toString('hex');
const updDelPsHex = Buffer.from(sUpdDel.patchset()).toString('hex');
sUpdDel.close();

// INSERT OR REPLACE, INSERT OR IGNORE, UPSERT
const sRep = adv.createSession({ table: 'MyCase' });
adv.exec("INSERT INTO MyCase VALUES (1, 'init');");
sRep.close();
const sRep2 = adv.createSession({ table: 'mycase' });
adv.exec("INSERT OR IGNORE INTO MyCase VALUES (1, 'skip');");
const afterIgnoreLen = sRep2.changeset().byteLength;
adv.exec("INSERT OR REPLACE INTO MyCase VALUES (1, 'replaced');");
const replaceHex = Buffer.from(sRep2.changeset()).toString('hex');
adv.exec("INSERT INTO MyCase VALUES (1, 'upserted') ON CONFLICT(id) DO UPDATE SET v = excluded.v;");
const upsertHex = Buffer.from(sRep2.changeset()).toString('hex');
sRep2.close();

// ATTACH db option + late table in single exec() + pre-prepared StatementSync + ROLLBACK/SAVEPOINT
const sAux = adv.createSession({ db: 'aux' });
adv.exec("INSERT INTO aux.ext VALUES (7, 'auxval');");
const auxHex = Buffer.from(sAux.changeset()).toString('hex');
sAux.close();

const preStmt = adv.prepare('INSERT INTO MyCase VALUES (?, ?)');
const sDyn = adv.createSession();
adv.exec(
  "CREATE TABLE late (id INTEGER PRIMARY KEY, x TEXT); INSERT INTO late VALUES (1, 'late');",
);
preStmt.run(2, 'pre');
adv.exec("BEGIN; INSERT INTO late VALUES (99, 'rb'); ROLLBACK;");
adv.exec(
  "BEGIN; INSERT INTO late VALUES (3, 'sp-keep'); SAVEPOINT sp1; INSERT INTO late VALUES (4, 'sp-drop'); ROLLBACK TO sp1; RELEASE sp1; COMMIT;",
);
const dynCs = sDyn.changeset();
sDyn.close();
const dynDst = new DatabaseSync(':memory:');
dynDst.exec(
  'CREATE TABLE MyCase (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE late (id INTEGER PRIMARY KEY, x TEXT);',
);
dynDst.applyChangeset(dynCs);
const dynResult = {
  myCase: dynDst.prepare('SELECT id, v FROM MyCase ORDER BY id').all(),
  late: dynDst.prepare('SELECT id, x FROM late ORDER BY id').all(),
};
dynDst.close();
adv.close();

// 7. All 5 conflict codes, in-txn SAVEPOINT ABORT, misuse, FK, schema mismatch, validation
const cSrc = new DatabaseSync(':memory:');
cSrc.exec(
  'PRAGMA foreign_keys = OFF; CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT UNIQUE, v); CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE ch (id INTEGER PRIMARY KEY, pid INT REFERENCES p(id));',
);
cSrc.exec("INSERT INTO u VALUES (1, 'a@x', 1), (2, 'b@x', 'v2');");
const mkCs = (sql) => {
  const s = cSrc.createSession();
  cSrc.exec(sql);
  const b = s.changeset();
  s.close();
  return b;
};
const csIns3 = mkCs("INSERT INTO u VALUES (3, 'c@x', 'v3');");
const csUpd1 = mkCs('UPDATE u SET v = 2 WHERE id = 1;');
const csDel2 = mkCs('DELETE FROM u WHERE id = 2;');
const csMulti = mkCs("INSERT INTO u VALUES (10, 't10@x', 'ok'); UPDATE u SET v = 99 WHERE id = 1;");
const csFk = mkCs('INSERT INTO ch VALUES (1, 999);');
cSrc.close();

const cDst = new DatabaseSync(':memory:');
cDst.exec(
  'PRAGMA foreign_keys = ON; CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT UNIQUE, v); CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE ch (id INTEGER PRIMARY KEY, pid INT REFERENCES p(id));',
);
cDst.exec("INSERT INTO u VALUES (1, 'a@x', 1.0), (3, 'dup@x', 'old');");
const intVsRealSeen = [];
cDst.applyChangeset(csUpd1, {
  onConflict: (k) => {
    intVsRealSeen.push(k);
    return 0;
  },
});
const conflictKinds = [];
cDst.applyChangeset(csIns3, {
  onConflict: (k) => {
    conflictKinds.push(k);
    return constants.SQLITE_CHANGESET_OMIT;
  },
});
cDst.applyChangeset(csDel2, {
  onConflict: (k) => {
    conflictKinds.push(k);
    return constants.SQLITE_CHANGESET_OMIT;
  },
});
const notFoundReplaceErr = cap(() =>
  cDst.applyChangeset(csDel2, { onConflict: () => constants.SQLITE_CHANGESET_REPLACE }),
);
const badRetErr = cap(() => cDst.applyChangeset(csDel2, { onConflict: () => 99 }));
cDst.exec("INSERT INTO u VALUES (99, 'c@x', 'unique-clash'); DELETE FROM u WHERE id = 3;");
const uniqueSeen = [];
cDst.applyChangeset(csIns3, {
  onConflict: (k) => {
    uniqueSeen.push(k);
    return constants.SQLITE_CHANGESET_OMIT;
  },
});
const uniqueReplaceErr = cap(() =>
  cDst.applyChangeset(csIns3, { onConflict: () => constants.SQLITE_CHANGESET_REPLACE }),
);

cDst.exec("BEGIN; INSERT INTO u VALUES (50, 'pre@x', 'keep');");
const inTxnAbort = cDst.applyChangeset(csMulti, {
  onConflict: () => constants.SQLITE_CHANGESET_ABORT,
});
cDst.exec('COMMIT;');
const inTxnRows = cDst.prepare('SELECT id FROM u WHERE id IN (10, 50) ORDER BY id').all();

const fkAbortErr = cap(() =>
  cDst.applyChangeset(csFk, { onConflict: () => constants.SQLITE_CHANGESET_ABORT }),
);
const fkAfterAbort = cDst.prepare('SELECT * FROM ch').all().length;
const fkSeen = [];
const fkOmit = cDst.applyChangeset(csFk, {
  onConflict: (k) => {
    fkSeen.push(k);
    return constants.SQLITE_CHANGESET_OMIT;
  },
});
const fkAfterOmit = cDst.prepare('SELECT id, pid FROM ch').all();

const validation = {
  badOptStr: cap(() => cDst.createSession('x')),
  undefTableProp: cap(() => cDst.createSession({ table: undefined })),
  inheritedIgnored: cap(() => {
    const s = cDst.createSession(Object.create({ table: 123 }));
    s.close();
    return true;
  }),
  badCsArg: cap(() => cDst.applyChangeset('nope')),
  badCsDataView: cap(() => cDst.applyChangeset(new DataView(csIns3.buffer))),
  undefFilterProp: cap(() => cDst.applyChangeset(new Uint8Array(), { filter: undefined })),
  corruptTrunc: cap(() => cDst.applyChangeset(new Uint8Array([0x54, 0x01]))),
  corruptTag: cap(() => cDst.applyChangeset(new Uint8Array([0x58, 0x01, 0x01, 0x74, 0x00]))),
  emptyApply: cDst.applyChangeset(new Uint8Array()),
  throwFilter: cap(() =>
    cDst.applyChangeset(csIns3, {
      filter: () => {
        throw new Error('boom-f');
      },
    }),
  ),
};
cDst.close();

// DB close while session open + reopen
const lifeDb = new DatabaseSync(':memory:');
lifeDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
const lifeSess = lifeDb.createSession();
lifeDb.close();
const lifeAfterDbClose = cap(() => lifeSess.changeset());
const lifeDisposeAfterDbClose = cap(() => lifeSess[Symbol.dispose]());
lifeDb.open();
const lifeAfterDbReopen = cap(() => lifeSess.changeset());
lifeDb.close();

// 8. Additional edge cases: BEGIN..ROLLBACK around createSession, truncate DELETE, PK update,
// reverse-order FK, all-PK REPLACE, wide 70-col table, NULL<->text UPDATE, ALTER TABLE ADD COLUMN,
// mixed T+P buffer, read-only existing table, non-number onConflict returns, setAuthorizer isolation
const edgeDb = new DatabaseSync(':memory:');
edgeDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
edgeDb.exec('BEGIN;');
const sAcrossRb = edgeDb.createSession();
edgeDb.exec("INSERT INTO t VALUES (1, 'rb');");
edgeDb.exec('ROLLBACK;');
edgeDb.exec("INSERT INTO t VALUES (2, 'kept');");
const acrossRbHex = Buffer.from(sAcrossRb.changeset()).toString('hex');
sAcrossRb.close();

const sTrunc = edgeDb.createSession();
edgeDb.exec('DELETE FROM t;');
const truncLen = sTrunc.changeset().byteLength;
sTrunc.close();

edgeDb.exec("INSERT INTO t VALUES (1, 'orig');");
const sPkMove = edgeDb.createSession();
edgeDb.exec("UPDATE t SET id = 10, v = 'moved' WHERE id = 1;");
const pkMoveCs = sPkMove.changeset();
sPkMove.close();
const pkMoveDst = new DatabaseSync(':memory:');
pkMoveDst.exec(
  "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'orig');",
);
pkMoveDst.applyChangeset(pkMoveCs);
const pkMoveRows = pkMoveDst.prepare('SELECT id, v FROM t ORDER BY id').all();
pkMoveDst.close();

const sNullFlip = edgeDb.createSession();
edgeDb.exec('UPDATE t SET v = NULL WHERE id = 10;');
const nullFlipHex = Buffer.from(sNullFlip.changeset()).toString('hex');
sNullFlip.close();

// ALTER TABLE ADD COLUMN mid-session
const altDb = new DatabaseSync(':memory:');
altDb.exec('CREATE TABLE a (id INTEGER PRIMARY KEY, x TEXT);');
const sAlt = altDb.createSession();
altDb.exec("INSERT INTO a VALUES (1, 'one');");
altDb.exec("ALTER TABLE a ADD COLUMN y TEXT DEFAULT 'd';");
altDb.exec("INSERT INTO a VALUES (2, 'two', 'yy');");
const altCs = sAlt.changeset();
sAlt.close();
const altDst = new DatabaseSync(':memory:');
altDst.exec("CREATE TABLE a (id INTEGER PRIMARY KEY, x TEXT, y TEXT DEFAULT 'd');");
altDst.applyChangeset(altCs);
const altRows = altDst.prepare('SELECT id, x, y FROM a ORDER BY id').all();
altDst.close();
altDb.close();

// Reverse-order FK (child before parent in same changeset) + all-PK table REPLACE
const rfkS = new DatabaseSync(':memory:');
rfkS.exec(
  'PRAGMA foreign_keys = OFF; CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE ch (id INTEGER PRIMARY KEY, pid INT REFERENCES p(id)); CREATE TABLE tags (a TEXT, b TEXT, PRIMARY KEY (a, b));',
);
const sRfk = rfkS.createSession();
rfkS.exec(
  "INSERT INTO ch VALUES (1, 10); INSERT INTO p VALUES (10); INSERT INTO tags VALUES ('x', 'y');",
);
const rfkCs = sRfk.changeset();
sRfk.close();
rfkS.close();
const rfkD = new DatabaseSync(':memory:');
rfkD.exec(
  "PRAGMA foreign_keys = ON; CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE ch (id INTEGER PRIMARY KEY, pid INT REFERENCES p(id)); CREATE TABLE tags (a TEXT, b TEXT, PRIMARY KEY (a, b)); INSERT INTO tags VALUES ('x', 'y');",
);
const rfkSeen = [];
const rfkApplied = rfkD.applyChangeset(rfkCs, {
  onConflict: (k) => {
    rfkSeen.push(k);
    return constants.SQLITE_CHANGESET_REPLACE;
  },
});
const rfkChildCount = rfkD.prepare('SELECT count(*) AS n FROM ch').get().n;
rfkD.close();

// Wide 70-column table (>64 args exercises blob concat chunking)
const wideCols = Array.from({ length: 69 }, (_, i) => `c${i} INT`);
const wideDdl = `CREATE TABLE wide (id INTEGER PRIMARY KEY, ${wideCols.join(', ')});`;
const wideSrc = new DatabaseSync(':memory:');
wideSrc.exec(wideDdl);
const sWide = wideSrc.createSession();
const wideVals = Array.from({ length: 69 }, (_, i) => i + 1);
wideSrc.exec(`INSERT INTO wide VALUES (1, ${wideVals.join(', ')});`);
const wideCs = sWide.changeset();
sWide.close();
wideSrc.close();
const wideDst = new DatabaseSync(':memory:');
wideDst.exec(wideDdl);
wideDst.applyChangeset(wideCs);
const wideCheck = wideDst.prepare('SELECT id, c0, c63, c64, c68 FROM wide').get();
wideDst.close();

// Array / function options + mixed 'T' and 'P' buffer + non-number onConflict returns + throw rollback
const optArrayFn = {
  sessArr: cap(() => {
    const s = edgeDb.createSession([]);
    s.close();
    return true;
  }),
  sessFn: cap(() => {
    const s = edgeDb.createSession(() => {});
    s.close();
    return true;
  }),
  applyArr: cap(() => edgeDb.applyChangeset(new Uint8Array(), [])),
  applyFn: cap(() => edgeDb.applyChangeset(new Uint8Array(), () => {})),
};
const mixedRes = (() => {
  const md = new DatabaseSync(':memory:');
  md.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);');
  const r = md.applyChangeset(Buffer.concat([cs, ps]));
  const n = md.prepare('SELECT count(*) AS n FROM items').get().n;
  md.close();
  return { r, n };
})();
const nonNumRetCodes = ['0', true, false, null, 1.5, Number.NaN].map(
  (v) => cap(() => dst.applyChangeset(cs, { onConflict: () => v })).errcode,
);
const throwConflictRollback = (() => {
  const td = new DatabaseSync(':memory:');
  td.exec(
    "CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT UNIQUE, v); INSERT INTO u VALUES (1, 'a@x', 'diff');",
  );
  const err = cap(() =>
    td.applyChangeset(csMulti, {
      onConflict: () => {
        throw new Error('boom-c');
      },
    }),
  );
  const n = td.prepare('SELECT count(*) AS n FROM u WHERE id = 10').get().n;
  td.close();
  return { err, n };
})();

// setAuthorizer does not reject internal session bookkeeping
const authActions = [];
edgeDb.setAuthorizer((action, arg1) => {
  if (typeof arg1 === 'string' && arg1.startsWith('__inbrowser_sess_')) {
    authActions.push(arg1);
  }
  return constants.SQLITE_OK;
});
const sAuth = edgeDb.createSession();
edgeDb.exec("INSERT INTO t VALUES (20, 'auth-ok');");
const authCsLen = sAuth.changeset().byteLength;
sAuth.close();
edgeDb.close();

// 9. backup() API with destination file (while a session is open) and progress callback
const activeDuringBackup = src.createSession();
const progressCalls = [];
const totalPages = await backup(src, bkpPath, {
  rate: 1,
  progress(info) {
    progressCalls.push(info);
  },
});
activeDuringBackup.close();
const bkpDb = new DatabaseSync(bkpPath, { readOnly: true });
const bkpRows = bkpDb
  .prepare('SELECT id, name, score, hex(raw) AS rawHex FROM items ORDER BY id')
  .all();
const bkpSchemaNames = bkpDb
  .prepare('SELECT type, name FROM sqlite_master ORDER BY type, name')
  .all();
const roSessionLen = (() => {
  const rs = bkpDb.createSession();
  const len = rs.changeset().byteLength;
  rs.close();
  return len;
})();
const roApplyErr = cap(() =>
  bkpDb.applyChangeset(cs, { onConflict: () => constants.SQLITE_CHANGESET_REPLACE }),
);

// backup() accepts URL (file:) and Buffer/Uint8Array destinations, rejects rate <= 0
const bkpUrlPath = path.join(root, 'backup-url.db');
const bkpUrlPages = await backup(src, new URL(`file://${bkpUrlPath}`));
const bkpUrlDb = new DatabaseSync(bkpUrlPath, { readOnly: true });
const bkpUrlCount = bkpUrlDb.prepare('SELECT count(*) AS n FROM items').get().n;
bkpUrlDb.close();

const bkpBufPath = path.join(root, 'backup-buf.db');
const bkpBufPages = await backup(src, Buffer.from(bkpBufPath));
const bkpBufDb = new DatabaseSync(bkpBufPath, { readOnly: true });
const bkpBufCount = bkpBufDb.prepare('SELECT count(*) AS n FROM items').get().n;
bkpBufDb.close();

const backupValidation = {
  urlOk: bkpUrlPages > 0 && bkpUrlCount === 1,
  bufOk: bkpBufPages > 0 && bkpBufCount === 1,
  badDestNum: cap(() => backup(src, 123)),
  badDestHttps: cap(() => backup(src, new URL('https://example.com/a.db'))),
  rateZero: cap(() => backup(src, ':memory:', { rate: 0 })),
  rateNeg: cap(() => backup(src, ':memory:', { rate: -5 })),
  rateMinInt32: cap(() => backup(src, ':memory:', { rate: -2147483648 })),
  rateOverInt32: cap(() => backup(src, ':memory:', { rate: 2147483648 })),
  rateUnderInt32: cap(() => backup(src, ':memory:', { rate: -2147483649 })),
};

bkpDb.close();
dstPs.close();
dst.close();
src.close();

console.log(
  JSON.stringify({
    sessionMeta,
    isSessionInstance,
    runIns1,
    csHex: Buffer.from(cs).toString('hex'),
    psHex: Buffer.from(ps).toString('hex'),
    nonDestructive,
    closedSessionChecks,
    applied1,
    dstRowsAfter1,
    appliedSub,
    subRows,
    filterCalls,
    filteredOut,
    afterFilter,
    defaultAbortRes,
    seenConflicts,
    omitRes,
    afterOmit,
    abortRes,
    afterAbort,
    replaceRes,
    afterReplace,
    appliedPs,
    dstPsRows,
    appliedPsUpd,
    psUpdConflicts,
    psUpdName,
    singleRowHexes,
    bigCsLen: bigCs.byteLength,
    typeRoundtrip,
    compHex,
    noopLen,
    rtLen,
    delInsSameLen,
    delInsDiffHex,
    updDelCsHex,
    updDelPsHex,
    afterIgnoreLen,
    replaceHex,
    upsertHex,
    auxHex,
    dynResult,
    intVsRealSeen,
    conflictKinds,
    notFoundReplaceErr,
    badRetErr,
    uniqueSeen,
    uniqueReplaceErr,
    inTxnAbort,
    inTxnRows,
    fkAbortErr,
    fkAfterAbort,
    fkSeen,
    fkOmit,
    fkAfterOmit,
    validation,
    lifeAfterDbClose,
    lifeDisposeAfterDbClose,
    lifeAfterDbReopen,
    acrossRbHex,
    truncLen,
    pkMoveRows,
    nullFlipHex,
    altRows,
    rfkApplied,
    rfkSeen,
    rfkChildCount,
    wideCheck,
    optArrayFn,
    mixedRes,
    nonNumRetCodes,
    throwConflictRollback,
    authActions,
    authCsLen,
    backupPagesPositive: totalPages > 0,
    backupRows: bkpRows,
    bkpSchemaNames,
    roSessionLen,
    roApplyErr,
    backupValidation,
    progressValid: progressCalls.every(
      (p) => typeof p.totalPages === 'number' && typeof p.remainingPages === 'number',
    ),
  }),
);
