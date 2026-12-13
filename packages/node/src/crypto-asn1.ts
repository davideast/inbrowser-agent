import { Buffer } from 'buffer';
import createShaHash from 'sha.js';
import { fault } from './protocol';

// ASN.1 DER, PEM, JWK, curve scalar multiplication (Ed25519, X25519, P-256,
// P-384, P-521, secp256k1), and ECDSA DER <-> IEEE P1363 signature conversion shared by
// KeyObject (crypto-keys.ts) and sign/verify (crypto-sign.ts).

export type AsymmetricKeyTypeName = 'rsa' | 'rsa-pss' | 'ec' | 'ed25519' | 'x25519' | 'dh';
export type EcCurveName = 'prime256v1' | 'secp256k1' | 'secp384r1' | 'secp521r1';
export type WebCryptoCurveName = 'P-256' | 'P-384' | 'P-521';

export interface RsaPssParams {
  hashAlgorithm: string;
  mgf1HashAlgorithm: string;
  saltLength: number;
}

export interface RsaPublicData {
  kind: 'rsa' | 'rsa-pss';
  n: bigint;
  e: bigint;
  pss?: RsaPssParams;
}

export interface RsaPrivateData extends RsaPublicData {
  d: bigint;
  p: bigint;
  q: bigint;
  dp: bigint;
  dq: bigint;
  qi: bigint;
}

export interface EcPublicData {
  kind: 'ec';
  namedCurve: EcCurveName;
  x: Uint8Array;
  y: Uint8Array;
  explicitParams?: boolean;
}

export interface EcPrivateData extends EcPublicData {
  d: Uint8Array;
}

export interface OkpPublicData {
  kind: 'ed25519' | 'x25519';
  x: Uint8Array;
}

export interface OkpPrivateData extends OkpPublicData {
  d: Uint8Array;
}

export interface DhPublicData {
  kind: 'dh';
  p: bigint;
  g: bigint;
  y: bigint;
}

export interface DhPrivateData extends DhPublicData {
  x: bigint;
}

export type ParsedPublicKey = RsaPublicData | EcPublicData | OkpPublicData | DhPublicData;
export type ParsedPrivateKey = RsaPrivateData | EcPrivateData | OkpPrivateData | DhPrivateData;

const OID_RSA_ENCRYPTION = '2a864886f70d010101';
const OID_RSASSA_PSS = '2a864886f70d01010a';
const OID_MGF1 = '2a864886f70d010108';
const OID_EC_PUBLIC_KEY = '2a8648ce3d0201';
const OID_P256 = '2a8648ce3d030107';
const OID_P384 = '2b81040022';
const OID_P521 = '2b81040023';
const OID_SECP256K1 = '2b8104000a';
const OID_ED25519 = '2b6570';
const OID_X25519 = '2b656e';
const OID_ED448 = '2b6571';
const OID_X448 = '2b656f';
const OID_DSA = '2a8648ce380401';
const OID_DH = '2a864886f70d010301';

const HASH_OIDS: Record<string, { oid: string; size: number }> = Object.assign(
  Object.create(null),
  {
    sha1: { oid: '2b0e03021a', size: 20 },
    sha224: { oid: '608648016503040204', size: 28 },
    sha256: { oid: '608648016503040201', size: 32 },
    sha384: { oid: '608648016503040202', size: 48 },
    sha512: { oid: '608648016503040203', size: 64 },
  },
) as Record<string, { oid: string; size: number }>;

const OID_TO_HASH: Record<string, string> = Object.assign(
  Object.create(null),
  Object.fromEntries(Object.entries(HASH_OIDS).map(([name, info]) => [info.oid, name])),
) as Record<string, string>;

const PSS_HASH_ALIASES: Record<string, string> = Object.assign(Object.create(null), {
  sha1: 'sha1',
  'sha-1': 'sha1',
  'ssl3-sha1': 'sha1',
  sha224: 'sha224',
  'sha-224': 'sha224',
  'sha2-224': 'sha224',
  sha256: 'sha256',
  'sha-256': 'sha256',
  'sha2-256': 'sha256',
  sha384: 'sha384',
  'sha-384': 'sha384',
  'sha2-384': 'sha384',
  sha512: 'sha512',
  'sha-512': 'sha512',
  'sha2-512': 'sha512',
}) as Record<string, string>;

export const MAX_RSA_MODULUS_BITS = 16384;
export const MAX_DH_KEY_BITS = 10000;

export const EC_CURVE_INFO: Record<
  EcCurveName,
  {
    oid: string;
    jwkCrv: WebCryptoCurveName | 'secp256k1';
    coordBytes: number;
    p: bigint;
    aIsZero?: boolean;
    b: bigint;
    gx: bigint;
    gy: bigint;
    n: bigint;
  }
> = {
  prime256v1: {
    oid: OID_P256,
    jwkCrv: 'P-256',
    coordBytes: 32,
    p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
    b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
    gx: 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
    gy: 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
    n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  },
  secp256k1: {
    oid: OID_SECP256K1,
    jwkCrv: 'secp256k1',
    coordBytes: 32,
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn,
    aIsZero: true,
    b: 7n,
    gx: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
    gy: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
    n: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  },
  secp384r1: {
    oid: OID_P384,
    jwkCrv: 'P-384',
    coordBytes: 48,
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn,
    b: 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn,
    gx: 0xaa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab7n,
    gy: 0x3617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5fn,
    n: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n,
  },
  secp521r1: {
    oid: OID_P521,
    jwkCrv: 'P-521',
    coordBytes: 66,
    p: (1n << 521n) - 1n,
    b: 0x0051953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34f1ef451fd46b503f00n,
    gx: 0x00c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66n,
    gy: 0x011839296a789a3bc0045c8a5fb42c7d1bd998f54449579b446817afbd17273e662c97ee72995ef42640c550b9013fad0761353c7086a272c24088be94769fd16650n,
    n: 0x01fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffa51868783bf2f966b7fcc0148f709a5d03bb5c9b8899c47aebb6fb71e91386409n,
  },
};

export function normalizeEcCurveName(name: string): EcCurveName | undefined {
  switch (name) {
    case 'prime256v1':
    case 'P-256':
      return 'prime256v1';
    case 'secp384r1':
    case 'P-384':
      return 'secp384r1';
    case 'secp521r1':
    case 'P-521':
      return 'secp521r1';
    case 'secp256k1':
      return 'secp256k1';
    default:
      return undefined;
  }
}

function curveFromOid(oidHex: string): EcCurveName {
  if (oidHex === OID_P256) return 'prime256v1';
  if (oidHex === OID_P384) return 'secp384r1';
  if (oidHex === OID_P521) return 'secp521r1';
  if (oidHex === OID_SECP256K1) return 'secp256k1';
  throw decodeError();
}

export function decodeError(): Error {
  return Object.assign(new Error('error:1E08010C:DECODER routines::unsupported'), {
    code: 'ERR_OSSL_UNSUPPORTED',
  });
}

export function invalidJwkError(kind?: 'RSA' | 'EC' | 'OKP' | 'secret'): TypeError {
  const msg = kind ? `Invalid JWK ${kind} key` : 'Invalid JWK data';
  return Object.assign(new TypeError(msg), { code: 'ERR_CRYPTO_INVALID_JWK' });
}

export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function fromBase64Url(text: string): Uint8Array {
  if (text.length === 0) return new Uint8Array(0);
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) throw invalidJwkError();
  const stripped = text.replace(/=+$/g, '');
  if (stripped.length % 4 === 1) throw invalidJwkError();
  const normalized = stripped.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Uint8Array.from(Buffer.from(padded, 'base64'));
}

