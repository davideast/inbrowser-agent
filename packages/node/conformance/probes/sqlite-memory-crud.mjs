import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);');
const ins = db.prepare('INSERT INTO t (name) VALUES (?)');
ins.run('alice');
ins.run('bob');
const rows = db.prepare('SELECT id, name FROM t ORDER BY id').all();
db.close();
console.log(JSON.stringify({ rows }));
