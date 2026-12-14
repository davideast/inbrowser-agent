// KeyObject, SecretKeyObject, PublicKeyObject, PrivateKeyObject, KeyObject.from,
// KeyObject.prototype.toCryptoKey, createSecretKey, createPublicKey,
// createPrivateKey, generateKey, and generateKeyPair for Node 22.18.0.
//
// Derivative work of Node.js lib/internal/crypto/keys.js,
// lib/internal/crypto/keygen.js, lib/internal/crypto/webcrypto.js,
// lib/internal/crypto/mac.js, lib/internal/crypto/aes.js,
// lib/internal/crypto/rsa.js, lib/internal/crypto/ec.js, and
// lib/internal/crypto/cfrg.js, retained under the Node.js MIT license
// (also vendor/node-v22.18.0/LICENSE):
//
//   Copyright Node.js contributors. All rights reserved.
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to
//   deal in the Software without restriction, including without limitation the
//   rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
//   sell copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in
//   all copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
//   FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
//   IN THE SOFTWARE.
import { Buffer } from 'buffer';
import { canHaveBrand } from './brand-tracking';
import {
  invalidArgType,
  stringBytes,
  typeList,
  validateInteger,
  validateString,
  viewBytes,
  warnCryptoKeyDeprecated,
  wrapCallback,
} from './crypto-args';
import {
  type AsymmetricKeyTypeName,
  EC_CURVE_INFO,
  type EcCurveName,
  MAX_RSA_MODULUS_BITS,
  type ParsedPrivateKey,
  type ParsedPublicKey,
  type UnwrappedPem,
  bigIntToUnsignedBytes,
  bitLengthBigInt,
  bytesEqual,
  bytesToBigInt,
  decodeEcPoint,
  decodePkcs8Der,
  decodePrivateKeyDer,
  decodePublicKeyDer,
  decodeSpkiDer,
  deriveEcPublicCoords,
  deriveEd25519PublicKey,
  deriveX25519PublicKey,
  encodePrivateKeyDer,
  encodePublicKeyDer,
  extractSpkiFromCertDer,
  fromBase64Url,
  invalidJwkError,
  isValidEcPoint,
  normalizeEcCurveName,
  publicFromPrivateData,
  resolveRsaPssKeygenParams,
  toBase64Url,
  unwrapPem,
  validateRsaPrivateBounds,
  validateRsaPublicBounds,
  wrapPem,
} from './crypto-asn1';
import { timingSafeEqual } from './crypto-compare';
import {
  type ResolvedKeyCipher,
  decryptLegacyPem,
  decryptPkcs8Der,
  encryptLegacyPem,
  encryptPkcs8Der,
  interruptedPassphraseError,
  isEncryptedPkcs8Der,
  missingPassphraseError,
  resolveKeyCipher,
} from './crypto-pem-enc';
import { generatePrimeCore } from './crypto-prime';
import {
  canonicalSubtleAlgName,
  createSubtleSupports,
  enforceRangeUlong,
  hasNonAsciiAlgName,
  peekAlgName,
} from './crypto-subtle-compat';
import { invalidArgValue, nodeError, validateObject } from './node-errors';
import { fault, record } from './protocol';
import { kCustomPromisifyArgsSymbol } from './util-promisify';

const browserCrypto = globalThis.crypto;
const browserSubtle = browserCrypto?.subtle;
const browserGetRandomValues = browserCrypto?.getRandomValues.bind(browserCrypto);

// Pre-capture unwrapped subtle references for internal async paths to avoid
// polluting cryptoKeyCache / anyTrackedCryptoKeyCreated when we only need the primitive.
type AnySubtleFn = (this: unknown, ...args: unknown[]) => Promise<unknown>;
const rawSubtleFns: Partial<Record<string, AnySubtleFn>> = Object.create(null) as Partial<
  Record<string, AnySubtleFn>
>;
if (typeof SubtleCrypto !== 'undefined') {
  for (const m of ['generateKey', 'importKey', 'exportKey', 'sign', 'verify'] as const) {
    const fn: unknown = Reflect.get(SubtleCrypto.prototype, m);
    if (typeof fn === 'function') rawSubtleFns[m] = fn as AnySubtleFn;
  }
}

export function callRawSubtle(
  method: 'generateKey' | 'importKey' | 'exportKey' | 'sign' | 'verify',
  args: unknown[],
): Promise<unknown> {
  const fn = rawSubtleFns[method];
  if (!fn || !browserSubtle) {
    return Promise.reject(fault('ENOSYS', `SubtleCrypto.${method} is unavailable`));
  }
  return Reflect.apply(fn, browserSubtle, args);
}

const INT32_MAX = 2147483647;
const UINT32_MAX = 4294967295;

function validateOneOf<T>(value: unknown, name: string, valid: readonly T[]): T {
  for (const candidate of valid) {
    if (Object.is(value, candidate)) return candidate;
  }
  const formatted = valid.map((v) => (typeof v === 'string' ? `'${v}'` : String(v))).join(', ');
  throw invalidArgValue(name, value, `must be one of: ${formatted}`);
}

function incompatibleKeyOptions(optionValue: string, detail: string): Error {
  return Object.assign(new Error(`The selected key encoding ${optionValue} ${detail}.`), {
    code: 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS',
  });
}

function invalidKeyObjectType(actual: string, expected: string): TypeError {
  return Object.assign(new TypeError(`Invalid key object type ${actual}, expected ${expected}.`), {
    code: 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE',
  });
}

function invalidThisError(expected: string): TypeError {
  return Object.assign(new TypeError(`Value of "this" must be of type ${expected}`), {
    code: 'ERR_INVALID_THIS',
  });
}

function unsupportedJwkKeyType(): Error {
  return Object.assign(new Error('Unsupported JWK Key Type.'), {
    code: 'ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE',
  });
}

// --- Internal handle discriminated union ---

interface SecretKeyHandle {
  kind: 'secret';
  bytes: Uint8Array | undefined;
  byteLength: number;
  cryptoKey?: CryptoKey;
}

interface PublicKeyHandle {
  kind: 'public';
  data: ParsedPublicKey | undefined;
  nonExtractableMeta?: {
    keyType: AsymmetricKeyTypeName;
    details: Record<string, unknown>;
  };
  cryptoKey?: CryptoKey;
}

interface PrivateKeyHandle {
  kind: 'private';
  data: ParsedPrivateKey | undefined;
  nonExtractableMeta?: {
    keyType: AsymmetricKeyTypeName;
    details: Record<string, unknown>;
    pairedPublic?: PublicKeyHandle;
  };
  cryptoKey?: CryptoKey;
}

type KeyHandle = SecretKeyHandle | PublicKeyHandle | PrivateKeyHandle;

interface SyntheticCryptoKeySlot {
  type: KeyType;
  extractable: boolean;
  algorithm: Record<string, unknown>;
  usages: KeyUsage[];
  importFormat: 'raw' | 'spki' | 'pkcs8';
  importData: Uint8Array<ArrayBuffer>;
  importAlgorithm:
    | AlgorithmIdentifier
    | RsaHashedImportParams
    | EcKeyImportParams
    | HmacImportParams
    | AesKeyAlgorithm;
  /** Snapshotted algorithm/usages unaliased from getter-exposed objects. */
  cleanAlgorithm?: Record<string, unknown>;
  cleanUsages?: readonly KeyUsage[];
  materialized?: Promise<CryptoKey>;
}

const internalHandles = new WeakSet<object>();
const keySlots = new WeakMap<object, KeyHandle>();
const detailsCache = new WeakMap<object, Record<string, unknown>>();
const cryptoKeyCache = new WeakMap<CryptoKey, KeyObject>();
const cryptoKeyIdentity = new WeakMap<CryptoKey, object>();
const syntheticCryptoKeys = new WeakMap<object, SyntheticCryptoKeySlot>();
let nativeCryptoKeyTypeGetter: ((this: unknown) => KeyType) | undefined;
let nativeCryptoKeyExtractableGetter: ((this: unknown) => boolean) | undefined;
let nativeCryptoKeyAlgorithmGetter: ((this: unknown) => KeyAlgorithm) | undefined;
let nativeCryptoKeyUsagesGetter: ((this: unknown) => KeyUsage[]) | undefined;
const cachedNativeUsages = new WeakMap<object, KeyUsage[]>();
let anyTrackedCryptoKeyCreated = false;

export function getCleanCryptoKeySlots(ck: CryptoKey): {
  type: KeyType;
  extractable: boolean;
  algorithm: KeyAlgorithm;
  usages: readonly KeyUsage[];
} {
  const syn = syntheticCryptoKeys.get(ck);
  if (syn) {
    return {
      type: syn.type,
      extractable: syn.extractable,
      algorithm: cloneAlgorithmMeta(syn.cleanAlgorithm ?? syn.algorithm) as unknown as KeyAlgorithm,
      usages: syn.cleanUsages ? [...syn.cleanUsages] : [...syn.usages],
    };
  }
  const type = nativeCryptoKeyTypeGetter
    ? Reflect.apply(nativeCryptoKeyTypeGetter, ck, [])
    : ck.type;
  const extractable = nativeCryptoKeyExtractableGetter
    ? Reflect.apply(nativeCryptoKeyExtractableGetter, ck, [])
    : ck.extractable;
  const algorithm = nativeCryptoKeyAlgorithmGetter
    ? Reflect.apply(nativeCryptoKeyAlgorithmGetter, ck, [])
    : ck.algorithm;
  const usages = nativeCryptoKeyUsagesGetter
    ? [...Reflect.apply(nativeCryptoKeyUsagesGetter, ck, [])]
    : [...ck.usages];
  return { type, extractable, algorithm, usages };
}

function getCryptoKeyIdentity(ck: CryptoKey): object {
  let id = cryptoKeyIdentity.get(ck);
  if (!id) {
    id = {};
    cryptoKeyIdentity.set(ck, id);
  }
  return id;
}

function sameCryptoKey(a: CryptoKey | undefined, b: CryptoKey | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return a === b || getCryptoKeyIdentity(a) === getCryptoKeyIdentity(b);
}

function cacheCryptoKey(ck: CryptoKey, ko: KeyObject): void {
  anyTrackedCryptoKeyCreated = true;
  cryptoKeyCache.set(ck, ko);
}

function makeSecretHandle(bytes: Uint8Array, cryptoKey?: CryptoKey): SecretKeyHandle {
  const handle: SecretKeyHandle = {
    kind: 'secret',
    bytes: Uint8Array.from(bytes),
    byteLength: bytes.byteLength,
    cryptoKey,
  };
  internalHandles.add(handle);
  return handle;
}

function makeNonExtractableSecretHandle(byteLength: number, cryptoKey: CryptoKey): SecretKeyHandle {
  const handle: SecretKeyHandle = {
    kind: 'secret',
    bytes: undefined,
    byteLength,
    cryptoKey,
  };
  internalHandles.add(handle);
  return handle;
}

function makePublicHandle(data: ParsedPublicKey, cryptoKey?: CryptoKey): PublicKeyHandle {
  const handle: PublicKeyHandle = { kind: 'public', data, cryptoKey };
  internalHandles.add(handle);
  return handle;
}

function makeNonExtractablePublicHandle(
  keyType: AsymmetricKeyTypeName,
  details: Record<string, unknown>,
  cryptoKey: CryptoKey,
): PublicKeyHandle {
  const handle: PublicKeyHandle = {
    kind: 'public',
    data: undefined,
    nonExtractableMeta: { keyType, details },
    cryptoKey,
  };
  internalHandles.add(handle);
  return handle;
}

function makePrivateHandle(data: ParsedPrivateKey, cryptoKey?: CryptoKey): PrivateKeyHandle {
  const handle: PrivateKeyHandle = { kind: 'private', data, cryptoKey };
  internalHandles.add(handle);
  return handle;
}

function makeNonExtractablePrivateHandle(
  keyType: AsymmetricKeyTypeName,
  details: Record<string, unknown>,
  cryptoKey: CryptoKey,
  pairedPublic?: PublicKeyHandle,
): PrivateKeyHandle {
  const handle: PrivateKeyHandle = {
    kind: 'private',
    data: undefined,
    nonExtractableMeta: { keyType, details, pairedPublic },
    cryptoKey,
  };
  internalHandles.add(handle);
  return handle;
}

function requireKeySlot(self: unknown, expectedName = 'KeyObject'): KeyHandle {
  const slot = typeof self === 'object' && self !== null ? keySlots.get(self) : undefined;
  if (!slot) throw invalidThisError(expectedName);
  return slot;
}

export function isKeyObject(value: unknown): value is KeyObject {
  return typeof value === 'object' && value !== null && keySlots.has(value);
}

const nativeCryptoKeyProto = typeof CryptoKey === 'function' ? CryptoKey.prototype : undefined;
const nativeErrorIsError = (Error as { isError?: (value: unknown) => boolean }).isError;

export function isCryptoKey(value: unknown): value is CryptoKey {
  if (typeof value !== 'object' || value === null) return false;
  if (syntheticCryptoKeys.has(value) || cryptoKeyCache.has(value as CryptoKey)) return true;
  if (ArrayBuffer.isView(value)) return false;
  try {
    if (Array.isArray(value)) return false;
  } catch {
    return false;
  }
  if (typeof nativeErrorIsError === 'function' && nativeErrorIsError(value)) return false;
  if (nativeCryptoKeyProto !== undefined && !canHaveBrand(value, nativeCryptoKeyProto)) {
    return false;
  }
  if (nativeCryptoKeyTypeGetter !== undefined) {
    try {
      Reflect.apply(nativeCryptoKeyTypeGetter, value, []);
      return true;
    } catch {
      return false;
    }
  }
  return typeof CryptoKey !== 'undefined' && value instanceof CryptoKey;
}

function publicKeyEquals(a: ParsedPublicKey, b: ParsedPublicKey): boolean {
  if (a.kind !== b.kind) return false;
  if ((a.kind === 'rsa' || a.kind === 'rsa-pss') && (b.kind === 'rsa' || b.kind === 'rsa-pss')) {
    // OpenSSL EVP_PKEY_eq ignores embedded PSS params when comparing rsa-pss keys.
    return a.n === b.n && a.e === b.e;
  }
  if (a.kind === 'ec' && b.kind === 'ec') {
    return a.namedCurve === b.namedCurve && bytesEqual(a.x, b.x) && bytesEqual(a.y, b.y);
  }
  if (
    (a.kind === 'ed25519' || a.kind === 'x25519') &&
    (b.kind === 'ed25519' || b.kind === 'x25519')
  ) {
    return bytesEqual(a.x, b.x);
  }
  if (a.kind === 'dh' && b.kind === 'dh') {
    return a.p === b.p && a.g === b.g && a.y === b.y;
  }
  return false;
}

function privateKeyEquals(a: ParsedPrivateKey, b: ParsedPrivateKey): boolean {
  if (a.kind !== b.kind) return false;
  if ((a.kind === 'rsa' || a.kind === 'rsa-pss') && (b.kind === 'rsa' || b.kind === 'rsa-pss')) {
    return a.n === b.n && a.e === b.e && a.d === b.d;
  }
  if (a.kind === 'ec' && b.kind === 'ec') {
    return a.namedCurve === b.namedCurve && secretBytesEqual(a.d, b.d);
  }
  if (
    (a.kind === 'ed25519' || a.kind === 'x25519') &&
    (b.kind === 'ed25519' || b.kind === 'x25519')
  ) {
    return secretBytesEqual(a.d, b.d);
  }
  if (a.kind === 'dh' && b.kind === 'dh') {
    return a.p === b.p && a.g === b.g && a.x === b.x;
  }
  return false;
}

function secretBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function computeAsymmetricDetails(
  data: ParsedPublicKey | ParsedPrivateKey,
): Record<string, unknown> {
  if (data.kind === 'rsa') {
    return {
      modulusLength: bitLengthBigInt(data.n),
      publicExponent: data.e,
    };
  }
  if (data.kind === 'rsa-pss') {
    const base: Record<string, unknown> = {
      modulusLength: bitLengthBigInt(data.n),
      publicExponent: data.e,
    };
    if (data.pss !== undefined) {
      base.hashAlgorithm = data.pss.hashAlgorithm;
      base.mgf1HashAlgorithm = data.pss.mgf1HashAlgorithm;
      base.saltLength = data.pss.saltLength;
    }
    return base;
  }
  if (data.kind === 'ec') {
    return { namedCurve: data.namedCurve };
  }
  return {};
}

function exportPublicJwk(data: ParsedPublicKey): Record<string, string> {
  switch (data.kind) {
    case 'rsa-pss':
    case 'dh':
      throw unsupportedJwkKeyType();
    case 'rsa':
      return {
        kty: 'RSA',
        n: toBase64Url(bigIntToUnsignedBytes(data.n)),
        e: toBase64Url(bigIntToUnsignedBytes(data.e)),
      };
    case 'ec':
      return {
        kty: 'EC',
        crv: EC_CURVE_INFO[data.namedCurve].jwkCrv,
        x: toBase64Url(data.x),
        y: toBase64Url(data.y),
      };
    case 'ed25519':
    case 'x25519':
      return {
        crv: data.kind === 'ed25519' ? 'Ed25519' : 'X25519',
        x: toBase64Url(data.x),
        kty: 'OKP',
      };
  }
}

function exportPrivateJwk(data: ParsedPrivateKey): Record<string, string> {
  switch (data.kind) {
    case 'rsa-pss':
    case 'dh':
      throw unsupportedJwkKeyType();
    case 'rsa':
      return {
        kty: 'RSA',
        n: toBase64Url(bigIntToUnsignedBytes(data.n)),
        e: toBase64Url(bigIntToUnsignedBytes(data.e)),
        d: toBase64Url(bigIntToUnsignedBytes(data.d)),
        p: toBase64Url(bigIntToUnsignedBytes(data.p)),
        q: toBase64Url(bigIntToUnsignedBytes(data.q)),
        dp: toBase64Url(bigIntToUnsignedBytes(data.dp)),
        dq: toBase64Url(bigIntToUnsignedBytes(data.dq)),
        qi: toBase64Url(bigIntToUnsignedBytes(data.qi)),
      };
    case 'ec':
      return {
        kty: 'EC',
        x: toBase64Url(data.x),
        y: toBase64Url(data.y),
        crv: EC_CURVE_INFO[data.namedCurve].jwkCrv,
        d: toBase64Url(data.d),
      };
    case 'ed25519':
    case 'x25519':
      return {
        crv: data.kind === 'ed25519' ? 'Ed25519' : 'X25519',
        d: toBase64Url(data.d),
        x: toBase64Url(data.x),
        kty: 'OKP',
      };
  }
}

// --- WebIDL / Algorithm normalization for synchronous KeyObject#toCryptoKey ---

const VALID_KEY_USAGES: readonly KeyUsage[] = [
  'encrypt',
  'decrypt',
  'sign',
  'verify',
  'deriveKey',
  'deriveBits',
  'wrapKey',
  'unwrapKey',
];

const WEBCRYPTO_IMPORT_ALGORITHMS = [
  'RSASSA-PKCS1-v1_5',
  'RSA-PSS',
  'RSA-OAEP',
  'ECDSA',
  'ECDH',
  'HMAC',
  'HKDF',
  'PBKDF2',
  'AES-CTR',
  'AES-CBC',
  'AES-GCM',
  'AES-KW',
  'Ed25519',
  'X25519',
  'Ed448',
  'X448',
] as const;

const WEBCRYPTO_DIGEST_NAMES = ['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'] as const;

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
}

