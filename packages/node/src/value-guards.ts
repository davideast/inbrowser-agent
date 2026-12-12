import {
  type FaultDetails,
  type RuntimeErrorKind,
  errorTaxonomy,
  isRuntimeErrorKind,
  runtimeError,
} from './errors';

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export type StdioBindings = Array<number | 'inherit' | null>;
export function isFileDescriptor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
export function isStdioBindings(value: unknown): value is StdioBindings {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    Array.from(value).every(
      (entry) => entry === null || entry === 'inherit' || isFileDescriptor(entry),
    )
  );
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const typedArrayProto: unknown = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBufferGetter = record(typedArrayProto)
  ? Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')?.get
  : undefined;
const typedArrayByteOffsetGetter = record(typedArrayProto)
  ? Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset')?.get
  : undefined;
const typedArrayByteLengthGetter = record(typedArrayProto)
  ? Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')?.get
  : undefined;
const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength',
)?.get;
const arrayBufferDetachedGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'detached',
)?.get;

interface UnsharedViewInfo {
  buffer: ArrayBuffer;
  byteOffset: number;
  byteLength: number;
  bufferByteLength: number;
}

// Reads %TypedArray% and ArrayBuffer internal slots so overridden instance or
// subclass accessors cannot smuggle a SharedArrayBuffer past boundary guards.
function unsharedViewInfo(value: unknown): UnsharedViewInfo | undefined {
  if (!(value instanceof Uint8Array)) return undefined;
  try {
    const buffer: unknown = typedArrayBufferGetter
      ? typedArrayBufferGetter.call(value)
      : value.buffer;
    if (!(buffer instanceof ArrayBuffer)) return undefined;
    if (arrayBufferDetachedGetter && arrayBufferDetachedGetter.call(buffer) === true)
      return undefined;
    const bufferByteLength: unknown = arrayBufferByteLengthGetter
      ? arrayBufferByteLengthGetter.call(buffer)
      : buffer.byteLength;
    const byteOffset: unknown = typedArrayByteOffsetGetter
      ? typedArrayByteOffsetGetter.call(value)
      : value.byteOffset;
    const byteLength: unknown = typedArrayByteLengthGetter
      ? typedArrayByteLengthGetter.call(value)
      : value.byteLength;
    if (
      typeof bufferByteLength !== 'number' ||
      typeof byteOffset !== 'number' ||
      typeof byteLength !== 'number' ||
      value.buffer !== buffer ||
      value.byteOffset !== byteOffset ||
      value.byteLength !== byteLength
    )
      return undefined;
    return { buffer, byteOffset, byteLength, bufferByteLength };
  } catch {
    return undefined;
  }
}

/** True when `value` is a `Uint8Array` backed by an undetached plain (non-shared) `ArrayBuffer`. */
export function isUnsharedUint8Array(value: unknown): value is Uint8Array<ArrayBuffer> {
  return unsharedViewInfo(value) !== undefined;
}

/**
 * Returns `bytes` when it spans its `ArrayBuffer` exactly, and otherwise a
 * tight fresh copy. Structured-cloning a subarray clones its whole backing
 * buffer, amplifying IPC and leaking adjacent bytes across origin boundaries.
 * A detached or `SharedArrayBuffer`-backed view triggers clone/deserialize
 * failures and is rejected with `EINVAL` at embedder/RPC boundaries.
 */
export function tightBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const info = unsharedViewInfo(bytes);
  if (!info)
    throw fault('EINVAL', 'Detached or SharedArrayBuffer-backed Uint8Array is not permitted');
  if (info.byteOffset === 0 && info.byteLength === info.bufferByteLength) {
    return Object.getPrototypeOf(bytes) === Uint8Array.prototype
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(info.buffer);
  }
  return new Uint8Array(info.buffer, info.byteOffset, info.byteLength).slice();
}

/** Tight `ArrayBuffer`-backed copy of a subrange, safe to transfer independently. */
export function sliceBytes(bytes: Uint8Array, start: number, end: number): Uint8Array<ArrayBuffer> {
  const info = unsharedViewInfo(bytes);
  if (!info)
    throw fault('EINVAL', 'Detached or SharedArrayBuffer-backed Uint8Array is not permitted');
  return new Uint8Array(info.buffer, info.byteOffset, info.byteLength).slice(start, end);
}

function isDataCloneError(error: unknown, e: Record<string, unknown>): boolean {
  return (
    typeof e.code !== 'string' &&
    e.name === 'DataCloneError' &&
    (typeof DOMException !== 'function' ||
      error instanceof DOMException ||
      error instanceof Error ||
      e.code === 25)
  );
}

