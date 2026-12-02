import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import punycodeShim from '../../src/node-internal/punycode-shim';
import { toBuffer } from '../../src/node-internal/to-buffer-shim';
import { utilTypes } from '../../src/node-internal/util/types';

function captureArguments(..._args: unknown[]): IArguments {
  // biome-ignore lint/style/noArguments: testing util.types.isArgumentsObject on real arguments
  return arguments;
}

describe('process.js deduplicated shims', () => {
  it('matches Node 24 util.types internal-slot checks and rejects spoofed tags and proxies', () => {
    expect(Object.keys(utilTypes)).toHaveLength(43);

    const ab = new ArrayBuffer(8);
    const sab = new SharedArrayBuffer(8);
    const dv = new DataView(ab, 2, 4);
    const u8 = new Uint8Array(ab);
    const map = new Map([['a', 1]]);
    const set = new Set([1]);
    const wm = new WeakMap();
    const ws = new WeakSet();
    const date = new Date();
    const re = /abc/g;
    const args = captureArguments(1, 2);

    expect(utilTypes.isArrayBuffer(ab)).toBe(true);
    expect(utilTypes.isArrayBuffer(sab)).toBe(false);
    expect(utilTypes.isSharedArrayBuffer(sab)).toBe(true);
    expect(utilTypes.isSharedArrayBuffer(ab)).toBe(false);
    expect(utilTypes.isAnyArrayBuffer(ab)).toBe(true);
    expect(utilTypes.isAnyArrayBuffer(sab)).toBe(true);
    expect(utilTypes.isDataView(dv)).toBe(true);
    expect(utilTypes.isArrayBufferView(dv)).toBe(true);
    expect(utilTypes.isArrayBufferView(u8)).toBe(true);
    expect(utilTypes.isTypedArray(u8)).toBe(true);
    expect(utilTypes.isTypedArray(dv)).toBe(false);

    expect(utilTypes.isUint8Array(u8)).toBe(true);
    expect(utilTypes.isUint8ClampedArray(new Uint8ClampedArray(1))).toBe(true);
    expect(utilTypes.isUint16Array(new Uint16Array(1))).toBe(true);
    expect(utilTypes.isUint32Array(new Uint32Array(1))).toBe(true);
    expect(utilTypes.isInt8Array(new Int8Array(1))).toBe(true);
    expect(utilTypes.isInt16Array(new Int16Array(1))).toBe(true);
    expect(utilTypes.isInt32Array(new Int32Array(1))).toBe(true);
    expect(utilTypes.isFloat32Array(new Float32Array(1))).toBe(true);
    expect(utilTypes.isFloat64Array(new Float64Array(1))).toBe(true);
    expect(utilTypes.isBigInt64Array(new BigInt64Array(1))).toBe(true);
    expect(utilTypes.isBigUint64Array(new BigUint64Array(1))).toBe(true);
    const Float16Ctor = (globalThis as { Float16Array?: new (length: number) => ArrayBufferView })
      .Float16Array;
    if (typeof Float16Ctor === 'function') {
      expect(utilTypes.isFloat16Array(new Float16Ctor(1))).toBe(true);
      expect(utilTypes.isTypedArray(new Float16Ctor(1))).toBe(true);
    }

    expect(utilTypes.isMap(map)).toBe(true);
    expect(utilTypes.isSet(set)).toBe(true);
    expect(utilTypes.isWeakMap(wm)).toBe(true);
    expect(utilTypes.isWeakSet(ws)).toBe(true);
    expect(utilTypes.isDate(date)).toBe(true);
    expect(utilTypes.isRegExp(re)).toBe(true);
    expect(utilTypes.isRegExp(RegExp.prototype)).toBe(false);
    expect(utilTypes.isArgumentsObject(args)).toBe(true);
    expect(utilTypes.isPromise(Promise.resolve(1))).toBe(true);
    const thenable = Object.defineProperty({}, 'then', { value: () => {} });
    Object.defineProperty(thenable, 'catch', { value: () => {} });
    expect(utilTypes.isPromise(thenable)).toBe(false);

    // Boxed primitives vs unboxed primitives.
    expect(utilTypes.isNumberObject(Object(1))).toBe(true);
    expect(utilTypes.isNumberObject(1)).toBe(false);
    expect(utilTypes.isStringObject(Object('x'))).toBe(true);
    expect(utilTypes.isStringObject('x')).toBe(false);
    expect(utilTypes.isBooleanObject(Object(true))).toBe(true);
    expect(utilTypes.isBooleanObject(true)).toBe(false);
    expect(utilTypes.isBigIntObject(Object(1n))).toBe(true);
    expect(utilTypes.isBigIntObject(1n)).toBe(false);
    expect(utilTypes.isSymbolObject(Object(Symbol('s')))).toBe(true);
    expect(utilTypes.isSymbolObject(Symbol('s'))).toBe(false);
    expect(utilTypes.isBoxedPrimitive(Object(1))).toBe(true);
    expect(utilTypes.isBoxedPrimitive(Object(1n))).toBe(true);
    expect(utilTypes.isBoxedPrimitive({})).toBe(false);

    // Detached ArrayBuffer and DataView remain recognized.
    const detachable = new ArrayBuffer(4);
    const detachedView = new DataView(detachable);
    structuredClone(detachable, { transfer: [detachable] });
    expect(utilTypes.isArrayBuffer(detachable)).toBe(true);
    expect(utilTypes.isDataView(detachedView)).toBe(true);

    // Spoofed Symbol.toStringTag and Proxy wrappers return false.
    expect(utilTypes.isMap({ [Symbol.toStringTag]: 'Map' })).toBe(false);
    expect(utilTypes.isSet({ [Symbol.toStringTag]: 'Set' })).toBe(false);
    expect(utilTypes.isWeakMap({ [Symbol.toStringTag]: 'WeakMap' })).toBe(false);
    expect(utilTypes.isWeakSet({ [Symbol.toStringTag]: 'WeakSet' })).toBe(false);
    expect(utilTypes.isDate({ [Symbol.toStringTag]: 'Date' })).toBe(false);
    expect(utilTypes.isRegExp({ [Symbol.toStringTag]: 'RegExp' })).toBe(false);
    expect(utilTypes.isArrayBuffer({ [Symbol.toStringTag]: 'ArrayBuffer' })).toBe(false);
    expect(utilTypes.isDataView({ [Symbol.toStringTag]: 'DataView' })).toBe(false);
    expect(utilTypes.isArgumentsObject({ [Symbol.toStringTag]: 'Arguments' })).toBe(false);
    expect(utilTypes.isMap(new Proxy(map, {}))).toBe(false);
    expect(utilTypes.isRegExp(new Proxy(re, {}))).toBe(false);
    expect(utilTypes.isUint8Array(new Proxy(u8, {}))).toBe(false);
    expect(utilTypes.isArrayBuffer(new Proxy(ab, {}))).toBe(false);
  });

  it('converts buffers, strings, views, and byte arrays in toBuffer and rejects invalid inputs', () => {
    const buf = Buffer.from('hello');
    expect(toBuffer(buf).toString('utf8')).toBe('hello');
    expect(toBuffer('6869', 'hex').toString('utf8')).toBe('hi');

    const backing = new Uint8Array([10, 20, 30, 40, 50]);
    expect(Array.from(toBuffer(backing.subarray(1, 4)))).toEqual([20, 30, 40]);
    expect(Array.from(toBuffer(new DataView(backing.buffer, 2, 2)))).toEqual([30, 40]);
    expect(toBuffer(new Uint8Array(0)).byteLength).toBe(0);
    expect(Array.from(toBuffer([0, 127, 255]))).toEqual([0, 127, 255]);

    expect(() => toBuffer([-1])).toThrow(RangeError);
    expect(() => toBuffer([256])).toThrow(RangeError);
    expect(() => toBuffer([1.5])).toThrow(RangeError);
    expect(() => toBuffer([Number.NaN])).toThrow(RangeError);
    expect(() => toBuffer(123)).toThrow(TypeError);
    expect(() => toBuffer(null)).toThrow(TypeError);
  });

  it('round-trips IDNA labels via punycode-shim', () => {
    expect(punycodeShim.toASCII('b\u00fccher.example')).toBe('xn--bcher-kva.example');
    expect(punycodeShim.toUnicode('xn--bcher-kva.example')).toBe('b\u00fccher.example');
  });
});
