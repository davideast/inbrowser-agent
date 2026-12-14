import { Buffer } from 'buffer';
import { captured } from './context-hook';
import { fault } from './protocol';

// Argument validation and digest lookup shared by the guest crypto functions
// (HMAC, HKDF). Errors are plain Node-shaped errors: the exact class, a `code`
// own property, and Node's message text, so guest code and the conformance
// differential see what a native process sees.

type Coded<T extends Error> = T & { code: string };
const coded = <T extends Error>(error: T, code: string): Coded<T> => Object.assign(error, { code });

function quoted(value: string) {
  // util.inspect prefers single quotes and switches only when the text has one.
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return `'${value.replace(/'/g, "\\'")}'`;
}

/** The "Received ..." suffix of ERR_INVALID_ARG_TYPE and ERR_OUT_OF_RANGE. */
export function received(value: unknown): string {
  if (value === null || value === undefined) return `Received ${value}`;
  if (typeof value === 'function')
    return `Received function ${(value as { name: string }).name}`.trimEnd();
  if (typeof value === 'object') {
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === 'string' && name !== ''
      ? `Received an instance of ${name}`
      : 'Received [Object: null prototype] {}';
  }
  let shown: string;
  if (typeof value === 'string') shown = quoted(value);
  else if (typeof value === 'bigint') shown = `${value}n`;
  else if (typeof value === 'number' && Object.is(value, -0)) shown = '-0';
  else shown = String(value as number | boolean | symbol);
  if (shown.length > 28) shown = `${shown.slice(0, 25)}...`;
  return `Received type ${typeof value} (${shown})`;
}

export function invalidArgType(name: string, expected: string, value: unknown) {
  const kind = name.includes('.') ? 'property' : 'argument';
  return coded(
    new TypeError(`The "${name}" ${kind} must be ${expected}. ${received(value)}`),
    'ERR_INVALID_ARG_TYPE',
  );
}

/** "string or an instance of A, B, or C" for the class names, as Node words it. */
export function typeList(types: string[], classes: string[]) {
  const parts: string[] = [];
  if (types.length > 0) parts.push(`of type ${types.join(' or ')}`);
  if (classes.length > 0) {
    const listed =
      classes.length > 2
        ? `${classes.slice(0, -1).join(', ')}, or ${classes[classes.length - 1]}`
        : classes.join(' or ');
    parts.push(`an instance of ${listed}`);
  }
  return parts.join(' or ');
}

function separated(value: number) {
  if (Object.is(value, -0)) return '-0';
  const digits = String(Math.abs(value));
  if (!Number.isInteger(value) || Math.abs(value) <= 2 ** 32) return String(value);
  let out = '';
  for (let index = digits.length; index > 0; index -= 3)
    out = `${digits.slice(Math.max(0, index - 3), index)}${out === '' ? '' : '_'}${out}`;
  return `${value < 0 ? '-' : ''}${out}`;
}

export function outOfRange(name: string, range: string, value: unknown) {
  const shown = typeof value === 'number' ? separated(value) : String(value);
  return coded(
    new RangeError(
      `The value of "${name}" is out of range. It must be ${range}. Received ${shown}`,
    ),
    'ERR_OUT_OF_RANGE',
  );
}

export function validateString(value: unknown, name: string): string {
  if (typeof value !== 'string') throw invalidArgType(name, 'of type string', value);
  return value;
}

export function validateInteger(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number') throw invalidArgType(name, 'of type number', value);
  if (!Number.isInteger(value)) throw outOfRange(name, 'an integer', value);
  if (value < min || value > max) throw outOfRange(name, `>= ${min} && <= ${max}`, value);
  // Coerce -0 so downstream `String`/error formatting and checks see +0.
  return value === 0 ? 0 : value;
}

export function unknownEncoding(encoding: string) {
  return coded(new TypeError(`Unknown encoding: ${encoding}`), 'ERR_UNKNOWN_ENCODING');
}

