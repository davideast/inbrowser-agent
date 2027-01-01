'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;
const sym = Symbol('op');
const key = 'dynKey';

class Base {
  constructor(tag) {
    this.tag = tag;
  }
  get label() {
    return 'base:' + this.tag;
  }
  async greet(x) {
    await null;
    return this.tag + ':' + x + ':' + cur();
  }
  static async info() {
    await null;
    return 'Base:' + cur();
  }
}

class Sub extends Base {
  #secret = 99;
  field = async (v) => {
    await null;
    return [this.tag, this.#secret, v, cur()];
  };
  static sfield = async () => {
    await null;
    return 'sf:' + cur();
  };
  async #pm() {
    await null;
    return [this.#secret, cur()];
  }
  static async #spm() {
    await null;
    return 'spm:' + cur();
  }
  static meta;
  static {
    Sub.meta = {
      spmCtor: Object.getPrototypeOf(Sub.#spm).constructor.name,
      greetCtor: Object.getPrototypeOf(Sub.prototype.greet).constructor.name,
    };
  }
  async greet(x) {
    const before = super.label;
    const parent = await super.greet(x);
    const after = super.label;
    const priv = await this.#pm();
    return { before, parent, after, priv, pmName: this.#pm.name, store: cur() };
  }
  async [sym]() {
    await null;
    return 'sym:' + this.tag + ':' + cur();
  }
  static async info() {
    // biome-ignore lint/complexity/noThisInStatic: tests super inside a static async method
    const p = await super.info();
    const sp = await Sub.#spm();
    return [p, sp, cur()];
  }
}

async function main() {
  const obj = {
    id: 'o1',
    async m() {
      await null;
      return this.id + ':' + cur();
    },
    async [key]() {
      await null;
      return 'dyn:' + this.id + ':' + cur();
    },
    async [sym]() {
      await null;
      return 'osym:' + cur();
    },
    async *g() {
      await null;
      yield this.id + ':' + cur();
    },
  };

  let a = null;
  a ??= async () => cur();
  let b = false;
  b ||= async () => cur();
  let c = true;
  c &&= async () => cur();
  const namedExpr = async function self(n) {
    if (n <= 0) return cur();
    await null;
    return self(n - 1);
  };

  const sub = new Sub('s1');
  const res = await als.run('cls', async () => {
    const genOut = [];
    for await (const v of obj.g()) genOut.push(v);
    return {
      greet: await sub.greet('hi'),
      subSym: await sub[sym](),
      field: await sub.field(7),
      sfield: await Sub.sfield(),
      sinfo: await Sub.info(),
      objM: await obj.m(),
      objDyn: await obj[key](),
      objSym: await obj[sym](),
      genOut,
      named: await namedExpr(2),
    };
  });

  const names = {
    greet: Sub.prototype.greet.name,
    subSym: Sub.prototype[sym].name,
    field: sub.field.name,
    sfield: Sub.sfield.name,
    objM: obj.m.name,
    objDyn: obj[key].name,
    objSym: obj[sym].name,
    objG: obj.g.name,
    objGCtor: Object.getPrototypeOf(obj.g).constructor.name,
    a: a.name,
    b: b.name,
    c: c.name,
    namedExpr: namedExpr.name,
  };

  console.log(JSON.stringify({ meta: Sub.meta, names, res }));
}

main();