export function bytesToBigInt(bytes: Uint8Array): bigint {
  if (bytes.byteLength > 32) {
    return BigInt(
      `0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')}`,
    );
  }
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8n) | BigInt(bytes[i]);
  }
  return value;
}

export function bigIntToUnsignedBytes(value: bigint, fixedLength?: number): Uint8Array {
  if (value < 0n) throw decodeError();
  if (fixedLength !== undefined) {
    const out = new Uint8Array(fixedLength);
    let rem = value;
    for (let i = fixedLength - 1; i >= 0; i--) {
      out[i] = Number(rem & 0xffn);
      rem >>= 8n;
    }
    if (rem > 0n) throw invalidJwkError();
    return out;
  }
  if (value === 0n) return Uint8Array.of(0);
  const bytes: number[] = [];
  let rem = value;
  while (rem > 0n) {
    bytes.push(Number(rem & 0xffn));
    rem >>= 8n;
  }
  bytes.reverse();
  return Uint8Array.from(bytes);
}

export function bitLengthBigInt(value: bigint): number {
  if (value <= 0n) return 0;
  const hex = value.toString(16);
  const first = Number.parseInt(hex[0]!, 16);
  const topBits = first >= 8 ? 4 : first >= 4 ? 3 : first >= 2 ? 2 : 1;
  return (hex.length - 1) * 4 + topBits;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

// --- Modular & elliptic-curve math for synchronous public-key derivation ---

function mod(a: bigint, p: bigint): bigint {
  const r = a % p;
  return r >= 0n ? r : r + p;
}

export function modPow(base: bigint, exp: bigint, p: bigint): bigint {
  if (p <= 0n || exp < 0n) throw new RangeError('Invalid modPow arguments');
  if (p === 1n) return 0n;
  let b = mod(base, p);
  if (exp === 0n) return 1n;
  if (b === 2n) {
    const bs = exp.toString(2);
    let r = 1n;
    for (let i = 0; i < bs.length; i++) {
      r = (r * r) % p;
      if (bs.charCodeAt(i) === 49) {
        r <<= 1n;
        if (r >= p) r -= p;
      }
    }
    return r;
  }
  let result = 1n;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % p;
    b = (b * b) % p;
    e >>= 1n;
  }
  return result;
}

function modInv(a: bigint, p: bigint): bigint {
  return modPow(a, p - 2n, p);
}

const P25519 = (1n << 255n) - 19n;
const ED_D = mod(-121665n * modInv(121666n, P25519), P25519);
const ED_BY = mod(4n * modInv(5n, P25519), P25519);
const ED_BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;

type EdPoint = [bigint, bigint, bigint, bigint];

function edAdd(first: EdPoint, second: EdPoint): EdPoint {
  const [x1, y1, z1, t1] = first;
  const [x2, y2, z2, t2] = second;
  const a = mod((y1 - x1) * (y2 - x2), P25519);
  const b = mod((y1 + x1) * (y2 + x2), P25519);
  const c = mod(2n * ED_D * t1 * t2, P25519);
  const d = mod(2n * z1 * z2, P25519);
  const e = mod(b - a, P25519);
  const f = mod(d - c, P25519);
  const g = mod(d + c, P25519);
  const h = mod(b + a, P25519);
  return [mod(e * f, P25519), mod(g * h, P25519), mod(f * g, P25519), mod(e * h, P25519)];
}

export function deriveEd25519PublicKey(seed: Uint8Array): Uint8Array {
  const digest = createShaHash('sha512')
    .update(Buffer.from(seed.buffer, seed.byteOffset, seed.byteLength))
    .digest();
  digest[0] &= 248;
  digest[31] &= 127;
  digest[31] |= 64;
  let scalar = 0n;
  for (let i = 0; i < 32; i++) scalar |= BigInt(digest[i]) << BigInt(8 * i);
  let acc: EdPoint = [0n, 1n, 1n, 0n];
  let cur: EdPoint = [ED_BX, ED_BY, 1n, mod(ED_BX * ED_BY, P25519)];
  while (scalar > 0n) {
    if (scalar & 1n) acc = edAdd(acc, cur);
    cur = edAdd(cur, cur);
    scalar >>= 1n;
  }
  const zInv = modInv(acc[2], P25519);
  const x = mod(acc[0] * zInv, P25519);
  const y = mod(acc[1] * zInv, P25519);
  const out = new Uint8Array(32);
  let rem = y;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }
  out[31] |= Number(x & 1n) << 7;
  return out;
}

export function deriveX25519PublicKey(seed: Uint8Array): Uint8Array {
  const clamped = Uint8Array.from(seed);
  clamped[0] &= 248;
  clamped[31] &= 127;
  clamped[31] |= 64;
  let scalar = 0n;
  for (let i = 0; i < 32; i++) scalar |= BigInt(clamped[i]) << BigInt(8 * i);
  const x1 = 9n;
  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0n;
  for (let bit = 254n; bit >= 0n; bit--) {
    const kt = (scalar >> bit) & 1n;
    swap ^= kt;
    if (swap) {
      [x2, x3] = [x3, x2];
      [z2, z3] = [z3, z2];
    }
    swap = kt;
    const a = mod(x2 + z2, P25519);
    const aa = mod(a * a, P25519);
    const b = mod(x2 - z2, P25519);
    const bb = mod(b * b, P25519);
    const e = mod(aa - bb, P25519);
    const c = mod(x3 + z3, P25519);
    const d = mod(x3 - z3, P25519);
    const da = mod(d * a, P25519);
    const cb = mod(c * b, P25519);
    x3 = mod((da + cb) * (da + cb), P25519);
    z3 = mod(x1 * mod((da - cb) * (da - cb), P25519), P25519);
    x2 = mod(aa * bb, P25519);
    z2 = mod(e * mod(aa + 121665n * e, P25519), P25519);
  }
  if (swap) {
    [x2, x3] = [x3, x2];
    [z2, z3] = [z3, z2];
  }
  const u = mod(x2 * modInv(z2, P25519), P25519);
  const out = new Uint8Array(32);
  let rem = u;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }
  return out;
}

type JPoint = [bigint, bigint, bigint];

function jDouble(pt: JPoint, p: bigint, aIsZero: boolean): JPoint {
  const [X1, Y1, Z1] = pt;
  if (Z1 === 0n || Y1 === 0n) return [0n, 1n, 0n];
  const Y1Sq = mod(Y1 * Y1, p);
  const S = mod(4n * X1 * Y1Sq, p);
  let M: bigint;
  if (aIsZero) {
    M = mod(3n * mod(X1 * X1, p), p);
  } else {
    const Z1Sq = mod(Z1 * Z1, p);
    M = mod(3n * mod(X1 - Z1Sq, p) * mod(X1 + Z1Sq, p), p);
  }
  const X3 = mod(M * M - 2n * S, p);
  const Y3 = mod(M * (S - X3) - 8n * mod(Y1Sq * Y1Sq, p), p);
  const Z3 = mod(2n * Y1 * Z1, p);
  return [X3, Y3, Z3];
}

