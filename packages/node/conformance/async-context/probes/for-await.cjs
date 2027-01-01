'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

function makeAsyncIter(values, log, opts = {}) {
  let i = 0;
  return {
    [Symbol.asyncIterator]() {
      return {
        next() {
          log.push('next:' + i + ':' + cur());
          if (opts.rejectAt === i) {
            i++;
            return Promise.reject(new Error('next-fail'));
          }
          if (i >= values.length) return Promise.resolve({ value: undefined, done: true });
          const value = values[i++];
          return Promise.resolve({ value, done: false });
        },
        return() {
          log.push('ret-start:' + cur());
          if (opts.returnRejects) {
            return Promise.reject(new Error('ret-fail'));
          }
          return new Promise((resolve) => {
            setTimeout(() => {
              log.push('ret-done:' + cur());
              resolve({ value: undefined, done: true });
            }, 5);
          });
        },
      };
    },
  };
}

async function main() {
  const out = {};

  // 1. Sync iterable of values and promises (with break calling sync return()).
  out.syncIter = await als.run('sync-it', async () => {
    const log = [];
    const items = [1, Promise.resolve(2), 3];
    let i = 0;
    const iterable = {
      [Symbol.iterator]() {
        return {
          next() {
            return i < items.length ? { value: items[i++], done: false } : { done: true };
          },
          return() {
            log.push('sync-ret:' + cur());
            return { value: Promise.resolve('closed'), done: true };
          },
        };
      },
    };
    for await (const x of iterable) {
      log.push('v:' + x + ':' + cur());
      if (x === 2) break;
    }
    log.push('after:' + cur());
    return log;
  });

  // 2. break awaits return() and preserves ALS.
  out.onBreak = await als.run('brk', async () => {
    const log = [];
    for await (const x of makeAsyncIter(['a', 'b', 'c'], log)) {
      log.push('body:' + x + ':' + cur());
      if (x === 'b') break;
    }
    log.push('after:' + cur());
    return log;
  });

  // 3. throw in body calls return(); original error wins even if return() rejects.
  out.onThrow = await als.run('thr', async () => {
    const log = [];
    let caught = null;
    try {
      for await (const x of makeAsyncIter(['a', 'b'], log, { returnRejects: true })) {
        log.push('body:' + x + ':' + cur());
        throw new Error('body-fail');
      }
    } catch (err) {
      caught = { msg: err.message, store: cur() };
    }
    return { log, caught };
  });

  // 4. return() rejecting on break IS propagated.
  out.breakReturnReject = await als.run('brk-rej', async () => {
    const log = [];
    try {
      for await (const x of makeAsyncIter(['a', 'b'], log, { returnRejects: true })) {
        log.push('body:' + x);
        break;
      }
      return { log, caught: null };
    } catch (err) {
      return { log, caught: { msg: err.message, store: cur() } };
    }
  });

  // 5. return from enclosing async function awaits iterator.return().
  out.onReturn = await als.run('ret', async () => {
    const log = [];
    async function inner() {
      for await (const x of makeAsyncIter([10, 20], log)) {
        log.push('body:' + x + ':' + cur());
        return 'early:' + x;
      }
      return 'late';
    }
    const val = await inner();
    log.push('caller:' + val + ':' + cur());
    return log;
  });

  // 6. next() rejecting does NOT call return().
  out.nextReject = await als.run('nrej', async () => {
    const log = [];
    let caught = null;
    try {
      for await (const x of makeAsyncIter(['a', 'b'], log, { rejectAt: 1 })) {
        log.push('body:' + x);
      }
    } catch (err) {
      caught = { msg: err.message, store: cur() };
    }
    return { log, caught };
  });

  // 7. Labeled for-await (continue outer, break outer) + destructuring + existing binding + var.
  out.labeled = await als.run('lbl', async () => {
    const log = [];
    outer: for await (const { k } of [{ k: 1 }, { k: 2 }, { k: 3 }]) {
      for await (const j of ['x', 'y']) {
        log.push(k + j + ':' + cur());
        if (k === 1 && j === 'x') continue outer;
        if (k === 2 && j === 'y') break outer;
      }
    }
    let existing = 0;
    for await (existing of [Promise.resolve(5), Promise.resolve(6)]) {
      log.push('ex:' + existing);
    }
    const closures = [];
    for await (const n of [1, 2, 3]) {
      closures.push(() => n);
    }
    // biome-ignore lint/style/noVar: intentionally tests var hoisting in for-await
    for await (var hoisted of [7, 8]) {
      void hoisted;
    }
    return { log, existing, closures: closures.map((f) => f()), hoisted };
  });

  // 8. enterWith inside loop body propagates across subsequent iterations, not outside.
  out.enterInLoop = await als.run('loop-0', async () => {
    const log = [];
    for await (const i of [1, 2, 3]) {
      log.push(i + ':' + cur());
      als.enterWith('loop-' + i);
    }
    log.push('end:' + cur());
    return log;
  });
  out.outside = cur();

  console.log(JSON.stringify(out));
}

main();
