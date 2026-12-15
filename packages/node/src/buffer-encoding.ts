import { Buffer as BaseBuffer } from 'buffer';
import { inspect as fallbackInspect } from 'util/';
import {
  getAnyArrayBufferByteLength,
  getTypedArrayByteLength,
  getTypedArrayLength,
  isAnyArrayBuffer,
  isSharedArrayBuffer,
  isTypedArray,
  isUint8Array,
  isUnshadowedUint8,
  setFastBufferProto,
  unsharedBytes,
  viewAsUint8,
} from './buffer-checks';
import {
  BUFFER_MAX_LENGTH,
  BUFFER_MAX_STRING_LENGTH,
  copyBytesFrom,
  getInspectMaxBytes,
  installBufferStatics,
} from './buffer-extras';
import { codes } from './node-internal/errors';
import { activeProcess } from './node-internal/process-ref';

const PATCHED = Symbol.for('inbrowser.buffer.v24patched');
const customInspectSymbol = Symbol.for('nodejs.util.inspect.custom');

const utf8Decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const nativeTextDecode = TextDecoder.prototype.decode;
const nativeUint8Subarray = Uint8Array.prototype.subarray;
const utf8Encoder = new TextEncoder();
const nativeBtoa = typeof globalThis.btoa === 'function' ? globalThis.btoa.bind(globalThis) : null;

const HEX_TABLE: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const UNHEX = new Int8Array(256).fill(-1);
for (let i = 0; i < 10; i++) UNHEX[0x30 + i] = i;
for (let i = 0; i < 6; i++) {
  UNHEX[0x41 + i] = 10 + i;
  UNHEX[0x61 + i] = 10 + i;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_DECODE = new Int8Array(256).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) B64_DECODE[B64_ALPHABET.charCodeAt(i)] = i;
// Node's base64 and base64url decoders both accept either separator pair and stop at '='.
B64_DECODE[0x2d] = 62; // '-'
B64_DECODE[0x5f] = 63; // '_'
B64_DECODE[0x3d] = -2; // '='

type CanonicalEncoding =
  | 'utf8'
  | 'ucs2'
  | 'utf16le'
  | 'latin1'
  | 'ascii'
  | 'base64'
  | 'base64url'
  | 'hex';

function resolveEncodingString(str: string): CanonicalEncoding | undefined {
  switch (str.length) {
    case 4: {
      if (str === 'utf8') return 'utf8';
      if (str === 'ucs2') return 'ucs2';
      const low = str.toLowerCase();
      if (low === 'utf8') return 'utf8';
      if (low === 'ucs2') return 'ucs2';
      return undefined;
    }
    case 5: {
      if (str === 'utf-8') return 'utf8';
      if (str === 'ascii') return 'ascii';
      if (str === 'ucs-2') return 'ucs2';
      const low = str.toLowerCase();
      if (low === 'utf-8') return 'utf8';
      if (low === 'ascii') return 'ascii';
      if (low === 'ucs-2') return 'ucs2';
      return undefined;
    }
    case 7:
      return str === 'utf16le' || str.toLowerCase() === 'utf16le' ? 'utf16le' : undefined;
    case 8:
      return str === 'utf-16le' || str.toLowerCase() === 'utf-16le' ? 'utf16le' : undefined;
    case 6: {
      if (str === 'latin1' || str === 'binary') return 'latin1';
      if (str === 'base64') return 'base64';
      const low = str.toLowerCase();
      if (low === 'latin1' || low === 'binary') return 'latin1';
      if (low === 'base64') return 'base64';
      return undefined;
    }
    case 3:
      return str === 'hex' || str.toLowerCase() === 'hex' ? 'hex' : undefined;
    case 9:
      return str === 'base64url' || str.toLowerCase() === 'base64url' ? 'base64url' : undefined;
    default:
      return undefined;
  }
}

// Mirrors Node's `encoding += ''` getEncodingOps coercion (Symbols throw).
function getEncoding(encoding: unknown): CanonicalEncoding | undefined {
  if (typeof encoding === 'string') return resolveEncodingString(encoding);
  if (typeof encoding === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  return resolveEncodingString(`${encoding as string | number | boolean | null | undefined}`);
}

function normalizeEncodingLoose(enc: unknown): CanonicalEncoding | undefined {
  if (enc == null || enc === 'utf8' || enc === 'utf-8') return 'utf8';
  if (typeof enc !== 'string') return undefined;
  const resolved = resolveEncodingString(enc);
  return resolved === 'ucs2' ? 'utf16le' : resolved;
}

function validateNumber(value: unknown, name: string, min?: number, max?: number): number {
  if (typeof value !== 'number') throw new codes.ERR_INVALID_ARG_TYPE(name, 'number', value);
  if (
    (min != null && value < min) ||
    (max != null && value > max) ||
    ((min != null || max != null) && Number.isNaN(value))
  ) {
    const range = `${min != null ? `>= ${min}` : ''}${min != null && max != null ? ' && ' : ''}${max != null ? `<= ${max}` : ''}`;
    throw new codes.ERR_OUT_OF_RANGE(name, range, value);
  }
  return value;
}

function validateOffset(value: unknown, name: string, min = 0, max = BUFFER_MAX_LENGTH): number {
  if (typeof value !== 'number') throw new codes.ERR_INVALID_ARG_TYPE(name, 'number', value);
  if (!Number.isInteger(value)) throw new codes.ERR_OUT_OF_RANGE(name, 'an integer', value);
  if (value < min || value > max) {
    throw new codes.ERR_OUT_OF_RANGE(name, `>= ${min} && <= ${max}`, value);
  }
  return value;
}

function validateString(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new codes.ERR_INVALID_ARG_TYPE(name, 'string', value);
  return value;
}

function indexOutOfRange(): RangeError {
  return Object.assign(new RangeError('Index out of range'), { code: 'ERR_OUT_OF_RANGE' });
}

function argMustBeBuffer(): TypeError {
  return Object.assign(new TypeError('argument must be a buffer'), {
    code: 'ERR_INVALID_ARG_TYPE',
  });
}

function argMustBeString(): TypeError {
  return Object.assign(new TypeError('argument must be a string'), {
    code: 'ERR_INVALID_ARG_TYPE',
  });
}

function stringTooLong(): Error {
  return new codes.ERR_STRING_TOO_LONG(BUFFER_MAX_STRING_LENGTH);
}

function requireBufferBytes(value: unknown): Uint8Array {
  if (!ArrayBuffer.isView(value)) throw argMustBeBuffer();
  return viewAsUint8(value);
}

function parseArrayIndex(value: unknown, defaultValue: number): number {
  if (value === undefined) return defaultValue;
  const num = Number(value);
  if (Number.isNaN(num)) return 0;
  if (num < 0) throw indexOutOfRange();
  if (!Number.isFinite(num)) return Number.MAX_SAFE_INTEGER + 1;
  return Math.trunc(num);
}

function parseSlice(buf: unknown, start: unknown, end: unknown): Uint8Array {
  const bytes = isUnshadowedUint8(buf) ? buf : requireBufferBytes(buf);
  const byteLen = bytes.byteLength;
  const s = parseArrayIndex(start, 0);
  const e = parseArrayIndex(end, byteLen);
  if (e <= s) return new Uint8Array(0);
  if (e > byteLen) throw indexOutOfRange();
  if (s === 0 && e === byteLen) return bytes;
  return nativeUint8Subarray.call(bytes, s, e);
}

interface ParsedWrite {
  bytes: Uint8Array;
  str: string;
  offset: number;
  length: number;
}

function parseBindingWrite(
  buf: unknown,
  str: unknown,
  offset: unknown,
  length: unknown,
): ParsedWrite {
  const bytes = requireBufferBytes(buf);
  if (typeof str !== 'string') throw argMustBeString();
  const off = parseArrayIndex(offset, 0);
  const remaining = off <= bytes.byteLength ? bytes.byteLength - off : 0;
  const maxLen = parseArrayIndex(length, remaining);
  if (off > bytes.byteLength) throw new codes.ERR_BUFFER_OUT_OF_BOUNDS('offset');
  return { bytes, str, offset: off, length: Math.min(remaining, maxLen) };
}

function parseStaticWrite(
  buf: unknown,
  str: unknown,
  offsetArg: unknown,
  lengthArg: unknown,
): ParsedWrite {
  // Mirrors internal/buffer.js asciiWrite/latin1Write/utf8Write wrappers before
  // handing off to the static binding.
  if (buf === null || buf === undefined) {
    throw new TypeError(`Cannot read properties of ${String(buf)} (reading 'byteLength')`);
  }
  const byteLength = Reflect.get(Object(buf), 'byteLength') as number;
  const off = Number(offsetArg === undefined ? 0 : offsetArg);
  if (off < 0 || off > byteLength) throw new codes.ERR_BUFFER_OUT_OF_BOUNDS('offset');
  const len = lengthArg === undefined ? byteLength - off : Number(lengthArg);
  if (len < 0 || len > byteLength - off) throw new codes.ERR_BUFFER_OUT_OF_BOUNDS('length');
  return parseBindingWrite(buf, str, off, len);
}

function byteLengthUtf8(str: string): number {
  let total = 0;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      total += 1;
    } else if (code < 0x800) {
      total += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        total += 4;
        i++;
      } else {
        total += 3;
      }
    } else {
      total += 3;
    }
  }
  return total;
}

function base64ByteLength(str: string): number {
  let bytes = str.length;
  if (bytes > 0 && str.charCodeAt(bytes - 1) === 0x3d) bytes--;
  if (bytes > 1 && str.charCodeAt(bytes - 1) === 0x3d) bytes--;
  return Math.floor((bytes * 3) / 4);
}

function encodingByteLength(str: string, enc: CanonicalEncoding): number {
  switch (enc) {
    case 'utf8':
      return byteLengthUtf8(str);
    case 'ucs2':
    case 'utf16le':
      return str.length * 2;
    case 'latin1':
    case 'ascii':
      return str.length;
    case 'base64':
    case 'base64url':
      return base64ByteLength(str);
    case 'hex':
      return Math.floor(str.length / 2);
  }
}

