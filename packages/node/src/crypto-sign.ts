// One-shot asynchronous crypto.sign / crypto.verify backed by WebCrypto
// SubtleCrypto, plus Node 22.18 crypto.constants.
//
// Derivative work of Node.js lib/internal/crypto/sig.js, retained under the
// Node.js MIT license (also vendor/node-v22.18.0/LICENSE):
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
import createShaHash from 'sha.js';
import {
  invalidArgType,
  stringBytes,
  typeList,
  validateString,
  viewBytes,
  wrapCallback,
} from './crypto-args';
import {
  EC_CURVE_INFO,
  type EcCurveName,
  type ParsedPrivateKey,
  type ParsedPublicKey,
  type RsaPrivateData,
  type RsaPublicData,
  bitLengthBigInt,
  ecdsaDerToP1363,
  ecdsaP1363ToDer,
  encodePrivateKeyDer,
  encodePublicKeyDer,
  publicFromPrivateData,
  validateRsaPrivateBounds,
  validateRsaPublicBounds,
} from './crypto-asn1';
import { fipsEnabled } from './crypto-fips';
import {
  callRawSubtle,
  inspectKeyObjectSlot,
  resolvePrivateForSign,
  resolvePublicOrPrivateForVerify,
} from './crypto-keys';
import {
  type ShaDigestName,
  ecdsaSignSync,
  ecdsaVerifySync,
  ed25519SignSync,
  ed25519VerifySync,
  isEd25519VerifySafe,
  keytypeUnsupportedError,
  resolveSyncRsaSignPlan,
  rsaSignSync,
  rsaVerifySync,
} from './crypto-rsa-sync';
import { invalidArgValue } from './node-errors';
import { fault, record } from './protocol';

const RSA_PKCS1_PADDING = 1;
const RSA_NO_PADDING = 3;
const RSA_PKCS1_OAEP_PADDING = 4;
const RSA_X931_PADDING = 5;
const RSA_PKCS1_PSS_PADDING = 6;
const RSA_PSS_SALTLEN_DIGEST = -1;
const RSA_PSS_SALTLEN_MAX_SIGN = -2;
const RSA_PSS_SALTLEN_AUTO = -2;

const DEFAULT_CIPHER_LIST =
  'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:' +
  'ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:' +
  'ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:' +
  'DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:' +
  'ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA';

export function createCryptoConstants(): Record<string, number | string> {
  const fixed: Record<string, number | string> = {
    OPENSSL_VERSION_NUMBER: 810549392,
    SSL_OP_ALL: 2147485776,
    SSL_OP_ALLOW_NO_DHE_KEX: 1024,
    SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION: 262144,
    SSL_OP_CIPHER_SERVER_PREFERENCE: 4194304,
    SSL_OP_CISCO_ANYCONNECT: 32768,
    SSL_OP_COOKIE_EXCHANGE: 8192,
    SSL_OP_CRYPTOPRO_TLSEXT_BUG: 2147483648,
    SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS: 2048,
    SSL_OP_LEGACY_SERVER_CONNECT: 4,
    SSL_OP_NO_COMPRESSION: 131072,
    SSL_OP_NO_ENCRYPT_THEN_MAC: 524288,
    SSL_OP_NO_QUERY_MTU: 4096,
    SSL_OP_NO_RENEGOTIATION: 1073741824,
    SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 65536,
    SSL_OP_NO_SSLv2: 0,
    SSL_OP_NO_SSLv3: 33554432,
    SSL_OP_NO_TICKET: 16384,
    SSL_OP_NO_TLSv1: 67108864,
    SSL_OP_NO_TLSv1_1: 268435456,
    SSL_OP_NO_TLSv1_2: 134217728,
    SSL_OP_NO_TLSv1_3: 536870912,
    SSL_OP_PRIORITIZE_CHACHA: 2097152,
    SSL_OP_TLS_ROLLBACK_BUG: 8388608,
    ENGINE_METHOD_RSA: 1,
    ENGINE_METHOD_DSA: 2,
    ENGINE_METHOD_DH: 4,
    ENGINE_METHOD_RAND: 8,
    ENGINE_METHOD_EC: 2048,
    ENGINE_METHOD_CIPHERS: 64,
    ENGINE_METHOD_DIGESTS: 128,
    ENGINE_METHOD_PKEY_METHS: 512,
    ENGINE_METHOD_PKEY_ASN1_METHS: 1024,
    ENGINE_METHOD_ALL: 65535,
    ENGINE_METHOD_NONE: 0,
    DH_CHECK_P_NOT_SAFE_PRIME: 2,
    DH_CHECK_P_NOT_PRIME: 1,
    DH_UNABLE_TO_CHECK_GENERATOR: 4,
    DH_NOT_SUITABLE_GENERATOR: 8,
    RSA_PKCS1_PADDING,
    RSA_SSLV23_PADDING: 2,
    RSA_NO_PADDING,
    RSA_PKCS1_OAEP_PADDING,
    RSA_X931_PADDING,
    RSA_PKCS1_PSS_PADDING,
    RSA_PSS_SALTLEN_DIGEST,
    RSA_PSS_SALTLEN_MAX_SIGN,
    RSA_PSS_SALTLEN_AUTO,
    defaultCoreCipherList: DEFAULT_CIPHER_LIST,
    TLS1_VERSION: 769,
    TLS1_1_VERSION: 770,
    TLS1_2_VERSION: 771,
    TLS1_3_VERSION: 772,
    POINT_CONVERSION_COMPRESSED: 2,
    POINT_CONVERSION_UNCOMPRESSED: 4,
    POINT_CONVERSION_HYBRID: 6,
  };
  const constants = Object.create(null) as Record<string, number | string>;
  for (const key of Object.keys(fixed)) {
    Object.defineProperty(constants, key, { value: fixed[key], enumerable: true });
  }
  let cipherList = DEFAULT_CIPHER_LIST;
  Object.defineProperty(constants, 'defaultCipherList', {
    get() {
      return cipherList;
    },
    set(val: string) {
      cipherList = val;
    },
    enumerable: true,
    configurable: true,
  });
  return constants;
}