function jAdd(first: JPoint, second: JPoint, p: bigint, aIsZero: boolean): JPoint {
  const [X1, Y1, Z1] = first;
  const [X2, Y2, Z2] = second;
  if (Z1 === 0n) return second;
  if (Z2 === 0n) return first;
  const Z1Z1 = mod(Z1 * Z1, p);
  const Z2Z2 = mod(Z2 * Z2, p);
  const U1 = mod(X1 * Z2Z2, p);
  const U2 = mod(X2 * Z1Z1, p);
  const S1 = mod(Y1 * mod(Z2 * Z2Z2, p), p);
  const S2 = mod(Y2 * mod(Z1 * Z1Z1, p), p);
  if (U1 === U2) return S1 === S2 ? jDouble(first, p, aIsZero) : [0n, 1n, 0n];
  const H = mod(U2 - U1, p);
  const I = mod(4n * H * H, p);
  const J = mod(H * I, p);
  const r = mod(2n * (S2 - S1), p);
  const V = mod(U1 * I, p);
  const X3 = mod(r * r - J - 2n * V, p);
  const Y3 = mod(r * (V - X3) - 2n * S1 * J, p);
  const Z3 = mod(mod((Z1 + Z2) * (Z1 + Z2) - Z1Z1 - Z2Z2, p) * H, p);
  return [X3, Y3, Z3];
}

export function deriveEcPublicCoords(
  curve: EcCurveName,
  dBytes: Uint8Array,
): { x: Uint8Array; y: Uint8Array } {
  const info = EC_CURVE_INFO[curve];
  const aIsZero = info.aIsZero === true;
  let scalar = bytesToBigInt(dBytes);
  if (scalar <= 0n || scalar >= info.n) throw decodeError();
  let acc: JPoint = [0n, 1n, 0n];
  let cur: JPoint = [info.gx, info.gy, 1n];
  while (scalar > 0n) {
    if (scalar & 1n) acc = jAdd(acc, cur, info.p, aIsZero);
    cur = jDouble(cur, info.p, aIsZero);
    scalar >>= 1n;
  }
  if (acc[2] === 0n) throw decodeError();
  const zInv = modInv(acc[2], info.p);
  const zInv2 = mod(zInv * zInv, info.p);
  const zInv3 = mod(zInv2 * zInv, info.p);
  return {
    x: bigIntToUnsignedBytes(mod(acc[0] * zInv2, info.p), info.coordBytes),
    y: bigIntToUnsignedBytes(mod(acc[1] * zInv3, info.p), info.coordBytes),
  };
}

function ecRhs(x: bigint, info: (typeof EC_CURVE_INFO)[EcCurveName]): bigint {
  const x3 = mod(x * x, info.p) * x;
  return mod(info.aIsZero ? x3 + info.b : x3 - 3n * x + info.b, info.p);
}

export function isValidEcPoint(
  curve: EcCurveName,
  xBytes: Uint8Array,
  yBytes: Uint8Array,
): boolean {
  const info = EC_CURVE_INFO[curve];
  if (xBytes.byteLength !== info.coordBytes || yBytes.byteLength !== info.coordBytes) return false;
  const x = bytesToBigInt(xBytes);
  const y = bytesToBigInt(yBytes);
  if (x >= info.p || y >= info.p) return false;
  const lhs = mod(y * y, info.p);
  return lhs === ecRhs(x, info);
}

/**
 * Decodes an X9.62 uncompressed (`0x04 || x || y`), compressed (`0x02`/`0x03 || x`),
 * or (when `allowHybrid` is true, as in ASN.1 SPKI/SEC1 DER) hybrid (`0x06`/`0x07 || x || y`)
 * EC point on supported prime curves (all satisfying `p === 3 mod 4`) and validates
 * curve membership and parity.
 */
export function decodeEcPoint(
  curve: EcCurveName,
  pointBytes: Uint8Array,
  allowHybrid = true,
): { x: Uint8Array; y: Uint8Array } {
  const info = EC_CURVE_INFO[curve];
  const len = info.coordBytes;
  if (pointBytes.byteLength === 1 + 2 * len) {
    const prefix = pointBytes[0];
    if (prefix === 0x04 || (allowHybrid && (prefix === 0x06 || prefix === 0x07))) {
      const x = Uint8Array.from(pointBytes.subarray(1, 1 + len));
      const y = Uint8Array.from(pointBytes.subarray(1 + len));
      if (!isValidEcPoint(curve, x, y)) throw decodeError();
      if (prefix === 0x06 || prefix === 0x07) {
        const expectedParity = prefix === 0x07 ? 1 : 0;
        if ((y[y.byteLength - 1] & 1) !== expectedParity) throw decodeError();
      }
      return { x, y };
    }
  }
  if (pointBytes.byteLength === 1 + len && (pointBytes[0] === 0x02 || pointBytes[0] === 0x03)) {
    const xBytes = Uint8Array.from(pointBytes.subarray(1));
    const x = bytesToBigInt(xBytes);
    if (x >= info.p) throw decodeError();
    const rhs = ecRhs(x, info);
    let y = modPow(rhs, (info.p + 1n) >> 2n, info.p);
    if (mod(y * y, info.p) !== rhs) throw decodeError();
    const yParity = BigInt(pointBytes[0] & 1);
    if ((y & 1n) !== yParity) y = y === 0n ? 0n : info.p - y;
    if ((y & 1n) !== yParity) throw decodeError();
    let yBytes: Uint8Array;
    try {
      yBytes = bigIntToUnsignedBytes(y, len);
    } catch {
      throw decodeError();
    }
    if (!isValidEcPoint(curve, xBytes, yBytes)) throw decodeError();
    return { x: xBytes, y: yBytes };
  }
  throw decodeError();
}

// --- ASN.1 DER encoder & decoder ---

function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  if (length <= 0xff) return Uint8Array.of(0x81, length);
  if (length <= 0xffff) return Uint8Array.of(0x82, (length >> 8) & 0xff, length & 0xff);
  if (length <= 0xffffff) {
    return Uint8Array.of(0x83, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff);
  }
  return Uint8Array.of(
    0x84,
    (length >>> 24) & 0xff,
    (length >> 16) & 0xff,
    (length >> 8) & 0xff,
    length & 0xff,
  );
}

function derTlv(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.of(tag), derLength(content.byteLength), content);
}

function derSequence(...items: Uint8Array[]): Uint8Array {
  return derTlv(0x30, concatBytes(...items));
}

function derIntegerBigInt(value: bigint): Uint8Array {
  const raw = bigIntToUnsignedBytes(value);
  const body = raw[0] & 0x80 ? concatBytes(Uint8Array.of(0x00), raw) : raw;
  return derTlv(0x02, body);
}

function derOctetString(bytes: Uint8Array): Uint8Array {
  return derTlv(0x04, bytes);
}

function derBitString(bytes: Uint8Array): Uint8Array {
  return derTlv(0x03, concatBytes(Uint8Array.of(0x00), bytes));
}

function derNull(): Uint8Array {
  return Uint8Array.of(0x05, 0x00);
}

function derOid(hexBody: string): Uint8Array {
  return derTlv(0x06, Uint8Array.from(Buffer.from(hexBody, 'hex')));
}

function derExplicit(tagNumber: number, inner: Uint8Array): Uint8Array {
  return derTlv(0xa0 | tagNumber, inner);
}

export interface TlvNode {
  tag: number;
  content: Uint8Array;
  next: number;
}

