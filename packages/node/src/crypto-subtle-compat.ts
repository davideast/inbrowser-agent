// SubtleCrypto.supports() plus small WebIDL/algorithm-validation helpers for
// Node v24 subtle parity on top of the browser engine's SubtleCrypto.

export interface SubtleCompatDeps {
  isCryptoKey(value: unknown): value is CryptoKey;
  getSlots(ck: CryptoKey): { type: KeyType; algorithm: KeyAlgorithm };
}

function typedErr(code: string, message: string): TypeError {
  return Object.assign(new TypeError(message), { code });
}

function asciiLower(s: string): string | undefined {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return undefined;
  }
  return s.toLowerCase();
}

const CANONICAL_ALGS: Readonly<Record<string, string>> = Object.assign(Object.create(null), {
  'sha-1': 'SHA-1',
  'sha-256': 'SHA-256',
  'sha-384': 'SHA-384',
  'sha-512': 'SHA-512',
  'aes-ctr': 'AES-CTR',
  'aes-cbc': 'AES-CBC',
  'aes-gcm': 'AES-GCM',
  'aes-kw': 'AES-KW',
  hmac: 'HMAC',
  hkdf: 'HKDF',
  pbkdf2: 'PBKDF2',
  'rsassa-pkcs1-v1_5': 'RSASSA-PKCS1-v1_5',
  'rsa-pss': 'RSA-PSS',
  'rsa-oaep': 'RSA-OAEP',
  ecdsa: 'ECDSA',
  ecdh: 'ECDH',
  ed25519: 'Ed25519',
  x25519: 'X25519',
});

export function canonicalSubtleAlgName(raw: string): string | undefined {
  const low = asciiLower(raw);
  return low === undefined ? undefined : CANONICAL_ALGS[low];
}

const HASH_BITS: Readonly<Record<string, number>> = Object.assign(Object.create(null), {
  'SHA-1': 160,
  'SHA-256': 256,
  'SHA-384': 384,
  'SHA-512': 512,
});

const HASH_BLOCK_BITS: Readonly<Record<string, number>> = Object.assign(Object.create(null), {
  'SHA-1': 512,
  'SHA-256': 512,
  'SHA-384': 1024,
  'SHA-512': 1024,
});

const ECDH_MAX_BITS: Readonly<Record<string, number>> = Object.assign(Object.create(null), {
  'P-256': 256,
  'P-384': 384,
  'P-521': 528,
});

const GCM_TAG_LENS = new Set([32, 64, 96, 104, 112, 120, 128]);
const EMPTY_OBJ: Record<string, unknown> = Object.create(null) as Record<string, unknown>;

export function enforceRangeUlong(value: unknown, method: string, ordinal: string): number {
  if (typeof value === 'symbol') {
    throw typedErr(
      'ERR_INVALID_ARG_TYPE',
      `Failed to execute '${method}' on 'SubtleCrypto': ${ordinal} argument is a Symbol and cannot be converted to a number.`,
    );
  }
  if (typeof value === 'bigint') {
    throw typedErr(
      'ERR_INVALID_ARG_TYPE',
      `Failed to execute '${method}' on 'SubtleCrypto': ${ordinal} argument is a BigInt and cannot be converted to a number.`,
    );
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw typedErr(
      'ERR_INVALID_ARG_TYPE',
      `Failed to execute '${method}' on 'SubtleCrypto': ${ordinal} argument is not a finite number.`,
    );
  }
  const t = Math.trunc(n);
  if (t < 0 || t > 0xffffffff) {
    throw typedErr(
      'ERR_OUT_OF_RANGE',
      `Failed to execute '${method}' on 'SubtleCrypto': ${ordinal} argument is outside the expected range of 0 to 4294967295.`,
    );
  }
  return t === 0 ? 0 : t;
}

function toDomString(value: unknown, method: string, ordinal: string): string {
  if (typeof value === 'symbol') {
    throw typedErr(
      'ERR_INVALID_ARG_TYPE',
      `Failed to execute '${method}' on 'SubtleCrypto': ${ordinal} argument is a Symbol and cannot be converted to a string.`,
    );
  }
  return String(value);
}

// --- Per-field normalizers used inside supports() try/catch (any throw => false). ---

function asDomString(v: unknown): string {
  if (v === undefined || typeof v === 'symbol') throw new TypeError('bad string');
  return String(v);
}

