import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = process.env.CONFORMANCE_ROOT || '/work';
const dbPath = path.join(root, 'persist.db');
const writerScript = path.join(root, 'sqlite-writer.mjs');
const readerScript = path.join(root, 'sqlite-reader.mjs');

fs.writeFileSync(
  writerScript,
  `import { DatabaseSync } from 'node:sqlite';
const dbPath = process.argv[2];
const db = new DatabaseSync(dbPath);
db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL, note TEXT);');
const ins = db.prepare('INSERT INTO kv (k, v, note) VALUES (?, ?, ?)');
db.exec('BEGIN');
ins.run('alpha', 10, 'first');
ins.run('beta', 20, 'second');
db.exec('COMMIT');
db.exec('BEGIN');
ins.run('rolled_back', 99, 'nope');
db.exec('ROLLBACK');
db.prepare('UPDATE kv SET v = ? WHERE k = ?').run(25, 'beta');
db.close();
console.log('WRITER_OK');
`,
);

fs.writeFileSync(
  readerScript,
  `import { DatabaseSync } from 'node:sqlite';
const dbPath = process.argv[2];
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare('SELECT k, v, note FROM kv ORDER BY k').all();
let writeErr = null;
try {
  db.exec("INSERT INTO kv VALUES ('ro', 1, 'fail')");
} catch (err) {
  writeErr = { code: err?.code ?? null, errcode: err?.errcode ?? null };
}
const hasLoc = typeof db.location() === 'string' && db.location().endsWith('persist.db');
db.close();
console.log(JSON.stringify({ rows, writeErr, hasLoc }));
`,
);

function runNode(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: stdout.trim() }));
  });
}

const w = await runNode(writerScript, [dbPath]);
const r = await runNode(readerScript, [dbPath]);

// Append in parent process and confirm reopen sees all persisted state
const db = new DatabaseSync(dbPath);
db.prepare('INSERT INTO kv (k, v, note) VALUES (?, ?, ?)').run('gamma', 30, null);
db.close();

const r2 = await runNode(readerScript, [dbPath]);

console.log(
  JSON.stringify({
    writerExit: w.code,
    writerOut: w.stdout,
    fileExists: fs.existsSync(dbPath),
    reader1Exit: r.code,
    reader1: JSON.parse(r.stdout),
    reader2Exit: r2.code,
    reader2: JSON.parse(r2.stdout),
  }),
);