export function readTlv(buf: Uint8Array, offset: number): TlvNode {
  if (offset < 0 || offset >= buf.byteLength || offset + 2 > buf.byteLength) throw decodeError();
  const tag = buf[offset];
  // None of our schemas use multi-byte tags; reject to prevent mis-framing.
  if ((tag & 0x1f) === 0x1f) throw decodeError();
  const firstLen = buf[offset + 1];
  let headerEnd = offset + 2;
  let length = 0;
  if ((firstLen & 0x80) === 0) {
    length = firstLen;
  } else {
    const count = firstLen & 0x7f;
    // Canonical DER (ITU-T X.690 §10.1) forbids indefinite lengths and leading zero length octets.
    if (count === 0 || count > 4 || headerEnd + count > buf.byteLength || buf[headerEnd] === 0) {
      throw decodeError();
    }
    for (let i = 0; i < count; i++) {
      length = length * 256 + buf[headerEnd + i];
    }
    if (length < 0x80) throw decodeError();
    headerEnd += count;
  }
  const end = headerEnd + length;
  if (!Number.isSafeInteger(end) || end > buf.byteLength) throw decodeError();
  return { tag, content: buf.subarray(headerEnd, end), next: end };
}

export function readExactTlv(buf: Uint8Array, expectedTag?: number): TlvNode {
  const node = readTlv(buf, 0);
  if (node.next !== buf.byteLength) throw decodeError();
  if (expectedTag !== undefined && node.tag !== expectedTag) throw decodeError();
  return node;
}

export function readChildren(content: Uint8Array): TlvNode[] {
  const out: TlvNode[] = [];
  let cursor = 0;
  while (cursor < content.byteLength) {
    const child = readTlv(content, cursor);
    out.push(child);
    cursor = child.next;
  }
  return out;
}

export function readUnsignedInteger(node: TlvNode): bigint {
  if (node.tag !== 0x02 || node.content.byteLength === 0) throw decodeError();
  if (node.content[0] & 0x80) throw decodeError();
  if (node.content.byteLength > 1 && node.content[0] === 0 && (node.content[1] & 0x80) === 0) {
    throw decodeError();
  }
  return bytesToBigInt(node.content);
}

export function readBitStringBytes(node: TlvNode): Uint8Array {
  if (node.tag !== 0x03 || node.content.byteLength < 1 || node.content[0] !== 0x00) {
    throw decodeError();
  }
  return node.content.subarray(1);
}

export function oidHex(node: TlvNode): string {
  const c = node.content;
  if (node.tag !== 0x06 || c.byteLength === 0 || (c[c.byteLength - 1] & 0x80) !== 0) {
    throw decodeError();
  }
  let atStart = true;
  for (let i = 0; i < c.byteLength; i++) {
    if (atStart && c[i] === 0x80) throw decodeError();
    atStart = (c[i] & 0x80) === 0;
  }
  return Buffer.from(c.buffer, c.byteOffset, c.byteLength).toString('hex');
}

// --- PEM framing ---

export function wrapPem(label: string, der: Uint8Array): string {
  const b64 = Buffer.from(der.buffer, der.byteOffset, der.byteLength).toString('base64');
  const lines: string[] = [`-----BEGIN ${label}-----`];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  lines.push(`-----END ${label}-----`, '');
  return lines.join('\n');
}

const PEM_BEGIN_RE = /^-----BEGIN ([A-Z0-9 ]+)-----[ \t]*\r?$/gm;

export interface UnwrappedPem {
  label: string;
  der: Uint8Array;
  legacyCipher?: string;
  legacyIv?: Uint8Array;
}

const LEGACY_ENC_HEADER_RE =
  /^\r?\nProc-Type:[ \t]*4,[ \t]*ENCRYPTED[ \t]*\r?\nDEK-Info:[ \t]*([A-Za-z0-9-]+),([0-9A-Fa-f]+)[ \t]*\r?\n[ \t]*\r?\n/;

/**
 * Decodes the first well-formed PEM block matching `allowedLabels` (or any
 * label when omitted), skipping unrecognised preceding blocks in bundles.
 * Legacy RFC 1421 `Proc-Type: 4,ENCRYPTED` headers on RSA/EC private keys and
 * `ENCRYPTED PRIVATE KEY` wrappers are returned unencrypted-in-transport for
 * the caller to decrypt.
 */
export function unwrapPem(pemText: string, allowedLabels?: ReadonlySet<string>): UnwrappedPem {
  PEM_BEGIN_RE.lastIndex = 0;
  let m: RegExpExecArray | null = PEM_BEGIN_RE.exec(pemText);
  while (m !== null) {
    const label = m[1]!;
    const bodyStart = m.index + m[0].length;
    const endMarker = `-----END ${label}-----`;
    // Find end marker at start of line; bound search to this block's region so many unterminated BEGINs stay O(n).
    const nextBegin = pemText.indexOf('\n-----BEGIN ', bodyStart);
    const region =
      nextBegin === -1 ? pemText.slice(bodyStart) : pemText.slice(bodyStart, nextBegin + 1);
    let endIdx = -1;
    let scan = 0;
    while (scan < region.length) {
      const hit = region.indexOf(endMarker, scan);
      if (hit === -1) break;
      if (hit > 0 && region.charCodeAt(hit - 1) === 10) {
        let tail = hit + endMarker.length;
        while (tail < region.length && (region[tail] === ' ' || region[tail] === '\t')) tail++;
        if (tail === region.length || region[tail] === '\r' || region[tail] === '\n') {
          endIdx = bodyStart + hit;
          break;
        }
      }
      scan = hit + 1;
    }
    if (endIdx === -1) {
      if (nextBegin === -1) break;
      PEM_BEGIN_RE.lastIndex = nextBegin + 1;
      m = PEM_BEGIN_RE.exec(pemText);
      continue;
    }
    const allowed = allowedLabels === undefined || allowedLabels.has(label);
    if (allowed) {
      let rawBody = pemText.slice(bodyStart, endIdx);
      let legacyCipher: string | undefined;
      let legacyIv: Uint8Array | undefined;
      if (
        (label === 'RSA PRIVATE KEY' || label === 'EC PRIVATE KEY') &&
        rawBody.includes('Proc-Type:')
      ) {
        const hdr = LEGACY_ENC_HEADER_RE.exec(rawBody);
        if (!hdr || hdr[2]!.length % 2 !== 0) throw decodeError();
        legacyCipher = hdr[1]!;
        legacyIv = Uint8Array.from(Buffer.from(hdr[2]!, 'hex'));
        rawBody = rawBody.slice(hdr[0].length);
      }
      const body = rawBody.replace(/[\r\n \t]+/g, '');
      if (body.length > 0 && body.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
        return { label, der: Uint8Array.from(Buffer.from(body, 'base64')), legacyCipher, legacyIv };
      }
      // Also tolerate unpadded valid base64 not mod-4 == 1.
      if (
        body.length > 0 &&
        body.length % 4 !== 1 &&
        !body.includes('=') &&
        /^[A-Za-z0-9+/]+$/.test(body)
      ) {
        return { label, der: Uint8Array.from(Buffer.from(body, 'base64')), legacyCipher, legacyIv };
      }
      throw decodeError();
    }
    PEM_BEGIN_RE.lastIndex = endIdx + endMarker.length;
    m = PEM_BEGIN_RE.exec(pemText);
  }
  throw decodeError();
}

/** Lightweight SPKI extractor from certificate DER for public-key imports. */
export function extractSpkiFromCertDer(der: Uint8Array, allowTrailing = false): Uint8Array {
  const outer = allowTrailing ? readTlv(der, 0) : readExactTlv(der, 0x30);
  if (outer.tag !== 0x30) throw decodeError();
  const top = readChildren(outer.content);
  if (top.length !== 3 || top[0].tag !== 0x30 || top[1].tag !== 0x30 || top[2].tag !== 0x03) {
    throw decodeError();
  }
  const tbs = top[0].content;
  let cursor = 0;
  let idx = 0;
  let spkiIdx = 5;
  while (cursor < tbs.byteLength) {
    const start = cursor;
    const child = readTlv(tbs, cursor);
    if (idx === 0 && child.tag === 0xa0) spkiIdx = 6;
    if (idx === spkiIdx) {
      if (child.tag !== 0x30) throw decodeError();
      return tbs.subarray(start, child.next);
    }
    cursor = child.next;
    idx++;
  }
  throw decodeError();
}