function asEnforceRange(v: unknown, max: number): number {
  if (v === undefined || typeof v === 'symbol' || typeof v === 'bigint') throw new TypeError('bad');
  const n = Number(v);
  if (!Number.isFinite(n)) throw new TypeError('bad');
  const t = Math.trunc(n);
  if (t < 0 || t > max) throw new TypeError('bad');
  return t === 0 ? 0 : t;
}

function bufferSourceLen(v: unknown): number {
  if (v instanceof ArrayBuffer) {
    if (Reflect.get(v, 'detached') === true) throw new TypeError('detached');
    return v.byteLength;
  }
  if (ArrayBuffer.isView(v)) {
    const buf = v.buffer;
    if (!(buf instanceof ArrayBuffer) || Reflect.get(buf, 'detached') === true) {
      throw new TypeError('bad buf');
    }
    return v.byteLength;
  }
  throw new TypeError('not buffer source');
}

function parseAlg(v: unknown): { name: string; dict: Record<string, unknown> } | undefined {
  if (typeof v === 'object' && v !== null) {
    const dict = v as Record<string, unknown>;
    const raw = asDomString(dict.name);
    const canon = canonicalSubtleAlgName(raw);
    return canon ? { name: canon, dict } : undefined;
  }
  if (typeof v === 'function') {
    const dict = v as unknown as Record<string, unknown>;
    const raw = asDomString(dict.name);
    const canon = canonicalSubtleAlgName(raw);
    return canon ? { name: canon, dict } : undefined;
  }
  if (typeof v === 'symbol') throw new TypeError('sym');
  const canon = canonicalSubtleAlgName(String(v));
  return canon ? { name: canon, dict: EMPTY_OBJ } : undefined;
}

function requireHash(v: unknown): string {
  if (v === undefined) throw new TypeError('missing hash');
  const p = parseAlg(v);
  if (!p || !HASH_BITS[p.name]) throw new TypeError('bad hash');
  return p.name;
}

function requireCurve(v: unknown): string {
  const s = asDomString(v);
  if (s !== 'P-256' && s !== 'P-384' && s !== 'P-521') throw new TypeError('bad curve');
  return s;
}

function isAes(name: string): boolean {
  return name === 'AES-CTR' || name === 'AES-CBC' || name === 'AES-GCM' || name === 'AES-KW';
}

function isRsa(name: string): boolean {
  return name === 'RSASSA-PKCS1-v1_5' || name === 'RSA-PSS' || name === 'RSA-OAEP';
}

function checkEncrypt(name: string, dict: Record<string, unknown>): boolean {
  if (name === 'AES-CBC') return bufferSourceLen(dict.iv) === 16;
  if (name === 'AES-CTR') {
    if (bufferSourceLen(dict.counter) !== 16) return false;
    const len = asEnforceRange(dict.length, 0xff);
    return len >= 1 && len <= 128;
  }
  if (name === 'AES-GCM') {
    if (bufferSourceLen(dict.iv) < 1) return false;
    if (dict.additionalData !== undefined) bufferSourceLen(dict.additionalData);
    if (dict.tagLength !== undefined) {
      return GCM_TAG_LENS.has(asEnforceRange(dict.tagLength, 0xff));
    }
    return true;
  }
  if (name === 'RSA-OAEP') {
    if (dict.label !== undefined) bufferSourceLen(dict.label);
    return true;
  }
  return false;
}

function checkSign(name: string, dict: Record<string, unknown>): boolean {
  if (name === 'RSASSA-PKCS1-v1_5' || name === 'HMAC' || name === 'Ed25519') return true;
  if (name === 'RSA-PSS') {
    asEnforceRange(dict.saltLength, 0xffffffff);
    return true;
  }
  if (name === 'ECDSA') {
    requireHash(dict.hash);
    return true;
  }
  return false;
}

