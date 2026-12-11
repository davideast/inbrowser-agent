import { AsyncLocalStorage } from 'node:async_hooks';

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
