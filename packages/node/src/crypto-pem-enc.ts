import { Buffer } from 'buffer';
import { aesDecryptBlock, aesEncryptBlock, expandAesKey } from './crypto-aes-core';
import {
  type TlvNode,
  decodeError,
  oidHex,
  readChildren,
  readExactTlv,
  readUnsignedInteger,
  wrapPem,
} from './crypto-asn1';
import { type DigestName, makeDigestHandle } from './crypto-digest';
import { fault } from './protocol';

// PKCS#8 PBES2 (RFC 8018 section A.4 / B.1.2, OpenSSL 3 default hmacWithSHA256 + 2048 iters)
// and legacy RFC 1421 `Proc-Type: 4,ENCRYPTED` PEM (EVP_BytesToKey with MD5 and 8-byte salt).

const browserGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);

const OID_PBES2 = '2a864886f70d01050d';
const OID_PBKDF2 = '2a864886f70d01050c';
const OID_HMAC_SHA1 = '2a864886f70d0207';
const OID_HMAC_SHA224 = '2a864886f70d0208';
const OID_HMAC_SHA256 = '2a864886f70d0209';
const OID_HMAC_SHA384 = '2a864886f70d020a';
const OID_HMAC_SHA512 = '2a864886f70d020b';

const PRF_BY_OID: Readonly<
  Record<string, { alg: DigestName; blockSize: number; outSize: number }>
> = Object.assign(Object.create(null), {
  [OID_HMAC_SHA1]: { alg: 'sha1', blockSize: 64, outSize: 20 },
  [OID_HMAC_SHA224]: { alg: 'sha224', blockSize: 64, outSize: 28 },
  [OID_HMAC_SHA256]: { alg: 'sha256', blockSize: 64, outSize: 32 },
  [OID_HMAC_SHA384]: { alg: 'sha384', blockSize: 128, outSize: 48 },
  [OID_HMAC_SHA512]: { alg: 'sha512', blockSize: 128, outSize: 64 },
});

const AES_OID_PREFIX = '6086480165030401';
const MAX_PBKDF2_ITERS = 1_000_000;
const MAX_SALT_BYTES = 1024;
const MAX_ENC_DER_BYTES = 8 * 1024 * 1024;

export type KeyCipherKind = 'cbc' | 'ecb' | 'no-oid' | 'param-err' | 'native-only';

export interface ResolvedKeyCipher {
  kind: KeyCipherKind;
  name: string;
  keyLength: number;
  /** Last byte of 2.16.840.1.101.3.4.1.X for cbc/ecb, hex 2-char. */
  oidSuffix?: string;
}

const SUPPORTED: readonly ResolvedKeyCipher[] = [
  { kind: 'ecb', name: 'AES-128-ECB', keyLength: 16, oidSuffix: '01' },
  { kind: 'cbc', name: 'AES-128-CBC', keyLength: 16, oidSuffix: '02' },
  { kind: 'ecb', name: 'AES-192-ECB', keyLength: 24, oidSuffix: '15' },
  { kind: 'cbc', name: 'AES-192-CBC', keyLength: 24, oidSuffix: '16' },
  { kind: 'ecb', name: 'AES-256-ECB', keyLength: 32, oidSuffix: '29' },
  { kind: 'cbc', name: 'AES-256-CBC', keyLength: 32, oidSuffix: '2a' },
];