/**
 * Node's encoding lookup is case-insensitive, and the literal 'buffer' means
 * "no text encoding". Returns undefined for names it does not recognize.
 */
export function textEncoding(encoding: unknown): TextName | undefined {
  if (typeof encoding !== 'string') return undefined;
  const name = encoding.toLowerCase();
  if (name === 'buffer' || name === 'base64url') return name;
  return Buffer.isEncoding(name) ? (name as BufferEncoding) : undefined;
}

export type TextName = BufferEncoding | 'buffer' | 'base64url';

function isHexCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/** The bytes of text in a recognized encoding ('buffer' means UTF-8). */
export function decodeText(value: string, name: TextName): Buffer {
  if (name === 'hex') {
    // buffer@6 uses loose parseInt per pair; Node stops at the first bad pair.
    let end = 0;
    const limit = value.length - (value.length % 2);
    while (end < limit && isHexCode(value.charCodeAt(end)) && isHexCode(value.charCodeAt(end + 1)))
      end += 2;
    return end === 0
      ? Buffer.alloc(0)
      : Buffer.from(end === value.length ? value : value.slice(0, end), 'hex');
  }
  // The bundled Buffer decodes URL-safe base64 under 'base64' but lacks the name.
  return Buffer.from(value, name === 'buffer' ? 'utf8' : name === 'base64url' ? 'base64' : name);
}

const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** Bytes as text in a recognized encoding. UTF-8 follows the WHATWG decoder, as V8 does. */
export function encodeText(bytes: Buffer, name: Exclude<TextName, 'buffer'>): string {
  if (name === 'utf8' || name === 'utf-8') {
    // Chromium's decode() rejects views on SharedArrayBuffer.
    const src = isSharedBuffer(bytes.buffer) ? Uint8Array.from(bytes) : bytes;
    return utf8Decoder.decode(src);
  }
  if (name === 'base64url')
    return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return bytes.toString(name);
}

/** A string as bytes; an unknown encoding is an error, 'buffer' or '' means UTF-8. */
export function stringBytes(value: string, encoding: unknown): Buffer {
  if (encoding === undefined || encoding === null || encoding === '' || encoding === 'buffer')
    return Buffer.from(value, 'utf8');
  // Node's getDefaultEncoding/toBuf falls back to utf8 when encoding is not a string,
  // and `=== 'buffer'` is case-sensitive there (BUFFER is rejected by isEncoding).
  if (typeof encoding !== 'string') return Buffer.from(value, 'utf8');
  const name = textEncoding(encoding);
  if (name === undefined || name === 'buffer') throw unknownEncoding(encoding);
  return decodeText(value, name);
}

/** Avoids eagerly tripping Readable's StringDecoder on options where non-stream crypto paths permit bad/buffer/base64url values. */
export function stripStreamEncoding(options: unknown): unknown {
  if (typeof options !== 'object' || options === null) return undefined;
  if (!('encoding' in options)) return options;
  const enc: unknown = Reflect.get(options, 'encoding');
  const name = textEncoding(enc);
  if (name === undefined || name === 'buffer' || name === 'base64url') {
    return Object.create(options, {
      encoding: { value: undefined, enumerable: true, configurable: true, writable: true },
    });
  }
  return options;
}

// Intrinsic getters bypass shadowed metadata and also serve as brand checks
// (including cross-realm ArrayBuffers/SABs from vm contexts).
const getAbByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const getAbDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const getSabByteLength =
  typeof SharedArrayBuffer === 'function'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;
const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getTaBuffer = Object.getOwnPropertyDescriptor(TypedArrayProto, 'buffer')?.get;
const getTaByteOffset = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteOffset')?.get;
const getTaByteLength = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteLength')?.get;
const getTaLength = Object.getOwnPropertyDescriptor(TypedArrayProto, 'length')?.get;
const getTaTag = Object.getOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)?.get;
const getDvBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get;
const getDvByteOffset = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')?.get;
const getDvByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get;

