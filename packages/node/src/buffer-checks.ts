import { canHaveBrand, safeGetProto } from './brand-tracking';
import { codes } from './node-internal/errors';

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayTagGetter = Object.getOwnPropertyDescriptor(
  typedArrayProto,
  Symbol.toStringTag,
)?.get;
const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')?.get;
const typedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(
  typedArrayProto,
  'byteOffset',
)?.get;
const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(
  typedArrayProto,
  'byteLength',
)?.get;
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(typedArrayProto, 'length')?.get;
const dataViewBufferGetter = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get;
const dataViewByteOffsetGetter = Object.getOwnPropertyDescriptor(
  DataView.prototype,
  'byteOffset',
)?.get;
const dataViewByteLengthGetter = Object.getOwnPropertyDescriptor(
  DataView.prototype,
  'byteLength',
)?.get;
const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength',
)?.get;
const sharedArrayBufferByteLengthGetter =
  typeof SharedArrayBuffer === 'function'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;

const nativeIsView = ArrayBuffer.isView;
const nativeIsArray = Array.isArray;
const uint8Proto = Uint8Array.prototype;
const arrayBufferProto = ArrayBuffer.prototype;
const sharedArrayBufferProto =
  typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer.prototype : undefined;
let fastBufferProto: object | undefined;

export function setFastBufferProto(proto: object): void {
  fastBufferProto = proto;
}

/** True when `value` is an unshadowed Uint8Array or guest Buffer instance. */
export function isUnshadowedUint8(value: unknown): value is Uint8Array {
  if (!nativeIsView(value)) return false;
  const proto = safeGetProto(value);
  if (proto !== uint8Proto && (fastBufferProto === undefined || proto !== fastBufferProto)) {
    return false;
  }
  return (
    !Object.hasOwn(value, 'byteLength') &&
    !Object.hasOwn(value, 'buffer') &&
    !Object.hasOwn(value, 'byteOffset')
  );
}

function applyGetter(getter: (() => unknown) | undefined, value: unknown): unknown {
  if (!getter || value === null || typeof value !== 'object') return undefined;
  try {
    return Reflect.apply(getter, value, []);
  } catch {
    return undefined;
  }
}

// Reject primitives, views, arrays, and revoked proxies without triggering
// throwing intrinsic byteLength getters on hot Buffer.from / write paths.
function cannotBeArrayBuffer(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || nativeIsView(value)) return true;
  try {
    return nativeIsArray(value);
  } catch {
    return true;
  }
}

export function isTypedArray(value: unknown): value is ArrayBufferView {
  return nativeIsView(value) && typeof applyGetter(typedArrayTagGetter, value) === 'string';
}

export function isUint8Array(value: unknown): value is Uint8Array {
  return nativeIsView(value) && applyGetter(typedArrayTagGetter, value) === 'Uint8Array';
}

export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (cannotBeArrayBuffer(value)) return false;
  const obj = value as object;
  if (!canHaveBrand(obj, arrayBufferProto)) return false;
  if (
    sharedArrayBufferProto !== undefined &&
    safeGetProto(obj) === sharedArrayBufferProto &&
    typeof applyGetter(sharedArrayBufferByteLengthGetter, obj) === 'number'
  ) {
    return false;
  }
  return typeof applyGetter(arrayBufferByteLengthGetter, obj) === 'number';
}

export function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
  if (!sharedArrayBufferByteLengthGetter || !sharedArrayBufferProto || cannotBeArrayBuffer(value)) {
    return false;
  }
  const obj = value as object;
  if (!canHaveBrand(obj, sharedArrayBufferProto)) return false;
  if (
    safeGetProto(obj) === arrayBufferProto &&
    typeof applyGetter(arrayBufferByteLengthGetter, obj) === 'number'
  ) {
    return false;
  }
  return typeof applyGetter(sharedArrayBufferByteLengthGetter, obj) === 'number';
}

export function isAnyArrayBuffer(value: unknown): value is ArrayBufferLike {
  if (cannotBeArrayBuffer(value)) return false;
  const obj = value as object;
  const mayAb = canHaveBrand(obj, arrayBufferProto);
  const maySab = sharedArrayBufferProto !== undefined && canHaveBrand(obj, sharedArrayBufferProto);
  if (!mayAb && !maySab) return false;
  if (maySab && safeGetProto(obj) === sharedArrayBufferProto) {
    return (
      typeof applyGetter(sharedArrayBufferByteLengthGetter, obj) === 'number' ||
      (mayAb && typeof applyGetter(arrayBufferByteLengthGetter, obj) === 'number')
    );
  }
  return (
    (mayAb && typeof applyGetter(arrayBufferByteLengthGetter, obj) === 'number') ||
    (maySab && typeof applyGetter(sharedArrayBufferByteLengthGetter, obj) === 'number')
  );
}

export function getAnyArrayBufferByteLength(value: ArrayBufferLike): number {
  const preferSab =
    sharedArrayBufferProto !== undefined && safeGetProto(value) === sharedArrayBufferProto;
  const first = preferSab ? sharedArrayBufferByteLengthGetter : arrayBufferByteLengthGetter;
  const second = preferSab ? arrayBufferByteLengthGetter : sharedArrayBufferByteLengthGetter;
  const a = applyGetter(first, value);
  if (typeof a === 'number') return a;
  const b = applyGetter(second, value);
  if (typeof b === 'number') return b;
  throw new TypeError('Incompatible receiver for ArrayBuffer byteLength');
}

