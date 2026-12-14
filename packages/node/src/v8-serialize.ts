import { Buffer } from 'buffer';
import { canHaveBrand, isPlainUnbranded } from './brand-tracking';
import { isArrayBuffer as isAB, isSharedArrayBuffer as isSAB } from './buffer-checks';
import { nodeError } from './node-errors';

const WIRE_VERSION = 15;

// V8 ValueSerializer wire format v15 tags (deps/v8/src/objects/value-serializer.cc).
const TAG_VERSION = 0xff;
const TAG_PADDING = 0x00;
const TAG_UNDEFINED = 0x5f; // '_'
const TAG_NULL = 0x30; // '0'
const TAG_TRUE = 0x54; // 'T'
const TAG_FALSE = 0x46; // 'F'
const TAG_INT32 = 0x49; // 'I'
const TAG_UINT32 = 0x55; // 'U'
const TAG_DOUBLE = 0x4e; // 'N'
const TAG_BIGINT = 0x5a; // 'Z'
const TAG_UTF8_STRING = 0x53; // 'S'
const TAG_ONE_BYTE_STRING = 0x22; // '"'
const TAG_TWO_BYTE_STRING = 0x63; // 'c'
const TAG_OBJECT_REF = 0x5e; // '^'
const TAG_BEGIN_JS_OBJECT = 0x6f; // 'o'
const TAG_END_JS_OBJECT = 0x7b; // '{'
const TAG_BEGIN_SPARSE_ARRAY = 0x61; // 'a'
const TAG_END_SPARSE_ARRAY = 0x40; // '@'
const TAG_BEGIN_DENSE_ARRAY = 0x41; // 'A'
const TAG_END_DENSE_ARRAY = 0x24; // '$'
const TAG_THE_HOLE = 0x2d; // '-'
const TAG_DATE = 0x44; // 'D'
const TAG_TRUE_OBJECT = 0x79; // 'y'
const TAG_FALSE_OBJECT = 0x78; // 'x'
const TAG_NUMBER_OBJECT = 0x6e; // 'n'
const TAG_BIGINT_OBJECT = 0x7a; // 'z'
const TAG_STRING_OBJECT = 0x73; // 's'
const TAG_REGEXP = 0x52; // 'R'
const TAG_BEGIN_MAP = 0x3b; // ';'
const TAG_END_MAP = 0x3a; // ':'
const TAG_BEGIN_SET = 0x27; // "'"
const TAG_END_SET = 0x2c; // ','
const TAG_ARRAY_BUFFER = 0x42; // 'B'
const TAG_RESIZABLE_ARRAY_BUFFER = 0x7e; // '~'
const TAG_ARRAY_BUFFER_TRANSFER = 0x74; // 't'
const TAG_ARRAY_BUFFER_VIEW = 0x56; // 'V'
const TAG_SHARED_ARRAY_BUFFER = 0x75; // 'u'
const TAG_ERROR = 0x72; // 'r'
const TAG_HOST_OBJECT = 0x5c; // '\\'

// Error sub-tags inside TAG_ERROR records.
const ERR_EVAL = 0x45; // 'E'
const ERR_RANGE = 0x52; // 'R'
const ERR_REFERENCE = 0x46; // 'F'
const ERR_SYNTAX = 0x53; // 'S'
const ERR_TYPE = 0x54; // 'T'
const ERR_URI = 0x55; // 'U'
const ERR_MESSAGE = 0x6d; // 'm'
const ERR_STACK = 0x73; // 's'
const ERR_CAUSE = 0x63; // 'c'
const ERR_END = 0x2e; // '.'

// V8 ArrayBufferView sub-tags inside TAG_ARRAY_BUFFER_VIEW records.
const ABV_INT8 = 0x62; // 'b'
const ABV_UINT8 = 0x42; // 'B'
const ABV_UINT8_CLAMPED = 0x43; // 'C'
const ABV_INT16 = 0x77; // 'w'
const ABV_UINT16 = 0x57; // 'W'
const ABV_INT32 = 0x64; // 'd'
const ABV_UINT32 = 0x44; // 'D'
const ABV_FLOAT16 = 0x68; // 'h'
const ABV_FLOAT32 = 0x66; // 'f'
const ABV_FLOAT64 = 0x46; // 'F'
const ABV_BIGINT64 = 0x71; // 'q'
const ABV_BIGUINT64 = 0x51; // 'Q'
const ABV_DATAVIEW = 0x3f; // '?'

const UTF8_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });
const OBJECT_TO_STRING = Object.prototype.toString;
const NativePromise = globalThis.Promise;
const nativeIsError = (Error as unknown as { isError?: (v: unknown) => boolean }).isError;

type AnyGetter = (this: unknown, ...args: never[]) => unknown;
const getGetter = (proto: object, prop: string | symbol): AnyGetter | undefined =>
  Object.getOwnPropertyDescriptor(proto, prop)?.get;

const getAbByteLength = getGetter(ArrayBuffer.prototype, 'byteLength')!;
const getAbDetached = getGetter(ArrayBuffer.prototype, 'detached');
const getAbResizable = getGetter(ArrayBuffer.prototype, 'resizable');
const getAbMaxByteLength = getGetter(ArrayBuffer.prototype, 'maxByteLength');
const abResize = Reflect.get(ArrayBuffer.prototype, 'resize') as
  | ((this: ArrayBuffer, len: number) => void)
  | undefined;
const hasSAB = typeof SharedArrayBuffer === 'function';
const getSabByteLength = hasSAB ? getGetter(SharedArrayBuffer.prototype, 'byteLength') : undefined;
const getSabGrowable = hasSAB ? getGetter(SharedArrayBuffer.prototype, 'growable') : undefined;
const getSabMaxByteLength = hasSAB
  ? getGetter(SharedArrayBuffer.prototype, 'maxByteLength')
  : undefined;
const TAProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getTaTag = getGetter(TAProto, Symbol.toStringTag)!;
const getTaBuffer = getGetter(TAProto, 'buffer')!;
const getTaByteOffset = getGetter(TAProto, 'byteOffset')!;
const getTaByteLength = getGetter(TAProto, 'byteLength')!;
const taEntries = Reflect.get(TAProto, 'entries') as AnyGetter;
const getDvBuffer = getGetter(DataView.prototype, 'buffer')!;
const getDvByteOffset = getGetter(DataView.prototype, 'byteOffset')!;
const getDvByteLength = getGetter(DataView.prototype, 'byteLength')!;
const dateGetTime = Date.prototype.getTime;
const reSource = getGetter(RegExp.prototype, 'source')!;
const reFlagGetters: Array<[AnyGetter | undefined, number]> = [
  [getGetter(RegExp.prototype, 'global'), 1],
  [getGetter(RegExp.prototype, 'ignoreCase'), 2],
  [getGetter(RegExp.prototype, 'multiline'), 4],
  [getGetter(RegExp.prototype, 'sticky'), 8],
  [getGetter(RegExp.prototype, 'unicode'), 16],
  [getGetter(RegExp.prototype, 'dotAll'), 32],
  [getGetter(RegExp.prototype, 'hasIndices'), 128],
  [getGetter(RegExp.prototype, 'unicodeSets'), 256],
];
const mapSize = getGetter(Map.prototype, 'size')!;
const mapForEach = Map.prototype.forEach;
const setSize = getGetter(Set.prototype, 'size')!;
const setForEach = Set.prototype.forEach;
const boolValueOf = Boolean.prototype.valueOf;
const numValueOf = Number.prototype.valueOf;
const strValueOf = String.prototype.valueOf;
const bigValueOf = BigInt.prototype.valueOf;
const symValueOf = Symbol.prototype.valueOf;
const wmHas = WeakMap.prototype.has;
const wsHas = WeakSet.prototype.has;
const wrDeref = typeof WeakRef === 'function' ? WeakRef.prototype.deref : undefined;
const frUnreg =
  typeof FinalizationRegistry === 'function'
    ? FinalizationRegistry.prototype.unregister
    : undefined;
