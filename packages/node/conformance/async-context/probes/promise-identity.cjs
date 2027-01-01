'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { types } = require('node:util');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function sample(a, b = 1) {
  await null;
  return a + b;
}

async function noAwait(x) {
  return x;
}

async function main() {
  const p = sample(2);
  const p0 = noAwait(5);
  let newThrowsTypeError = false;
  try {
    new sample(1);
  } catch (err) {
    newThrowsTypeError = err instanceof TypeError;
  }

  // Created in A, .then/.catch/.finally attached in B, settled in C.
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const createdInA = als.run('A', async () => {
    const before = cur();
    await gate;
    return { before, after: cur() };
  });
  const attachedInB = als.run('B', () => createdInA.then((res) => ({ res, inThen: cur() })));
  let finallyStore = 'unset';
  const finInB = als.run('B-fin', () =>
    createdInA.finally(() => {
      finallyStore = cur();
    }),
  );
  const protoThenInB = als.run('B-proto', () =>
    Promise.prototype.then.call(createdInA, () => cur()),
  );
  als.run('C', () => release());

  // Rejection attached in B.
  let failGate;
  const rejGate = new Promise((_, rej) => {
    failGate = rej;
  });
  const failingInA = als.run('A-rej', async () => {
    await rejGate;
  });
  const caughtInB = als.run('B-catch', () =>
    failingInA.catch((err) => ({ msg: err.message, inCatch: cur() })),
  );
  als.run('C-rej', () => failGate(new Error('nope')));

  // Combinators over async functions.
  const combinators = await als.run('comb', async () => {
    const all = await Promise.all([
      als.run('c1', async () => {
        await null;
        return cur();
      }),
      als.run('c2', async () => {
        await null;
        return cur();
      }),
    ]);
    const settled = await Promise.allSettled([
      (async () => 'ok')(),
      (async () => {
        throw new Error('bad');
      })(),
    ]);
    const race = await Promise.race([(async () => 'fast')()]);
    const any = await Promise.any([
      (async () => {
        throw new Error('x');
      })(),
      (async () => 'win')(),
    ]);
    return {
      all,
      settled: settled.map((s) => s.status),
      race,
      any,
      after: cur(),
    };
  });

  // Host/WebCrypto promise awaited and chained with .then.
  const webCrypto = await als.run('wc', async () => {
    const dp = globalThis.crypto.subtle.digest('SHA-256', new Uint8Array([1, 2, 3]));
    const isInst = dp instanceof Promise;
    const thenStore = await als.run('wc-then', () => dp.then(() => cur()));
    const buf = await dp;
    return { isInst, thenStore, bytes: buf.byteLength, after: cur() };
  });

  await finInB;
  const out = {
    instanceofPromise: p instanceof Promise,
    ctorIsPromise: p.constructor === Promise,
    protoIsPromiseProto: Object.getPrototypeOf(p) === Promise.prototype,
    resolveSameRef: Promise.resolve(p) === p,
    noAwaitCtorIsPromise: p0.constructor === Promise,
    tag: Object.prototype.toString.call(p),
    isPromise: types.isPromise(p),
    isAsyncFn: types.isAsyncFunction(sample),
    isGenFn: types.isGeneratorFunction(sample),
    fnCtorName: Object.getPrototypeOf(sample).constructor.name,
    fnName: sample.name,
    fnLength: sample.length,
    newThrowsTypeError,
    values: [await p, await p0],
    attachedInB: await attachedInB,
    finallyStore,
    protoThenInB: await protoThenInB,
    caughtInB: await caughtInB,
    combinators,
    webCrypto,
  };

  console.log(JSON.stringify(out));
}

main();
