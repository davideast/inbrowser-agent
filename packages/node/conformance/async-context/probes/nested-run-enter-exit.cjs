'use strict';
const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const alsDef = new AsyncLocalStorage({ defaultValue: 'DEF' });
const cur = () => als.getStore() ?? null;

async function main() {
  const out = {};

  // 1. enterWith before first await leaks to sync caller; after first await does not.
  out.enterBeforeVsAfter = await als.run('root', async () => {
    async function beforeAwait() {
      als.enterWith('leak-pre');
      await null;
      return cur();
    }
    async function afterAwait() {
      await null;
      als.enterWith('no-leak-post');
      await null;
      return cur();
    }
    const r1 = await als.run('c1', async () => {
      const p = beforeAwait();
      const sync = cur();
      const inner = await p;
      return { sync, inner, after: cur() };
    });
    const r2 = await als.run('c2', async () => {
      const p = afterAwait();
      const sync = cur();
      const inner = await p;
      return { sync, inner, after: cur() };
    });
    return { r1, r2, back: cur() };
  });

  // 2. enterWith inside run() is restored by run()'s finally (even on throw).
  out.enterInRun = await als.run('outer', async () => {
    const p = als.run('inner', async () => {
      als.enterWith('mutated');
      await null;
      return cur();
    });
    const afterSync = cur();
    const inner = await p;
    return { afterSync, inner, afterAwait: cur() };
  });

  // 3. Object.is edge cases (NaN, -0 vs +0) and exit() with defaultValue.
  out.specialValues = {
    nan: als.run(Number.NaN, () => als.run(Number.NaN, () => Number.isNaN(als.getStore()))),
    negZero: als.run(-0, () => {
      const inner = als.run(0, () => Object.is(als.getStore(), 0));
      return [inner, Object.is(als.getStore(), -0)];
    }),
    exitDef: await alsDef.run('val', async () => {
      const inExit = await alsDef.exit(async () => {
        const pre = alsDef.getStore();
        await null;
        return [pre === undefined, alsDef.getStore() === undefined];
      });
      return { inExit, after: alsDef.getStore() };
    }),
    outsideDef: alsDef.getStore(),
  };

  // 4. disable() before/after await and in nested run.
  out.disable = await als.run('d-outer', async () => {
    const d1 = new AsyncLocalStorage();
    return d1.run('v1', async () => {
      const pre = d1.getStore() ?? null;
      await null;
      d1.disable();
      const mid = d1.getStore() ?? null;
      await null;
      const post = d1.getStore() ?? null;
      const nested = await d1.run('v2', async () => {
        await null;
        return d1.getStore() ?? null;
      });
      return { pre, mid, post, nested, outer: cur() };
    });
  });

  // 5. Interleaved async functions calling enterWith after await must NOT bleed
  // into already-queued microtasks, promise reactions, timers, immediates, or nextTick.
  out.interleaved = await new Promise((resolve) => {
    const seen = {};
    let pending = 0;
    const track = (k, fn) => {
      pending++;
      return () => {
        seen[k] = fn();
        if (--pending === 0) resolve(seen);
      };
    };
    const doneA = track('a', cur);
    const doneB = track('b', cur);
    const doneQ = track('q', cur);
    const doneQ2 = track('q2', cur);
    const doneP = track('p', cur);
    const doneNT = track('nt', cur);
    const doneImm = track('imm', cur);
    const doneT = track('t', cur);
    const doneWC = track('wc', cur);

    als.run('A', async () => {
      await null;
      als.enterWith('A-mut');
      await null;
      doneA();
    });
    queueMicrotask(doneQ);
    queueMicrotask(() => queueMicrotask(doneQ2));
    Promise.resolve().then(doneP);
    process.nextTick(doneNT);
    setImmediate(doneImm);
    setTimeout(doneT, 5);
    globalThis.crypto.subtle.digest('SHA-256', new Uint8Array([1])).then(doneWC);
    als.run('B', async () => {
      await null;
      als.enterWith('B-mut');
      doneB();
    });
  });
  out.interleaved = Object.fromEntries(
    Object.keys(out.interleaved)
      .sort()
      .map((k) => [k, out.interleaved[k]]),
  );

  // 6. bind, snapshot, AsyncResource.runInAsyncScope, and withScope.
  const bound = als.run('bound', () =>
    AsyncLocalStorage.bind(async () => {
      await null;
      return cur();
    }),
  );
  const snap = als.run('snap', () => AsyncLocalStorage.snapshot());
  const res = als.run('res', () => new AsyncResource('ProbeRes'));
  out.bindings = await als.run('other', async () => {
    const b = await bound();
    const s = await snap(async () => {
      await null;
      return cur();
    });
    const r = await res.runInAsyncScope(async () => {
      await null;
      return cur();
    });
    const sc = als.withScope('ws');
    await null;
    const inWs = cur();
    sc.dispose();
    return { b, s, r, inWs, after: cur() };
  });

  // 7. Re-check root/base store is still clean after all post-await enterWith calls.
  out.finalRoot = await new Promise((r) => setTimeout(() => r(cur()), 5));

  console.log(JSON.stringify(out));
}

main();