const dateProto = Date.prototype;
const regExpProto = RegExp.prototype;
const mapProto = Map.prototype;
const setProto = Set.prototype;
const boolProto = Boolean.prototype;
const numProto = Number.prototype;
const strProto = String.prototype;
const bigProto = BigInt.prototype;
const symProto = Symbol.prototype;
const wmProto = WeakMap.prototype;
const wsProto = WeakSet.prototype;
const wrProto = typeof WeakRef === 'function' ? WeakRef.prototype : undefined;
const frProto =
  typeof FinalizationRegistry === 'function' ? FinalizationRegistry.prototype : undefined;
const probeObj = Object.freeze({});
const NO_BRAND = Symbol('noBrand');

function probe(fn: AnyGetter | undefined, target: object, args: readonly unknown[] = []): unknown {
  if (!fn) return NO_BRAND;
  try {
    return Reflect.apply(fn, target, args);
  } catch {
    return NO_BRAND;
  }
}

function probeIf(
  fn: AnyGetter | undefined,
  target: object,
  expectedProto: object | undefined,
  args: readonly unknown[] = [],
): unknown {
  if (!fn || !expectedProto || !canHaveBrand(target, expectedProto)) return NO_BRAND;
  return probe(fn, target, args);
}

function isDetached(ab: ArrayBuffer): boolean {
  if (getAbDetached) return probe(getAbDetached, ab) === true;
  try {
    new Uint8Array(ab, 0, 0);
    return false;
  } catch {
    return true;
  }
}

function varintByteLength(n: number): number {
  let v = n >>> 0;
  let len = 1;
  while (v >= 0x80) {
    v >>>= 7;
    len++;
  }
  return len;
}

function isArrayIndexKey(key: string): number {
  if (key.length === 0 || key.length > 10) return -1;
  const n = Number(key);
  if (!Number.isInteger(n) || n < 0 || n >= 0xffffffff || String(n) !== key) return -1;
  return n;
}

const VALID_RE_MASK = 1 | 2 | 4 | 8 | 16 | 32 | 128 | 256;

function decodeRegExpFlags(mask: number): string {
  if ((mask & ~VALID_RE_MASK) !== 0 || (mask & (16 | 256)) === (16 | 256)) {
    throw new Error('Unable to deserialize cloned data.');
  }
  let flags = '';
  if (mask & 128) flags += 'd';
  if (mask & 1) flags += 'g';
  if (mask & 2) flags += 'i';
  if (mask & 4) flags += 'm';
  if (mask & 32) flags += 's';
  if (mask & 16) flags += 'u';
  if (mask & 256) flags += 'v';
  if (mask & 8) flags += 'y';
  return flags;
}

const TA_TAG_TO_ABV: Record<string, number> = {
  Int8Array: ABV_INT8,
  Uint8Array: ABV_UINT8,
  Uint8ClampedArray: ABV_UINT8_CLAMPED,
  Int16Array: ABV_INT16,
  Uint16Array: ABV_UINT16,
  Int32Array: ABV_INT32,
  Uint32Array: ABV_UINT32,
  Float16Array: ABV_FLOAT16,
  Float32Array: ABV_FLOAT32,
  Float64Array: ABV_FLOAT64,
  BigInt64Array: ABV_BIGINT64,
  BigUint64Array: ABV_BIGUINT64,
};

function elemBytesForSubtag(subtag: number): number {
  if (
    subtag === ABV_INT8 ||
    subtag === ABV_UINT8 ||
    subtag === ABV_UINT8_CLAMPED ||
    subtag === ABV_DATAVIEW
  )
    return 1;
  if (subtag === ABV_INT16 || subtag === ABV_UINT16 || subtag === ABV_FLOAT16) return 2;
  if (subtag === ABV_INT32 || subtag === ABV_UINT32 || subtag === ABV_FLOAT32) return 4;
  if (subtag === ABV_FLOAT64 || subtag === ABV_BIGINT64 || subtag === ABV_BIGUINT64) return 8;
  return 0;
}

type ViewCtor = new (buf: ArrayBufferLike, offset: number, length?: number) => ArrayBufferView;

function ctorForSubtag(subtag: number): ViewCtor | undefined {
  switch (subtag) {
    case ABV_INT8:
      return Int8Array;
    case ABV_UINT8:
      return Uint8Array;
    case ABV_UINT8_CLAMPED:
      return Uint8ClampedArray;
    case ABV_INT16:
      return Int16Array;
    case ABV_UINT16:
      return Uint16Array;
    case ABV_INT32:
      return Int32Array;
    case ABV_UINT32:
      return Uint32Array;
    case ABV_FLOAT16: {
      const C = (globalThis as { Float16Array?: ViewCtor }).Float16Array;
      return typeof C === 'function' ? C : undefined;
    }
    case ABV_FLOAT32:
      return Float32Array;
    case ABV_FLOAT64:
      return Float64Array;
    case ABV_BIGINT64:
      return BigInt64Array;
    case ABV_BIGUINT64:
      return BigUint64Array;
    case ABV_DATAVIEW:
      return DataView;
    default:
      return undefined;
  }
}

function constructBareView(
  subtag: number,
  ab: ArrayBufferLike,
  byteOffset: number,
  byteLength: number,
  tracking = false,
): ArrayBufferView {
  const elemBytes = elemBytesForSubtag(subtag);
  const abLen = ab.byteLength;
  const Ctor = ctorForSubtag(subtag);
  if (
    elemBytes === 0 ||
    !Ctor ||
    byteOffset % elemBytes !== 0 ||
    byteLength % elemBytes !== 0 ||
    byteOffset > abLen ||
    (!tracking && byteOffset + byteLength > abLen)
  ) {
    throw new Error('Unable to deserialize cloned data.');
  }
  try {
    return tracking ? new Ctor(ab, byteOffset) : new Ctor(ab, byteOffset, byteLength / elemBytes);
  } catch {
    throw new Error('Unable to deserialize cloned data.');
  }
}

function defaultHostTypeIndex(view: ArrayBufferView): number {
  if (Buffer.isBuffer(view)) return 10;
  // v24's JS DefaultSerializer uses `instanceof` / `isFoo` un-hardened checks
  // and `objectToString`-equivalent dispatch which observes spoofing; keep parity.
  const tag = OBJECT_TO_STRING.call(view);
  switch (tag) {
    case '[object Int8Array]':
      return 0;
    case '[object Uint8Array]':
      return 1;
    case '[object Uint8ClampedArray]':
      return 2;
    case '[object Int16Array]':
      return 3;
    case '[object Uint16Array]':
      return 4;
    case '[object Int32Array]':
      return 5;
    case '[object Uint32Array]':
      return 6;
    case '[object Float32Array]':
      return 7;
    case '[object Float64Array]':
      return 8;
    case '[object DataView]':
      return 9;
    case '[object BigInt64Array]':
      return 11;
    case '[object BigUint64Array]':
      return 12;
    case '[object Float16Array]':
      return 13;
    default:
      return -1;
  }
}

const HOST_TO_SUBTAG: Record<number, number> = {
  0: ABV_INT8,
  1: ABV_UINT8,
  2: ABV_UINT8_CLAMPED,
  3: ABV_INT16,
  4: ABV_UINT16,
  5: ABV_INT32,
  6: ABV_UINT32,
  7: ABV_FLOAT32,
  8: ABV_FLOAT64,
  9: ABV_DATAVIEW,
  11: ABV_BIGINT64,
  12: ABV_BIGUINT64,
  13: ABV_FLOAT16,
};

