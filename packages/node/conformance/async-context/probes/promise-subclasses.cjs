'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  class MyPromise extends Promise {}
  class SpeciesPromise extends Promise {
    static get [Symbol.species]() {
      return Promise;
    }
  }

  const out = {};
  const mp = new MyPromise((resolve) => resolve(7));
  out.instanceofPromise = mp instanceof Promise;
  out.instanceofMy = mp instanceof MyPromise;
  out.plainNotMy = Promise.resolve(1) instanceof MyPromise;
  out.resolvedIsMy = MyPromise.resolve(9) instanceof MyPromise;

  try {
    const chained = mp.then((v) => ({ v, store: cur() }));
    out.chainedIsMy = chained instanceof MyPromise;
    out.chainedVal = await als.run('sub-await', async () => {
      const r = await chained;
      return { r, after: cur() };
    });
  } catch (err) {
    out.chainedErr = { name: err?.name ?? null, code: err?.code ?? null };
  }

  try {
    out.awaitedSub = await als.run('sub-direct', async () => {
      const v = await new MyPromise((resolve) => setTimeout(() => resolve(11), 5));
      return { v, after: cur() };
    });
  } catch (err) {
    out.awaitedSubErr = { name: err?.name ?? null, code: err?.code ?? null };
  }

  try {
    const sp = SpeciesPromise.resolve(3).then((v) => v + 1);
    out.speciesIsPlain = sp.constructor === Promise;
    out.speciesVal = await sp;
  } catch (err) {
    out.speciesErr = { name: err?.name ?? null, code: err?.code ?? null };
  }

  console.log(JSON.stringify(out));
}

main();
