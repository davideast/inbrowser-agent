'use strict';

function topPos(err) {
  const lines = String(err.stack || '').split('\n');
  for (const line of lines) {
    const m = /probe\.cjs:(\d+):(\d+)/.exec(line);
    if (m) return [Number(m[1]), Number(m[2])];
  }
  return null;
}

async function innerBoom() {
  await Promise.resolve();
  throw new Error('deep');
}

async function outerCaller() {
  await innerBoom();
}

async function main() {
  const plain = new Error('plain');
  await null;
  const afterAwait = new Error('after');
  const sameLine = (await 1) ? new Error('same') : null;
  const inArg = await Promise.resolve(new Error('arg'));
  let deepStack = '';
  try {
    await outerCaller();
  } catch (err) {
    deepStack = String(err.stack || '');
  }
  const out = {
    plain: topPos(plain),
    afterAwait: topPos(afterAwait),
    sameLine: topPos(sameLine),
    inArg: topPos(inArg),
    hasInnerName: deepStack.includes('innerBoom'),
    hasOuterAsyncFrame: deepStack.includes('outerCaller'),
  };
  console.log(JSON.stringify(out));
}

main();