function constructHostView(
  typeIndex: number,
  backing: ArrayBufferLike,
  byteOffset: number,
  byteLength: number,
): ArrayBufferView {
  if (typeIndex === 10) {
    if (backing instanceof ArrayBuffer) return Buffer.from(backing, byteOffset, byteLength);
    const copy = Buffer.allocUnsafe(byteLength);
    copy.set(new Uint8Array(backing, byteOffset, byteLength));
    return copy;
  }
  const subtag = HOST_TO_SUBTAG[typeIndex];
  if (subtag === undefined) throw new Error('Unable to deserialize cloned data.');
  const elemBytes = elemBytesForSubtag(subtag);
  // Host typed-array reconstruction truncates `byteLength / bpe` via JS integer coercion.
  const alignedLen = byteLength - (byteLength % elemBytes);
  let targetBuf: ArrayBufferLike = backing;
  let targetOffset = byteOffset;
  if (byteOffset % elemBytes !== 0) {
    const ab = new ArrayBuffer(byteLength);
    new Uint8Array(ab).set(new Uint8Array(backing, byteOffset, byteLength));
    targetBuf = ab;
    targetOffset = 0;
  }
  return constructBareView(subtag, targetBuf, targetOffset, alignedLen);
}

function isViewOob(view: object, isDv: boolean): boolean {
  return probe(isDv ? getDvByteLength : taEntries, view) === NO_BRAND;
}

/** Detect length-tracking vs fixed on unshared RAB via a reversible in-place resize probe. */
function isRabLengthTracking(
  view: ArrayBufferView,
  isDv: boolean,
  buf: ArrayBuffer,
  byteOffset: number,
  byteLength: number,
  bufLen: number,
  maxLen: number,
  elem: number,
): boolean {
  if (typeof abResize !== 'function') return false;
  try {
    if (maxLen - byteOffset >= byteLength + elem) {
      Reflect.apply(abResize, buf, [byteOffset + byteLength + elem]);
      try {
        const gl = probe(isDv ? getDvByteLength : getTaByteLength, view);
        return typeof gl === 'number' && gl > byteLength;
      } finally {
        Reflect.apply(abResize, buf, [bufLen]);
      }
    }
    if (byteLength > 0) {
      const target = byteOffset + byteLength - 1;
      const saved = Uint8Array.from(new Uint8Array(buf, target, bufLen - target));
      Reflect.apply(abResize, buf, [target]);
      try {
        return !isViewOob(view, isDv);
      } finally {
        Reflect.apply(abResize, buf, [bufLen]);
        new Uint8Array(buf).set(saved, target);
      }
    }
    // 0-length where no legal resize can give >=1 element: indistinguishable from outside.
    return true;
  } catch {
    return false;
  }
}

const ERR_NAME_TO_SUB: Record<string, number> = {
  EvalError: ERR_EVAL,
  RangeError: ERR_RANGE,
  ReferenceError: ERR_REFERENCE,
  SyntaxError: ERR_SYNTAX,
  TypeError: ERR_TYPE,
  URIError: ERR_URI,
};

export class Serializer {
  #buf = new Uint8Array(256);
  #len = 0;
  #treatViewsAsHost = false;
  #objectIds = new Map<object, number>();
  #transferredBuffers = new Map<ArrayBuffer, number>();
  #f64Scratch = new ArrayBuffer(8);
  #f64View = new DataView(this.#f64Scratch);
  #f64Bytes = new Uint8Array(this.#f64Scratch);

  _getDataCloneError(message?: string): unknown {
    return new Error(message);
  }
  _writeHostObject?(object: object): void;
  _getSharedArrayBufferId?(sharedArrayBuffer: SharedArrayBuffer): number;

  #reserve(extra: number): void {
    const needed = this.#len + extra;
    if (needed <= this.#buf.length) return;
    let nextCap = this.#buf.length * 2;
    while (nextCap < needed) nextCap *= 2;
    const grown = new Uint8Array(nextCap);
    grown.set(this.#buf.subarray(0, this.#len));
    this.#buf = grown;
  }

  #writeByte(b: number): void {
    this.#reserve(1);
    this.#buf[this.#len++] = b & 0xff;
  }

  #writeVarintBig(value: bigint): void {
    let v = value;
    while (v >= 0x80n) {
      this.#writeByte(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.#writeByte(Number(v));
  }