// --- RSA-PSS AlgorithmIdentifier codec ---

function encodeRsaPssAlgorithmIdentifier(pss: RsaPssParams | undefined): Uint8Array {
  if (pss === undefined) {
    return derSequence(derOid(OID_RSASSA_PSS));
  }
  const hashInfo = HASH_OIDS[pss.hashAlgorithm];
  const mgf1Info = HASH_OIDS[pss.mgf1HashAlgorithm];
  if (!hashInfo || !mgf1Info) {
    throw fault(
      'ENOSYS',
      `RSA-PSS digest ${pss.hashAlgorithm}/${pss.mgf1HashAlgorithm} is unsupported`,
    );
  }
  const parts: Uint8Array[] = [];
  if (pss.hashAlgorithm !== 'sha1') {
    parts.push(derExplicit(0, derSequence(derOid(hashInfo.oid), derNull())));
  }
  if (pss.mgf1HashAlgorithm !== 'sha1') {
    parts.push(
      derExplicit(1, derSequence(derOid(OID_MGF1), derSequence(derOid(mgf1Info.oid), derNull()))),
    );
  }
  if (pss.saltLength !== 20) {
    parts.push(derExplicit(2, derIntegerBigInt(BigInt(pss.saltLength))));
  }
  return derSequence(derOid(OID_RSASSA_PSS), derSequence(...parts));
}

function hasNullOrMissingParam(items: TlvNode[]): boolean {
  return (
    items.length === 1 ||
    (items.length === 2 && items[1].tag === 0x05 && items[1].content.byteLength === 0)
  );
}

function decodeRsaPssParams(algChildren: TlvNode[]): RsaPssParams | undefined {
  if (algChildren.length > 2) throw decodeError();
  if (algChildren.length < 2) return undefined;
  const paramNode = algChildren[1];
  if (paramNode.tag !== 0x30) throw decodeError();
  let hashAlgorithm = 'sha1';
  let mgf1HashAlgorithm = 'sha1';
  let saltLength = 20;
  let lastTag = -1;
  for (const field of readChildren(paramNode.content)) {
    if (field.tag < 0xa0 || field.tag > 0xa3 || field.tag <= lastTag) throw decodeError();
    lastTag = field.tag;
    if (field.tag === 0xa0) {
      const hashSeq = readExactTlv(field.content, 0x30);
      const items = readChildren(hashSeq.content);
      if (!hasNullOrMissingParam(items)) throw decodeError();
      const name = OID_TO_HASH[oidHex(items[0])];
      if (!name) throw fault('ENOSYS', 'Unsupported RSA-PSS hash OID');
      hashAlgorithm = name;
    } else if (field.tag === 0xa1) {
      const mgfSeq = readExactTlv(field.content, 0x30);
      const items = readChildren(mgfSeq.content);
      if (items.length !== 2 || oidHex(items[0]) !== OID_MGF1 || items[1].tag !== 0x30) {
        throw decodeError();
      }
      const inner = readChildren(items[1].content);
      if (!hasNullOrMissingParam(inner)) throw decodeError();
      const name = OID_TO_HASH[oidHex(inner[0])];
      if (!name) throw fault('ENOSYS', 'Unsupported RSA-PSS MGF1 hash OID');
      mgf1HashAlgorithm = name;
    } else if (field.tag === 0xa2) {
      const saltInt = readExactTlv(field.content, 0x02);
      const big = readUnsignedInteger(saltInt);
      if (big > 0x7fffffffn) throw decodeError();
      saltLength = Number(big);
    } else {
      const tr = readExactTlv(field.content, 0x02);
      if (readUnsignedInteger(tr) !== 1n) throw decodeError();
    }
  }
  return { hashAlgorithm, mgf1HashAlgorithm, saltLength };
}

export function resolveRsaPssKeygenParams(options: {
  hashAlgorithm?: string;
  mgf1HashAlgorithm?: string;
  saltLength?: number;
}): RsaPssParams | undefined {
  const { hashAlgorithm, mgf1HashAlgorithm, saltLength } = options;
  if (hashAlgorithm === undefined && mgf1HashAlgorithm === undefined && saltLength === undefined) {
    return undefined;
  }
  const hashName = PSS_HASH_ALIASES[(hashAlgorithm ?? 'sha1').toLowerCase()];
  const hashInfo = hashName ? HASH_OIDS[hashName] : undefined;
  if (!hashName || !hashInfo) {
    throw Object.assign(new TypeError(`Invalid digest: ${hashAlgorithm}`), {
      code: 'ERR_CRYPTO_INVALID_DIGEST',
    });
  }
  const mgf1Name = PSS_HASH_ALIASES[(mgf1HashAlgorithm ?? hashName).toLowerCase()];
  if (!mgf1Name || !HASH_OIDS[mgf1Name]) {
    throw Object.assign(new TypeError(`Invalid MGF1 digest: ${mgf1HashAlgorithm}`), {
      code: 'ERR_CRYPTO_INVALID_DIGEST',
    });
  }
  return {
    hashAlgorithm: hashName,
    mgf1HashAlgorithm: mgf1Name,
    saltLength: saltLength ?? hashInfo.size,
  };
}

// --- Key encoding (Public & Private -> DER) ---

const OID_PRIME_FIELD = '2a8648ce3d0101';
const EC_SEEDS: Partial<Record<EcCurveName, string>> = {
  prime256v1: 'c49d360886e704936a6678e1139d26b7819f7e90',
  secp384r1: 'a335926aa319a27a1d00896a6773a4827acdac73',
  secp521r1: 'd09e8800291cb85396cc6717393284aaa0da64ba',
};

function encodeEcParams(curve: EcCurveName, explicit: boolean): Uint8Array {
  const info = EC_CURVE_INFO[curve];
  if (!explicit) return derOid(info.oid);
  const a = info.aIsZero ? 0n : info.p - 3n;
  const seed = EC_SEEDS[curve];
  const curveItems = [
    derOctetString(bigIntToUnsignedBytes(a, info.coordBytes)),
    derOctetString(bigIntToUnsignedBytes(info.b, info.coordBytes)),
  ];
  if (seed !== undefined) curveItems.push(derBitString(Uint8Array.from(Buffer.from(seed, 'hex'))));
  const base = concatBytes(
    Uint8Array.of(0x04),
    bigIntToUnsignedBytes(info.gx, info.coordBytes),
    bigIntToUnsignedBytes(info.gy, info.coordBytes),
  );
  return derSequence(
    derIntegerBigInt(1n),
    derSequence(derOid(OID_PRIME_FIELD), derIntegerBigInt(info.p)),
    derSequence(...curveItems),
    derOctetString(base),
    derIntegerBigInt(info.n),
    derIntegerBigInt(1n),
  );
}

