import { fault } from './protocol';
import { resourceLimits } from './resource-policy';
import {
  assertTransferableAllowed,
  isEffectiveUncloneable,
  isNativeMessagePort,
  isSharedWasmMemory,
  isThreadPort,
  isWasmModule,
  matchCustomClone,
} from './worker-threads-marks';

const views: Array<{
  new (buffer: ArrayBufferLike, offset: number, length: number): ArrayBufferView;
  BYTES_PER_ELEMENT: number;
}> = [
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
];
const maybeFloat16 = Reflect.get(globalThis, 'Float16Array') as
  | {
      new (buffer: ArrayBufferLike, offset: number, length: number): ArrayBufferView;
      BYTES_PER_ELEMENT: number;
    }
  | undefined;
if (typeof maybeFloat16 === 'function') {
  views.push(maybeFloat16);
}

export const CLONE_ERROR_CTORS: Record<string, ErrorConstructor> = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
};

const nativeIsError = Reflect.get(Error, 'isError');
const objToString = Object.prototype.toString;
const getGenProto = (inst: object): object | null => {
  const fnProto = Object.getPrototypeOf(inst) as object | null;
  return fnProto ? (Object.getPrototypeOf(fnProto) as object | null) : null;
};
const GeneratorProto = getGenProto((function* () {})());
const AsyncGeneratorProto = getGenProto((async function* () {})());

const UNCLONEABLE_TAGS = new Set([
  'Generator',
  'AsyncGenerator',
  'Module',
  'Array Iterator',
  'Map Iterator',
  'Set Iterator',
  'String Iterator',
  'RegExp String Iterator',
  'WebAssembly.Instance',
  'WebAssembly.Memory',
  'WebAssembly.Table',
  'WebAssembly.Global',
  'WebAssembly.Module',
]);

const UNCLONEABLE_GLOBALS = [
  'URL',
  'URLSearchParams',
  'EventTarget',
  'AbortController',
  'ReadableStream',
  'WritableStream',
  'TransformStream',
  'Request',
  'Response',
  'Headers',
  'FormData',
  'Event',
  'TextEncoder',
  'TextDecoder',
  'TextEncoderStream',
  'TextDecoderStream',
  'CompressionStream',
  'DecompressionStream',
  'Lock',
  'LockManager',
];

export function isCloneableError(value: object): value is Error {
  if (typeof nativeIsError === 'function') {
    return Boolean(Reflect.apply(nativeIsError, Error, [value]));
  }
  return value instanceof Error;
}

export function isDetachedArrayBuffer(value: unknown): boolean {
  return value instanceof ArrayBuffer && Reflect.get(value, 'detached') === true;
}