function utf8SliceBytes(slice: Uint8Array): string {
  const len = slice.byteLength;
  if (len === 0) return '';
  if (len > BUFFER_MAX_STRING_LENGTH * 3) throw stringTooLong();
  // Pre-check oversize inputs: Blink's TextDecoder can silently return empty
  // when a single decode exceeds V8's string limit instead of throwing.
  if (len > BUFFER_MAX_STRING_LENGTH && stringLengthUtf8(slice) > BUFFER_MAX_STRING_LENGTH) {
    throw stringTooLong();
  }
  let out: string;
  try {
    if (len <= STREAM_CHUNK_BYTES) {
      out = nativeTextDecode.call(utf8Decoder, unsharedBytes(slice));
    } else {
      const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
      const parts: string[] = [];
      let total = 0;
      for (let off = 0; off < len; off += STREAM_CHUNK_BYTES) {
        const end = Math.min(off + STREAM_CHUNK_BYTES, len);
        const part = decoder.decode(unsharedBytes(slice.subarray(off, end)), {
          stream: end < len,
        });
        total += part.length;
        if (total > BUFFER_MAX_STRING_LENGTH) throw stringTooLong();
        parts.push(part);
      }
      out = parts.join('');
    }
  } catch (err) {
    if (err instanceof RangeError) throw stringTooLong();
    throw err;
  }
  if (out.length > BUFFER_MAX_STRING_LENGTH) throw stringTooLong();
  return out;
}

const CHUNK_SIZE = 4096;

function asciiSliceBytes(slice: Uint8Array): string {
  const len = slice.byteLength;
  if (len === 0) return '';
  if (len > BUFFER_MAX_STRING_LENGTH) throw stringTooLong();
  const parts: string[] = [];
  const codesBuf = new Array<number>(Math.min(len, CHUNK_SIZE));
  for (let i = 0; i < len; i += CHUNK_SIZE) {
    const end = Math.min(i + CHUNK_SIZE, len);
    const size = end - i;
    for (let j = 0; j < size; j++) codesBuf[j] = slice[i + j]! & 0x7f;
    if (size < codesBuf.length) codesBuf.length = size;
    parts.push(String.fromCharCode.apply(null, codesBuf));
  }
  return parts.length === 1 ? parts[0]! : parts.join('');
}

function latin1SliceBytes(slice: Uint8Array): string {
  const len = slice.byteLength;
  if (len === 0) return '';
  if (len > BUFFER_MAX_STRING_LENGTH) throw stringTooLong();
  const parts: string[] = [];
  for (let i = 0; i < len; i += CHUNK_SIZE) {
    const end = Math.min(i + CHUNK_SIZE, len);
    parts.push(
      Reflect.apply(String.fromCharCode, null, slice.subarray(i, end) as unknown as number[]),
    );
  }
  return parts.length === 1 ? parts[0]! : parts.join('');
}

function ucs2SliceBytes(slice: Uint8Array): string {
  const units = Math.floor(slice.byteLength / 2);
  if (units === 0) return '';
  if (units > BUFFER_MAX_STRING_LENGTH) throw stringTooLong();
  const parts: string[] = [];
  const codesBuf = new Array<number>(Math.min(units, CHUNK_SIZE));
  for (let u = 0; u < units; u += CHUNK_SIZE) {
    const end = Math.min(u + CHUNK_SIZE, units);
    const size = end - u;
    for (let j = 0; j < size; j++) {
      const idx = (u + j) * 2;
      codesBuf[j] = slice[idx]! | (slice[idx + 1]! << 8);
    }
    if (size < codesBuf.length) codesBuf.length = size;
    parts.push(String.fromCharCode.apply(null, codesBuf));
  }
  return parts.length === 1 ? parts[0]! : parts.join('');
}

function hexSliceBytes(slice: Uint8Array): string {
  const len = slice.byteLength;
  if (len === 0) return '';
  if (len * 2 > BUFFER_MAX_STRING_LENGTH) throw stringTooLong();
  const parts: string[] = [];
  for (let i = 0; i < len; i += CHUNK_SIZE) {
    const end = Math.min(i + CHUNK_SIZE, len);
    let chunk = '';
    for (let j = i; j < end; j++) chunk += HEX_TABLE[slice[j]!]!;
    parts.push(chunk);
  }
  return parts.length === 1 ? parts[0]! : parts.join('');
}

// Multiple of 3 so intermediate chunks do not emit padding.
const B64_CHUNK_BYTES = 12288;

function base64SliceBytes(slice: Uint8Array, urlSafe: boolean): string {
  const len = slice.byteLength;
  if (len === 0) return '';
  const outLen = urlSafe ? Math.ceil((len * 4) / 3) : Math.ceil(len / 3) * 4;
  if (outLen > BUFFER_MAX_STRING_LENGTH) throw stringTooLong();
  let out: string;
  if (nativeBtoa) {
    const parts: string[] = [];
    for (let i = 0; i < len; i += B64_CHUNK_BYTES) {
      parts.push(
        nativeBtoa(latin1SliceBytes(slice.subarray(i, Math.min(i + B64_CHUNK_BYTES, len)))),
      );
    }
    out = parts.length === 1 ? parts[0]! : parts.join('');
  } else {
    let acc = '';
    let i = 0;
    for (; i + 2 < len; i += 3) {
      const t = (slice[i]! << 16) | (slice[i + 1]! << 8) | slice[i + 2]!;
      acc +=
        B64_ALPHABET[(t >> 18) & 63]! +
        B64_ALPHABET[(t >> 12) & 63]! +
        B64_ALPHABET[(t >> 6) & 63]! +
        B64_ALPHABET[t & 63]!;
    }
    if (i < len) {
      const rem = len - i;
      const t = (slice[i]! << 16) | (rem === 2 ? slice[i + 1]! << 8 : 0);
      acc += B64_ALPHABET[(t >> 18) & 63]! + B64_ALPHABET[(t >> 12) & 63]!;
      acc += rem === 2 ? `${B64_ALPHABET[(t >> 6) & 63]!}=` : '==';
    }
    out = acc;
  }
  if (!urlSafe) return out;
  return out.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function sliceByEncoding(
  buf: unknown,
  start: unknown,
  end: unknown,
  enc: CanonicalEncoding,
): string {
  const slice = parseSlice(buf, start, end);
  switch (enc) {
    case 'utf8':
      return utf8SliceBytes(slice);
    case 'ascii':
      return asciiSliceBytes(slice);
    case 'latin1':
      return latin1SliceBytes(slice);
    case 'ucs2':
    case 'utf16le':
      return ucs2SliceBytes(slice);
    case 'hex':
      return hexSliceBytes(slice);
    case 'base64':
      return base64SliceBytes(slice, false);
    case 'base64url':
      return base64SliceBytes(slice, true);
  }
}

function utf8WriteRaw(bytes: Uint8Array, str: string, offset: number, length: number): number {
  if (length <= 0 || str.length === 0) return 0;
  const limit = Math.min(str.length, length);
  let i = 0;
  for (; i < limit; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0x80) break;
    bytes[offset + i] = c;
  }
  if (i === limit) return i;
  const tail = i === 0 ? str : str.slice(i);
  const remOff = offset + i;
  const remLen = length - i;
  if (!isSharedArrayBuffer(bytes.buffer)) {
    const target =
      remOff === 0 && remLen === bytes.byteLength
        ? bytes
        : nativeUint8Subarray.call(bytes, remOff, remOff + remLen);
    return i + utf8Encoder.encodeInto(tail, target).written;
  }
  const scratchLen = Math.min(remLen, tail.length * 3);
  const scratch = new Uint8Array(scratchLen);
  const written = utf8Encoder.encodeInto(tail, scratch).written;
  bytes.set(nativeUint8Subarray.call(scratch, 0, written), remOff);
  return i + written;
}

function oneByteWriteRaw(bytes: Uint8Array, str: string, offset: number, length: number): number {
  const count = Math.min(str.length, length);
  for (let i = 0; i < count; i++) bytes[offset + i] = str.charCodeAt(i) & 0xff;
  return count;
}

function ucs2WriteRaw(bytes: Uint8Array, str: string, offset: number, length: number): number {
  const chars = Math.min(str.length, Math.floor(length / 2));
  for (let i = 0; i < chars; i++) {
    const code = str.charCodeAt(i);
    const pos = offset + i * 2;
    bytes[pos] = code & 0xff;
    bytes[pos + 1] = code >>> 8;
  }
  return chars * 2;
}

function hexWriteRaw(bytes: Uint8Array, str: string, offset: number, length: number): number {
  const maxPairs = Math.min(length, Math.floor(str.length / 2));
  let i = 0;
  for (; i < maxPairs; i++) {
    const hi = UNHEX[str.charCodeAt(i * 2) & 0xff]!;
    const lo = UNHEX[str.charCodeAt(i * 2 + 1) & 0xff]!;
    if (hi < 0 || lo < 0) break;
    bytes[offset + i] = (hi << 4) | lo;
  }
  return i;
}

function base64WriteRaw(bytes: Uint8Array, str: string, offset: number, length: number): number {
  if (length <= 0 || str.length === 0) return 0;
  let written = 0;
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;
  let qLen = 0;
  for (let i = 0; i < str.length && written < length; i++) {
    const v = B64_DECODE[str.charCodeAt(i) & 0xff]!;
    if (v < 0) {
      if (v === -2) break;
      continue;
    }
    if (qLen === 0) {
      q0 = v;
      qLen = 1;
    } else if (qLen === 1) {
      q1 = v;
      qLen = 2;
    } else if (qLen === 2) {
      q2 = v;
      qLen = 3;
    } else {
      const triple = (q0 << 18) | (q1 << 12) | (q2 << 6) | v;
      bytes[offset + written++] = (triple >> 16) & 0xff;
      if (written < length) bytes[offset + written++] = (triple >> 8) & 0xff;
      if (written < length) bytes[offset + written++] = triple & 0xff;
      qLen = 0;
    }
  }
  if (written < length && qLen >= 2) {
    bytes[offset + written++] = ((q0 << 2) | (q1 >> 4)) & 0xff;
    if (qLen === 3 && written < length) {
      bytes[offset + written++] = ((q1 << 4) | (q2 >> 2)) & 0xff;
    }
  }
  return written;
}

function writeRawByEncoding(
  bytes: Uint8Array,
  str: string,
  offset: number,
  length: number,
  enc: CanonicalEncoding,
): number {
  switch (enc) {
    case 'utf8':
      return utf8WriteRaw(bytes, str, offset, length);
    case 'ascii':
    case 'latin1':
      return oneByteWriteRaw(bytes, str, offset, length);
    case 'ucs2':
    case 'utf16le':
      return ucs2WriteRaw(bytes, str, offset, length);
    case 'hex':
      return hexWriteRaw(bytes, str, offset, length);
    case 'base64':
    case 'base64url':
      return base64WriteRaw(bytes, str, offset, length);
  }
}

function writeByEncoding(
  buf: unknown,
  str: unknown,
  offset: unknown,
  length: unknown,
  enc: CanonicalEncoding,
): number {
  const parsed =
    enc === 'utf8' || enc === 'ascii' || enc === 'latin1'
      ? parseStaticWrite(buf, str, offset, length)
      : parseBindingWrite(buf, str, offset, length);
  return writeRawByEncoding(parsed.bytes, parsed.str, parsed.offset, parsed.length, enc);
}

