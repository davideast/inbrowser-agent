import { Buffer } from 'buffer';
import { invalidArgType } from './zlib';

// Captured before guest globals are overridden in the worker realm.
const NativeCompressionStream = globalThis.CompressionStream;
const NativeDecompressionStream = globalThis.DecompressionStream;

type AnyGetter = (this: unknown) => unknown;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const taByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')?.get as
  | AnyGetter
  | undefined;
const taByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset')?.get as
  | AnyGetter
  | undefined;
const taBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')?.get as
  | AnyGetter
  | undefined;
const dvByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get as
  | AnyGetter
  | undefined;
const dvByteOffset = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')?.get as
  | AnyGetter
  | undefined;
const dvBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get as
  | AnyGetter
  | undefined;
const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get as
  | AnyGetter
  | undefined;
const sabByteLength =
  typeof SharedArrayBuffer === 'function'
    ? (Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get as
        | AnyGetter
        | undefined)
    : undefined;

function isPlainArrayBuffer(value: unknown): value is ArrayBuffer {
  if (value === null || typeof value !== 'object' || !abByteLength) return false;
  try {
    abByteLength.call(value);
    return true;
  } catch {
    return false;
  }
}

function isSharedBuffer(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || !sabByteLength) return false;
  try {
    sabByteLength.call(value);
    return true;
  } catch {
    return false;
  }
}

function invalidChunk(chunk: unknown): TypeError {
  return invalidArgType(
    'chunk',
    'an instance of ArrayBuffer, Buffer, TypedArray, or DataView',
    chunk,
  );
}

