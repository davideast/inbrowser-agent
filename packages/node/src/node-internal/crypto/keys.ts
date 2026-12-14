// Browser-safe `internal/crypto/keys` bridge enabling `isDeepStrictEqual`
// parity on `KeyObject` and WebCrypto `CryptoKey` instances in Node.js v24.23.0
// `lib/internal/util/comparisons.js`.
// Retained/adapted under the Node.js MIT license (vendor/node-v24.23.0/LICENSE).

import { KeyObject, getCleanCryptoKeySlots, isKeyObject } from '../../crypto-keys';

interface ComparableKeyHandle {
  readonly keyObject?: KeyObject;
  readonly raw?: CryptoKey;
  equals(other: ComparableKeyHandle): boolean;
}

const USAGE_BITS: Readonly<Record<string, number>> = Object.freeze({
  encrypt: 1 << 0,
  decrypt: 1 << 1,
  sign: 1 << 2,
  verify: 1 << 3,
  deriveKey: 1 << 4,
  deriveBits: 1 << 5,
  wrapKey: 1 << 6,
  unwrapKey: 1 << 7,
  encapsulateBits: 1 << 8,
  encapsulateKey: 1 << 9,
  decapsulateBits: 1 << 10,
  decapsulateKey: 1 << 11,
});

export function getKeyObjectType(key: KeyObject): 'secret' | 'public' | 'private' {
  return key.type;
}

export function getKeyObjectHandle(key: KeyObject): ComparableKeyHandle {
  return {
    keyObject: key,
    equals(other: ComparableKeyHandle): boolean {
      return isKeyObject(other?.keyObject) && key.equals(other.keyObject);
    },
  };
}

export function getCryptoKeyType(key: CryptoKey): KeyType {
  return getCleanCryptoKeySlots(key).type;
}

export function getCryptoKeyExtractable(key: CryptoKey): boolean {
  return getCleanCryptoKeySlots(key).extractable;
}

export function getCryptoKeyAlgorithm(key: CryptoKey): KeyAlgorithm {
  return getCleanCryptoKeySlots(key).algorithm;
}

export function getCryptoKeyUsagesMask(key: CryptoKey): number {
  let mask = 0;
  for (const usage of getCleanCryptoKeySlots(key).usages) {
    const bit = USAGE_BITS[usage];
    if (bit !== undefined) {
      mask |= bit;
    }
  }
  return mask;
}

export function getCryptoKeyHandle(key: CryptoKey): ComparableKeyHandle {
  try {
    const keyObject = KeyObject.from(key);
    return {
      keyObject,
      raw: key,
      equals(other: ComparableKeyHandle): boolean {
        return isKeyObject(other?.keyObject) && keyObject.equals(other.keyObject);
      },
    };
  } catch {
    return {
      raw: key,
      equals(other: ComparableKeyHandle): boolean {
        return other?.raw === key;
      },
    };
  }
}

export function getCryptoKeySecondaryHandle(_key: CryptoKey): undefined {
  return undefined;
}

export function getCryptoKeySeedData(_key: CryptoKey): undefined {
  return undefined;
}
