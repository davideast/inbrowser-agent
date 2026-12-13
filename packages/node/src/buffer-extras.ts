import { Buffer } from 'buffer';
import {
  getTypedArrayBuffer,
  getTypedArrayByteLength,
  getTypedArrayByteOffset,
  getTypedArrayLength,
  isTypedArray,
  isUint8Array,
  unsharedBytes,
  viewAsUint8,
} from './buffer-checks';
import { codes } from './node-internal/errors';

/** Node v24 kMaxLength (2^53 - 1 on 64-bit). Allocation failures surface from Uint8Array. */
export const BUFFER_MAX_LENGTH = Number.MAX_SAFE_INTEGER;
/** V8 maximum string length in UTF-16 code units (2^29 - 24). */
export const BUFFER_MAX_STRING_LENGTH = 536870888;

export type TranscodeEncoding =
  | 'ascii'
  | 'utf8'
  | 'utf-8'
  | 'utf16le'
  | 'utf-16le'
  | 'ucs2'
  | 'ucs-2'
  | 'latin1'
  | 'binary';

type CanonicalTranscodeEncoding = 'ascii' | 'utf8' | 'utf16le' | 'latin1';

const objectUrlRegistry = new Map<string, Blob>();
const wrappedUrlConstructors = new WeakSet<object>();

export function installObjectUrlTracking(): void {
  const urlCtor = globalThis.URL;
  if (typeof urlCtor !== 'function' || wrappedUrlConstructors.has(urlCtor)) {
    return;
  }
  const origCreate = urlCtor.createObjectURL;
  const origRevoke = urlCtor.revokeObjectURL;
  if (typeof origCreate === 'function' && typeof origRevoke === 'function') {
    wrappedUrlConstructors.add(urlCtor);
    urlCtor.createObjectURL = function createObjectURL(obj: Blob | MediaSource): string {
      const id = Reflect.apply(origCreate, this, [obj]);
      if (typeof id === 'string' && obj instanceof globalThis.Blob) {
        objectUrlRegistry.set(id, new globalThis.Blob([obj], { type: obj.type }));
      }
      return id;
    };
    urlCtor.revokeObjectURL = function revokeObjectURL(url: string): void {
      objectUrlRegistry.delete(`${url}`);
      Reflect.apply(origRevoke, this, [url]);
    };
  }
}

export function resolveObjectURL(id: string): Blob | undefined {
  // Match Node's blob: lookup, which string-coerces id via template literal
  // (so wrapper objects resolve and Symbols throw TypeError).
  const stored = objectUrlRegistry.get(`${id}`);
  if (!stored) {
    return undefined;
  }
  return new globalThis.Blob([stored], { type: stored.type });
}

