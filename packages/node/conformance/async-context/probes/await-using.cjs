'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

function asyncRes(name, log, opts = {}) {
  return {
    name,
    async [Symbol.asyncDispose]() {
      log.push('ad-start:' + name + ':' + cur());
      await new Promise((r) => setTimeout(r, 3));
      log.push('ad-end:' + name + ':' + cur());
      if (opts.throwMsg) throw new Error(opts.throwMsg);
    },
  };
}

function syncRes(name, log) {
  return {
    name,
    [Symbol.dispose]() {
      log.push('sd:' + name + ':' + cur());
    },
  };
}

async function main() {
  const out = {};

  // 1. Mixed using + await using LIFO order, sync fallback, null/undefined, ALS preserved.
  out.lifo = await als.run('au-1', async () => {
    const log = [];
    {
      await using a = asyncRes('a', log);
      using b = syncRes('b', log);
      await using c = syncRes('c-fallback', log);
      await using n = null;
      await using u = undefined;
      await null;
      log.push('body:' + [a.name, b.name, c.name, n, u === undefined].join(',') + ':' + cur());
    }
    log.push('after:' + cur());
    return log;
  });

  // 2. Early return awaits disposal before caller resumes.
  out.earlyReturn = await als.run('au-ret', async () => {
    const log = [];
    async function inner() {
      await using r = asyncRes('r', log);
      log.push('in:' + r.name + ':' + cur());
      return 'val';
    }
    const v = await inner();
    log.push('caller:' + v + ':' + cur());
    return log;
  });

  // 3. Throw in body + throw in disposer produces SuppressedError and keeps ALS.
  out.suppressed = await als.run('au-sup', async () => {
    const log = [];
    try {
      await using _r = asyncRes('bad', log, { throwMsg: 'dispose-err' });
      throw new Error('body-err');
    } catch (err) {
      return {
        log,
        name: err?.name ?? null,
        errorMsg: err?.error?.message ?? null,
        suppressedMsg: err?.suppressed?.message ?? null,
        store: cur(),
      };
    }
  });

  // 4. await using paired with als.withScope across await.
  out.withScope = await als.run('outer', async () => {
    const log = [];
    {
      using _sc = als.withScope('scoped');
      await using _r = asyncRes('in-scope', log);
      await null;
      log.push('mid:' + cur());
    }
    log.push('after:' + cur());
    return log;
  });

  console.log(JSON.stringify(out));
}

main();