export function isUnsupportedExoticObject(value: object): boolean {
  try {
    if (
      value instanceof Promise ||
      value instanceof WeakMap ||
      value instanceof WeakSet ||
      value instanceof WeakRef ||
      value instanceof FinalizationRegistry ||
      value instanceof Symbol
    ) {
      return true;
    }
    if (
      (GeneratorProto && Object.prototype.isPrototypeOf.call(GeneratorProto, value)) ||
      (AsyncGeneratorProto && Object.prototype.isPrototypeOf.call(AsyncGeneratorProto, value))
    ) {
      return true;
    }
    for (const name of UNCLONEABLE_GLOBALS) {
      const ctor: unknown = Reflect.get(globalThis, name);
      if (typeof ctor === 'function' && value instanceof ctor) return true;
    }
    const tag = objToString.call(value);
    if (tag.startsWith('[object ') && tag.endsWith(']')) {
      const inner = tag.slice(8, -1);
      if (UNCLONEABLE_TAGS.has(inner) || inner.startsWith('Intl.')) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export type BoxedKind =
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'bigint'; value: bigint };

export function unboxPrimitive(value: object): BoxedKind | undefined {
  if (value instanceof Boolean) {
    try {
      return { kind: 'boolean', value: Boolean.prototype.valueOf.call(value) };
    } catch {
      return undefined;
    }
  }
  if (value instanceof Number) {
    try {
      return { kind: 'number', value: Number.prototype.valueOf.call(value) };
    } catch {
      return undefined;
    }
  }
  if (value instanceof String) {
    try {
      return { kind: 'string', value: String.prototype.valueOf.call(value) };
    } catch {
      return undefined;
    }
  }
  if (typeof BigInt === 'function' && value instanceof BigInt) {
    try {
      return { kind: 'bigint', value: BigInt.prototype.valueOf.call(value) };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function uncloneableObjectMessage(value: object): string {
  try {
    if (value instanceof Symbol) return '[object Symbol] could not be cloned.';
  } catch {
    // Fall through to generic name handling.
  }
  let ctorName = 'Object';
  try {
    const ctor: unknown = Reflect.get(value, 'constructor');
    const name: unknown = typeof ctor === 'function' ? Reflect.get(ctor, 'name') : undefined;
    if (typeof name === 'string' && name.length > 0) ctorName = name;
  } catch {
    // Fall back to Object when constructor access throws (e.g. hostile Proxy).
  }
  return `#<${ctorName}> could not be cloned.`;
}

function uncloneableError(value: object): DOMException {
  return new DOMException(uncloneableObjectMessage(value), 'DataCloneError');
}

/** Evaluate accessors once; retain transferable storage until native dispatch. */
export function snapshotThreadValue(value: unknown, transfer: readonly unknown[] = []): unknown {
  const {
    threadCollectionEntries: ENTRIES,
    threadGraphNodes: NODES,
    threadGraphEdges: EDGES,
    threadGraphDepth: DEPTH,
    threadMessageBytes: LIMIT,
  } = resourceLimits().child;
  assertTransferableAllowed(transfer);
  const transferred = new Set(transfer);
  const seen = new Map<object, unknown>();
  let visits = 0;
  let slots = 0;
  let clonedBytes = 0;
  const clone = (value: unknown, depth: number): unknown => {
    if (++visits > EDGES || depth > DEPTH || seen.size > NODES)
      throw fault('E2BIG', 'Thread graph exceeds limits');
    if (isEffectiveUncloneable(value))
      throw new DOMException('Cannot clone object of unsupported type.', 'DataCloneError');
    if (value === null) return null;
    if (typeof value !== 'object') {
      return typeof value === 'function' || typeof value === 'symbol'
        ? structuredClone(value)
        : value;
    }
    if (seen.has(value)) return seen.get(value);
    const custom = matchCustomClone(value);
    if (custom) {
      clonedBytes += custom.sizeBytes;
      if (clonedBytes > LIMIT) throw fault('E2BIG', 'Thread message exceeds limit');
      const result = custom.clone();
      seen.set(value, result);
      return result;
    }
    if (isThreadPort(value) || isNativeMessagePort(value)) {
      if (!transferred.has(value)) {
        throw new DOMException(
          'Object that needs transfer was found in message but not listed in transferList',
          'DataCloneError',
        );
      }
      seen.set(value, value);
      return value;
    }
    if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
      if (isDetachedArrayBuffer(value)) {
        throw new DOMException(
          'An ArrayBuffer is detached and could not be cloned.',
          'DataCloneError',
        );
      }
      let result: ArrayBuffer | SharedArrayBuffer;
      if (value instanceof SharedArrayBuffer || transferred.has(value)) {
        result = value;
      } else {
        clonedBytes += value.byteLength;
        if (clonedBytes > LIMIT) throw fault('E2BIG', 'Thread message exceeds limit');
        result = structuredClone(value);
      }
      seen.set(value, result);
      return result;
    }
    if (ArrayBuffer.isView(value)) {
      const buffer = clone(value.buffer, depth + 1);
      if (!(buffer instanceof ArrayBuffer || buffer instanceof SharedArrayBuffer))
        throw fault('EPROTO', 'Invalid cloned view buffer');
      let result: ArrayBufferView;
      if (value instanceof DataView)
        result = new DataView(buffer, value.byteOffset, value.byteLength);
      else {
        const Constructor = views.find((Constructor) => value instanceof Constructor);
        if (!Constructor) throw fault('ENOSYS', 'Unsupported thread binary view');
        result = new Constructor(
          buffer,
          value.byteOffset,
          value.byteLength / Constructor.BYTES_PER_ELEMENT,
        );
      }
      seen.set(value, result);
      return result;
    }
    if (value instanceof Date || value instanceof RegExp) {
      const result: unknown = structuredClone(value);
      seen.set(value, result);
      return result;
    }
    const boxed = unboxPrimitive(value);
    if (boxed) {
      const result: unknown = Object(boxed.value);
      seen.set(value, result);
      return result;
    }
    if (typeof Blob === 'function' && value instanceof Blob) {
      clonedBytes += value.size;
      if (clonedBytes > LIMIT) throw fault('E2BIG', 'Thread message exceeds limit');
      const result: unknown = structuredClone(value);
      seen.set(value, result);
      return result;
    }
    if (isSharedWasmMemory(value) || isWasmModule(value)) {
      // Retain the handle for whole-graph native dispatch (postMessage or
      // commitLocal structuredClone) so shared memory/buffer identity matches
      // Node and unshared WebAssembly.Memory still falls through to DataCloneError.
      seen.set(value, value);
      return value;
    }
    if (typeof CryptoKey === 'function' && value instanceof CryptoKey) {
      const result: unknown = structuredClone(value);
      seen.set(value, result);
      return result;
    }
    if (typeof DOMException === 'function' && value instanceof DOMException) {
      const result = new DOMException(value.message, value.name);
      if (typeof value.stack === 'string') {
        try {
          result.stack = value.stack;
        } catch {
          // Some engines treat DOMException stack as non-writable.
        }
      }
      seen.set(value, result);
      return result;
    }
    if (isCloneableError(value)) {
      const rawName: unknown = value.name;
      const ctorName =
        typeof rawName === 'string' && Object.hasOwn(CLONE_ERROR_CTORS, rawName)
          ? rawName
          : 'Error';
      const Ctor = CLONE_ERROR_CTORS[ctorName] ?? Error;
      const hasMessage = Object.hasOwn(value, 'message');
      const result = hasMessage ? new Ctor(String(value.message)) : new Ctor();
      if (typeof value.stack === 'string') result.stack = value.stack;
      seen.set(value, result);
      if (Object.hasOwn(value, 'cause')) {
        Object.defineProperty(result, 'cause', {
          value: clone(Reflect.get(value, 'cause'), depth + 1),
          writable: true,
          enumerable: false,
          configurable: true,
        });
      }
      return result;
    }
    if (value instanceof Map) {
      const result = new Map<unknown, unknown>();
      seen.set(value, result);
      if (value.size > ENTRIES) throw fault('E2BIG', 'Thread map exceeds limit');
      for (const [key, item] of Array.from(value))
        result.set(clone(key, depth + 1), clone(item, depth + 1));
      return result;
    }
    if (value instanceof Set) {
      const result = new Set<unknown>();
      seen.set(value, result);
      if (value.size > ENTRIES) throw fault('E2BIG', 'Thread set exceeds limit');
      for (const item of Array.from(value)) result.add(clone(item, depth + 1));
      return result;
    }
    if (!Array.isArray(value)) {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null && isUnsupportedExoticObject(value)) {
        throw uncloneableError(value);
      }
    }
    if (Array.isArray(value)) {
      slots += value.length;
      if (slots > 1048576) throw fault('E2BIG', 'Thread arrays exceed limit');
    }
    const result: object = Array.isArray(value) ? new Array(value.length) : {};
    seen.set(value, result);
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(value, key)) continue;
      Object.defineProperty(result, key, {
        value: clone(Reflect.get(value, key), depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  };
  return clone(value, 0);
}