function tryNum(
  getter: ((this: unknown) => unknown) | undefined,
  value: unknown,
): number | undefined {
  if (!getter) return undefined;
  try {
    const out = Reflect.apply(getter, value, []);
    return typeof out === 'number' ? out : undefined;
  } catch {
    return undefined;
  }
}

const abProto = ArrayBuffer.prototype;
const sabProto = typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer.prototype : undefined;

function safeGetProto(value: object): object | null | undefined {
  try {
    return Object.getPrototypeOf(value);
  } catch {
    return undefined;
  }
}

export function isAnyArrayBuffer(value: unknown): value is ArrayBuffer | SharedArrayBuffer {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) return false;
  if (sabProto !== undefined && safeGetProto(value) === sabProto) {
    return (
      tryNum(getSabByteLength, value) !== undefined || tryNum(getAbByteLength, value) !== undefined
    );
  }
  return (
    tryNum(getAbByteLength, value) !== undefined || tryNum(getSabByteLength, value) !== undefined
  );
}

export function isSharedBuffer(value: unknown): value is SharedArrayBuffer {
  if (
    !getSabByteLength ||
    typeof value !== 'object' ||
    value === null ||
    ArrayBuffer.isView(value)
  ) {
    return false;
  }
  if (safeGetProto(value) === abProto && tryNum(getAbByteLength, value) !== undefined) {
    return false;
  }
  return tryNum(getSabByteLength, value) !== undefined;
}

export function isDetachedBuffer(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) return false;
  if (
    sabProto !== undefined &&
    safeGetProto(value) === sabProto &&
    tryNum(getSabByteLength, value) !== undefined
  ) {
    return false;
  }
  if (tryNum(getAbByteLength, value) === undefined) return false;
  if (getAbDetached) {
    try {
      return Reflect.apply(getAbDetached, value, []) === true;
    } catch {
      return false;
    }
  }
  try {
    new Uint8Array(value as ArrayBuffer, 0, 0);
    return false;
  } catch {
    return true;
  }
}

export interface ViewInfo {
  buffer: ArrayBuffer | SharedArrayBuffer;
  byteOffset: number;
  byteLength: number;
  /** Element length for typed arrays, byte length for DataView/bare buffers. */
  length: number;
  bytesPerElement: number;
  kind: 'typedarray' | 'dataview' | 'buffer';
}

function tryBuf(
  getter: ((this: unknown) => unknown) | undefined,
  value: unknown,
): ArrayBuffer | SharedArrayBuffer | undefined {
  if (!getter) return undefined;
  try {
    return Reflect.apply(getter, value, []) as ArrayBuffer | SharedArrayBuffer;
  } catch {
    return undefined;
  }
}