function validateCopyIndex(value: unknown, name: string): number {
  if (typeof value !== 'number') {
    throw new codes.ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  if (!Number.isInteger(value)) {
    throw new codes.ERR_OUT_OF_RANGE(name, 'an integer', value);
  }
  if (value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new codes.ERR_OUT_OF_RANGE(name, `>= 0 && <= ${Number.MAX_SAFE_INTEGER}`, value);
  }
  return value;
}

export function copyBytesFrom(view: ArrayBufferView, offset?: number, length?: number): Buffer {
  if (!isTypedArray(view)) {
    throw new codes.ERR_INVALID_ARG_TYPE('view', ['TypedArray'], view);
  }

  const viewLength = getTypedArrayLength(view);
  if (viewLength === 0) {
    return Buffer.alloc(0);
  }

  let start = 0;
  let end = viewLength;
  if (offset !== undefined) {
    start = validateCopyIndex(offset, 'offset');
    if (start >= viewLength) {
      return Buffer.alloc(0);
    }
  }
  if (length !== undefined) {
    end = Math.min(start + validateCopyIndex(length, 'length'), viewLength);
  }
  if (end <= start) {
    return Buffer.alloc(0);
  }

  const elementSize = getTypedArrayByteLength(view) / viewLength;
  const byteOffset = getTypedArrayByteOffset(view) + start * elementSize;
  const byteLength = (end - start) * elementSize;
  const copy = new Uint8Array(byteLength);
  copy.set(new Uint8Array(getTypedArrayBuffer(view), byteOffset, byteLength));
  return Buffer.from(copy.buffer, 0, copy.byteLength);
}

export interface SlowBufferConstructor {
  new (size: number): Buffer;
  (size: number): Buffer;
  prototype: Uint8Array;
}

function slowBufferImpl(size: number): Buffer {
  if (typeof size !== 'number') {
    throw new codes.ERR_INVALID_ARG_TYPE('size', 'number', size);
  }
  if (Number.isNaN(size) || size < 0 || size > BUFFER_MAX_LENGTH) {
    throw new codes.ERR_OUT_OF_RANGE('size', `>= 0 && <= ${BUFFER_MAX_LENGTH}`, size);
  }
  return Buffer.allocUnsafeSlow(Math.trunc(size));
}

Object.setPrototypeOf(slowBufferImpl.prototype, Uint8Array.prototype);
Object.setPrototypeOf(slowBufferImpl, Uint8Array);

// Invariant: slowBufferImpl is callable with or without `new` and returns a Buffer
// with Uint8Array prototype wiring matching Node's SlowBuffer stub.
export const SlowBuffer: SlowBufferConstructor = slowBufferImpl as unknown as SlowBufferConstructor;

export function btoa(input: string): string {
  if (arguments.length === 0) {
    throw new codes.ERR_MISSING_ARGS('input');
  }
  return globalThis.btoa(`${input}`);
}

export function atob(input: string): string {
  if (arguments.length === 0) {
    throw new codes.ERR_MISSING_ARGS('input');
  }
  return globalThis.atob(`${input}`);
}

function normalizeTranscodeEncoding(enc: unknown): CanonicalTranscodeEncoding | undefined {
  if (enc == null || enc === '') return 'utf8';
  if (typeof enc !== 'string') return undefined;
  switch (enc.toLowerCase()) {
    case 'ascii':
      return 'ascii';
    case 'utf8':
    case 'utf-8':
      return 'utf8';
    case 'utf16le':
    case 'utf-16le':
    case 'ucs2':
    case 'ucs-2':
      return 'utf16le';
    case 'latin1':
    case 'binary':
      return 'latin1';
    default:
      return undefined;
  }
}

function icuError(code: 'U_ILLEGAL_ARGUMENT_ERROR' | 'U_INVALID_CHAR_FOUND'): Error {
  const errno = code === 'U_ILLEGAL_ARGUMENT_ERROR' ? 1 : 10;
  return Object.assign(new Error(`Unable to transcode Buffer [${code}]`), { code, errno });
}

const utf8ReplacementDecoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf16leReplacementDecoder = new TextDecoder('utf-16le', { fatal: false, ignoreBOM: true });
const defaultIgnorableRe = /^\p{Default_Ignorable_Code_Point}$/u;

function transcodeToUtf16le(bytes: Uint8Array, from: CanonicalTranscodeEncoding): Buffer {
  if (from === 'utf8') {
    const safe = unsharedBytes(bytes);
    let decoded: string;
    try {
      decoded = utf8FatalDecoder.decode(safe);
    } catch {
      throw icuError('U_INVALID_CHAR_FOUND');
    }
    return Buffer.from(decoded, 'utf16le');
  }
  if (from === 'utf16le') {
    // Do not truncate odd trailing bytes: ICU replaces them (and lone surrogates)
    // with U+FFFD, matching non-fatal WHATWG utf-16le decoding.
    return Buffer.from(utf16leReplacementDecoder.decode(unsharedBytes(bytes)), 'utf16le');
  }
  // Node's FromASCII and FromLatin1 fast paths to UTF-16LE zero-extend bytes 0x00..0xff.
  const out = Buffer.allocUnsafe(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    out[i * 2] = bytes[i]!;
    out[i * 2 + 1] = 0;
  }
  return out;
}

function decodeTranscodeSource(
  bytes: Uint8Array,
  from: CanonicalTranscodeEncoding,
  to: CanonicalTranscodeEncoding,
): string {
  if (from === 'utf8') {
    return utf8ReplacementDecoder.decode(unsharedBytes(bytes));
  }
  if (from === 'ascii') {
    const chars: string[] = [];
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      chars.push(b <= 0x7f ? String.fromCharCode(b) : '\ufffd');
    }
    return chars.join('');
  }
  if (from === 'latin1') {
    const chars: string[] = [];
    for (let i = 0; i < bytes.length; i++) {
      chars.push(String.fromCharCode(bytes[i]!));
    }
    return chars.join('');
  }
  // utf16le / ucs2 to non-utf16le: trailing odd byte is dropped. Going to utf8,
  // a 1-byte source or unpaired surrogate is U_INVALID_CHAR_FOUND; going to
  // ascii/latin1, unpaired surrogates substitute with U+FFFD and odd-1 is empty.
  const strict = to === 'utf8';
  if (strict && bytes.byteLength === 1) {
    throw icuError('U_INVALID_CHAR_FOUND');
  }
  const units = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, units * 2);
  const chars: string[] = [];
  for (let i = 0; i < units; i++) {
    const u = view.getUint16(i * 2, true);
    if (u >= 0xd800 && u <= 0xdbff) {
      const low = i + 1 < units ? view.getUint16((i + 1) * 2, true) : 0;
      if (low >= 0xdc00 && low <= 0xdfff) {
        chars.push(String.fromCharCode(u, low));
        i++;
      } else if (strict) {
        throw icuError('U_INVALID_CHAR_FOUND');
      } else {
        chars.push('\ufffd');
      }
    } else if (u >= 0xdc00 && u <= 0xdfff) {
      if (strict) throw icuError('U_INVALID_CHAR_FOUND');
      chars.push('\ufffd');
    } else {
      chars.push(String.fromCharCode(u));
    }
  }
  return chars.join('');
}

