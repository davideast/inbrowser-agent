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

console.log(
  JSON.stringify({
    basicName: basic.name,
    basicUndef: basic.getStore() === undefined,
    optsName: withOpts.name,
    coercedName: new AsyncLocalStorage({ name: 123 }).name,
    beforeDisable,
    afterDisable: withOpts.getStore(),
    badNull: catchCode(() => new AsyncLocalStorage(null)),
    badNum: catchCode(() => new AsyncLocalStorage(1)),
    badArr: catchCode(() => new AsyncLocalStorage([])),
    badSym: catchCode(() => new AsyncLocalStorage({ name: Symbol('bad') })),
  }),
);