function convertKeyUsagesSequence(value: unknown): KeyUsage[] {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'Value can not be converted to sequence.');
  }
  // Safe: value is a non-null object or function, so Reflect.get can probe Symbol.iterator.
  const iterMethod: unknown = Reflect.get(value, Symbol.iterator);
  if (typeof iterMethod !== 'function') {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'Value can not be converted to sequence.');
  }
  // Safe: iterMethod was just verified callable on value.
  const iter = Reflect.apply(iterMethod, value, []) as Iterator<unknown>;
  const out: KeyUsage[] = [];
  for (;;) {
    const step = iter.next();
    if (step.done) break;
    const str = `${step.value as string}`;
    const matched = VALID_KEY_USAGES.find((u) => u === str);
    if (matched === undefined) {
      const formatted = VALID_KEY_USAGES.map((u) => `'${u}'`).join(', ');
      throw invalidArgValue(
        'keyUsages',
        str,
        `must be one of: ${formatted} (failed to convert value to 'KeyUsage')`,
      );
    }
    if (!out.includes(matched)) out.push(matched);
  }
  // Canonical usage order matches WebCrypto's recognized-usage intersection.
  return VALID_KEY_USAGES.filter((u) => out.includes(u));
}

type DigestAlgorithmName = (typeof WEBCRYPTO_DIGEST_NAMES)[number];

type NormalizedImportAlgorithm =
  | {
      kind: 'hmac';
      name: 'HMAC';
      hash: { name: DigestAlgorithmName };
      length: number | undefined;
    }
  | {
      kind: 'rsa-hashed';
      name: 'RSASSA-PKCS1-v1_5' | 'RSA-PSS' | 'RSA-OAEP';
      hash: { name: DigestAlgorithmName };
    }
  | {
      kind: 'ec';
      name: 'ECDSA' | 'ECDH';
      namedCurve: 'P-256' | 'P-384' | 'P-521';
    }
  | {
      kind: 'simple';
      name:
        | 'HKDF'
        | 'PBKDF2'
        | 'AES-CTR'
        | 'AES-CBC'
        | 'AES-GCM'
        | 'AES-KW'
        | 'Ed25519'
        | 'X25519'
        | 'Ed448'
        | 'X448';
    };

function convertWebIdlDomString(value: unknown, fieldDesc?: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') {
    throw nodeError(
      TypeError,
      'ERR_INVALID_ARG_TYPE',
      fieldDesc !== undefined
        ? `${fieldDesc} is a Symbol and cannot be converted to a string.`
        : 'Value is a Symbol and cannot be converted to a string.',
    );
  }
  return String(value);
}

function convertWebIdlEnforceRangeUnsignedLong(value: unknown, fieldDesc: string): number {
  if (typeof value === 'bigint') {
    throw nodeError(
      TypeError,
      'ERR_INVALID_ARG_TYPE',
      `${fieldDesc} is a BigInt and cannot be converted to a number.`,
    );
  }
  if (typeof value === 'symbol') {
    throw nodeError(
      TypeError,
      'ERR_INVALID_ARG_TYPE',
      `${fieldDesc} is a Symbol and cannot be converted to a number.`,
    );
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `${fieldDesc} is not a finite number.`);
  }
  const x = Math.trunc(num);
  if (x < 0 || x > UINT32_MAX) {
    throw nodeError(
      TypeError,
      'ERR_OUT_OF_RANGE',
      `${fieldDesc} is outside the expected range of 0 to 4294967295.`,
    );
  }
  return x === 0 ? 0 : x;
}

function normalizeAlgorithmIdentifier(
  val: unknown,
  fieldDesc?: string,
): string | Record<string, unknown> {
  if ((typeof val === 'object' && val !== null) || typeof val === 'function') {
    // Safe: non-null object or function supports property lookup per WebIDL Type(V) === 'Object'.
    return val as Record<string, unknown>;
  }
  return convertWebIdlDomString(val, fieldDesc);
}

function normalizeDigestAlgorithmFromId(hashId: string | Record<string, unknown>): {
  name: DigestAlgorithmName;
} {
  let rawName: string;
  if (typeof hashId === 'string') {
    rawName = hashId;
  } else {
    if (hashId.name === undefined) {
      throw nodeError(
        TypeError,
        'ERR_MISSING_OPTION',
        "Failed to normalize algorithm: passed algorithm can not be converted to 'Algorithm' because 'name' is required in 'Algorithm'.",
      );
    }
    rawName = convertWebIdlDomString(
      hashId.name,
      "Failed to normalize algorithm: 'name' of 'Algorithm' (passed algorithm)",
    );
  }
  const upper = rawName.toUpperCase();
  for (const candidate of WEBCRYPTO_DIGEST_NAMES) {
    if (candidate === upper) return { name: candidate };
  }
  throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
}

function normalizeImportAlgorithm(algorithm: unknown): NormalizedImportAlgorithm {
  const algId = normalizeAlgorithmIdentifier(algorithm);
  const dict: Record<string, unknown> = typeof algId === 'string' ? { name: algId } : algId;
  if (dict.name === undefined) {
    throw nodeError(
      TypeError,
      'ERR_MISSING_OPTION',
      "Failed to normalize algorithm: passed algorithm can not be converted to 'Algorithm' because 'name' is required in 'Algorithm'.",
    );
  }
  const rawName = convertWebIdlDomString(
    dict.name,
    "Failed to normalize algorithm: 'name' of 'Algorithm' (passed algorithm)",
  );
  const upper = rawName.toUpperCase();
  let canonicalName: (typeof WEBCRYPTO_IMPORT_ALGORITHMS)[number] | undefined;
  for (const candidate of WEBCRYPTO_IMPORT_ALGORITHMS) {
    if (candidate.toUpperCase() === upper) {
      canonicalName = candidate;
      break;
    }
  }
  if (canonicalName === undefined) {
    throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  }

  switch (canonicalName) {
    case 'HMAC': {
      if (dict.hash === undefined) {
        throw nodeError(
          TypeError,
          'ERR_MISSING_OPTION',
          "Failed to normalize algorithm: passed algorithm can not be converted to 'HmacImportParams' because 'hash' is required in 'HmacImportParams'.",
        );
      }
      const hashId = normalizeAlgorithmIdentifier(
        dict.hash,
        "Failed to normalize algorithm: 'hash' of 'HmacImportParams' (passed algorithm)",
      );
      let hmacLength: number | undefined;
      if (dict.length !== undefined) {
        hmacLength = convertWebIdlEnforceRangeUnsignedLong(
          dict.length,
          "Failed to normalize algorithm: 'length' of 'HmacImportParams' (passed algorithm)",
        );
        if (hmacLength === 0) {
          throw new DOMException('Zero-length key is not supported', 'DataError');
        }
        if (hmacLength % 8 !== 0) {
          throw new DOMException('Unsupported algorithm.length', 'NotSupportedError');
        }
      }
      const hash = normalizeDigestAlgorithmFromId(hashId);
      return { kind: 'hmac', name: 'HMAC', hash, length: hmacLength };
    }
    case 'RSASSA-PKCS1-v1_5':
    case 'RSA-PSS':
    case 'RSA-OAEP': {
      if (dict.hash === undefined) {
        throw nodeError(
          TypeError,
          'ERR_MISSING_OPTION',
          "Failed to normalize algorithm: passed algorithm can not be converted to 'RsaHashedImportParams' because 'hash' is required in 'RsaHashedImportParams'.",
        );
      }
      const hashId = normalizeAlgorithmIdentifier(
        dict.hash,
        "Failed to normalize algorithm: 'hash' of 'RsaHashedImportParams' (passed algorithm)",
      );
      const hash = normalizeDigestAlgorithmFromId(hashId);
      return { kind: 'rsa-hashed', name: canonicalName, hash };
    }
    case 'ECDSA':
    case 'ECDH': {
      if (dict.namedCurve === undefined) {
        throw nodeError(
          TypeError,
          'ERR_MISSING_OPTION',
          "Failed to normalize algorithm: passed algorithm can not be converted to 'EcKeyImportParams' because 'namedCurve' is required in 'EcKeyImportParams'.",
        );
      }
      const namedCurve = convertWebIdlDomString(
        dict.namedCurve,
        "Failed to normalize algorithm: 'namedCurve' of 'EcKeyImportParams' (passed algorithm)",
      );
      if (namedCurve !== 'P-256' && namedCurve !== 'P-384' && namedCurve !== 'P-521') {
        throw new DOMException('Unrecognized namedCurve', 'NotSupportedError');
      }
      return { kind: 'ec', name: canonicalName, namedCurve };
    }
    case 'HKDF':
    case 'PBKDF2':
    case 'AES-CTR':
    case 'AES-CBC':
    case 'AES-GCM':
    case 'AES-KW':
    case 'Ed25519':
    case 'X25519':
    case 'Ed448':
    case 'X448':
      return { kind: 'simple', name: canonicalName };
  }
}

function hasAnyUsageOutside(usages: readonly KeyUsage[], allowed: readonly KeyUsage[]): boolean {
  for (const u of usages) {
    if (!allowed.includes(u)) return true;
  }
  return false;
}

function cloneAlgorithmMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v instanceof Uint8Array) {
      out[k] = new Uint8Array(v);
    } else if (record(v)) {
      out[k] = cloneAlgorithmMeta(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function makeSyntheticCryptoKey(owner: KeyObject, spec: SyntheticCryptoKeySlot): CryptoKey {
  if (typeof CryptoKey === 'undefined') {
    throw fault('ENOSYS', 'WebCrypto CryptoKey is unavailable in this environment');
  }
  // Keep import metadata and clone source separate from the getter-exposed algorithm/usages.
  const frozenAlg = cloneAlgorithmMeta(spec.algorithm);
  const frozenUsages = Object.freeze([...spec.usages]);
  spec.cleanAlgorithm = frozenAlg;
  spec.cleanUsages = frozenUsages;
  spec.algorithm = cloneAlgorithmMeta(frozenAlg);
  spec.usages = [...frozenUsages];
  if (typeof spec.importAlgorithm === 'object' && spec.importAlgorithm !== null) {
    spec.importAlgorithm = cloneAlgorithmMeta(
      spec.importAlgorithm as unknown as Record<string, unknown>,
    ) as unknown as SyntheticCryptoKeySlot['importAlgorithm'];
  }
  anyTrackedCryptoKeyCreated = true;
  // Safe: CryptoKey.prototype getters are interposed in installSubtleCryptoKeyCapture to read
  // syntheticCryptoKeys, and SubtleCrypto methods lazily materialize via rawImportKey.
  const ck = Object.create(CryptoKey.prototype) as CryptoKey;
  syntheticCryptoKeys.set(ck, spec);
  cacheCryptoKey(ck, owner);
  return ck;
}

// --- Key encoding option validation (matches keys.js lines 350-471) ---

function optionPath(name: string, objName?: string): string {
  return `${objName ?? 'options'}.${name}`;
}

function passphraseToBytes(val: unknown): Uint8Array | undefined {
  if (typeof val === 'string') return stringBytes(val, undefined);
  const vb = viewBytes(val);
  return vb === undefined ? undefined : Uint8Array.from(vb);
}

function parseKeyFormat(
  formatStr: unknown,
  defaultFormat: 'pem' | undefined,
  optName: string,
): 'pem' | 'der' | 'jwk' {
  if (formatStr === undefined && defaultFormat !== undefined) return defaultFormat;
  if (formatStr === 'pem' || formatStr === 'der' || formatStr === 'jwk') return formatStr;
  throw invalidArgValue(optName, formatStr);
}

function parseKeyTypeOption(
  typeStr: unknown,
  required: boolean,
  keyType: string | undefined,
  isPublic: boolean | undefined,
  optName: string,
): 'pkcs1' | 'pkcs8' | 'spki' | 'sec1' | undefined {
  if (typeStr === undefined && !required) return undefined;
  if (typeStr === 'pkcs1') {
    if (keyType !== undefined && keyType !== 'rsa') {
      throw incompatibleKeyOptions('pkcs1', 'can only be used for RSA keys');
    }
    return 'pkcs1';
  }
  if (typeStr === 'spki' && isPublic !== false) return 'spki';
  if (typeStr === 'pkcs8' && isPublic !== true) return 'pkcs8';
  if (typeStr === 'sec1' && isPublic !== true) {
    if (keyType !== undefined && keyType !== 'ec') {
      throw incompatibleKeyOptions('sec1', 'can only be used for EC keys');
    }
    return 'sec1';
  }
  throw invalidArgValue(optName, typeStr);
}

interface ParsedEncodingOptions {
  format: 'pem' | 'der' | 'jwk';
  type: 'pkcs1' | 'pkcs8' | 'spki' | 'sec1' | undefined;
  cipher?: ResolvedKeyCipher;
  passphrase?: Uint8Array;
}

function parseKeyEncodingOptions(
  enc: unknown,
  keyType: string | undefined,
  isPublic: boolean | undefined,
  objName?: string,
): ParsedEncodingOptions {
  validateObject(enc, objName ?? 'options');
  const isInput = keyType === undefined;
  const format = parseKeyFormat(
    enc.format,
    isInput ? 'pem' : undefined,
    optionPath('format', objName),
  );
  const isRequired = (!isInput || format === 'der') && format !== 'jwk';
  const type = parseKeyTypeOption(
    enc.type,
    isRequired,
    keyType,
    isPublic,
    optionPath('type', objName),
  );

  let resolvedCipher: ResolvedKeyCipher | undefined;
  let passphraseBytes: Uint8Array | undefined;
  if (isPublic !== true) {
    const { cipher, passphrase } = enc;
    if (!isInput) {
      if (cipher != null) {
        if (typeof cipher !== 'string') {
          throw invalidArgValue(optionPath('cipher', objName), cipher);
        }
        if (format === 'der' && (type === 'pkcs1' || type === 'sec1')) {
          throw incompatibleKeyOptions(type, 'does not support encryption');
        }
      } else if (passphrase !== undefined) {
        throw invalidArgValue(
          optionPath('cipher', objName),
          cipher,
          'is required when a passphrase is specified',
        );
      }
    }
    if ((isInput && passphrase !== undefined) || (!isInput && cipher != null)) {
      passphraseBytes = passphraseToBytes(passphrase);
      if (passphraseBytes === undefined) {
        throw invalidArgValue(optionPath('passphrase', objName), passphrase);
      }
    }
    if (!isInput && typeof cipher === 'string' && format !== 'jwk') {
      resolvedCipher = resolveKeyCipher(cipher);
    }
  }
  return { format, type, cipher: resolvedCipher, passphrase: passphraseBytes };
}

// --- Public KeyObject classes ---

export class KeyObject {
  constructor(type?: unknown, handle?: unknown) {
    if (type !== 'secret' && type !== 'public' && type !== 'private') {
      throw invalidArgValue('type', type);
    }
    if (typeof handle !== 'object' || handle === null || !internalHandles.has(handle)) {
      throw invalidArgType('handle', 'of type object', handle);
    }
    // Safe: internalHandles only ever registers SecretKeyHandle | PublicKeyHandle | PrivateKeyHandle.
    keySlots.set(this, handle as KeyHandle);
  }

  get type(): 'secret' | 'public' | 'private' {
    return requireKeySlot(this).kind;
  }

  static from(key: unknown): KeyObject {
    if (!isCryptoKey(key)) {
      throw invalidArgType('key', 'an instance of CryptoKey', key);
    }
    return cloneKeyObjectForClonedCryptoKey(keyObjectFromCryptoKey(key, false), key);
  }

  equals(otherKeyObject: unknown): boolean {
    const selfSlot = requireKeySlot(this);
    if (!isKeyObject(otherKeyObject)) {
      throw invalidArgType('otherKeyObject', 'an instance of KeyObject', otherKeyObject);
    }
    const otherSlot = requireKeySlot(otherKeyObject);
    if (selfSlot.kind !== otherSlot.kind) return false;
    if (selfSlot.kind === 'secret' && otherSlot.kind === 'secret') {
      if (selfSlot.bytes && otherSlot.bytes)
        return secretBytesEqual(selfSlot.bytes, otherSlot.bytes);
      return sameCryptoKey(selfSlot.cryptoKey, otherSlot.cryptoKey);
    }
    if (selfSlot.kind === 'public' && otherSlot.kind === 'public') {
      if (selfSlot.data && otherSlot.data) return publicKeyEquals(selfSlot.data, otherSlot.data);
      return sameCryptoKey(selfSlot.cryptoKey, otherSlot.cryptoKey);
    }
    if (selfSlot.kind === 'private' && otherSlot.kind === 'private') {
      if (selfSlot.data && otherSlot.data) return privateKeyEquals(selfSlot.data, otherSlot.data);
      const sd = selfSlot.data
        ? publicFromPrivateData(selfSlot.data)
        : selfSlot.nonExtractableMeta?.pairedPublic?.data;
      const od = otherSlot.data
        ? publicFromPrivateData(otherSlot.data)
        : otherSlot.nonExtractableMeta?.pairedPublic?.data;
      if (sd && od) return publicKeyEquals(sd, od);
      return sameCryptoKey(selfSlot.cryptoKey, otherSlot.cryptoKey);
    }
    return false;
  }

  toCryptoKey(algorithm: unknown, extractable: unknown, keyUsages: unknown): CryptoKey {
    const normAlg = normalizeImportAlgorithm(algorithm);
    const ext = Boolean(extractable);
    const usages = convertKeyUsagesSequence(keyUsages);
    const slot = requireKeySlot(this, 'KeyObject');
    if (slot.kind === 'secret') {
      return secretKeyToCryptoKey(this, slot, normAlg, ext, usages);
    }
    return asymmetricKeyToCryptoKey(this, slot, normAlg, ext, usages);
  }
}

Object.defineProperty(KeyObject.prototype, Symbol.toStringTag, {
  value: 'KeyObject',
  configurable: true,
});
Object.defineProperty(KeyObject, 'name', { value: 'KeyObject', configurable: true });

export class SecretKeyObject extends KeyObject {
  constructor(handle: SecretKeyHandle) {
    super('secret', handle);
  }

  get symmetricKeySize(): number {
    const slot = requireKeySlot(this, 'SecretKeyObject');
    if (slot.kind !== 'secret') throw invalidThisError('SecretKeyObject');
    return slot.byteLength;
  }

  export(options?: unknown): Buffer | Record<string, string> {
    const slot = requireKeySlot(this, 'SecretKeyObject');
    if (slot.kind !== 'secret') throw invalidThisError('SecretKeyObject');
    let format: undefined | 'buffer' | 'jwk';
    if (options !== undefined) {
      validateObject(options, 'options');
      format = validateOneOf(options.format, 'options.format', [
        undefined,
        'buffer',
        'jwk',
      ] as const);
    }
    if (!slot.bytes) {
      throw fault(
        'ENOSYS',
        'Exporting a non-extractable WebCrypto secret key synchronously is unsupported',
      );
    }
    if (format === 'jwk') {
      return { kty: 'oct', k: toBase64Url(slot.bytes) };
    }
    return Buffer.from(slot.bytes);
  }
}
Object.defineProperty(SecretKeyObject, 'name', { value: 'SecretKeyObject', configurable: true });

function secretKeyToCryptoKey(
  self: KeyObject,
  slot: SecretKeyHandle,
  normAlg: NormalizedImportAlgorithm,
  ext: boolean,
  usages: KeyUsage[],
): CryptoKey {
  let algMeta: Record<string, unknown>;
  let importAlg: AlgorithmIdentifier | HmacImportParams | AesKeyAlgorithm;

  switch (normAlg.name) {
    case 'HMAC': {
      if (normAlg.kind !== 'hmac') {
        throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
      }
      if (hasAnyUsageOutside(usages, ['sign', 'verify'])) {
        throw new DOMException('Unsupported key usage for an HMAC key', 'SyntaxError');
      }
      const bitLen = slot.byteLength * 8;
      if (bitLen === 0) {
        throw new DOMException('Zero-length key is not supported', 'DataError');
      }
      if (normAlg.length !== undefined && normAlg.length !== bitLen) {
        throw new DOMException('Invalid key length', 'DataError');
      }
      algMeta = { name: 'HMAC', hash: normAlg.hash, length: bitLen };
      importAlg = { name: 'HMAC', hash: normAlg.hash, length: bitLen };
      break;
    }
    case 'AES-CTR':
    case 'AES-CBC':
    case 'AES-GCM':
    case 'AES-KW': {
      const allowed: KeyUsage[] =
        normAlg.name === 'AES-KW'
          ? ['wrapKey', 'unwrapKey']
          : ['wrapKey', 'unwrapKey', 'encrypt', 'decrypt'];
      if (hasAnyUsageOutside(usages, allowed)) {
        throw new DOMException('Unsupported key usage for an AES key', 'SyntaxError');
      }
      const bitLen = slot.byteLength * 8;
      if (bitLen !== 128 && bitLen !== 192 && bitLen !== 256) {
        throw new DOMException('Invalid key length', 'DataError');
      }
      algMeta = { name: normAlg.name, length: bitLen };
      importAlg = { name: normAlg.name };
      break;
    }
    case 'HKDF':
    case 'PBKDF2': {
      if (ext) {
        throw new DOMException(`${normAlg.name} keys are not extractable`, 'SyntaxError');
      }
      if (hasAnyUsageOutside(usages, ['deriveKey', 'deriveBits'])) {
        throw new DOMException(`Unsupported key usage for a ${normAlg.name} key`, 'SyntaxError');
      }
      algMeta = { name: normAlg.name };
      importAlg = { name: normAlg.name };
      break;
    }
    default:
      throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  }

  if (usages.length === 0) {
    throw new DOMException('Usages cannot be empty when importing a secret key.', 'SyntaxError');
  }
  if (!slot.bytes) {
    throw fault(
      'ENOSYS',
      'Converting a non-extractable WebCrypto secret KeyObject via toCryptoKey is unsupported',
    );
  }

  return makeSyntheticCryptoKey(self, {
    type: 'secret',
    extractable: ext,
    algorithm: algMeta,
    usages,
    importFormat: 'raw',
    importData: toBufferSource(slot.bytes),
    importAlgorithm: importAlg,
  });
}

class AsymmetricKeyObject extends KeyObject {
  get asymmetricKeyType(): AsymmetricKeyTypeName {
    const slot = requireKeySlot(this);
    if (slot.kind === 'public' || slot.kind === 'private') {
      return slot.data ? slot.data.kind : slot.nonExtractableMeta!.keyType;
    }
    throw invalidThisError('AsymmetricKeyObject');
  }

  get asymmetricKeyDetails(): Record<string, unknown> {
    const slot = requireKeySlot(this);
    if (slot.kind === 'secret') throw invalidThisError('AsymmetricKeyObject');
    const data = slot.data;
    if (!data) {
      return { ...slot.nonExtractableMeta!.details };
    }
    if (data.kind === 'ed25519' || data.kind === 'x25519') return {};
    let cached = detailsCache.get(this);
    if (!cached) {
      cached = computeAsymmetricDetails(data);
      detailsCache.set(this, cached);
    }
    return { ...cached };
  }
}

function asymmetricKeyToCryptoKey(
  self: KeyObject,
  slot: PublicKeyHandle | PrivateKeyHandle,
  normAlg: NormalizedImportAlgorithm,
  ext: boolean,
  usages: KeyUsage[],
): CryptoKey {
  const isPublic = slot.kind === 'public';
  const keyType = slot.data ? slot.data.kind : slot.nonExtractableMeta!.keyType;

  let algMeta: Record<string, unknown>;
  let importFormat: 'spki' | 'pkcs8' = isPublic ? 'spki' : 'pkcs8';
  let importData: Uint8Array<ArrayBuffer>;
  let importAlg: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams;

  switch (normAlg.kind) {
    case 'rsa-hashed': {
      const canonicalName = normAlg.name;
      const hash = normAlg.hash;
      const allowed: KeyUsage[] =
        canonicalName === 'RSA-OAEP'
          ? isPublic
            ? ['encrypt', 'wrapKey']
            : ['decrypt', 'unwrapKey']
          : isPublic
            ? ['verify']
            : ['sign'];
      if (hasAnyUsageOutside(usages, allowed)) {
        throw new DOMException(`Unsupported key usage for an ${canonicalName} key`, 'SyntaxError');
      }
      if (keyType !== 'rsa') {
        throw new DOMException('Invalid key type', 'DataError');
      }
      if (slot.kind === 'private' && usages.length === 0) {
        throw new DOMException(
          'Usages cannot be empty when importing a private key.',
          'SyntaxError',
        );
      }
      if (!slot.data || slot.data.kind !== 'rsa') {
        throw fault(
          'ENOSYS',
          'Converting a non-extractable WebCrypto asymmetric KeyObject via toCryptoKey is unsupported',
        );
      }
      algMeta = {
        name: canonicalName,
        modulusLength: bitLengthBigInt(slot.data.n),
        publicExponent: new Uint8Array(bigIntToUnsignedBytes(slot.data.e)),
        hash,
      };
      importAlg = { name: canonicalName, hash };
      importData =
        slot.kind === 'public'
          ? toBufferSource(encodePublicKeyDer(slot.data, 'spki'))
          : toBufferSource(encodePrivateKeyDer(slot.data, 'pkcs8'));
      break;
    }
    case 'ec': {
      const canonicalName = normAlg.name;
      const namedCurve = normAlg.namedCurve;
      const allowed: KeyUsage[] =
        canonicalName === 'ECDH'
          ? isPublic
            ? []
            : ['deriveKey', 'deriveBits']
          : isPublic
            ? ['verify']
            : ['sign'];
      if (hasAnyUsageOutside(usages, allowed)) {
        throw new DOMException(`Unsupported key usage for a ${canonicalName} key`, 'SyntaxError');
      }
      if (keyType !== 'ec') {
        throw new DOMException('Invalid key type', 'DataError');
      }
      const actualCrv =
        slot.data && slot.data.kind === 'ec'
          ? EC_CURVE_INFO[slot.data.namedCurve].jwkCrv
          : slot.nonExtractableMeta?.details.namedCurve &&
              typeof slot.nonExtractableMeta.details.namedCurve === 'string' &&
              slot.nonExtractableMeta.details.namedCurve in EC_CURVE_INFO
            ? // Safe: `in EC_CURVE_INFO` guarantees namedCurve is an EcCurveName key.
              EC_CURVE_INFO[slot.nonExtractableMeta.details.namedCurve as EcCurveName].jwkCrv
            : undefined;
      if (actualCrv !== namedCurve) {
        throw new DOMException('Named curve mismatch', 'DataError');
      }
      if (slot.kind === 'private' && usages.length === 0) {
        throw new DOMException(
          'Usages cannot be empty when importing a private key.',
          'SyntaxError',
        );
      }
      if (!slot.data || slot.data.kind !== 'ec') {
        throw fault(
          'ENOSYS',
          'Converting a non-extractable WebCrypto asymmetric KeyObject via toCryptoKey is unsupported',
        );
      }
      algMeta = { name: canonicalName, namedCurve };
      importAlg = { name: canonicalName, namedCurve };
      importData =
        slot.kind === 'public'
          ? toBufferSource(encodePublicKeyDer(slot.data, 'spki'))
          : toBufferSource(encodePrivateKeyDer(slot.data, 'pkcs8'));
      break;
    }
    case 'simple': {
      const canonicalName = normAlg.name;
      if (canonicalName === 'Ed25519' || canonicalName === 'X25519') {
        const allowed: KeyUsage[] =
          canonicalName === 'X25519'
            ? isPublic
              ? []
              : ['deriveKey', 'deriveBits']
            : isPublic
              ? ['verify']
              : ['sign'];
        if (hasAnyUsageOutside(usages, allowed)) {
          throw new DOMException(`Unsupported key usage for a ${canonicalName} key`, 'SyntaxError');
        }
        const expectedKind = canonicalName === 'Ed25519' ? 'ed25519' : 'x25519';
        if (keyType !== expectedKind) {
          throw new DOMException('Invalid key type', 'DataError');
        }
        if (slot.kind === 'private' && usages.length === 0) {
          throw new DOMException(
            'Usages cannot be empty when importing a private key.',
            'SyntaxError',
          );
        }
        if (!slot.data || slot.data.kind !== expectedKind) {
          throw fault(
            'ENOSYS',
            'Converting a non-extractable WebCrypto asymmetric KeyObject via toCryptoKey is unsupported',
          );
        }
        algMeta = { name: canonicalName };
        importAlg = { name: canonicalName };
        importFormat = slot.kind === 'public' ? 'spki' : 'pkcs8';
        importData =
          slot.kind === 'public'
            ? toBufferSource(encodePublicKeyDer(slot.data, 'spki'))
            : toBufferSource(encodePrivateKeyDer(slot.data, 'pkcs8'));
        break;
      }
      if (canonicalName === 'Ed448' || canonicalName === 'X448') {
        throw fault('ENOSYS', `${canonicalName} keys are not supported in WebCrypto`);
      }
      throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
    }
    case 'hmac':
      throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
  }

  return makeSyntheticCryptoKey(self, {
    type: slot.kind,
    extractable: ext,
    algorithm: algMeta,
    usages,
    importFormat,
    importData,
    importAlgorithm: importAlg,
  });
}

export class PublicKeyObject extends AsymmetricKeyObject {
  constructor(handle: PublicKeyHandle) {
    super('public', handle);
  }

  export(options?: unknown): string | Buffer | Record<string, string> {
    const slot = requireKeySlot(this, 'PublicKeyObject');
    if (slot.kind !== 'public') throw invalidThisError('PublicKeyObject');
    const keyType = slot.data ? slot.data.kind : slot.nonExtractableMeta!.keyType;
    if (record(options) && options.format === 'jwk') {
      if (!slot.data) {
        throw fault(
          'ENOSYS',
          'Exporting a non-extractable WebCrypto public key synchronously is unsupported',
        );
      }
      return exportPublicJwk(slot.data);
    }
    const { format, type } = parseKeyEncodingOptions(options, keyType, true);
    if (!slot.data) {
      throw fault(
        'ENOSYS',
        'Exporting a non-extractable WebCrypto public key synchronously is unsupported',
      );
    }
    if (format === 'jwk') return exportPublicJwk(slot.data);
    const encType: 'spki' | 'pkcs1' = type === 'pkcs1' ? 'pkcs1' : 'spki';
    const der = encodePublicKeyDer(slot.data, encType, true);
    if (format === 'der') return der;
    return wrapPem(encType === 'pkcs1' ? 'RSA PUBLIC KEY' : 'PUBLIC KEY', der);
  }
}
Object.defineProperty(PublicKeyObject, 'name', { value: 'PublicKeyObject', configurable: true });

export class PrivateKeyObject extends AsymmetricKeyObject {
  constructor(handle: PrivateKeyHandle) {
    super('private', handle);
  }

  export(options?: unknown): string | Buffer | Record<string, string> {
    const slot = requireKeySlot(this, 'PrivateKeyObject');
    if (slot.kind !== 'private') throw invalidThisError('PrivateKeyObject');
    const keyType = slot.data ? slot.data.kind : slot.nonExtractableMeta!.keyType;
    if (record(options) && options.format === 'jwk') {
      if (options.passphrase !== undefined) {
        throw incompatibleKeyOptions('jwk', 'does not support encryption');
      }
      if (!slot.data) {
        throw fault(
          'ENOSYS',
          'Exporting a non-extractable WebCrypto private key synchronously is unsupported',
        );
      }
      return exportPrivateJwk(slot.data);
    }
    const parsed = parseKeyEncodingOptions(options, keyType, false);
    if (!slot.data) {
      throw fault(
        'ENOSYS',
        'Exporting a non-extractable WebCrypto private key synchronously is unsupported',
      );
    }
    return exportPrivateWithParsed(slot.data, parsed);
  }
}
Object.defineProperty(PrivateKeyObject, 'name', { value: 'PrivateKeyObject', configurable: true });

function exportPublicWithParsed(
  data: ParsedPublicKey,
  parsed: ParsedEncodingOptions,
): string | Buffer | Record<string, string> {
  if (parsed.format === 'jwk') return exportPublicJwk(data);
  const encType: 'spki' | 'pkcs1' = parsed.type === 'pkcs1' ? 'pkcs1' : 'spki';
  const der = encodePublicKeyDer(data, encType, true);
  if (parsed.format === 'der') return der;
  return wrapPem(encType === 'pkcs1' ? 'RSA PUBLIC KEY' : 'PUBLIC KEY', der);
}

function exportPrivateWithParsed(
  data: ParsedPrivateKey,
  parsed: ParsedEncodingOptions,
): string | Buffer | Record<string, string> {
  if (parsed.format === 'jwk') {
    if (parsed.passphrase !== undefined) {
      throw incompatibleKeyOptions('jwk', 'does not support encryption');
    }
    return exportPrivateJwk(data);
  }
  const encType: 'pkcs8' | 'pkcs1' | 'sec1' =
    parsed.type === 'pkcs1' || parsed.type === 'sec1' ? parsed.type : 'pkcs8';
  const der = encodePrivateKeyDer(data, encType, true);
  if (parsed.cipher && parsed.passphrase !== undefined) {
    if (encType === 'pkcs8') {
      const encDer = encryptPkcs8Der(der, parsed.cipher, parsed.passphrase);
      return parsed.format === 'der' ? encDer : wrapPem('ENCRYPTED PRIVATE KEY', encDer);
    }
    const legacyLabel = encType === 'pkcs1' ? 'RSA PRIVATE KEY' : 'EC PRIVATE KEY';
    return encryptLegacyPem(legacyLabel, der, parsed.cipher, parsed.passphrase);
  }
  if (parsed.format === 'der') return der;
  const label =
    encType === 'pkcs1' ? 'RSA PRIVATE KEY' : encType === 'sec1' ? 'EC PRIVATE KEY' : 'PRIVATE KEY';
  return wrapPem(label, der);
}

// --- Internal accessors for crypto-hmac, crypto-hkdf, and crypto-sign ---

const secretBufferTypes = typeList([], ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView']);
const hmacKeyTypes = typeList(
  ['string'],
  ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView', 'KeyObject', 'CryptoKey'],
);

export function extractSecretKeyBytes(key: unknown, encoding: unknown): Uint8Array {
  if (typeof key === 'string') return stringBytes(key, encoding);
  if (ArrayBuffer.isView(key)) {
    const bytes = viewBytes(key);
    if (bytes === undefined) throw invalidArgType('key', hmacKeyTypes, key);
    return bytes;
  }
  if (isKeyObject(key)) {
    const slot = requireKeySlot(key);
    if (slot.kind !== 'secret') throw invalidKeyObjectType(slot.kind, 'secret');
    if (!slot.bytes) {
      throw fault('ENOSYS', 'HMAC with a non-extractable WebCrypto key is unsupported');
    }
    return slot.bytes;
  }
  if (isCryptoKey(key)) {
    warnCryptoKeyDeprecated();
    const cleanType = getCleanCryptoKeySlots(key).type;
    if (cleanType !== 'secret') throw invalidKeyObjectType(cleanType, 'secret');
    const ko = keyObjectFromCryptoKey(key);
    const slot = requireKeySlot(ko);
    if (slot.kind !== 'secret' || !slot.bytes) {
      throw fault('ENOSYS', 'HMAC with a non-extractable WebCrypto key is unsupported');
    }
    return slot.bytes;
  }
  const bytes = viewBytes(key);
  if (bytes === undefined) throw invalidArgType('key', hmacKeyTypes, key);
  return bytes;
}

export function extractHkdfSecretKeyBytes(ikm: unknown): Uint8Array | undefined {
  if (!isKeyObject(ikm)) return undefined;
  const slot = requireKeySlot(ikm);
  if (slot.kind !== 'secret') throw invalidKeyObjectType(slot.kind, 'secret');
  if (!slot.bytes) {
    throw fault('ENOSYS', 'HKDF with a non-extractable WebCrypto key is unsupported');
  }
  return slot.bytes;
}

export function inspectKeyObjectSlot(keyObj: KeyObject): {
  kind: 'secret' | 'public' | 'private';
  publicData?: ParsedPublicKey;
  privateData?: ParsedPrivateKey;
  cryptoKey?: CryptoKey;
  nonExtractableType?: AsymmetricKeyTypeName;
  nonExtractableDetails?: Record<string, unknown>;
  pairedPublicData?: ParsedPublicKey;
  pairedPublicCryptoKey?: CryptoKey;
} {
  const slot = requireKeySlot(keyObj);
  if (slot.kind === 'secret') {
    return { kind: 'secret', cryptoKey: slot.cryptoKey };
  }
  if (slot.kind === 'public') {
    return {
      kind: 'public',
      publicData: slot.data,
      cryptoKey: slot.cryptoKey,
      nonExtractableType: slot.nonExtractableMeta?.keyType,
      nonExtractableDetails: slot.nonExtractableMeta?.details,
    };
  }
  return {
    kind: 'private',
    privateData: slot.data,
    cryptoKey: slot.cryptoKey,
    nonExtractableType: slot.nonExtractableMeta?.keyType,
    nonExtractableDetails: slot.nonExtractableMeta?.details,
    pairedPublicData: slot.nonExtractableMeta?.pairedPublic?.data,
    pairedPublicCryptoKey: slot.nonExtractableMeta?.pairedPublic?.cryptoKey,
  };
}

// --- JWK input parsing (matches keys.js lines 512-620) ---

function decodeJwkB64(str: string, kind: 'RSA' | 'EC' | 'OKP', maxChars?: number): Uint8Array {
  if (maxChars !== undefined && str.length > maxChars) throw invalidJwkError(kind);
  try {
    return fromBase64Url(str);
  } catch {
    throw invalidJwkError(kind);
  }
}

function parseJwkInput(jwk: unknown, isPublic: true): ParsedPublicKey;
function parseJwkInput(jwk: unknown, isPublic: false): ParsedPrivateKey;
function parseJwkInput(jwk: unknown, isPublic: boolean): ParsedPublicKey | ParsedPrivateKey {
  validateObject(jwk, 'key');
  const kty = validateOneOf(jwk.kty, 'key.kty', ['RSA', 'EC', 'OKP'] as const);

  if (kty === 'OKP') {
    const crvStr = validateString(jwk.crv, 'key.crv');
    const crv = validateOneOf(crvStr, 'key.crv', ['Ed25519', 'Ed448', 'X25519', 'X448'] as const);
    const xStr = validateString(jwk.x, 'key.x');
    if (isPublic) {
      if (crv === 'Ed448' || crv === 'X448') {
        throw fault('ENOSYS', `${crv} keys are not supported in WebCrypto`);
      }
      const kind = crv === 'Ed25519' ? 'ed25519' : 'x25519';
      const x = decodeJwkB64(xStr, 'OKP', 64);
      if (x.byteLength !== 32) throw invalidJwkError('OKP');
      return { kind, x };
    }
    const dStr = validateString(jwk.d, 'key.d');
    if (crv === 'Ed448' || crv === 'X448') {
      throw fault('ENOSYS', `${crv} keys are not supported in WebCrypto`);
    }
    const kind = crv === 'Ed25519' ? 'ed25519' : 'x25519';
    const xIn = decodeJwkB64(xStr, 'OKP', 64);
    const d = decodeJwkB64(dStr, 'OKP', 64);
    if (xIn.byteLength !== 32 || d.byteLength !== 32) throw invalidJwkError('OKP');
    const x = kind === 'ed25519' ? deriveEd25519PublicKey(d) : deriveX25519PublicKey(d);
    if (!bytesEqual(xIn, x)) throw invalidJwkError('OKP');
    return { kind, d, x };
  }

  if (kty === 'EC') {
    const crvStr = validateString(jwk.crv, 'key.crv');
    validateOneOf(crvStr, 'key.crv', ['P-256', 'secp256k1', 'P-384', 'P-521'] as const);
    const xStr = validateString(jwk.x, 'key.x');
    const yStr = validateString(jwk.y, 'key.y');
    const dStr = isPublic ? undefined : validateString(jwk.d, 'key.d');
    const normalized = normalizeEcCurveName(crvStr);
    if (!normalized) throw invalidJwkError('EC');
    const info = EC_CURVE_INFO[normalized];
    const xRaw = decodeJwkB64(xStr, 'EC', 128);
    const yRaw = decodeJwkB64(yStr, 'EC', 128);
    if (xRaw.byteLength === 0 || yRaw.byteLength === 0) throw invalidJwkError('EC');
    const xi = bytesToBigInt(xRaw);
    const yi = bytesToBigInt(yRaw);
    if (xi >= info.p || yi >= info.p) throw invalidJwkError('EC');
    const x =
      xRaw.byteLength === info.coordBytes ? xRaw : bigIntToUnsignedBytes(xi, info.coordBytes);
    const y =
      yRaw.byteLength === info.coordBytes ? yRaw : bigIntToUnsignedBytes(yi, info.coordBytes);
    if (!isValidEcPoint(normalized, x, y)) throw invalidJwkError('EC');
    if (dStr === undefined) return { kind: 'ec', namedCurve: normalized, x, y };
    const rawD = decodeJwkB64(dStr, 'EC', 128);
    if (rawD.byteLength === 0) throw invalidJwkError('EC');
    const di = bytesToBigInt(rawD);
    if (di <= 0n || di >= info.n) throw invalidJwkError('EC');
    const dNorm =
      rawD.byteLength === info.coordBytes ? rawD : bigIntToUnsignedBytes(di, info.coordBytes);
    const derived = deriveEcPublicCoords(normalized, dNorm);
    if (!bytesEqual(derived.x, x) || !bytesEqual(derived.y, y)) throw invalidJwkError('EC');
    return { kind: 'ec', namedCurve: normalized, d: dNorm, x, y };
  }

  // RSA (bound decoded fields to MAX_RSA_MODULUS_BITS + a little slack for leading zeros).
  const maxRsaChars = Math.ceil(((MAX_RSA_MODULUS_BITS / 8 + 16) * 4) / 3) + 4;
  const nStr = validateString(jwk.n, 'key.n');
  const eStr = validateString(jwk.e, 'key.e');
  const nBytes = decodeJwkB64(nStr, 'RSA', maxRsaChars);
  const eBytes = decodeJwkB64(eStr, 'RSA', maxRsaChars);
  if (nBytes.byteLength === 0 || eBytes.byteLength === 0) throw invalidJwkError('RSA');
  const n = bytesToBigInt(nBytes);
  const e = bytesToBigInt(eBytes);
  if (!validateRsaPublicBounds(n, e)) throw invalidJwkError('RSA');
  if (isPublic) return { kind: 'rsa', n, e };

  const dStr = validateString(jwk.d, 'key.d');
  const pStr = validateString(jwk.p, 'key.p');
  const qStr = validateString(jwk.q, 'key.q');
  const dpStr = validateString(jwk.dp, 'key.dp');
  const dqStr = validateString(jwk.dq, 'key.dq');
  const qiStr = validateString(jwk.qi, 'key.qi');
  const decodeRsaBig = (raw: string): bigint => {
    const b = decodeJwkB64(raw, 'RSA', maxRsaChars);
    if (b.byteLength === 0) throw invalidJwkError('RSA');
    const v = bytesToBigInt(b);
    if (v <= 0n) throw invalidJwkError('RSA');
    return v;
  };
  const priv: ParsedPrivateKey = {
    kind: 'rsa',
    n,
    e,
    d: decodeRsaBig(dStr),
    p: decodeRsaBig(pStr),
    q: decodeRsaBig(qStr),
    dp: decodeRsaBig(dpStr),
    dq: decodeRsaBig(dqStr),
    qi: decodeRsaBig(qiStr),
  };
  if (!validateRsaPrivateBounds(priv)) throw invalidJwkError('RSA');
  return priv;
}

// --- PEM & DER asymmetric input parsing ---

const SPKI_PEM_LABELS: ReadonlySet<string> = new Set(['PUBLIC KEY', 'RSA PUBLIC KEY']);
const CERT_KEY_PEM_LABELS: ReadonlySet<string> = new Set([
  'CERTIFICATE',
  'X509 CERTIFICATE',
  'TRUSTED CERTIFICATE',
]);
const PUBLIC_PEM_LABELS: ReadonlySet<string> = new Set([
  'PUBLIC KEY',
  'RSA PUBLIC KEY',
  'PRIVATE KEY',
  'RSA PRIVATE KEY',
  'EC PRIVATE KEY',
  'ENCRYPTED PRIVATE KEY',
  'CERTIFICATE',
  'X509 CERTIFICATE',
  'TRUSTED CERTIFICATE',
]);

const PRIVATE_PEM_LABELS: ReadonlySet<string> = new Set([
  'PRIVATE KEY',
  'RSA PRIVATE KEY',
  'EC PRIVATE KEY',
  'ENCRYPTED PRIVATE KEY',
]);

function decryptPemBlock(block: UnwrappedPem, passphrase: Uint8Array | undefined): Uint8Array {
  if (block.label === 'ENCRYPTED PRIVATE KEY') {
    if (passphrase === undefined) throw interruptedPassphraseError();
    return decryptPkcs8Der(block.der, passphrase);
  }
  if (block.legacyCipher !== undefined && block.legacyIv !== undefined) {
    if (passphrase === undefined) throw interruptedPassphraseError();
    return decryptLegacyPem(block.der, block.legacyCipher, block.legacyIv, passphrase);
  }
  return block.der;
}

function decodePkcs8MaybeEncrypted(
  der: Uint8Array,
  passphrase: Uint8Array | undefined,
): ParsedPrivateKey {
  if (isEncryptedPkcs8Der(der)) {
    if (passphrase === undefined) throw missingPassphraseError();
    return decodePkcs8Der(decryptPkcs8Der(der, passphrase));
  }
  return decodePkcs8Der(der);
}

function parsePemAsPublic(pemText: string, passphrase?: Uint8Array): ParsedPublicKey {
  // Prefer explicit public, then certificate, then private fallback, matching OpenSSL load order.
  let found: UnwrappedPem | undefined;
  for (const subset of [SPKI_PEM_LABELS, CERT_KEY_PEM_LABELS]) {
    try {
      found = unwrapPem(pemText, subset);
      break;
    } catch {
      // try next category
    }
  }
  const block = found ?? unwrapPem(pemText, PUBLIC_PEM_LABELS);
  const der = decryptPemBlock(block, passphrase);
  switch (block.label) {
    case 'PUBLIC KEY':
      return decodeSpkiDer(der);
    case 'RSA PUBLIC KEY':
      return decodePublicKeyDer(der, 'pkcs1');
    case 'PRIVATE KEY':
    case 'ENCRYPTED PRIVATE KEY':
      return publicFromPrivateData(decodePkcs8Der(der));
    case 'RSA PRIVATE KEY':
      return publicFromPrivateData(decodePrivateKeyDer(der, 'pkcs1'));
    case 'EC PRIVATE KEY':
      return publicFromPrivateData(decodePrivateKeyDer(der, 'sec1'));
    case 'CERTIFICATE':
    case 'X509 CERTIFICATE':
      return decodeSpkiDer(extractSpkiFromCertDer(der, false));
    case 'TRUSTED CERTIFICATE':
      return decodeSpkiDer(extractSpkiFromCertDer(der, true));
    default:
      throw Object.assign(new Error('error:1E08010C:DECODER routines::unsupported'), {
        code: 'ERR_OSSL_UNSUPPORTED',
      });
  }
}

function parsePemAsPrivate(pemText: string, passphrase?: Uint8Array): ParsedPrivateKey {
  const block = unwrapPem(pemText, PRIVATE_PEM_LABELS);
  const der = decryptPemBlock(block, passphrase);
  switch (block.label) {
    case 'PRIVATE KEY':
    case 'ENCRYPTED PRIVATE KEY':
      return decodePkcs8Der(der);
    case 'RSA PRIVATE KEY':
      return decodePrivateKeyDer(der, 'pkcs1');
    case 'EC PRIVATE KEY':
      return decodePrivateKeyDer(der, 'sec1');
    default:
      throw Object.assign(new Error('error:1E08010C:DECODER routines::unsupported'), {
        code: 'ERR_OSSL_UNSUPPORTED',
      });
  }
}

function bytesToUtf8(data: Uint8Array): string {
  return new TextDecoder().decode(data.buffer instanceof ArrayBuffer ? data : new Uint8Array(data));
}

const createPrivateAllowedTypes = typeList(
  ['string'],
  ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView'],
);
const createPublicAllowedTypes = typeList(
  ['string'],
  ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView', 'KeyObject', 'CryptoKey'],
);

// --- Public createSecretKey / createPublicKey / createPrivateKey ---

export function createSecretKey(key: unknown, encoding?: unknown): SecretKeyObject {
  let bytes: Uint8Array;
  if (typeof key === 'string') {
    bytes = stringBytes(key, encoding);
  } else {
    const view = viewBytes(key);
    if (view === undefined) {
      throw invalidArgType('key', secretBufferTypes, key);
    }
    bytes = view;
  }
  return new SecretKeyObject(makeSecretHandle(bytes));
}

function derivePublicFromPrivateSlot(slot: PrivateKeyHandle): PublicKeyObject {
  if (slot.data) {
    return new PublicKeyObject(makePublicHandle(publicFromPrivateData(slot.data)));
  }
  if (slot.nonExtractableMeta?.pairedPublic) {
    return new PublicKeyObject(slot.nonExtractableMeta.pairedPublic);
  }
  throw fault(
    'ENOSYS',
    'Deriving a public key from an uncaptured non-extractable WebCrypto private key is unsupported',
  );
}

export function createPublicKey(key: unknown): PublicKeyObject {
  if (isKeyObject(key)) {
    const slot = requireKeySlot(key);
    if (slot.kind !== 'private') throw invalidKeyObjectType(slot.kind, 'private');
    return derivePublicFromPrivateSlot(slot);
  }
  if (isCryptoKey(key)) {
    const ko = keyObjectFromCryptoKey(key);
    const slot = requireKeySlot(ko);
    if (slot.kind !== 'private') throw invalidKeyObjectType(slot.kind, 'private');
    return derivePublicFromPrivateSlot(slot);
  }
  if (typeof key === 'string') {
    return new PublicKeyObject(makePublicHandle(parsePemAsPublic(key)));
  }
  const directBytes = viewBytes(key);
  if (directBytes !== undefined) {
    return new PublicKeyObject(makePublicHandle(parsePemAsPublic(bytesToUtf8(directBytes))));
  }
  if (record(key)) {
    const inner = key.key;
    if (isKeyObject(inner)) {
      const slot = requireKeySlot(inner);
      if (slot.kind !== 'private') throw invalidKeyObjectType(slot.kind, 'private');
      return derivePublicFromPrivateSlot(slot);
    }
    if (isCryptoKey(inner)) {
      const ko = keyObjectFromCryptoKey(inner);
      const slot = requireKeySlot(ko);
      if (slot.kind !== 'private') throw invalidKeyObjectType(slot.kind, 'private');
      return derivePublicFromPrivateSlot(slot);
    }
    if (key.format === 'jwk') {
      validateObject(inner, 'key.key');
      return new PublicKeyObject(makePublicHandle(parseJwkInput(inner, true)));
    }
    let rawBytes: Uint8Array;
    if (typeof inner === 'string') {
      rawBytes = stringBytes(inner, key.encoding);
    } else {
      const view = viewBytes(inner);
      if (view === undefined) {
        throw invalidArgType('key.key', createPublicAllowedTypes, inner);
      }
      rawBytes = view;
    }
    const { format, type, passphrase } = parseKeyEncodingOptions(key, undefined, undefined, 'key');
    if (format === 'pem') {
      return new PublicKeyObject(
        makePublicHandle(parsePemAsPublic(bytesToUtf8(rawBytes), passphrase)),
      );
    }
    if (type === 'spki' || type === 'pkcs1') {
      try {
        return new PublicKeyObject(makePublicHandle(decodePublicKeyDer(rawBytes, type)));
      } catch (err) {
        if (type === 'pkcs1') {
          return new PublicKeyObject(
            makePublicHandle(publicFromPrivateData(decodePrivateKeyDer(rawBytes, 'pkcs1'))),
          );
        }
        throw err;
      }
    }
    const privParsed =
      type === 'sec1'
        ? decodePrivateKeyDer(rawBytes, 'sec1')
        : decodePkcs8MaybeEncrypted(rawBytes, passphrase);
    return new PublicKeyObject(makePublicHandle(publicFromPrivateData(privParsed)));
  }
  throw invalidArgType('key', createPublicAllowedTypes, key);
}

export function createPrivateKey(key: unknown): PrivateKeyObject {
  if (isKeyObject(key) || isCryptoKey(key)) {
    throw invalidArgType('key', createPrivateAllowedTypes, key);
  }
  if (typeof key === 'string') {
    return new PrivateKeyObject(makePrivateHandle(parsePemAsPrivate(key)));
  }
  const directBytes = viewBytes(key);
  if (directBytes !== undefined) {
    return new PrivateKeyObject(makePrivateHandle(parsePemAsPrivate(bytesToUtf8(directBytes))));
  }
  if (record(key)) {
    const inner = key.key;
    if (isKeyObject(inner) || isCryptoKey(inner)) {
      throw invalidArgType('key', createPrivateAllowedTypes, inner);
    }
    if (key.format === 'jwk') {
      validateObject(inner, 'key.key');
      return new PrivateKeyObject(makePrivateHandle(parseJwkInput(inner, false)));
    }
    let rawBytes: Uint8Array;
    if (typeof inner === 'string') {
      rawBytes = stringBytes(inner, key.encoding);
    } else {
      const view = viewBytes(inner);
      if (view === undefined) {
        throw invalidArgType('key.key', createPrivateAllowedTypes, inner);
      }
      rawBytes = view;
    }
    const { format, type, passphrase } = parseKeyEncodingOptions(key, undefined, false, 'key');
    if (format === 'pem') {
      return new PrivateKeyObject(
        makePrivateHandle(parsePemAsPrivate(bytesToUtf8(rawBytes), passphrase)),
      );
    }
    const privParsed =
      type === 'pkcs1' || type === 'sec1'
        ? decodePrivateKeyDer(rawBytes, type)
        : decodePkcs8MaybeEncrypted(rawBytes, passphrase);
    return new PrivateKeyObject(makePrivateHandle(privParsed));
  }
  throw invalidArgType('key', createPrivateAllowedTypes, key);
}

// --- Asymmetric key input helper for crypto.sign / crypto.verify ---

export function resolvePublicOrPrivateForVerify(key: unknown): {
  keyObject: PublicKeyObject | PrivateKeyObject;
  options: Record<string, unknown>;
} {
  if (isKeyObject(key)) {
    const slot = requireKeySlot(key);
    if (slot.kind === 'secret') throw invalidKeyObjectType('secret', 'private or public');
    // Safe: KeyObject slots with kind !== 'secret' are exclusively PublicKeyObject | PrivateKeyObject.
    return { keyObject: key as PublicKeyObject | PrivateKeyObject, options: {} };
  }
  if (isCryptoKey(key)) {
    const ko = keyObjectFromCryptoKey(key);
    const slot = requireKeySlot(ko);
    if (slot.kind === 'secret') throw invalidKeyObjectType('secret', 'private or public');
    // Safe: keyObjectFromCryptoKey returns PublicKeyObject | PrivateKeyObject when slot.kind !== 'secret'.
    return { keyObject: ko as PublicKeyObject | PrivateKeyObject, options: {} };
  }
  if (typeof key === 'string' || viewBytes(key) !== undefined) {
    return { keyObject: createPublicKey(key), options: {} };
  }
  if (record(key)) {
    const inner = key.key;
    if (isKeyObject(inner)) {
      const slot = requireKeySlot(inner);
      if (slot.kind === 'secret') throw invalidKeyObjectType('secret', 'private or public');
      // Safe: KeyObject slots with kind !== 'secret' are exclusively PublicKeyObject | PrivateKeyObject.
      return { keyObject: inner as PublicKeyObject | PrivateKeyObject, options: key };
    }
    if (isCryptoKey(inner)) {
      const ko = keyObjectFromCryptoKey(inner);
      const slot = requireKeySlot(ko);
      if (slot.kind === 'secret') throw invalidKeyObjectType('secret', 'private or public');
      // Safe: keyObjectFromCryptoKey returns PublicKeyObject | PrivateKeyObject when slot.kind !== 'secret'.
      return { keyObject: ko as PublicKeyObject | PrivateKeyObject, options: key };
    }
    return { keyObject: createPublicKey(key), options: key };
  }
  throw invalidArgType('key', createPublicAllowedTypes, key);
}

export function resolvePrivateForSign(key: unknown): {
  keyObject: PrivateKeyObject;
  options: Record<string, unknown>;
} {
  if (isKeyObject(key)) {
    const slot = requireKeySlot(key);
    if (slot.kind !== 'private') throw invalidKeyObjectType(slot.kind, 'private');
    // Safe: KeyObject slots with kind === 'private' are exclusively PrivateKeyObject instances.
    return { keyObject: key as PrivateKeyObject, options: {} };
  }
  if (isCryptoKey(key)) {
    const ko = keyObjectFromCryptoKey(key);
    const slot = requireKeySlot(ko);
    if (slot.kind !== 'private') throw invalidKeyObjectType(slot.kind, 'private');
    // Safe: keyObjectFromCryptoKey returns PrivateKeyObject when slot.kind === 'private'.
    return { keyObject: ko as PrivateKeyObject, options: {} };
  }
  if (typeof key === 'string' || viewBytes(key) !== undefined) {
    return { keyObject: createPrivateKey(key), options: {} };
  }
  if (record(key)) {
    const inner = key.key;
    if (isKeyObject(inner)) {
      const slot = requireKeySlot(inner);
      if (slot.kind !== 'private') throw invalidKeyObjectType(slot.kind, 'private');
      // Safe: KeyObject slots with kind === 'private' are exclusively PrivateKeyObject instances.
      return { keyObject: inner as PrivateKeyObject, options: key };
    }
    if (isCryptoKey(inner)) {
      const ko = keyObjectFromCryptoKey(inner);
      const slot = requireKeySlot(ko);
      if (slot.kind !== 'private') throw invalidKeyObjectType(slot.kind, 'private');
      // Safe: keyObjectFromCryptoKey returns PrivateKeyObject when slot.kind === 'private'.
      return { keyObject: ko as PrivateKeyObject, options: key };
    }
    return { keyObject: createPrivateKey(key), options: key };
  }
  throw invalidArgType('key', createPublicAllowedTypes, key);
}

// --- WebCrypto CryptoKey <-> KeyObject bridge ---

function readAlgorithmRecord(ck: CryptoKey): Record<string, unknown> {
  const raw: unknown = ck.algorithm;
  return record(raw) ? raw : {};
}

function fallbackNonExtractableFromCryptoKey(ck: CryptoKey): KeyObject {
  const alg = readAlgorithmRecord(ck);
  const algName = String(alg.name ?? '');
  if (ck.type === 'secret') {
    const bitLen = typeof alg.length === 'number' ? alg.length : 0;
    const ko = new SecretKeyObject(makeNonExtractableSecretHandle(Math.floor(bitLen / 8), ck));
    cacheCryptoKey(ck, ko);
    return ko;
  }
  let keyType: AsymmetricKeyTypeName = 'rsa';
  const details: Record<string, unknown> = {};
  if (algName.startsWith('RSA')) {
    // Node 22.18 WebCrypto generates RSA keys using rsaEncryption (type 'rsa'), even for RSA-PSS.
    keyType = 'rsa';
    if (typeof alg.modulusLength === 'number') details.modulusLength = alg.modulusLength;
    if (alg.publicExponent instanceof Uint8Array) {
      details.publicExponent = bytesToBigInt(alg.publicExponent);
    }
  } else if (algName === 'ECDSA' || algName === 'ECDH') {
    keyType = 'ec';
    const mapped = normalizeEcCurveName(String(alg.namedCurve ?? ''));
    if (mapped && mapped !== 'secp256k1') details.namedCurve = mapped;
  } else if (algName === 'Ed25519') {
    keyType = 'ed25519';
  } else if (algName === 'X25519') {
    keyType = 'x25519';
  }
  const ko =
    ck.type === 'public'
      ? new PublicKeyObject(makeNonExtractablePublicHandle(keyType, details, ck))
      : new PrivateKeyObject(makeNonExtractablePrivateHandle(keyType, details, ck));
  cacheCryptoKey(ck, ko);
  return ko;
}

function keyObjectFromCryptoKey(ck: CryptoKey, warnDeprecated = true): KeyObject {
  if (warnDeprecated) warnCryptoKeyDeprecated();
  const existing = cryptoKeyCache.get(ck);
  if (existing) return existing;
  return fallbackNonExtractableFromCryptoKey(ck);
}

function buildKeyObjectFromImported(
  format: string,
  snapshot: Uint8Array | Record<string, unknown> | undefined,
  ck: CryptoKey,
): KeyObject | undefined {
  if (!snapshot) return undefined;
  try {
    if (ck.type === 'secret') {
      if (format === 'raw' && snapshot instanceof Uint8Array) {
        return new SecretKeyObject(makeSecretHandle(snapshot, ck));
      }
      if (format === 'jwk' && !(snapshot instanceof Uint8Array) && typeof snapshot.k === 'string') {
        return new SecretKeyObject(makeSecretHandle(fromBase64Url(snapshot.k), ck));
      }
    } else if (ck.type === 'public') {
      if (format === 'spki' && snapshot instanceof Uint8Array) {
        return new PublicKeyObject(makePublicHandle(decodeSpkiDer(snapshot), ck));
      }
      if (format === 'raw' && snapshot instanceof Uint8Array) {
        const alg = readAlgorithmRecord(ck);
        if (alg.name === 'Ed25519' || alg.name === 'X25519') {
          return new PublicKeyObject(
            makePublicHandle(
              { kind: alg.name === 'Ed25519' ? 'ed25519' : 'x25519', x: snapshot },
              ck,
            ),
          );
        }
        if ((alg.name === 'ECDSA' || alg.name === 'ECDH') && typeof alg.namedCurve === 'string') {
          const curve = normalizeEcCurveName(alg.namedCurve);
          if (curve && curve !== 'secp256k1') {
            const { x, y } = decodeEcPoint(curve, snapshot, false);
            return new PublicKeyObject(
              makePublicHandle({ kind: 'ec', namedCurve: curve, x, y }, ck),
            );
          }
        }
      }
      if (format === 'jwk' && !(snapshot instanceof Uint8Array)) {
        return new PublicKeyObject(makePublicHandle(parseJwkInput(snapshot, true), ck));
      }
    } else if (ck.type === 'private') {
      if (format === 'pkcs8' && snapshot instanceof Uint8Array) {
        return new PrivateKeyObject(makePrivateHandle(decodePkcs8Der(snapshot), ck));
      }
      if (format === 'jwk' && !(snapshot instanceof Uint8Array)) {
        return new PrivateKeyObject(makePrivateHandle(parseJwkInput(snapshot, false), ck));
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function cloneKeyObjectForClonedCryptoKey(origKo: KeyObject, clonedCk: CryptoKey): KeyObject {
  const slot = keySlots.get(origKo);
  if (!slot) return origKo;
  if (slot.kind === 'secret') {
    if (slot.bytes !== undefined) {
      return new SecretKeyObject(makeSecretHandle(slot.bytes, clonedCk));
    }
    return new SecretKeyObject(makeNonExtractableSecretHandle(slot.byteLength, clonedCk));
  }
  if (slot.kind === 'public') {
    if (slot.data !== undefined) {
      return new PublicKeyObject(makePublicHandle(slot.data, clonedCk));
    }
    const meta = slot.nonExtractableMeta!;
    return new PublicKeyObject(
      makeNonExtractablePublicHandle(meta.keyType, { ...meta.details }, clonedCk),
    );
  }
  if (slot.data !== undefined) {
    return new PrivateKeyObject(makePrivateHandle(slot.data, clonedCk));
  }
  const meta = slot.nonExtractableMeta!;
  return new PrivateKeyObject(
    makeNonExtractablePrivateHandle(meta.keyType, { ...meta.details }, clonedCk, meta.pairedPublic),
  );
}

function cloneSyntheticCryptoKey(origSyn: CryptoKey, spec: SyntheticCryptoKeySlot): CryptoKey {
  // Safe: CryptoKey.prototype getters read syntheticCryptoKeys, and SubtleCrypto materializes lazily.
  const clonedCk = Object.create(CryptoKey.prototype) as CryptoKey;
  const baseAlg = spec.cleanAlgorithm ?? spec.algorithm;
  const baseUsages = spec.cleanUsages ?? spec.usages;
  const clonedSpec: SyntheticCryptoKeySlot = {
    type: spec.type,
    extractable: spec.extractable,
    algorithm: cloneAlgorithmMeta(baseAlg),
    usages: [...baseUsages],
    importFormat: spec.importFormat,
    importData: toBufferSource(spec.importData),
    importAlgorithm:
      typeof spec.importAlgorithm === 'object' && spec.importAlgorithm !== null
        ? (cloneAlgorithmMeta(
            spec.importAlgorithm as unknown as Record<string, unknown>,
          ) as unknown as SyntheticCryptoKeySlot['importAlgorithm'])
        : spec.importAlgorithm,
    cleanAlgorithm: cloneAlgorithmMeta(baseAlg),
    cleanUsages: Object.freeze([...baseUsages]),
  };
  syntheticCryptoKeys.set(clonedCk, clonedSpec);
  cryptoKeyIdentity.set(clonedCk, getCryptoKeyIdentity(origSyn));
  const origKo = cryptoKeyCache.get(origSyn);
  if (origKo) {
    cacheCryptoKey(clonedCk, cloneKeyObjectForClonedCryptoKey(origKo, clonedCk));
  }
  return clonedCk;
}

const nativeObjToString = Object.prototype.toString;

function isWalkableGenericObject(obj: object): boolean {
  const proto: unknown = Object.getPrototypeOf(obj);
  if (proto === Object.prototype || proto === null) return true;
  if (ArrayBuffer.isView(obj)) return false;
  // Userland class instances clone into plain objects; reject exotic/platform/branded objects.
  let cur: object | null = obj;
  let hops = 0;
  while (cur !== null && cur !== Object.prototype) {
    if (hops++ > 64 || Object.hasOwn(cur, Symbol.toStringTag)) return false;
    cur = Object.getPrototypeOf(cur);
  }
  const tag = Reflect.apply(nativeObjToString, obj, []);
  return (tag === '[object Object]' || tag === '[object Arguments]') && !isCryptoKey(obj);
}

function defineDataProp(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function installStructuredCloneCapture(): void {
  let owner: object | null = globalThis;
  let origDesc: PropertyDescriptor | undefined;
  while (owner && !(origDesc = Object.getOwnPropertyDescriptor(owner, 'structuredClone'))) {
    owner = Object.getPrototypeOf(owner);
  }
  if (!owner || typeof origDesc?.value !== 'function') return;
  // Safe: origDesc.value was verified callable above.
  const nativeStructuredClone = origDesc.value as (this: unknown, ...args: unknown[]) => unknown;

  const wrapped = {
    structuredClone(this: unknown, value: unknown, options?: unknown): unknown {
      const callArgs =
        arguments.length === 0 ? [] : arguments.length === 1 ? [value] : [value, options];
      if (
        arguments.length === 0 ||
        !anyTrackedCryptoKeyCreated ||
        typeof value !== 'object' ||
        value === null
      ) {
        return Reflect.apply(nativeStructuredClone, this, callArgs);
      }

      const visitedScan = new Set<object>();
      let foundSynthetic = false;
      let foundNativeCached = false;
      let foundAccessor = false;
      const scanStack: unknown[] = [value];

      try {
        while (scanStack.length > 0) {
          const node = scanStack.pop();
          if (typeof node !== 'object' || node === null) continue;
          if (syntheticCryptoKeys.has(node)) {
            foundSynthetic = true;
            continue;
          }
          // Safe: cryptoKeyCache only stores CryptoKey keys and WeakMap.has tolerates any object.
          if (cryptoKeyCache.has(node as CryptoKey)) {
            foundNativeCached = true;
            continue;
          }
          if (visitedScan.has(node)) continue;
          visitedScan.add(node);
          if (node instanceof Map) {
            for (const [k, v] of node.entries()) {
              scanStack.push(k, v);
            }
          } else if (node instanceof Set) {
            for (const v of node.values()) scanStack.push(v);
          } else if (Array.isArray(node) || isWalkableGenericObject(node)) {
            for (const key of Object.keys(node)) {
              const desc = Object.getOwnPropertyDescriptor(node, key);
              if (!desc) continue;
              if ('value' in desc) {
                const v: unknown = desc.value;
                if (typeof v === 'object' && v !== null) scanStack.push(v);
              } else {
                foundAccessor = true;
              }
            }
          }
        }
      } catch {
        // Defer proxy/exotic failures to native structuredClone.
        return Reflect.apply(nativeStructuredClone, this, callArgs);
      }

      if (!foundSynthetic && !foundNativeCached && !foundAccessor) {
        return Reflect.apply(nativeStructuredClone, this, callArgs);
      }

      const origSynToMarker = new Map<object, object>();
      const markerToOrigSyn = new Map<
        object,
        { origCk: CryptoKey; spec: SyntheticCryptoKeySlot }
      >();
      const origToRep = new Map<object, object>();
      const needsBuild = foundSynthetic || foundAccessor;

      const shellOrLeaf = (
        node: unknown,
        work: Array<{ src: object; rep: object; kind: 'arr' | 'obj' | 'map' | 'set' }>,
      ): unknown => {
        if (typeof node !== 'object' || node === null) return node;
        const spec = syntheticCryptoKeys.get(node);
        if (spec) {
          foundSynthetic = true;
          let marker = origSynToMarker.get(node);
          if (!marker) {
            marker = {};
            origSynToMarker.set(node, marker);
            // Safe: syntheticCryptoKeys only registers instances created on CryptoKey.prototype.
            markerToOrigSyn.set(marker, { origCk: node as CryptoKey, spec });
          }
          return marker;
        }
        if (cryptoKeyCache.has(node as CryptoKey)) {
          foundNativeCached = true;
          return node;
        }
        const existing = origToRep.get(node);
        if (existing) return existing;
        if (Array.isArray(node)) {
          const rep: unknown[] = new Array(node.length);
          origToRep.set(node, rep);
          work.push({ src: node, rep, kind: 'arr' });
          return rep;
        }
        if (node instanceof Map) {
          const rep = new Map<unknown, unknown>();
          origToRep.set(node, rep);
          work.push({ src: node, rep, kind: 'map' });
          return rep;
        }
        if (node instanceof Set) {
          const rep = new Set<unknown>();
          origToRep.set(node, rep);
          work.push({ src: node, rep, kind: 'set' });
          return rep;
        }
        if (isWalkableGenericObject(node)) {
          const rep: Record<string, unknown> = {};
          origToRep.set(node, rep);
          work.push({ src: node, rep, kind: 'obj' });
          return rep;
        }
        return node;
      };

      let repRoot: unknown = value;
      if (needsBuild) {
        const work: Array<{ src: object; rep: object; kind: 'arr' | 'obj' | 'map' | 'set' }> = [];
        repRoot = shellOrLeaf(value, work);
        for (let wi = 0; wi < work.length; wi++) {
          const task = work[wi]!;
          if (task.kind === 'map') {
            const dst = task.rep as Map<unknown, unknown>;
            for (const [k, v] of (task.src as Map<unknown, unknown>).entries()) {
              dst.set(shellOrLeaf(k, work), shellOrLeaf(v, work));
            }
          } else if (task.kind === 'set') {
            const dst = task.rep as Set<unknown>;
            for (const v of (task.src as Set<unknown>).values()) {
              dst.add(shellOrLeaf(v, work));
            }
          } else {
            const srcRec = task.src as Record<string, unknown>;
            for (const key of Object.keys(task.src)) {
              if (!Object.prototype.propertyIsEnumerable.call(task.src, key)) continue;
              defineDataProp(task.rep, key, shellOrLeaf(srcRec[key], work));
            }
          }
        }
      }

      const repArgs = arguments.length > 1 ? [repRoot, options] : [repRoot];
      const clonedRoot = Reflect.apply(nativeStructuredClone, this, repArgs);
      if (!foundSynthetic && !foundNativeCached) return clonedRoot;

      const restoredContainers = new WeakSet<object>();
      const clonedMarkerToSyn = new WeakMap<object, CryptoKey>();
      const restoreWork: Array<{ rep: object; clone: object }> = [];

      const mapChild = (repNode: unknown, cloneNode: unknown): unknown => {
        if (typeof repNode === 'object' && repNode !== null) {
          const synEntry = markerToOrigSyn.get(repNode);
          if (synEntry && typeof cloneNode === 'object' && cloneNode !== null) {
            let synClone = clonedMarkerToSyn.get(cloneNode);
            if (!synClone) {
              synClone = cloneSyntheticCryptoKey(synEntry.origCk, synEntry.spec);
              clonedMarkerToSyn.set(cloneNode, synClone);
            }
            return synClone;
          }
          if (isCryptoKey(repNode) && isCryptoKey(cloneNode)) {
            cryptoKeyIdentity.set(cloneNode, getCryptoKeyIdentity(repNode));
            const cachedKo = cryptoKeyCache.get(repNode);
            if (cachedKo && !cryptoKeyCache.has(cloneNode)) {
              cacheCryptoKey(cloneNode, cloneKeyObjectForClonedCryptoKey(cachedKo, cloneNode));
            }
            return cloneNode;
          }
          if (
            typeof cloneNode === 'object' &&
            cloneNode !== null &&
            !restoredContainers.has(cloneNode)
          ) {
            if (
              (Array.isArray(repNode) && Array.isArray(cloneNode)) ||
              (repNode instanceof Map && cloneNode instanceof Map) ||
              (repNode instanceof Set && cloneNode instanceof Set) ||
              (isWalkableGenericObject(repNode) &&
                (Object.getPrototypeOf(cloneNode) === Object.prototype ||
                  Object.getPrototypeOf(cloneNode) === null))
            ) {
              restoredContainers.add(cloneNode);
              restoreWork.push({ rep: repNode, clone: cloneNode });
            }
          }
        }
        return cloneNode;
      };

      const outRoot = mapChild(repRoot, clonedRoot);
      for (let ri = 0; ri < restoreWork.length; ri++) {
        const { rep, clone } = restoreWork[ri]!;
        if (rep instanceof Map && clone instanceof Map) {
          const repEntries = Array.from(rep.entries());
          const cloneEntries = Array.from(clone.entries());
          clone.clear();
          const count = Math.min(repEntries.length, cloneEntries.length);
          for (let i = 0; i < count; i++) {
            const [rk, rv] = repEntries[i]!;
            const [ck, cv] = cloneEntries[i]!;
            clone.set(mapChild(rk, ck), mapChild(rv, cv));
          }
        } else if (rep instanceof Set && clone instanceof Set) {
          const repVals = Array.from(rep.values());
          const cloneVals = Array.from(clone.values());
          clone.clear();
          const count = Math.min(repVals.length, cloneVals.length);
          for (let i = 0; i < count; i++) {
            clone.add(mapChild(repVals[i], cloneVals[i]));
          }
        } else {
          for (const key of Object.keys(rep)) {
            if (!Object.hasOwn(clone, key)) continue;
            const rd = Object.getOwnPropertyDescriptor(rep, key);
            const cd = Object.getOwnPropertyDescriptor(clone, key);
            if (rd && 'value' in rd && cd && 'value' in cd) {
              const next = mapChild(rd.value, cd.value);
              if (next !== cd.value) defineDataProp(clone, key, next);
            }
          }
        }
      }
      return outRoot;
    },
  }.structuredClone;

  const lenDesc = Object.getOwnPropertyDescriptor(nativeStructuredClone, 'length');
  if (lenDesc) Object.defineProperty(wrapped, 'length', lenDesc);
  Object.defineProperty(owner, 'structuredClone', { ...origDesc, value: wrapped });
}

const SUBTLE_METHODS = [
  'decrypt',
  'deriveBits',
  'deriveKey',
  'digest',
  'encrypt',
  'exportKey',
  'generateKey',
  'importKey',
  'sign',
  'unwrapKey',
  'verify',
  'wrapKey',
] as const;

let subtleCaptureInstalled = false;

function installCryptoKeyPrototypeGetters(): void {
  if (typeof CryptoKey === 'undefined') return;
  const ckProto = CryptoKey.prototype;
  const typeDesc = Object.getOwnPropertyDescriptor(ckProto, 'type');
  if (typeof typeDesc?.get === 'function') {
    // Safe: CryptoKey.prototype.type is a WebIDL attribute getter returning KeyType.
    const origGet = typeDesc.get as (this: unknown) => KeyType;
    nativeCryptoKeyTypeGetter = origGet;
    Object.defineProperty(ckProto, 'type', {
      ...typeDesc,
      get(this: unknown): KeyType {
        const syn =
          typeof this === 'object' && this !== null ? syntheticCryptoKeys.get(this) : undefined;
        if (syn) return syn.type;
        try {
          return Reflect.apply(origGet, this, []);
        } catch {
          throw invalidThisError('CryptoKey');
        }
      },
    });
  }
  const extDesc = Object.getOwnPropertyDescriptor(ckProto, 'extractable');
  if (typeof extDesc?.get === 'function')
    nativeCryptoKeyExtractableGetter = extDesc.get as (this: unknown) => boolean;
  const algDesc = Object.getOwnPropertyDescriptor(ckProto, 'algorithm');
  if (typeof algDesc?.get === 'function')
    nativeCryptoKeyAlgorithmGetter = algDesc.get as (this: unknown) => KeyAlgorithm;
  const useDesc = Object.getOwnPropertyDescriptor(ckProto, 'usages');
  if (typeof useDesc?.get === 'function')
    nativeCryptoKeyUsagesGetter = useDesc.get as (this: unknown) => KeyUsage[];

  for (const prop of ['extractable', 'algorithm', 'usages'] as const) {
    const desc = prop === 'extractable' ? extDesc : prop === 'algorithm' ? algDesc : useDesc;
    if (typeof desc?.get !== 'function') continue;
    // Safe: desc.get was verified to be a function above.
    const origGet = desc.get as (this: unknown) => unknown;
    Object.defineProperty(ckProto, prop, {
      ...desc,
      get(this: unknown): unknown {
        if (typeof this !== 'object' || this === null) throw invalidThisError('CryptoKey');
        const syn = syntheticCryptoKeys.get(this);
        if (syn) return syn[prop];
        if (prop === 'usages') {
          const cached = cachedNativeUsages.get(this);
          if (cached !== undefined) return cached;
          let got: unknown;
          try {
            got = Reflect.apply(origGet, this, []);
          } catch {
            throw invalidThisError('CryptoKey');
          }
          if (Array.isArray(got)) {
            const arr = new Array<KeyUsage>(got.length);
            for (let i = 0; i < got.length; i++) arr[i] = got[i] as KeyUsage;
            cachedNativeUsages.set(this, arr);
            return arr;
          }
          return got;
        }
        try {
          return Reflect.apply(origGet, this, []);
        } catch {
          throw invalidThisError('CryptoKey');
        }
      },
    });
  }
}

function installCryptoPrototypeBrandChecks(): void {
  if (typeof Crypto === 'undefined') return;
  const proto = Crypto.prototype;
  const subtleDesc = Object.getOwnPropertyDescriptor(proto, 'subtle');
  if (typeof subtleDesc?.get === 'function') {
    const origGet = subtleDesc.get as (this: unknown) => SubtleCrypto;
    Object.defineProperty(proto, 'subtle', {
      ...subtleDesc,
      get(this: unknown): SubtleCrypto {
        try {
          return Reflect.apply(origGet, this, []);
        } catch {
          throw invalidThisError('Crypto');
        }
      },
    });
  }
  for (const method of ['getRandomValues', 'randomUUID'] as const) {
    const desc = Object.getOwnPropertyDescriptor(proto, method);
    const orig: unknown = desc?.value;
    if (!desc || typeof orig !== 'function') continue;
    const fn = {
      [method](this: unknown, ...args: unknown[]): unknown {
        if (this !== browserCrypto) throw invalidThisError('Crypto');
        return Reflect.apply(orig, this, args);
      },
    }[method];
    Object.defineProperty(fn, 'length', { value: orig.length });
    Object.defineProperty(proto, method, { ...desc, value: fn });
  }
}

const RAW_ALIAS_FORMATS = new Set(['raw-secret', 'raw-public', 'raw-private', 'raw-seed']);
const KNOWN_KEY_FORMATS = new Set([
  'raw',
  'pkcs8',
  'spki',
  'jwk',
  'raw-secret',
  'raw-public',
  'raw-private',
  'raw-seed',
]);
const RAW_SECRET_ALGS = new Set([
  'AES-CTR',
  'AES-CBC',
  'AES-GCM',
  'AES-KW',
  'HMAC',
  'HKDF',
  'PBKDF2',
]);
const RAW_PUBLIC_ALGS = new Set(['ECDSA', 'ECDH', 'Ed25519', 'X25519']);
const IMPORTABLE_ALGS = new Set([
  'AES-CTR',
  'AES-CBC',
  'AES-GCM',
  'AES-KW',
  'HMAC',
  'HKDF',
  'PBKDF2',
  'RSASSA-PKCS1-v1_5',
  'RSA-PSS',
  'RSA-OAEP',
  'ECDSA',
  'ECDH',
  'Ed25519',
  'X25519',
]);
const GET_PUBLIC_KEY_ALLOWED: Readonly<Record<string, readonly KeyUsage[]>> = Object.assign(
  Object.create(null),
  {
    'RSASSA-PKCS1-v1_5': ['verify'],
    'RSA-PSS': ['verify'],
    'RSA-OAEP': ['encrypt', 'wrapKey'],
    ECDSA: ['verify'],
    ECDH: [],
    Ed25519: ['verify'],
    X25519: [],
  },
);

function installIllegalConstructors(supports: (...args: unknown[]) => boolean): void {
  for (const ctorName of ['Crypto', 'SubtleCrypto', 'CryptoKey'] as const) {
    const orig: unknown = Reflect.get(globalThis, ctorName);
    if (typeof orig !== 'function') continue;
    const origProto: unknown = Reflect.get(orig, 'prototype');
    if (typeof origProto !== 'object' || origProto === null) continue;
    const ctor = {
      [ctorName]: function (this: unknown) {
        if (!new.target) {
          throw new TypeError(`Class constructor ${ctorName} cannot be invoked without 'new'`);
        }
        throw Object.assign(new TypeError('Illegal constructor'), {
          code: 'ERR_ILLEGAL_CONSTRUCTOR',
        });
      },
    }[ctorName];
    Object.defineProperty(ctor, 'prototype', {
      value: origProto,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    if (ctorName === 'SubtleCrypto') {
      Object.defineProperty(ctor, 'supports', {
        value: supports,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    Object.defineProperty(origProto, 'constructor', {
      value: ctor,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(globalThis, ctorName, {
      value: ctor,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}

export function installSubtleCryptoKeyCapture(retain: () => () => void): void {
  if (subtleCaptureInstalled || typeof SubtleCrypto === 'undefined') return;
  subtleCaptureInstalled = true;

  installCryptoKeyPrototypeGetters();
  installCryptoPrototypeBrandChecks();
  installIllegalConstructors(
    createSubtleSupports({ isCryptoKey, getSlots: getCleanCryptoKeySlots }),
  );
  installStructuredCloneCapture();

  const proto = SubtleCrypto.prototype;
  const exportDesc = Object.getOwnPropertyDescriptor(proto, 'exportKey');
  const importDesc = Object.getOwnPropertyDescriptor(proto, 'importKey');
  // Safe: SubtleCrypto.prototype.exportKey/importKey are native WebCrypto methods returning Promises.
  const rawExport =
    typeof exportDesc?.value === 'function'
      ? (exportDesc.value as (this: unknown, format: string, key: CryptoKey) => Promise<unknown>)
      : undefined;
  const rawImport =
    typeof importDesc?.value === 'function'
      ? (importDesc.value as (this: unknown, ...args: unknown[]) => Promise<CryptoKey>)
      : undefined;

  const hasSyntheticKey = (val: unknown): val is object =>
    typeof val === 'object' && val !== null && syntheticCryptoKeys.has(val);

  const snapshotValue = (val: unknown, depth: number): unknown => {
    if (typeof val !== 'object' || val === null || depth > 4) return val;
    if (syntheticCryptoKeys.has(val)) return val;
    if (ArrayBuffer.isView(val)) {
      try {
        const buf = val.buffer;
        if (!(buf instanceof ArrayBuffer) || Reflect.get(buf, 'detached') === true) return val;
        if (val.byteLength === 0) return new Uint8Array(0);
      } catch {
        return val;
      }
      const vb = viewBytes(val);
      return vb ? toBufferSource(vb) : val;
    }
    if (val instanceof ArrayBuffer) {
      if (Reflect.get(val, 'detached') === true) return val;
      return val.slice(0);
    }
    if (Array.isArray(val)) return val.map((item) => snapshotValue(item, depth + 1));
    if (isCryptoKey(val)) return val;
    // Iterable usages like Set or custom object: copy plain/inherited enumerable plus standard WebCrypto fields.
    const protoObj: unknown = Object.getPrototypeOf(val);
    if (protoObj !== Object.prototype && protoObj !== null) {
      // Fall back to `in` enumeration for custom proto algorithm wrappers if small, else keep.
      const iterFn: unknown = Reflect.get(val, Symbol.iterator);
      if (typeof iterFn === 'function') {
        return Array.from(val as Iterable<unknown>, (item) => snapshotValue(item, depth + 1));
      }
      const tag = Reflect.apply(nativeObjToString, val, []);
      if (tag !== '[object Object]') return val;
    }
    const out: Record<string, unknown> = {};
    for (const k in val as Record<string, unknown>) {
      if (k === '__proto__') continue;
      out[k] = snapshotValue((val as Record<string, unknown>)[k], depth + 1);
    }
    return out;
  };

  const materializeSynthetic = (subtleReceiver: unknown, keyObj: object): Promise<CryptoKey> => {
    const spec = syntheticCryptoKeys.get(keyObj)!;
    if (!spec.materialized) {
      if (!rawImport) {
        return Promise.reject(fault('ENOSYS', 'SubtleCrypto.importKey is unavailable'));
      }
      const impAlg =
        typeof spec.importAlgorithm === 'object' && spec.importAlgorithm !== null
          ? cloneAlgorithmMeta(spec.importAlgorithm as unknown as Record<string, unknown>)
          : spec.importAlgorithm;
      spec.materialized = Reflect.apply(rawImport, subtleReceiver, [
        spec.importFormat,
        toBufferSource(spec.importData),
        impAlg,
        spec.extractable,
        [...(spec.cleanUsages ?? spec.usages)],
      ]).catch((err: unknown) => {
        spec.materialized = undefined;
        throw err;
      });
    }
    return spec.materialized;
  };

  const algNameOf = (arg: unknown): string => {
    if (typeof arg === 'string') return arg.toUpperCase();
    if (record(arg) && typeof arg.name === 'string') return arg.name.toUpperCase();
    return '';
  };

  const reimportNonExtractable = async (
    subtleReceiver: unknown,
    ck: CryptoKey,
  ): Promise<CryptoKey | undefined> => {
    if (!rawExport || !rawImport || !ck.extractable) return undefined;
    const fmt = ck.type === 'secret' ? 'raw' : ck.type === 'public' ? 'spki' : 'pkcs8';
    const exported = await Reflect.apply(rawExport, subtleReceiver, [fmt, ck]);
    if (!(exported instanceof ArrayBuffer)) return undefined;
    const bytes = new Uint8Array(exported);
    const alg = cloneAlgorithmMeta(readAlgorithmRecord(ck));
    const nonExt = await Reflect.apply(rawImport, subtleReceiver, [
      fmt,
      toBufferSource(bytes),
      alg,
      false,
      [...ck.usages],
    ]);
    if (!isCryptoKey(nonExt)) return undefined;
    if (ck.type === 'secret') {
      cacheCryptoKey(nonExt, new SecretKeyObject(makeSecretHandle(bytes, nonExt)));
    } else if (ck.type === 'public') {
      cacheCryptoKey(nonExt, new PublicKeyObject(makePublicHandle(decodeSpkiDer(bytes), nonExt)));
    } else {
      cacheCryptoKey(
        nonExt,
        new PrivateKeyObject(makePrivateHandle(decodePkcs8Der(bytes), nonExt)),
      );
    }
    return nonExt;
  };

  const captureSingleCryptoKey = async (
    subtleReceiver: unknown,
    ck: CryptoKey,
    fallbackBitLen?: number,
  ): Promise<void> => {
    if (cryptoKeyCache.has(ck)) return;
    if (ck.extractable && rawExport) {
      if (ck.type === 'secret') {
        const raw = await Reflect.apply(rawExport, subtleReceiver, ['raw', ck]);
        if (raw instanceof ArrayBuffer) {
          cacheCryptoKey(ck, new SecretKeyObject(makeSecretHandle(new Uint8Array(raw), ck)));
        }
      } else if (ck.type === 'public') {
        const spki = await Reflect.apply(rawExport, subtleReceiver, ['spki', ck]);
        if (spki instanceof ArrayBuffer) {
          cacheCryptoKey(
            ck,
            new PublicKeyObject(makePublicHandle(decodeSpkiDer(new Uint8Array(spki)), ck)),
          );
        }
      } else if (ck.type === 'private') {
        const pkcs8 = await Reflect.apply(rawExport, subtleReceiver, ['pkcs8', ck]);
        if (pkcs8 instanceof ArrayBuffer) {
          cacheCryptoKey(
            ck,
            new PrivateKeyObject(makePrivateHandle(decodePkcs8Der(new Uint8Array(pkcs8)), ck)),
          );
        }
      }
    } else if (
      ck.type === 'secret' &&
      fallbackBitLen !== undefined &&
      typeof readAlgorithmRecord(ck).length !== 'number'
    ) {
      cacheCryptoKey(
        ck,
        new SecretKeyObject(makeNonExtractableSecretHandle(Math.floor(fallbackBitLen / 8), ck)),
      );
    } else {
      fallbackNonExtractableFromCryptoKey(ck);
    }
  };

  for (const name of SUBTLE_METHODS) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    const original: unknown = descriptor?.value;
    if (!descriptor || typeof original !== 'function') continue;

    const wrapped = {
      [name](this: unknown, ...args: unknown[]): Promise<unknown> {
        if (this !== browserSubtle) {
          return Promise.reject(invalidThisError('SubtleCrypto'));
        }
        let importFormat = '';
        let importSnapshot: Uint8Array | Record<string, unknown> | undefined;
        let synArg1: object | undefined;
        let synArg2: object | undefined;
        let synAlgPub: object | undefined;
        let extIdx = -1;
        let wantsNonExtCapture = false;
        let wantsKdfUnwrapCapture = false;
        let pbkdf2TooManyIters = false;
        let ecBadUsageAlg: string | undefined;
        let hmacBadLen = false;
        let deriveKeyNoUsage = false;
        let deriveKeyZeroHmac = false;
        let ecdhPreErr: Error | undefined;
        let ecdhPostErr: DOMException | undefined;
        let kdfFallbackBits: number | undefined;
        let baseArgs = args;
        try {
          if (args.length >= original.length) {
            const fmtArg =
              name === 'importKey' ||
              name === 'exportKey' ||
              name === 'wrapKey' ||
              name === 'unwrapKey'
                ? typeof args[0] === 'string'
                  ? args[0]
                  : undefined
                : 'raw';
            const fmtKnown = fmtArg !== undefined && KNOWN_KEY_FORMATS.has(fmtArg);

            // Reject non-ASCII algorithm names Blink may Unicode-fold, without tripping getters.
            if (fmtKnown) {
              const badAscii =
                ((name === 'encrypt' ||
                  name === 'decrypt' ||
                  name === 'sign' ||
                  name === 'verify' ||
                  name === 'digest' ||
                  name === 'generateKey' ||
                  name === 'deriveBits' ||
                  name === 'deriveKey') &&
                  hasNonAsciiAlgName(args[0])) ||
                (name === 'deriveKey' && hasNonAsciiAlgName(args[2])) ||
                (name === 'importKey' && hasNonAsciiAlgName(args[2])) ||
                ((name === 'wrapKey' || name === 'unwrapKey') && hasNonAsciiAlgName(args[3])) ||
                (name === 'unwrapKey' && hasNonAsciiAlgName(args[4]));
              if (badAscii) {
                throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
              }
            }

            if (
              (name === 'importKey' || name === 'unwrapKey') &&
              fmtArg !== undefined &&
              RAW_ALIAS_FORMATS.has(fmtArg)
            ) {
              const algIdx = name === 'importKey' ? 2 : 4;
              const algIn = args[algIdx];
              let rawName = peekAlgName(algIn);
              let nextArgs: unknown[] | undefined;
              if (rawName === undefined && record(algIn)) {
                const got = algIn.name;
                if (typeof got === 'symbol') throw new TypeError('Algorithm name is a Symbol');
                if (got !== undefined) {
                  rawName = String(got);
                  nextArgs = [...args];
                  nextArgs[algIdx] = { ...algIn, name: rawName };
                }
              }
              const canon = rawName === undefined ? undefined : canonicalSubtleAlgName(rawName);
              if (!canon || !IMPORTABLE_ALGS.has(canon)) {
                throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
              }
              const allowed =
                (fmtArg === 'raw-secret' && RAW_SECRET_ALGS.has(canon)) ||
                (fmtArg === 'raw-public' && RAW_PUBLIC_ALGS.has(canon));
              if (!allowed) {
                throw new DOMException(
                  `Unable to import ${canon} using ${fmtArg} format`,
                  'NotSupportedError',
                );
              }
              args = nextArgs ?? [...args];
              args[0] = 'raw';
              baseArgs = args;
            } else if (
              (name === 'exportKey' || name === 'wrapKey') &&
              fmtArg !== undefined &&
              RAW_ALIAS_FORMATS.has(fmtArg) &&
              isCryptoKey(args[1])
            ) {
              const slots = getCleanCryptoKeySlots(args[1]);
              const algName = String(slots.algorithm.name);
              const allowed =
                (fmtArg === 'raw-secret' && slots.type === 'secret') ||
                (fmtArg === 'raw-public' &&
                  slots.type === 'public' &&
                  RAW_PUBLIC_ALGS.has(algName));
              if (!allowed) {
                throw new DOMException(
                  `Unable to export ${algName} ${slots.type} key using ${fmtArg} format`,
                  'NotSupportedError',
                );
              }
              args = [...args];
              args[0] = 'raw';
              baseArgs = args;
            }

            if (
              name === 'importKey' &&
              typeof args[0] === 'string' &&
              KNOWN_KEY_FORMATS.has(args[0])
            ) {
              const effFmt = args[0];
              const kd = args[1];
              const isBufSrc =
                kd instanceof ArrayBuffer ||
                (ArrayBuffer.isView(kd) && kd.buffer instanceof ArrayBuffer);
              const peeked = peekAlgName(args[2]);
              const canon = peeked === undefined ? undefined : canonicalSubtleAlgName(peeked);
              const knownUnsupported =
                peeked !== undefined && (!canon || !IMPORTABLE_ALGS.has(canon));
              if (effFmt === 'jwk') {
                if (isBufSrc) {
                  if (knownUnsupported) {
                    throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
                  }
                  throw new TypeError('keyData must be a JsonWebKey object');
                }
                if (
                  kd === null ||
                  (typeof SharedArrayBuffer !== 'undefined' && kd instanceof SharedArrayBuffer)
                ) {
                  args = [...args];
                  args[1] = {};
                  baseArgs = args;
                } else if ((canon === 'ECDSA' || canon === 'ECDH') && record(kd)) {
                  const crvD = Object.getOwnPropertyDescriptor(kd, 'crv');
                  const curve =
                    crvD && 'value' in crvD && typeof crvD.value === 'string'
                      ? normalizeEcCurveName(crvD.value)
                      : undefined;
                  if (curve && curve !== 'secp256k1') {
                    const info = EC_CURVE_INFO[curve];
                    let patched: Record<string, unknown> | undefined;
                    for (const fld of ['x', 'y', 'd'] as const) {
                      const fd = Object.getOwnPropertyDescriptor(kd, fld);
                      if (!fd || !('value' in fd) || typeof fd.value !== 'string') continue;
                      if (fd.value.length === 0 || fd.value.length > 128) continue;
                      try {
                        const raw = fromBase64Url(fd.value);
                        if (raw.byteLength === 0 || raw.byteLength === info.coordBytes) continue;
                        const bi = bytesToBigInt(raw);
                        if (bi >= info.p) continue;
                        if (!patched) patched = { ...kd };
                        patched[fld] = toBase64Url(bigIntToUnsignedBytes(bi, info.coordBytes));
                      } catch {
                        // Let native importKey produce DataError on malformed b64url.
                      }
                    }
                    if (patched) {
                      args = [...args];
                      args[1] = patched;
                      baseArgs = args;
                    }
                  }
                }
              } else if (
                typeof kd === 'object' &&
                kd !== null &&
                !isBufSrc &&
                !ArrayBuffer.isView(kd)
              ) {
                // BufferSource-or-JsonWebKey union resolves to JWK dict; convert before alg/format dispatch.
                if (record(kd)) void { ...kd };
                if (knownUnsupported) {
                  throw new DOMException('Unrecognized algorithm name', 'NotSupportedError');
                }
                throw new TypeError('keyData must be a BufferSource');
              }
            }

            if (name === 'deriveBits' && isCryptoKey(args[1])) {
              let effLen: number | null = null;
              if (args.length >= 3 && args[2] !== undefined && args[2] !== null) {
                effLen = enforceRangeUlong(args[2], 'deriveBits', '3rd');
                if (effLen !== args[2]) {
                  args = [...args];
                  args[2] = effLen;
                  baseArgs = args;
                }
              }
              const alg0 = args[0];
              const peeked = peekAlgName(alg0);
              if (
                effLen !== null &&
                peeked !== undefined &&
                canonicalSubtleAlgName(peeked) === 'PBKDF2' &&
                record(alg0)
              ) {
                const id = Object.getOwnPropertyDescriptor(alg0, 'iterations');
                if (
                  id &&
                  'value' in id &&
                  typeof id.value === 'number' &&
                  Number.isFinite(id.value)
                ) {
                  const iters = Math.trunc(id.value);
                  if (iters >= 1 && iters <= 0xffffffff) {
                    if (effLen === 0 && iters > 1) {
                      args = [...args];
                      args[0] = { ...alg0, iterations: 1 };
                      baseArgs = args;
                    } else if (effLen > 0 && iters > 0x7fffffff) {
                      // Defer iteration-limit failure until native validates hash/salt/key/usage and bit alignment.
                      args = [...args];
                      args[0] = { ...alg0, iterations: 1 };
                      args[2] = effLen % 8 === 0 ? 0 : 7;
                      baseArgs = args;
                      pbkdf2TooManyIters = true;
                    }
                  }
                }
              }
            }

            if (name === 'deriveKey' && isCryptoKey(args[1]) && record(args[0])) {
              const p0 = peekAlgName(args[0]);
              if (p0 !== undefined && canonicalSubtleAlgName(p0) === 'PBKDF2') {
                const id = Object.getOwnPropertyDescriptor(args[0], 'iterations');
                if (
                  id &&
                  'value' in id &&
                  typeof id.value === 'number' &&
                  Number.isFinite(id.value)
                ) {
                  const iters = Math.trunc(id.value);
                  if (iters > 0x7fffffff && iters <= 0xffffffff) {
                    const origAlg = args[0];
                    args = [...args];
                    args[0] = { ...origAlg, iterations: 1 };
                    baseArgs = args;
                    pbkdf2TooManyIters = true;
                  }
                }
              }
            }

            if (fmtKnown && (name === 'generateKey' || name === 'importKey')) {
              const algObj = name === 'generateKey' ? args[0] : args[2];
              const peeked = peekAlgName(algObj);
              const canon = peeked === undefined ? undefined : canonicalSubtleAlgName(peeked);
              if ((canon === 'ECDSA' || canon === 'ECDH') && record(algObj)) {
                const cd = Object.getOwnPropertyDescriptor(algObj, 'namedCurve');
                const usagesArg = name === 'generateKey' ? args[2] : args[4];
                if (
                  cd &&
                  'value' in cd &&
                  typeof cd.value === 'string' &&
                  Array.isArray(usagesArg) &&
                  usagesArg.every(
                    (u) => typeof u === 'string' && VALID_KEY_USAGES.includes(u as KeyUsage),
                  )
                ) {
                  const okSet: readonly string[] =
                    canon === 'ECDSA' ? ['sign', 'verify'] : ['deriveKey', 'deriveBits'];
                  if (usagesArg.some((u) => !okSet.includes(u as string))) {
                    ecBadUsageAlg = canon;
                  }
                }
              } else if (canon === 'HMAC' && record(algObj)) {
                const ld = Object.getOwnPropertyDescriptor(algObj, 'length');
                if (ld && 'value' in ld && typeof ld.value === 'number') {
                  const lv = ld.value;
                  if (!Number.isFinite(lv) || Math.trunc(lv) < 0 || Math.trunc(lv) > 0xffffffff) {
                    hmacBadLen = true;
                  }
                }
              }
            }

            if (name === 'deriveKey' && isCryptoKey(args[1])) {
              const p0 = peekAlgName(args[0]);
              const c0 = p0 === undefined ? undefined : canonicalSubtleAlgName(p0);
              const slots = getCleanCryptoKeySlots(args[1]);
              if (c0 === slots.algorithm.name && !slots.usages.includes('deriveKey')) {
                deriveKeyNoUsage = true;
              }
              const ta = args[2];
              const p2 = peekAlgName(ta);
              if (p2 !== undefined && canonicalSubtleAlgName(p2) === 'HMAC' && record(ta)) {
                const ld = Object.getOwnPropertyDescriptor(ta, 'length');
                if (ld && 'value' in ld && ld.value === 0) deriveKeyZeroHmac = true;
              }
            }

            if (
              (name === 'deriveBits' || name === 'deriveKey') &&
              isCryptoKey(args[1]) &&
              record(args[0])
            ) {
              const p0 = peekAlgName(args[0]);
              if (p0 !== undefined && canonicalSubtleAlgName(p0) === 'ECDH') {
                const pd = Object.getOwnPropertyDescriptor(args[0], 'public');
                const pubAbsent =
                  pd === undefined
                    ? !('public' in args[0])
                    : 'value' in pd && pd.value === undefined;
                if (pubAbsent) {
                  ecdhPreErr = nodeError(
                    TypeError,
                    'ERR_MISSING_OPTION',
                    "Failed to normalize algorithm: passed algorithm cannot be converted to 'EcdhKeyDeriveParams' because 'public' is required in 'EcdhKeyDeriveParams'.",
                  );
                } else if (pd && 'value' in pd && !isCryptoKey(pd.value)) {
                  ecdhPreErr = nodeError(
                    TypeError,
                    'ERR_INVALID_ARG_TYPE',
                    'Failed to normalize algorithm: public in passed algorithm is not of type CryptoKey.',
                  );
                } else if (pd && 'value' in pd && isCryptoKey(pd.value)) {
                  const bSlots = getCleanCryptoKeySlots(args[1]);
                  const pSlots = getCleanCryptoKeySlots(pd.value);
                  if (!bSlots.usages.includes(name)) {
                    ecdhPreErr = new DOMException(
                      `baseKey does not have ${name} usage`,
                      'InvalidAccessError',
                    );
                  } else if (bSlots.algorithm.name !== 'ECDH') {
                    ecdhPreErr = new DOMException('key algorithm mismatch', 'InvalidAccessError');
                  } else if (bSlots.type !== 'private') {
                    ecdhPostErr = new DOMException(
                      'baseKey is not a private key',
                      'InvalidAccessError',
                    );
                  } else if (pSlots.type !== 'public') {
                    ecdhPostErr = new DOMException(
                      'algorithm.public must be a public key',
                      'InvalidAccessError',
                    );
                  } else if (pSlots.algorithm.name !== 'ECDH') {
                    ecdhPostErr = new DOMException('key algorithm mismatch', 'InvalidAccessError');
                  } else if (
                    (bSlots.algorithm as EcKeyAlgorithm).namedCurve !==
                    (pSlots.algorithm as EcKeyAlgorithm).namedCurve
                  ) {
                    ecdhPostErr = new DOMException('Named curve mismatch', 'InvalidAccessError');
                  } else if (name === 'deriveBits' && typeof args[2] === 'number') {
                    const bc = (bSlots.algorithm as EcKeyAlgorithm).namedCurve;
                    const max =
                      bc === 'P-256' ? 256 : bc === 'P-384' ? 384 : bc === 'P-521' ? 528 : -1;
                    if (max > 0 && args[2] > max) {
                      ecdhPostErr = new DOMException(
                        'derived bit length is too small',
                        'OperationError',
                      );
                    }
                  }
                }
              }
            }
          }

          if (name === 'importKey') {
            importFormat = typeof args[0] === 'string' ? args[0] : '';
            const keyData = args[1];
            const bytes = viewBytes(keyData);
            if (bytes !== undefined) importSnapshot = Uint8Array.from(bytes);
            else if (record(keyData)) importSnapshot = { ...keyData };
          }

          synArg1 = args.length > 1 && hasSyntheticKey(args[1]) ? args[1] : undefined;
          synArg2 = args.length > 2 && hasSyntheticKey(args[2]) ? args[2] : undefined;
          const algArg = args[0];
          synAlgPub =
            (name === 'deriveBits' || name === 'deriveKey') &&
            record(algArg) &&
            hasSyntheticKey(algArg.public)
              ? algArg.public
              : undefined;

          const validReceiver = this instanceof SubtleCrypto;
          extIdx = !validReceiver
            ? -1
            : name === 'generateKey' && args.length >= 3
              ? 1
              : name === 'deriveKey' && args.length >= 5
                ? 3
                : name === 'unwrapKey' && args.length >= 7
                  ? 5
                  : -1;
          const targetAlgIdx = name === 'generateKey' ? 0 : name === 'deriveKey' ? 2 : 4;
          const targetAlgName = extIdx !== -1 ? algNameOf(args[targetAlgIdx]) : '';
          const isKdfTarget = targetAlgName === 'HKDF' || targetAlgName === 'PBKDF2';
          wantsNonExtCapture =
            !pbkdf2TooManyIters &&
            extIdx !== -1 &&
            !args[extIdx] &&
            !isKdfTarget &&
            rawExport !== undefined &&
            rawImport !== undefined;
          wantsKdfUnwrapCapture =
            name === 'unwrapKey' &&
            extIdx !== -1 &&
            !args[extIdx] &&
            isKdfTarget &&
            args[0] === 'raw' &&
            rawExport !== undefined &&
            rawImport !== undefined;
          if (isKdfTarget && extIdx !== -1) {
            const ta = args[targetAlgIdx];
            if (
              record(ta) &&
              typeof ta.length === 'number' &&
              Number.isFinite(ta.length) &&
              ta.length >= 0
            ) {
              kdfFallbackBits = ta.length;
            }
          }

          const needsSnapshot =
            synArg1 !== undefined ||
            synArg2 !== undefined ||
            synAlgPub !== undefined ||
            wantsNonExtCapture ||
            wantsKdfUnwrapCapture;
          if (needsSnapshot) {
            baseArgs = args.map((a) => snapshotValue(a, 0));
          }
        } catch (err) {
          return Promise.reject(err);
        }

        const release = retain();
        let pending: Promise<unknown>;

        const invokeResolved = async (useArgs: unknown[]): Promise<unknown> => {
          const resolvedArgs = [...useArgs];
          const ra0 = resolvedArgs[0];
          if (record(ra0) && hasSyntheticKey(ra0.public)) {
            resolvedArgs[0] = { ...ra0, public: await materializeSynthetic(this, ra0.public) };
          }
          if (resolvedArgs.length > 1 && hasSyntheticKey(resolvedArgs[1])) {
            resolvedArgs[1] = await materializeSynthetic(this, resolvedArgs[1]);
          }
          if (resolvedArgs.length > 2 && hasSyntheticKey(resolvedArgs[2])) {
            resolvedArgs[2] = await materializeSynthetic(this, resolvedArgs[2]);
          }
          const inner: unknown = Reflect.apply(original, this, resolvedArgs);
          if (!(inner instanceof Promise)) {
            throw fault('EPROTO', `SubtleCrypto.${name} did not return a promise`);
          }
          return inner;
        };

        if (wantsNonExtCapture) {
          pending = (async () => {
            const extArgs = [...baseArgs];
            extArgs[extIdx] = true;
            let genRes: unknown;
            try {
              genRes = await invokeResolved(extArgs);
            } catch {
              return invokeResolved(baseArgs);
            }
            try {
              if (isCryptoKey(genRes)) {
                const ne = await reimportNonExtractable(this, genRes);
                if (ne) return ne;
              } else if (
                record(genRes) &&
                isCryptoKey(genRes.publicKey) &&
                isCryptoKey(genRes.privateKey)
              ) {
                const nePriv = await reimportNonExtractable(this, genRes.privateKey);
                await captureSingleCryptoKey(this, genRes.publicKey);
                if (nePriv) return { publicKey: genRes.publicKey, privateKey: nePriv };
              }
            } catch {
              // Fall back to direct non-extractable call if re-import bridge fails.
            }
            return invokeResolved(baseArgs);
          })();
        } else if (wantsKdfUnwrapCapture) {
          pending = (async () => {
            // Unwrap first with real target to enforce usage/format/key checks.
            const real = await invokeResolved(baseArgs);
            if (isCryptoKey(real) && rawExport) {
              try {
                const probeArgs = [...baseArgs];
                probeArgs[4] = { name: 'HMAC', hash: 'SHA-256' };
                probeArgs[5] = true;
                probeArgs[6] = ['sign'];
                const probe = await invokeResolved(probeArgs);
                if (isCryptoKey(probe)) {
                  const raw = await Reflect.apply(rawExport, this, ['raw', probe]);
                  if (raw instanceof ArrayBuffer) {
                    cacheCryptoKey(
                      real,
                      new SecretKeyObject(makeSecretHandle(new Uint8Array(raw), real)),
                    );
                  }
                }
              } catch {
                // Zero-length or unsupported unwrap probe leaves fallback metadata.
              }
            }
            return real;
          })();
        } else if (synArg1 || synArg2 || synAlgPub) {
          pending = invokeResolved(baseArgs);
        } else {
          let rawResult: unknown;
          try {
            rawResult = Reflect.apply(original, this, args);
          } catch (error) {
            release();
            throw error;
          }
          if (!(rawResult instanceof Promise)) {
            release();
            throw fault('EPROTO', `SubtleCrypto.${name} did not return a promise`);
          }
          pending = rawResult;
        }

        pending = pending.catch((err: unknown) => {
          if (ecdhPreErr !== undefined) {
            if (
              ecdhPreErr instanceof TypeError ||
              (err instanceof DOMException && err.name !== 'NotSupportedError')
            )
              throw ecdhPreErr;
          }
          if (
            ecdhPostErr !== undefined &&
            err instanceof DOMException &&
            err.name === ecdhPostErr.name
          ) {
            throw ecdhPostErr;
          }
          if (err instanceof TypeError && !('code' in err)) {
            const msg = err.message;
            if (/arguments? required/i.test(msg)) {
              Object.assign(err, { code: 'ERR_MISSING_ARGS' });
            } else if (/not of type '?CryptoKey'?/i.test(msg)) {
              Object.assign(err, { code: 'ERR_INVALID_ARG_TYPE' });
            }
          }
          if (err instanceof DOMException) {
            if (hmacBadLen && err.name === 'NotSupportedError') {
              throw new TypeError(
                'Failed to normalize algorithm: length is outside the expected range of 0 to 4294967295.',
              );
            }
            if (ecBadUsageAlg !== undefined && err.name === 'NotSupportedError') {
              throw new DOMException(
                `Unsupported key usage for ${ecBadUsageAlg} key`,
                'SyntaxError',
              );
            }
            if (deriveKeyNoUsage && (err.name === 'OperationError' || err.name === 'SyntaxError')) {
              throw new DOMException(
                'key usages do not permit this operation',
                'InvalidAccessError',
              );
            }
            if (deriveKeyZeroHmac && err.name === 'OperationError') {
              throw new TypeError('HMAC get key length: length cannot be zero');
            }
          } else if (
            deriveKeyNoUsage &&
            deriveKeyZeroHmac &&
            err instanceof TypeError &&
            /length/i.test(err.message)
          ) {
            throw new DOMException('key usages do not permit this operation', 'InvalidAccessError');
          }
          throw err;
        });

        if (pbkdf2TooManyIters) {
          pending = pending.then(() => {
            throw new DOMException('iterations exceeds implementation limit', 'OperationError');
          });
        }

        if (name === 'importKey') {
          return pending
            .then((ck) => {
              if (isCryptoKey(ck)) {
                const ko = buildKeyObjectFromImported(importFormat, importSnapshot, ck);
                if (ko) cacheCryptoKey(ck, ko);
                else if (!ck.extractable) fallbackNonExtractableFromCryptoKey(ck);
              }
              return ck;
            })
            .finally(release);
        }

        if (name === 'generateKey' || name === 'deriveKey' || name === 'unwrapKey') {
          return pending
            .then(async (res) => {
              try {
                if (isCryptoKey(res)) {
                  await captureSingleCryptoKey(this, res, kdfFallbackBits);
                } else if (
                  record(res) &&
                  isCryptoKey(res.publicKey) &&
                  isCryptoKey(res.privateKey)
                ) {
                  const pubCk = res.publicKey;
                  const privCk = res.privateKey;
                  await captureSingleCryptoKey(this, pubCk);
                  const pubKo = cryptoKeyCache.get(pubCk);
                  const pubSlot = pubKo ? keySlots.get(pubKo) : undefined;
                  const pubHandle = pubSlot && pubSlot.kind === 'public' ? pubSlot : undefined;
                  if (!cryptoKeyCache.has(privCk)) {
                    if (privCk.extractable) {
                      await captureSingleCryptoKey(this, privCk);
                    } else {
                      const nonExtKo = fallbackNonExtractableFromCryptoKey(privCk);
                      const slot = keySlots.get(nonExtKo);
                      if (slot && slot.kind === 'private' && slot.nonExtractableMeta && pubHandle) {
                        slot.nonExtractableMeta.pairedPublic = pubHandle;
                      }
                    }
                  }
                }
              } catch {
                // Preserve WebCrypto's own resolution if export metadata inspection fails.
              }
              return res;
            })
            .finally(release);
        }

        return pending.finally(release);
      },
    }[name];

    Object.defineProperty(wrapped, 'length', { value: original.length });
    Object.defineProperty(proto, name, { ...descriptor, value: wrapped });
  }

  const getPublicKey = {
    getPublicKey(this: unknown, ...args: unknown[]): Promise<CryptoKey> {
      if (this !== browserSubtle) return Promise.reject(invalidThisError('SubtleCrypto'));
      if (args.length < 2) {
        return Promise.reject(
          Object.assign(
            new TypeError(
              `Failed to execute 'getPublicKey' on 'SubtleCrypto': 2 arguments required, but only ${args.length} present.`,
            ),
            { code: 'ERR_MISSING_ARGS' },
          ),
        );
      }
      const key = args[0];
      if (!isCryptoKey(key)) {
        return Promise.reject(
          Object.assign(
            new TypeError(
              "Failed to execute 'getPublicKey' on 'SubtleCrypto': 1st argument is not of type CryptoKey.",
            ),
            { code: 'ERR_INVALID_ARG_TYPE' },
          ),
        );
      }
      let usages: KeyUsage[];
      let spki: Uint8Array;
      let pubData: ParsedPublicKey;
      let importAlg: Record<string, unknown>;
      try {
        usages = convertKeyUsagesSequence(args[1]);
        const slots = getCleanCryptoKeySlots(key);
        const algName = String(slots.algorithm.name);
        const allowed = GET_PUBLIC_KEY_ALLOWED[algName];
        if (!allowed) throw new DOMException('key must be a private key', 'NotSupportedError');
        if (slots.type !== 'private')
          throw new DOMException('key must be a private key', 'InvalidAccessError');
        if (hasAnyUsageOutside(usages, allowed)) {
          throw new DOMException(`Unsupported key usage for ${algName} key`, 'SyntaxError');
        }
        const ko = keyObjectFromCryptoKey(key, false);
        const kslot = requireKeySlot(ko);
        if (kslot.kind !== 'private')
          throw new DOMException('key must be a private key', 'InvalidAccessError');
        if (kslot.data) {
          pubData = publicFromPrivateData(kslot.data);
        } else if (kslot.nonExtractableMeta?.pairedPublic?.data) {
          pubData = kslot.nonExtractableMeta.pairedPublic.data;
        } else {
          throw new DOMException('Unable to derive public key', 'NotSupportedError');
        }
        spki = encodePublicKeyDer(pubData, 'spki');
        importAlg = cloneAlgorithmMeta(slots.algorithm as unknown as Record<string, unknown>);
      } catch (err) {
        return Promise.reject(err);
      }
      const makeSyntheticPub = (): CryptoKey => {
        const pubKo = new PublicKeyObject(makePublicHandle(pubData));
        return makeSyntheticCryptoKey(pubKo, {
          type: 'public',
          extractable: true,
          algorithm: cloneAlgorithmMeta(importAlg),
          usages: [...usages],
          importFormat: 'spki',
          importData: toBufferSource(spki),
          importAlgorithm: cloneAlgorithmMeta(importAlg) as unknown as AlgorithmIdentifier,
        });
      };
      if (!rawImport) return Promise.resolve(makeSyntheticPub());
      const release = retain();
      return Promise.resolve()
        .then(() =>
          Reflect.apply(rawImport, this, ['spki', toBufferSource(spki), importAlg, true, usages]),
        )
        .then(
          (pubCk) => {
            if (isCryptoKey(pubCk)) {
              cacheCryptoKey(pubCk, new PublicKeyObject(makePublicHandle(pubData, pubCk)));
            }
            return pubCk;
          },
          (err: unknown) => {
            if (usages.length === 0) return makeSyntheticPub();
            throw err;
          },
        )
        .finally(release);
    },
  }.getPublicKey;
  Object.defineProperty(getPublicKey, 'length', { value: 2 });
  Object.defineProperty(proto, 'getPublicKey', {
    value: getPublicKey,
    writable: true,
    enumerable: true,
    configurable: true,
  });

  for (const [stubName, arity] of [
    ['encapsulateBits', 2],
    ['encapsulateKey', 5],
    ['decapsulateBits', 3],
    ['decapsulateKey', 6],
  ] as const) {
    if (typeof Reflect.get(proto, stubName) === 'function') continue;
    const stub = {
      [stubName](this: unknown, ..._args: unknown[]): Promise<never> {
        if (this !== browserSubtle) return Promise.reject(invalidThisError('SubtleCrypto'));
        return Promise.reject(
          new DOMException(`SubtleCrypto.${stubName} is not supported`, 'NotSupportedError'),
        );
      },
    }[stubName];
    Object.defineProperty(stub, 'length', { value: arity });
    Object.defineProperty(proto, stubName, {
      value: stub,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
}

// --- Async generateKey & generateKeyPair (matches keygen.js) ---

function validateUint32(value: unknown, name: string): number {
  return validateInteger(value, name, 0, UINT32_MAX);
}

function uint32BigEndianBytes(value: number): Uint8Array<ArrayBuffer> {
  if (value === 0) return new Uint8Array([0]);
  const bytes: number[] = [];
  let rem = value >>> 0;
  while (rem > 0) {
    bytes.push(rem & 0xff);
    rem >>>= 8;
  }
  bytes.reverse();
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out;
}

function validateSymmetricKeyGen(
  type: unknown,
  options: unknown,
): { keyType: 'hmac' | 'aes'; bitLength: number; byteLength: number } {
  const keyType = validateString(type, 'type');
  validateObject(options, 'options');
  const lengthVal = options.length;
  let bitLength: number;
  if (keyType === 'hmac') {
    bitLength = validateInteger(lengthVal, 'options.length', 8, INT32_MAX);
  } else if (keyType === 'aes') {
    bitLength = validateOneOf(lengthVal, 'options.length', [128, 192, 256] as const);
  } else {
    throw invalidArgValue('type', keyType, 'must be a supported key type');
  }
  return { keyType, bitLength, byteLength: Math.floor(bitLength / 8) };
}

function fillRandomBytes(byteLength: number): Uint8Array {
  const buf = new Uint8Array(byteLength);
  for (let off = 0; off < byteLength; off += 65536) {
    browserGetRandomValues(buf.subarray(off, Math.min(off + 65536, byteLength)));
  }
  return buf;
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a;
  let y = b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function modInvBig(a: bigint, m: bigint): bigint {
  let oldR = ((a % m) + m) % m;
  let r = m;
  let oldS = 1n;
  let s = 0n;
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  if (oldR !== 1n) throw new Error('Key generation failed');
  return oldS < 0n ? oldS + m : oldS;
}

// Synchronous JS RSA generation bound (async path offloads standard requests to SubtleCrypto up to MAX_RSA_MODULUS_BITS).
const MAX_SYNC_RSA_GEN_BITS = 4096;

function generateRsaPrivateSync(
  kind: 'rsa' | 'rsa-pss',
  modulusLength: number,
  publicExponent: number,
  pss: ReturnType<typeof resolveRsaPssKeygenParams>,
): ParsedPrivateKey {
  if (modulusLength < 512) {
    throw new Error('error:1C8000AB:Provider routines::key size too small');
  }
  if (modulusLength > MAX_SYNC_RSA_GEN_BITS) {
    throw Object.assign(new Error('error:02000083:rsa routines::modulus too large'), {
      code: 'ERR_OSSL_RSA_MODULUS_TOO_LARGE',
    });
  }
  if (publicExponent < 3 || (publicExponent & 1) === 0) {
    throw new Error('error:020000B2:rsa routines::pub exponent out of range');
  }
  const e = BigInt(publicExponent);
  const pBits = Math.floor((modulusLength + 1) / 2);
  const qBits = modulusLength - pBits;
  const pickPrime = (bits: number): bigint => {
    for (let i = 0; i < 2048; i++) {
      const cand = generatePrimeCore(bits, false, undefined, undefined);
      if (gcdBig(cand - 1n, e) === 1n) return cand;
    }
    throw new Error('Key generation failed');
  };
  for (let attempt = 0; attempt < 32; attempt++) {
    let p = pickPrime(pBits);
    let q = pickPrime(qBits);
    if (p === q) continue;
    if (p < q) [p, q] = [q, p];
    const n = p * q;
    if (bitLengthBigInt(n) !== modulusLength) continue;
    const pm1 = p - 1n;
    const qm1 = q - 1n;
    const lambda = (pm1 / gcdBig(pm1, qm1)) * qm1;
    const d = modInvBig(e, lambda);
    const dp = d % pm1;
    const dq = d % qm1;
    const qi = modInvBig(q, p);
    const priv: ParsedPrivateKey = { kind, n, e, d, p, q, dp, dq, qi, pss };
    if (validateRsaPrivateBounds(priv)) return priv;
  }
  throw new Error('Key generation failed');
}

function generateEcPrivateSync(curve: EcCurveName): ParsedPrivateKey {
  const info = EC_CURVE_INFO[curve];
  const topBits = info.coordBytes * 8 - bitLengthBigInt(info.n);
  const topMask = topBits > 0 ? 0xff >>> topBits : 0xff;
  for (;;) {
    const buf = fillRandomBytes(info.coordBytes);
    buf[0]! &= topMask;
    const scalar = bytesToBigInt(buf);
    if (scalar >= 1n && scalar < info.n) {
      const { x, y } = deriveEcPublicCoords(curve, buf);
      return { kind: 'ec', namedCurve: curve, d: buf, x, y };
    }
  }
}

export interface DhKeyGenHooks {
  validate(options: Record<string, unknown>): unknown;
  run(plan: unknown): { p: bigint; g: bigint; x: bigint; y: bigint };
}

export function createKeyGen(
  retain: () => () => void,
  schedule: (callback: () => void) => void,
  warnOnce?: (msg: string, code: string) => void,
  dhHooks?: DhKeyGenHooks,
) {
  function generateKey(type: unknown, options: unknown, callback?: unknown): void {
    let actualOptions = options;
    let actualCallback = callback;
    if (typeof actualOptions === 'function') {
      actualCallback = actualOptions;
      actualOptions = undefined;
    }
    if (typeof actualCallback !== 'function') {
      throw invalidArgType('callback', 'of type function', actualCallback);
    }
    const { byteLength } = validateSymmetricKeyGen(type, actualOptions);
    // Safe: typeof actualCallback === 'function' was verified above.
    const done = wrapCallback(
      actualCallback as (this: object, err: Error | null, key?: SecretKeyObject) => void,
    );
    const release = retain();
    const job = {};

    schedule(() => {
      let keyObj: SecretKeyObject | undefined;
      let err: Error | undefined;
      try {
        keyObj = new SecretKeyObject(makeSecretHandle(fillRandomBytes(byteLength)));
      } catch (caught: unknown) {
        err = caught instanceof Error ? caught : new Error(String(caught));
      }
      try {
        if (err) Reflect.apply(done, job, [err]);
        else Reflect.apply(done, job, [null, keyObj]);
      } finally {
        release();
      }
    });
  }

  type KeyPairPlan =
    | {
        kind: 'rsa' | 'rsa-pss';
        modulusLength: number;
        publicExponent: number;
        pss: ReturnType<typeof resolveRsaPssKeygenParams>;
      }
    | { kind: 'ec'; curve: EcCurveName; explicit: boolean }
    | { kind: 'ed25519' | 'x25519' }
    | { kind: 'dh'; dhPlan: unknown };

  interface ValidatedKeyPair {
    plan: KeyPairPlan;
    pubEnc?: ParsedEncodingOptions;
    privEnc?: ParsedEncodingOptions;
  }

  function validateKeyPairRequest(type: unknown, actualOptions: unknown): ValidatedKeyPair {
    const keyType = validateString(type, 'type');
    const optsObj = record(actualOptions) ? actualOptions : undefined;
    const publicKeyEncodingOpt = optsObj?.publicKeyEncoding;
    const privateKeyEncodingOpt = optsObj?.privateKeyEncoding;

    let pubEnc: ParsedEncodingOptions | undefined;
    if (publicKeyEncodingOpt != null) {
      if (typeof publicKeyEncodingOpt !== 'object') {
        throw invalidArgValue('options.publicKeyEncoding', publicKeyEncodingOpt);
      }
      pubEnc = parseKeyEncodingOptions(
        publicKeyEncodingOpt,
        keyType,
        true,
        'options.publicKeyEncoding',
      );
    }
    let privEnc: ParsedEncodingOptions | undefined;
    if (privateKeyEncodingOpt != null) {
      if (typeof privateKeyEncodingOpt !== 'object') {
        throw invalidArgValue('options.privateKeyEncoding', privateKeyEncodingOpt);
      }
      privEnc = parseKeyEncodingOptions(
        privateKeyEncodingOpt,
        keyType,
        false,
        'options.privateKeyEncoding',
      );
    }
    if (actualOptions !== undefined) {
      validateObject(actualOptions, 'options');
    }

    if (keyType === 'rsa' || keyType === 'rsa-pss') {
      validateObject(actualOptions, 'options');
      const modulusLength = validateUint32(actualOptions.modulusLength, 'options.modulusLength');
      const publicExponent =
        actualOptions.publicExponent == null
          ? 0x10001
          : validateUint32(actualOptions.publicExponent, 'options.publicExponent');

      let pss: ReturnType<typeof resolveRsaPssKeygenParams>;
      if (keyType === 'rsa-pss') {
        const saltLength =
          actualOptions.saltLength === undefined
            ? undefined
            : validateInteger(actualOptions.saltLength, 'options.saltLength', 0, INT32_MAX);
        let hashAlgorithm =
          actualOptions.hashAlgorithm === undefined
            ? undefined
            : validateString(actualOptions.hashAlgorithm, 'options.hashAlgorithm');
        if (actualOptions.hash !== undefined) {
          warnOnce?.(
            '"options.hash" is deprecated, use "options.hashAlgorithm" instead.',
            'DEP0154',
          );
          const depHash = validateString(actualOptions.hash, 'options.hash');
          if (hashAlgorithm !== undefined && hashAlgorithm !== depHash) {
            throw invalidArgValue('options.hash', depHash);
          }
          hashAlgorithm = depHash;
        }
        let mgf1HashAlgorithm =
          actualOptions.mgf1HashAlgorithm === undefined
            ? undefined
            : validateString(actualOptions.mgf1HashAlgorithm, 'options.mgf1HashAlgorithm');
        if (actualOptions.mgf1Hash !== undefined) {
          warnOnce?.(
            '"options.mgf1Hash" is deprecated, use "options.mgf1HashAlgorithm" instead.',
            'DEP0154',
          );
          const depMgf1 = validateString(actualOptions.mgf1Hash, 'options.mgf1Hash');
          if (mgf1HashAlgorithm !== undefined && mgf1HashAlgorithm !== depMgf1) {
            throw invalidArgValue('options.mgf1Hash', depMgf1);
          }
          mgf1HashAlgorithm = depMgf1;
        }
        pss = resolveRsaPssKeygenParams({ hashAlgorithm, mgf1HashAlgorithm, saltLength });
      }
      return {
        plan: { kind: keyType, modulusLength, publicExponent, pss },
        pubEnc,
        privEnc,
      };
    }

    if (keyType === 'ec') {
      validateObject(actualOptions, 'options');
      const rawCurve = validateString(actualOptions.namedCurve, 'options.namedCurve');
      const paramEncoding = actualOptions.paramEncoding;
      if (paramEncoding != null && paramEncoding !== 'named' && paramEncoding !== 'explicit') {
        throw invalidArgValue('options.paramEncoding', paramEncoding);
      }
      const normalized = normalizeEcCurveName(rawCurve);
      if (normalized === undefined) {
        throw Object.assign(new TypeError('Invalid EC curve name'), {
          code: 'ERR_CRYPTO_INVALID_CURVE',
        });
      }
      return {
        plan: { kind: 'ec', curve: normalized, explicit: paramEncoding === 'explicit' },
        pubEnc,
        privEnc,
      };
    }

    if (keyType === 'ed25519' || keyType === 'x25519') {
      return { plan: { kind: keyType }, pubEnc, privEnc };
    }

    if (keyType === 'dh' && dhHooks) {
      validateObject(actualOptions, 'options');
      return { plan: { kind: 'dh', dhPlan: dhHooks.validate(actualOptions) }, pubEnc, privEnc };
    }

    if (keyType === 'dsa') {
      validateObject(actualOptions, 'options');
      validateUint32(actualOptions.modulusLength, 'options.modulusLength');
      if (actualOptions.divisorLength != null) {
        validateInteger(actualOptions.divisorLength, 'options.divisorLength', 0, INT32_MAX);
      }
      throw fault('ENOSYS', 'Key generation for dsa is not supported in WebCrypto');
    }

    if (keyType === 'ed448' || keyType === 'x448' || keyType === 'dh') {
      throw fault('ENOSYS', `Key generation for ${keyType} is not supported in WebCrypto`);
    }

    throw invalidArgValue('type', keyType, 'must be a supported key type');
  }

  function runKeyPairSync(plan: KeyPairPlan): ParsedPrivateKey {
    if (plan.kind === 'rsa' || plan.kind === 'rsa-pss') {
      return generateRsaPrivateSync(plan.kind, plan.modulusLength, plan.publicExponent, plan.pss);
    }
    if (plan.kind === 'ec') {
      const priv = generateEcPrivateSync(plan.curve);
      if (plan.explicit && priv.kind === 'ec') priv.explicitParams = true;
      return priv;
    }
    if (plan.kind === 'ed25519' || plan.kind === 'x25519') {
      const d = fillRandomBytes(32);
      const x = plan.kind === 'ed25519' ? deriveEd25519PublicKey(d) : deriveX25519PublicKey(d);
      return { kind: plan.kind, d, x };
    }
    if (plan.kind === 'dh') {
      const dh = dhHooks!.run(plan.dhPlan);
      return { kind: 'dh', p: dh.p, g: dh.g, x: dh.x, y: dh.y };
    }
    throw new Error('Unsupported key kind');
  }

  function encodeKeyPair(
    req: ValidatedKeyPair,
    privData: ParsedPrivateKey,
  ): { publicKey: unknown; privateKey: unknown } {
    const pubData = publicFromPrivateData(privData);
    return {
      publicKey: req.pubEnc
        ? exportPublicWithParsed(pubData, req.pubEnc)
        : new PublicKeyObject(makePublicHandle(pubData)),
      privateKey: req.privEnc
        ? exportPrivateWithParsed(privData, req.privEnc)
        : new PrivateKeyObject(makePrivateHandle(privData)),
    };
  }

  function generateKeyPair(type: unknown, options: unknown, callback?: unknown): void {
    let actualOptions = options;
    let actualCallback = callback;
    if (typeof actualOptions === 'function') {
      actualCallback = actualOptions;
      actualOptions = undefined;
    }
    if (typeof actualCallback !== 'function') {
      throw invalidArgType('callback', 'of type function', actualCallback);
    }
    const req = validateKeyPairRequest(type, actualOptions);

    // Safe: typeof actualCallback === 'function' was verified above.
    const done = wrapCallback(
      actualCallback as (
        this: object,
        err: Error | null,
        publicKey?: unknown,
        privateKey?: unknown,
      ) => void,
    );
    const job = {};

    const deliverPriv = (build: () => ParsedPrivateKey) => {
      let out: { publicKey: unknown; privateKey: unknown };
      try {
        out = encodeKeyPair(req, build());
      } catch (err: unknown) {
        Reflect.apply(done, job, [err instanceof Error ? err : new Error(String(err))]);
        return;
      }
      Reflect.apply(done, job, [null, out.publicKey, out.privateKey]);
    };

    const plan = req.plan;
    if (
      (plan.kind === 'rsa' || plan.kind === 'rsa-pss') &&
      plan.modulusLength >= 512 &&
      plan.modulusLength <= MAX_RSA_MODULUS_BITS &&
      plan.modulusLength % 8 === 0 &&
      (plan.publicExponent === 3 || plan.publicExponent === 0x10001)
    ) {
      const release = retain();
      const rsaAlg: RsaHashedKeyGenParams = {
        name: plan.kind === 'rsa' ? 'RSASSA-PKCS1-v1_5' : 'RSA-PSS',
        modulusLength: plan.modulusLength,
        publicExponent: uint32BigEndianBytes(plan.publicExponent),
        hash: 'SHA-256',
      };
      callRawSubtle('generateKey', [rsaAlg, true, ['sign', 'verify']])
        .then((pair) => callRawSubtle('exportKey', ['jwk', (pair as CryptoKeyPair).privateKey]))
        .then(
          (jwk) => {
            queueMicrotask(() => {
              try {
                deliverPriv(() => {
                  const parsed = parseJwkInput(jwk, false);
                  if (parsed.kind !== 'rsa') throw invalidJwkError('RSA');
                  return { ...parsed, kind: plan.kind, pss: plan.pss };
                });
              } finally {
                release();
              }
            });
          },
          (err: unknown) => {
            if (plan.modulusLength <= MAX_SYNC_RSA_GEN_BITS) {
              schedule(() => {
                try {
                  deliverPriv(() => runKeyPairSync(plan));
                } finally {
                  release();
                }
              });
              return;
            }
            queueMicrotask(() => {
              try {
                Reflect.apply(done, job, [err instanceof Error ? err : new Error(String(err))]);
              } finally {
                release();
              }
            });
          },
        );
      return;
    }

    const release = retain();
    schedule(() => {
      try {
        deliverPriv(() => runKeyPairSync(plan));
      } finally {
        release();
      }
    });
  }

  Object.defineProperty(generateKeyPair, kCustomPromisifyArgsSymbol, {
    value: ['publicKey', 'privateKey'],
    enumerable: false,
  });

  function generateKeySync(type: unknown, options: unknown): SecretKeyObject {
    const { byteLength } = validateSymmetricKeyGen(type, options);
    return new SecretKeyObject(makeSecretHandle(fillRandomBytes(byteLength)));
  }
  Object.defineProperty(generateKeySync, 'name', {
    value: 'generateKeySync',
    configurable: true,
  });

  function generateKeyPairSync(
    type: unknown,
    options?: unknown,
  ): { publicKey: unknown; privateKey: unknown } {
    const req = validateKeyPairRequest(type, options);
    return encodeKeyPair(req, runKeyPairSync(req.plan));
  }

  return {
    generateKey,
    generateKeySync,
    generateKeyPair,
    generateKeyPairSync,
  };
}