function makeBuffer(proto: object, size: number): Buffer {
  const u8 = new Uint8Array(Math.trunc(size));
  Object.setPrototypeOf(u8, proto);
  return u8 as unknown as Buffer;
}

function wrapBuffer(
  proto: object,
  ab: ArrayBufferLike,
  byteOffset: number,
  length?: number,
): Buffer {
  const u8 =
    length === undefined ? new Uint8Array(ab, byteOffset) : new Uint8Array(ab, byteOffset, length);
  Object.setPrototypeOf(u8, proto);
  return u8 as unknown as Buffer;
}

function fromStringImpl(proto: object, str: string, encoding: unknown): Buffer {
  let enc: CanonicalEncoding;
  if (!encoding || encoding === 'utf8' || typeof encoding !== 'string') {
    enc = 'utf8';
  } else {
    const resolved = resolveEncodingString(encoding);
    if (resolved === undefined) throw new codes.ERR_UNKNOWN_ENCODING(encoding);
    enc = resolved;
  }
  if (str.length === 0) return makeBuffer(proto, 0);
  if (enc === 'utf8') {
    const encoded = utf8Encoder.encode(str);
    Object.setPrototypeOf(encoded, proto);
    return encoded as unknown as Buffer;
  }
  const length = encodingByteLength(str, enc);
  const buf = makeBuffer(proto, length);
  const actual = writeRawByEncoding(buf, str, 0, length, enc);
  return actual < length ? wrapBuffer(proto, buf.buffer, 0, actual) : buf;
}

function fromArrayBufferImpl(
  proto: object,
  obj: ArrayBufferLike,
  byteOffset: unknown,
  length: unknown,
): Buffer {
  let off: number;
  if (byteOffset === undefined) {
    off = 0;
  } else {
    off = +(byteOffset as number);
    if (Number.isNaN(off)) off = 0;
  }
  const maxLength = getAnyArrayBufferByteLength(obj) - off;
  if (maxLength < 0) throw new codes.ERR_BUFFER_OUT_OF_BOUNDS('offset');
  let len: number | undefined;
  if (length !== undefined) {
    const num = +(length as number);
    if (num > 0) {
      if (num > maxLength) throw new codes.ERR_BUFFER_OUT_OF_BOUNDS('length');
      len = num;
    } else {
      len = 0;
    }
  }
  return wrapBuffer(proto, obj, off, len);
}

function fromArrayLikeImpl(proto: object, obj: Record<PropertyKey, unknown>): Buffer {
  const rawLen = obj.length as number;
  if (rawLen <= 0 || Number.isNaN(rawLen)) return makeBuffer(proto, 0);
  if (!Number.isFinite(rawLen) || rawLen > BUFFER_MAX_LENGTH) {
    throw new RangeError('Array buffer allocation failed');
  }
  const len = Math.trunc(rawLen);
  if (len <= 0) return makeBuffer(proto, 0);
  const u8 = new Uint8Array(len);
  u8.set(obj as unknown as ArrayLike<number>, 0);
  Object.setPrototypeOf(u8, proto);
  return u8 as unknown as Buffer;
}

function fromObjectImpl(proto: object, obj: Record<PropertyKey, unknown>): Buffer | undefined {
  if (obj.length !== undefined || isAnyArrayBuffer(obj.buffer)) {
    if (typeof obj.length !== 'number') return makeBuffer(proto, 0);
    return fromArrayLikeImpl(proto, obj);
  }
  if (obj.type === 'Buffer' && Array.isArray(obj.data)) {
    return fromArrayLikeImpl(proto, obj.data as unknown as Record<PropertyKey, unknown>);
  }
  return undefined;
}

function bufferFromImpl(
  proto: object,
  value: unknown,
  encodingOrOffset?: unknown,
  length?: unknown,
): Buffer {
  if (typeof value === 'string') return fromStringImpl(proto, value, encodingOrOffset);
  if (typeof value === 'object' && value !== null) {
    if (isAnyArrayBuffer(value)) return fromArrayBufferImpl(proto, value, encodingOrOffset, length);
    const rec = value as Record<PropertyKey, unknown>;
    const valueOfFn = rec.valueOf;
    const unboxed: unknown = valueOfFn
      ? Reflect.apply(valueOfFn as (...args: unknown[]) => unknown, value, [])
      : valueOfFn;
    if (
      unboxed != null &&
      unboxed !== value &&
      (typeof unboxed === 'string' || typeof unboxed === 'object')
    ) {
      return bufferFromImpl(proto, unboxed, encodingOrOffset, length);
    }
    const built = fromObjectImpl(proto, rec);
    if (built) return built;
    const toPrim = rec[Symbol.toPrimitive];
    if (typeof toPrim === 'function') {
      const primitive: unknown = Reflect.apply(toPrim, value, ['string']);
      if (typeof primitive === 'string') return fromStringImpl(proto, primitive, encodingOrOffset);
    }
  }
  throw new codes.ERR_INVALID_ARG_TYPE(
    'first argument',
    ['string', 'Buffer', 'ArrayBuffer', 'Array', 'Array-like Object'],
    value,
  );
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < len; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (a.byteLength === b.byteLength) return 0;
  return a.byteLength < b.byteLength ? -1 : 1;
}

function toInteger(n: unknown, defaultVal: number): number {
  const num = +(n as number);
  if (!Number.isNaN(num) && num >= Number.MIN_SAFE_INTEGER && num <= Number.MAX_SAFE_INTEGER) {
    return num % 1 === 0 ? num : Math.floor(num);
  }
  return defaultVal;
}

function fillImpl(
  buf: Uint8Array,
  valueArg: unknown,
  offsetArg: unknown,
  endArg: unknown,
  encodingArg: unknown,
): Uint8Array {
  let value = valueArg;
  let offset = offsetArg;
  let end = endArg;
  let encoding = encodingArg;
  let normalizedEncoding: CanonicalEncoding | undefined;

  if (typeof value === 'string') {
    if (offset === undefined || typeof offset === 'string') {
      encoding = offset;
      offset = 0;
      end = buf.length;
    } else if (typeof end === 'string') {
      encoding = end;
      end = buf.length;
    }
    normalizedEncoding = normalizeEncodingLoose(encoding);
    if (normalizedEncoding === undefined) {
      validateString(encoding, 'encoding');
      throw new codes.ERR_UNKNOWN_ENCODING(encoding);
    }
    if (value.length === 0) {
      value = 0;
    } else if (value.length === 1) {
      if (normalizedEncoding === 'utf8' || normalizedEncoding === 'ascii') {
        const code = value.charCodeAt(0);
        if (code < 128) value = code;
      } else if (normalizedEncoding === 'latin1') {
        value = value.charCodeAt(0);
      }
    }
  } else {
    encoding = undefined;
  }

  let off: number;
  let to: number;
  if (offset === undefined) {
    off = 0;
    to = buf.length;
  } else {
    off = validateOffset(offset, 'offset');
    to = end === undefined ? buf.length : validateOffset(end, 'end', 0, buf.length);
    if (off >= to) return buf;
  }

  const byteLen = getTypedArrayByteLength(buf);
  const fillLength = to - off;
  if (off > to || off + fillLength > byteLen) {
    throw new codes.ERR_BUFFER_OUT_OF_BOUNDS();
  }

  if (typeof value === 'number') {
    Uint8Array.prototype.fill.call(buf, value, off, to);
    return buf;
  }

  if (fillLength === 0) return buf;

  let pattern: Uint8Array | undefined;
  if (typeof value === 'string') {
    const enc = normalizedEncoding ?? 'utf8';
    const maxBytes = encodingByteLength(value, enc);
    const tmp = new Uint8Array(maxBytes);
    const actual = writeRawByEncoding(tmp, value, 0, maxBytes, enc);
    if (actual <= 0) throw new codes.ERR_INVALID_ARG_VALUE('value', value);
    pattern = actual < maxBytes ? tmp.subarray(0, actual) : tmp;
  } else if (ArrayBuffer.isView(value)) {
    const bytes = viewAsUint8(value);
    if (bytes.byteLength === 0) throw new codes.ERR_INVALID_ARG_VALUE('value', value);
    // Copy so filling a buffer with an overlapping view uses original bytes.
    pattern = new Uint8Array(bytes.byteLength);
    pattern.set(bytes);
  } else {
    // Remaining primitive/object inputs coerce via ToUint32 in C++ Buffer::Fill.
    const asByte = Number(value) >>> 0;
    Uint8Array.prototype.fill.call(buf, asByte & 0xff, off, to);
    return buf;
  }

  if (pattern.byteLength === 1) {
    Uint8Array.prototype.fill.call(buf, pattern[0]!, off, to);
    return buf;
  }
  const target = viewAsUint8(buf);
  const first = Math.min(pattern.byteLength, fillLength);
  target.set(first < pattern.byteLength ? pattern.subarray(0, first) : pattern, off);
  let filled = first;
  while (filled < fillLength) {
    const chunk = Math.min(filled, fillLength - filled);
    target.copyWithin(off + filled, off, off + chunk);
    filled += chunk;
  }
  return buf;
}

