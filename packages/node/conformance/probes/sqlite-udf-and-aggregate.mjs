import { DatabaseSync } from 'node:sqlite';

function catchErr(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return { name: err?.name ?? null, code: err?.code ?? null, message: err?.message ?? null };
  }
}

const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE vals (grp TEXT, n INTEGER, label TEXT, raw BLOB);');
const ins = db.prepare('INSERT INTO vals (grp, n, label, raw) VALUES (?, ?, ?, ?)');
ins.run('a', 10, 'hi', new Uint8Array([1, 2, 3]));
ins.run('a', 20, 'world', new Uint8Array([4, 5]));
ins.run('b', 7, null, null);
ins.run('b', 3, 'ok', new Uint8Array([]));

// Scalar UDFs: fixed arity, deterministic, varargs, useBigIntArguments, blob/null return
db.function('add_pair', { deterministic: true }, (x, y) => x + y);
db.function('sum_varargs', { varargs: true }, (...args) =>
  args.reduce((acc, v) => acc + (v ?? 0), 0),
);
db.function('big_inc', { useBigIntArguments: true }, (v) =>
  typeof v === 'bigint' ? v + 1n : null,
);
db.function('blob_len', (b) => (b === null ? -1 : b.byteLength));
db.function('make_blob', (n) => new Uint8Array([n, n + 1]));
db.function('boom_fn', () => {
  throw new RangeError('udf-failed');
});

const scalarResults = {
  addPair: db.prepare('SELECT add_pair(4, 9) AS v').get().v,
  varargs: db.prepare('SELECT sum_varargs(1, 2, 3, 4, NULL) AS v').get().v,
  bigInc: (() => {
    const s = db.prepare('SELECT big_inc(9007199254740993) AS v');
    s.setReadBigInts(true);
    return String(s.get().v);
  })(),
  blobLens: db
    .prepare('SELECT blob_len(raw) AS len FROM vals ORDER BY rowid')
    .all()
    .map((r) => r.len),
  madeBlobHex: Buffer.from(db.prepare('SELECT make_blob(65) AS b').get().b).toString('hex'),
  udfThrow: catchErr(() => db.prepare('SELECT boom_fn()').get()),
  wrongArity: catchErr(() => db.prepare('SELECT add_pair(1)').get())?.code ?? null,
};

// Aggregate UDFs: primitive start, factory start, result transform, GROUP BY, empty input, throw
db.aggregate('my_sum', {
  start: 0,
  step: (acc, v) => acc + v,
});

db.aggregate('collect_labels', {
  start: () => [],
  step: (acc, v) => {
    if (v !== null) acc.push(v);
    return acc;
  },
  result: (acc) => acc.join(','),
});

db.aggregate('var_agg', {
  varargs: true,
  start: 0,
  step: (acc, ...xs) => acc + xs.reduce((a, b) => a + b, 0),
});

db.aggregate('bad_agg', {
  start: 0,
  step: () => {
    throw new TypeError('agg-boom');
  },
});

db.exec('CREATE TABLE empty_t (x INTEGER);');

const aggResults = {
  totalSum: db.prepare('SELECT my_sum(n) AS s FROM vals').get().s,
  grouped: db
    .prepare(
      'SELECT grp, my_sum(n) AS s, collect_labels(label) AS labels FROM vals GROUP BY grp ORDER BY grp',
    )
    .all(),
  emptySum: db.prepare('SELECT my_sum(x) AS s FROM empty_t').get().s,
  emptyCollect: db.prepare('SELECT collect_labels(x) AS c FROM empty_t').get().c,
  varAgg: db.prepare('SELECT var_agg(n, 1) AS s FROM vals').get().s,
  aggThrow: catchErr(() => db.prepare('SELECT bad_agg(n) FROM vals').get()),
};

db.close();
console.log(JSON.stringify({ scalarResults, aggResults }));