function decodeEcParams(node: TlvNode): { namedCurve: EcCurveName; explicitParams?: boolean } {
  if (node.tag === 0x06) return { namedCurve: curveFromOid(oidHex(node)) };
  if (node.tag !== 0x30) throw decodeError();
  const kids = readChildren(node.content);
  if (kids.length < 5 || kids.length > 6) throw decodeError();
  if (kids[0].content.byteLength > 2 || readUnsignedInteger(kids[0]) !== 1n) throw decodeError();
  if (kids[1].tag !== 0x30 || kids[2].tag !== 0x30 || kids[3].tag !== 0x04) throw decodeError();
  const field = readChildren(kids[1].content);
  if (field.length !== 2 || oidHex(field[0]) !== OID_PRIME_FIELD) {
    throw fault('ENOSYS', 'Non-prime or malformed explicit EC parameters are not supported');
  }
  if (field[1].content.byteLength > 132 || kids[4].content.byteLength > 132) {
    throw fault('ENOSYS', 'Unsupported explicit EC curve parameters');
  }
  const p = readUnsignedInteger(field[1]);
  let matched: EcCurveName | undefined;
  for (const name of Object.keys(EC_CURVE_INFO) as EcCurveName[]) {
    if (EC_CURVE_INFO[name].p === p) {
      matched = name;
      break;
    }
  }
  if (!matched) throw fault('ENOSYS', 'Unsupported explicit EC curve parameters');
  const info = EC_CURVE_INFO[matched];
  const curveKids = readChildren(kids[2].content);
  if (
    (curveKids.length !== 2 && curveKids.length !== 3) ||
    curveKids[0].tag !== 0x04 ||
    curveKids[1].tag !== 0x04 ||
    curveKids[0].content.byteLength !== info.coordBytes ||
    curveKids[1].content.byteLength !== info.coordBytes
  ) {
    throw decodeError();
  }
  const expectedA = info.aIsZero ? 0n : info.p - 3n;
  if (
    bytesToBigInt(curveKids[0].content) !== expectedA ||
    bytesToBigInt(curveKids[1].content) !== info.b
  ) {
    throw fault('ENOSYS', 'Unsupported explicit EC curve parameters');
  }
  if (curveKids.length === 3) {
    const seedBytes = readBitStringBytes(curveKids[2]);
    const expectedSeed = EC_SEEDS[matched];
    if (!expectedSeed || Buffer.from(seedBytes).toString('hex') !== expectedSeed) {
      throw decodeError();
    }
  }
  const basePt = decodeEcPoint(matched, kids[3].content);
  if (bytesToBigInt(basePt.x) !== info.gx || bytesToBigInt(basePt.y) !== info.gy) {
    throw fault('ENOSYS', 'Unsupported explicit EC curve parameters');
  }
  if (readUnsignedInteger(kids[4]) !== info.n) {
    throw fault('ENOSYS', 'Unsupported explicit EC curve parameters');
  }
  if (
    kids.length === 6 &&
    (kids[5].content.byteLength > 2 || readUnsignedInteger(kids[5]) !== 1n)
  ) {
    throw decodeError();
  }
  return { namedCurve: matched, explicitParams: true };
}

export function encodePublicKeyDer(
  data: ParsedPublicKey,
  encodingType: 'spki' | 'pkcs1',
  honorExplicit = false,
): Buffer {
  if (encodingType === 'pkcs1') {
    if (data.kind !== 'rsa') throw decodeError();
    return Buffer.from(derSequence(derIntegerBigInt(data.n), derIntegerBigInt(data.e)));
  }
  switch (data.kind) {
    case 'ec': {
      const uncompressed = concatBytes(Uint8Array.of(0x04), data.x, data.y);
      return Buffer.from(
        derSequence(
          derSequence(
            derOid(OID_EC_PUBLIC_KEY),
            encodeEcParams(data.namedCurve, honorExplicit && data.explicitParams === true),
          ),
          derBitString(uncompressed),
        ),
      );
    }
    case 'ed25519':
    case 'x25519': {
      const oid = data.kind === 'ed25519' ? OID_ED25519 : OID_X25519;
      return Buffer.from(derSequence(derSequence(derOid(oid)), derBitString(data.x)));
    }
    case 'dh': {
      const params = derSequence(derIntegerBigInt(data.p), derIntegerBigInt(data.g));
      return Buffer.from(
        derSequence(derSequence(derOid(OID_DH), params), derBitString(derIntegerBigInt(data.y))),
      );
    }
    case 'rsa':
    case 'rsa-pss': {
      const pkcs1 = derSequence(derIntegerBigInt(data.n), derIntegerBigInt(data.e));
      const algId =
        data.kind === 'rsa'
          ? derSequence(derOid(OID_RSA_ENCRYPTION), derNull())
          : encodeRsaPssAlgorithmIdentifier(data.pss);
      return Buffer.from(derSequence(algId, derBitString(pkcs1)));
    }
  }
}

export function encodePrivateKeyDer(
  data: ParsedPrivateKey,
  encodingType: 'pkcs8' | 'pkcs1' | 'sec1',
  honorExplicit = false,
): Buffer {
  if (encodingType === 'pkcs1') {
    if (data.kind !== 'rsa') throw decodeError();
    return Buffer.from(
      derSequence(
        derIntegerBigInt(0n),
        derIntegerBigInt(data.n),
        derIntegerBigInt(data.e),
        derIntegerBigInt(data.d),
        derIntegerBigInt(data.p),
        derIntegerBigInt(data.q),
        derIntegerBigInt(data.dp),
        derIntegerBigInt(data.dq),
        derIntegerBigInt(data.qi),
      ),
    );
  }
  if (encodingType === 'sec1') {
    if (data.kind !== 'ec') throw decodeError();
    const uncompressed = concatBytes(Uint8Array.of(0x04), data.x, data.y);
    return Buffer.from(
      derSequence(
        derIntegerBigInt(1n),
        derOctetString(data.d),
        derExplicit(
          0,
          encodeEcParams(data.namedCurve, honorExplicit && data.explicitParams === true),
        ),
        derExplicit(1, derBitString(uncompressed)),
      ),
    );
  }
  switch (data.kind) {
    case 'ec': {
      const uncompressed = concatBytes(Uint8Array.of(0x04), data.x, data.y);
      const innerSec1 = derSequence(
        derIntegerBigInt(1n),
        derOctetString(data.d),
        derExplicit(1, derBitString(uncompressed)),
      );
      return Buffer.from(
        derSequence(
          derIntegerBigInt(0n),
          derSequence(
            derOid(OID_EC_PUBLIC_KEY),
            encodeEcParams(data.namedCurve, honorExplicit && data.explicitParams === true),
          ),
          derOctetString(innerSec1),
        ),
      );
    }
    case 'ed25519':
    case 'x25519': {
      const oid = data.kind === 'ed25519' ? OID_ED25519 : OID_X25519;
      return Buffer.from(
        derSequence(
          derIntegerBigInt(0n),
          derSequence(derOid(oid)),
          derOctetString(derOctetString(data.d)),
        ),
      );
    }
    case 'dh': {
      const params = derSequence(derIntegerBigInt(data.p), derIntegerBigInt(data.g));
      return Buffer.from(
        derSequence(
          derIntegerBigInt(0n),
          derSequence(derOid(OID_DH), params),
          derOctetString(derIntegerBigInt(data.x)),
        ),
      );
    }
    case 'rsa':
    case 'rsa-pss': {
      const pkcs1Priv = derSequence(
        derIntegerBigInt(0n),
        derIntegerBigInt(data.n),
        derIntegerBigInt(data.e),
        derIntegerBigInt(data.d),
        derIntegerBigInt(data.p),
        derIntegerBigInt(data.q),
        derIntegerBigInt(data.dp),
        derIntegerBigInt(data.dq),
        derIntegerBigInt(data.qi),
      );
      const algId =
        data.kind === 'rsa'
          ? derSequence(derOid(OID_RSA_ENCRYPTION), derNull())
          : encodeRsaPssAlgorithmIdentifier(data.pss);
      return Buffer.from(derSequence(derIntegerBigInt(0n), algId, derOctetString(pkcs1Priv)));
    }
  }
}

