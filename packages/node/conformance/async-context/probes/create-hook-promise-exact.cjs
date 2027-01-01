'use strict';
const { createHook, executionAsyncId } = require('node:async_hooks');

function trace(run) {
  return new Promise((done) => {
    setTimeout(() => {
      const ids = new Map();
      const root = executionAsyncId();
      ids.set(root, 0);
      let next = 1;
      const label = (id) => {
        if (!ids.has(id)) ids.set(id, next++);
        return ids.get(id);
      };
      const tracked = new Set();
      const log = [];
      const hook = createHook({
        init(id, type, trig) {
          if (type !== 'PROMISE') return;
          tracked.add(id);
          log.push(`i:${label(id)}<${ids.has(trig) ? ids.get(trig) : 'ext'}`);
        },
        before(id) {
          if (tracked.has(id)) log.push(`b:${label(id)}`);
        },
        after(id) {
          if (tracked.has(id)) log.push(`a:${label(id)}`);
        },
        promiseResolve(id) {
          if (tracked.has(id)) log.push(`r:${label(id)}`);
        },
      });
      hook.enable();
      run();
      setTimeout(() => {
        hook.disable();
        done(log);
      }, 15);
    }, 5);
  });
}

async function main() {
  const zero = await trace(() => {
    async function f() {
      return 1;
    }
    f();
  });
  const oneAwait = await trace(() => {
    async function f() {
      await null;
      return 2;
    }
    f();
  });
  const twoAwaitThen = await trace(() => {
    async function f() {
      await Promise.resolve(1);
      await null;
      return 3;
    }
    f().then(() => {});
  });
  const rejectCaught = await trace(() => {
    async function f() {
      try {
        await Promise.reject(new Error('x'));
      } catch {
        return 4;
      }
    }
    f();
  });
  console.log(JSON.stringify({ zero, oneAwait, twoAwaitThen, rejectCaught }));
}

main();