  #throwCloneError(message: string): never {
    throw typeof this._getDataCloneError === 'function'
      ? this._getDataCloneError(message)
      : new Error(message);
  }

  writeHeader(): void {
    this.#writeByte(TAG_VERSION);
    this.writeUint32(WIRE_VERSION);
  }

  writeUint32(value: number): void {
    // Native binding coerces via ToUint32; Symbol/BigInt still throw TypeError from Number().
    let v = Number(value) >>> 0;
    this.#reserve(5);
    while (v >= 0x80) {
      this.#buf[this.#len++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    this.#buf[this.#len++] = v;
  }

  writeUint64(hi: number, lo: number): void {
    const combined = (BigInt(Number(hi) >>> 0) << 32n) | BigInt(Number(lo) >>> 0);
    this.#writeVarintBig(combined);
  }

  writeDouble(value: number): void {
    this.#f64View.setFloat64(0, Number(value), true);
    this.#reserve(8);
    this.#buf.set(this.#f64Bytes, this.#len);
    this.#len += 8;
  }

  writeRawBytes(buffer: ArrayBufferView): void {
    if (!ArrayBuffer.isView(buffer)) {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "buffer" argument must be an instance of Buffer, TypedArray, or DataView.',
      );
    }
    if (buffer.byteLength === 0) return;
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    this.#reserve(bytes.byteLength);
    this.#buf.set(bytes, this.#len);
    this.#len += bytes.byteLength;
  }

  releaseBuffer(): Buffer {
    const out = Buffer.allocUnsafe(this.#len);
    out.set(this.#buf.subarray(0, this.#len));
    // Further writes go to a fresh buffer; object backref table persists as in v24.
    this.#buf = new Uint8Array(256);
    this.#len = 0;
    return out;
  }

  transferArrayBuffer(id: number, arrayBuffer: ArrayBuffer): void {
    const uid = Number(id) >>> 0;
    if (!isAB(arrayBuffer)) {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "arrayBuffer" argument must be an instance of ArrayBuffer.',
      );
    }
    this.#transferredBuffers.set(arrayBuffer, uid);
  }

  _setTreatArrayBufferViewsAsHostObjects(flag: boolean): void {
    this.#treatViewsAsHost = Boolean(flag);
  }

  writeValue(value: unknown): boolean {
    this.#writeAny(value);
    return true;
  }

  #registerObject(obj: object): number {
    const id = this.#objectIds.size;
    this.#objectIds.set(obj, id);
    return id;
  }

  #writeString(str: string): void {
    let oneByte = true;
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) > 0xff) {
        oneByte = false;
        break;
      }
    }
    if (oneByte) {
      this.#writeByte(TAG_ONE_BYTE_STRING);
      this.writeUint32(str.length);
      this.#reserve(str.length);
      for (let i = 0; i < str.length; i++) {
        this.#buf[this.#len++] = str.charCodeAt(i);
      }
      return;
    }
    const byteLen = str.length * 2;
    const headerBytes = 1 + varintByteLength(byteLen);
    if (((this.#len + headerBytes) & 1) !== 0) {
      this.#writeByte(TAG_PADDING);
    }
    this.#writeByte(TAG_TWO_BYTE_STRING);
    this.writeUint32(byteLen);
    this.#reserve(byteLen);
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      this.#buf[this.#len++] = code & 0xff;
      this.#buf[this.#len++] = (code >>> 8) & 0xff;
    }
  }

  #writeBigIntPayload(bi: bigint): void {
    if (bi === 0n) {
      this.writeUint32(0);
      return;
    }
    const neg = bi < 0n ? 1 : 0;
    let mag = bi < 0n ? -bi : bi;
    const words: bigint[] = [];
    const mask64 = 0xffffffffffffffffn;
    while (mag > 0n) {
      words.push(mag & mask64);
      mag >>= 64n;
    }
    const byteLength = words.length * 8;
    const bitfield = (BigInt(byteLength) << 1n) | BigInt(neg);
    this.#writeVarintBig(bitfield);
    this.#reserve(byteLength);
    for (const word of words) {
      let w = word;
      for (let b = 0; b < 8; b++) {
        this.#buf[this.#len++] = Number(w & 0xffn);
        w >>= 8n;
      }
    }
  }

  #writePropertyKey(key: string): void {
    const idx = isArrayIndexKey(key);
    if (idx >= 0 && idx <= 0x7fffffff) {
      this.#writeInt32(idx);
    } else if (idx > 0x7fffffff) {
      this.#writeByte(TAG_UINT32);
      this.writeUint32(idx);
    } else {
      this.#writeString(key);
    }
  }

  #writeInt32(n: number): void {
    this.#writeByte(TAG_INT32);
    const zigzag = ((n << 1) ^ (n >> 31)) >>> 0;
    this.writeUint32(zigzag);
  }

  #writeArrayBufferOrRef(ab: ArrayBufferLike): void {
    const sab = isSAB(ab);
    if (!sab && isDetached(ab as ArrayBuffer) && !this.#transferredBuffers.has(ab as ArrayBuffer)) {
      this.#throwCloneError('An ArrayBuffer is detached and could not be cloned.');
    }
    const existing = this.#objectIds.get(ab);
    if (existing !== undefined) {
      this.#writeByte(TAG_OBJECT_REF);
      this.writeUint32(existing);
      return;
    }
    if (sab) {
      if (typeof this._getSharedArrayBufferId !== 'function') {
        this.#throwCloneError('#<SharedArrayBuffer> could not be cloned.');
      }
      const sabId = Number(this._getSharedArrayBufferId(ab)) >>> 0;
      this.#registerObject(ab);
      this.#writeByte(TAG_SHARED_ARRAY_BUFFER);
      this.writeUint32(sabId);
      return;
    }
    const arrayBuf = ab as ArrayBuffer;
    this.#registerObject(arrayBuf);
    const xferId = this.#transferredBuffers.get(arrayBuf);
    if (xferId !== undefined) {
      this.#writeByte(TAG_ARRAY_BUFFER_TRANSFER);
      this.writeUint32(xferId);
      return;
    }
    const blen = Reflect.apply(getAbByteLength, arrayBuf, []) as number;
    const resizable = probe(getAbResizable, arrayBuf) === true;
    const maxLen = resizable ? probe(getAbMaxByteLength, arrayBuf) : NO_BRAND;
    if (resizable && typeof maxLen === 'number') {
      this.#writeByte(TAG_RESIZABLE_ARRAY_BUFFER);
      this.writeUint32(blen);
      this.writeUint32(maxLen);
    } else {
      this.#writeByte(TAG_ARRAY_BUFFER);
      this.writeUint32(blen);
    }
    const bytes = new Uint8Array(arrayBuf);
    this.#reserve(bytes.byteLength);
    this.#buf.set(bytes, this.#len);
    this.#len += bytes.byteLength;
  }

  #writeAny(value: unknown): void {
    if (value === undefined) {
      this.#writeByte(TAG_UNDEFINED);
      return;
    }
    if (value === null) {
      this.#writeByte(TAG_NULL);
      return;
    }
    if (typeof value === 'boolean') {
      this.#writeByte(value ? TAG_TRUE : TAG_FALSE);
      return;
    }
    if (typeof value === 'number') {
      if (
        Number.isInteger(value) &&
        !Object.is(value, -0) &&
        value >= -2147483648 &&
        value <= 2147483647
      ) {
        this.#writeInt32(value);
      } else {
        this.#writeByte(TAG_DOUBLE);
        this.writeDouble(value);
      }
      return;
    }
    if (typeof value === 'bigint') {
      this.#writeByte(TAG_BIGINT);
      this.#writeBigIntPayload(value);
      return;
    }
    if (typeof value === 'string') {
      this.#writeString(value);
      return;
    }
    if (typeof value === 'symbol') {
      this.#throwCloneError(`${String(value)} could not be cloned.`);
    }
    if (typeof value === 'function') {
      this.#throwCloneError(`${value.name || 'function'} could not be cloned.`);
    }

    // Narrowed: non-null object.
    const obj = value as object;
    const prevId = this.#objectIds.get(obj);
    if (prevId !== undefined) {
      // A shared view's AB may be detached after first write (in bare object form or if reused);
      // validate top-level direct detached re-refs per v24/structured-clone expectations.
      if (ArrayBuffer.isView(obj)) {
        if (!this.#treatViewsAsHost) {
          const isDv = typeof Reflect.apply(getTaTag, obj, []) !== 'string';
          const vb = Reflect.apply(isDv ? getDvBuffer : getTaBuffer, obj, []) as ArrayBufferLike;
          if (!isSAB(vb) && isDetached(vb as ArrayBuffer)) {
            this.#throwCloneError('An ArrayBuffer is detached and could not be cloned.');
          }
          if (isViewOob(obj, isDv)) {
            this.#throwCloneError('An ArrayBufferView is out of bounds and could not be cloned.');
          }
        }
      } else if (isAB(obj) && isDetached(obj) && !this.#transferredBuffers.has(obj)) {
        this.#throwCloneError('An ArrayBuffer is detached and could not be cloned.');
      }
      this.#writeByte(TAG_OBJECT_REF);
      this.writeUint32(prevId);
      return;
    }

    if (ArrayBuffer.isView(obj)) {
      if (this.#treatViewsAsHost) {
        if (typeof this._writeHostObject !== 'function') {
          this.#throwCloneError('Unserializable host object');
        }
        this.#registerObject(obj);
        this.#writeByte(TAG_HOST_OBJECT);
        this._writeHostObject(obj);
        return;
      }
      const tag: unknown = Reflect.apply(getTaTag, obj, []);
      const isDv = typeof tag !== 'string';
      let subtag = -1;
      if (isDv) {
        subtag = ABV_DATAVIEW;
      } else if (Object.hasOwn(TA_TAG_TO_ABV, tag)) {
        subtag = TA_TAG_TO_ABV[tag]!;
      }
      if (subtag === -1) this.#throwCloneError('Unserializable ArrayBufferView');
      const vb = Reflect.apply(isDv ? getDvBuffer : getTaBuffer, obj, []) as ArrayBufferLike;
      const sab = isSAB(vb);
      if (!sab && isDetached(vb as ArrayBuffer)) {
        this.#throwCloneError('An ArrayBuffer is detached and could not be cloned.');
      }
      if (isViewOob(obj, isDv)) {
        this.#throwCloneError('An ArrayBufferView is out of bounds and could not be cloned.');
      }
      const byteLength = Reflect.apply(isDv ? getDvByteLength : getTaByteLength, obj, []) as number;
      const byteOffset = Reflect.apply(isDv ? getDvByteOffset : getTaByteOffset, obj, []) as number;
      const resizable = !sab && probe(getAbResizable, vb) === true;
      const growable = sab && probe(getSabGrowable, vb) === true;
      const bufLen = Reflect.apply(sab ? getSabByteLength! : getAbByteLength, vb, []) as number;
      let flags = 0;
      let tracking = false;
      if (resizable) {
        flags |= 2;
        const elem = elemBytesForSubtag(subtag);
        const wouldTrackLen = bufLen - byteOffset - ((bufLen - byteOffset) % elem);
        const maxL = probe(getAbMaxByteLength, vb);
        if (
          byteLength === wouldTrackLen &&
          typeof maxL === 'number' &&
          isRabLengthTracking(
            obj,
            isDv,
            vb as ArrayBuffer,
            byteOffset,
            byteLength,
            bufLen,
            maxL,
            elem,
          )
        ) {
          tracking = true;
          flags |= 1;
        }
      } else if (growable) {
        // Pure JS cannot safely grow or structuredClone a shared-growable tracking probe;
        // default to tracking when byte geometry matches (most common / safer for forwarded growth).
        const elem = elemBytesForSubtag(subtag);
        const wouldTrackLen = bufLen - byteOffset - ((bufLen - byteOffset) % elem);
        if (byteLength === wouldTrackLen) {
          tracking = true;
          flags |= 1;
        }
      }
      this.#writeArrayBufferOrRef(vb);
      this.#registerObject(obj);
      this.#writeByte(TAG_ARRAY_BUFFER_VIEW);
      this.#writeByte(subtag);
      this.writeUint32(byteOffset);
      this.writeUint32(tracking ? 0 : byteLength);
      this.writeUint32(flags);
      return;
    }

    if (Array.isArray(obj)) {
      this.#writeArray(obj);
      return;
    }

    if (typeof nativeIsError === 'function' && nativeIsError(obj)) {
      this.#writeError(obj);
      return;
    }

    if (isPlainUnbranded(obj)) {
      this.#writePlainObject(obj);
      return;
    }

    if (isAB(obj) || isSAB(obj)) {
      this.#writeArrayBufferOrRef(obj);
      return;
    }

    const dt = probeIf(dateGetTime, obj, dateProto);
    if (typeof dt === 'number') {
      this.#registerObject(obj);
      this.#writeByte(TAG_DATE);
      this.writeDouble(dt);
      return;
    }

    if (obj !== regExpProto) {
      const src = probeIf(reSource, obj, regExpProto);
      if (typeof src === 'string') {
        let mask = 0;
        for (const [getter, bit] of reFlagGetters) {
          if (getter && probe(getter, obj) === true) mask |= bit;
        }
        this.#registerObject(obj);
        this.#writeByte(TAG_REGEXP);
        this.#writeString(src);
        this.writeUint32(mask);
        return;
      }
    }

    if (typeof probeIf(mapSize, obj, mapProto) === 'number') {
      this.#registerObject(obj);
      this.#writeByte(TAG_BEGIN_MAP);
      // Snapshot entries up front to match ordered-table capture and insulate from reentrant mutation.
      const flat: unknown[] = [];
      Reflect.apply(mapForEach, obj, [
        (v: unknown, k: unknown) => {
          flat.push(k, v);
        },
      ]);
      for (const item of flat) this.#writeAny(item);
      this.#writeByte(TAG_END_MAP);
      this.writeUint32(flat.length);
      return;
    }

    if (typeof probeIf(setSize, obj, setProto) === 'number') {
      this.#registerObject(obj);
      this.#writeByte(TAG_BEGIN_SET);
      const items: unknown[] = [];
      Reflect.apply(setForEach, obj, [
        (v: unknown) => {
          items.push(v);
        },
      ]);
      for (const item of items) this.#writeAny(item);
      this.#writeByte(TAG_END_SET);
      this.writeUint32(items.length);
      return;
    }

    const bv = probeIf(boolValueOf, obj, boolProto);
    if (typeof bv === 'boolean') {
      this.#registerObject(obj);
      this.#writeByte(bv ? TAG_TRUE_OBJECT : TAG_FALSE_OBJECT);
      return;
    }
    const nv = probeIf(numValueOf, obj, numProto);
    if (typeof nv === 'number') {
      this.#registerObject(obj);
      this.#writeByte(TAG_NUMBER_OBJECT);
      this.writeDouble(nv);
      return;
    }
    const sv = probeIf(strValueOf, obj, strProto);
    if (typeof sv === 'string') {
      this.#registerObject(obj);
      this.#writeByte(TAG_STRING_OBJECT);
      this.#writeString(sv);
      return;
    }
    const biv = probeIf(bigValueOf, obj, bigProto);
    if (typeof biv === 'bigint') {
      this.#registerObject(obj);
      this.#writeByte(TAG_BIGINT_OBJECT);
      this.#writeBigIntPayload(biv);
      return;
    }
    if (probeIf(symValueOf, obj, symProto) !== NO_BRAND) {
      this.#throwCloneError('[object Symbol] could not be cloned.');
    }

    if (probeIf(wmHas, obj, wmProto, [probeObj]) !== NO_BRAND)
      this.#throwCloneError('#<WeakMap> could not be cloned.');
    if (probeIf(wsHas, obj, wsProto, [probeObj]) !== NO_BRAND)
      this.#throwCloneError('#<WeakSet> could not be cloned.');
    if (probeIf(wrDeref, obj, wrProto) !== NO_BRAND)
      this.#throwCloneError('#<WeakRef> could not be cloned.');
    if (probeIf(frUnreg, obj, frProto, [probeObj]) !== NO_BRAND)
      this.#throwCloneError('#<FinalizationRegistry> could not be cloned.');
    if (
      obj instanceof NativePromise ||
      (typeof globalThis.Promise === 'function' && obj instanceof globalThis.Promise)
    ) {
      this.#throwCloneError('#<Promise> could not be cloned.');
    }

    if (
      typeof nativeIsError !== 'function' &&
      (obj instanceof Error || (typeof DOMException === 'function' && obj instanceof DOMException))
    ) {
      this.#writeError(obj);
      return;
    }

    this.#writePlainObject(obj);
  }

  #writeError(obj: object): void {
    this.#registerObject(obj);
    this.#writeByte(TAG_ERROR);
    const name: unknown = Reflect.get(obj, 'name');
    if (typeof name === 'string' && Object.hasOwn(ERR_NAME_TO_SUB, name)) {
      this.#writeByte(ERR_NAME_TO_SUB[name]!);
    }
    const msgDesc = Object.getOwnPropertyDescriptor(obj, 'message');
    if (msgDesc && 'value' in msgDesc) {
      this.#writeByte(ERR_MESSAGE);
      // `${...}` mirrors ToString and throws TypeError on Symbol (unlike String(sym)).
      this.#writeString(`${msgDesc.value as string}`);
    }
    const stack: unknown = Reflect.get(obj, 'stack');
    if (typeof stack === 'string') {
      this.#writeByte(ERR_STACK);
      this.#writeString(stack);
    }
    const causeDesc = Object.getOwnPropertyDescriptor(obj, 'cause');
    if (causeDesc && 'value' in causeDesc) {
      this.#writeByte(ERR_CAUSE);
      this.#writeAny(causeDesc.value);
    }
    this.#writeByte(ERR_END);
  }

  #writeArray(obj: unknown[]): void {
    this.#registerObject(obj);
    const len = obj.length >>> 0;
    const keys = Object.keys(obj);
    let dense = keys.length >= len;
    if (dense) {
      for (let i = 0; i < len; i++) {
        if (!Object.prototype.propertyIsEnumerable.call(obj, i)) {
          dense = false;
          break;
        }
      }
    }
    if (dense) {
      this.#writeByte(TAG_BEGIN_DENSE_ARRAY);
      this.writeUint32(len);
      for (let i = 0; i < len; i++) {
        if (Object.hasOwn(obj, i)) this.#writeAny(obj[i]);
        else this.#writeByte(TAG_THE_HOLE);
      }
      let extra = 0;
      for (const k of keys) {
        const idx = isArrayIndexKey(k);
        if (idx >= 0 && idx < len) continue;
        if (!Object.hasOwn(obj, k)) continue;
        this.#writePropertyKey(k);
        this.#writeAny(Reflect.get(obj, k));
        extra++;
      }
      this.#writeByte(TAG_END_DENSE_ARRAY);
      this.writeUint32(extra);
      this.writeUint32(len);
    } else {
      this.#writeByte(TAG_BEGIN_SPARSE_ARRAY);
      this.writeUint32(len);
      let written = 0;
      for (const k of keys) {
        if (!Object.hasOwn(obj, k)) continue;
        const idx = isArrayIndexKey(k);
        if (idx >= len) continue;
        this.#writePropertyKey(k);
        this.#writeAny(Reflect.get(obj, k));
        written++;
      }
      this.#writeByte(TAG_END_SPARSE_ARRAY);
      this.writeUint32(written);
      this.writeUint32(len);
    }
  }

  #writePlainObject(obj: object): void {
    this.#registerObject(obj);
    this.#writeByte(TAG_BEGIN_JS_OBJECT);
    const keys = Object.keys(obj);
    let written = 0;
    for (const k of keys) {
      if (!Object.hasOwn(obj, k)) continue;
      this.#writePropertyKey(k);
      this.#writeAny(Reflect.get(obj, k));
      written++;
    }
    this.#writeByte(TAG_END_JS_OBJECT);
    this.writeUint32(written);
  }
}

