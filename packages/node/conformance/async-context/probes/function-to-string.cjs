'use strict';

function plainSync(a) {
  return a + 1;
}

async function asyncNoAwait(x) {
  return x;
}

async function asyncWithAwait(x) {
  return await x;
}

const asyncArrow = async (x) => await x;

async function* asyncGen(x) {
  yield await x;
}

class Box {
  async m(x) {
    return await x;
  }
}

const obj = {
  async m(x) {
    return await x;
  },
};

const show = (fn) => Function.prototype.toString.call(fn);

console.log(
  JSON.stringify({
    plainSync: show(plainSync),
    asyncNoAwait: show(asyncNoAwait),
    asyncWithAwait: show(asyncWithAwait),
    asyncArrow: show(asyncArrow),
    asyncGen: show(asyncGen),
    classMethod: show(Box.prototype.m),
    objMethod: show(obj.m),
    startsWithAsync: [
      show(asyncNoAwait).startsWith('async '),
      show(asyncWithAwait).startsWith('async '),
      show(asyncArrow).startsWith('async '),
      show(asyncGen).startsWith('async '),
      show(Box.prototype.m).startsWith('async '),
      show(obj.m).startsWith('async '),
    ],
  }),
);