interface SignDigestInfo {
  shaName: ShaDigestName;
  webHash: 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512' | undefined;
  size: number;
}

const SIGN_DIGESTS: Record<string, SignDigestInfo> = {
  sha1: { shaName: 'sha1', webHash: 'SHA-1', size: 20 },
  'sha-1': { shaName: 'sha1', webHash: 'SHA-1', size: 20 },
  'rsa-sha1': { shaName: 'sha1', webHash: 'SHA-1', size: 20 },
  'rsa-sha1-2': { shaName: 'sha1', webHash: 'SHA-1', size: 20 },
  sha1withrsaencryption: { shaName: 'sha1', webHash: 'SHA-1', size: 20 },
  'ssl3-sha1': { shaName: 'sha1', webHash: 'SHA-1', size: 20 },
  sha224: { shaName: 'sha224', webHash: undefined, size: 28 },
  'sha-224': { shaName: 'sha224', webHash: undefined, size: 28 },
  'sha2-224': { shaName: 'sha224', webHash: undefined, size: 28 },
  'rsa-sha224': { shaName: 'sha224', webHash: undefined, size: 28 },
  sha224withrsaencryption: { shaName: 'sha224', webHash: undefined, size: 28 },
  sha256: { shaName: 'sha256', webHash: 'SHA-256', size: 32 },
  'sha-256': { shaName: 'sha256', webHash: 'SHA-256', size: 32 },
  'sha2-256': { shaName: 'sha256', webHash: 'SHA-256', size: 32 },
  'rsa-sha256': { shaName: 'sha256', webHash: 'SHA-256', size: 32 },
  sha256withrsaencryption: { shaName: 'sha256', webHash: 'SHA-256', size: 32 },
  sha384: { shaName: 'sha384', webHash: 'SHA-384', size: 48 },
  'sha-384': { shaName: 'sha384', webHash: 'SHA-384', size: 48 },
  'sha2-384': { shaName: 'sha384', webHash: 'SHA-384', size: 48 },
  'rsa-sha384': { shaName: 'sha384', webHash: 'SHA-384', size: 48 },
  sha384withrsaencryption: { shaName: 'sha384', webHash: 'SHA-384', size: 48 },
  sha512: { shaName: 'sha512', webHash: 'SHA-512', size: 64 },
  'sha-512': { shaName: 'sha512', webHash: 'SHA-512', size: 64 },
  'sha2-512': { shaName: 'sha512', webHash: 'SHA-512', size: 64 },
  'rsa-sha512': { shaName: 'sha512', webHash: 'SHA-512', size: 64 },
  sha512withrsaencryption: { shaName: 'sha512', webHash: 'SHA-512', size: 64 },
};

const NATIVE_ONLY_SIGN_DIGESTS = new Set(
  (
    'md5 rsa-md5 md5withrsaencryption ssl3-md5 md5-sha1 ' +
    'ripemd ripemd160 rmd160 rsa-ripemd160 ripemd160withrsa ' +
    'sha3-224 sha3-256 sha3-384 sha3-512 rsa-sha3-224 rsa-sha3-256 rsa-sha3-384 rsa-sha3-512 ' +
    'id-rsassa-pkcs1-v1_5-with-sha3-224 id-rsassa-pkcs1-v1_5-with-sha3-256 ' +
    'id-rsassa-pkcs1-v1_5-with-sha3-384 id-rsassa-pkcs1-v1_5-with-sha3-512 ' +
    'sha512-224 sha512/224 sha-512/224 sha2-512/224 rsa-sha512/224 sha512-224withrsaencryption ' +
    'sha512-256 sha512/256 sha-512/256 sha2-512/256 rsa-sha512/256 sha512-256withrsaencryption ' +
    'blake2b512 blake2s256 shake128 shake256 sm3 rsa-sm3 sm3withrsaencryption'
  ).split(' '),
);

