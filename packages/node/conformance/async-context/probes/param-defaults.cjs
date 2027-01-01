'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

function boom() {
  throw new Error('default-boom');
}

async function callCheck(invoke) {
  let p;
  try {
    p = invoke();
  } catch (err) {
    return { mode: 'sync-throw', name: err.name, store: cur() };
  }
  try {
    return { mode: 'resolved', value: await p, store: cur() };
  } catch (err) {
    return { mode: 'rejected', name: err.name, store: cur() };
  }
}

async function fnDefaultThrow(a = boom()) {
  return a;
}
const arrowDefaultThrow = async (a = boom()) => a;
async function destructDefaultThrow({ a } = null) {
  return a;
}
// biome-ignore lint/correctness/noInvalidUseBeforeDeclaration: tests parameter default TDZ rejection
async function tdzDefault(a = b, b = 1) {
  return a + b;
}
const holder = {
  async m(a = boom()) {
    return a;
  },
};

async function enterInDefault(
  a = cur(),
  b = (() => {
    als.enterWith('from-param');
    return 2;
  })(),
) {
  const before = cur();
  await null;
  return { a, b, before, after: cur() };
}

async function asyncArrowInDefault(
  fn = async () => {
    await null;
    return cur();
  },
) {
  await null;
  return await fn();
}

function syncWithAsyncDefault(
  fn = async (x) => {
    await null;
    return x + ':' + cur();
  },
) {
  return fn('d');
}

// Non-keyword uses of `async` and `await` in CJS script mode.
const { takeAwaitParam } = require('./await-ident.cjs');
function takeAsyncParam(async) {
  return async + 1;
}
function asyncLabel() {
  let labeled = 0;
  // biome-ignore lint/suspicious/noConfusingLabels: tests async as a statement label
  async: {
    labeled = 1;
    break async;
  }
  return labeled;
}
function nonKeywordSyntax() {
  const async = 10;
  const o1 = { async: 1, await: 2 };
  const o2 = {
    async() {
      return 3;
    },
    await() {
      return 4;
    },
  };
  const labeled = asyncLabel();
  const str = 'async-worker-init await';
  const re = /async\s+await/;
  const tpl = `async ${async} await`;
  /* async function fake() { await 1; } */
  // await fake()
  return {
    async,
    o1Async: o1.async,
    o1Await: o1.await,
    oAsync: o2.async(),
    oAwait: o2.await(),
    labeled,
    strLen: str.length,
    reHit: re.test('async await'),
    tpl,
    p1: takeAsyncParam(4),
    p2: takeAwaitParam(5),
  };
}

async function main() {
  const out = await als.run('pd', async () => {
    const enterRes = await als.run('pd-outer', async () => {
      const p = enterInDefault();
      const callerSync = cur();
      const inner = await p;
      return { callerSync, inner, callerAfter: cur() };
    });
    return {
      fnThrow: await callCheck(() => fnDefaultThrow()),
      arrowThrow: await callCheck(() => arrowDefaultThrow()),
      destructThrow: await callCheck(() => destructDefaultThrow()),
      tdzThrow: await callCheck(() => tdzDefault()),
      methodThrow: await callCheck(() => holder.m()),
      enterRes,
      asyncInDef: await asyncArrowInDefault(),
      syncWithAsyncDef: await syncWithAsyncDefault(),
      nonKeyword: nonKeywordSyntax(),
    };
  });

  console.log(JSON.stringify(out));
}

main();
