import { Buffer, kMaxLength } from 'buffer';
import {
  ZStream,
  type Z_FlushMode,
  zlibDeflate,
  zlibDeflateEnd,
  zlibDeflateInit2,
  zlibDeflateReset,
  zlibDeflateSetDictionary,
  zlibInflate,
  zlibInflateEnd,
  zlibInflateInit2,
  zlibInflateReset,
  zlibInflateSetDictionary,
} from 'pako';
import browserProcess from 'process/browser';
import { Transform, finished } from 'readable-stream/lib/stream.js';
import { encoder, fault, record } from './protocol';
import { createBrotliClasses } from './zlib-brotli';
import { createZstdClasses } from './zlib-zstd';

// Node 24.23.0's `zlib.constants` (internalBinding('constants').zlib), copied
// value for value. ZLIB_VERNUM is Node's linked zlib 1.3.2.1; the engine here is
// pako 3.0.1, a JavaScript port of zlib whose deflate output matched Node's
// byte for byte on the tested inputs and levels (tests/zlib-streams.spec.ts).
export const CONSTANTS = {
  Z_NO_FLUSH: 0,
  Z_PARTIAL_FLUSH: 1,
  Z_SYNC_FLUSH: 2,
  Z_FULL_FLUSH: 3,
  Z_FINISH: 4,
  Z_BLOCK: 5,
  Z_OK: 0,
  Z_STREAM_END: 1,
  Z_NEED_DICT: 2,
  Z_ERRNO: -1,
  Z_STREAM_ERROR: -2,
  Z_DATA_ERROR: -3,
  Z_MEM_ERROR: -4,
  Z_BUF_ERROR: -5,
  Z_VERSION_ERROR: -6,
  Z_NO_COMPRESSION: 0,
  Z_BEST_SPEED: 1,
  Z_BEST_COMPRESSION: 9,
  Z_DEFAULT_COMPRESSION: -1,
  Z_FILTERED: 1,
  Z_HUFFMAN_ONLY: 2,
  Z_RLE: 3,
  Z_FIXED: 4,
  Z_DEFAULT_STRATEGY: 0,
  ZLIB_VERNUM: 4897,
  DEFLATE: 1,
  INFLATE: 2,
  GZIP: 3,
  GUNZIP: 4,
  DEFLATERAW: 5,
  INFLATERAW: 6,
  UNZIP: 7,
  BROTLI_DECODE: 8,
  BROTLI_ENCODE: 9,
  ZSTD_DECOMPRESS: 11,
  ZSTD_COMPRESS: 10,
  Z_MIN_WINDOWBITS: 8,
  Z_MAX_WINDOWBITS: 15,
  Z_DEFAULT_WINDOWBITS: 15,
  Z_MIN_CHUNK: 64,
  Z_MAX_CHUNK: Number.POSITIVE_INFINITY,
  Z_DEFAULT_CHUNK: 16384,
  Z_MIN_MEMLEVEL: 1,
  Z_MAX_MEMLEVEL: 9,
  Z_DEFAULT_MEMLEVEL: 8,
  Z_MIN_LEVEL: -1,
  Z_MAX_LEVEL: 9,
  Z_DEFAULT_LEVEL: -1,
  BROTLI_OPERATION_PROCESS: 0,
  BROTLI_OPERATION_FLUSH: 1,
  BROTLI_OPERATION_FINISH: 2,
  BROTLI_OPERATION_EMIT_METADATA: 3,
  BROTLI_PARAM_MODE: 0,
  BROTLI_MODE_GENERIC: 0,
  BROTLI_MODE_TEXT: 1,
  BROTLI_MODE_FONT: 2,
  BROTLI_DEFAULT_MODE: 0,
  BROTLI_PARAM_QUALITY: 1,
  BROTLI_MIN_QUALITY: 0,
  BROTLI_MAX_QUALITY: 11,
  BROTLI_DEFAULT_QUALITY: 11,
  BROTLI_PARAM_LGWIN: 2,
  BROTLI_MIN_WINDOW_BITS: 10,
  BROTLI_MAX_WINDOW_BITS: 24,
  BROTLI_LARGE_MAX_WINDOW_BITS: 30,
  BROTLI_DEFAULT_WINDOW: 22,
  BROTLI_PARAM_LGBLOCK: 3,
  BROTLI_MIN_INPUT_BLOCK_BITS: 16,
  BROTLI_MAX_INPUT_BLOCK_BITS: 24,
  BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING: 4,
  BROTLI_PARAM_SIZE_HINT: 5,
  BROTLI_PARAM_LARGE_WINDOW: 6,
  BROTLI_PARAM_NPOSTFIX: 7,
  BROTLI_PARAM_NDIRECT: 8,
  BROTLI_DECODER_RESULT_ERROR: 0,
  BROTLI_DECODER_RESULT_SUCCESS: 1,
  BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT: 2,
  BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT: 3,
  BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION: 0,
  BROTLI_DECODER_PARAM_LARGE_WINDOW: 1,
  BROTLI_DECODER_NO_ERROR: 0,
  BROTLI_DECODER_SUCCESS: 1,
  BROTLI_DECODER_NEEDS_MORE_INPUT: 2,
  BROTLI_DECODER_NEEDS_MORE_OUTPUT: 3,
  BROTLI_DECODER_ERROR_FORMAT_EXUBERANT_NIBBLE: -1,
  BROTLI_DECODER_ERROR_FORMAT_RESERVED: -2,
  BROTLI_DECODER_ERROR_FORMAT_EXUBERANT_META_NIBBLE: -3,
  BROTLI_DECODER_ERROR_FORMAT_SIMPLE_HUFFMAN_ALPHABET: -4,
  BROTLI_DECODER_ERROR_FORMAT_SIMPLE_HUFFMAN_SAME: -5,
  BROTLI_DECODER_ERROR_FORMAT_CL_SPACE: -6,
  BROTLI_DECODER_ERROR_FORMAT_HUFFMAN_SPACE: -7,
  BROTLI_DECODER_ERROR_FORMAT_CONTEXT_MAP_REPEAT: -8,
  BROTLI_DECODER_ERROR_FORMAT_BLOCK_LENGTH_1: -9,
  BROTLI_DECODER_ERROR_FORMAT_BLOCK_LENGTH_2: -10,
  BROTLI_DECODER_ERROR_FORMAT_TRANSFORM: -11,
  BROTLI_DECODER_ERROR_FORMAT_DICTIONARY: -12,
  BROTLI_DECODER_ERROR_FORMAT_WINDOW_BITS: -13,
  BROTLI_DECODER_ERROR_FORMAT_PADDING_1: -14,
  BROTLI_DECODER_ERROR_FORMAT_PADDING_2: -15,
  BROTLI_DECODER_ERROR_FORMAT_DISTANCE: -16,
  BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH: -17,
  BROTLI_DECODER_ERROR_COMPOUND_DICTIONARY: -18,
  BROTLI_DECODER_ERROR_DICTIONARY_NOT_SET: -19,
  BROTLI_DECODER_ERROR_INVALID_ARGUMENTS: -20,
  BROTLI_DECODER_ERROR_ALLOC_CONTEXT_MODES: -21,
  BROTLI_DECODER_ERROR_ALLOC_TREE_GROUPS: -22,
  BROTLI_DECODER_ERROR_ALLOC_CONTEXT_MAP: -25,
  BROTLI_DECODER_ERROR_ALLOC_RING_BUFFER_1: -26,
  BROTLI_DECODER_ERROR_ALLOC_RING_BUFFER_2: -27,
  BROTLI_DECODER_ERROR_ALLOC_BLOCK_TYPE_TREES: -30,
  BROTLI_DECODER_ERROR_UNREACHABLE: -31,
  ZSTD_e_continue: 0,
  ZSTD_e_flush: 1,
  ZSTD_e_end: 2,
  ZSTD_fast: 1,
  ZSTD_dfast: 2,
  ZSTD_greedy: 3,
  ZSTD_lazy: 4,
  ZSTD_lazy2: 5,
  ZSTD_btlazy2: 6,
  ZSTD_btopt: 7,
  ZSTD_btultra: 8,
  ZSTD_btultra2: 9,
  ZSTD_c_compressionLevel: 100,
  ZSTD_c_windowLog: 101,
  ZSTD_c_hashLog: 102,
  ZSTD_c_chainLog: 103,
  ZSTD_c_searchLog: 104,
  ZSTD_c_minMatch: 105,
  ZSTD_c_targetLength: 106,
  ZSTD_c_strategy: 107,
  ZSTD_c_enableLongDistanceMatching: 160,
  ZSTD_c_ldmHashLog: 161,
  ZSTD_c_ldmMinMatch: 162,
  ZSTD_c_ldmBucketSizeLog: 163,
  ZSTD_c_ldmHashRateLog: 164,
  ZSTD_c_contentSizeFlag: 200,
  ZSTD_c_checksumFlag: 201,
  ZSTD_c_dictIDFlag: 202,
  ZSTD_c_nbWorkers: 400,
  ZSTD_c_jobSize: 401,
  ZSTD_c_overlapLog: 402,
  ZSTD_d_windowLogMax: 100,
  ZSTD_CLEVEL_DEFAULT: 3,
  ZSTD_error_no_error: 0,
  ZSTD_error_GENERIC: 1,
  ZSTD_error_prefix_unknown: 10,
  ZSTD_error_version_unsupported: 12,
  ZSTD_error_frameParameter_unsupported: 14,
  ZSTD_error_frameParameter_windowTooLarge: 16,
  ZSTD_error_corruption_detected: 20,
  ZSTD_error_checksum_wrong: 22,
  ZSTD_error_literals_headerWrong: 24,
  ZSTD_error_dictionary_corrupted: 30,
  ZSTD_error_dictionary_wrong: 32,
  ZSTD_error_dictionaryCreation_failed: 34,
  ZSTD_error_parameter_unsupported: 40,
  ZSTD_error_parameter_combination_unsupported: 41,
  ZSTD_error_parameter_outOfBound: 42,
  ZSTD_error_tableLog_tooLarge: 44,
  ZSTD_error_maxSymbolValue_tooLarge: 46,
  ZSTD_error_maxSymbolValue_tooSmall: 48,
  ZSTD_error_stabilityCondition_notRespected: 50,
  ZSTD_error_stage_wrong: 60,
  ZSTD_error_init_missing: 62,
  ZSTD_error_memory_allocation: 64,
  ZSTD_error_workSpace_tooSmall: 66,
  ZSTD_error_dstSize_tooSmall: 70,
  ZSTD_error_srcSize_wrong: 72,
  ZSTD_error_dstBuffer_null: 74,
  ZSTD_error_noForwardProgress_destFull: 80,
  ZSTD_error_noForwardProgress_inputEmpty: 82,
};

