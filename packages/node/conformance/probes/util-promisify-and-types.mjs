import { createSecretKey, webcrypto } from 'node:crypto';
import * as utilNs from 'node:util';
import util from 'node:util';

const { promisify, callbackify, types } = util;

function asyncAdd(a, b, cb) {
  queueMicrotask(() => cb(null, a + b));
}
function asyncFail(err, cb) {
  queueMicrotask(() => cb(err));
}
function withCustom(x, cb) {
  cb(null, x);
}
withCustom[promisify.custom] = async (x) => x * 10;

const sum = await promisify(asyncAdd)(19, 23);
const customVal = await promisify(withCustom)(4);
let errMsg = null;
try {
  await promisify(asyncFail)(new Error('boom'));
} catch (err) {
  errMsg = err.message;
}

const cbOk = await new Promise((resolve) => {
  callbackify(async (x) => x + 1)(5, (err, val) => resolve({ err, val }));
});
const cbFalsy = await new Promise((resolve) => {
  callbackify(async () => {
    throw null;
  })((err) => resolve({ code: err?.code ?? null, reason: err?.reason }));
});

const rawKey = new Uint8Array(16).fill(3);
const secretKey = createSecretKey(rawKey);
const cryptoKey = await webcrypto.subtle.importKey(
  'raw',
  rawKey,
  { name: 'HMAC', hash: 'SHA-256' },
  true,
  ['sign'],
);

function getArgs() {
  // biome-ignore lint/style/noArguments: testing util.types.isArgumentsObject
  return arguments;
}
function* genFn() {
  yield 1;
}
async function asyncFn() {
  return 1;
}

const ab = new ArrayBuffer(8);
const f16 = new Float16Array(2);
const f32 = new Float32Array(2);
const map = new Map();
const set = new Set();

console.log(
  JSON.stringify({
    sum,
    customVal,
    errMsg,
    cbOk,
    cbFalsy,
    predicates: {
      f16True: types.isFloat16Array(f16),
      f16False: types.isFloat16Array(f32),
      u8: types.isUint8Array(rawKey),
      typed: types.isTypedArray(f16),
      ab: types.isArrayBuffer(ab),
      abv: types.isArrayBufferView(new DataView(ab)),
      dv: types.isDataView(new DataView(ab)),
      date: types.isDate(new Date()),
      regexp: types.isRegExp(/abc/),
      map: types.isMap(map),
      set: types.isSet(set),
      mapIter: types.isMapIterator(map.entries()),
      setIter: types.isSetIterator(set.values()),
      weakMap: types.isWeakMap(new WeakMap()),
      weakSet: types.isWeakSet(new WeakSet()),
      promise: types.isPromise(Promise.resolve(1)),
      asyncFn: types.isAsyncFunction(asyncFn),
      genFn: types.isGeneratorFunction(genFn),
      genObj: types.isGeneratorObject(genFn()),
      nativeErr: types.isNativeError(new TypeError('t')),
      boxedStr: types.isBoxedPrimitive(Object('s')),
      boxedNum: types.isBoxedPrimitive(Object(1)),
      boxedBool: types.isBoxedPrimitive(Object(true)),
      boxedBigInt: types.isBoxedPrimitive(Object(1n)),
      bigIntObj: types.isBigIntObject(Object(1n)),
      boxedSym: types.isBoxedPrimitive(Object(Symbol('x'))),
      i64: types.isBigInt64Array(new BigInt64Array(1)),
      u64: types.isBigUint64Array(new BigUint64Array(1)),
      args: types.isArgumentsObject(getArgs(1, 2)),
      modNs: types.isModuleNamespaceObject(utilNs),
      keyObj: types.isKeyObject(secretKey),
      cryptoKey: types.isCryptoKey(cryptoKey),
    },
  }),
);