// --- Key decoding (DER -> ParsedPublicKey / ParsedPrivateKey) ---

export function validateRsaPublicBounds(n: bigint, e: bigint): boolean {
  if (n <= 1n || (n & 1n) === 0n) return false;
  if (e < 3n || (e & 1n) === 0n || e >= n) return false;
  const nBits = bitLengthBigInt(n);
  if (nBits > MAX_RSA_MODULUS_BITS) return false;
  if (nBits > 3072 && bitLengthBigInt(e) > 64) return false;
  return true;
}

export function validateRsaPrivateBounds(data: Omit<RsaPrivateData, 'kind' | 'pss'>): boolean {
  const { n, e, d, p, q, dp, dq, qi } = data;
  if (!validateRsaPublicBounds(n, e)) return false;
  if (d <= 1n || d >= n) return false;
  if (p <= 1n || q <= 1n || p === q || (p & 1n) === 0n || (q & 1n) === 0n) return false;
  if (bitLengthBigInt(p) + bitLengthBigInt(q) > MAX_RSA_MODULUS_BITS + 1) return false;
  if (p * q !== n) return false;
  const pm1 = p - 1n;
  const qm1 = q - 1n;
  if ((e * d) % pm1 !== 1n || (e * d) % qm1 !== 1n) return false;
  if (dp <= 0n || dp >= p || dp !== d % pm1) return false;
  if (dq <= 0n || dq >= q || dq !== d % qm1) return false;
  if (qi <= 0n || qi >= p || (qi * q) % p !== 1n) return false;
  return true;
}

function readBoundedUnsigned(node: TlvNode, maxBits: number): bigint {
  if (node.tag !== 0x02 || node.content.byteLength > (maxBits >>> 3) + 2) throw decodeError();
  const v = readUnsignedInteger(node);
  if (bitLengthBigInt(v) > maxBits) throw decodeError();
  return v;
}

function parseRsaPkcs1Public(
  der: Uint8Array,
  kind: 'rsa' | 'rsa-pss',
  pss?: RsaPssParams,
): RsaPublicData {
  const seq = readExactTlv(der, 0x30);
  const items = readChildren(seq.content);
  if (items.length !== 2) throw decodeError();
  const n = readBoundedUnsigned(items[0], MAX_RSA_MODULUS_BITS);
  const e = readBoundedUnsigned(items[1], MAX_RSA_MODULUS_BITS);
  if (!validateRsaPublicBounds(n, e)) throw decodeError();
  return { kind, n, e, pss };
}

function parseRsaPkcs1Private(
  der: Uint8Array,
  kind: 'rsa' | 'rsa-pss',
  pss?: RsaPssParams,
): RsaPrivateData {
  const seq = readExactTlv(der, 0x30);
  const items = readChildren(seq.content);
  if (items.length !== 9) throw decodeError();
  const version = readUnsignedInteger(items[0]);
  if (version !== 0n) throw decodeError();
  const out: RsaPrivateData = {
    kind,
    n: readBoundedUnsigned(items[1], MAX_RSA_MODULUS_BITS),
    e: readBoundedUnsigned(items[2], MAX_RSA_MODULUS_BITS),
    d: readBoundedUnsigned(items[3], MAX_RSA_MODULUS_BITS),
    p: readBoundedUnsigned(items[4], MAX_RSA_MODULUS_BITS),
    q: readBoundedUnsigned(items[5], MAX_RSA_MODULUS_BITS),
    dp: readBoundedUnsigned(items[6], MAX_RSA_MODULUS_BITS),
    dq: readBoundedUnsigned(items[7], MAX_RSA_MODULUS_BITS),
    qi: readBoundedUnsigned(items[8], MAX_RSA_MODULUS_BITS),
    pss,
  };
  if (!validateRsaPrivateBounds(out)) throw decodeError();
  return out;
}

export function decodeSpkiDer(der: Uint8Array): ParsedPublicKey {
  const outer = readExactTlv(der, 0x30);
  const top = readChildren(outer.content);
  if (top.length !== 2 || top[0].tag !== 0x30) throw decodeError();
  const algItems = readChildren(top[0].content);
  if (algItems.length < 1) throw decodeError();
  const algOid = oidHex(algItems[0]);
  const pubBytes = readBitStringBytes(top[1]);

  if (algOid === OID_ED448 || algOid === OID_X448 || algOid === OID_DSA) {
    throw fault('ENOSYS', 'Asymmetric key algorithm is not supported in WebCrypto');
  }
  if (algOid === OID_DH) {
    if (algItems.length !== 2 || algItems[1].tag !== 0x30) throw decodeError();
    const dhParams = readChildren(algItems[1].content);
    if (dhParams.length < 2 || dhParams.length > 3) throw decodeError();
    const p = readBoundedUnsigned(dhParams[0], MAX_DH_KEY_BITS);
    const g = readBoundedUnsigned(dhParams[1], MAX_DH_KEY_BITS);
    if (dhParams.length === 3) readBoundedUnsigned(dhParams[2], 32);
    const yNode = readExactTlv(pubBytes, 0x02);
    const y = readBoundedUnsigned(yNode, MAX_DH_KEY_BITS);
    if (p <= 4n || g <= 1n || g >= p - 1n || y <= 1n || y >= p - 1n) throw decodeError();
    return { kind: 'dh', p, g, y };
  }
  if (algOid === OID_RSA_ENCRYPTION) {
    if (!hasNullOrMissingParam(algItems)) throw decodeError();
    return parseRsaPkcs1Public(pubBytes, 'rsa');
  }
  if (algOid === OID_RSASSA_PSS) {
    return parseRsaPkcs1Public(pubBytes, 'rsa-pss', decodeRsaPssParams(algItems));
  }
  if (algOid === OID_EC_PUBLIC_KEY) {
    if (algItems.length !== 2) throw decodeError();
    const { namedCurve, explicitParams } = decodeEcParams(algItems[1]);
    const { x, y } = decodeEcPoint(namedCurve, pubBytes);
    return explicitParams
      ? { kind: 'ec', namedCurve, x, y, explicitParams }
      : { kind: 'ec', namedCurve, x, y };
  }
  if (algOid === OID_ED25519 || algOid === OID_X25519) {
    if (algItems.length !== 1 || pubBytes.byteLength !== 32) throw decodeError();
    return { kind: algOid === OID_ED25519 ? 'ed25519' : 'x25519', x: Uint8Array.from(pubBytes) };
  }
  throw decodeError();
}

