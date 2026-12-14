import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canHaveBrand, isPlainUnbranded, isReparentTrackingActive } from '../../src/brand-tracking';
import { isAnyArrayBuffer, isArrayBuffer, isSharedArrayBuffer } from '../../src/buffer-checks';
import { getViewInfo } from '../../src/crypto-args';
import { isCryptoKey } from '../../src/crypto-keys';
import {
  installNullProtoCtorTracking,
  previewEntries,
} from '../../src/node-internal/internal-binding';
import { primordials } from '../../src/node-internal/primordials';
import { utilTypes } from '../../src/node-internal/util/types';
import { snapshotThreadValue } from '../../src/thread-clone';
import { Deserializer, Serializer, deserialize, serialize } from '../../src/v8-serialize';

interface SavedDescriptor {
  target: object;
  key: PropertyKey;
  desc: PropertyDescriptor | undefined;
}

const saved: SavedDescriptor[] = [];

function save(target: object, key: PropertyKey): void {
  saved.push({ target, key, desc: Object.getOwnPropertyDescriptor(target, key) });
}

function roundTripBare(value: unknown): unknown {
  const ser = new Serializer();
  ser.writeHeader();
  ser.writeValue(value);
  const des = new Deserializer(ser.releaseBuffer());
  des.readHeader();
  return des.readValue();
}