const {
  Z_NO_FLUSH,
  Z_BLOCK,
  Z_PARTIAL_FLUSH,
  Z_SYNC_FLUSH,
  Z_FULL_FLUSH,
  Z_FINISH,
  Z_OK,
  Z_STREAM_END,
  Z_NEED_DICT,
  Z_DATA_ERROR,
  Z_BUF_ERROR,
  DEFLATE,
  INFLATE,
  GZIP,
  GUNZIP,
  DEFLATERAW,
  INFLATERAW,
  UNZIP,
  BROTLI_DECODE,
  BROTLI_ENCODE,
  ZSTD_COMPRESS,
  ZSTD_DECOMPRESS,
  BROTLI_OPERATION_PROCESS,
  BROTLI_OPERATION_EMIT_METADATA,
  ZSTD_e_continue,
  ZSTD_e_end,
  Z_MIN_CHUNK,
  Z_DEFAULT_CHUNK,
  Z_MIN_WINDOWBITS,
  Z_MAX_WINDOWBITS,
  Z_DEFAULT_WINDOWBITS,
  Z_MIN_LEVEL,
  Z_MAX_LEVEL,
  Z_DEFAULT_COMPRESSION,
  Z_MIN_MEMLEVEL,
  Z_MAX_MEMLEVEL,
  Z_DEFAULT_MEMLEVEL,
  Z_DEFAULT_STRATEGY,
  Z_FIXED,
} = CONSTANTS;

const CODES: Record<string, string | number> = {
  Z_OK: 0,
  Z_STREAM_END: 1,
  Z_NEED_DICT: 2,
  Z_ERRNO: -1,
  Z_STREAM_ERROR: -2,
  Z_DATA_ERROR: -3,
  Z_MEM_ERROR: -4,
  Z_BUF_ERROR: -5,
  Z_VERSION_ERROR: -6,
};
for (const key of Object.keys(CODES)) CODES[CODES[key]] = key;

// The default output bound, buffer.kMaxLength as in Node: the guest Buffer's
// own limit (buffer 6.0.3: 2^31 - 1).

// --- Node-shaped argument errors (lib/internal/errors.js) --------------------

function received(value: unknown): string {
  if (value == null) return ` Received ${String(value)}`;
  if (typeof value === 'function') return ` Received function ${value.name}`;
  if (typeof value === 'object')
    return ` Received an instance of ${(value as object).constructor?.name ?? 'Object'}`;
  let shown =
    typeof value === 'string'
      ? `'${value.length > 28 ? value.slice(0, 25) + '...' : value}'`
      : String(value);
  if (typeof value === 'bigint') shown += 'n';
  return ` Received type ${typeof value} (${shown})`;
}

export function invalidArgType(name: string, expected: string, value: unknown) {
  const kind = name.includes('.') ? 'property' : 'argument';
  return Object.assign(
    new TypeError(`The "${name}" ${kind} must be ${expected}.${received(value)}`),
    {
      code: 'ERR_INVALID_ARG_TYPE',
    },
  );
}

export function outOfRange(name: string, range: string, value: unknown) {
  return Object.assign(
    new RangeError(
      `The value of "${name}" is out of range. It must be ${range}. Received ${String(value)}`,
    ),
    { code: 'ERR_OUT_OF_RANGE' },
  );
}

function bufferTooLarge(max: number) {
  return Object.assign(new RangeError(`Cannot create a Buffer larger than ${max} bytes`), {
    code: 'ERR_BUFFER_TOO_LARGE',
  });
}

/** Node's checkFiniteNumber: undefined and NaN select the default. */
function finiteNumber(value: unknown, name: string): value is number {
  if (value === undefined) return false;
  if (Number.isFinite(value)) return true;
  if (Number.isNaN(value)) return false;
  if (typeof value !== 'number') throw invalidArgType(name, 'of type number', value);
  throw outOfRange(name, 'a finite number', value);
}

function rangeOrDefault(value: unknown, name: string, lower: number, upper: number, def: number) {
  if (!finiteNumber(value, name)) return def;
  if (!Number.isInteger(value)) throw outOfRange(name, 'an integer', value);
  if (value < lower || value > upper) throw outOfRange(name, `>= ${lower} and <= ${upper}`, value);
  return value;
}

const MAX_CHUNK_SIZE = Math.min(kMaxLength, 256 * 1024 * 1024);

// Intrinsic un-spoofable typed-array / DataView / ArrayBuffer accessors.
type AnyGetter = (this: unknown) => unknown;
function requireGetter(proto: object, prop: string): AnyGetter {
  const get = Object.getOwnPropertyDescriptor(proto, prop)?.get;
  if (typeof get !== 'function') throw fault('ERR_INTERNAL_ASSERTION', `missing ${prop} getter`);
  return get;
}

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const taTag: AnyGetter | undefined = Object.getOwnPropertyDescriptor(
  typedArrayProto,
  Symbol.toStringTag,
)?.get;
const taByteLength = requireGetter(typedArrayProto, 'byteLength');
const taByteOffset = requireGetter(typedArrayProto, 'byteOffset');
const taBuffer = requireGetter(typedArrayProto, 'buffer');
const dvByteLength = requireGetter(DataView.prototype, 'byteLength');
const dvByteOffset = requireGetter(DataView.prototype, 'byteOffset');
const dvBuffer = requireGetter(DataView.prototype, 'buffer');
const abByteLength = requireGetter(ArrayBuffer.prototype, 'byteLength');
const sabByteLength: AnyGetter | undefined =
  typeof SharedArrayBuffer === 'function'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;

function isAnyArrayBuffer(value: unknown): value is ArrayBuffer | SharedArrayBuffer {
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return false;
  const preferSab =
    sabByteLength !== undefined &&
    !(value instanceof ArrayBuffer) &&
    typeof SharedArrayBuffer === 'function' &&
    value instanceof SharedArrayBuffer;
  const first = preferSab ? sabByteLength : abByteLength;
  const second = preferSab ? abByteLength : sabByteLength;
  try {
    first.call(value);
    return true;
  } catch {
    if (!second) return false;
    try {
      second.call(value);
      return true;
    } catch {
      return false;
    }
  }
}

function viewAsUint8(view: ArrayBufferView): Uint8Array {
  let buf: ArrayBufferLike;
  let off: number;
  let len: number;
  const preferDv = taTag ? typeof taTag.call(view) !== 'string' : view instanceof DataView;
  try {
    buf = (preferDv ? dvBuffer : taBuffer).call(view) as ArrayBufferLike;
    off = (preferDv ? dvByteOffset : taByteOffset).call(view) as number;
    len = (preferDv ? dvByteLength : taByteLength).call(view) as number;
  } catch {
    try {
      buf = (preferDv ? taBuffer : dvBuffer).call(view) as ArrayBufferLike;
      off = (preferDv ? taByteOffset : dvByteOffset).call(view) as number;
      len = (preferDv ? taByteLength : dvByteLength).call(view) as number;
    } catch {
      return new Uint8Array(0);
    }
  }
  if (len === 0) return new Uint8Array(0);
  return new Uint8Array(buf, off, len);
}

function bufferBoundsError(which: 'input' | 'output') {
  return Object.assign(new RangeError(`${which} buffer is out of bounds`), {
    code: 'ERR_OUT_OF_RANGE',
  });
}

function resolveWriteBuffer(
  value: unknown,
  off: number,
  len: number,
  which: 'input' | 'output',
): Uint8Array {
  if (!ArrayBuffer.isView(value)) {
    throw invalidArgType(which, 'an instance of Buffer, TypedArray, or DataView', value);
  }
  const bytes = viewAsUint8(value);
  if (
    typeof off !== 'number' ||
    typeof len !== 'number' ||
    !Number.isSafeInteger(off) ||
    !Number.isSafeInteger(len) ||
    off < 0 ||
    len < 0 ||
    off + len > bytes.byteLength
  ) {
    throw bufferBoundsError(which);
  }
  return bytes;
}

export function validateDictionary(given: unknown): Uint8Array | undefined {
  if (given === undefined) return undefined;
  if (ArrayBuffer.isView(given)) return viewAsUint8(given);
  if (isAnyArrayBuffer(given)) return new Uint8Array(given);
  throw invalidArgType(
    'options.dictionary',
    'an instance of Buffer, TypedArray, DataView, or ArrayBuffer',
    given,
  );
}

// pako/zlib configuration_table indexed by level 0..9: [good, lazy, nice, chain].
const DEFLATE_CONFIG: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 0, 0],
  [4, 4, 8, 4],
  [4, 5, 16, 8],
  [4, 6, 32, 32],
  [4, 4, 16, 16],
  [8, 16, 32, 32],
  [8, 16, 128, 128],
  [8, 32, 128, 256],
  [32, 128, 258, 1024],
  [32, 258, 258, 4096],
];