function searchBytes(
  haystack: Uint8Array,
  needle: Uint8Array,
  byteOffset: number,
  isUcs2: boolean,
  dir: boolean,
  end: unknown,
): number {
  if (typeof end !== 'number') {
    throw new codes.ERR_INVALID_ARG_TYPE('end', 'number', end);
  }
  let hLen = haystack.byteLength;
  const nLen = needle.byteLength;
  if (isUcs2 && hLen % 2 !== 0) hLen--;

  let off = Math.trunc(byteOffset);
  if (off < 0) {
    off += hLen;
    if (off < 0) {
      if (!dir && nLen !== 0) return -1;
      off = 0;
    }
  }

  let searchEnd = 0;
  if (Number.isFinite(end) && end > 0) {
    searchEnd = Math.min(Math.trunc(end), hLen);
  }
  if (isUcs2 && searchEnd % 2 !== 0) searchEnd--;

  if (nLen === 0) return Math.min(off, searchEnd);
  if (searchEnd === 0) return -1;

  if (dir) {
    if (off >= searchEnd || searchEnd - off < nLen) return -1;
    if (isUcs2) {
      if (nLen < 2) return -1;
      if (off % 2 !== 0) off++;
      const nEven = nLen % 2 === 0 ? nLen : nLen - 1;
      const limit = searchEnd - nEven;
      const n0 = needle[0]!;
      const n1 = needle[1]!;
      for (let i = off; i <= limit; i += 2) {
        if (haystack[i] !== n0 || haystack[i + 1] !== n1) continue;
        let match = true;
        for (let j = 2; j < nEven; j++) {
          if (haystack[i + j] !== needle[j]) {
            match = false;
            break;
          }
        }
        if (match) return i;
      }
      return -1;
    }
    const limit = searchEnd - nLen;
    const first = needle[0]!;
    if (nLen === 1) {
      for (let i = off; i <= limit; i++) if (haystack[i] === first) return i;
      return -1;
    }
    for (let i = off; i <= limit; i++) {
      if (haystack[i] !== first) continue;
      let match = true;
      for (let j = 1; j < nLen; j++) {
        if (haystack[i + j] !== needle[j]) {
          match = false;
          break;
        }
      }
      if (match) return i;
    }
    return -1;
  }

  if (searchEnd < nLen) return -1;
  if (isUcs2) {
    if (nLen < 2) return -1;
    const nEven = nLen % 2 === 0 ? nLen : nLen - 1;
    let start = off % 2 === 0 ? off : off - 1;
    const maxStart = searchEnd - nEven;
    if (start > maxStart) start = maxStart;
    const n0 = needle[0]!;
    const n1 = needle[1]!;
    for (let i = start; i >= 0; i -= 2) {
      if (haystack[i] !== n0 || haystack[i + 1] !== n1) continue;
      let match = true;
      for (let j = 2; j < nEven; j++) {
        if (haystack[i + j] !== needle[j]) {
          match = false;
          break;
        }
      }
      if (match) return i;
    }
    return -1;
  }
  let start = off;
  const maxStart = searchEnd - nLen;
  if (start > maxStart) start = maxStart;
  const first = needle[0]!;
  if (nLen === 1) {
    for (let i = start; i >= 0; i--) if (haystack[i] === first) return i;
    return -1;
  }
  for (let i = start; i >= 0; i--) {
    if (haystack[i] !== first) continue;
    let match = true;
    for (let j = 1; j < nLen; j++) {
      if (haystack[i + j] !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

const SINGLE_BYTE_NEEDLE = new Uint8Array(1);

function bidirectionalIndexOf(
  buffer: unknown,
  val: unknown,
  byteOffsetArg: unknown,
  end: unknown,
  encodingArg: unknown,
  dir: boolean,
): number {
  if (!ArrayBuffer.isView(buffer)) {
    throw new codes.ERR_INVALID_ARG_TYPE('buffer', ['Buffer', 'TypedArray', 'DataView'], buffer);
  }
  let byteOffset = byteOffsetArg;
  let encoding = encodingArg;
  if (typeof byteOffset === 'string') {
    encoding = byteOffset;
    byteOffset = undefined;
  } else if ((byteOffset as number) > 0x7fffffff) {
    byteOffset = 0x7fffffff;
  } else if ((byteOffset as number) < -0x80000000) {
    byteOffset = -0x80000000;
  }
  let off = +(byteOffset as number);
  if (Number.isNaN(off)) {
    const lenProp = Reflect.get(buffer, 'length') as number | undefined;
    off = dir ? 0 : lenProp || buffer.byteLength;
  }

  const haystack = viewAsUint8(buffer);
  if (typeof val === 'number') {
    SINGLE_BYTE_NEEDLE[0] = (val >>> 0) & 0xff;
    return searchBytes(haystack, SINGLE_BYTE_NEEDLE, off, false, dir, end);
  }

  const enc = encoding === undefined ? 'utf8' : getEncoding(encoding);
  if (typeof val === 'string') {
    if (enc === undefined) throw new codes.ERR_UNKNOWN_ENCODING(encoding);
    const isUcs2 = enc === 'ucs2' || enc === 'utf16le';
    let needle: Uint8Array;
    if (val.length === 0) {
      needle = new Uint8Array(0);
    } else if (enc === 'utf8') {
      needle = utf8Encoder.encode(val);
    } else {
      const maxBytes = encodingByteLength(val, enc);
      const tmp = new Uint8Array(maxBytes);
      const actual = writeRawByEncoding(tmp, val, 0, maxBytes, enc);
      needle = actual < maxBytes ? tmp.subarray(0, actual) : tmp;
    }
    return searchBytes(haystack, needle, off, isUcs2, dir, end);
  }

  if (isUint8Array(val)) {
    const isUcs2 = enc === 'ucs2' || enc === 'utf16le';
    return searchBytes(haystack, viewAsUint8(val), off, isUcs2, dir, end);
  }

  throw new codes.ERR_INVALID_ARG_TYPE('value', ['number', 'string', 'Buffer', 'Uint8Array'], val);
}

function adjustOffset(offsetArg: unknown, length: number): number {
  let offset = Math.trunc(offsetArg as number);
  if (offset === 0) return 0;
  if (offset < 0) {
    offset += length;
    return offset > 0 ? offset : 0;
  }
  if (offset < length) return offset;
  return Number.isNaN(offset) ? 0 : length;
}

const STREAM_CHUNK_BYTES = 8 * 1024 * 1024;

function chunkIsAscii(bytes: Uint8Array, start: number, end: number): boolean {
  let i = start;
  const misalign = (bytes.byteOffset + i) & 3;
  if (misalign !== 0) {
    const head = Math.min(end, i + (4 - misalign));
    for (; i < head; i++) if ((bytes[i]! & 0x80) !== 0) return false;
  }
  const words = Math.floor((end - i) / 4);
  if (words > 0) {
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset + i, words);
    for (let w = 0; w < words; w++) if ((u32[w]! & 0x80808080) !== 0) return false;
    i += words * 4;
  }
  for (; i < end; i++) if ((bytes[i]! & 0x80) !== 0) return false;
  return true;
}

function stringLengthUtf8(bytes: Uint8Array): number {
  if (bytes.byteLength <= STREAM_CHUNK_BYTES) {
    return nativeTextDecode.call(utf8Decoder, unsharedBytes(bytes)).length;
  }
  const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  let total = 0;
  let pending = false;
  for (let off = 0; off < bytes.byteLength; off += STREAM_CHUNK_BYTES) {
    const end = Math.min(off + STREAM_CHUNK_BYTES, bytes.byteLength);
    if (!pending && chunkIsAscii(bytes, off, end)) {
      total += end - off;
      continue;
    }
    const isLast = end === bytes.byteLength;
    const chunk = unsharedBytes(bytes.subarray(off, end));
    total += decoder.decode(chunk, {
      stream: !isLast,
    }).length;
    pending = !isLast && chunk[chunk.byteLength - 1]! >= 0x80;
  }
  return total;
}

export function stringLength(input: unknown, encoding: unknown = 'utf8'): number {
  let bytes: Uint8Array | undefined;
  let length: number;
  if (isTypedArray(input)) {
    length = getTypedArrayByteLength(input);
    if (length > 0) bytes = viewAsUint8(input);
  } else if (isAnyArrayBuffer(input)) {
    length = getAnyArrayBufferByteLength(input);
    if (length > 0) bytes = new Uint8Array(input);
  } else {
    throw new codes.ERR_INVALID_ARG_TYPE('input', ['ArrayBuffer', 'Buffer', 'TypedArray'], input);
  }
  const encStr = validateString(encoding, 'encoding');
  const enc = resolveEncodingString(encStr);
  if (enc === undefined) throw new codes.ERR_UNKNOWN_ENCODING(encoding);
  switch (enc) {
    case 'utf8':
      return bytes ? stringLengthUtf8(bytes) : 0;
    case 'ucs2':
    case 'utf16le':
      return Math.floor(length / 2);
    case 'hex':
      return length * 2;
    case 'base64':
      return Math.ceil(length / 3) * 4;
    case 'base64url':
      return Math.ceil((length * 4) / 3);
    case 'latin1':
    case 'ascii':
      return length;
  }
}

// ---------- numeric read/write ----------

function boundsError(value: unknown, length: number, type?: string): never {
  if (typeof value !== 'number' || Math.floor(value) !== value) {
    validateNumber(value, type ?? 'offset');
    throw new codes.ERR_OUT_OF_RANGE(type || 'offset', 'an integer', value);
  }
  if (length < 0) throw new codes.ERR_BUFFER_OUT_OF_BOUNDS();
  throw new codes.ERR_OUT_OF_RANGE(type || 'offset', `>= ${type ? 1 : 0} and <= ${length}`, value);
}

function checkBounds(buf: Uint8Array, offset: unknown, lastIndex: number): number {
  const off = validateNumber(offset, 'offset');
  if (!Number.isInteger(off) || off < 0 || off + lastIndex >= buf.length) {
    boundsError(off, buf.length - (lastIndex + 1));
  }
  return off;
}

function checkInt(
  value: unknown,
  min: number | bigint,
  max: number | bigint,
  buf: Uint8Array,
  offset: unknown,
  lastIndex: number,
): number {
  if ((value as number) > (max as number) || (value as number) < (min as number)) {
    const n = typeof min === 'bigint' ? 'n' : '';
    let range: string;
    if (lastIndex > 3) {
      if (min === 0 || min === 0n) {
        range = `>= 0${n} and < 2${n} ** ${(lastIndex + 1) * 8}${n}`;
      } else {
        const bits = (lastIndex + 1) * 8 - 1;
        range = `>= -(2${n} ** ${bits}${n}) and < 2${n} ** ${bits}${n}`;
      }
    } else {
      range = `>= ${min}${n} and <= ${max}${n}`;
    }
    throw new codes.ERR_OUT_OF_RANGE('value', range, value);
  }
  return checkBounds(buf, offset, lastIndex);
}

function validateByteLength(byteLength: unknown): 1 | 2 | 3 | 4 | 5 | 6 {
  if (
    byteLength === 1 ||
    byteLength === 2 ||
    byteLength === 3 ||
    byteLength === 4 ||
    byteLength === 5 ||
    byteLength === 6
  ) {
    return byteLength;
  }
  boundsError(byteLength, 6, 'byteLength');
}

function readUnsignedLE(buf: Uint8Array, offset: unknown, size: number): number {
  const off = checkBounds(buf, offset === undefined ? 0 : offset, size - 1);
  let val = 0;
  let mul = 1;
  for (let i = 0; i < size; i++) {
    val += buf[off + i]! * mul;
    mul *= 256;
  }
  return val;
}

function readUnsignedBE(buf: Uint8Array, offset: unknown, size: number): number {
  const off = checkBounds(buf, offset === undefined ? 0 : offset, size - 1);
  let val = 0;
  for (let i = 0; i < size; i++) val = val * 256 + buf[off + i]!;
  return val;
}

function asSigned(val: number, size: number): number {
  const limit = 2 ** (size * 8 - 1);
  return val >= limit ? val - limit * 2 : val;
}

function writeIntLEImpl(
  buf: Uint8Array,
  rawValue: unknown,
  offset: unknown,
  size: number,
  min: number,
  max: number,
): number {
  const value = +(rawValue as number);
  let off: number;
  if (size === 1) {
    const o = validateNumber(offset, 'offset');
    if (value > max || value < min) {
      throw new codes.ERR_OUT_OF_RANGE('value', `>= ${min} and <= ${max}`, value);
    }
    if (!Number.isInteger(o) || o < 0 || o >= buf.length) boundsError(o, buf.length - 1);
    buf[o] = value;
    return o + 1;
  }
  off = checkInt(value, min, max, buf, offset, size - 1);
  let lo = value >>> 0;
  const loBytes = Math.min(size, 4);
  for (let i = 0; i < loBytes; i++) {
    buf[off + i] = lo & 0xff;
    lo >>>= 8;
  }
  if (size > 4) {
    let hi = Math.floor(value * 2 ** -32);
    for (let i = 4; i < size; i++) {
      buf[off + i] = hi & 0xff;
      hi >>>= 8;
    }
  }
  return off + size;
}

function writeIntBEImpl(
  buf: Uint8Array,
  rawValue: unknown,
  offset: unknown,
  size: number,
  min: number,
  max: number,
): number {
  if (size === 1) return writeIntLEImpl(buf, rawValue, offset, 1, min, max);
  const value = +(rawValue as number);
  const off = checkInt(value, min, max, buf, offset, size - 1);
  let lo = value >>> 0;
  const loBytes = Math.min(size, 4);
  for (let i = 0; i < loBytes; i++) {
    buf[off + size - 1 - i] = lo & 0xff;
    lo >>>= 8;
  }
  if (size > 4) {
    let hi = Math.floor(value * 2 ** -32);
    for (let i = 4; i < size; i++) {
      buf[off + size - 1 - i] = hi & 0xff;
      hi >>>= 8;
    }
  }
  return off + size;
}

const uMax = [0, 0xff, 0xffff, 0xffffff, 0xffffffff, 0xffffffffff, 0xffffffffffff];
const sMin = [0, -0x80, -0x8000, -0x800000, -0x80000000, -0x8000000000, -0x800000000000];
const sMax = [0, 0x7f, 0x7fff, 0x7fffff, 0x7fffffff, 0x7fffffffff, 0x7fffffffffff];

const scratchView = new DataView(new ArrayBuffer(8));
const scratchBytes = new Uint8Array(scratchView.buffer);

function readFloatImpl(buf: Uint8Array, offset: unknown, le: boolean, f64: boolean): number {
  const size = f64 ? 8 : 4;
  const off = checkBounds(buf, offset === undefined ? 0 : offset, size - 1);
  for (let i = 0; i < size; i++) scratchBytes[i] = buf[off + i]!;
  return f64 ? scratchView.getFloat64(0, le) : scratchView.getFloat32(0, le);
}

function writeFloatImpl(
  buf: Uint8Array,
  value: unknown,
  offset: unknown,
  le: boolean,
  f64: boolean,
): number {
  const num = +(value as number);
  const size = f64 ? 8 : 4;
  const off = checkBounds(buf, offset === undefined ? 0 : offset, size - 1);
  if (f64) scratchView.setFloat64(0, num, le);
  else scratchView.setFloat32(0, num, le);
  for (let i = 0; i < size; i++) buf[off + i] = scratchBytes[i]!;
  return off + size;
}

function readBigImpl(buf: Uint8Array, offset: unknown, le: boolean, signed: boolean): bigint {
  const off = checkBounds(buf, offset === undefined ? 0 : offset, 7);
  for (let i = 0; i < 8; i++) scratchBytes[i] = buf[off + i]!;
  return signed ? scratchView.getBigInt64(0, le) : scratchView.getBigUint64(0, le);
}

function writeBigImpl(
  buf: Uint8Array,
  value: unknown,
  offset: unknown,
  le: boolean,
  min: bigint,
  max: bigint,
): number {
  const off = checkInt(value, min, max, buf, offset === undefined ? 0 : offset, 7);
  // Intentional `&` with bigint to surface native cannot-mix TypeError on bad types.
  let lo = Number((value as bigint) & 0xffffffffn);
  let hi = Number(((value as bigint) >> 32n) & 0xffffffffn);
  if (le) {
    for (let i = 0; i < 4; i++) {
      buf[off + i] = lo & 0xff;
      lo >>>= 8;
    }
    for (let i = 4; i < 8; i++) {
      buf[off + i] = hi & 0xff;
      hi >>>= 8;
    }
  } else {
    for (let i = 7; i >= 4; i--) {
      buf[off + i] = lo & 0xff;
      lo >>>= 8;
    }
    for (let i = 3; i >= 0; i--) {
      buf[off + i] = hi & 0xff;
      hi >>>= 8;
    }
  }
  return off + 8;
}

// ---------- inspect ----------

const arrayIndexRe = /^(?:0|[1-9]\d*)$/;

const MAX_INSPECT_OWN_NAMES_LEN = 65536;

function ownNonIndexKeys(value: Uint8Array, showHidden: boolean): PropertyKey[] {
  const keys: PropertyKey[] = [];
  // Pure JS lacks V8's C++ non-index enumeration: getOwnPropertyNames allocates
  // a string per typed-array element, so bound it and skip the leading indices.
  const taLen = isTypedArray(value) ? getTypedArrayLength(value) : -1;
  if (taLen <= MAX_INSPECT_OWN_NAMES_LEN) {
    const names = Object.getOwnPropertyNames(value);
    const start = taLen >= 0 ? taLen : 0;
    for (let i = start; i < names.length; i++) {
      const key = names[i]!;
      if (taLen < 0 && arrayIndexRe.test(key) && Number(key) <= 4294967294) continue;
      if (!showHidden) {
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc?.enumerable) continue;
      }
      keys.push(key);
    }
  }
  for (const sym of Object.getOwnPropertySymbols(value)) {
    if (!showHidden) {
      const desc = Object.getOwnPropertyDescriptor(value, sym);
      if (!desc?.enumerable) continue;
    }
    keys.push(sym);
  }
  return keys;
}

function bufferInspect(
  this: Uint8Array,
  _recurseTimes?: unknown,
  ctx?: Record<string, unknown>,
  inspectFn?: (value: unknown, opts?: Record<string, unknown>) => string,
): string {
  const max = getInspectMaxBytes();
  const len = this.length;
  const actualMax = Math.min(max, len);
  const remaining = len - max;
  let str = sliceByEncoding(this, 0, actualMax, 'hex')
    .replace(/(.{2})/g, '$1 ')
    .trim();
  if (remaining > 0) {
    str += ` ... ${remaining} more byte${remaining > 1 ? 's' : ''}`;
  }
  if (ctx && typeof ctx === 'object') {
    const keys = ownNonIndexKeys(this, Boolean(ctx.showHidden));
    if (keys.length > 0) {
      const obj: Record<PropertyKey, unknown> = Object.create(null);
      for (const key of keys) obj[key] = Reflect.get(this, key);
      if (len !== 0) str += ', ';
      const runInspect = typeof inspectFn === 'function' ? inspectFn : fallbackInspect;
      const rendered = runInspect(obj, {
        ...ctx,
        breakLength: Number.POSITIVE_INFINITY,
        compact: true,
      });
      const prefix = '[Object: null prototype] { ';
      if (rendered.startsWith(prefix) && rendered.endsWith(' }')) {
        str += rendered.slice(prefix.length, -2);
      } else if (rendered.startsWith('{ ') && rendered.endsWith(' }')) {
        str += rendered.slice(2, -2);
      } else {
        str += rendered;
      }
    }
  }
  let constructorName = 'Buffer';
  try {
    const ctor: unknown = Reflect.get(this, 'constructor');
    if (typeof ctor === 'function' && Object.prototype.hasOwnProperty.call(ctor, 'name')) {
      constructorName = ctor.name;
    }
  } catch {
    // Fall back to default name if constructor lookup throws.
  }
  return `<${constructorName} ${str}>`;
}

// ---------- constructor deprecation ----------

const BUFFER_DEPRECATION =
  'Buffer() is deprecated due to security and usability ' +
  'issues. Please use the Buffer.alloc(), ' +
  'Buffer.allocUnsafe(), or Buffer.from() methods instead.';

let bufferWarningEmitted = false;
let emittingBufferWarning = false;
let nodeModulesCheckCounter = 0;

export function resetBufferDeprecationState(): void {
  bufferWarningEmitted = false;
  emittingBufferWarning = false;
  nodeModulesCheckCounter = 0;
}

function hasPendingDeprecation(proc: ReturnType<typeof activeProcess>): boolean {
  const envVal = proc.env?.NODE_PENDING_DEPRECATION;
  if (envVal && envVal !== '0') return true;
  if (Array.isArray(proc.execArgv) && proc.execArgv.includes('--pending-deprecation')) return true;
  return false;
}

function classifyGuestFrame(name: string): boolean | undefined {
  if (name.startsWith('guest:')) {
    return /[\\/]node_modules[\\/]/.test(name);
  }
  const modIdx = name.indexOf('/__modules__/');
  if (modIdx !== -1) {
    let decoded = name.slice(modIdx);
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Fall back to undecoded substring check.
    }
    return /[\\/]node_modules[\\/]/.test(decoded);
  }
  return undefined;
}

function isCallerInsideNodeModules(): boolean {
  const hadOwnPrepare = Object.prototype.hasOwnProperty.call(Error, 'prepareStackTrace');
  const prev = Error.prepareStackTrace;
  const prevLimit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 20;
    Error.prepareStackTrace = (_err, frames) => frames;
    const holder: { stack?: unknown } = {};
    Error.captureStackTrace(holder, isCallerInsideNodeModules);
    const frames = holder.stack;
    if (Array.isArray(frames)) {
      for (const frame of frames) {
        if (!frame || typeof frame !== 'object') continue;
        const cs = frame as NodeJS.CallSite & { getScriptNameOrSourceURL?: () => string | null };
        const name: unknown =
          (typeof cs.getScriptNameOrSourceURL === 'function'
            ? cs.getScriptNameOrSourceURL()
            : undefined) || (typeof cs.getFileName === 'function' ? cs.getFileName() : undefined);
        if (typeof name === 'string') {
          const hit = classifyGuestFrame(name);
          if (hit !== undefined) return hit;
        }
      }
    } else if (typeof frames === 'string') {
      // Nested inside another prepareStackTrace: V8 bypasses ours and formats a string.
      const match = /(?:guest:|https?:\/\/[^\s)]*\/__modules__\/)[^\s)]+/.exec(frames);
      if (match) return classifyGuestFrame(match[0]) ?? false;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (hadOwnPrepare) {
      Error.prepareStackTrace = prev;
    } else {
      Reflect.deleteProperty(Error, 'prepareStackTrace');
    }
    Error.stackTraceLimit = prevLimit;
  }
}