function resolveSignDigest(algorithm: string): SignDigestInfo {
  const lower = algorithm.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(SIGN_DIGESTS, lower)) {
    return SIGN_DIGESTS[lower];
  }
  if (NATIVE_ONLY_SIGN_DIGESTS.has(lower)) {
    throw fault('ENOSYS', `Digest algorithm '${algorithm}' is not supported by sign/verify`);
  }
  throw Object.assign(new TypeError(`Invalid digest: ${algorithm}`), {
    code: 'ERR_CRYPTO_INVALID_DIGEST',
  });
}

const dataInputTypes = typeList(['string'], ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView']);
const sigInputTypes = typeList([], ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView']);
const ctxInputTypes = typeList([], ['Buffer', 'TypedArray', 'DataView']);

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function getIntOption(name: string, options: unknown): number | undefined {
  if (!record(options)) return undefined;
  const value = options[name];
  if (value !== undefined) {
    if (typeof value === 'number' && value === value >> 0) {
      return value >> 0;
    }
    throw invalidArgValue(`options.${name}`, value);
  }
  return undefined;
}

function getDsaEncoding(options: unknown): 'der' | 'ieee-p1363' {
  if (record(options)) {
    const raw = options.dsaEncoding;
    const dsaEncoding = raw === undefined ? 'der' : raw;
    if (dsaEncoding === 'der' || dsaEncoding === 'ieee-p1363') {
      return dsaEncoding;
    }
    throw invalidArgValue('options.dsaEncoding', dsaEncoding);
  }
  return 'der';
}

function getContextOption(options: unknown): Uint8Array | undefined {
  if (!record(options) || options.context === undefined) return undefined;
  const ctx = options.context;
  if (!ArrayBuffer.isView(ctx)) {
    throw invalidArgType('options.context', ctxInputTypes, ctx);
  }
  const bytes = viewBytes(ctx) ?? new Uint8Array(0);
  if (bytes.byteLength > 255) {
    throw Object.assign(new RangeError('context string must be at most 255 bytes'), {
      code: 'ERR_OUT_OF_RANGE',
    });
  }
  return Uint8Array.from(bytes);
}

function rejectNonEdContext(context: Uint8Array | undefined): void {
  if (context !== undefined) {
    throw Object.assign(new Error('Context parameter is unsupported'), {
      code: 'ERR_CRYPTO_OPERATION_FAILED',
    });
  }
}

function invalidDigestProviderError(): Error {
  return Object.assign(new Error('error:1C80007A:Provider routines::invalid digest'), {
    code: 'ERR_OSSL_INVALID_DIGEST',
  });
}

function readCkAlg(ck: CryptoKey): { name: string; hashName: string } {
  const raw: unknown = ck.algorithm;
  if (!record(raw)) return { name: '', hashName: '' };
  const name = typeof raw.name === 'string' ? raw.name : '';
  const hash = raw.hash;
  const hashName = record(hash) && typeof hash.name === 'string' ? hash.name : '';
  return { name, hashName };
}

function defaultRsaDigest(
  kind: 'rsa' | 'rsa-pss',
  pss: RsaPublicData['pss'],
  explicit: SignDigestInfo | undefined,
): SignDigestInfo {
  if (explicit) return explicit;
  if (kind === 'rsa-pss' && pss?.hashAlgorithm) return resolveSignDigest(pss.hashAlgorithm);
  return SIGN_DIGESTS.sha256;
}

async function executeWebCryptoSign(
  inspected: ReturnType<typeof inspectKeyObjectSlot>,
  explicitDigest: SignDigestInfo | undefined,
  dataBytes: Uint8Array<ArrayBuffer>,
  rsaPadding: number | undefined,
  pssSaltLength: number | undefined,
  dsaEncoding: 'der' | 'ieee-p1363',
  context: Uint8Array | undefined,
): Promise<Buffer> {
  if (fipsEnabled()) throw keytypeUnsupportedError();
  const priv = inspected.privateData;
  const keyKind = priv?.kind ?? inspected.nonExtractableType;

  if (!keyKind || keyKind === 'x25519' || keyKind === 'dh') {
    throw keytypeUnsupportedError();
  }

  if (keyKind === 'ed25519') {
    if (explicitDigest !== undefined) throw invalidDigestProviderError();
    if (context && context.byteLength > 0) {
      if (priv && priv.kind === 'ed25519') {
        return ed25519SignSync(priv.d, dataBytes, priv.x, context);
      }
      throw fault('ENOSYS', 'Ed25519 context signing requires an extractable key');
    }
    let ck: CryptoKey;
    if (priv && priv.kind === 'ed25519') {
      const pkcs8 = encodePrivateKeyDer(priv, 'pkcs8');
      ck = (await callRawSubtle('importKey', [
        'pkcs8',
        toBufferSource(pkcs8),
        { name: 'Ed25519' },
        false,
        ['sign'],
      ])) as CryptoKey;
    } else if (inspected.cryptoKey && inspected.cryptoKey.usages.includes('sign')) {
      ck = inspected.cryptoKey;
    } else {
      throw keytypeUnsupportedError();
    }
    const sig = (await callRawSubtle('sign', [{ name: 'Ed25519' }, ck, dataBytes])) as ArrayBuffer;
    return Buffer.from(sig);
  }

  rejectNonEdContext(context);

  if (keyKind === 'ec') {
    const digest = explicitDigest ?? SIGN_DIGESTS.sha256;
    if (
      digest.webHash === undefined ||
      (priv && priv.kind === 'ec' && priv.namedCurve === 'secp256k1')
    ) {
      if (priv && priv.kind === 'ec') {
        const mHash = createShaHash(digest.shaName).update(Buffer.from(dataBytes)).digest();
        return ecdsaSignSync(priv.namedCurve, priv.d, mHash, dsaEncoding);
      }
      throw fault('ENOSYS', 'SHA-224 sign on a non-extractable WebCrypto key is unsupported');
    }
    const detailCurve = inspected.nonExtractableDetails?.namedCurve;
    const namedCurve: EcCurveName | undefined =
      priv && priv.kind === 'ec'
        ? priv.namedCurve
        : typeof detailCurve === 'string' && Object.hasOwn(EC_CURVE_INFO, detailCurve)
          ? (detailCurve as EcCurveName)
          : undefined;
    if (!namedCurve) throw keytypeUnsupportedError();
    const curveInfo = EC_CURVE_INFO[namedCurve];
    let ck: CryptoKey;
    if (priv && priv.kind === 'ec') {
      const pkcs8 = encodePrivateKeyDer(priv, 'pkcs8');
      ck = (await callRawSubtle('importKey', [
        'pkcs8',
        toBufferSource(pkcs8),
        { name: 'ECDSA', namedCurve: curveInfo.jwkCrv },
        false,
        ['sign'],
      ])) as CryptoKey;
    } else if (
      inspected.cryptoKey &&
      readCkAlg(inspected.cryptoKey).name === 'ECDSA' &&
      inspected.cryptoKey.usages.includes('sign')
    ) {
      ck = inspected.cryptoKey;
    } else if (inspected.cryptoKey) {
      throw fault('ENOSYS', 'Async sign on non-extractable non-ECDSA EC CryptoKey is unsupported');
    } else {
      throw keytypeUnsupportedError();
    }
    const rawSig = new Uint8Array(
      (await callRawSubtle('sign', [
        { name: 'ECDSA', hash: digest.webHash },
        ck,
        dataBytes,
      ])) as ArrayBuffer,
    );
    if (dsaEncoding === 'ieee-p1363') return Buffer.from(rawSig);
    return ecdsaP1363ToDer(rawSig, curveInfo.coordBytes);
  }

  // RSA or RSA-PSS
  const rsaPriv: RsaPrivateData | undefined =
    priv && (priv.kind === 'rsa' || priv.kind === 'rsa-pss') ? priv : undefined;
  if (rsaPriv && !validateRsaPrivateBounds(rsaPriv)) throw keytypeUnsupportedError();
  const digest = defaultRsaDigest(keyKind, rsaPriv?.pss, explicitDigest);
  const modulusBits = rsaPriv
    ? bitLengthBigInt(rsaPriv.n)
    : Number(inspected.nonExtractableDetails?.modulusLength ?? 2048);
  const plan = resolveSyncRsaSignPlan(
    keyKind,
    modulusBits,
    rsaPriv?.pss,
    digest.shaName,
    rsaPadding,
    pssSaltLength,
    'sign',
  );
  // Pre-check PKCS#1 capacity / non-WebCrypto-supported cases via sync path.
  const canUseSubtle =
    digest.webHash !== undefined &&
    plan.mgf1Hash === digest.shaName &&
    modulusBits >= 512 &&
    modulusBits % 8 === 0 &&
    (plan.usePss || Math.ceil(modulusBits / 8) >= digest.size + 30);
  if (rsaPriv && !canUseSubtle) {
    const mHash = createShaHash(digest.shaName).update(Buffer.from(dataBytes)).digest();
    return rsaSignSync(rsaPriv, digest.shaName, mHash, rsaPadding, pssSaltLength);
  }
  const wantAlgName = plan.usePss ? 'RSA-PSS' : 'RSASSA-PKCS1-v1_5';
  if (rsaPriv && digest.webHash !== undefined) {
    try {
      const normalizedForImport: ParsedPrivateKey = { ...rsaPriv, kind: 'rsa', pss: undefined };
      const pkcs8 = encodePrivateKeyDer(normalizedForImport, 'pkcs8');
      const ck = (await callRawSubtle('importKey', [
        'pkcs8',
        toBufferSource(pkcs8),
        { name: wantAlgName, hash: digest.webHash },
        false,
        ['sign'],
      ])) as CryptoKey;
      const signAlg = plan.usePss
        ? { name: 'RSA-PSS', saltLength: plan.saltLength as number }
        : { name: 'RSASSA-PKCS1-v1_5' };
      const sig = (await callRawSubtle('sign', [signAlg, ck, dataBytes])) as ArrayBuffer;
      return Buffer.from(sig);
    } catch {
      const mHash = createShaHash(digest.shaName).update(Buffer.from(dataBytes)).digest();
      return rsaSignSync(rsaPriv, digest.shaName, mHash, rsaPadding, pssSaltLength);
    }
  }
  if (inspected.cryptoKey) {
    const info = readCkAlg(inspected.cryptoKey);
    if (
      digest.webHash === undefined ||
      info.name !== wantAlgName ||
      info.hashName !== digest.webHash ||
      !inspected.cryptoKey.usages.includes('sign')
    ) {
      throw fault(
        'ENOSYS',
        'Async sign on non-extractable RSA CryptoKey with a different hash or padding is unsupported',
      );
    }
    const signAlg = plan.usePss
      ? { name: 'RSA-PSS', saltLength: plan.saltLength as number }
      : { name: 'RSASSA-PKCS1-v1_5' };
    const sig = (await callRawSubtle('sign', [
      signAlg,
      inspected.cryptoKey,
      dataBytes,
    ])) as ArrayBuffer;
    return Buffer.from(sig);
  }
  throw keytypeUnsupportedError();
}

async function executeWebCryptoVerify(
  inspected: ReturnType<typeof inspectKeyObjectSlot>,
  explicitDigest: SignDigestInfo | undefined,
  dataBytes: Uint8Array<ArrayBuffer>,
  sigBytes: Uint8Array<ArrayBuffer>,
  rsaPadding: number | undefined,
  pssSaltLength: number | undefined,
  dsaEncoding: 'der' | 'ieee-p1363',
  context: Uint8Array | undefined,
): Promise<boolean> {
  if (fipsEnabled()) throw keytypeUnsupportedError();
  const pub: ParsedPublicKey | undefined =
    inspected.publicData ??
    (inspected.privateData
      ? publicFromPrivateData(inspected.privateData)
      : inspected.pairedPublicData);
  const verifyCk =
    inspected.cryptoKey?.type === 'public' ? inspected.cryptoKey : inspected.pairedPublicCryptoKey;
  const keyKind = pub?.kind ?? inspected.nonExtractableType;

  if (!keyKind || keyKind === 'x25519' || keyKind === 'dh') {
    throw keytypeUnsupportedError();
  }

  if (keyKind === 'ed25519') {
    if (explicitDigest !== undefined) throw invalidDigestProviderError();
    if (context && context.byteLength > 0) {
      if (pub && pub.kind === 'ed25519') {
        return ed25519VerifySync(pub.x, dataBytes, sigBytes, context);
      }
      throw fault('ENOSYS', 'Ed25519 context verification requires an extractable public key');
    }
    if (pub && pub.kind === 'ed25519') {
      if (!isEd25519VerifySafe(pub.x, sigBytes)) return false;
      try {
        const spki = encodePublicKeyDer(pub, 'spki');
        const ck = (await callRawSubtle('importKey', [
          'spki',
          toBufferSource(spki),
          { name: 'Ed25519' },
          false,
          ['verify'],
        ])) as CryptoKey;
        return Boolean(
          await callRawSubtle('verify', [{ name: 'Ed25519' }, ck, sigBytes, dataBytes]),
        );
      } catch {
        return false;
      }
    }
    if (verifyCk && verifyCk.usages.includes('verify')) {
      if (!isEd25519VerifySafe(undefined, sigBytes)) return false;
      try {
        return Boolean(
          await callRawSubtle('verify', [{ name: 'Ed25519' }, verifyCk, sigBytes, dataBytes]),
        );
      } catch {
        return false;
      }
    }
    throw fault(
      'ENOSYS',
      'Verifying with an uncaptured non-extractable private CryptoKey is unsupported',
    );
  }

  rejectNonEdContext(context);

  if (keyKind === 'ec') {
    const digest = explicitDigest ?? SIGN_DIGESTS.sha256;
    if (
      digest.webHash === undefined ||
      (pub && pub.kind === 'ec' && pub.namedCurve === 'secp256k1')
    ) {
      if (pub && pub.kind === 'ec') {
        const mHash = createShaHash(digest.shaName).update(Buffer.from(dataBytes)).digest();
        return ecdsaVerifySync(pub.namedCurve, pub.x, pub.y, mHash, sigBytes, dsaEncoding);
      }
      throw fault('ENOSYS', 'SHA-224 verify on a non-extractable WebCrypto key is unsupported');
    }
    const detailCurve = inspected.nonExtractableDetails?.namedCurve;
    const namedCurve: EcCurveName | undefined =
      pub && pub.kind === 'ec'
        ? pub.namedCurve
        : typeof detailCurve === 'string' && Object.hasOwn(EC_CURVE_INFO, detailCurve)
          ? (detailCurve as EcCurveName)
          : undefined;
    if (!namedCurve) throw keytypeUnsupportedError();
    const curveInfo = EC_CURVE_INFO[namedCurve];
    let p1363Sig: Uint8Array<ArrayBuffer>;
    if (dsaEncoding === 'der') {
      const decoded = ecdsaDerToP1363(sigBytes, curveInfo.coordBytes);
      if (!decoded) return false;
      p1363Sig = toBufferSource(decoded);
    } else {
      if (sigBytes.byteLength !== curveInfo.coordBytes * 2) return false;
      p1363Sig = sigBytes;
    }
    let ck: CryptoKey;
    if (pub && pub.kind === 'ec') {
      const spki = encodePublicKeyDer(pub, 'spki');
      ck = (await callRawSubtle('importKey', [
        'spki',
        toBufferSource(spki),
        { name: 'ECDSA', namedCurve: curveInfo.jwkCrv },
        false,
        ['verify'],
      ])) as CryptoKey;
    } else if (
      verifyCk &&
      readCkAlg(verifyCk).name === 'ECDSA' &&
      verifyCk.usages.includes('verify')
    ) {
      ck = verifyCk;
    } else {
      throw fault(
        'ENOSYS',
        'Verifying with an incompatible or uncaptured non-extractable EC CryptoKey is unsupported',
      );
    }
    return Boolean(
      await callRawSubtle('verify', [
        { name: 'ECDSA', hash: digest.webHash },
        ck,
        p1363Sig,
        dataBytes,
      ]),
    );
  }

  // RSA or RSA-PSS
  const rsaPub: RsaPublicData | undefined =
    pub && (pub.kind === 'rsa' || pub.kind === 'rsa-pss') ? pub : undefined;
  const digest = defaultRsaDigest(keyKind, rsaPub?.pss, explicitDigest);
  const modulusBits = rsaPub
    ? rsaPub.n > 0n
      ? bitLengthBigInt(rsaPub.n)
      : 0
    : Number(inspected.nonExtractableDetails?.modulusLength ?? 2048);
  const plan = resolveSyncRsaSignPlan(
    keyKind,
    modulusBits,
    rsaPub?.pss,
    digest.shaName,
    rsaPadding,
    pssSaltLength,
    'verify',
  );
  if (plan.verifyReject) return false;
  if (rsaPub && !validateRsaPublicBounds(rsaPub.n, rsaPub.e)) return false;

  const k = Math.ceil(modulusBits / 8);
  const canUseSubtle =
    digest.webHash !== undefined &&
    plan.mgf1Hash === digest.shaName &&
    plan.saltLength !== 'auto' &&
    sigBytes.byteLength === k &&
    modulusBits >= 512 &&
    modulusBits % 8 === 0;

  if (rsaPub && !canUseSubtle) {
    const mHash = createShaHash(digest.shaName).update(Buffer.from(dataBytes)).digest();
    return rsaVerifySync(rsaPub, digest.shaName, mHash, sigBytes, rsaPadding, pssSaltLength);
  }

  const wantAlgName = plan.usePss ? 'RSA-PSS' : 'RSASSA-PKCS1-v1_5';
  if (rsaPub && digest.webHash !== undefined) {
    try {
      const normalizedForImport: ParsedPublicKey = { ...rsaPub, kind: 'rsa', pss: undefined };
      const spki = encodePublicKeyDer(normalizedForImport, 'spki');
      const ck = (await callRawSubtle('importKey', [
        'spki',
        toBufferSource(spki),
        { name: wantAlgName, hash: digest.webHash },
        false,
        ['verify'],
      ])) as CryptoKey;
      const verifyAlg = plan.usePss
        ? { name: 'RSA-PSS', saltLength: plan.saltLength as number }
        : { name: 'RSASSA-PKCS1-v1_5' };
      return Boolean(await callRawSubtle('verify', [verifyAlg, ck, sigBytes, dataBytes]));
    } catch {
      const mHash = createShaHash(digest.shaName).update(Buffer.from(dataBytes)).digest();
      return rsaVerifySync(rsaPub, digest.shaName, mHash, sigBytes, rsaPadding, pssSaltLength);
    }
  }
  if (plan.usePss && plan.saltLength === 'auto') {
    throw fault(
      'ENOSYS',
      'RSA_PSS_SALTLEN_AUTO verification on a non-extractable CryptoKey requires explicit saltLength',
    );
  }
  if (verifyCk) {
    const info = readCkAlg(verifyCk);
    if (
      digest.webHash === undefined ||
      info.name !== wantAlgName ||
      info.hashName !== digest.webHash ||
      !verifyCk.usages.includes('verify')
    ) {
      throw fault(
        'ENOSYS',
        'Async verify on non-extractable RSA CryptoKey with a different hash or padding is unsupported',
      );
    }
    if (sigBytes.byteLength === 0 || sigBytes.byteLength > k) return false;
    if (!plan.usePss && sigBytes.byteLength !== k) return false;
    let sigUse = sigBytes;
    if (sigBytes.byteLength < k) {
      sigUse = new Uint8Array(k);
      sigUse.set(sigBytes, k - sigBytes.byteLength);
    }
    const verifyAlg = plan.usePss
      ? { name: 'RSA-PSS', saltLength: plan.saltLength as number }
      : { name: 'RSASSA-PKCS1-v1_5' };
    return Boolean(await callRawSubtle('verify', [verifyAlg, verifyCk, sigUse, dataBytes]));
  }
  throw fault(
    'ENOSYS',
    'Verifying with an uncaptured non-extractable private CryptoKey is unsupported',
  );
}

function executeSyncSign(
  inspected: ReturnType<typeof inspectKeyObjectSlot>,
  explicitDigest: SignDigestInfo | undefined,
  rawData: Uint8Array,
  rsaPadding: number | undefined,
  pssSaltLength: number | undefined,
  dsaEncoding: 'der' | 'ieee-p1363',
  context: Uint8Array | undefined,
): Buffer {
  if (fipsEnabled()) throw keytypeUnsupportedError();
  const priv = inspected.privateData;
  if (!priv) {
    if (inspected.nonExtractableType) {
      throw fault(
        'ENOSYS',
        'Synchronous crypto.sign on a non-extractable WebCrypto key is unsupported; pass a callback',
      );
    }
    throw keytypeUnsupportedError();
  }
  if (priv.kind === 'x25519' || priv.kind === 'dh') throw keytypeUnsupportedError();
  if (priv.kind === 'ed25519') {
    if (explicitDigest !== undefined) throw invalidDigestProviderError();
    return ed25519SignSync(priv.d, rawData, priv.x, context);
  }
  rejectNonEdContext(context);
  const msgBuf = Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength);
  if (priv.kind === 'ec') {
    const digest = explicitDigest ?? SIGN_DIGESTS.sha256;
    const mHash = createShaHash(digest.shaName).update(msgBuf).digest();
    return ecdsaSignSync(priv.namedCurve, priv.d, mHash, dsaEncoding);
  }
  if (priv.kind !== 'rsa' && priv.kind !== 'rsa-pss') throw keytypeUnsupportedError();
  const digest = defaultRsaDigest(priv.kind, priv.pss, explicitDigest);
  const mHash = createShaHash(digest.shaName).update(msgBuf).digest();
  return rsaSignSync(priv, digest.shaName, mHash, rsaPadding, pssSaltLength);
}

function executeSyncVerify(
  inspected: ReturnType<typeof inspectKeyObjectSlot>,
  explicitDigest: SignDigestInfo | undefined,
  rawData: Uint8Array,
  rawSig: Uint8Array,
  rsaPadding: number | undefined,
  pssSaltLength: number | undefined,
  dsaEncoding: 'der' | 'ieee-p1363',
  context: Uint8Array | undefined,
): boolean {
  if (fipsEnabled()) throw keytypeUnsupportedError();
  const pub: ParsedPublicKey | undefined =
    inspected.publicData ??
    (inspected.privateData
      ? publicFromPrivateData(inspected.privateData)
      : inspected.pairedPublicData);
  if (!pub) {
    if (inspected.nonExtractableType) {
      throw fault(
        'ENOSYS',
        'Synchronous crypto.verify on a non-extractable WebCrypto key is unsupported; pass a callback',
      );
    }
    throw keytypeUnsupportedError();
  }
  if (pub.kind === 'x25519' || pub.kind === 'dh') throw keytypeUnsupportedError();
  if (pub.kind === 'ed25519') {
    if (explicitDigest !== undefined) throw invalidDigestProviderError();
    return ed25519VerifySync(pub.x, rawData, rawSig, context);
  }
  rejectNonEdContext(context);
  const msgBuf = Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength);
  if (pub.kind === 'ec') {
    const digest = explicitDigest ?? SIGN_DIGESTS.sha256;
    const mHash = createShaHash(digest.shaName).update(msgBuf).digest();
    return ecdsaVerifySync(pub.namedCurve, pub.x, pub.y, mHash, rawSig, dsaEncoding);
  }
  if (pub.kind !== 'rsa' && pub.kind !== 'rsa-pss') throw keytypeUnsupportedError();
  const digest = defaultRsaDigest(pub.kind, pub.pss, explicitDigest);
  const mHash = createShaHash(digest.shaName).update(msgBuf).digest();
  return rsaVerifySync(pub, digest.shaName, mHash, rawSig, rsaPadding, pssSaltLength);
}