function encodeTranscodeTarget(text: string, encoding: CanonicalTranscodeEncoding): Buffer {
  if (encoding === 'utf8') {
    return Buffer.from(text, 'utf8');
  }
  if (encoding === 'utf16le') {
    return Buffer.from(text, 'utf16le');
  }
  const limit = encoding === 'ascii' ? 0x7f : 0xff;
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0x3f;
    if (cp <= limit) {
      out.push(cp);
    } else if (!defaultIgnorableRe.test(ch)) {
      // ICU's FROM_U substitute callback skips Default_Ignorable_Code_Point
      // (including U+FEFF anywhere in input) rather than writing '?'.
      out.push(0x3f);
    }
  }
  return Buffer.from(out);
}

export function transcode(
  source: Uint8Array,
  fromEnc: TranscodeEncoding,
  toEnc: TranscodeEncoding,
): Buffer {
  if (!isUint8Array(source)) {
    throw new codes.ERR_INVALID_ARG_TYPE('source', ['Buffer', 'Uint8Array'], source);
  }
  if (getTypedArrayLength(source) === 0) {
    return Buffer.alloc(0);
  }
  const from = normalizeTranscodeEncoding(fromEnc);
  const to = normalizeTranscodeEncoding(toEnc);
  if (!from || !to) {
    throw icuError('U_ILLEGAL_ARGUMENT_ERROR');
  }
  const bytes = viewAsUint8(source);
  if (to === 'utf16le') {
    return transcodeToUtf16le(bytes, from);
  }
  const decoded = decodeTranscodeSource(bytes, from, to);
  return encodeTranscodeTarget(decoded, to);
}

let sharedInspectMaxBytes = 50;

export function getInspectMaxBytes(): number {
  return sharedInspectMaxBytes;
}

export function setInspectMaxBytes(val: unknown): number {
  sharedInspectMaxBytes = validateInspectMaxBytes(val);
  return sharedInspectMaxBytes;
}

export function validateInspectMaxBytes(val: unknown): number {
  if (typeof val !== 'number') {
    throw new codes.ERR_INVALID_ARG_TYPE('INSPECT_MAX_BYTES', 'number', val);
  }
  if (Number.isNaN(val) || val < 0) {
    throw new codes.ERR_OUT_OF_RANGE('INSPECT_MAX_BYTES', '>= 0', val);
  }
  return val;
}

export function installBufferStatics(): void {
  Object.defineProperty(Buffer, 'copyBytesFrom', {
    value: copyBytesFrom,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  installObjectUrlTracking();
}