/** Intrinsic backing/bounds for a view or (Shared)ArrayBuffer, or undefined. */
export function getViewInfo(value: unknown): ViewInfo | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (ArrayBuffer.isView(value)) {
    // %TypedArray%.prototype[@@toStringTag] never throws and distinguishes TypedArrays from DataViews.
    const tag: unknown = getTaTag ? Reflect.apply(getTaTag, value, []) : undefined;
    if (typeof tag === 'string' || !getTaTag) {
      const taBuf = tryBuf(getTaBuffer, value);
      if (taBuf !== undefined) {
        const taLen = tryNum(getTaByteLength, value) ?? 0;
        const len = tryNum(getTaLength, value) ?? 0;
        let bpe = 1;
        if (len > 0) {
          bpe = taLen / len;
        } else if (typeof tag === 'string') {
          const ctor: unknown = Reflect.get(globalThis, tag);
          if (typeof ctor === 'function') {
            const raw: unknown = Reflect.get(ctor, 'BYTES_PER_ELEMENT');
            if (typeof raw === 'number') bpe = raw;
          }
        }
        return {
          buffer: taBuf,
          byteOffset: taLen === 0 ? 0 : (tryNum(getTaByteOffset, value) ?? 0),
          byteLength: taLen,
          length: len,
          bytesPerElement: bpe,
          kind: 'typedarray',
        };
      }
    }
    const dvBuf = tryBuf(getDvBuffer, value);
    if (dvBuf !== undefined) {
      // DataView byteLength/byteOffset getters throw on detached or out-of-bounds backing; treat as empty view (matching v24 native unwrapping).
      const dvLen = tryNum(getDvByteLength, value) ?? 0;
      const dvOff = dvLen === 0 ? 0 : (tryNum(getDvByteOffset, value) ?? 0);
      return {
        buffer: dvBuf,
        byteOffset: dvOff,
        byteLength: dvLen,
        length: dvLen,
        bytesPerElement: 1,
        kind: 'dataview',
      };
    }
    return undefined;
  }
  try {
    if (Array.isArray(value)) return undefined;
  } catch {
    return undefined;
  }
  const preferSab = sabProto !== undefined && safeGetProto(value) === sabProto;
  const abLen = preferSab
    ? (tryNum(getSabByteLength, value) ?? tryNum(getAbByteLength, value))
    : (tryNum(getAbByteLength, value) ?? tryNum(getSabByteLength, value));
  if (abLen !== undefined) {
    return {
      buffer: value as ArrayBuffer | SharedArrayBuffer,
      byteOffset: 0,
      byteLength: abLen,
      length: abLen,
      bytesPerElement: 1,
      kind: 'buffer',
    };
  }
  return undefined;
}

/** The bytes of an ArrayBuffer or view, or undefined for any other value. */
export function viewBytes(value: unknown): Uint8Array | undefined {
  const info = getViewInfo(value);
  if (!info) return undefined;
  if (info.byteLength === 0 || isDetachedBuffer(info.buffer)) return new Uint8Array(0);
  const view = new Uint8Array(info.buffer, info.byteOffset, info.byteLength);
  // Copy through for shared/cross-realm backings and shadowed own metadata so
  // downstream Buffer.from(view.buffer, ...), TextDecoder, and subtle unwrapping are safe.
  const buf = info.buffer;
  if (
    !(buf instanceof ArrayBuffer) ||
    Object.hasOwn(buf, 'byteLength') ||
    Object.hasOwn(buf, 'constructor')
  ) {
    return new Uint8Array(view);
  }
  return view;
}

/** `viewBytes` but only for typed arrays and DataViews. */
export function onlyViewBytes(value: unknown): Uint8Array | undefined {
  return ArrayBuffer.isView(value) ? viewBytes(value) : undefined;
}

let domainProcess: object | undefined;
const dep0203Warned = new WeakSet<object>();

export function setCryptoProcess(proc: object | undefined): void {
  domainProcess = proc;
}

export function warnCryptoKeyDeprecated(): void {
  const proc = domainProcess;
  if (!proc || dep0203Warned.has(proc)) return;
  dep0203Warned.add(proc);
  const emitWarning = Reflect.get(proc, 'emitWarning');
  if (typeof emitWarning === 'function') {
    Reflect.apply(emitWarning, proc, [
      'Passing a CryptoKey to node:crypto functions is deprecated.',
      'DeprecationWarning',
      'DEP0203',
    ]);
  }
}

/** Captures both async-context and process.domain for crypto async callbacks. */
export function wrapCallback<Fn extends (...args: never[]) => unknown>(fn: Fn): Fn {
  let out: Fn = fn;
  if (domainProcess) {
    const dom = Reflect.get(domainProcess, 'domain') as { bind?: unknown } | null | undefined;
    if (dom && typeof dom === 'object' && typeof dom.bind === 'function') {
      out = Reflect.apply(dom.bind, dom, [out]) as Fn;
    }
  }
  return captured(out);
}