/** Wraps data-clone failures from postMessage into a typed EINVAL fault. */
export function asCloneFault(error: unknown): unknown {
  if (record(error) && isDataCloneError(error, error))
    return fault(
      'EINVAL',
      typeof error.message === 'string' ? error.message : 'Value could not be cloned',
    );
  return error;
}
export function fault(
  code: string,
  message: string,
  details: FaultDetails = {},
): Error & { code: string } {
  return runtimeError(code, message, details);
}
export interface ErrorRecord {
  name: string;
  message: string;
  code: string;
  errno?: unknown;
  syscall?: unknown;
  path?: unknown;
  dest?: unknown;
  kind?: RuntimeErrorKind;
  limit?: number;
  actual?: number;
}
export function errorRecord(error: unknown): ErrorRecord {
  const e = record(error) ? error : {};
  // DataCloneError carries numeric legacy code 25; map to EINVAL.
  const dataClone = isDataCloneError(error, e);
  let message: string;
  if (typeof e.message === 'string') message = e.message;
  else {
    try {
      message = String(error);
    } catch {
      message = 'Unknown error';
    }
  }
  const serialized: ErrorRecord = {
    name: !dataClone && typeof e.name === 'string' ? e.name : 'Error',
    message,
    code: typeof e.code === 'string' ? e.code : dataClone ? 'EINVAL' : 'EIO',
  };
  if (typeof e.errno === 'number' && Number.isFinite(e.errno)) serialized.errno = e.errno;
  if (typeof e.syscall === 'string') serialized.syscall = e.syscall;
  if (typeof e.path === 'string') serialized.path = e.path;
  else if (e.path instanceof Uint8Array) serialized.path = new Uint8Array(e.path);
  if (typeof e.dest === 'string') serialized.dest = e.dest;
  else if (e.dest instanceof Uint8Array) serialized.dest = new Uint8Array(e.dest);
  // Taxonomy fields are added only when they exist, so records for errors
  // outside the taxonomy stay minimal on the wire.
  const details = errorTaxonomy(error);
  const kind = details.kind ?? (isRuntimeErrorKind(e.kind) ? e.kind : undefined);
  if (kind !== undefined) serialized.kind = kind;
  const limit = details.limit ?? e.limit;
  const actual = details.actual ?? e.actual;
  if (typeof limit === 'number' && Number.isFinite(limit)) serialized.limit = limit;
  if (typeof actual === 'number' && Number.isFinite(actual)) serialized.actual = actual;
  return serialized;
}
const REVIVABLE_ERRORS: Record<string, ErrorConstructor> = {
  Error,
  TypeError,
  RangeError,
  SyntaxError,
  ReferenceError,
  URIError,
  EvalError,
};

// Rebuilds a serialized error on the receiving side. A record without a usable
// `kind` - an older peer, or an error outside the taxonomy - reconstructs the
// standard Error subclass named in `name` so instanceof checks survive RPC.
export function reviveError(error: Record<string, unknown>): Error {
  const message = typeof error.message === 'string' ? error.message : 'Remote error';
  const kind = isRuntimeErrorKind(error.kind) ? error.kind : undefined;
  const Ctor =
    typeof error.name === 'string' &&
    Object.prototype.hasOwnProperty.call(REVIVABLE_ERRORS, error.name)
      ? REVIVABLE_ERRORS[error.name]!
      : Error;
  const revived =
    kind === undefined
      ? new Ctor(message)
      : runtimeError(typeof error.code === 'string' ? error.code : 'EIO', message, {
          kind,
          ...(typeof error.limit === 'number' && Number.isFinite(error.limit)
            ? { limit: error.limit }
            : {}),
          ...(typeof error.actual === 'number' && Number.isFinite(error.actual)
            ? { actual: error.actual }
            : {}),
        });
  // `runtimeError` already placed the taxonomy where this realm keeps it: own
  // fields on a host class, or the guest side table with no own property.
  // Allowlist standard ErrorRecord fields with type checks so untrusted abort
  // or cross-sandbox payloads cannot smuggle non-string codes or extra props.
  const fields = Object.fromEntries(
    Object.entries(error).filter(([key, val]) => {
      if (key === 'name' || key === 'message' || key === 'code' || key === 'syscall')
        return typeof val === 'string';
      if (key === 'errno') return typeof val === 'number' && Number.isFinite(val);
      if (key === 'path' || key === 'dest')
        return typeof val === 'string' || isUnsharedUint8Array(val);
      return false;
    }),
  );
  return Object.assign(revived, fields);
}
export function unwrap(value: unknown): unknown {
  if (!record(value) || typeof value.ok !== 'boolean') throw fault('EPROTO', 'Invalid reply');
  if (!value.ok) {
    if (!record(value.error)) throw fault('EPROTO', 'Invalid error reply');
    throw reviveError(value.error);
  }
  return value.value;
}