describe('brand-tracking and non-throwing brand checks', () => {
  beforeAll(() => {
    const mapIterProto = Object.getPrototypeOf(new Map().entries()) as object;
    const setIterProto = Object.getPrototypeOf(new Set().values()) as object;
    save(Object, 'setPrototypeOf');
    save(Reflect, 'setPrototypeOf');
    save(Reflect, 'construct');
    save(Object.prototype, '__proto__');
    for (const k of ['entries', 'keys', 'values', Symbol.iterator] as const) {
      save(Map.prototype, k);
      save(Set.prototype, k);
    }
    save(mapIterProto, 'next');
    save(setIterProto, 'next');
    installNullProtoCtorTracking();
  });

  afterAll(() => {
    for (let i = saved.length - 1; i >= 0; i--) {
      const { target, key, desc } = saved[i]!;
      if (desc) Object.defineProperty(target, key, desc);
    }
  });

  it('activates tracking and preserves Reflect.construct metadata and validation', () => {
    expect(isReparentTrackingActive()).toBe(true);
    expect(Reflect.construct.name).toBe('construct');
    expect(Reflect.construct.length).toBe(2);
    expect(() =>
      Reflect.construct(Map, [], undefined as unknown as new (...args: unknown[]) => unknown),
    ).toThrow(TypeError);
    expect(isPlainUnbranded({})).toBe(true);
    expect(isPlainUnbranded(Object.create(null))).toBe(true);
    expect(canHaveBrand({}, Map.prototype)).toBe(false);
    expect(canHaveBrand(Object.create(null), Date.prototype)).toBe(false);
  });

  it('recognizes built-ins reparented via Object/Reflect.setPrototypeOf and __proto__', () => {
    const map = new Map<string, number>([['a', 1]]);
    Object.setPrototypeOf(map, null);
    expect(isPlainUnbranded(map)).toBe(false);
    expect(utilTypes.isMap(map)).toBe(true);
    expect(utilTypes.isSet(map)).toBe(false);
    expect(previewEntries(map)).toEqual(['a', 1]);
    expect(deserialize(serialize(map))).toEqual(new Map([['a', 1]]));

    const date = new Date(12345);
    Object.setPrototypeOf(date, Object.prototype);
    expect(isPlainUnbranded(date)).toBe(false);
    expect(utilTypes.isDate(date)).toBe(true);
    expect(deserialize(serialize(date))).toEqual(new Date(12345));

    const set = new Set([1, 2]);
    expect(Reflect.setPrototypeOf(set, null)).toBe(true);
    expect(utilTypes.isSet(set)).toBe(true);
    expect(deserialize(serialize(set))).toEqual(new Set([1, 2]));

    const protoSetter = Object.getOwnPropertyDescriptor(Object.prototype, '__proto__')?.set;
    expect(typeof protoSetter).toBe('function');
    const re = /abc/gi;
    protoSetter!.call(re, null);
    expect(utilTypes.isRegExp(re)).toBe(true);
    expect(deserialize(serialize(re))).toEqual(/abc/gi);

    const ab = new ArrayBuffer(8);
    protoSetter!.call(ab, Object.prototype);
    expect(isArrayBuffer(ab)).toBe(true);
    expect(isAnyArrayBuffer(ab)).toBe(true);
    expect(isSharedArrayBuffer(ab)).toBe(false);
    expect(utilTypes.isArrayBuffer(ab)).toBe(true);
    expect((roundTripBare(ab) as ArrayBuffer).byteLength).toBe(8);

    const wm = new WeakMap();
    Object.setPrototypeOf(wm, null);
    expect(utilTypes.isWeakMap(wm)).toBe(true);
    expect(() => serialize(wm)).toThrow(/WeakMap/);

    const ws = new WeakSet();
    Object.setPrototypeOf(ws, Object.prototype);
    expect(utilTypes.isWeakSet(ws)).toBe(true);
    expect(() => serialize(ws)).toThrow(/WeakSet/);
  });

  it('recognizes Reflect.construct with mismatched newTarget and reparented subclass chains', () => {
    const rcMap = Reflect.construct(Map, [], Object) as object;
    Map.prototype.set.call(rcMap, 'k', 'v');
    expect(Object.getPrototypeOf(rcMap)).toBe(Object.prototype);
    expect(utilTypes.isMap(rcMap)).toBe(true);
    expect(deserialize(serialize(rcMap))).toEqual(new Map([['k', 'v']]));

    const rcDate = Reflect.construct(Date, [999], Object) as object;
    expect(utilTypes.isDate(rcDate)).toBe(true);
    expect(deserialize(serialize(rcDate))).toEqual(new Date(999));

    const rcAb = Reflect.construct(ArrayBuffer, [4], Object) as object;
    expect(isArrayBuffer(rcAb)).toBe(true);

    class MyMap extends Map<string, number> {}
    const before = new MyMap([['x', 2]]);
    Object.setPrototypeOf(MyMap.prototype, Object.prototype);
    const after = new MyMap();
    Map.prototype.set.call(after, 'y', 3);
    expect(utilTypes.isMap(before)).toBe(true);
    expect(utilTypes.isMap(after)).toBe(true);
    expect(deserialize(serialize(before))).toEqual(new Map([['x', 2]]));

    class G extends Object {}
    class H extends G {}
    Object.setPrototypeOf(G, Map);
    const g = new G();
    const h = new H();
    expect(utilTypes.isMap(g)).toBe(true);
    expect(utilTypes.isMap(h)).toBe(true);
    expect(deserialize(serialize(g))).toEqual(new Map());

    const SafeMap = primordials.SafeMap as new <K, V>(
      entries?: readonly (readonly [K, V])[],
    ) => Map<K, V>;
    const sm = new SafeMap([['s', 7]]);
    expect(utilTypes.isMap(sm)).toBe(true);
  });

  it('handles legacy branded boxed-primitive prototypes and rejects forged prototypes', () => {
    expect(isPlainUnbranded(Boolean.prototype)).toBe(false);
    expect(isPlainUnbranded(Number.prototype)).toBe(false);
    expect(isPlainUnbranded(String.prototype)).toBe(false);
    expect(utilTypes.isBooleanObject(Boolean.prototype)).toBe(true);
    expect(utilTypes.isNumberObject(Number.prototype)).toBe(true);
    expect(utilTypes.isStringObject(String.prototype)).toBe(true);
    expect(utilTypes.isDate(Number.prototype)).toBe(false);
    expect(canHaveBrand(Object(1) as object, Date.prototype)).toBe(false);
    expect(deserialize(serialize(Number.prototype))).toEqual(Object(0));
    expect(deserialize(serialize(Boolean.prototype))).toEqual(Object(false));
    expect(deserialize(serialize(String.prototype))).toEqual(Object(''));

    const fakeDate = Object.create(Date.prototype) as object;
    const fakeMap = Object.create(Map.prototype) as object;
    const fakeAb = Object.create(ArrayBuffer.prototype) as object;
    expect(utilTypes.isDate(fakeDate)).toBe(false);
    expect(utilTypes.isMap(fakeMap)).toBe(false);
    expect(utilTypes.isArrayBuffer(fakeAb)).toBe(false);
    expect(utilTypes.isRegExp(RegExp.prototype)).toBe(false);
    expect(deserialize(serialize(fakeDate))).toEqual({});
    expect(deserialize(serialize(fakeMap))).toEqual({});
  });

  it('handles Proxies, revoked Proxies, views, iterators, CryptoKey, and primitive clones', async () => {
    const mapProxy = new Proxy(new Map(), {});
    expect(utilTypes.isMap(mapProxy)).toBe(false);

    const throwingProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('boom');
        },
      },
    );
    expect(isPlainUnbranded(throwingProxy)).toBe(false);
    expect(utilTypes.isMap(throwingProxy)).toBe(false);
    expect(utilTypes.isArrayBuffer(throwingProxy)).toBe(false);

    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(utilTypes.isMap(revoked)).toBe(false);
    expect(utilTypes.isArrayBuffer(revoked)).toBe(false);
    expect(isCryptoKey(revoked)).toBe(false);
    expect(getViewInfo(revoked)).toBeUndefined();
    expect(getViewInfo([1, 2, 3])).toBeUndefined();

    const backing = new ArrayBuffer(4);
    const dv = new DataView(backing);
    dv.setUint32(0, 0x01020304);
    Object.setPrototypeOf(dv, null);
    expect(utilTypes.isDataView(dv)).toBe(true);
    expect(utilTypes.isTypedArray(dv)).toBe(false);
    const cloned = roundTripBare([backing, dv, dv]) as [ArrayBuffer, DataView, DataView];
    expect(cloned[1].buffer).toBe(cloned[0]);
    expect(cloned[2]).toBe(cloned[1]);
    expect(cloned[1].getUint32(0)).toBe(0x01020304);

    const iter = new Map([
      ['a', 1],
      ['b', 2],
    ]).entries();
    iter.next();
    expect(previewEntries(iter, true)).toEqual([['b', 2], true]);

    expect(isCryptoKey({})).toBe(false);
    expect(isCryptoKey(new Uint8Array(4))).toBe(false);
    expect(isCryptoKey([])).toBe(false);
    expect(isCryptoKey(new Error('x'))).toBe(false);
    const ck = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);
    expect(isCryptoKey(ck)).toBe(true);

    for (const prim of [null, undefined, 42, -0, 'hi', true, 10n]) {
      expect(Object.is(snapshotThreadValue(prim), prim)).toBe(true);
    }
    expect(() => snapshotThreadValue(Symbol('s'))).toThrow();
    expect(() => snapshotThreadValue(() => {})).toThrow();
  });
});
