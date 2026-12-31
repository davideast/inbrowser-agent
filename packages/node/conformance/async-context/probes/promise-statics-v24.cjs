'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const out = {
    hasWithResolvers: typeof Promise.withResolvers === 'function',
    hasTry: typeof Promise.try === 'function',
  };

  if (out.hasWithResolvers) {
    const { promise, resolve } = als.run('wr-create', () => Promise.withResolvers());
    const thenP = als.run('wr-then', () => promise.then((v) => ({ v, store: cur() })));
    als.run('wr-resolve', () => resolve(123));
    out.withResolvers = await thenP;
    out.wrIsPromise = promise instanceof Promise;
  }

  if (out.hasTry) {
    out.trySync = await als.run('try-ok', () =>
      Promise.try((a, b) => ({ sum: a + b, store: cur() }), 2, 3),
    );
    out.tryThrow = await als.run('try-err', () =>
      Promise.try(() => {
        throw new Error('boom');
      }).catch((err) => ({ msg: err.message, store: cur() })),
    );
  }

  console.log(JSON.stringify(out));
}

main();
