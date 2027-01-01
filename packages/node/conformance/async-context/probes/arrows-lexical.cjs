'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

function Holder(x) {
  const arrow = async () => {
    const before = {
      // biome-ignore lint/style/noArguments: tests lexical arguments in async arrow
      args: Array.from(arguments),
      nt: new.target ? new.target.name : null,
      self: this ? this.x : null,
      store: cur(),
    };
    await null;
    const nested = async (y) => {
      await null;
      return {
        // biome-ignore lint/style/noArguments: tests nested lexical arguments
        args: Array.from(arguments),
        nt: new.target ? new.target.name : null,
        self: this ? this.x : null,
        y,
        store: cur(),
      };
    };
    return { before, after: await nested(x * 10) };
  };
  if (new.target) {
    this.x = x;
    this.arrow = arrow;
    return;
  }
  return arrow;
}

class Parent {
  constructor(v) {
    this.v = v;
  }
  read() {
    return 'parent:' + this.v;
  }
}

class Child extends Parent {
  constructor(v) {
    super(v);
    this.fromCtor = async () => {
      const pre = super.read();
      await null;
      return {
        pre,
        post: super.read(),
        nt: new.target ? new.target.name : null,
        // biome-ignore lint/style/noArguments: tests constructor arguments in async arrow
        args: Array.from(arguments),
        store: cur(),
      };
    };
  }
  async method(a) {
    const inner = async () => {
      await null;
      return {
        a,
        // biome-ignore lint/style/noArguments: tests async method arguments in async arrow
        args: Array.from(arguments),
        sup: super.read(),
        self: this.v,
        nt: new.target === undefined,
        store: cur(),
      };
    };
    return await inner();
  }
}

async function main() {
  const concise = async (x) => await Promise.resolve(x + ':' + cur());
  const conciseObj = async (x) => ({ x: await x, store: cur() });
  const hNew = new Holder(3, 'extra');
  const hCall = Holder.call({ x: 5 }, 5, 'plain');
  const child = new Child(9, 'c2');

  const out = await als.run('arr', async () => ({
    withNew: await hNew.arrow(),
    withoutNew: await hCall(),
    fromCtor: await child.fromCtor(),
    fromMethod: await child.method('m1', 'm2'),
    concise: await concise('ok'),
    conciseObj: await conciseObj(Promise.resolve(42)),
  }));

  console.log(JSON.stringify(out));
}

main();