export function getTypedArrayLength(value: unknown): number {
  if (!typedArrayLengthGetter) throw new TypeError('Missing TypedArray length getter');
  return Reflect.apply(typedArrayLengthGetter, value, []) as number;
}

export function getTypedArrayByteLength(value: unknown): number {
  if (!typedArrayByteLengthGetter) throw new TypeError('Missing TypedArray byteLength getter');
  return Reflect.apply(typedArrayByteLengthGetter, value, []) as number;
}

export function getTypedArrayByteOffset(value: unknown): number {
  if (!typedArrayByteOffsetGetter) throw new TypeError('Missing TypedArray byteOffset getter');
  return Reflect.apply(typedArrayByteOffsetGetter, value, []) as number;
}

export function getTypedArrayBuffer(value: unknown): ArrayBufferLike {
  if (!typedArrayBufferGetter) throw new TypeError('Missing TypedArray buffer getter');
  return Reflect.apply(typedArrayBufferGetter, value, []) as ArrayBufferLike;
}

const EMPTY_BYTES = new Uint8Array(0);

/** Byte view of any TypedArray or DataView; detached/empty views yield an empty Uint8Array. */
export function viewAsUint8(value: ArrayBufferView): Uint8Array {
  if (
    safeGetProto(value) === uint8Proto &&
    !Object.hasOwn(value, 'byteLength') &&
    !Object.hasOwn(value, 'buffer') &&
    !Object.hasOwn(value, 'byteOffset') &&
    !Object.hasOwn(value, 'subarray') &&
    !Object.hasOwn(value, 'set')
  ) {
    const u8 = value as Uint8Array;
    return u8.byteLength === 0 ? EMPTY_BYTES : u8;
  }
  if (isTypedArray(value)) {
    const taLen = applyGetter(typedArrayByteLengthGetter, value);
    if (typeof taLen !== 'number' || taLen === 0) return EMPTY_BYTES;
    return new Uint8Array(getTypedArrayBuffer(value), getTypedArrayByteOffset(value), taLen);
  }
  const dvBuf = applyGetter(dataViewBufferGetter, value);
  if (dvBuf !== undefined && dataViewByteOffsetGetter) {
    const dvLen = applyGetter(dataViewByteLengthGetter, value);
    if (typeof dvLen !== 'number' || dvLen === 0) return EMPTY_BYTES;
    const offset = Reflect.apply(dataViewByteOffsetGetter, value, []) as number;
    return new Uint8Array(dvBuf as ArrayBufferLike, offset, dvLen);
  }
  return EMPTY_BYTES;
}

/** Chromium TextDecoder.decode rejects SAB-backed views; copy those into a fresh ArrayBuffer. */
export function unsharedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (isSharedArrayBuffer(bytes.buffer)) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy;
  }
  return bytes as Uint8Array<ArrayBuffer>;
}

// buffer.isUtf8 and buffer.isAscii accept any TypedArray (Buffer included) or
// any ArrayBuffer/SharedArrayBuffer; DataViews are rejected. Detached buffers
// and views report byteLength 0 and are treated as empty.
function bytesOf(input: unknown): Uint8Array {
  if (isTypedArray(input)) return viewAsUint8(input);
  if (isAnyArrayBuffer(input)) {
    if (getAnyArrayBufferByteLength(input) === 0) return EMPTY_BYTES;
    return new Uint8Array(input);
  }
  throw new codes.ERR_INVALID_ARG_TYPE('input', ['ArrayBuffer', 'Buffer', 'TypedArray'], input);
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nativeTextDecode = TextDecoder.prototype.decode;
const UTF8_CHUNK_BYTES = 8 * 1024 * 1024;

export function isUtf8(input: unknown): boolean {
  if (isUnshadowedUint8(input)) {
    const len = input.byteLength;
    if (len === 0) return true;
    if (len <= 256) {
      let ascii = true;
      for (let i = 0; i < len; i++) {
        if ((input[i]! & 0x80) !== 0) {
          ascii = false;
          break;
        }
      }
      if (ascii) return true;
    }
    if (len <= UTF8_CHUNK_BYTES) {
      try {
        nativeTextDecode.call(strictUtf8, unsharedBytes(input));
        return true;
      } catch {
        return false;
      }
    }
  }
  const bytes = bytesOf(input);
  if (bytes.byteLength === 0) return true;
  if (bytes.byteLength <= UTF8_CHUNK_BYTES) {
    try {
      nativeTextDecode.call(strictUtf8, unsharedBytes(bytes));
      return true;
    } catch {
      return false;
    }
  }
  // Stream large buffers in chunks so oversized valid inputs do not trip V8's
  // maximum string size and shared-buffer copies stay bounded.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += UTF8_CHUNK_BYTES) {
      const end = Math.min(offset + UTF8_CHUNK_BYTES, bytes.byteLength);
      decoder.decode(unsharedBytes(bytes.subarray(offset, end)), {
        stream: end < bytes.byteLength,
      });
    }
    return true;
  } catch {
    return false;
  }
}

export function isAscii(input: unknown): boolean {
  const bytes = bytesOf(input);
  for (let index = 0; index < bytes.length; index++) if (bytes[index] > 0x7f) return false;
  return true;
}