Object.defineProperty(Serializer.prototype, '_getDataCloneError', {
  value: Error,
  writable: true,
  enumerable: true,
  configurable: true,
});

const HOLE_SENTINEL = Symbol('v8.hole');
const UNRESOLVED_HOST = Symbol('v8.unresolvedHost');
const MAX_DESER_DEPTH = 2000;

export class Deserializer {
  buffer: ArrayBufferView;
  #bytes: Uint8Array;
  #view: DataView;
  #shared: boolean;
  #pos = 0;
  #depth = 0;
  #version: number | undefined = undefined;
  #objects: unknown[] = [];
  #transferredBuffers = new Map<number, ArrayBufferLike>();

  _readHostObject?(): unknown;

  constructor(buffer: ArrayBufferView) {
    if (!ArrayBuffer.isView(buffer)) {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "buffer" argument must be an instance of Buffer, TypedArray, or DataView.',
      );
    }
    this.buffer = buffer;
    this.#shared = isSAB(buffer.buffer);
    if (!this.#shared && isDetached(buffer.buffer as ArrayBuffer)) {
      this.#bytes = new Uint8Array(0);
      this.#view = new DataView(new ArrayBuffer(0));
    } else {
      this.#bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      this.#view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
  }

  #ensureAvailable(count: number): void {
    if (count < 0 || this.#pos + count > this.#bytes.byteLength) {
      throw new Error('Unable to deserialize cloned data due to invalid or unsupported version.');
    }
  }

  #readByte(): number {
    this.#ensureAvailable(1);
    return this.#bytes[this.#pos++]!;
  }

  #peekByte(): number {
    this.#ensureAvailable(1);
    return this.#bytes[this.#pos]!;
  }

  #readVarintBig(): bigint {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const byte = this.#readByte();
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) {
        throw new Error('Unable to deserialize cloned data.');
      }
    }
  }

  readHeader(): boolean {
    while (this.#pos < this.#bytes.byteLength && this.#bytes[this.#pos] === TAG_PADDING) {
      this.#pos++;
    }
    const tag = this.#readByte();
    if (tag !== TAG_VERSION) {
      throw new Error('Unable to deserialize cloned data due to invalid or unsupported version.');
    }
    let version: number;
    try {
      version = this.readUint32();
    } catch {
      throw new Error('Unable to deserialize cloned data due to invalid or unsupported version.');
    }
    if (version < 13 || version > WIRE_VERSION) {
      throw new Error('Unable to deserialize cloned data due to invalid or unsupported version.');
    }
    this.#version = version;
    return true;
  }

  getWireFormatVersion(): number {
    return this.#version ?? 0;
  }

  readUint32(): number {
    const v = this.#readVarintBig();
    if (v > 0xffffffffn) {
      throw new Error('Unable to deserialize cloned data.');
    }
    return Number(v);
  }

  readUint64(): [number, number] {
    const v = this.#readVarintBig();
    if (v > 0xffffffffffffffffn) {
      throw new Error('Unable to deserialize cloned data.');
    }
    const lo = Number(v & 0xffffffffn) >>> 0;
    const hi = Number((v >> 32n) & 0xffffffffn) >>> 0;
    return [hi, lo];
  }

  readDouble(): number {
    this.#ensureAvailable(8);
    const val = this.#view.getFloat64(this.#pos, true);
    this.#pos += 8;
    return val;
  }

  _readRawBytes(length: number): number {
    if (typeof length !== 'number' || !Number.isInteger(length) || length < 0) {
      throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', 'Invalid raw byte length');
    }
    this.#ensureAvailable(length);
    const start = this.#pos;
    this.#pos += length;
    return start;
  }

  readRawBytes(length: number): Buffer {
    const relOffset = this._readRawBytes(length);
    if (!this.#shared && !isDetached(this.#bytes.buffer as ArrayBuffer)) {
      return Buffer.from(
        this.#bytes.buffer as ArrayBuffer,
        this.#bytes.byteOffset + relOffset,
        length,
      );
    }
    const copy = Buffer.allocUnsafe(length);
    copy.set(this.#bytes.subarray(relOffset, relOffset + length));
    return copy;
  }

  transferArrayBuffer(id: number, arrayBuffer: ArrayBufferLike): void {
    const uid = Number(id) >>> 0;
    if (!isAB(arrayBuffer) && !isSAB(arrayBuffer)) {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "arrayBuffer" argument must be an instance of ArrayBuffer or SharedArrayBuffer.',
      );
    }
    this.#transferredBuffers.set(uid, arrayBuffer);
  }

  readValue(): unknown {
    return this.#readAny(false);
  }

  #register<T>(obj: T): T {
    this.#objects.push(obj);
    return obj;
  }

  #readNextTag(): number {
    let tag = this.#readByte();
    while (tag === TAG_PADDING) {
      tag = this.#readByte();
    }
    return tag;
  }

  #readOneByteString(): string {
    const len = this.readUint32();
    const start = this._readRawBytes(len);
    let out = '';
    const end = start + len;
    for (let i = start; i < end; i++) {
      out += String.fromCharCode(this.#bytes[i]!);
    }
    return out;
  }

  #readUtf8String(): string {
    const byteLen = this.readUint32();
    const start = this._readRawBytes(byteLen);
    const sub = this.#bytes.subarray(start, start + byteLen);
    // Chromium's TextDecoder rejects SAB-backed views.
    return UTF8_DECODER.decode(this.#shared ? sub.slice() : sub);
  }

  #readTwoByteString(): string {
    const byteLen = this.readUint32();
    if ((byteLen & 1) !== 0) {
      throw new Error('Unable to deserialize cloned data.');
    }
    const start = this._readRawBytes(byteLen);
    let out = '';
    for (let i = 0; i < byteLen; i += 2) {
      const code = this.#bytes[start + i]! | (this.#bytes[start + i + 1]! << 8);
      out += String.fromCharCode(code);
    }
    return out;
  }

  #readStringValue(): string {
    const tag = this.#readNextTag();
    if (tag === TAG_ONE_BYTE_STRING) return this.#readOneByteString();
    if (tag === TAG_UTF8_STRING) return this.#readUtf8String();
    if (tag === TAG_TWO_BYTE_STRING) return this.#readTwoByteString();
    throw new Error('Unable to deserialize cloned data.');
  }

  #readPropertyKey(): string {
    const tag = this.#readNextTag();
    if (tag === TAG_ONE_BYTE_STRING) return this.#readOneByteString();
    if (tag === TAG_UTF8_STRING) return this.#readUtf8String();
    if (tag === TAG_TWO_BYTE_STRING) return this.#readTwoByteString();
    if (tag === TAG_UINT32) return String(this.readUint32());
    if (tag === TAG_INT32) {
      const zz = this.readUint32();
      const v = (zz >>> 1) ^ -(zz & 1);
      if (v < 0) throw new Error('Unable to deserialize cloned data.');
      return String(v);
    }
    throw new Error('Unable to deserialize cloned data.');
  }

  #readBigIntPayload(): bigint {
    const bitfield = this.#readVarintBig();
    const neg = (bitfield & 1n) !== 0n;
    const blenBig = bitfield >> 1n;
    if (blenBig > 0xffffffffn) throw new Error('Unable to deserialize cloned data.');
    const byteLen = Number(blenBig);
    if (byteLen === 0) return 0n;
    const start = this._readRawBytes(byteLen);
    let mag = 0n;
    for (let i = byteLen - 1; i >= 0; i--) {
      mag = (mag << 8n) | BigInt(this.#bytes[start + i]!);
    }
    return neg ? -mag : mag;
  }

  #maybeWrapView(ab: ArrayBufferLike): ArrayBufferLike | ArrayBufferView {
    while (this.#pos < this.#bytes.byteLength && this.#bytes[this.#pos] === TAG_PADDING) {
      this.#pos++;
    }
    if (this.#pos < this.#bytes.byteLength && this.#bytes[this.#pos] === TAG_ARRAY_BUFFER_VIEW) {
      this.#pos++;
      const subtag = this.#readByte();
      const byteOffset = this.readUint32();
      const byteLength = this.readUint32();
      let tracking = false;
      const sab = isSAB(ab);
      if ((this.#version ?? 0) >= 14) {
        const flags = this.readUint32();
        if ((flags & ~3) !== 0) throw new Error('Unable to deserialize cloned data.');
        tracking = (flags & 1) !== 0;
        const isRabFlag = (flags & 2) !== 0;
        const resizable = !sab && probe(getAbResizable, ab) === true;
        const growable = sab && probe(getSabGrowable, ab) === true;
        if (isRabFlag !== resizable) throw new Error('Unable to deserialize cloned data.');
        if (tracking && (byteLength !== 0 || (!resizable && !growable))) {
          throw new Error('Unable to deserialize cloned data.');
        }
      }
      if (!sab && isDetached(ab as ArrayBuffer)) {
        throw new Error('Unable to deserialize cloned data.');
      }
      const view = constructBareView(subtag, ab, byteOffset, byteLength, tracking);
      return this.#register(view);
    }
    return ab;
  }

  #readError(): Error {
    let Ctor: ErrorConstructor = Error;
    const first = this.#peekByte();
    if (first === ERR_EVAL) {
      this.#readByte();
      Ctor = EvalError;
    } else if (first === ERR_RANGE) {
      this.#readByte();
      Ctor = RangeError;
    } else if (first === ERR_REFERENCE) {
      this.#readByte();
      Ctor = ReferenceError;
    } else if (first === ERR_SYNTAX) {
      this.#readByte();
      Ctor = SyntaxError;
    } else if (first === ERR_TYPE) {
      this.#readByte();
      Ctor = TypeError;
    } else if (first === ERR_URI) {
      this.#readByte();
      Ctor = URIError;
    }

    const err = new Ctor();
    Object.defineProperty(err, 'stack', {
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    this.#register(err);

    let seenMsg = false;
    let seenStack = false;
    let seenCause = false;
    for (;;) {
      const sub = this.#readByte();
      if (sub === ERR_END) break;
      if (sub === ERR_MESSAGE && !seenMsg && !seenStack && !seenCause) {
        seenMsg = true;
        Object.defineProperty(err, 'message', {
          value: this.#readStringValue(),
          writable: true,
          enumerable: false,
          configurable: true,
        });
      } else if (sub === ERR_STACK && !seenStack && !seenCause) {
        seenStack = true;
        Object.defineProperty(err, 'stack', {
          value: this.#readStringValue(),
          writable: true,
          enumerable: false,
          configurable: true,
        });
      } else if (sub === ERR_CAUSE && !seenCause) {
        seenCause = true;
        const cause = this.#readAny(false);
        Object.defineProperty(err, 'cause', {
          value: cause,
          writable: true,
          enumerable: false,
          configurable: true,
        });
      } else {
        throw new Error('Unable to deserialize cloned data.');
      }
    }
    return err;
  }

  #readAny(allowHole: boolean): unknown {
    if (this.#depth >= MAX_DESER_DEPTH) {
      throw new Error('Unable to deserialize cloned data.');
    }
    this.#depth++;
    try {
      return this.#readAnyInner(allowHole);
    } finally {
      this.#depth--;
    }
  }

  #readAnyInner(allowHole: boolean): unknown {
    const tag = this.#readNextTag();
    switch (tag) {
      case TAG_UNDEFINED:
        return undefined;
      case TAG_NULL:
        return null;
      case TAG_TRUE:
        return true;
      case TAG_FALSE:
        return false;
      case TAG_THE_HOLE:
        if (allowHole) return HOLE_SENTINEL;
        throw new Error('Unable to deserialize cloned data.');
      case TAG_INT32: {
        const zigzag = this.readUint32();
        return (zigzag >>> 1) ^ -(zigzag & 1);
      }
      case TAG_UINT32:
        return this.readUint32();
      case TAG_DOUBLE:
        return this.readDouble();
      case TAG_BIGINT:
        return this.#readBigIntPayload();
      case TAG_ONE_BYTE_STRING:
        return this.#readOneByteString();
      case TAG_UTF8_STRING:
        return this.#readUtf8String();
      case TAG_TWO_BYTE_STRING:
        return this.#readTwoByteString();
      case TAG_OBJECT_REF: {
        const id = this.readUint32();
        if (id >= this.#objects.length) throw new Error('Unable to deserialize cloned data.');
        const target = this.#objects[id];
        if (target === UNRESOLVED_HOST) throw new Error('Unable to deserialize cloned data.');
        if (
          this.#pos < this.#bytes.byteLength &&
          (this.#bytes[this.#pos] === TAG_ARRAY_BUFFER_VIEW ||
            this.#bytes[this.#pos] === TAG_PADDING) &&
          (isAB(target) || isSAB(target))
        ) {
          return this.#maybeWrapView(target);
        }
        return target;
      }
      case TAG_ARRAY_BUFFER: {
        const byteLen = this.readUint32();
        const start = this._readRawBytes(byteLen);
        let ab: ArrayBuffer;
        try {
          ab = new ArrayBuffer(byteLen);
        } catch {
          throw new Error('Unable to deserialize cloned data.');
        }
        new Uint8Array(ab).set(this.#bytes.subarray(start, start + byteLen));
        this.#register(ab);
        return this.#maybeWrapView(ab);
      }
      case TAG_RESIZABLE_ARRAY_BUFFER: {
        const byteLen = this.readUint32();
        const maxByteLen = this.readUint32();
        if (byteLen > maxByteLen) throw new Error('Unable to deserialize cloned data.');
        const start = this._readRawBytes(byteLen);
        let ab: ArrayBuffer;
        try {
          ab = Reflect.construct(ArrayBuffer, [
            byteLen,
            { maxByteLength: maxByteLen },
          ]) as ArrayBuffer;
        } catch {
          throw new Error('Unable to deserialize cloned data.');
        }
        new Uint8Array(ab).set(this.#bytes.subarray(start, start + byteLen));
        this.#register(ab);
        return this.#maybeWrapView(ab);
      }
      case TAG_ARRAY_BUFFER_TRANSFER:
      case TAG_SHARED_ARRAY_BUFFER: {
        const xferId = this.readUint32();
        const ab = this.#transferredBuffers.get(xferId);
        if (!ab) throw new Error('Unable to deserialize cloned data.');
        if (tag === TAG_SHARED_ARRAY_BUFFER ? !isSAB(ab) : isSAB(ab)) {
          throw new Error('Unable to deserialize cloned data.');
        }
        this.#register(ab);
        return this.#maybeWrapView(ab);
      }
      case TAG_HOST_OBJECT: {
        if (typeof this._readHostObject !== 'function') {
          throw new Error('Unable to deserialize host object.');
        }
        // Reserve slot before nested readValue() to match serializer registration order.
        const idx = this.#objects.length;
        this.#objects.push(UNRESOLVED_HOST);
        const hostVal = this._readHostObject();
        this.#objects[idx] = hostVal;
        return hostVal;
      }
      case TAG_DATE:
        return this.#register(new Date(this.readDouble()));
      case TAG_TRUE_OBJECT:
        return this.#register(new Boolean(true));
      case TAG_FALSE_OBJECT:
        return this.#register(new Boolean(false));
      case TAG_NUMBER_OBJECT:
        return this.#register(new Number(this.readDouble()));
      case TAG_STRING_OBJECT:
        return this.#register(new String(this.#readStringValue()));
      case TAG_BIGINT_OBJECT:
        return this.#register(Object(this.#readBigIntPayload()));
      case TAG_REGEXP: {
        const source = this.#readStringValue();
        const flags = decodeRegExpFlags(this.readUint32());
        let re: RegExp;
        try {
          re = new RegExp(source, flags);
        } catch {
          throw new Error('Unable to deserialize cloned data.');
        }
        return this.#register(re);
      }
      case TAG_BEGIN_JS_OBJECT: {
        const obj: Record<string, unknown> = {};
        this.#register(obj);
        let count = 0;
        while (this.#peekByteAfterPadding() !== TAG_END_JS_OBJECT) {
          const key = this.#readPropertyKey();
          if (Object.hasOwn(obj, key)) throw new Error('Unable to deserialize cloned data.');
          const val = this.#readAny(false);
          Object.defineProperty(obj, key, {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
          count++;
        }
        this.#readNextTag();
        if (this.readUint32() !== count) throw new Error('Unable to deserialize cloned data.');
        return obj;
      }
      case TAG_BEGIN_DENSE_ARRAY: {
        const len = this.readUint32();
        if (len > this.#bytes.byteLength - this.#pos) {
          throw new Error('Unable to deserialize cloned data.');
        }
        const arr = new Array<unknown>(len);
        this.#register(arr);
        for (let i = 0; i < len; i++) {
          const elem = this.#readAny(true);
          if (elem !== HOLE_SENTINEL) {
            Object.defineProperty(arr, i, {
              value: elem,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
        }
        let extra = 0;
        while (this.#peekByteAfterPadding() !== TAG_END_DENSE_ARRAY) {
          const key = this.#readPropertyKey();
          const ki = isArrayIndexKey(key);
          if (key === 'length' || (ki >= 0 && ki < len) || Object.hasOwn(arr, key)) {
            throw new Error('Unable to deserialize cloned data.');
          }
          const val = this.#readAny(false);
          Object.defineProperty(arr, key, {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
          extra++;
        }
        this.#readNextTag();
        const expectedExtra = this.readUint32();
        const expectedLen = this.readUint32();
        if (expectedExtra !== extra || expectedLen !== len) {
          throw new Error('Unable to deserialize cloned data.');
        }
        return arr;
      }
      case TAG_BEGIN_SPARSE_ARRAY: {
        const len = this.readUint32();
        const arr = new Array<unknown>(len);
        this.#register(arr);
        let props = 0;
        while (this.#peekByteAfterPadding() !== TAG_END_SPARSE_ARRAY) {
          const key = this.#readPropertyKey();
          if (key === 'length' || Object.hasOwn(arr, key)) {
            throw new Error('Unable to deserialize cloned data.');
          }
          const val = this.#readAny(false);
          Object.defineProperty(arr, key, {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
          props++;
        }
        this.#readNextTag();
        const expectedProps = this.readUint32();
        const expectedLen = this.readUint32();
        if (expectedProps !== props || expectedLen !== len) {
          throw new Error('Unable to deserialize cloned data.');
        }
        return arr;
      }
      case TAG_BEGIN_MAP: {
        const map = new Map<unknown, unknown>();
        this.#register(map);
        let entries = 0;
        while (this.#peekByteAfterPadding() !== TAG_END_MAP) {
          const k = this.#readAny(false);
          const v = this.#readAny(false);
          map.set(k, v);
          entries += 2;
        }
        this.#readNextTag();
        if (this.readUint32() !== entries) throw new Error('Unable to deserialize cloned data.');
        return map;
      }
      case TAG_BEGIN_SET: {
        const set = new Set<unknown>();
        this.#register(set);
        let items = 0;
        while (this.#peekByteAfterPadding() !== TAG_END_SET) {
          set.add(this.#readAny(false));
          items++;
        }
        this.#readNextTag();
        if (this.readUint32() !== items) throw new Error('Unable to deserialize cloned data.');
        return set;
      }
      case TAG_ERROR:
        return this.#readError();
      default:
        throw new Error('Unable to deserialize cloned data.');
    }
  }

  #peekByteAfterPadding(): number {
    while (this.#pos < this.#bytes.byteLength && this.#bytes[this.#pos] === TAG_PADDING) {
      this.#pos++;
    }
    return this.#peekByte();
  }
}

export class DefaultSerializer extends Serializer {
  constructor() {
    super();
    this._setTreatArrayBufferViewsAsHostObjects(true);
  }

  override _writeHostObject(abView: object): void {
    const mkErr = () =>
      typeof this._getDataCloneError === 'function'
        ? this._getDataCloneError('Unserializable host object')
        : new Error('Unserializable host object');
    if (!ArrayBuffer.isView(abView)) throw mkErr();
    const idx = defaultHostTypeIndex(abView);
    if (idx === -1) throw mkErr();
    this.writeUint32(idx);
    this.writeUint32(abView.byteLength);
    this.writeRawBytes(new Uint8Array(abView.buffer, abView.byteOffset, abView.byteLength));
  }
}

export class DefaultDeserializer extends Deserializer {
  override _readHostObject(): unknown {
    const typeIndex = this.readUint32();
    const byteLength = this.readUint32();
    const buf = this.readRawBytes(byteLength);
    return constructHostView(typeIndex, buf.buffer, buf.byteOffset, byteLength);
  }
}

export function serialize(value: unknown): Buffer {
  const ser = new DefaultSerializer();
  ser.writeHeader();
  ser.writeValue(value);
  return ser.releaseBuffer();
}

export function deserialize(buffer: ArrayBufferView): unknown {
  const des = new DefaultDeserializer(buffer);
  des.readHeader();
  return des.readValue();
}
