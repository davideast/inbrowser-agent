import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return { name: err?.name ?? null, code: err?.code ?? null };
  }
}

const basic = new AsyncLocalStorage();
const withOpts = new AsyncLocalStorage({ defaultValue: 42, name: 'req-store' });
const beforeDisable = withOpts.getStore();
withOpts.disable();
const afterDisable = withOpts.getStore();

// Experimental/standard run+exit+propagation path is exercised only when
// async context is active; default-boot unpropagated shim is ENOSYS per guide.
let propagation = 'unsupported';
try {
  withOpts.run(42, () => {});
  propagation = 'supported';
} catch (err) {
  if (err?.code !== 'ENOSYS') throw err;
}

let active = null;
if (propagation === 'supported') {
  const seen = [];
  await withOpts.run(7, async () => {
    seen.push(withOpts.getStore());
    await new Promise((r) => setTimeout(r, 2));
    seen.push(withOpts.getStore());
    withOpts.run(undefined, () => seen.push(withOpts.getStore() === undefined ? 'undef' : 'bad'));
    withOpts.exit(() => seen.push(withOpts.getStore() === undefined ? 'exit-undef' : 'bad'));
    seen.push(withOpts.getStore());
  });
  // run(defaultValue) inside run(99) then nested exit:
  withOpts.run(99, () => {
    withOpts.run(42, () => {
      seen.push('inner42:' + withOpts.getStore());
      withOpts.exit(() => seen.push('innerExit:' + String(withOpts.getStore())));
      seen.push('back42:' + withOpts.getStore());
    });
    seen.push('back99:' + withOpts.getStore());
  });
  // withScope + Symbol.dispose
  const sc = withOpts.withScope('scoped');
  seen.push(withOpts.getStore());
  sc[Symbol.dispose]();
  seen.push(withOpts.getStore());

  // enterWith / using-withScope across await does not write back into reused resources.
  const reused = new AsyncResource('reused');
  reused.runInAsyncScope(() => basic.enterWith('leaked?'));
  reused.runInAsyncScope(() => seen.push('reused:' + String(basic.getStore())));

  const bound = AsyncLocalStorage.bind(async (i) => {
    seen.push('bstart' + i + ':' + String(basic.getStore()));
    using _scope = basic.withScope('X' + i);
    await Promise.resolve();
    seen.push('bmid' + i + ':' + basic.getStore());
  });
  await bound(1);
  await bound(2);
  seen.push('bafter:' + String(basic.getStore()));

  // A leaky inner async with no run/dispose propagates to outer post-await in v24.
  async function leakyInner() {
    basic.enterWith('inner');
    await Promise.resolve();
  }
  async function leakyOuter() {
    await leakyInner();
    seen.push('outer:' + basic.getStore());
  }
  await AsyncLocalStorage.snapshot()(leakyOuter);
  seen.push('top-clean:' + String(basic.getStore()));

  // disable() is current-frame delete, not retroactive invalidation of exited runs.
  const dAls = new AsyncLocalStorage();
  const exitedTimer = new Promise((resolve) => {
    dAls.run('req', () => setTimeout(() => resolve(dAls.getStore() ?? null), 5));
  });
  dAls.disable();
  seen.push('exited:' + (await exitedTimer));

  await new Promise((resolve) => {
    dAls.run('outer', () => {
      queueMicrotask(() => seen.push('q1:' + String(dAls.getStore())));
      dAls.run('inner', () => dAls.disable());
      queueMicrotask(() => {
        seen.push('q2:' + String(dAls.getStore()));
        resolve();
      });
    });
  });

  // Top-level disable after exit-captured async leaves undefined, not defaultValue.
  const exitedUndef = new Promise((resolve) => {
    withOpts.exit(() =>
      setTimeout(() => resolve(withOpts.getStore() === undefined ? 'u' : 'bad'), 5),
    );
  });
  withOpts.disable();
  seen.push('exit-post-disable:' + (await exitedUndef));

  // Same-frame pre-queued microtask IS cleared by disable when no fork intervened.
  await new Promise((resolve) => {
    dAls.run('shared', () => {
      queueMicrotask(() => {
        seen.push('shared-q:' + String(dAls.getStore()));
        resolve();
      });
      dAls.disable();
    });
  });

  active = seen;
}

console.log(
  JSON.stringify({
    basicName: basic.name,
    basicStore: basic.getStore() === undefined ? 'undef' : 'bad',
    optsName: withOpts.name,
    coercedName: new AsyncLocalStorage({ name: 123 }).name,
    beforeDisable,
    afterDisable,
    badNull: catchCode(() => new AsyncLocalStorage(null)),
    badNum: catchCode(() => new AsyncLocalStorage(1)),
    badArr: catchCode(() => new AsyncLocalStorage([])),
    badSym: catchCode(() => new AsyncLocalStorage({ name: Symbol('bad') })),
    propagation,
    active,
  }),
);
