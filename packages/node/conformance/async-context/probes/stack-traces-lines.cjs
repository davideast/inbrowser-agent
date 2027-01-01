'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();

function topLine(err) {
  const lines = String(err.stack || '').split('\n');
  for (const line of lines) {
    const m = /probe\.cjs:(\d+):(\d+)/.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

function syncThrow() {
  return new Error('sync');
}

async function asyncLines() {
  const before = new Error('before');
  await null;
  const after = new Error('after');
  const sameLine = (await 1) ? new Error('same') : null;
  let inLoop = null;
  for await (const x of [1]) {
    if (x === 1) inLoop = new Error('loop');
  }
  let inCatch = null;
  let inFinally = null;
  try {
    await Promise.reject(new Error('rej'));
  } catch {
    inCatch = new Error('catch');
  } finally {
    await null;
    inFinally = new Error('finally');
  }
  const arrow = async () => {
    await null;
    return new Error('arrow');
  };
  const inArrow = await arrow();
  return {
    sync: topLine(syncThrow()),
    before: topLine(before),
    after: topLine(after),
    sameLine: topLine(sameLine),
    inLoop: topLine(inLoop),
    inCatch: topLine(inCatch),
    inFinally: topLine(inFinally),
    inArrow: topLine(inArrow),
    store: als.getStore(),
  };
}

als
  .run('stk', () => asyncLines())
  .then((out) => {
    console.log(JSON.stringify(out));
  });