const BY_KEY_CIPHER_NAME = new Map<string, ResolvedKeyCipher>();
const BY_KEY_CIPHER_OID = new Map<string, ResolvedKeyCipher>();
for (const spec of SUPPORTED) {
  BY_KEY_CIPHER_NAME.set(spec.name.toLowerCase(), spec);
  const last = Number.parseInt(spec.oidSuffix!, 16);
  BY_KEY_CIPHER_NAME.set(`2.16.840.1.101.3.4.1.${last}`, spec);
  BY_KEY_CIPHER_OID.set(AES_OID_PREFIX + spec.oidSuffix!, spec);
}
BY_KEY_CIPHER_NAME.set('aes128', BY_KEY_CIPHER_NAME.get('aes-128-cbc')!);
BY_KEY_CIPHER_NAME.set('aes192', BY_KEY_CIPHER_NAME.get('aes-192-cbc')!);
BY_KEY_CIPHER_NAME.set('aes256', BY_KEY_CIPHER_NAME.get('aes-256-cbc')!);
for (const n of ['aes-128-ctr', 'aes-192-ctr', 'aes-256-ctr', 'chacha20-poly1305']) {
  BY_KEY_CIPHER_NAME.set(n, { kind: 'no-oid', name: n, keyLength: 0 });
}
for (const n of [
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm',
  'id-aes128-gcm',
  'id-aes192-gcm',
  'id-aes256-gcm',
]) {
  BY_KEY_CIPHER_NAME.set(n, { kind: 'param-err', name: n, keyLength: 0 });
}
for (const n of [
  'des-ede3-cbc',
  'des3',
  'des-cbc',
  'aes-128-cfb',
  'aes-192-cfb',
  'aes-256-cfb',
  'aes-128-ofb',
  'aes-192-ofb',
  'aes-256-ofb',
  'camellia-128-cbc',
  'camellia-192-cbc',
  'camellia-256-cbc',
  'bf-cbc',
  'rc2-cbc',
]) {
  BY_KEY_CIPHER_NAME.set(n, { kind: 'native-only', name: n, keyLength: 0 });
}

export function resolveKeyCipher(cipher: string): ResolvedKeyCipher {
  const found = BY_KEY_CIPHER_NAME.get(cipher.toLowerCase());
  if (found) return found;
  throw Object.assign(new Error('Unknown cipher'), { code: 'ERR_CRYPTO_UNKNOWN_CIPHER' });
}

export function interruptedPassphraseError(): Error {
  return Object.assign(
    new Error('error:07880109:common libcrypto routines::interrupted or cancelled'),
    { code: 'ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED' },
  );
}

export function missingPassphraseError(): TypeError {
  return Object.assign(new TypeError('Passphrase required for encrypted key'), {
    code: 'ERR_MISSING_PASSPHRASE',
  });
}

function badDecryptError(): Error {
  return Object.assign(new Error('error:1C800064:Provider routines::bad decrypt'), {
    code: 'ERR_OSSL_BAD_DECRYPT',
  });
}

function noOidError(): Error {
  return Object.assign(
    new Error('error:0680006C:asn1 encoding routines::cipher has no object identifier'),
    { code: 'ERR_OSSL_ASN1_CIPHER_HAS_NO_OBJECT_IDENTIFIER' },
  );
}

function cipherParamError(): Error {
  return Object.assign(
    new Error('error:0300007A:digital envelope routines::cipher parameter error'),
    { code: 'ERR_OSSL_EVP_CIPHER_PARAMETER_ERROR' },
  );
}

function pemUnsupportedCipherError(): Error {
  return Object.assign(new Error('error:04800071:PEM routines::unsupported cipher'), {
    code: 'ERR_OSSL_PEM_UNSUPPORTED_CIPHER',
  });
}

function nativeOnlyError(name: string): Error {
  return fault('ENOSYS', `Cipher ${name} for private key encryption is unsupported`);
}

function randomBytes16(): Uint8Array {
  const out = new Uint8Array(16);
  browserGetRandomValues(out);
  return out;
}

function pbkdf2Derive(
  prf: { alg: DigestName; blockSize: number; outSize: number },
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  keyLen: number,
): Uint8Array {
  let keyBytes = password;
  if (keyBytes.byteLength > prf.blockSize) {
    keyBytes = makeDigestHandle(prf.alg).update(keyBytes).digest();
  }
  const ipad = new Uint8Array(prf.blockSize);
  const opad = new Uint8Array(prf.blockSize);
  ipad.set(keyBytes);
  opad.set(keyBytes);
  for (let i = 0; i < prf.blockSize; i++) {
    ipad[i] ^= 0x36;
    opad[i] ^= 0x5c;
  }
  const innerBase = makeDigestHandle(prf.alg).update(ipad);
  const outerBase = makeDigestHandle(prf.alg).update(opad);
  const out = new Uint8Array(keyLen);
  const idxBuf = new Uint8Array(4);
  let offset = 0;
  let blockIndex = 1;
  while (offset < keyLen) {
    idxBuf[0] = (blockIndex >>> 24) & 0xff;
    idxBuf[1] = (blockIndex >>> 16) & 0xff;
    idxBuf[2] = (blockIndex >>> 8) & 0xff;
    idxBuf[3] = blockIndex & 0xff;
    let u: Uint8Array = outerBase
      .clone()
      .update(innerBase.clone().update(salt).update(idxBuf).digest())
      .digest();
    const t = Uint8Array.from(u);
    for (let iter = 1; iter < iterations; iter++) {
      u = outerBase.clone().update(innerBase.clone().update(u).digest()).digest();
      for (let j = 0; j < prf.outSize; j++) t[j] ^= u[j]!;
    }
    const take = Math.min(prf.outSize, keyLen - offset);
    out.set(t.subarray(0, take), offset);
    offset += take;
    blockIndex++;
  }
  return out;
}