function showFlaggedDeprecation(): void {
  if (bufferWarningEmitted || emittingBufferWarning) return;
  if (++nodeModulesCheckCounter > 10000) return;
  const proc = activeProcess();
  if (typeof proc.emitWarning !== 'function') return;
  emittingBufferWarning = true;
  try {
    if (!hasPendingDeprecation(proc) && isCallerInsideNodeModules()) return;
    bufferWarningEmitted = true;
    Reflect.apply(proc.emitWarning, proc, [BUFFER_DEPRECATION, 'DeprecationWarning', 'DEP0005']);
  } finally {
    emittingBufferWarning = false;
  }
}

// ---------- patching ----------

type BufferConstructorLike = typeof BaseBuffer;

function assignMethods(target: object, props: Record<PropertyKey, unknown>): void {
  const named = new Set<unknown>();
  for (const key of Reflect.ownKeys(props)) {
    const value = props[key];
    // Preserve first-seen names against minification for errors/introspection
    // (toLocaleString and Uint aliases share their primary's implementation).
    if (typeof key === 'string' && typeof value === 'function' && !named.has(value)) {
      named.add(value);
      Object.defineProperty(value, 'name', { value: key, configurable: true });
    }
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}

function patchPrototype(proto: object, isBufferFn: (value: unknown) => boolean): void {
  setFastBufferProto(proto);
  const toStringFn = function (
    this: unknown,
    encoding?: unknown,
    start?: unknown,
    end?: unknown,
  ): string {
    if (arguments.length === 0) {
      if (this === null || this === undefined) {
        throw new TypeError(`Cannot read properties of ${String(this)} (reading 'length')`);
      }
      if (isUnshadowedUint8(this)) return utf8SliceBytes(this);
      return sliceByEncoding(this, 0, Reflect.get(Object(this), 'length'), 'utf8');
    }
    const fast = isUnshadowedUint8(this);
    const bufferLength = fast ? this.byteLength : getTypedArrayLength(this);
    let from: number;
    if ((start as number) <= 0) {
      from = 0;
    } else if ((start as number) >= bufferLength) {
      return '';
    } else {
      from = Math.trunc(start as number) || 0;
    }
    let to: number;
    if (end === undefined || (end as number) > bufferLength) {
      to = bufferLength;
    } else {
      to = Math.trunc(end as number) || 0;
    }
    if (to <= from) return '';
    if (encoding === undefined || encoding === 'utf8' || encoding === 'utf-8') {
      if (fast) {
        return utf8SliceBytes(
          from === 0 && to === bufferLength ? this : nativeUint8Subarray.call(this, from, to),
        );
      }
      return sliceByEncoding(this, from, to, 'utf8');
    }
    const enc = getEncoding(encoding);
    if (enc === undefined) throw new codes.ERR_UNKNOWN_ENCODING(encoding);
    return sliceByEncoding(this, from, to, enc);
  };

  const methods: Record<PropertyKey, unknown> = {
    toString: toStringFn,
    toLocaleString: toStringFn,
    equals: function (this: unknown, otherBuffer: unknown): boolean {
      if (!isUint8Array(otherBuffer)) {
        throw new codes.ERR_INVALID_ARG_TYPE('otherBuffer', ['Buffer', 'Uint8Array'], otherBuffer);
      }
      if (this === otherBuffer) return true;
      const len = getTypedArrayByteLength(this);
      if (len !== getTypedArrayByteLength(otherBuffer)) return false;
      return len === 0 || compareBytes(requireBufferBytes(this), viewAsUint8(otherBuffer)) === 0;
    },
    compare: function (
      this: unknown,
      target: unknown,
      targetStart?: unknown,
      targetEnd?: unknown,
      sourceStart?: unknown,
      sourceEnd?: unknown,
    ): number {
      if (!isUint8Array(target)) {
        throw new codes.ERR_INVALID_ARG_TYPE('target', ['Buffer', 'Uint8Array'], target);
      }
      if (arguments.length === 1) {
        return compareBytes(requireBufferBytes(this), viewAsUint8(target));
      }
      const ts = targetStart === undefined ? 0 : validateOffset(targetStart, 'targetStart');
      const te =
        targetEnd === undefined
          ? target.length
          : validateOffset(targetEnd, 'targetEnd', 0, target.length);
      const ss = sourceStart === undefined ? 0 : validateOffset(sourceStart, 'sourceStart');
      const selfLen = (this as Uint8Array).length;
      const se =
        sourceEnd === undefined ? selfLen : validateOffset(sourceEnd, 'sourceEnd', 0, selfLen);
      if (ss >= se) return ts >= te ? 0 : -1;
      if (ts >= te) return 1;
      const src = requireBufferBytes(this);
      const tgt = viewAsUint8(target);
      if (se > src.byteLength || te > tgt.byteLength) throw indexOutOfRange();
      return compareBytes(src.subarray(ss, se), tgt.subarray(ts, te));
    },
    copy: function (
      this: unknown,
      target: unknown,
      targetStart?: unknown,
      sourceStart?: unknown,
      sourceEnd?: unknown,
    ): number {
      if (!ArrayBuffer.isView(this)) {
        throw new codes.ERR_INVALID_ARG_TYPE('source', ['Buffer', 'Uint8Array'], this);
      }
      if (!ArrayBuffer.isView(target)) {
        throw new codes.ERR_INVALID_ARG_TYPE('target', ['Buffer', 'Uint8Array'], target);
      }
      const ts =
        targetStart === undefined
          ? 0
          : Number.isInteger(targetStart)
            ? (targetStart as number)
            : toInteger(targetStart, 0);
      if (ts < 0) throw new codes.ERR_OUT_OF_RANGE('targetStart', '>= 0', ts);
      const ss =
        sourceStart === undefined
          ? 0
          : Number.isInteger(sourceStart)
            ? (sourceStart as number)
            : toInteger(sourceStart, 0);
      const srcLen = this.byteLength;
      if (ss < 0 || ss > srcLen) {
        throw new codes.ERR_OUT_OF_RANGE('sourceStart', `>= 0 && <= ${srcLen}`, ss);
      }
      let se =
        sourceEnd === undefined
          ? this.byteLength
          : Number.isInteger(sourceEnd)
            ? (sourceEnd as number)
            : toInteger(sourceEnd, 0);
      if (se < 0) throw new codes.ERR_OUT_OF_RANGE('sourceEnd', '>= 0', se);
      const srcView = viewAsUint8(this);
      const tgtView = viewAsUint8(target);
      const liveSrcLen = srcView.byteLength;
      const tgtLen = tgtView.byteLength;
      if (ts >= tgtLen || ss >= se || ss >= liveSrcLen) return 0;
      if (se - ss > tgtLen - ts) se = ss + tgtLen - ts;
      let nb = se - ss;
      const remaining = liveSrcLen - ss;
      if (nb > remaining) nb = remaining;
      if (nb <= 0) return 0;
      tgtView.set(srcView.subarray(ss, ss + nb), ts);
      return nb;
    },
    indexOf: function (
      this: Uint8Array,
      val: unknown,
      offset?: unknown,
      end?: unknown,
      encoding?: unknown,
    ): number {
      let e = end;
      let enc = encoding;
      if (typeof e === 'string') {
        enc = e;
        e = this.length;
      } else if (e === undefined) {
        e = this.length;
      }
      return bidirectionalIndexOf(this, val, offset, e, enc, true);
    },
    lastIndexOf: function (
      this: Uint8Array,
      val: unknown,
      offset?: unknown,
      end?: unknown,
      encoding?: unknown,
    ): number {
      let e = end;
      let enc = encoding;
      if (typeof e === 'string') {
        enc = e;
        e = this.length;
      } else if (e === undefined) {
        e = this.length;
      }
      return bidirectionalIndexOf(this, val, offset, e, enc, false);
    },
    includes: function (
      this: Uint8Array,
      val: unknown,
      offset?: unknown,
      end?: unknown,
      encoding?: unknown,
    ): boolean {
      let e = end;
      let enc = encoding;
      if (typeof e === 'string') {
        enc = e;
        e = this.length;
      } else if (e === undefined) {
        e = this.length;
      }
      return bidirectionalIndexOf(this, val, offset, e, enc, true) !== -1;
    },
    fill: function (
      this: Uint8Array,
      value: unknown,
      offset?: unknown,
      end?: unknown,
      encoding?: unknown,
    ): Uint8Array {
      return fillImpl(this, value, offset, end, encoding);
    },
    write: function (
      this: unknown,
      str: unknown,
      offset?: unknown,
      length?: unknown,
      encoding?: unknown,
    ): number {
      const fast = isUnshadowedUint8(this);
      const bufferLength = fast ? this.byteLength : getTypedArrayLength(this);
      if (offset === undefined) {
        if (fast && typeof str === 'string') return utf8WriteRaw(this, str, 0, bufferLength);
        return writeByEncoding(this, str, 0, bufferLength, 'utf8');
      }
      let off: number;
      let len: number;
      let enc = encoding;
      if (length === undefined && typeof offset === 'string') {
        enc = offset;
        len = bufferLength;
        off = 0;
      } else {
        off = validateOffset(offset, 'offset', 0, bufferLength);
        const remaining = bufferLength - off;
        if (length === undefined) {
          len = remaining;
        } else if (typeof length === 'string') {
          enc = length;
          len = remaining;
        } else {
          len = validateOffset(length, 'length', 0, bufferLength);
          if (len > remaining) len = remaining;
        }
      }
      if (!enc || enc === 'utf8' || enc === 'utf-8') {
        if (fast && typeof str === 'string') return utf8WriteRaw(this, str, off, len);
        return writeByEncoding(this, str, off, len, 'utf8');
      }
      if (enc === 'ascii') return writeByEncoding(this, str, off, len, 'ascii');
      const resolved = getEncoding(enc);
      if (resolved === undefined) throw new codes.ERR_UNKNOWN_ENCODING(enc);
      return writeByEncoding(this, str, off, len, resolved);
    },
    toJSON: function (this: Uint8Array): { type: 'Buffer'; data: number[] } {
      const len = getTypedArrayLength(this);
      if (len > 0) {
        const data = new Array<number>(len);
        for (let i = 0; i < len; i++) data[i] = this[i]!;
        return { type: 'Buffer', data };
      }
      return { type: 'Buffer', data: [] };
    },
    subarray: function (this: Uint8Array, start?: unknown, end?: unknown): Buffer {
      const srcLen = getTypedArrayLength(this);
      const s = adjustOffset(start, srcLen);
      const e = end !== undefined ? adjustOffset(end, srcLen) : srcLen;
      const newLen = e > s ? e - s : 0;
      return wrapBuffer(proto, this.buffer, this.byteOffset + s, newLen);
    },
    slice: function (this: Uint8Array, start?: number, end?: number): Uint8Array {
      return this.subarray(start, end);
    },
    swap16: function (this: Uint8Array): Uint8Array {
      const len = getTypedArrayLength(this);
      if (len % 2 !== 0) throw new codes.ERR_INVALID_BUFFER_SIZE('16-bits');
      for (let i = 0; i < len; i += 2) {
        const tmp = this[i]!;
        this[i] = this[i + 1]!;
        this[i + 1] = tmp;
      }
      return this;
    },
    swap32: function (this: Uint8Array): Uint8Array {
      const len = getTypedArrayLength(this);
      if (len % 4 !== 0) throw new codes.ERR_INVALID_BUFFER_SIZE('32-bits');
      for (let i = 0; i < len; i += 4) {
        const a = this[i]!;
        const b = this[i + 1]!;
        this[i] = this[i + 3]!;
        this[i + 1] = this[i + 2]!;
        this[i + 2] = b;
        this[i + 3] = a;
      }
      return this;
    },
    swap64: function (this: Uint8Array): Uint8Array {
      const len = getTypedArrayLength(this);
      if (len % 8 !== 0) throw new codes.ERR_INVALID_BUFFER_SIZE('64-bits');
      for (let i = 0; i < len; i += 8) {
        for (let j = 0; j < 4; j++) {
          const tmp = this[i + j]!;
          this[i + j] = this[i + 7 - j]!;
          this[i + 7 - j] = tmp;
        }
      }
      return this;
    },
    inspect: bufferInspect,
    [customInspectSymbol]: bufferInspect,

    readBigUInt64LE: function (this: Uint8Array, offset?: unknown): bigint {
      return readBigImpl(this, offset, true, false);
    },
    readBigUInt64BE: function (this: Uint8Array, offset?: unknown): bigint {
      return readBigImpl(this, offset, false, false);
    },
    readBigInt64LE: function (this: Uint8Array, offset?: unknown): bigint {
      return readBigImpl(this, offset, true, true);
    },
    readBigInt64BE: function (this: Uint8Array, offset?: unknown): bigint {
      return readBigImpl(this, offset, false, true);
    },
    writeBigUInt64LE: function (this: Uint8Array, value: unknown, offset?: unknown): number {
      return writeBigImpl(this, value, offset, true, 0n, 0xffffffffffffffffn);
    },
    writeBigUInt64BE: function (this: Uint8Array, value: unknown, offset?: unknown): number {
      return writeBigImpl(this, value, offset, false, 0n, 0xffffffffffffffffn);
    },
    writeBigInt64LE: function (this: Uint8Array, value: unknown, offset?: unknown): number {
      return writeBigImpl(this, value, offset, true, -0x8000000000000000n, 0x7fffffffffffffffn);
    },
    writeBigInt64BE: function (this: Uint8Array, value: unknown, offset?: unknown): number {
      return writeBigImpl(this, value, offset, false, -0x8000000000000000n, 0x7fffffffffffffffn);
    },

    readUIntLE: function (this: Uint8Array, offset: unknown, byteLength: unknown): number {
      if (offset === undefined) throw new codes.ERR_INVALID_ARG_TYPE('offset', 'number', offset);
      return readUnsignedLE(this, offset, validateByteLength(byteLength));
    },
    readUIntBE: function (this: Uint8Array, offset: unknown, byteLength: unknown): number {
      if (offset === undefined) throw new codes.ERR_INVALID_ARG_TYPE('offset', 'number', offset);
      return readUnsignedBE(this, offset, validateByteLength(byteLength));
    },
    readUInt8: function (this: Uint8Array, offset?: unknown): number {
      return readUnsignedLE(this, offset, 1);
    },
    readUInt16LE: function (this: Uint8Array, offset?: unknown): number {
      return readUnsignedLE(this, offset, 2);
    },
    readUInt16BE: function (this: Uint8Array, offset?: unknown): number {
      return readUnsignedBE(this, offset, 2);
    },
    readUInt32LE: function (this: Uint8Array, offset?: unknown): number {
      return readUnsignedLE(this, offset, 4);
    },
    readUInt32BE: function (this: Uint8Array, offset?: unknown): number {
      return readUnsignedBE(this, offset, 4);
    },

    readIntLE: function (this: Uint8Array, offset: unknown, byteLength: unknown): number {
      if (offset === undefined) throw new codes.ERR_INVALID_ARG_TYPE('offset', 'number', offset);
      const size = validateByteLength(byteLength);
      return asSigned(readUnsignedLE(this, offset, size), size);
    },
    readIntBE: function (this: Uint8Array, offset: unknown, byteLength: unknown): number {
      if (offset === undefined) throw new codes.ERR_INVALID_ARG_TYPE('offset', 'number', offset);
      const size = validateByteLength(byteLength);
      return asSigned(readUnsignedBE(this, offset, size), size);
    },
    readInt8: function (this: Uint8Array, offset?: unknown): number {
      return asSigned(readUnsignedLE(this, offset, 1), 1);
    },
    readInt16LE: function (this: Uint8Array, offset?: unknown): number {
      return asSigned(readUnsignedLE(this, offset, 2), 2);
    },
    readInt16BE: function (this: Uint8Array, offset?: unknown): number {
      return asSigned(readUnsignedBE(this, offset, 2), 2);
    },
    readInt32LE: function (this: Uint8Array, offset?: unknown): number {
      return readUnsignedLE(this, offset, 4) | 0;
    },
    readInt32BE: function (this: Uint8Array, offset?: unknown): number {
      return readUnsignedBE(this, offset, 4) | 0;
    },

    writeUIntLE: function (
      this: Uint8Array,
      value: unknown,
      offset: unknown,
      byteLength: unknown,
    ): number {
      const size = validateByteLength(byteLength);
      return writeIntLEImpl(this, value, offset, size, 0, uMax[size]!);
    },
    writeUIntBE: function (
      this: Uint8Array,
      value: unknown,
      offset: unknown,
      byteLength: unknown,
    ): number {
      const size = validateByteLength(byteLength);
      return writeIntBEImpl(this, value, offset, size, 0, uMax[size]!);
    },
    writeUInt8: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntLEImpl(this, value, offset, 1, 0, 0xff);
    },
    writeUInt16LE: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntLEImpl(this, value, offset, 2, 0, 0xffff);
    },
    writeUInt16BE: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntBEImpl(this, value, offset, 2, 0, 0xffff);
    },
    writeUInt32LE: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntLEImpl(this, value, offset, 4, 0, 0xffffffff);
    },
    writeUInt32BE: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntBEImpl(this, value, offset, 4, 0, 0xffffffff);
    },

    writeIntLE: function (
      this: Uint8Array,
      value: unknown,
      offset: unknown,
      byteLength: unknown,
    ): number {
      const size = validateByteLength(byteLength);
      return writeIntLEImpl(this, value, offset, size, sMin[size]!, sMax[size]!);
    },
    writeIntBE: function (
      this: Uint8Array,
      value: unknown,
      offset: unknown,
      byteLength: unknown,
    ): number {
      const size = validateByteLength(byteLength);
      return writeIntBEImpl(this, value, offset, size, sMin[size]!, sMax[size]!);
    },
    writeInt8: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntLEImpl(this, value, offset, 1, -0x80, 0x7f);
    },
    writeInt16LE: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntLEImpl(this, value, offset, 2, -0x8000, 0x7fff);
    },
    writeInt16BE: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntBEImpl(this, value, offset, 2, -0x8000, 0x7fff);
    },
    writeInt32LE: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntLEImpl(this, value, offset, 4, -0x80000000, 0x7fffffff);
    },
    writeInt32BE: function (this: Uint8Array, value: unknown, offset: unknown = 0): number {
      return writeIntBEImpl(this, value, offset, 4, -0x80000000, 0x7fffffff);
    },

    readFloatLE: function (this: Uint8Array, offset?: unknown): number {
      return readFloatImpl(this, offset, true, false);
    },
    readFloatBE: function (this: Uint8Array, offset?: unknown): number {
      return readFloatImpl(this, offset, false, false);
    },
    readDoubleLE: function (this: Uint8Array, offset?: unknown): number {
      return readFloatImpl(this, offset, true, true);
    },
    readDoubleBE: function (this: Uint8Array, offset?: unknown): number {
      return readFloatImpl(this, offset, false, true);
    },
    writeFloatLE: function (this: Uint8Array, value: unknown, offset?: unknown): number {
      return writeFloatImpl(this, value, offset, true, false);
    },
    writeFloatBE: function (this: Uint8Array, value: unknown, offset?: unknown): number {
      return writeFloatImpl(this, value, offset, false, false);
    },
    writeDoubleLE: function (this: Uint8Array, value: unknown, offset?: unknown): number {
      return writeFloatImpl(this, value, offset, true, true);
    },
    writeDoubleBE: function (this: Uint8Array, value: unknown, offset?: unknown): number {
      return writeFloatImpl(this, value, offset, false, true);
    },

    asciiSlice: function (this: unknown, start?: unknown, end?: unknown): string {
      return sliceByEncoding(this, start, end, 'ascii');
    },
    base64Slice: function (this: unknown, start?: unknown, end?: unknown): string {
      return sliceByEncoding(this, start, end, 'base64');
    },
    base64urlSlice: function (this: unknown, start?: unknown, end?: unknown): string {
      return sliceByEncoding(this, start, end, 'base64url');
    },
    latin1Slice: function (this: unknown, start?: unknown, end?: unknown): string {
      return sliceByEncoding(this, start, end, 'latin1');
    },
    hexSlice: function (this: unknown, start?: unknown, end?: unknown): string {
      return sliceByEncoding(this, start, end, 'hex');
    },
    ucs2Slice: function (this: unknown, start?: unknown, end?: unknown): string {
      return sliceByEncoding(this, start, end, 'ucs2');
    },
    utf8Slice: function (this: unknown, start?: unknown, end?: unknown): string {
      return sliceByEncoding(this, start, end, 'utf8');
    },
    asciiWrite: function (this: unknown, str: unknown, offset?: unknown, length?: unknown): number {
      return writeByEncoding(this, str, offset, length, 'ascii');
    },
    base64Write: function (
      this: unknown,
      str: unknown,
      offset?: unknown,
      length?: unknown,
    ): number {
      return writeByEncoding(this, str, offset, length, 'base64');
    },
    base64urlWrite: function (
      this: unknown,
      str: unknown,
      offset?: unknown,
      length?: unknown,
    ): number {
      return writeByEncoding(this, str, offset, length, 'base64url');
    },
    latin1Write: function (
      this: unknown,
      str: unknown,
      offset?: unknown,
      length?: unknown,
    ): number {
      return writeByEncoding(this, str, offset, length, 'latin1');
    },
    hexWrite: function (this: unknown, str: unknown, offset?: unknown, length?: unknown): number {
      return writeByEncoding(this, str, offset, length, 'hex');
    },
    ucs2Write: function (this: unknown, str: unknown, offset?: unknown, length?: unknown): number {
      return writeByEncoding(this, str, offset, length, 'ucs2');
    },
    utf8Write: function (this: unknown, str: unknown, offset?: unknown, length?: unknown): number {
      return writeByEncoding(this, str, offset, length, 'utf8');
    },
  };

  // Lowercase aliases must follow UInt names so first-seen ordering is preserved.
  const aliasNames = [
    'readBigUInt64LE',
    'readBigUInt64BE',
    'writeBigUInt64LE',
    'writeBigUInt64BE',
    'readUIntLE',
    'readUIntBE',
    'readUInt8',
    'readUInt16LE',
    'readUInt16BE',
    'readUInt32LE',
    'readUInt32BE',
    'writeUIntLE',
    'writeUIntBE',
    'writeUInt8',
    'writeUInt16LE',
    'writeUInt16BE',
    'writeUInt32LE',
    'writeUInt32BE',
  ];
  for (const name of aliasNames) {
    methods[name.replace('UInt', 'Uint')] = methods[name];
  }

  assignMethods(proto, methods);

  // If parent/offset are missing or configurable, install v24-style getters.
  for (const [prop, getVal] of [
    ['parent', (self: Uint8Array) => self.buffer],
    ['offset', (self: Uint8Array) => self.byteOffset],
  ] as const) {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || desc.configurable) {
      Object.defineProperty(proto, prop, {
        enumerable: true,
        configurable: false,
        get(this: unknown) {
          if (!isBufferFn(this)) return undefined;
          return getVal(this as Uint8Array);
        },
      });
    }
  }
}