const DEFLATE_FINISH_STATE = 666;

interface PakoDeflateState {
  status: number;
  last_flush: number;
  pending: number;
  strstart: number;
  block_start: number;
  lookahead: number;
  level: number;
  strategy: number;
  matches: number;
  match_available: number;
  match_length: number;
  prev_length: number;
  max_lazy_match: number;
  good_match: number;
  nice_match: number;
  max_chain_length: number;
  w_size: number;
  hash_size: number;
  head: Uint16Array;
  prev: Uint16Array;
}

function slideDeflateHash(s: PakoDeflateState): void {
  const wsize = s.w_size;
  const head = s.head;
  for (let p = s.hash_size - 1; p >= 0; p--) {
    const m = head[p];
    head[p] = m >= wsize ? m - wsize : 0;
  }
  const prev = s.prev;
  for (let p = wsize - 1; p >= 0; p--) {
    const m = prev[p];
    prev[p] = m >= wsize ? m - wsize : 0;
  }
}

function deflateFuncGroup(level: number): number {
  if (level === 0) return 0;
  return level <= 3 ? 1 : 2;
}

let crcTable: Uint32Array | undefined;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32(data: unknown, value: unknown = 0): number {
  if (typeof data !== 'string' && !ArrayBuffer.isView(data)) {
    throw invalidArgType(
      'data',
      'of type string or an instance of Buffer, TypedArray, or DataView',
      data,
    );
  }

  if (typeof value !== 'number') {
    throw invalidArgType('value', 'of type number', value);
  }
  if (!Number.isInteger(value)) {
    throw outOfRange('value', 'an integer', value);
  }
  if (value < 0 || value > 4294967295) {
    throw outOfRange('value', '>= 0 && <= 4294967295', value);
  }

  let bytes: Uint8Array;
  if (typeof data === 'string') {
    if (data.length === 0) return value >>> 0;
    bytes = encoder.encode(data);
  } else {
    // In Node 22 / C zlib, a detached ArrayBuffer backing store supplies Z_NULL
    // to crc32(crc, Z_NULL, 0), which returns 0 (and DataView.prototype.byteLength
    // throws TypeError if read on a detached buffer).
    const isTa = taTag ? typeof taTag.call(data) === 'string' : !(data instanceof DataView);
    let buf: unknown;
    if (taTag) {
      buf = (isTa ? taBuffer : dvBuffer).call(data);
    } else {
      try {
        buf = taBuffer.call(data);
      } catch {
        buf = dvBuffer.call(data);
      }
    }
    if (buf && typeof buf === 'object' && Reflect.get(buf, 'detached') === true) {
      return 0;
    }
    bytes = viewAsUint8(data);
    if (bytes.byteLength === 0) return value >>> 0;
  }

  const table = getCrcTable();
  let crc = ~value >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = (table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return ~crc >>> 0;
}

// --- The engine handle (Node's ZlibContext in src/node_zlib.cc) ---------------

type Owner = ZlibBase;

export interface CompressionHandle {
  owner?: Owner;
  buffer: ArrayBufferView | null;
  cb: ((err?: Error | null) => void) | null;
  availOutBefore: number;
  availInBefore: number;
  inOff: number;
  flushFlag: number;
  writeSync(
    flush: number,
    input: ArrayBufferView,
    inOff: number,
    inLen: number,
    out: ArrayBufferView,
    outOff: number,
    outLen: number,
  ): void;
  write(
    flush: number,
    input: ArrayBufferView,
    inOff: number,
    inLen: number,
    out: ArrayBufferView,
    outOff: number,
    outLen: number,
  ): void;
  params?(level: number, strategy: number): void;
  reset(): void;
  close(): void;
}

/**
 * One zlib stream over pako's port of zlib, with the C++ handle's interface:
 * `writeSync` runs now; `write` also runs the work now (on the guest thread,
 * where Node uses its thread pool) and reports from setImmediate, so results
 * and errors arrive asynchronously as they do in Node.
 */
class ZlibHandle implements CompressionHandle {
  owner?: Owner;
  // Set by processChunk() for processCallback(), as on Node's handle object.
  buffer: ArrayBufferView | null = null;
  cb: ((err?: Error | null) => void) | null = null;
  availOutBefore = 0;
  availInBefore = 0;
  inOff = 0;
  flushFlag = Z_NO_FLUSH;
  #mode: number;
  #initialMode: number;
  #strm = new ZStream();
  #err = Z_OK;
  #flush = Z_NO_FLUSH;
  #dictionary: Uint8Array | undefined;
  #rejectGarbageAfterEnd = false;
  #gzipIdBytesRead = 0;
  #gzipIncomplete = false;
  #writeState: Uint32Array = new Uint32Array(2);
  #processCallback: (handle: CompressionHandle) => void = () => {};
  #writeInProgress = false;
  #pendingClose = false;
  #closed = false;
  #schedule: (callback: () => void) => void;

  constructor(mode: number, schedule: (callback: () => void) => void) {
    this.#mode = mode;
    this.#initialMode = mode;
    this.#schedule = schedule;
  }

  init(
    windowBits: number,
    level: number,
    memLevel: number,
    strategy: number,
    writeState: Uint32Array,
    processCallback: (handle: CompressionHandle) => void,
    dictionary: Uint8Array | undefined,
    rejectGarbageAfterEnd = false,
  ) {
    this.#writeState = writeState;
    this.#processCallback = processCallback;
    this.#rejectGarbageAfterEnd = rejectGarbageAfterEnd;
    this.#dictionary =
      dictionary && dictionary.byteLength ? Uint8Array.from(dictionary) : undefined;
    if (this.#mode === GZIP || this.#mode === GUNZIP) windowBits += 16;
    if (this.#mode === UNZIP) windowBits += 32;
    if (this.#mode === DEFLATERAW || this.#mode === INFLATERAW) windowBits *= -1;
    const deflating = this.#mode === DEFLATE || this.#mode === GZIP || this.#mode === DEFLATERAW;
    this.#err = deflating
      ? zlibDeflateInit2(this.#strm, level, 8, windowBits, memLevel, strategy)
      : zlibInflateInit2(this.#strm, windowBits);
    if (this.#err !== Z_OK) {
      this.#mode = 0;
      throw Object.assign(new Error('Init error'), { code: CODES[this.#err], errno: this.#err });
    }
    this.#setDictionary();
  }

  #setDictionary() {
    if (!this.#dictionary) return;
    if (this.#mode === DEFLATE || this.#mode === DEFLATERAW)
      this.#err = zlibDeflateSetDictionary(this.#strm, this.#dictionary);
    else if (this.#mode === INFLATERAW)
      this.#err = zlibInflateSetDictionary(this.#strm, this.#dictionary);
    if (this.#err !== Z_OK) this.#emitError('Failed to set dictionary');
  }

  #setBuffers(
    input: Uint8Array,
    inOff: number,
    inLen: number,
    out: Uint8Array,
    outOff: number,
    outLen: number,
  ) {
    this.#strm.input = input;
    this.#strm.next_in = inOff;
    this.#strm.avail_in = inLen;
    // pako writes through `output.set(..., next_out)`; a Buffer is a Uint8Array.
    this.#strm.output = out as Uint8Array<ArrayBuffer>;
    this.#strm.next_out = outOff;
    this.#strm.avail_out = outLen;
  }

  #inflate() {
    this.#err = zlibInflate(this.#strm, this.#flush as Z_FlushMode);
  }

  /** DoThreadPoolWork. */
  #work() {
    const strm = this.#strm;
    switch (this.#mode) {
      case DEFLATE:
      case GZIP:
      case DEFLATERAW:
        this.#err = zlibDeflate(strm, this.#flush as Z_FlushMode);
        if (this.#mode === GZIP) this.#gzipIncomplete = this.#err !== Z_STREAM_END;
        return;
      case UNZIP:
        if (strm.avail_in > 0) {
          let next = strm.next_in;
          if (this.#gzipIdBytesRead === 0) {
            if (strm.input[next] === 0x1f) {
              this.#gzipIdBytesRead = 1;
              next++;
              if (strm.avail_in === 1) break;
            } else {
              this.#mode = INFLATE;
              break;
            }
          }
          if (this.#gzipIdBytesRead === 1) {
            if (strm.input[next] === 0x8b) {
              this.#gzipIdBytesRead = 2;
              this.#mode = GUNZIP;
            } else this.#mode = INFLATE;
          }
        }
        break;
    }
    if (
      this.#mode !== INFLATE &&
      this.#mode !== GUNZIP &&
      this.#mode !== INFLATERAW &&
      this.#mode !== UNZIP
    )
      return;
    this.#inflate();
    if (this.#mode !== INFLATERAW && this.#err === Z_NEED_DICT && this.#dictionary) {
      this.#err = zlibInflateSetDictionary(strm, this.#dictionary);
      if (this.#err === Z_OK) this.#inflate();
      // Tell a bad dictionary from bad input, as Node does.
      else if (this.#err === Z_DATA_ERROR) this.#err = Z_NEED_DICT;
    }
    while (
      !this.#rejectGarbageAfterEnd &&
      strm.avail_in > 0 &&
      this.#mode === GUNZIP &&
      this.#err === Z_STREAM_END &&
      strm.input[strm.next_in] !== 0x00
    ) {
      // More input after a member: another member, or trailing garbage.
      this.#resetStream();
      this.#inflate();
    }
  }

  /** GetErrorInfo: undefined when the status is not an error. */
  #errorMessage(): string | undefined {
    switch (this.#err) {
      case Z_OK:
      case Z_BUF_ERROR:
        if (this.#strm.avail_out !== 0 && this.#flush === Z_FINISH)
          return this.#message('unexpected end of file');
        return undefined;
      case Z_STREAM_END:
        return undefined;
      case Z_NEED_DICT:
        return this.#message(this.#dictionary ? 'Bad dictionary' : 'Missing dictionary');
      default:
        return this.#message('Zlib error');
    }
  }

  #message(fallback: string) {
    return this.#strm.msg || fallback;
  }

  #emitError(message: string) {
    const owner = this.owner;
    this.#writeInProgress = false;
    this.buffer = null;
    this.cb = null;
    if (owner) zlibOnError(owner, message, this.#err, String(CODES[this.#err] ?? 'Z_UNKNOWN'));
    if (this.#pendingClose) this.close();
  }

  /** CheckError: reports through the owner and returns false on error. */
  #check() {
    const message = this.#errorMessage();
    if (message === undefined) return true;
    this.#emitError(message);
    return false;
  }

  #updateWriteResult() {
    this.#writeState[0] = this.#strm.avail_out;
    this.#writeState[1] = this.#strm.avail_in;
  }

  #start(
    flush: number,
    input: ArrayBufferView,
    inOff: number,
    inLen: number,
    out: ArrayBufferView,
    outOff: number,
    outLen: number,
  ) {
    if (this.#closed || this.#writeInProgress || this.#pendingClose)
      throw fault('EINVAL', 'zlib handle is closed or busy');
    if (typeof flush !== 'number' || !Number.isInteger(flush))
      throw invalidArgType('flush', 'of type number', flush);
    const inBytes = resolveWriteBuffer(input, inOff, inLen, 'input');
    const outBytes = resolveWriteBuffer(out, outOff, outLen, 'output');
    this.#writeInProgress = true;
    this.#setBuffers(inBytes, inOff, inLen, outBytes, outOff, outLen);
    this.#flush = flush;
  }

  writeSync(
    flush: number,
    input: ArrayBufferView,
    inOff: number,
    inLen: number,
    out: ArrayBufferView,
    outOff: number,
    outLen: number,
  ) {
    this.#start(flush, input, inOff, inLen, out, outOff, outLen);
    this.#work();
    if (this.#check()) {
      this.#updateWriteResult();
      this.#writeInProgress = false;
    }
  }

  write(
    flush: number,
    input: ArrayBufferView,
    inOff: number,
    inLen: number,
    out: ArrayBufferView,
    outOff: number,
    outLen: number,
  ) {
    this.#start(flush, input, inOff, inLen, out, outOff, outLen);
    this.#work();
    this.#schedule(() => {
      this.#writeInProgress = false;
      if (this.#closed) return;
      if (!this.#check()) return;
      this.#updateWriteResult();
      this.#processCallback(this);
      if (this.#pendingClose) this.close();
    });
  }

  #resetStream() {
    this.#err = Z_OK;
    switch (this.#mode) {
      case DEFLATE:
      case DEFLATERAW:
      case GZIP:
        this.#err = zlibDeflateReset(this.#strm);
        break;
      case INFLATE:
      case INFLATERAW:
      case GUNZIP:
      case UNZIP:
        this.#err = zlibInflateReset(this.#strm);
        break;
    }
    this.#gzipIncomplete = false;
    if (this.#err !== Z_OK) {
      this.#emitError('Failed to reset stream');
      return;
    }
    this.#setDictionary();
  }

  reset() {
    if (this.#closed) throw fault('ERR_INTERNAL_ASSERTION', 'zlib binding closed');
    if (this.#writeInProgress || this.#pendingClose)
      throw new Error('Cannot reset zlib stream while a write is in progress');
    if (this.#mode === GZIP && this.#gzipIncomplete) {
      const owner = this.owner;
      if (owner)
        zlibOnError(
          owner,
          'Cannot reset a gzip stream with an incomplete member; end the stream or start a new gzip compressor',
          -2,
          'ERR_ZLIB_INCOMPLETE_FRAME',
        );
      return;
    }
    if (this.#initialMode === UNZIP) {
      this.#mode = UNZIP;
      this.#gzipIdBytesRead = 0;
    }
    this.#resetStream();
  }

  params(level: number, strategy: number) {
    if (this.#closed) return;
    if (this.#writeInProgress || this.#pendingClose)
      throw fault('EINVAL', 'zlib handle is closed or busy');
    if (this.#mode !== DEFLATE && this.#mode !== GZIP && this.#mode !== DEFLATERAW) return;
    const rawState = (this.#strm as unknown as { state: unknown }).state;
    if (!record(rawState)) {
      this.#err = -2;
      this.#strm.msg = 'stream error';
      this.#emitError('stream error');
      return;
    }
    const s = rawState as unknown as PakoDeflateState;
    const effLevel = level === -1 ? 6 : level;
    if (effLevel < 0 || effLevel > 9 || strategy < 0 || strategy > Z_FIXED) {
      this.#err = -2;
      this.#strm.msg = 'stream error';
      this.#emitError('stream error');
      return;
    }
    if (
      (strategy !== s.strategy || deflateFuncGroup(s.level) !== deflateFuncGroup(effLevel)) &&
      s.last_flush !== -2
    ) {
      // Zlib.prototype.params issues flush(Z_SYNC_FLUSH) first, so avail_in,
      // pending and lookahead are drained; mirror deflateParams' Z_BLOCK gate.
      if (s.status === DEFLATE_FINISH_STATE) {
        this.#err = -2;
        this.#strm.msg = 'stream error';
        this.#emitError('stream error');
        return;
      }
      if (
        s.pending !== 0 ||
        this.#strm.avail_in !== 0 ||
        s.strstart - s.block_start + s.lookahead !== 0
      ) {
        this.#err = Z_BUF_ERROR;
        this.#strm.msg = 'buffer error';
        this.#emitError('buffer error');
        return;
      }
      s.last_flush = Z_BLOCK;
      if (s.match_available === 0) {
        s.match_length = 2;
        s.prev_length = 2;
      }
    }
    if (s.level !== effLevel) {
      if (s.level === 0 && s.matches !== 0) {
        if (s.matches === 1) slideDeflateHash(s);
        else s.head.fill(0);
        s.matches = 0;
      }
      const cfg = DEFLATE_CONFIG[effLevel];
      s.level = effLevel;
      s.good_match = cfg[0];
      s.max_lazy_match = cfg[1];
      s.nice_match = cfg[2];
      s.max_chain_length = cfg[3];
    }
    s.strategy = strategy;
    this.#err = Z_OK;
  }

  close() {
    if (this.#writeInProgress) {
      this.#pendingClose = true;
      return;
    }
    this.#pendingClose = false;
    if (this.#closed) return;
    this.#closed = true;
    this.buffer = null;
    this.cb = null;
    if (this.#mode === DEFLATE || this.#mode === GZIP || this.#mode === DEFLATERAW)
      zlibDeflateEnd(this.#strm);
    else if (this.#mode) zlibInflateEnd(this.#strm);
    this.#strm.input = new Uint8Array(0);
    this.#strm.output = new Uint8Array(0);
  }
}

// --- Node's lib/zlib.js ------------------------------------------------------

const kError = Symbol('kError');
const kFlushFlag = Symbol('kFlushFlag');
const kParams = Symbol('kParams');
const kMinFlush = Symbol('kMinFlush');
const kMaxFlush = Symbol('kMaxFlush');
const kIsWasmCodec = Symbol('kIsWasmCodec');
type FlushBuffer = Buffer & { [kFlushFlag]?: number; [kParams]?: () => void };

const flushiness: number[] = [];
const kFlushFlagList = [Z_NO_FLUSH, Z_BLOCK, Z_PARTIAL_FLUSH, Z_SYNC_FLUSH, Z_FULL_FLUSH, Z_FINISH];
kFlushFlagList.forEach((flag, index) => (flushiness[flag] = index));
const maxFlush = (a: number, b: number) => (flushiness[a] > flushiness[b] ? a : b);
const kFlushBuffers: FlushBuffer[] = [];
for (const flag of kFlushFlagList) {
  const marker: FlushBuffer = Buffer.from(new ArrayBuffer(0));
  marker[kFlushFlag] = flag;
  kFlushBuffers[flag] = marker;
}

export function zlibOnError(self: ZlibBase, message: string, errno: number, code: string) {
  const error = Object.assign(new Error(message), { errno, code });
  if (!self.destroyed || !self[kError]) self[kError] = error;
  self.destroy(error);
}

export interface ZlibOptions {
  chunkSize?: unknown;
  flush?: unknown;
  finishFlush?: unknown;
  maxOutputLength?: unknown;
  windowBits?: unknown;
  level?: unknown;
  memLevel?: unknown;
  strategy?: unknown;
  dictionary?: unknown;
  params?: unknown;
  pledgedSrcSize?: unknown;
  rejectGarbageAfterEnd?: unknown;
  decodeStrings?: unknown;
  info?: unknown;
  encoding?: unknown;
  objectMode?: unknown;
  writableObjectMode?: unknown;
  [key: string]: unknown;
}

export interface ZlibDefaultFlush {
  flush: number;
  finishFlush: number;
  fullFlush: number;
}

const ZLIB_DEFAULT_FLUSH: ZlibDefaultFlush = {
  flush: Z_NO_FLUSH,
  finishFlush: Z_FINISH,
  fullFlush: Z_FULL_FLUSH,
};

function flushBoundsForMode(mode: number): [number, number] {
  if (mode === BROTLI_ENCODE || mode === BROTLI_DECODE) {
    return [BROTLI_OPERATION_PROCESS, BROTLI_OPERATION_EMIT_METADATA];
  }
  if (mode === ZSTD_COMPRESS || mode === ZSTD_DECOMPRESS) {
    return [ZSTD_e_continue, ZSTD_e_end];
  }
  return [Z_NO_FLUSH, Z_BLOCK];
}

interface WritableState {
  ending: boolean;
  finished: boolean;
  length: number;
}

export interface ZlibBase extends Transform {
  [kError]: Error | null;
  [kMinFlush]: number;
  [kMaxFlush]: number;
  [kIsWasmCodec]: boolean;
  bytesWritten: number;
  _handle: CompressionHandle | null;
  _outBuffer: Buffer;
  _outOffset: number;
  _chunkSize: number;
  _defaultFlushFlag: number;
  _finishFlushFlag: number;
  _defaultFullFlushFlag: number;
  _info: unknown;
  _maxOutputLength: number;
  _writeState: Uint32Array;
  _rejectGarbageAfterEnd: boolean;
  _writableState: WritableState;
  readonly _closed: boolean;
  // Set by the callback convenience methods, as in Node.
  buffers: Buffer[] | null;
  nread: number;
  cb: ((error: Error | null, result?: unknown) => void) | null;
  reset(): void;
  flush(kind?: unknown, callback?: unknown): void;
  close(callback?: (error?: Error | null) => void): void;
  _processChunk(
    chunk: ArrayBufferView,
    flushFlag: number,
    cb?: (err?: Error | null) => void,
  ): Buffer | undefined;
}

export type ZlibBaseConstructor = new (
  opts: ZlibOptions | undefined,
  mode: number,
  handle: CompressionHandle,
  defaultFlush: ZlibDefaultFlush,
  writeState: Uint32Array,
) => ZlibBase;

function setNamed(fn: object, name: string): void {
  Object.defineProperty(fn, 'name', { value: name, configurable: true });
}

function makeZlibBase(maxLength: number): ZlibBaseConstructor {
  function ZlibBase(
    this: ZlibBase,
    opts: ZlibOptions | undefined,
    mode: number,
    handle: CompressionHandle,
    defaultFlush: ZlibDefaultFlush,
    writeState: Uint32Array,
  ) {
    let chunkSize = Z_DEFAULT_CHUNK;
    let maxOutputLength = maxLength;
    let flush = defaultFlush.flush;
    let finishFlush = defaultFlush.finishFlush;
    const [minFlush, maxFlushBound] = flushBoundsForMode(mode);
    let rejectGarbageAfterEnd = false;
    try {
      if (opts) {
        chunkSize = opts.chunkSize as number;
        if (!finiteNumber(chunkSize, 'options.chunkSize')) chunkSize = Z_DEFAULT_CHUNK;
        else if (!Number.isInteger(chunkSize))
          throw outOfRange('options.chunkSize', 'an integer', chunkSize);
        else if (chunkSize < Z_MIN_CHUNK)
          throw outOfRange('options.chunkSize', `>= ${Z_MIN_CHUNK}`, chunkSize);
        else if (chunkSize > MAX_CHUNK_SIZE)
          throw outOfRange('options.chunkSize', `<= ${MAX_CHUNK_SIZE}`, chunkSize);
        flush = rangeOrDefault(opts.flush, 'options.flush', minFlush, maxFlushBound, flush);
        finishFlush = rangeOrDefault(
          opts.finishFlush,
          'options.finishFlush',
          minFlush,
          maxFlushBound,
          finishFlush,
        );
        maxOutputLength = rangeOrDefault(
          opts.maxOutputLength,
          'options.maxOutputLength',
          1,
          maxLength,
          maxLength,
        );
        const rg = opts.rejectGarbageAfterEnd;
        if (rg !== undefined) {
          if (typeof rg !== 'boolean')
            throw invalidArgType('options.rejectGarbageAfterEnd', 'of type boolean', rg);
          rejectGarbageAfterEnd = rg;
        }
        if (
          opts.encoding ||
          opts.objectMode ||
          opts.writableObjectMode ||
          opts.decodeStrings === false
        ) {
          opts = {
            ...opts,
            encoding: null,
            objectMode: false,
            writableObjectMode: false,
            decodeStrings: true,
          };
        }
      }
      (Transform as unknown as (this: unknown, o: object) => void).call(this, {
        autoDestroy: true,
        ...(opts as object),
      });
    } catch (err) {
      handle.close();
      throw err;
    }
    this[kError] = null;
    this.bytesWritten = 0;
    this._handle = handle;
    handle.owner = this;
    this._writeState = writeState;
    try {
      this._outBuffer = Buffer.allocUnsafe(chunkSize);
    } catch (err) {
      this._handle = null;
      handle.close();
      throw err;
    }
    this._outOffset = 0;
    this._chunkSize = chunkSize;
    this._defaultFlushFlag = flush;
    this._finishFlushFlag = finishFlush;
    this._defaultFullFlushFlag = defaultFlush.fullFlush;
    this._info = opts?.info;
    this._maxOutputLength = maxOutputLength;
    this._rejectGarbageAfterEnd = rejectGarbageAfterEnd;
    this.buffers = null;
    this.nread = 0;
    this.cb = null;
    this[kMinFlush] = minFlush;
    this[kMaxFlush] = maxFlushBound;
    this[kIsWasmCodec] =
      mode === BROTLI_ENCODE ||
      mode === BROTLI_DECODE ||
      mode === ZSTD_COMPRESS ||
      mode === ZSTD_DECOMPRESS;
  }
  Object.setPrototypeOf(ZlibBase.prototype, Transform.prototype);
  Object.setPrototypeOf(ZlibBase, Transform);
  setNamed(ZlibBase, 'ZlibBase');

  const proto = ZlibBase.prototype as ZlibBase;
  Object.defineProperty(proto, '_closed', {
    configurable: true,
    enumerable: true,
    get(this: ZlibBase) {
      return !this._handle;
    },
  });

  proto.reset = function reset(this: ZlibBase) {
    if (!this._handle) throw fault('ERR_INTERNAL_ASSERTION', 'zlib binding closed');
    this._handle.reset();
  };

  proto._flush = function _flush(this: ZlibBase, callback: (error?: Error | null) => void) {
    if (this[kIsWasmCodec]) {
      processChunk(this, Buffer.alloc(0), this._finishFlushFlag, callback);
      return;
    }
    this._transform(Buffer.alloc(0), '' as BufferEncoding, callback);
  };

  // Force Transform compat behavior.
  proto._final = function _final(callback: (error?: Error | null) => void) {
    callback();
  };

  proto.flush = function flush(this: ZlibBase, kind?: unknown, callback?: unknown) {
    if (typeof kind === 'function' || (kind === undefined && !callback)) {
      callback = kind;
      kind = this._defaultFullFlushFlag;
    }
    kind = rangeOrDefault(
      kind,
      'kind',
      this[kMinFlush],
      this[kMaxFlush],
      this._defaultFullFlushFlag,
    );
    const done = typeof callback === 'function' ? (callback as () => void) : undefined;
    if (this._writableState.finished) {
      if (done) browserProcess.nextTick(done);
    } else if (this._writableState.ending) {
      if (done) this.once('end', done);
    } else {
      // Node passes an empty encoding with the marker buffer; Buffers ignore it.
      (this.write as (...args: unknown[]) => boolean)(kFlushBuffers[kind as number], '', done);
    }
  };

  proto.close = function close(this: ZlibBase, callback?: (error?: Error | null) => void) {
    if (callback) finished(this, callback);
    this.destroy();
  };

  proto._destroy = function _destroy(
    this: ZlibBase,
    error: Error | null,
    callback: (error?: Error | null) => void,
  ) {
    closeEngine(this);
    callback(error);
  };

  proto._transform = function _transform(
    this: ZlibBase,
    chunk: unknown,
    encoding: string,
    cb: (error?: Error | null) => void,
  ) {
    const buf: FlushBuffer =
      typeof chunk === 'string'
        ? Buffer.from(
            chunk,
            (encoding && encoding !== 'buffer' ? encoding : 'utf8') as BufferEncoding,
          )
        : (chunk as FlushBuffer);
    let flushFlag = this._defaultFlushFlag;
    // A zero-length marker chunk carries a flush from the public API.
    if (typeof buf[kFlushFlag] === 'number') flushFlag = buf[kFlushFlag];
    const applyParams = buf[kParams];
    // For the last chunk, also apply `_finishFlushFlag`. Brotli and zstd flush
    // enums do not share zlib's strength ordering and `_flush` finishes them.
    if (
      !applyParams &&
      !this[kIsWasmCodec] &&
      this._writableState.ending &&
      this._writableState.length === buf.byteLength
    )
      flushFlag = maxFlush(flushFlag, this._finishFlushFlag);
    const next = applyParams
      ? (err?: Error | null) => {
          if (!err) applyParams();
          cb(err);
        }
      : cb;
    processChunk(this, buf, flushFlag, next);
  };

  proto._processChunk = function _processChunk(
    this: ZlibBase,
    chunk: ArrayBufferView,
    flushFlag: number,
    cb?: (err?: Error | null) => void,
  ) {
    if (typeof cb === 'function') {
      processChunk(this, chunk, flushFlag, cb);
      return undefined;
    }
    return processChunkSync(this, chunk, flushFlag);
  };

  return ZlibBase as unknown as ZlibBaseConstructor;
}

function closeEngine(engine: ZlibBase) {
  const handle = engine._handle;
  engine._handle = null;
  handle?.close();
}

function processChunkSync(self: ZlibBase, chunk: ArrayBufferView, flushFlag: number) {
  const handle = self._handle;
  if (!handle) throw fault('ERR_STREAM_DESTROYED', 'zlib binding closed');
  const buffers: Buffer[] = [];
  let nread = 0;
  let inputRead = 0;
  try {
    let availInBefore = chunk.byteLength;
    let availOutBefore = self._chunkSize - self._outOffset;
    let inOff = 0;
    let availOutAfter: number;
    let availInAfter: number;
    const state = self._writeState;
    let buffer = self._outBuffer;
    let offset = self._outOffset;
    const chunkSize = self._chunkSize;
    let error: unknown;
    self.on('error', (er: unknown) => {
      error = er;
    });
    while (true) {
      handle.writeSync(flushFlag, chunk, inOff, availInBefore, buffer, offset, availOutBefore);
      if (error) throw error;
      if (self[kError]) throw self[kError];
      availOutAfter = state[0];
      availInAfter = state[1];
      const inDelta = availInBefore - availInAfter;
      inputRead += inDelta;
      const have = availOutBefore - availOutAfter;
      if (have > 0) {
        const out = buffer.slice(offset, offset + have);
        offset += have;
        buffers.push(out);
        nread += out.byteLength;
        if (nread > self._maxOutputLength) {
          throw bufferTooLarge(self._maxOutputLength);
        }
      }
      // Exhausted the output buffer, or used all the input: create a new one.
      if (availOutAfter === 0 || offset >= chunkSize) {
        availOutBefore = chunkSize;
        offset = 0;
        buffer = Buffer.allocUnsafe(chunkSize);
      }
      if (availOutAfter === 0) {
        // Not actually done; reprocess with the remaining input.
        inOff += inDelta;
        availInBefore = availInAfter;
      } else break;
    }
    if (availInAfter > 0 && self._rejectGarbageAfterEnd) {
      throw Object.assign(
        new TypeError('Trailing junk found after the end of the compressed stream'),
        { code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' },
      );
    }
  } finally {
    self.bytesWritten = inputRead;
    closeEngine(self);
  }
  if (nread === 0) return Buffer.alloc(0);
  return buffers.length === 1 ? buffers[0] : Buffer.concat(buffers, nread);
}

function processChunk(
  self: ZlibBase,
  chunk: ArrayBufferView,
  flushFlag: number,
  cb: (err?: Error | null) => void,
) {
  const handle = self._handle;
  if (!handle) {
    browserProcess.nextTick(() => cb());
    return;
  }
  const prevBuffer = handle.buffer;
  const prevCb = handle.cb;
  const prevOut = handle.availOutBefore;
  const prevIn = handle.availInBefore;
  const prevOff = handle.inOff;
  const prevFlush = handle.flushFlag;
  handle.availInBefore = chunk.byteLength;
  handle.buffer = chunk;
  handle.cb = cb;
  handle.availOutBefore = self._chunkSize - self._outOffset;
  handle.inOff = 0;
  handle.flushFlag = flushFlag;
  try {
    handle.write(
      flushFlag,
      chunk,
      0,
      handle.availInBefore,
      self._outBuffer,
      self._outOffset,
      handle.availOutBefore,
    );
  } catch (err) {
    handle.buffer = prevBuffer;
    handle.cb = prevCb;
    handle.availOutBefore = prevOut;
    handle.availInBefore = prevIn;
    handle.inOff = prevOff;
    handle.flushFlag = prevFlush;
    throw err;
  }
}

export function processCallback(handle: CompressionHandle) {
  const self = handle.owner;
  const done = (err?: Error | null) => {
    const cb = handle.cb;
    handle.cb = null;
    if (err) cb?.(err);
    else cb?.();
  };
  if (!self || self.destroyed) {
    handle.buffer = null;
    done();
    return;
  }
  const state = self._writeState;
  const availOutAfter = state[0];
  const availInAfter = state[1];
  const inDelta = handle.availInBefore - availInAfter;
  self.bytesWritten += inDelta;
  const have = handle.availOutBefore - availOutAfter;
  let streamBufferIsFull = false;
  if (have > 0) {
    const out = self._outBuffer.slice(self._outOffset, self._outOffset + have);
    self._outOffset += have;
    streamBufferIsFull = !self.push(out);
  }
  if (self.destroyed) {
    done();
    return;
  }
  // Exhausted the output buffer, or used all the input: create a new one.
  if (availOutAfter === 0 || self._outOffset >= self._chunkSize) {
    handle.availOutBefore = self._chunkSize;
    self._outOffset = 0;
    self._outBuffer = Buffer.allocUnsafe(self._chunkSize);
  }
  if (availOutAfter === 0) {
    // Not actually done; reprocess with the remaining input.
    handle.inOff += inDelta;
    handle.availInBefore = availInAfter;
    const again = () =>
      handle.write(
        handle.flushFlag,
        handle.buffer ?? new Uint8Array(0),
        handle.inOff,
        handle.availInBefore,
        self._outBuffer,
        self._outOffset,
        self._chunkSize,
      );
    if (!streamBufferIsFull) again();
    else {
      const oldRead = self._read;
      self._read = (n: number) => {
        self._read = oldRead;
        again();
        self._read(n);
      };
    }
    return;
  }
  if (availInAfter > 0) {
    // Output space remained, so the engine did not want more input: the
    // compressed stream ended before its input did.
    if (self._rejectGarbageAfterEnd) {
      const error = Object.assign(
        new TypeError('Trailing junk found after the end of the compressed stream'),
        {
          code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
        },
      );
      if (!self[kError]) self[kError] = error;
      self.destroy(error);
      handle.buffer = null;
      done(error);
      return;
    }
    self.push(null);
  }
  // Finished with the chunk.
  handle.buffer = null;
  done();
}

export function asZlibOptions(opts: unknown): ZlibOptions | undefined {
  return record(opts) ? opts : undefined;
}

export interface ParsedNumericParams {
  values: Uint32Array;
  present: Uint8Array;
}

export function parseNumericParams(
  opts: ZlibOptions | undefined,
  maxKey: number,
  invalidParamError: (key: string) => Error,
  signed = false,
): ParsedNumericParams {
  const values = new Uint32Array(maxKey + 1);
  const present = new Uint8Array(maxKey + 1);
  const minVal = signed ? -2147483648 : 0;
  const maxVal = signed ? 2147483647 : 4294967295;
  const rawParams = opts?.params;
  if (rawParams) {
    const box = Object(rawParams);
    for (const origKey of Object.keys(box)) {
      const key = +origKey;
      if (
        Number.isNaN(key) ||
        !Number.isInteger(key) ||
        key < 0 ||
        key > maxKey ||
        present[key] !== 0
      ) {
        throw invalidParamError(origKey);
      }
      const value: unknown = Reflect.get(box, origKey);
      if (typeof value === 'number') {
        if (!Number.isSafeInteger(value))
          throw outOfRange('options.params[key]', 'a safe integer', value);
        if (value < minVal || value > maxVal)
          throw outOfRange('options.params[key]', `>= ${minVal} and <= ${maxVal}`, value);
      } else if (typeof value !== 'boolean') {
        throw invalidArgType('options.params[key]', 'of type number', value);
      }
      present[key] = 1;
      values[key] = Number(value) >>> 0;
    }
  }
  return { values, present };
}

export interface CodecStepError {
  message: string;
  code: string;
  errno: number;
  original?: Error;
}

export abstract class WasmCodecHandle<TWasm> implements CompressionHandle {
  owner?: Owner;
  buffer: ArrayBufferView | null = null;
  cb: ((err?: Error | null) => void) | null = null;
  availOutBefore = 0;
  availInBefore = 0;
  inOff = 0;
  flushFlag: number;

  #codecLabel: string;
  #schedule: (callback: () => void) => void;
  #retain: () => () => void;
  #onError: typeof zlibOnError;
  #processCallback: (handle: CompressionHandle) => void = () => {};
  #writeInProgress = false;
  #pendingClose = false;
  #closed = false;

  constructor(
    codecLabel: string,
    initialFlushFlag: number,
    schedule: (callback: () => void) => void,
    retain: () => () => void,
    onError: typeof zlibOnError,
  ) {
    this.#codecLabel = codecLabel;
    this.flushFlag = initialFlushFlag;
    this.#schedule = schedule;
    this.#retain = retain;
    this.#onError = onError;
  }

  protected bindProcessCallback(onWriteComplete: (handle: CompressionHandle) => void): void {
    this.#processCallback = onWriteComplete;
  }

  protected abstract peekWasm(): TWasm | undefined;
  protected abstract getWasmSync(): TWasm;
  protected abstract getWasmAsync(): Promise<TWasm>;
  protected abstract destroyNativeState(): void;
  protected abstract runStep(
    wasm: TWasm,
    flush: number,
    input: Uint8Array,
    inOff: number,
    inLen: number,
    out: Uint8Array,
    outOff: number,
    outLen: number,
  ): CodecStepError | undefined;

  #emitStepError(err: CodecStepError): void {
    const owner = this.owner;
    this.#writeInProgress = false;
    this.buffer = null;
    this.cb = null;
    this.destroyNativeState();
    if (owner) {
      if (err.original) {
        if (!owner.destroyed || !owner[kError]) owner[kError] = err.original;
        owner.destroy(err.original);
      } else {
        this.#onError(owner, err.message, err.errno, err.code);
      }
    }
    if (this.#pendingClose) this.close();
    if (!owner)
      throw (
        err.original ?? Object.assign(new Error(err.message), { errno: err.errno, code: err.code })
      );
  }

  #errorFromThrown(err: unknown): CodecStepError {
    const coded = err instanceof Error && 'code' in err && typeof err.code === 'string';
    const message = err instanceof Error ? err.message : String(err);
    const code = coded ? (err as Error & { code: string }).code : 'ERR_ZLIB_INITIALIZATION_FAILED';
    const errno =
      err instanceof Error &&
      'errno' in err &&
      typeof err.errno === 'number' &&
      Number.isFinite(err.errno)
        ? err.errno
        : -1;
    return coded ? { message, code, errno, original: err as Error } : { message, code, errno };
  }

  #guardStart(
    flush: number,
    input: ArrayBufferView,
    inOff: number,
    inLen: number,
    out: ArrayBufferView,
    outOff: number,
    outLen: number,
  ): [Uint8Array, Uint8Array] {
    if (this.#closed || this.#writeInProgress || this.#pendingClose) {
      throw fault('EINVAL', `${this.#codecLabel} handle is closed or busy`);
    }
    if (typeof flush !== 'number' || !Number.isInteger(flush)) {
      throw invalidArgType('flush', 'of type number', flush);
    }
    const inBytes = resolveWriteBuffer(input, inOff, inLen, 'input');
    const outBytes = resolveWriteBuffer(out, outOff, outLen, 'output');
    this.#writeInProgress = true;
    return [inBytes, outBytes];
  }

  protected guardReset(): void {
    if (this.#closed) throw fault('ERR_INTERNAL_ASSERTION', 'zlib binding closed');
    if (this.#writeInProgress || this.#pendingClose)
      throw new Error('Cannot reset zlib stream while a write is in progress');
  }

  writeSync(
    flush: number,
    input: ArrayBufferView,
    inOff: number,
    inLen: number,
    out: ArrayBufferView,
    outOff: number,
    outLen: number,
  ): void {
    const [inBytes, outBytes] = this.#guardStart(flush, input, inOff, inLen, out, outOff, outLen);
    let stepErr: CodecStepError | undefined;
    try {
      const wasm = this.getWasmSync();
      stepErr = this.runStep(wasm, flush, inBytes, inOff, inLen, outBytes, outOff, outLen);
    } catch (err) {
      stepErr = this.#errorFromThrown(err);
    }
    if (stepErr) {
      this.#emitStepError(stepErr);
      return;
    }
    this.#writeInProgress = false;
    if (this.#pendingClose) this.close();
  }

  write(
    flush: number,
    input: ArrayBufferView,
    inOff: number,
    inLen: number,
    out: ArrayBufferView,
    outOff: number,
    outLen: number,
  ): void {
    const [inBytes, outBytes] = this.#guardStart(flush, input, inOff, inLen, out, outOff, outLen);
    const finishWithWasm = (wasm: TWasm) => {
      if (this.#closed || this.#pendingClose) {
        this.#abortPending();
        return;
      }
      let stepErr: CodecStepError | undefined;
      let thrownErr: CodecStepError | undefined;
      try {
        if (inOff + inLen > inBytes.byteLength) throw bufferBoundsError('input');
        if (outOff + outLen > outBytes.byteLength) throw bufferBoundsError('output');
        stepErr = this.runStep(wasm, flush, inBytes, inOff, inLen, outBytes, outOff, outLen);
      } catch (err) {
        thrownErr = this.#errorFromThrown(err);
      }
      this.#schedule(() => {
        this.#writeInProgress = false;
        if (this.#closed) return;
        const failure = thrownErr ?? stepErr;
        if (failure) {
          this.#emitStepError(failure);
          return;
        }
        this.#processCallback(this);
        if (this.#pendingClose) this.close();
      });
    };

    const warm = this.peekWasm();
    if (warm !== undefined) {
      finishWithWasm(warm);
      return;
    }

    const release = this.#retain();
    this.getWasmAsync().then(
      (wasm) => {
        try {
          finishWithWasm(wasm);
        } finally {
          // Release after finishWithWasm has scheduled the completion callback
          // onto setImmediate so the Worker refcount never hits zero in between.
          release();
        }
      },
      (err: unknown) => {
        try {
          if (this.#closed || this.#pendingClose) {
            this.#abortPending();
            return;
          }
          const failure = this.#errorFromThrown(err);
          this.#schedule(() => {
            this.#writeInProgress = false;
            if (this.#closed) return;
            this.#emitStepError(failure);
          });
        } finally {
          release();
        }
      },
    );
  }

  #abortPending(): void {
    const cb = this.cb;
    this.buffer = null;
    this.cb = null;
    this.#writeInProgress = false;
    if (this.#pendingClose) this.close();
    if (cb) this.#schedule(() => cb());
  }

  abstract reset(): void;

  close(): void {
    if (this.#writeInProgress) {
      this.#pendingClose = true;
      return;
    }
    this.#pendingClose = false;
    if (this.#closed) return;
    this.#closed = true;
    this.buffer = null;
    this.cb = null;
    this.destroyNativeState();
  }
}

export interface ZlibInstance extends ZlibBase {
  _level?: number;
  _strategy?: number;
  _mode?: number;
  params(level?: unknown, strategy?: unknown, callback?: unknown): void;
}

export type ZlibClass = new (opts: unknown, mode: number) => ZlibInstance;

export interface ZlibCodecDeps {
  Zlib: ZlibClass;
  ZlibBase: ZlibBaseConstructor;
  WasmCodecHandle: typeof WasmCodecHandle;
  asZlibOptions: typeof asZlibOptions;
  parseNumericParams: typeof parseNumericParams;
  validateDictionary: typeof validateDictionary;
  warnNoNew: (name: string) => void;
  schedule: (callback: () => void) => void;
  retain: () => () => void;
  processCallback: typeof processCallback;
  zlibOnError: typeof zlibOnError;
}

export interface CreateZlibOptions {
  maxLength?: number;
  process?: object;
}

/**
 * The guest-visible zlib module members this runtime implements, matching Node
 * 24 across deflate/inflate/gzip/gunzip/unzip, Brotli, Zstd, and crc32.
 * `schedule` must be the guest's setImmediate, and `retain` keeps the guest
 * process alive while lazy Worker WebAssembly modules compile asynchronously.
 */
export function createZlib(
  schedule: (callback: () => void) => void,
  retain: () => () => void = () => () => {},
  createOptions: CreateZlibOptions = {},
) {
  const maxLength =
    typeof createOptions.maxLength === 'number' &&
    Number.isFinite(createOptions.maxLength) &&
    createOptions.maxLength >= 1
      ? Math.trunc(createOptions.maxLength)
      : kMaxLength;
  const ZlibBaseCtor = makeZlibBase(maxLength);

  let dep0184Warned = false;
  const warnNoNew = (name: string) => {
    const proc = createOptions.process;
    if (!proc || Reflect.get(proc, 'noDeprecation')) return;
    if (dep0184Warned && !Reflect.get(proc, 'throwDeprecation')) return;
    const emit = Reflect.get(proc, 'emitWarning');
    if (typeof emit !== 'function') return;
    dep0184Warned = true;
    Reflect.apply(emit, proc, [
      `Instantiating ${name} without the 'new' keyword has been deprecated.`,
      'DeprecationWarning',
      'DEP0184',
    ]);
  };

  function Zlib(this: ZlibInstance, opts: unknown, mode: number) {
    let windowBits = Z_DEFAULT_WINDOWBITS;
    let level = Z_DEFAULT_COMPRESSION;
    let memLevel = Z_DEFAULT_MEMLEVEL;
    let strategy = Z_DEFAULT_STRATEGY;
    let dictionary: Uint8Array | undefined;
    const options = asZlibOptions(opts);
    if (options) {
      // On the decompression side, 0 asks zlib to use the stream header's window.
      if (
        (options.windowBits == null || options.windowBits === 0) &&
        (mode === INFLATE || mode === GUNZIP || mode === UNZIP)
      )
        windowBits = 0;
      else {
        // `{ windowBits: 8 }` is valid for deflate but not gzip.
        const min = Z_MIN_WINDOWBITS + (mode === GZIP ? 1 : 0);
        windowBits = rangeOrDefault(
          options.windowBits,
          'options.windowBits',
          min,
          Z_MAX_WINDOWBITS,
          Z_DEFAULT_WINDOWBITS,
        );
      }
      level = rangeOrDefault(
        options.level,
        'options.level',
        Z_MIN_LEVEL,
        Z_MAX_LEVEL,
        Z_DEFAULT_COMPRESSION,
      );
      memLevel = rangeOrDefault(
        options.memLevel,
        'options.memLevel',
        Z_MIN_MEMLEVEL,
        Z_MAX_MEMLEVEL,
        Z_DEFAULT_MEMLEVEL,
      );
      strategy = rangeOrDefault(
        options.strategy,
        'options.strategy',
        Z_DEFAULT_STRATEGY,
        Z_FIXED,
        Z_DEFAULT_STRATEGY,
      );
      dictionary = validateDictionary(options.dictionary);
    }
    const handle = new ZlibHandle(mode, schedule);
    const writeState = new Uint32Array(2);
    handle.init(
      windowBits,
      level,
      memLevel,
      strategy,
      writeState,
      processCallback,
      dictionary,
      options?.rejectGarbageAfterEnd === true,
    );
    Reflect.apply(ZlibBaseCtor as unknown as CallableFunction, this, [
      options,
      mode,
      handle,
      ZLIB_DEFAULT_FLUSH,
      writeState,
    ]);
    this._level = level;
    this._strategy = strategy;
    this._mode = mode;
  }
  Object.setPrototypeOf(Zlib.prototype, ZlibBaseCtor.prototype);
  Object.setPrototypeOf(Zlib, ZlibBaseCtor);
  setNamed(Zlib, 'Zlib');

  (Zlib.prototype as ZlibInstance).params = function params(
    this: ZlibInstance,
    level?: unknown,
    strategy?: unknown,
    callback?: unknown,
  ) {
    rangeOrDefault(level, 'level', Z_MIN_LEVEL, Z_MAX_LEVEL, Z_DEFAULT_COMPRESSION);
    rangeOrDefault(strategy, 'strategy', Z_DEFAULT_STRATEGY, Z_FIXED, Z_DEFAULT_STRATEGY);

    if (this._level !== level || this._strategy !== strategy) {
      const invoke = (err?: Error | null, hasErr = false) => {
        if (!callback) return;
        const fn = callback as (e?: Error | null) => void;
        if (hasErr) fn(err);
        else fn();
      };
      const applyHandle = () => {
        if (this.destroyed || !this._handle) return;
        this._handle.params?.((level as number) | 0, (strategy as number) | 0);
        this._level = level as number;
        this._strategy = strategy as number;
      };
      const apply = (err?: Error | null) => {
        if (err || this.destroyed || !this._handle) {
          invoke(err, true);
          return;
        }
        applyHandle();
        invoke();
      };
      if (this._writableState.finished) {
        browserProcess.nextTick(() => apply());
      } else if (this._writableState.ending) {
        this.once('end', apply);
      } else {
        // Apply params inside the flush marker's transform completion so a
        // queued follow-up write cannot start before the level/strategy swap.
        const marker: FlushBuffer = Buffer.from(new ArrayBuffer(0));
        marker[kFlushFlag] = Z_SYNC_FLUSH;
        let applied = false;
        marker[kParams] = () => {
          if (applied) return;
          applied = true;
          applyHandle();
        };
        (this.write as (...args: unknown[]) => boolean)(marker, '', (err?: Error | null) => {
          if (err || (!applied && (this.destroyed || !this._handle))) {
            invoke(err, true);
            return;
          }
          if (!applied) marker[kParams]?.();
          invoke();
        });
      }
    } else {
      if (typeof callback !== 'function')
        throw invalidArgType('callback', 'of type function', callback);
      browserProcess.nextTick(callback as () => void);
    }
  };

  type Ctor = {
    new (opts?: unknown): ZlibBase;
    (opts?: unknown): ZlibBase;
    prototype: ZlibBase;
  };

  const makeZlibCtor = (name: string, mode: number, rawDeflate = false): Ctor => {
    const ctor = function (this: unknown, opts?: unknown) {
      if (rawDeflate) {
        const options = asZlibOptions(opts);
        if (options && options.windowBits === 8) options.windowBits = 9;
      }
      if (!(this instanceof ctor)) {
        warnNoNew(name);
        return Reflect.construct(ctor, [opts]);
      }
      Zlib.call(this as ZlibInstance, opts, mode);
      return undefined;
    } as unknown as Ctor;
    Object.setPrototypeOf(ctor.prototype, Zlib.prototype);
    Object.setPrototypeOf(ctor, Zlib);
    setNamed(ctor, name);
    return ctor;
  };

  const Deflate = makeZlibCtor('Deflate', DEFLATE);
  const Inflate = makeZlibCtor('Inflate', INFLATE);
  const Gzip = makeZlibCtor('Gzip', GZIP);
  const Gunzip = makeZlibCtor('Gunzip', GUNZIP);
  const DeflateRaw = makeZlibCtor('DeflateRaw', DEFLATERAW, true);
  const InflateRaw = makeZlibCtor('InflateRaw', INFLATERAW);
  const Unzip = makeZlibCtor('Unzip', UNZIP);

  function zlibBuffer(engine: ZlibBase, buffer: unknown, callback: unknown) {
    if (typeof callback !== 'function') {
      closeEngine(engine);
      throw invalidArgType('callback', 'of type function', callback);
    }
    try {
      if (typeof buffer !== 'string') {
        if (ArrayBuffer.isView(buffer)) {
          if (!(buffer instanceof Uint8Array)) buffer = viewAsUint8(buffer);
        } else if (isAnyArrayBuffer(buffer)) {
          buffer = new Uint8Array(buffer);
        }
      }
    } catch (err) {
      closeEngine(engine);
      throw err;
    }
    engine.buffers = null;
    engine.nread = 0;
    engine.cb = callback as (error: Error | null, result?: unknown) => void;
    const fire = (err: Error | null, result?: unknown) => {
      const fn = engine.cb;
      if (!fn) return;
      engine.cb = null;
      if (err) fn(err);
      else fn(null, result);
    };
    engine.on('data', function (this: ZlibBase, chunk: Buffer) {
      if (!this.cb) return;
      if (!this.buffers) this.buffers = [chunk];
      else this.buffers.push(chunk);
      this.nread += chunk.length;
      if (this.nread > this._maxOutputLength) {
        this.close();
        this.removeAllListeners('end');
        fire(bufferTooLarge(this._maxOutputLength));
      }
    });
    engine.on('error', function (this: ZlibBase, error: Error) {
      this.removeAllListeners('end');
      fire(error);
    });
    engine.on('end', function (this: ZlibBase) {
      if (!this.cb) return;
      const buffers = this.buffers ?? [];
      const result =
        this.nread === 0
          ? Buffer.alloc(0)
          : buffers.length === 1
            ? buffers[0]
            : Buffer.concat(buffers, this.nread);
      this.close();
      if (this._info) fire(null, { buffer: result, engine: this });
      else fire(null, result);
    });
    try {
      engine.end(buffer);
    } catch (err) {
      engine.cb = null;
      engine.removeAllListeners('end');
      engine.removeAllListeners('error');
      engine.on('error', () => {});
      closeEngine(engine);
      throw err;
    }
  }

  function zlibBufferSync(engine: ZlibBase, buffer: unknown) {
    let bytes: ArrayBufferView;
    if (typeof buffer === 'string') bytes = Buffer.from(buffer);
    else if (ArrayBuffer.isView(buffer)) bytes = buffer;
    else if (isAnyArrayBuffer(buffer)) bytes = new Uint8Array(buffer);
    else {
      closeEngine(engine);
      throw invalidArgType(
        'buffer',
        'of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer',
        buffer,
      );
    }
    const result = processChunkSync(engine, bytes, engine._finishFlushFlag);
    return engine._info ? { buffer: result, engine } : result;
  }

  type AnyCtor = new (opts?: unknown) => ZlibBase;
  const sync = (ctor: AnyCtor) => (buffer: unknown, opts?: unknown) =>
    zlibBufferSync(new ctor(opts), buffer);
  const async = (ctor: AnyCtor) => (buffer: unknown, opts?: unknown, callback?: unknown) => {
    if (typeof opts === 'function') {
      callback = opts;
      opts = {};
    }
    return zlibBuffer(new ctor(opts), buffer, callback);
  };
  const factoryProp = (name: string, ctor: AnyCtor): PropertyDescriptor => {
    function fn(options?: unknown) {
      return new ctor(options);
    }
    setNamed(fn, name);
    return { configurable: true, enumerable: true, writable: false, value: fn };
  };

  const codecDeps: ZlibCodecDeps = {
    Zlib: Zlib as unknown as ZlibClass,
    ZlibBase: ZlibBaseCtor,
    WasmCodecHandle,
    asZlibOptions,
    parseNumericParams,
    validateDictionary,
    warnNoNew,
    schedule,
    retain,
    processCallback,
    zlibOnError,
  };
  const { BrotliCompress, BrotliDecompress } = createBrotliClasses(codecDeps);
  const { ZstdCompress, ZstdDecompress } = createZstdClasses(codecDeps);

  const constantsObj: Record<string, number> = Object.create(null);
  for (const [key, value] of Object.entries(CONSTANTS)) {
    Object.defineProperty(constantsObj, key, {
      enumerable: true,
      writable: false,
      configurable: false,
      value,
    });
  }

  const zlib: Record<string, unknown> = {
    crc32,
    Deflate,
    Inflate,
    Gzip,
    Gunzip,
    DeflateRaw,
    InflateRaw,
    Unzip,
    BrotliCompress,
    BrotliDecompress,
    ZstdCompress,
    ZstdDecompress,
    deflate: async(Deflate),
    deflateSync: sync(Deflate),
    gzip: async(Gzip),
    gzipSync: sync(Gzip),
    deflateRaw: async(DeflateRaw),
    deflateRawSync: sync(DeflateRaw),
    inflate: async(Inflate),
    inflateSync: sync(Inflate),
    gunzip: async(Gunzip),
    gunzipSync: sync(Gunzip),
    inflateRaw: async(InflateRaw),
    inflateRawSync: sync(InflateRaw),
    unzip: async(Unzip),
    unzipSync: sync(Unzip),
    brotliCompress: async(BrotliCompress),
    brotliCompressSync: sync(BrotliCompress),
    brotliDecompress: async(BrotliDecompress),
    brotliDecompressSync: sync(BrotliDecompress),
    zstdCompress: async(ZstdCompress),
    zstdCompressSync: sync(ZstdCompress),
    zstdDecompress: async(ZstdDecompress),
    zstdDecompressSync: sync(ZstdDecompress),
  };
  Object.defineProperties(zlib, {
    createDeflate: factoryProp('createDeflate', Deflate),
    createInflate: factoryProp('createInflate', Inflate),
    createDeflateRaw: factoryProp('createDeflateRaw', DeflateRaw),
    createInflateRaw: factoryProp('createInflateRaw', InflateRaw),
    createGzip: factoryProp('createGzip', Gzip),
    createGunzip: factoryProp('createGunzip', Gunzip),
    createUnzip: factoryProp('createUnzip', Unzip),
    createBrotliCompress: factoryProp('createBrotliCompress', BrotliCompress),
    createBrotliDecompress: factoryProp('createBrotliDecompress', BrotliDecompress),
    createZstdCompress: factoryProp('createZstdCompress', ZstdCompress),
    createZstdDecompress: factoryProp('createZstdDecompress', ZstdDecompress),
    constants: { enumerable: true, writable: false, configurable: false, value: constantsObj },
    codes: {
      enumerable: true,
      writable: false,
      configurable: false,
      value: Object.freeze({ ...CODES }),
    },
  });
  // Node's legacy top-level aliases: non-enumerable, read-only, brotli excluded.
  for (const [key, value] of Object.entries(CONSTANTS))
    if (!key.startsWith('BROTLI'))
      Object.defineProperty(zlib, key, { enumerable: false, writable: false, value });
  return zlib;
}
