// Browser-safe `internal/crypto/util` bridge enabling `util.inspect` parity on
// `KeyObject` and WebCrypto `CryptoKey` instances.
// Retained/adapted under the Node.js MIT license (vendor/node-v24.23.0/LICENSE).

import { KeyObject, getCleanCryptoKeySlots, isCryptoKey, isKeyObject } from '../../crypto-keys';

export const kKeyObject = Symbol('kKeyObject');

const customInspectSymbol = Symbol.for('nodejs.util.inspect.custom');
const kKeyType = Symbol('kKeyType');

type InspectFn = (value: unknown, options?: Record<string, unknown>) => string;

function invalidThis(expected: string): TypeError {
  return Object.assign(new TypeError(`Value of "this" must be of type ${expected}`), {
    code: 'ERR_INVALID_THIS',
  });
}

if (typeof globalThis.CryptoKey === 'function') {
  const cryptoKeyProto: object = globalThis.CryptoKey.prototype;

  if (!Object.getOwnPropertyDescriptor(cryptoKeyProto, customInspectSymbol)) {
    Object.defineProperty(cryptoKeyProto, customInspectSymbol, {
      value: function inspectCryptoKey(
        this: CryptoKey,
        depth: number,
        options: Record<string, unknown> | undefined,
        inspect?: InspectFn,
      ): unknown {
        if (!isCryptoKey(this)) throw invalidThis('CryptoKey');
        if (depth < 0 || typeof inspect !== 'function') return this;
        const slots = getCleanCryptoKeySlots(this);
        const nextDepth = typeof options?.depth === 'number' ? options.depth - 1 : null;
        return `CryptoKey ${inspect(
          {
            type: slots.type,
            extractable: slots.extractable,
            algorithm: slots.algorithm,
            usages: [...slots.usages],
          },
          { ...options, depth: nextDepth },
        )}`;
      },
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}

const keyObjectProto: object = KeyObject.prototype;
if (!Object.getOwnPropertyDescriptor(keyObjectProto, customInspectSymbol)) {
  Object.defineProperty(keyObjectProto, customInspectSymbol, {
    value: function inspectKeyObject(
      this: KeyObject,
      depth: number,
      options: Record<string, unknown> | undefined,
      inspect: InspectFn,
    ): unknown {
      if (!isKeyObject(this)) return this;
      if (depth < 0) return this;
      const proto: unknown = Object.getPrototypeOf(this);
      const safeProto = typeof proto === 'object' ? proto : null;
      const standIn = Object.setPrototypeOf({ [kKeyType]: this.type }, safeProto);
      return inspect(standIn, { ...options, getters: false, customInspect: false });
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
}