export function patchBufferConstructor(BufCtor: BufferConstructorLike): BufferConstructorLike {
  const existing = Reflect.get(BufCtor, PATCHED) as BufferConstructorLike | undefined;
  if (typeof existing === 'function') return existing;

  const proto = BufCtor.prototype;

  const isBufferFn = function isBuffer(value: unknown): value is Buffer {
    return value instanceof BufCtor;
  };

  const allocFn = function alloc(size: unknown, fill?: unknown, encoding?: unknown): Buffer {
    const sz = validateNumber(size, 'size', 0, BUFFER_MAX_LENGTH);
    if (fill !== undefined && fill !== 0 && sz > 0) {
      const buf = makeBuffer(proto, sz);
      fillImpl(buf, fill, 0, buf.length, encoding);
      return buf;
    }
    return makeBuffer(proto, sz);
  };

  const allocUnsafeFn = function allocUnsafe(size: unknown): Buffer {
    return makeBuffer(proto, validateNumber(size, 'size', 0, BUFFER_MAX_LENGTH));
  };

  const allocUnsafeSlowFn = function allocUnsafeSlow(size: unknown): Buffer {
    return makeBuffer(proto, validateNumber(size, 'size', 0, BUFFER_MAX_LENGTH));
  };

  const fromFn = function from(
    value: unknown,
    encodingOrOffset?: unknown,
    length?: unknown,
  ): Buffer {
    return bufferFromImpl(proto, value, encodingOrOffset, length);
  };

  const compareFn = function compare(buf1: unknown, buf2: unknown): number {
    if (!isUint8Array(buf1)) {
      throw new codes.ERR_INVALID_ARG_TYPE('buf1', ['Buffer', 'Uint8Array'], buf1);
    }
    if (!isUint8Array(buf2)) {
      throw new codes.ERR_INVALID_ARG_TYPE('buf2', ['Buffer', 'Uint8Array'], buf2);
    }
    if (buf1 === buf2) return 0;
    return compareBytes(viewAsUint8(buf1), viewAsUint8(buf2));
  };

  const isEncodingFn = function isEncoding(encoding: unknown): encoding is BufferEncoding {
    return (
      typeof encoding === 'string' &&
      encoding.length !== 0 &&
      resolveEncodingString(encoding) !== undefined
    );
  };

  const concatFn = function concat(list: unknown, length?: unknown): Buffer {
    if (!Array.isArray(list)) throw new codes.ERR_INVALID_ARG_TYPE('list', 'Array', list);
    if (list.length === 0) return makeBuffer(proto, 0);
    if (length === undefined) {
      let total = 0;
      for (let i = 0; i < list.length; i++) {
        const buf: unknown = list[i];
        if (!isUint8Array(buf)) {
          throw new codes.ERR_INVALID_ARG_TYPE(`list[${i}]`, ['Buffer', 'Uint8Array'], buf);
        }
        total += getTypedArrayByteLength(buf);
      }
      const out = makeBuffer(proto, total);
      let pos = 0;
      for (let i = 0; i < list.length; i++) {
        const chunk = viewAsUint8(list[i] as Uint8Array);
        out.set(chunk, pos);
        pos += chunk.byteLength;
      }
      return out;
    }
    const targetLen = validateOffset(length, 'length');
    for (let i = 0; i < list.length; i++) {
      if (!isUint8Array(list[i])) {
        throw new codes.ERR_INVALID_ARG_TYPE(`list[${i}]`, ['Buffer', 'Uint8Array'], list[i]);
      }
    }
    const out = makeBuffer(proto, targetLen);
    let pos = 0;
    for (let i = 0; i < list.length; i++) {
      const chunk = viewAsUint8(list[i] as Uint8Array);
      if (pos + chunk.byteLength > targetLen) {
        out.set(chunk.subarray(0, targetLen - pos), pos);
        break;
      }
      out.set(chunk, pos);
      pos += chunk.byteLength;
    }
    return out;
  };

  const byteLengthFn = function byteLength(value: unknown, encoding?: unknown): number {
    if (typeof value !== 'string') {
      if (ArrayBuffer.isView(value) || isAnyArrayBuffer(value)) {
        return (value as ArrayBufferView).byteLength;
      }
      throw new codes.ERR_INVALID_ARG_TYPE('string', ['string', 'Buffer', 'ArrayBuffer'], value);
    }
    if (value.length === 0) return 0;
    if (!encoding || encoding === 'utf8') return byteLengthUtf8(value);
    if (encoding === 'ascii') return value.length;
    const enc = getEncoding(encoding);
    if (enc === undefined) return byteLengthUtf8(value);
    return encodingByteLength(value, enc);
  };

  // Arrow so `.of` has no prototype and avoids invoking deprecated Buffer().
  const ofFn = (...items: number[]): Buffer => {
    const buf = makeBuffer(proto, items.length);
    for (let i = 0; i < items.length; i++) buf[i] = items[i]!;
    return buf;
  };

  const copyBytesFromFn = function copyBytesFromLocal(
    view: ArrayBufferView,
    offset?: number,
    length?: number,
  ): Buffer {
    const copied = copyBytesFrom(view, offset, length);
    if (Object.getPrototypeOf(copied) !== proto) Object.setPrototypeOf(copied, proto);
    return copied;
  };

  patchPrototype(proto, isBufferFn);

  function BufferWrapper(arg?: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer {
    showFlaggedDeprecation();
    if (typeof arg === 'number') {
      if (typeof encodingOrOffset === 'string') {
        throw new codes.ERR_INVALID_ARG_TYPE('string', 'string', arg);
      }
      return allocFn(arg);
    }
    return fromFn(arg, encodingOrOffset, length);
  }
  Object.defineProperty(BufferWrapper, 'name', { value: 'Buffer', configurable: true });
  Object.defineProperty(BufCtor, 'name', { value: 'Buffer', configurable: true });
  BufferWrapper.prototype = proto;
  Object.setPrototypeOf(BufferWrapper, Uint8Array);

  function FastBufferSpecies(this: unknown, ...args: unknown[]): Buffer {
    const instance = Reflect.construct(Uint8Array, args) as Uint8Array;
    Object.setPrototypeOf(instance, proto);
    return instance as unknown as Buffer;
  }
  FastBufferSpecies.prototype = proto;
  Object.setPrototypeOf(FastBufferSpecies, Uint8Array);
  Object.defineProperty(BufferWrapper, Symbol.species, {
    enumerable: false,
    configurable: true,
    get() {
      return FastBufferSpecies;
    },
  });
  Object.defineProperty(BufCtor, Symbol.species, {
    enumerable: false,
    configurable: true,
    get() {
      return FastBufferSpecies;
    },
  });

  Object.defineProperty(proto, 'constructor', {
    value: BufferWrapper,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  const statics: Record<string, unknown> = {
    alloc: allocFn,
    allocUnsafe: allocUnsafeFn,
    allocUnsafeSlow: allocUnsafeSlowFn,
    from: fromFn,
    compare: compareFn,
    isBuffer: isBufferFn,
    isEncoding: isEncodingFn,
    concat: concatFn,
    byteLength: byteLengthFn,
    stringLength,
    of: ofFn,
    copyBytesFrom: BufCtor === BaseBuffer ? copyBytesFrom : copyBytesFromFn,
  };
  for (const [key, value] of Object.entries(statics)) {
    if (typeof value === 'function') {
      Object.defineProperty(value, 'name', { value: key, configurable: true });
    }
    for (const target of [BufCtor, BufferWrapper]) {
      Object.defineProperty(target, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }

  let poolSize = 64 * 1024;
  for (const target of [BufCtor, BufferWrapper]) {
    Object.defineProperty(target, 'poolSize', {
      enumerable: true,
      configurable: true,
      get() {
        return poolSize;
      },
      set(val: number) {
        poolSize = val;
      },
    });
  }

  // Keep any pre-registered isEncoding symbol in sync (e.g. streams/validators).
  for (const sym of Object.getOwnPropertySymbols(BufCtor)) {
    if (sym === Symbol.species || sym === PATCHED) continue;
    const val: unknown = Reflect.get(BufCtor, sym);
    if (sym.description === 'kIsEncodingSymbol') {
      Reflect.set(BufCtor, sym, isEncodingFn);
      Reflect.set(BufferWrapper, sym, isEncodingFn);
    } else if (val !== undefined) {
      Reflect.set(BufferWrapper, sym, val);
    }
  }

  const wrapper = BufferWrapper as unknown as BufferConstructorLike;
  Object.defineProperty(BufCtor, PATCHED, { value: wrapper, configurable: true });
  Object.defineProperty(wrapper, PATCHED, { value: wrapper, configurable: true });
  return wrapper;
}

let guestBuffer: BufferConstructorLike | undefined;

export function getGuestBuffer(): BufferConstructorLike {
  return guestBuffer ?? BaseBuffer;
}

// Called once during process Worker bootstrap. All guest buffers, including
// filesystem results and subarrays, share this realm's pinned Buffer prototype.
export function installBufferOutputEncodings(): void {
  installBufferStatics();
  guestBuffer = patchBufferConstructor(BaseBuffer);
}