function evpBytesToKeyMd5(password: Uint8Array, iv: Uint8Array, keyLen: number): Uint8Array {
  const salt = iv.subarray(0, 8);
  const out = new Uint8Array(keyLen);
  let prev: Uint8Array = new Uint8Array(0);
  let offset = 0;
  while (offset < keyLen) {
    const h = makeDigestHandle('md5');
    if (prev.byteLength > 0) h.update(prev);
    h.update(password).update(salt);
    prev = h.digest();
    const take = Math.min(prev.byteLength, keyLen - offset);
    out.set(prev.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

function aesEncryptPkcs7(
  kind: 'cbc' | 'ecb',
  key: Uint8Array,
  iv: Uint8Array | undefined,
  plaintext: Uint8Array,
): Uint8Array {
  const pad = 16 - (plaintext.byteLength % 16);
  const total = plaintext.byteLength + pad;
  const buf = new Uint8Array(total);
  buf.set(plaintext);
  buf.fill(pad, plaintext.byteLength);
  const sched = expandAesKey(key);
  const blockIn = new Uint8Array(16);
  const blockOut = new Uint8Array(16);
  const prev = new Uint8Array(16);
  if (kind === 'cbc' && iv) prev.set(iv);
  for (let off = 0; off < total; off += 16) {
    if (kind === 'cbc') {
      for (let i = 0; i < 16; i++) blockIn[i] = buf[off + i]! ^ prev[i]!;
    } else {
      blockIn.set(buf.subarray(off, off + 16));
    }
    aesEncryptBlock(sched, blockIn, blockOut);
    buf.set(blockOut, off);
    if (kind === 'cbc') prev.set(blockOut);
  }
  return buf;
}

function aesDecryptPkcs7(
  kind: 'cbc' | 'ecb',
  key: Uint8Array,
  iv: Uint8Array | undefined,
  ciphertext: Uint8Array,
): Uint8Array {
  if (ciphertext.byteLength === 0 || ciphertext.byteLength % 16 !== 0) throw badDecryptError();
  const sched = expandAesKey(key);
  const out = new Uint8Array(ciphertext.byteLength);
  const blockIn = new Uint8Array(16);
  const blockOut = new Uint8Array(16);
  const prev = new Uint8Array(16);
  if (kind === 'cbc' && iv) prev.set(iv);
  for (let off = 0; off < ciphertext.byteLength; off += 16) {
    blockIn.set(ciphertext.subarray(off, off + 16));
    aesDecryptBlock(sched, blockIn, blockOut);
    if (kind === 'cbc') {
      for (let i = 0; i < 16; i++) out[off + i] = blockOut[i]! ^ prev[i]!;
      prev.set(blockIn);
    } else {
      out.set(blockOut, off);
    }
  }
  const pad = out[out.byteLength - 1]!;
  if (pad < 1 || pad > 16) throw badDecryptError();
  let bad = 0;
  for (let i = out.byteLength - pad; i < out.byteLength; i++) bad |= out[i]! ^ pad;
  if (bad !== 0) throw badDecryptError();
  return out.subarray(0, out.byteLength - pad);
}

function tlv(tag: number, content: Uint8Array): Uint8Array {
  const len = content.byteLength;
  let hdr: Uint8Array;
  if (len < 0x80) hdr = Uint8Array.of(tag, len);
  else if (len <= 0xff) hdr = Uint8Array.of(tag, 0x81, len);
  else if (len <= 0xffff) hdr = Uint8Array.of(tag, 0x82, (len >> 8) & 0xff, len & 0xff);
  else if (len <= 0xffffff)
    hdr = Uint8Array.of(tag, 0x83, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff);
  else
    hdr = Uint8Array.of(
      tag,
      0x84,
      (len >>> 24) & 0xff,
      (len >> 16) & 0xff,
      (len >> 8) & 0xff,
      len & 0xff,
    );
  const out = new Uint8Array(hdr.byteLength + len);
  out.set(hdr);
  out.set(content, hdr.byteLength);
  return out;
}

function seq(...items: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const it of items) total += it.byteLength;
  const body = new Uint8Array(total);
  let off = 0;
  for (const it of items) {
    body.set(it, off);
    off += it.byteLength;
  }
  return tlv(0x30, body);
}

function oid(hex: string): Uint8Array {
  return tlv(0x06, Uint8Array.from(Buffer.from(hex, 'hex')));
}

export function encryptPkcs8Der(
  pkcs8Der: Uint8Array,
  spec: ResolvedKeyCipher,
  passphrase: Uint8Array,
): Buffer {
  if (spec.kind === 'no-oid') throw noOidError();
  if (spec.kind === 'param-err') throw cipherParamError();
  if (spec.kind === 'native-only') throw nativeOnlyError(spec.name);
  const salt = randomBytes16();
  const prf = PRF_BY_OID[OID_HMAC_SHA256]!;
  const key = pbkdf2Derive(prf, passphrase, salt, 2048, spec.keyLength);
  const iv = spec.kind === 'cbc' ? randomBytes16() : undefined;
  const ct = aesEncryptPkcs7(spec.kind, key, iv, pkcs8Der);
  const kdfParams = seq(
    tlv(0x04, salt),
    Uint8Array.of(0x02, 0x02, 0x08, 0x00),
    seq(oid(OID_HMAC_SHA256), Uint8Array.of(0x05, 0x00)),
  );
  const encAlg = seq(oid(AES_OID_PREFIX + spec.oidSuffix!), tlv(0x04, iv ?? new Uint8Array(0)));
  const algId = seq(oid(OID_PBES2), seq(seq(oid(OID_PBKDF2), kdfParams), encAlg));
  return Buffer.from(seq(algId, tlv(0x04, ct)));
}

/**
 * Returns true if `der` is shaped as EncryptedPrivateKeyInfo (SEQUENCE { algId, OCTET STRING })
 * rather than PrivateKeyInfo (whose first element is an INTEGER version).
 */
export function isEncryptedPkcs8Der(der: Uint8Array): boolean {
  if (der.byteLength < 6 || der.byteLength > MAX_ENC_DER_BYTES || der[0] !== 0x30) return false;
  try {
    const outer = readExactTlv(der, 0x30);
    const top = readChildren(outer.content);
    if (top.length !== 2 || top[0]!.tag !== 0x30 || top[1]!.tag !== 0x04) return false;
    const alg = readChildren(top[0]!.content);
    return alg.length >= 1 && alg[0]!.tag === 0x06;
  } catch {
    return false;
  }
}

function isNullOrMissing(nodes: TlvNode[], startIdx: number): boolean {
  if (nodes.length === startIdx) return true;
  if (nodes.length !== startIdx + 1) return false;
  const n = nodes[startIdx]!;
  return n.tag === 0x05 && n.content.byteLength === 0;
}

export function decryptPkcs8Der(der: Uint8Array, passphrase: Uint8Array): Uint8Array {
  if (der.byteLength > MAX_ENC_DER_BYTES) throw decodeError();
  const outer = readExactTlv(der, 0x30);
  const top = readChildren(outer.content);
  if (top.length !== 2 || top[0]!.tag !== 0x30 || top[1]!.tag !== 0x04) throw decodeError();
  const algItems = readChildren(top[0]!.content);
  if (algItems.length !== 2 || oidHex(algItems[0]!) !== OID_PBES2 || algItems[1]!.tag !== 0x30) {
    throw decodeError();
  }
  const pbes2 = readChildren(algItems[1]!.content);
  if (pbes2.length !== 2 || pbes2[0]!.tag !== 0x30 || pbes2[1]!.tag !== 0x30) throw decodeError();

  const kdfAlg = readChildren(pbes2[0]!.content);
  if (kdfAlg.length !== 2 || oidHex(kdfAlg[0]!) !== OID_PBKDF2 || kdfAlg[1]!.tag !== 0x30) {
    throw decodeError();
  }
  const kdfParams = readChildren(kdfAlg[1]!.content);
  if (kdfParams.length < 2 || kdfParams.length > 4 || kdfParams[0]!.tag !== 0x04) {
    throw decodeError();
  }
  const salt = kdfParams[0]!.content;
  if (salt.byteLength > MAX_SALT_BYTES || kdfParams[1]!.content.byteLength > 5) throw decodeError();
  const itersBig = readUnsignedInteger(kdfParams[1]!);
  if (itersBig < 1n || itersBig > BigInt(MAX_PBKDF2_ITERS)) throw decodeError();
  const iterations = Number(itersBig);
  let idx = 2;
  let explicitKeyLen: number | undefined;
  if (idx < kdfParams.length && kdfParams[idx]!.tag === 0x02) {
    if (kdfParams[idx]!.content.byteLength > 2) throw decodeError();
    const kl = readUnsignedInteger(kdfParams[idx]!);
    if (kl < 1n || kl > 64n) throw decodeError();
    explicitKeyLen = Number(kl);
    idx++;
  }
  let prfOid = OID_HMAC_SHA1;
  if (idx < kdfParams.length) {
    if (kdfParams[idx]!.tag !== 0x30 || idx + 1 !== kdfParams.length) throw decodeError();
    const prfItems = readChildren(kdfParams[idx]!.content);
    if (prfItems.length < 1 || !isNullOrMissing(prfItems, 1)) throw decodeError();
    prfOid = oidHex(prfItems[0]!);
  }
  const prf = PRF_BY_OID[prfOid];
  if (!prf) throw decodeError();

  const encItems = readChildren(pbes2[1]!.content);
  if (encItems.length < 1 || encItems.length > 2) throw decodeError();
  const spec = BY_KEY_CIPHER_OID.get(oidHex(encItems[0]!));
  if (!spec || (spec.kind !== 'cbc' && spec.kind !== 'ecb')) throw decodeError();
  if (explicitKeyLen !== undefined && explicitKeyLen !== spec.keyLength) throw decodeError();
  let iv: Uint8Array | undefined;
  if (spec.kind === 'cbc') {
    if (
      encItems.length !== 2 ||
      encItems[1]!.tag !== 0x04 ||
      encItems[1]!.content.byteLength !== 16
    ) {
      throw decodeError();
    }
    iv = encItems[1]!.content;
  } else if (encItems.length === 2) {
    const p = encItems[1]!;
    if ((p.tag !== 0x04 && p.tag !== 0x05) || p.content.byteLength !== 0) throw decodeError();
  }

  const key = pbkdf2Derive(prf, passphrase, salt, iterations, spec.keyLength);
  return aesDecryptPkcs7(spec.kind, key, iv, top[1]!.content);
}

export function encryptLegacyPem(
  label: 'RSA PRIVATE KEY' | 'EC PRIVATE KEY',
  der: Uint8Array,
  spec: ResolvedKeyCipher,
  passphrase: Uint8Array,
): string {
  if (spec.kind === 'native-only') throw nativeOnlyError(spec.name);
  if (spec.kind !== 'cbc') throw pemUnsupportedCipherError();
  const iv = randomBytes16();
  const key = evpBytesToKeyMd5(passphrase, iv, spec.keyLength);
  const ct = aesEncryptPkcs7('cbc', key, iv, der);
  const wrapped = wrapPem(label, ct);
  const nl = wrapped.indexOf('\n');
  const ivHex = Buffer.from(iv).toString('hex').toUpperCase();
  return `${wrapped.slice(0, nl)}\nProc-Type: 4,ENCRYPTED\nDEK-Info: ${spec.name},${ivHex}\n${wrapped.slice(nl)}`;
}

export function decryptLegacyPem(
  ciphertext: Uint8Array,
  cipherName: string,
  iv: Uint8Array,
  passphrase: Uint8Array,
): Uint8Array {
  if (ciphertext.byteLength > MAX_ENC_DER_BYTES) throw decodeError();
  const spec = BY_KEY_CIPHER_NAME.get(cipherName.toLowerCase());
  if (!spec) throw decodeError();
  if (spec.kind === 'native-only') throw nativeOnlyError(spec.name);
  if (spec.kind !== 'cbc' || iv.byteLength !== 16) throw decodeError();
  const key = evpBytesToKeyMd5(passphrase, iv, spec.keyLength);
  return aesDecryptPkcs7('cbc', key, iv, ciphertext);
}
