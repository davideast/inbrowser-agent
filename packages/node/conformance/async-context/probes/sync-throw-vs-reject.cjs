'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const out = {};

  async function throwBefore() {
    throw new Error('pre');
  }
  const arrowThrow = async () => {
    throw new Error('arrow');
  };
  const obj = {
    async m() {
      throw new Error('method');
    },
  };
  async function enterThenThrow() {
    als.enterWith('entered-before-throw');
    throw new Error('ett');
  }
  async function throwAfter() {
    await null;
    als.enterWith('entered-after-await');
    throw new Error('post');
  }
  // biome-ignore lint/correctness/useYield: tests async generator throwing before any yield
  async function* genBodyThrow() {
    throw new Error('gen-body');
  }
  async function* genParamThrow(
    a = (() => {
      throw new Error('gen-param');
    })(),
  ) {
    yield a;
  }

  async function classify(fn) {
    let p;
    try {
      p = fn();
    } catch (err) {
      return { kind: 'sync', msg: err.message, store: cur() };
    }
    try {
      return { kind: 'ok', val: await p, store: cur() };
    } catch (err) {
      return { kind: 'reject', msg: err.message, store: cur() };
    }
  }

  out.cases = await als.run('base', async () => {
    const syncRun = await classify(() =>
      als.run('inner-sync', () => {
        throw new Error('sync-run');
      }),
    );
    const asyncRun = await classify(() =>
      als.run('inner-async', async () => {
        throw new Error('async-run');
      }),
    );
    const ett = await als.run('ett-caller', async () => {
      const p = enterThenThrow();
      const callerSync = cur();
      const msg = await p.catch((e) => e.message + ':' + cur());
      return { callerSync, msg, callerAfter: cur() };
    });
    const post = await als.run('post-caller', async () => {
      const p = throwAfter();
      const callerSync = cur();
      const msg = await p.catch((e) => e.message + ':' + cur());
      return { callerSync, msg, callerAfter: cur() };
    });
    const gbCall = (() => {
      try {
        const g = genBodyThrow();
        return { sync: false, g };
      } catch (err) {
        return { sync: true, msg: err.message };
      }
    })();
    const gb = gbCall.sync ? gbCall : await classify(() => gbCall.g.next());
    const gp = await classify(() => genParamThrow());
    return {
      throwBefore: await classify(throwBefore),
      arrowThrow: await classify(arrowThrow),
      methodThrow: await classify(() => obj.m()),
      syncRun,
      asyncRun,
      ett,
      post,
      gb,
      gp,
      after: cur(),
    };
  });

  console.log(JSON.stringify(out));
}

main();