function checkGenerateKey(name: string, dict: Record<string, unknown>): boolean {
  if (isRsa(name)) {
    const modLen = asEnforceRange(dict.modulusLength, 0xffffffff);
    const pe = dict.publicExponent;
    if (!(pe instanceof Uint8Array)) return false;
    if (!(pe.buffer instanceof ArrayBuffer) || Reflect.get(pe.buffer, 'detached') === true) {
      return false;
    }
    requireHash(dict.hash);
    if (modLen < 256 || modLen > 16384 || modLen % 8 !== 0) return false;
    let nz = 0;
    while (nz < pe.byteLength && pe[nz] === 0) nz++;
    const rem = pe.byteLength - nz;
    if (rem < 1 || rem > 3) return false;
    let e = 0;
    for (let i = nz; i < pe.byteLength; i++) e = (e << 8) | pe[i]!;
    return e === 3 || e === 65537;
  }
  if (name === 'ECDSA' || name === 'ECDH') {
    requireCurve(dict.namedCurve);
    return true;
  }
  if (isAes(name)) {
    const len = asEnforceRange(dict.length, 0xffff);
    return len === 128 || len === 256;
  }
  if (name === 'HMAC') {
    requireHash(dict.hash);
    if (dict.length !== undefined) {
      const len = asEnforceRange(dict.length, 0xffffffff);
      return len > 0 && len <= 0x7fffffff;
    }
    return true;
  }
  return name === 'Ed25519' || name === 'X25519';
}

function checkImportKey(name: string, dict: Record<string, unknown>): boolean {
  if (isRsa(name)) {
    requireHash(dict.hash);
    return true;
  }
  if (name === 'ECDSA' || name === 'ECDH') {
    requireCurve(dict.namedCurve);
    return true;
  }
  if (name === 'HMAC') {
    requireHash(dict.hash);
    if (dict.length !== undefined) {
      const len = asEnforceRange(dict.length, 0xffffffff);
      return len > 0 && len <= 0x7fffffff;
    }
    return true;
  }
  return (
    isAes(name) || name === 'HKDF' || name === 'PBKDF2' || name === 'Ed25519' || name === 'X25519'
  );
}

function checkExportKey(name: string): boolean {
  return (
    isRsa(name) ||
    isAes(name) ||
    name === 'ECDSA' ||
    name === 'ECDH' ||
    name === 'HMAC' ||
    name === 'Ed25519' ||
    name === 'X25519'
  );
}

function checkDeriveBits(
  name: string,
  dict: Record<string, unknown>,
  length: number | null,
  deps: SubtleCompatDeps,
): boolean {
  if (name === 'ECDH' || name === 'X25519') {
    const pub = dict.public;
    if (!deps.isCryptoKey(pub)) return false;
    const slots = deps.getSlots(pub);
    if (slots.type !== 'public' || slots.algorithm.name !== name) return false;
    if (length === null) return true;
    if (name === 'X25519') return length <= 256;
    const curve = (slots.algorithm as EcKeyAlgorithm).namedCurve;
    const max = ECDH_MAX_BITS[curve];
    return max !== undefined && length <= max;
  }
  if (name === 'HKDF') {
    const hash = requireHash(dict.hash);
    bufferSourceLen(dict.salt);
    bufferSourceLen(dict.info);
    if (length === null || length % 8 !== 0) return false;
    return length <= 255 * HASH_BITS[hash]!;
  }
  if (name === 'PBKDF2') {
    requireHash(dict.hash);
    bufferSourceLen(dict.salt);
    const iters = asEnforceRange(dict.iterations, 0xffffffff);
    if (iters < 1 || length === null || length % 8 !== 0) return false;
    if (length > 0 && iters > 0x7fffffff) return false;
    return true;
  }
  return false;
}

function derivedKeyLength(alg3: unknown): { ok: true; length: number | null } | { ok: false } {
  const p = parseAlg(alg3);
  if (!p) return { ok: false };
  if (isAes(p.name)) {
    const len = asEnforceRange(p.dict.length, 0xffff);
    if (len !== 128 && len !== 256) return { ok: false };
    return { ok: true, length: len };
  }
  if (p.name === 'HMAC') {
    const hash = requireHash(p.dict.hash);
    if (p.dict.length !== undefined) {
      const len = asEnforceRange(p.dict.length, 0xffffffff);
      if (len === 0 || len > 0x7fffffff) return { ok: false };
      return { ok: true, length: len };
    }
    return { ok: true, length: HASH_BLOCK_BITS[hash]! };
  }
  if (p.name === 'HKDF' || p.name === 'PBKDF2') {
    if (p.dict.length === undefined || p.dict.length === null) {
      return { ok: true, length: null };
    }
    const len = asEnforceRange(p.dict.length, 0xffffffff);
    if (len % 8 !== 0) return { ok: false };
    return { ok: true, length: len };
  }
  return { ok: false };
}