function decodeSec1Der(
  der: Uint8Array,
  explicitCurve?: EcCurveName,
  outerExplicit?: boolean,
): EcPrivateData {
  const outer = readExactTlv(der, 0x30);
  const items = readChildren(outer.content);
  if (items.length < 2 || items.length > 4) throw decodeError();
  if (readUnsignedInteger(items[0]) !== 1n || items[1].tag !== 0x04) throw decodeError();
  const rawD = items[1].content;
  let curve = explicitCurve;
  let explicitParams = outerExplicit;
  let pubBits: Uint8Array | undefined;
  let lastTag = -1;
  for (let i = 2; i < items.length; i++) {
    const t = items[i].tag;
    if ((t !== 0xa0 && t !== 0xa1) || t <= lastTag) throw decodeError();
    lastTag = t;
    if (t === 0xa0) {
      const inner = decodeEcParams(readExactTlv(items[i].content));
      if (explicitCurve !== undefined && inner.namedCurve !== explicitCurve) throw decodeError();
      curve = inner.namedCurve;
      if (explicitCurve === undefined) explicitParams = inner.explicitParams;
    } else {
      const bsNode = readExactTlv(items[i].content, 0x03);
      pubBits = readBitStringBytes(bsNode);
    }
  }
  if (!curve) throw decodeError();
  const info = EC_CURVE_INFO[curve];
  const coordLen = info.coordBytes;
  if (rawD.byteLength === 0 || rawD.byteLength > coordLen) throw decodeError();
  const d =
    rawD.byteLength === coordLen
      ? Uint8Array.from(rawD)
      : bigIntToUnsignedBytes(bytesToBigInt(rawD), coordLen);
  const derived = deriveEcPublicCoords(curve, d);
  if (pubBits !== undefined) {
    const parsed = decodeEcPoint(curve, pubBits);
    if (!bytesEqual(parsed.x, derived.x) || !bytesEqual(parsed.y, derived.y)) throw decodeError();
  }
  return explicitParams
    ? { kind: 'ec', namedCurve: curve, d, x: derived.x, y: derived.y, explicitParams }
    : { kind: 'ec', namedCurve: curve, d, x: derived.x, y: derived.y };
}

export function decodePkcs8Der(der: Uint8Array): ParsedPrivateKey {
  const outer = readExactTlv(der, 0x30);
  const top = readChildren(outer.content);
  if (top.length < 3 || top.length > 5 || top[1].tag !== 0x30 || top[2].tag !== 0x04) {
    throw decodeError();
  }
  const version = readUnsignedInteger(top[0]);
  if (version !== 0n && version !== 1n) throw decodeError();
  let extraPubKey: Uint8Array | undefined;
  let lastExtra = -1;
  for (let i = 3; i < top.length; i++) {
    const t = top[i].tag;
    if (t === 0xa0 && lastExtra < 0xa0) {
      lastExtra = 0xa0;
    } else if (t === 0x81 && version === 1n && lastExtra < 0xa1) {
      lastExtra = 0xa1;
      if (top[i].content.byteLength < 1 || top[i].content[0] !== 0) throw decodeError();
      extraPubKey = top[i].content.subarray(1);
    } else {
      throw decodeError();
    }
  }
  const algItems = readChildren(top[1].content);
  if (algItems.length < 1) throw decodeError();
  const algOid = oidHex(algItems[0]);
  const privOctets = top[2].content;

  if (algOid === OID_ED448 || algOid === OID_X448 || algOid === OID_DSA) {
    throw fault('ENOSYS', 'Asymmetric key algorithm is not supported in WebCrypto');
  }
  if (algOid === OID_DH) {
    if (algItems.length !== 2 || algItems[1].tag !== 0x30) throw decodeError();
    const dhParams = readChildren(algItems[1].content);
    if (dhParams.length < 2 || dhParams.length > 3) throw decodeError();
    const p = readBoundedUnsigned(dhParams[0], MAX_DH_KEY_BITS);
    const g = readBoundedUnsigned(dhParams[1], MAX_DH_KEY_BITS);
    if (dhParams.length === 3) readBoundedUnsigned(dhParams[2], 32);
    const xNode = readExactTlv(privOctets, 0x02);
    const x = readBoundedUnsigned(xNode, MAX_DH_KEY_BITS);
    if (p <= 4n || g <= 1n || g >= p - 1n || x <= 0n || x >= p) throw decodeError();
    const y = modPow(g, x, p);
    if (y <= 1n || y >= p - 1n) throw decodeError();
    return { kind: 'dh', p, g, x, y };
  }
  if (algOid === OID_RSA_ENCRYPTION) {
    if (!hasNullOrMissingParam(algItems)) throw decodeError();
    return parseRsaPkcs1Private(privOctets, 'rsa');
  }
  if (algOid === OID_RSASSA_PSS) {
    return parseRsaPkcs1Private(privOctets, 'rsa-pss', decodeRsaPssParams(algItems));
  }
  if (algOid === OID_EC_PUBLIC_KEY) {
    if (algItems.length !== 2) throw decodeError();
    const params = decodeEcParams(algItems[1]);
    return decodeSec1Der(privOctets, params.namedCurve, params.explicitParams);
  }
  if (algOid === OID_ED25519 || algOid === OID_X25519) {
    if (algItems.length !== 1) throw decodeError();
    const inner = readExactTlv(privOctets, 0x04);
    if (inner.content.byteLength !== 32) throw decodeError();
    const d = Uint8Array.from(inner.content);
    const kind = algOid === OID_ED25519 ? 'ed25519' : 'x25519';
    const x = kind === 'ed25519' ? deriveEd25519PublicKey(d) : deriveX25519PublicKey(d);
    if (extraPubKey !== undefined && !bytesEqual(extraPubKey, x)) throw decodeError();
    return { kind, d, x };
  }
  throw decodeError();
}

export function decodePrivateKeyDer(
  der: Uint8Array,
  encodingType: 'pkcs8' | 'pkcs1' | 'sec1',
): ParsedPrivateKey {
  if (encodingType === 'pkcs8') return decodePkcs8Der(der);
  if (encodingType === 'pkcs1') return parseRsaPkcs1Private(der, 'rsa');
  return decodeSec1Der(der);
}

export function decodePublicKeyDer(
  der: Uint8Array,
  encodingType: 'spki' | 'pkcs1',
): ParsedPublicKey {
  if (encodingType === 'spki') return decodeSpkiDer(der);
  return parseRsaPkcs1Public(der, 'rsa');
}

export function publicFromPrivateData(priv: ParsedPrivateKey): ParsedPublicKey {
  switch (priv.kind) {
    case 'rsa':
    case 'rsa-pss':
      return { kind: priv.kind, n: priv.n, e: priv.e, pss: priv.pss };
    case 'ec':
      return priv.explicitParams
        ? { kind: 'ec', namedCurve: priv.namedCurve, x: priv.x, y: priv.y, explicitParams: true }
        : { kind: 'ec', namedCurve: priv.namedCurve, x: priv.x, y: priv.y };
    case 'ed25519':
    case 'x25519':
      return { kind: priv.kind, x: priv.x };
    case 'dh':
      return { kind: 'dh', p: priv.p, g: priv.g, y: priv.y };
  }
}

// --- ECDSA signature conversion (ASN.1 DER <-> IEEE P1363 raw r||s) ---

export function ecdsaP1363ToDer(rawSig: Uint8Array, coordBytes: number): Buffer {
  if (rawSig.byteLength !== coordBytes * 2) {
    throw new Error('Invalid IEEE P1363 signature length');
  }
  const r = bytesToBigInt(rawSig.subarray(0, coordBytes));
  const s = bytesToBigInt(rawSig.subarray(coordBytes));
  return Buffer.from(derSequence(derIntegerBigInt(r), derIntegerBigInt(s)));
}

export function ecdsaDerToP1363(derSig: Uint8Array, coordBytes: number): Uint8Array | undefined {
  try {
    const seq = readExactTlv(derSig, 0x30);
    const items = readChildren(seq.content);
    if (items.length !== 2) return undefined;
    const r = readUnsignedInteger(items[0]);
    const s = readUnsignedInteger(items[1]);
    const rBytes = bigIntToUnsignedBytes(r, coordBytes);
    const sBytes = bigIntToUnsignedBytes(s, coordBytes);
    return concatBytes(rBytes, sBytes);
  } catch {
    return undefined;
  }
}
