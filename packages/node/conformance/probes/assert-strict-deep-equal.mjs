import assert from 'node:assert/strict';
let code = null;
try {
  assert.deepEqual({ a: 1, b: [2, 3] }, { a: 1, b: [2, 4] });
} catch (err) {
  code = err?.code ?? null;
}
console.log(JSON.stringify({ code }));