export function createSubtleSupports(deps: SubtleCompatDeps): (...args: unknown[]) => boolean {
  function supports(...args: unknown[]): boolean {
    if (args.length < 2) {
      throw typedErr(
        'ERR_MISSING_ARGS',
        `Failed to execute 'supports' on 'SubtleCrypto': 2 arguments required, but only ${args.length} present.`,
      );
    }
    const op = toDomString(args[0], 'supports', '1st');
    const algArg = args[1];
    if (typeof algArg === 'symbol') {
      toDomString(algArg, 'supports', '2nd');
    }
    const third = args.length >= 3 ? args[2] : undefined;
    let thirdIsAlg = false;
    let length: number | null = null;
    if (third === undefined || third === null) {
      length = null;
    } else if (typeof third === 'number' || typeof third === 'symbol') {
      length = enforceRangeUlong(third, 'supports', '3rd');
    } else {
      thirdIsAlg = true;
    }

    try {
      const parsed = parseAlg(algArg);
      if (!parsed) return false;
      const { name, dict } = parsed;
      switch (op) {
        case 'digest':
          return HASH_BITS[name] !== undefined;
        case 'encrypt':
        case 'decrypt':
          return checkEncrypt(name, dict);
        case 'sign':
        case 'verify':
          return checkSign(name, dict);
        case 'generateKey':
          return checkGenerateKey(name, dict);
        case 'importKey':
          return checkImportKey(name, dict);
        case 'exportKey':
          return checkExportKey(name);
        case 'wrapKey': {
          const ok = name === 'AES-KW' || checkEncrypt(name, dict);
          if (!ok || !thirdIsAlg) return ok;
          const p3 = parseAlg(third);
          return p3 !== undefined && checkExportKey(p3.name);
        }
        case 'unwrapKey': {
          const ok = name === 'AES-KW' || checkEncrypt(name, dict);
          if (!ok || !thirdIsAlg) return ok;
          const p3 = parseAlg(third);
          return p3 !== undefined && checkImportKey(p3.name, p3.dict);
        }
        case 'deriveBits':
          if (thirdIsAlg) return false;
          return checkDeriveBits(name, dict, length, deps);
        case 'deriveKey': {
          if (!thirdIsAlg) return false;
          const dk = derivedKeyLength(third);
          if (!dk.ok) return false;
          return checkDeriveBits(name, dict, dk.length, deps);
        }
        case 'getPublicKey':
          return (
            isRsa(name) ||
            name === 'ECDSA' ||
            name === 'ECDH' ||
            name === 'Ed25519' ||
            name === 'X25519'
          );
        default:
          return false;
      }
    } catch {
      return false;
    }
  }
  Object.defineProperty(supports, 'length', { value: 2 });
  return supports;
}

/**
 * Inspects an AlgorithmIdentifier string or `name`/`hash` own data properties
 * without invoking accessors or non-standard gets, returning true if any
 * non-ASCII character is found (Blink may otherwise Unicode-fold it).
 */
export function hasNonAsciiAlgName(alg: unknown, depth = 0): boolean {
  if (typeof alg === 'string') return asciiLower(alg) === undefined;
  if (typeof alg !== 'object' || alg === null || depth > 2) return false;
  try {
    const nd = Object.getOwnPropertyDescriptor(alg, 'name');
    if (nd && 'value' in nd && typeof nd.value === 'string' && asciiLower(nd.value) === undefined) {
      return true;
    }
    const hd = Object.getOwnPropertyDescriptor(alg, 'hash');
    if (hd && 'value' in hd && hasNonAsciiAlgName(hd.value, depth + 1)) return true;
  } catch {
    return false;
  }
  return false;
}

/** Best-effort algorithm name peek using own data `name` only (no accessor/proxy get). */
export function peekAlgName(alg: unknown): string | undefined {
  if (typeof alg === 'string') return alg;
  if (typeof alg !== 'object' || alg === null) return undefined;
  try {
    const nd = Object.getOwnPropertyDescriptor(alg, 'name');
    if (nd && 'value' in nd && typeof nd.value === 'string') return nd.value;
  } catch {
    return undefined;
  }
  return undefined;
}
