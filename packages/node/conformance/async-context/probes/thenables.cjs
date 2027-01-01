'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;
const makeThenable = (fn) => Object.defineProperty({}, 'then', { value: fn });

async function main() {
  const out = {};

  // 1. Sync-resolving thenable: observes store inside then() and after await.
  out.syncResolve = await als.run('sync', async () => {
    let inThen = 'unset';
    const v = await makeThenable((resolve) => {
      inThen = cur();
      resolve(42);
    });
    return { inThen, v, after: cur() };
  });

  // 2. Async-resolving thenable resolved from a different store.
  out.asyncResolve = await als.run('outer-a', async () => {
    let inThen = 'unset';
    let inTimer = 'unset';
    const v = await makeThenable((resolve) => {
      inThen = cur();
      als.run('resolver-b', () => {
        setTimeout(() => {
          inTimer = cur();
          resolve('ok');
        }, 5);
      });
    });
    return { inThen, inTimer, v, after: cur() };
  });

  // 3. Sync throw inside then() before and after resolve(), plus double-call.
  out.throwInThen = await als.run('throw-t', async () => {
    let caught = null;
    try {
      await makeThenable(() => {
        throw new Error('boom-then');
      });
    } catch (err) {
      caught = { msg: err.message, store: cur() };
    }
    const afterResolveThrow = await makeThenable((resolve, reject) => {
      resolve('first');
      resolve('second');
      reject(new Error('ignored'));
      throw new Error('ignored-throw');
    });
    return { caught, afterResolveThrow, after: cur() };
  });

  // 4. Throwing `then` getter (must reject the await, not escape synchronously).
  out.throwingGetter = await als.run('getter', async () => {
    let getterStore = 'unset';
    const bad = Object.defineProperty({}, 'then', {
      get() {
        getterStore = cur();
        throw new Error('bad-getter');
      },
    });
    try {
      await bad;
      return { ok: false };
    } catch (err) {
      return { getterStore, msg: err.message, catchStore: cur() };
    }
  });

  // 5. Nested thenables and enterWith inside then() (must not leak to awaiter).
  out.nestedAndEnter = await als.run('nest', async () => {
    const seen = [];
    const inner = makeThenable((resolve) => {
      seen.push('inner:' + cur());
      resolve('deep');
    });
    const outer = makeThenable((resolve) => {
      seen.push('outer:' + cur());
      als.enterWith('inside-then');
      resolve(inner);
    });
    const v = await outer;
    seen.push('after:' + cur());
    return { v, seen };
  });

  // 6. Returning a thenable directly from an async function (before and after await).
  out.returnThenable = await als.run('ret-caller', async () => {
    const seen = [];
    async function retSync() {
      return makeThenable((resolve) => {
        seen.push('retSync:' + cur());
        resolve(1);
      });
    }
    async function retAfterAwait() {
      await null;
      als.enterWith('ret-entered');
      return makeThenable((resolve) => {
        seen.push('retAfter:' + cur());
        resolve(2);
      });
    }
    const p1 = als.run('ret-1', () => retSync());
    const p2 = als.run('ret-2', () => retAfterAwait());
    const [r1, r2] = await Promise.all([p1, p2]);
    return { r1, r2, seen, after: cur() };
  });

  // 7. Function with a `then` property, and non-thenable primitives/objects.
  out.misc = await als.run('misc', async () => {
    const fnThen = () => {};
    Object.defineProperty(fnThen, 'then', {
      value(resolve) {
        resolve('fn:' + cur());
      },
    });
    const nonCallable = Object.defineProperty({}, 'then', { value: 123 });
    return {
      fn: await fnThen,
      nonCallable: (await nonCallable) === nonCallable,
      undef: (await undefined) === undefined,
      nil: (await null) === null,
      zero: await 0,
      str: await 'hi',
      after: cur(),
    };
  });

  console.log(JSON.stringify(out));
}

main();
