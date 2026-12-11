import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');
const actual = db.prepare('select sqlite_version() as v').get().v;
db.close();

const keys = ['node', 'brotli', 'sqlite', 'uvwasi', 'zlib', 'zstd'];
const present = Object.fromEntries(keys.map((k) => [k, process.versions[k]]));
const report = process.report.getReport().header.componentVersions;
const reportMatches = keys.every((k) => report[k] === process.versions[k]);

console.log(
  JSON.stringify({
    version: process.version,
    present,
    sqliteActual: actual,
    sqliteMatches: actual === process.versions.sqlite,
    hasAcorn: typeof process.versions.acorn === 'string' && process.versions.acorn.startsWith('8.'),
    reportMatches,
  }),
);