interface DigestInfo {
  /** The canonical digest algorithm name. */
  name: 'sha1' | 'sha224' | 'sha256' | 'sha384' | 'sha512' | 'md5';
  block: number;
  size: number;
}

const md5Info: DigestInfo = { name: 'md5', block: 64, size: 16 };
const sha1Info: DigestInfo = { name: 'sha1', block: 64, size: 20 };
const sha224Info: DigestInfo = { name: 'sha224', block: 64, size: 28 };
const sha256Info: DigestInfo = { name: 'sha256', block: 64, size: 32 };
const sha384Info: DigestInfo = { name: 'sha384', block: 128, size: 48 };
const sha512Info: DigestInfo = { name: 'sha512', block: 128, size: 64 };

const supported: Record<string, DigestInfo> = {
  md5: md5Info,
  'rsa-md5': md5Info,
  md5withrsaencryption: md5Info,
  'ssl3-md5': md5Info,
  dss1: sha1Info,
  sha1: sha1Info,
  'sha-1': sha1Info,
  'rsa-sha1': sha1Info,
  'rsa-sha1-2': sha1Info,
  sha1withrsaencryption: sha1Info,
  'ssl3-sha1': sha1Info,
  sha224: sha224Info,
  'sha-224': sha224Info,
  'sha2-224': sha224Info,
  'rsa-sha224': sha224Info,
  sha224withrsaencryption: sha224Info,
  sha256: sha256Info,
  'sha-256': sha256Info,
  'sha2-256': sha256Info,
  'rsa-sha256': sha256Info,
  sha256withrsaencryption: sha256Info,
  sha384: sha384Info,
  'sha-384': sha384Info,
  'sha2-384': sha384Info,
  'rsa-sha384': sha384Info,
  sha384withrsaencryption: sha384Info,
  sha512: sha512Info,
  'sha-512': sha512Info,
  'sha2-512': sha512Info,
  'rsa-sha512': sha512Info,
  sha512withrsaencryption: sha512Info,
};

// Digest names Node 24 (OpenSSL 3.5) accepts that this runtime does not
// implement. They are rejected as unsupported, never as invalid, because the
// native process would accept them.
const nativeOnly = new Set(
  (
    'rsa-ripemd160 rsa-sha3-224 rsa-sha3-256 ' +
    'rsa-sha3-384 rsa-sha3-512 rsa-sha512/224 rsa-sha512/256 rsa-sm3 ' +
    'blake2b512 blake2s256 id-rsassa-pkcs1-v1_5-with-sha3-224 id-rsassa-pkcs1-v1_5-with-sha3-256 ' +
    'id-rsassa-pkcs1-v1_5-with-sha3-384 id-rsassa-pkcs1-v1_5-with-sha3-512 md5-sha1 ' +
    'ripemd ripemd160 ripemd160withrsa rmd160 ' +
    'sha3-224 sha3-256 sha3-384 sha3-512 ' +
    'sha512-224 sha512-224withrsaencryption sha512-256 ' +
    'sha512-256withrsaencryption shake128 shake256 sm3 ' +
    'sm3withrsaencryption ' +
    'sha-512/224 sha-512/256 sha2-512/224 sha2-512/256 sha512/224 ' +
    'sha512/256'
  ).split(' '),
);

/** Resolves a digest name for HMAC and HKDF the way OpenSSL names are matched. */
export function resolveDigest(name: string): DigestInfo {
  const key = name.toLowerCase();
  const found = Object.prototype.hasOwnProperty.call(supported, key) ? supported[key] : undefined;
  if (found !== undefined) return found;
  if (nativeOnly.has(key))
    throw fault('ENOSYS', 'Digest algorithm is outside the supported SHA/MD5 family');
  throw coded(new TypeError(`Invalid digest: ${name}`), 'ERR_CRYPTO_INVALID_DIGEST');
}
