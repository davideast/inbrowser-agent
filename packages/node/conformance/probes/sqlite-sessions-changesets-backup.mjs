import path from 'node:path';
import { constants, DatabaseSync, Session, backup } from 'node:sqlite';

const root = process.env.CONFORMANCE_ROOT || '/work';
const bkpPath = path.join(root, 'backup-out.db');

const src = new DatabaseSync(':memory:');
src.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);');

// 1. Session changeset + patchset + coalescing (insert+update, insert+delete)
const session = src.createSession();
const isSessionInstance = session instanceof Session;
src.exec("INSERT INTO items VALUES (1, 'alice', 1.5, X'dead');");
src.exec("INSERT INTO items VALUES (2, 'bob', 2.0, NULL);");
src.exec("UPDATE items SET name = 'alicia' WHERE id = 1;");
src.exec('DELETE FROM items WHERE id = 2;');
const cs = session.changeset();
const ps = session.patchset();
session.close();

// 2. Apply changeset to fresh target DB
const dst = new DatabaseSync(':memory:');
dst.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);');
const applied1 = dst.applyChangeset(cs);
const dstRowsAfter1 = dst
  .prepare('SELECT id, name, score, hex(raw) AS rawHex FROM items ORDER BY id')
  .all();

// 3. Conflict resolution: OMIT, REPLACE, ABORT + table filter
dst.exec("UPDATE items SET name = 'local' WHERE id = 1;");
const s2 = src.createSession({ table: 'items' });
src.exec("UPDATE items SET name = 'remote' WHERE id = 1;");
const cs2 = s2.changeset();
s2[Symbol.dispose]();

const filteredOut = dst.applyChangeset(cs2, { filter: (tbl) => tbl !== 'items' });
const afterFilter = dst.prepare('SELECT name FROM items WHERE id = 1').get().name;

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

// 4. Patchset apply (insert + update + delete)
const dstPs = new DatabaseSync(':memory:');
dstPs.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);');
const appliedPs = dstPs.applyChangeset(ps);
const dstPsRows = dstPs
  .prepare('SELECT id, name, score, hex(raw) AS rawHex FROM items ORDER BY id')
  .all();

// 5. backup() API with destination file and progress callback
const progressCalls = [];
const totalPages = await backup(src, bkpPath, {
  rate: 1,
  progress(info) {
    progressCalls.push(info);
  },
});
const bkpDb = new DatabaseSync(bkpPath, { readOnly: true });
const bkpRows = bkpDb
  .prepare('SELECT id, name, score, hex(raw) AS rawHex FROM items ORDER BY id')
  .all();

bkpDb.close();
dstPs.close();
dst.close();
src.close();

console.log(
  JSON.stringify({
    isSessionInstance,
    csHex: Buffer.from(cs).toString('hex'),
    psHex: Buffer.from(ps).toString('hex'),
    applied1,
    dstRowsAfter1,
    filteredOut,
    afterFilter,
    seenConflicts,
    omitRes,
    afterOmit,
    abortRes,
    afterAbort,
    replaceRes,
    afterReplace,
    appliedPs,
    dstPsRows,
    backupPagesPositive: totalPages > 0,
    backupRows: bkpRows,
    progressValid: progressCalls.every(
      (p) => typeof p.totalPages === 'number' && typeof p.remainingPages === 'number',
    ),
  }),
);