export function createSignVerify(retain: () => () => void) {
  function signOneShot(
    algorithm: unknown,
    data: unknown,
    key: unknown,
    callback?: unknown,
  ): Buffer | undefined {
    let algStr: string | undefined;
    if (algorithm != null) {
      algStr = validateString(algorithm, 'algorithm');
    }
    if (callback !== undefined && typeof callback !== 'function') {
      throw invalidArgType('callback', 'of type function', callback);
    }
    let rawData: Uint8Array;
    if (typeof data === 'string') {
      rawData = stringBytes(data, undefined);
    } else {
      const view = viewBytes(data);
      if (view === undefined) throw invalidArgType('data', dataInputTypes, data);
      rawData = view;
    }
    if (!key) {
      throw Object.assign(new Error('No key provided to sign'), {
        code: 'ERR_CRYPTO_SIGN_KEY_REQUIRED',
      });
    }
    const rsaPadding = getIntOption('padding', key);
    const pssSaltLength = getIntOption('saltLength', key);
    const dsaEncoding = getDsaEncoding(key);
    const context = getContextOption(key);
    const { keyObject } = resolvePrivateForSign(key);
    const explicitDigest = algStr !== undefined ? resolveSignDigest(algStr) : undefined;
    const inspected = inspectKeyObjectSlot(keyObject);

    if (callback === undefined) {
      return executeSyncSign(
        inspected,
        explicitDigest,
        rawData,
        rsaPadding,
        pssSaltLength,
        dsaEncoding,
        context,
      );
    }

    const dataCopy = toBufferSource(rawData);
    // Safe: callback !== undefined && typeof callback === 'function' was verified above.
    const done = wrapCallback(
      callback as (this: object, err: Error | null, signature?: Buffer) => void,
    );
    const release = retain();
    const job = {};

    executeWebCryptoSign(
      inspected,
      explicitDigest,
      dataCopy,
      rsaPadding,
      pssSaltLength,
      dsaEncoding,
      context,
    ).then(
      (sig) => {
        queueMicrotask(() => {
          try {
            Reflect.apply(done, job, [null, sig]);
          } finally {
            release();
          }
        });
      },
      (err: unknown) => {
        queueMicrotask(() => {
          try {
            Reflect.apply(done, job, [err instanceof Error ? err : new Error(String(err))]);
          } finally {
            release();
          }
        });
      },
    );
  }

  function verifyOneShot(
    algorithm: unknown,
    data: unknown,
    key: unknown,
    signature: unknown,
    callback?: unknown,
  ): boolean | undefined {
    let algStr: string | undefined;
    if (algorithm != null) {
      algStr = validateString(algorithm, 'algorithm');
    }
    if (callback !== undefined && typeof callback !== 'function') {
      throw invalidArgType('callback', 'of type function', callback);
    }
    let rawData: Uint8Array;
    if (typeof data === 'string') {
      rawData = stringBytes(data, undefined);
    } else {
      const view = viewBytes(data);
      if (view === undefined) throw invalidArgType('data', dataInputTypes, data);
      rawData = view;
    }
    const rsaPadding = getIntOption('padding', key);
    const pssSaltLength = getIntOption('saltLength', key);
    const dsaEncoding = getDsaEncoding(key);
    const context = getContextOption(key);
    const rawSig = viewBytes(signature);
    if (rawSig === undefined) {
      throw invalidArgType('signature', sigInputTypes, signature);
    }
    const { keyObject } = resolvePublicOrPrivateForVerify(key);
    const explicitDigest = algStr !== undefined ? resolveSignDigest(algStr) : undefined;
    const inspected = inspectKeyObjectSlot(keyObject);

    if (callback === undefined) {
      return executeSyncVerify(
        inspected,
        explicitDigest,
        rawData,
        rawSig,
        rsaPadding,
        pssSaltLength,
        dsaEncoding,
        context,
      );
    }

    const dataCopy = toBufferSource(rawData);
    const sigCopy = toBufferSource(rawSig);
    // Safe: callback !== undefined && typeof callback === 'function' was verified above.
    const done = wrapCallback(
      callback as (this: object, err: Error | null, result?: boolean) => void,
    );
    const release = retain();
    const job = {};

    executeWebCryptoVerify(
      inspected,
      explicitDigest,
      dataCopy,
      sigCopy,
      rsaPadding,
      pssSaltLength,
      dsaEncoding,
      context,
    ).then(
      (ok) => {
        queueMicrotask(() => {
          try {
            Reflect.apply(done, job, [null, ok]);
          } finally {
            release();
          }
        });
      },
      (err: unknown) => {
        queueMicrotask(() => {
          try {
            Reflect.apply(done, job, [err instanceof Error ? err : new Error(String(err))]);
          } finally {
            release();
          }
        });
      },
    );
  }

  Object.defineProperty(signOneShot, 'length', { value: 4, configurable: true });
  Object.defineProperty(signOneShot, 'name', { value: 'signOneShot', configurable: true });
  Object.defineProperty(verifyOneShot, 'length', { value: 5, configurable: true });
  Object.defineProperty(verifyOneShot, 'name', { value: 'verifyOneShot', configurable: true });

  return {
    sign: signOneShot,
    verify: verifyOneShot,
  };
}