// Compression Streams chunks must be BufferSource and not backed by SharedArrayBuffer.
function copyChunk(chunk: unknown): Buffer {
  let bytes: Uint8Array;
  if (ArrayBuffer.isView(chunk)) {
    let buf: unknown;
    let off: number;
    let len: number;
    let isTa = false;
    if (taBuffer && taByteOffset && taByteLength) {
      try {
        buf = taBuffer.call(chunk);
        off = taByteOffset.call(chunk) as number;
        len = taByteLength.call(chunk) as number;
        isTa = true;
      } catch {
        off = 0;
        len = 0;
      }
    } else {
      off = 0;
      len = 0;
    }
    if (!isTa) {
      if (!dvBuffer || !dvByteOffset || !dvByteLength) throw invalidChunk(chunk);
      buf = dvBuffer.call(chunk);
      if (isSharedBuffer(buf)) throw invalidChunk(chunk);
      try {
        off = dvByteOffset.call(chunk) as number;
        len = dvByteLength.call(chunk) as number;
      } catch {
        return Buffer.alloc(0);
      }
    } else if (isSharedBuffer(buf)) {
      throw invalidChunk(chunk);
    }
    if (len === 0) return Buffer.alloc(0);
    bytes = new Uint8Array(buf as ArrayBuffer, off, len);
  } else if (isPlainArrayBuffer(chunk)) {
    bytes = new Uint8Array(chunk);
    if (bytes.byteLength === 0) return Buffer.alloc(0);
  } else {
    throw invalidChunk(chunk);
  }
  const copy = Buffer.allocUnsafe(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

type SupportedFormat = 'deflate' | 'deflate-raw' | 'gzip' | 'brotli';

function parseFormat(format: unknown, ctorName: string): SupportedFormat {
  const value = `${format as string}`;
  if (value === 'deflate' || value === 'deflate-raw' || value === 'gzip' || value === 'brotli') {
    return value;
  }
  throw Object.assign(
    new TypeError(
      `Failed to construct '${ctorName}': 1st argument '${value}' is not a valid enum value of type CompressionFormat.`,
    ),
    { code: 'ERR_INVALID_ARG_VALUE' },
  );
}

function wrapError(err: unknown): TypeError {
  if (err instanceof TypeError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const wrapped = new TypeError(message, { cause: err });
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    Object.defineProperty(wrapped, 'code', {
      value: err.code,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return wrapped;
}

interface BrotliEngine {
  readonly destroyed: boolean;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  once(event: 'end', listener: () => void): unknown;
  write(chunk: Uint8Array, cb: (err?: Error | null) => void): boolean;
  end(): void;
  destroy(): void;
}

interface ZlibLike {
  createBrotliCompress?: (opts?: unknown) => BrotliEngine;
  createBrotliDecompress?: (opts?: unknown) => BrotliEngine;
}

function createBrotliTransform(
  engine: BrotliEngine,
  retain: () => () => void,
): TransformStream<Uint8Array, Uint8Array> {
  let failed: TypeError | undefined;
  let ended = false;
  let canceled = false;
  let ctrl: TransformStreamDefaultController<Uint8Array> | undefined;
  let pendingReject: ((err: unknown) => void) | undefined;

  const fail = (err: unknown) => {
    if (failed || canceled) return;
    failed = wrapError(err);
    const rej = pendingReject;
    pendingReject = undefined;
    try {
      ctrl?.error(failed);
    } catch {
      // Stream may already be errored or closed.
    }
    rej?.(failed);
  };

  engine.on('data', (chunk: Uint8Array) => {
    if (failed || canceled || !ctrl) return;
    try {
      // Emit a plain Uint8Array rather than a Buffer subclass.
      const out = new Uint8Array(chunk.byteLength);
      out.set(chunk);
      ctrl.enqueue(out);
    } catch (err) {
      fail(err);
      engine.destroy();
    }
  });
  engine.on('error', fail);
  engine.on('close', () => {
    if (failed || ended || canceled) return;
    fail(new TypeError('Compression stream closed prematurely'));
  });

  const transformer: Transformer<Uint8Array, Uint8Array> & {
    cancel?(reason: unknown): void;
  } = {
    start(controller) {
      ctrl = controller;
    },
    transform(chunk) {
      if (failed) return Promise.reject(failed);
      let copy: Buffer;
      try {
        copy = copyChunk(chunk);
      } catch (err) {
        const te = wrapError(err);
        failed = te;
        engine.destroy();
        return Promise.reject(te);
      }
      if (copy.byteLength === 0) return;
      const release = retain();
      return new Promise<void>((resolve, reject) => {
        pendingReject = reject;
        engine.write(copy, (err?: Error | null) => {
          if (err) {
            fail(err);
            return;
          }
          if (failed || engine.destroyed) return;
          if (pendingReject === reject) pendingReject = undefined;
          resolve();
        });
      }).finally(release);
    },
    flush() {
      if (failed) return Promise.reject(failed);
      const release = retain();
      return new Promise<void>((resolve, reject) => {
        pendingReject = reject;
        engine.once('end', () => {
          ended = true;
          if (pendingReject === reject) pendingReject = undefined;
          if (failed) reject(failed);
          else resolve();
        });
        engine.end();
      }).finally(release);
    },
    cancel(reason: unknown) {
      canceled = true;
      ended = true;
      const rej = pendingReject;
      pendingReject = undefined;
      if (rej) {
        rej(
          reason instanceof TypeError
            ? reason
            : wrapError(reason ?? new TypeError('Stream canceled')),
        );
      }
      engine.destroy();
    },
  };

  // Default TransformStream readable HWM is 0, which would stall writer.write()
  // (including invalid-chunk rejection) until a reader pulls; match Node's
  // adapter buffering by allowing up to 64 KiB of unconsumed output.
  return new TransformStream<Uint8Array, Uint8Array>(
    transformer,
    undefined,
    new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
  );
}

interface StreamPair {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<unknown>;
}

export interface WebCompressionDeps {
  retain: () => () => void;
  getZlib: () => Record<string, unknown>;
}

/**
 * Node v24 adds 'brotli' to CompressionStream/DecompressionStream, which
 * Chromium's native implementations do not recognize. Delegate gzip/deflate to
 * native and back brotli with lazy brotli wasm streams.
 */
export function createWebCompressionStreams({ retain, getZlib }: WebCompressionDeps): {
  CompressionStream: typeof globalThis.CompressionStream;
  DecompressionStream: typeof globalThis.DecompressionStream;
} {
  class CompressionStream {
    #inner: StreamPair;

    constructor(format: unknown) {
      const parsed = parseFormat(format, 'CompressionStream');
      if (parsed === 'brotli') {
        const factory = (getZlib() as ZlibLike).createBrotliCompress;
        if (typeof factory !== 'function') {
          throw new TypeError('createBrotliCompress is unavailable');
        }
        this.#inner = createBrotliTransform(factory(), retain);
      } else {
        this.#inner = new NativeCompressionStream(parsed) as unknown as StreamPair;
      }
    }

    get readable(): ReadableStream<Uint8Array> {
      return this.#inner.readable;
    }

    get writable(): WritableStream<unknown> {
      return this.#inner.writable;
    }
  }

  class DecompressionStream {
    #inner: StreamPair;

    constructor(format: unknown) {
      const parsed = parseFormat(format, 'DecompressionStream');
      if (parsed === 'brotli') {
        const factory = (getZlib() as ZlibLike).createBrotliDecompress;
        if (typeof factory !== 'function') {
          throw new TypeError('createBrotliDecompress is unavailable');
        }
        this.#inner = createBrotliTransform(factory({ rejectGarbageAfterEnd: true }), retain);
      } else {
        this.#inner = new NativeDecompressionStream(parsed) as unknown as StreamPair;
      }
    }

    get readable(): ReadableStream<Uint8Array> {
      return this.#inner.readable;
    }

    get writable(): WritableStream<unknown> {
      return this.#inner.writable;
    }
  }

  for (const [Ctor, tag] of [
    [CompressionStream, 'CompressionStream'],
    [DecompressionStream, 'DecompressionStream'],
  ] as const) {
    Object.defineProperty(Ctor, 'name', { value: tag, configurable: true });
    for (const prop of ['readable', 'writable'] as const) {
      const desc = Object.getOwnPropertyDescriptor(Ctor.prototype, prop);
      if (desc) Object.defineProperty(Ctor.prototype, prop, { ...desc, enumerable: true });
    }
    Object.defineProperty(Ctor.prototype, Symbol.toStringTag, {
      configurable: true,
      value: tag,
    });
  }

  return {
    CompressionStream: CompressionStream as unknown as typeof globalThis.CompressionStream,
    DecompressionStream: DecompressionStream as unknown as typeof globalThis.DecompressionStream,
  };
}
