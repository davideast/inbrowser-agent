import { Buffer } from 'buffer';
import * as nodeStream from 'readable-stream/lib/stream.js';
import { Duplex, Readable, Writable, finished } from 'readable-stream/lib/stream.js';
import { inspect } from 'util/';
import {
  abortError,
  invalidArgType,
  invalidArgValue,
  nodeError,
  validateObject,
} from './node-errors';
import { record } from './protocol';

// Web <-> Node stream adapters ported from Node v24 `lib/internal/webstreams/adapters.js`
// (layered over bundled readable-stream 4 plus native ReadableStream/WritableStream),
// alongside ReadableStream.from and Writable.prototype[Symbol.asyncDispose].

type AnyFn = (...args: unknown[]) => unknown;
type Destroyable = { destroyed?: boolean };
type ReadableState = {
  destroyed?: boolean;
  endEmitted?: boolean;
  objectMode?: boolean;
  highWaterMark?: number;
};

const invalidState = (message: string) => nodeError(TypeError, 'ERR_INVALID_STATE', message);
const prematureClose = () => nodeError(Error, 'ERR_STREAM_PREMATURE_CLOSE', 'Premature close');

const notIterable = (value: unknown) =>
  nodeError(TypeError, 'ERR_ARG_NOT_ITERABLE', `${inspect(value)} must be iterable`);

const callUtil = (name: string, target: unknown): unknown => {
  const fn: unknown = Reflect.get(nodeStream, name);
  return typeof fn === 'function' ? Reflect.apply(fn, undefined, [target]) : undefined;
};
const callUtilBool = (name: string, target: unknown): boolean => callUtil(name, target) === true;

function isWritableEnded(target: unknown): boolean {
  if (!record(target)) return false;
  if (target.writableEnded === true) return true;
  const ws = target._writableState;
  if (record(ws) && !ws.errored && ws.ended === true) return true;
  return false;
}

const noop = () => {};
const kErrorSentinelAttached = Symbol('kErrorSentinelAttached');

// Non-Error truthy reasons flow through as in node's destroyer(); falsy reasons
// (including null/undefined controller errors or cancel/abort arguments, or null
// from _destroy normalization) on unfinished adapters become an AbortError to
// avoid silently dropping the failure.
function normalizeFailure(reason: unknown): unknown {
  if (reason) return reason;
  return reason === undefined ? abortError() : abortError(undefined, { cause: reason });
}

function destroyStream(target: unknown, reason: unknown): void {
  const fn: unknown = Reflect.get(nodeStream, 'destroy');
  if (typeof fn === 'function') {
    Reflect.apply(fn, undefined, [target, reason]);
    return;
  }
  if (record(target) && typeof target.destroy === 'function' && target.destroyed !== true) {
    Reflect.apply(target.destroy, target, [reason ? reason : abortError()]);
  }
}

function handleKnownInternalErrors(cause: unknown): unknown {
  if (!record(cause)) return cause;
  const code = cause.code;
  if (code === 'ERR_STREAM_PREMATURE_CLOSE') return abortError(undefined, { cause });
  if (
    typeof code === 'string' &&
    (code === 'Z_NEED_DICT' ||
      code === 'Z_ERRNO' ||
      code === 'Z_STREAM_ERROR' ||
      code === 'Z_DATA_ERROR' ||
      code === 'Z_MEM_ERROR' ||
      code === 'Z_BUF_ERROR' ||
      code === 'Z_VERSION_ERROR' ||
      code.startsWith('ERR__ERROR_'))
  ) {
    return Object.assign(new TypeError(undefined, { cause }), { code });
  }
  return cause;
}

function hasReadableState(value: unknown): value is Readable & {
  _readableState: ReadableState;
  readable?: boolean;
  readableObjectMode?: boolean;
  readableHighWaterMark?: number;
} {
  return record(value) && typeof value._readableState === 'object' && value._readableState !== null;
}

function validateSignal(signal: unknown, argName: string): void {
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw invalidArgType(argName, 'AbortSignal', signal);
}

function wireAbortSignal(
  signal: unknown,
  argName: string,
  target: {
    destroy: (error?: Error) => unknown;
    once: (event: string, listener: () => void) => unknown;
  },
): void {
  if (signal === undefined) return;
  if (!(signal instanceof AbortSignal)) throw invalidArgType(argName, 'AbortSignal', signal);
  const onAbort = () => {
    target.destroy(abortError(undefined, { cause: signal.reason }));
  };
  if (signal.aborted) onAbort();
  else {
    signal.addEventListener('abort', onAbort, { once: true });
    target.once('close', () => signal.removeEventListener('abort', onAbort));
  }
}

function invokeCallbackSafely(
  callback: (error?: Error | null) => void,
  error?: unknown,
  destination?: Destroyable,
) {
  try {
    // Non-Error truthy controller reasons are forwarded unchanged to match v24 destroy/onwrite behavior.
    (callback as (e?: unknown) => void)(error);
  } catch (thrown) {
    // Escape promise handlers so sync callback/listener throws surface out of
    // microtask unwrapping (destroying the adapter first when applicable, per v24).
    queueMicrotask(() => {
      if (
        destination &&
        !callUtilBool('isDestroyed', destination) &&
        destination.destroyed !== true
      ) {
        destroyStream(destination, normalizeFailure(thrown));
      } else {
        throw thrown;
      }
    });
  }
}

type IteratorLike = {
  next: () => unknown;
  return?: (value?: unknown) => unknown;
};

function from(iterable: unknown): ReadableStream<unknown> {
  if (iterable === undefined) {
    throw new TypeError(
      "Cannot read properties of undefined (reading 'Symbol(Symbol.asyncIterator)')",
    );
  }
  if (iterable === null) {
    throw new TypeError("Cannot read properties of null (reading 'Symbol(Symbol.asyncIterator)')");
  }
  // Invariant: Object(iterable) boxes non-nullish primitives into an object supporting symbol lookup.
  const target = Object(iterable) as Record<symbol, unknown>;
  const asyncMethod = target[Symbol.asyncIterator];
  let iterator: unknown;
  let isAsync = false;
  if (asyncMethod !== undefined && asyncMethod !== null) {
    if (typeof asyncMethod !== 'function') throw notIterable(iterable);
    iterator = Reflect.apply(asyncMethod, iterable, []);
    isAsync = true;
  } else {
    const syncMethod = target[Symbol.iterator];
    if (typeof syncMethod !== 'function') throw notIterable(iterable);
    iterator = Reflect.apply(syncMethod, iterable, []);
  }
  if (iterator === null || (typeof iterator !== 'object' && typeof iterator !== 'function')) {
    throw invalidState('The iterator method must return an object');
  }
  // Invariant: iterator is verified above as an object with a callable next method.
  const iter = iterator as IteratorLike;
  let reading = false;
  return new ReadableStream<unknown>(
    {
      async pull(controller) {
        if (reading) return;
        reading = true;
        try {
          const step: unknown = await Reflect.apply(iter.next, iter, []);
          if (!record(step)) throw new TypeError('Iterator.next() returned a non-object value');
          if (step.done) controller.close();
          else controller.enqueue(isAsync ? step.value : await step.value);
        } catch (err) {
          controller.error(err);
        } finally {
          reading = false;
        }
      },
      async cancel(reason) {
        if (typeof iter.return === 'function') {
          const result: unknown = await Reflect.apply(iter.return, iter, [reason]);
          if (!record(result)) throw new TypeError('Iterator.return() returned a non-object value');
        }
      },
    },
    { highWaterMark: 0 },
  );
}

type AnyController = ReadableStreamDefaultController | ReadableByteStreamController;

function readableToWeb(streamReadable: unknown, options: unknown = {}): ReadableStream {
  if (!hasReadableState(streamReadable)) {
    throw invalidArgType('streamReadable', 'stream.Readable', streamReadable);
  }
  validateObject(options, 'options');
  if (options.type !== undefined && options.type !== 'bytes') {
    throw invalidArgValue('options.type', options.type, "must be one of: 'bytes', undefined");
  }
  const source = streamReadable;
  const isBYOB = options.type === 'bytes';
  let controller: AnyController | undefined;
  let wasCanceled = false;
  let cleanup: () => void = noop;
  let onData: ((chunk: unknown) => void) | undefined;

  const underlying: Record<string, unknown> = {
    start(c: AnyController) {
      controller = c;
    },
    cancel(reason: unknown) {
      wasCanceled = true;
      if (onData && typeof source.removeListener === 'function')
        source.removeListener('data', onData);
      destroyStream(source, reason);
    },
  };
  if (isBYOB) underlying.type = 'bytes';

  const readable =
    callUtil('isReadable', source) !== false &&
    !source._readableState.destroyed &&
    !source._readableState.endEmitted &&
    source.readable !== false;
  const objectMode =
    source.readableObjectMode === true || source._readableState.objectMode === true;
  let strategy: QueuingStrategy | undefined;
  if (readable) {
    underlying.pull = () => {
      if (!wasCanceled) source.resume();
    };
    const highWaterMark =
      source.readableHighWaterMark ??
      source._readableState.highWaterMark ??
      (objectMode ? 16 : 65536);
    if (isBYOB) {
      strategy = { highWaterMark };
    } else if (options.strategy !== undefined && options.strategy !== null) {
      strategy = options.strategy as QueuingStrategy;
    } else if (objectMode) {
      strategy = new CountQueuingStrategy({ highWaterMark });
    } else {
      // Fall back for string chunks emitted when setEncoding is active on non-objectMode.
      strategy = {
        highWaterMark,
        size(chunk: unknown) {
          if (record(chunk) && typeof chunk.byteLength === 'number') return chunk.byteLength;
          if (typeof chunk === 'string') return chunk.length || 1;
          return 1;
        },
      };
    }
  }

  // Invariant: underlying shape and strategy satisfy either default or byte ReadableStream overloads.
  const webStream = new ReadableStream(underlying as UnderlyingDefaultSource<unknown>, strategy);

  const attachSentinel = () => {
    if (!Reflect.has(source, kErrorSentinelAttached) && typeof source.on === 'function') {
      source.on('error', noop);
      Reflect.set(source, kErrorSentinelAttached, true);
    }
  };

  if (!readable) {
    attachSentinel();
    wasCanceled = true;
    const rs = source._readableState as Record<string, unknown>;
    const ws = record((source as unknown as Record<string, unknown>)._writableState)
      ? ((source as unknown as Record<string, unknown>)._writableState as Record<string, unknown>)
      : undefined;
    const errored =
      (source as unknown as Record<string, unknown>).readableErrored ||
      rs.errored ||
      (source as unknown as Record<string, unknown>).writableErrored ||
      ws?.errored;
    const endedOk =
      rs.endEmitted === true ||
      (rs.ended === true && rs.length === 0) ||
      ((rs.readable === false || source.readable === false) &&
        !rs.destroyed &&
        !callUtilBool('isDestroyed', source));
    const failure =
      errored && typeof errored !== 'boolean'
        ? handleKnownInternalErrors(errored)
        : !errored && endedOk
          ? null
          : abortError(undefined, { cause: prematureClose() });
    try {
      if (failure) controller?.error(failure);
      else controller?.close();
    } catch {
      // ignore
    }
    return webStream;
  }

  // writable:false lets Duplex.toWeb / readable-adapted half-open streams close
  // on readable end without waiting for finish or close.
  cleanup = finished(source, { writable: false }, (error?: Error | null) => {
    const failure = handleKnownInternalErrors(error);
    cleanup();
    if (onData && typeof source.removeListener === 'function')
      source.removeListener('data', onData);
    attachSentinel();
    if (wasCanceled || !controller) return;
    wasCanceled = true;
    try {
      if (failure) {
        controller.error(failure);
        return;
      }
      controller.close();
      if (isBYOB) (controller as ReadableByteStreamController).byobRequest?.respond(0);
    } catch {
      // Concurrent close/cancel microtask races can leave native controller in unactionable state.
    }
  });

  if (wasCanceled) {
    cleanup();
  } else if (readable) {
    source.pause();
    onData = (chunk: unknown) => {
      if (wasCanceled || !controller) return;
      try {
        let value = chunk;
        if (!objectMode && (Buffer.isBuffer(value) || (isBYOB && value instanceof Uint8Array))) {
          // Copy to a detached plain Uint8Array (also avoids BYOB enqueue detaching pooled memory).
          value = new Uint8Array(value as Uint8Array);
        }
        if (isBYOB && value instanceof Uint8Array && value.byteLength === 0) return;
        (controller as ReadableStreamDefaultController).enqueue(value);
        if ((controller.desiredSize ?? 0) <= 0) source.pause();
      } catch (err) {
        wasCanceled = true;
        try {
          controller.error(err);
        } catch {
          // Ignore secondary controller state errors.
        }
        destroyStream(source, err);
      }
    };
    source.on('data', onData);
  }

  return webStream;
}

function readableFromWeb(readableStream: unknown, options: unknown = {}): Readable {
  if (!(readableStream instanceof ReadableStream))
    throw invalidArgType('readableStream', 'ReadableStream', readableStream);
  validateObject(options, 'options');
  const { highWaterMark, encoding, objectMode = false, signal } = options;
  if (encoding !== undefined && (typeof encoding !== 'string' || !Buffer.isEncoding(encoding)))
    throw invalidArgValue('options.encoding', encoding);
  if (typeof objectMode !== 'boolean')
    throw invalidArgType('options.objectMode', 'boolean', objectMode);
  validateSignal(signal, 'options.signal');
  if (readableStream.locked) throw invalidState('Invalid state: ReadableStream is locked');
  const reader = readableStream.getReader();
  let closed = false;
  let readable: Readable;
  try {
    readable = new Readable({
      objectMode,
      highWaterMark: highWaterMark as number | undefined,
      encoding: encoding as BufferEncoding | undefined,
      read() {
        reader.read().then(
          (chunk) => {
            if (readable.destroyed) return;
            try {
              if (chunk.done) readable.push(null);
              else readable.push(chunk.value);
            } catch (err) {
              queueMicrotask(() => {
                if (!readable.destroyed) destroyStream(readable, normalizeFailure(err));
                else throw err;
              });
            }
          },
          (error: unknown) => destroyStream(readable, normalizeFailure(error)),
        );
      },
      destroy(error, callback) {
        const done = () => invokeCallbackSafely(callback, error);
        if (!closed) {
          reader.cancel(error).then(done, done);
          return;
        }
        done();
      },
    });
  } catch (err) {
    try {
      reader.releaseLock();
    } catch {
      // Fall through to rethrow construction/validation failure.
    }
    throw err;
  }
  reader.closed.then(
    () => {
      closed = true;
    },
    (error: unknown) => {
      closed = true;
      destroyStream(readable, normalizeFailure(error));
    },
  );
  wireAbortSignal(signal, 'options.signal', readable);
  return readable;
}

type WritableLike = Writable & {
  writableNeedDrain?: boolean;
  writableObjectMode?: boolean;
  writableHighWaterMark?: number;
  _writableState?: { objectMode?: boolean; highWaterMark?: number };
};

function isAnyArrayBuffer(value: unknown): value is ArrayBuffer | SharedArrayBuffer {
  if (value instanceof ArrayBuffer) return true;
  return typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer;
}

function writableToWeb(streamWritable: unknown): WritableStream {
  if (
    !record(streamWritable) ||
    typeof streamWritable.write !== 'function' ||
    typeof streamWritable.on !== 'function'
  ) {
    throw invalidArgType('streamWritable', 'stream.Writable', streamWritable);
  }
  // Invariant: narrowed to a writable-or-outgoing-message duck shape per v24.
  const sink = streamWritable as unknown as WritableLike;
  const ws = record(sink._writableState)
    ? (sink._writableState as Record<string, unknown>)
    : undefined;
  if (
    callUtilBool('isDestroyed', sink) ||
    callUtil('isWritable', sink) === false ||
    ws?.destroyed ||
    ws?.errored ||
    ws?.ended ||
    ws?.finished ||
    (sink as { writable?: unknown }).writable === false
  ) {
    const closed = new WritableStream();
    void closed.close();
    return closed;
  }
  const objectMode = sink.writableObjectMode === true || sink._writableState?.objectMode === true;
  const highWaterMark =
    sink.writableHighWaterMark ?? sink._writableState?.highWaterMark ?? (objectMode ? 16 : 65536);
  const strategy: QueuingStrategy = objectMode
    ? new CountQueuingStrategy({ highWaterMark })
    : {
        highWaterMark,
        size(chunk: unknown) {
          if (
            chunk != null &&
            (typeof chunk === 'object' || typeof chunk === 'string' || typeof chunk === 'function')
          ) {
            const bl: unknown = (chunk as { byteLength?: unknown }).byteLength;
            if (typeof bl === 'number') return bl;
            const ln: unknown = (chunk as { length?: unknown }).length;
            if (typeof ln === 'number') return ln;
          }
          return 1;
        },
      };

  let controller: WritableStreamDefaultController | undefined;
  let resolveBackpressure: (() => void) | null = null;
  let rejectBackpressure: ((reason?: unknown) => void) | null = null;
  let closedResolve: (() => void) | null = null;
  let closedReject: ((reason?: unknown) => void) | null = null;

  const onDrain = () => {
    resolveBackpressure?.();
  };

  let cleanup: () => void = noop;
  cleanup = finished(sink, (error?: Error | null) => {
    const failure = handleKnownInternalErrors(error);
    cleanup();
    if (typeof sink.removeListener === 'function') sink.removeListener('drain', onDrain);
    sink.on('error', noop);
    if (failure != null) {
      rejectBackpressure?.(failure);
      if (closedReject) {
        const rej = closedReject;
        closedResolve = null;
        closedReject = null;
        rej(failure);
      }
      try {
        controller?.error(failure);
      } catch {
        // ignore
      }
      controller = undefined;
      return;
    }
    if (closedResolve) {
      const res = closedResolve;
      closedResolve = null;
      closedReject = null;
      res();
      return;
    }
    resolveBackpressure?.();
    try {
      controller?.error(abortError());
    } catch {
      // ignore
    }
    controller = undefined;
  });

  sink.on('drain', onDrain);

  return new WritableStream(
    {
      start(c) {
        controller = c;
      },
      write(chunk) {
        let input = chunk;
        if (!objectMode && isAnyArrayBuffer(input)) input = new Uint8Array(input);
        const needBefore = sink.writableNeedDrain === true;
        if (!sink.write(input) || needBefore) {
          let p = new Promise<void>((resolve, reject) => {
            resolveBackpressure = resolve;
            rejectBackpressure = reject;
          });
          if (controller === undefined) rejectBackpressure?.(abortError());
          else if (
            !sink.writableNeedDrain &&
            !callUtilBool('isDestroyed', sink) &&
            !callUtilBool('isErrored', sink)
          )
            resolveBackpressure?.();
          p = p.finally(() => {
            resolveBackpressure = null;
            rejectBackpressure = null;
          });
          return p;
        }
        return undefined;
      },
      abort(reason) {
        destroyStream(sink, reason);
      },
      close() {
        if (closedResolve === null && !isWritableEnded(sink)) {
          const p = new Promise<void>((resolve, reject) => {
            closedResolve = resolve;
            closedReject = reject;
          });
          sink.end();
          return p;
        }
        controller = undefined;
        return Promise.resolve();
      },
    },
    strategy,
  );
}

function writableFromWeb(writableStream: unknown, options: unknown = {}): Writable {
  if (!(writableStream instanceof WritableStream))
    throw invalidArgType('writableStream', 'WritableStream', writableStream);
  validateObject(options, 'options');
  const { highWaterMark, decodeStrings = true, objectMode = false, signal } = options;
  if (typeof objectMode !== 'boolean')
    throw invalidArgType('options.objectMode', 'boolean', objectMode);
  if (typeof decodeStrings !== 'boolean')
    throw invalidArgType('options.decodeStrings', 'boolean', decodeStrings);
  validateSignal(signal, 'signal');
  if (writableStream.locked) throw invalidState('Invalid state: WritableStream is locked');
  const writer = writableStream.getWriter();
  let closed = false;
  let closedError: { value: unknown } | undefined;
  let writable: Writable;
  try {
    writable = new Writable({
      objectMode,
      decodeStrings,
      highWaterMark: highWaterMark as number | undefined,
      writev(chunks, callback) {
        const run = async () => {
          for (const item of chunks) await writer.write(item.chunk);
        };
        run().then(
          () => invokeCallbackSafely(callback, undefined, writable),
          (error: unknown) => invokeCallbackSafely(callback, normalizeFailure(error), writable),
        );
      },
      write(chunk, _encoding, callback) {
        writer.write(chunk).then(
          () => invokeCallbackSafely(callback, undefined, writable),
          (error: unknown) => invokeCallbackSafely(callback, normalizeFailure(error), writable),
        );
      },
      final(callback) {
        const done = (err?: unknown) => invokeCallbackSafely(callback, err, writable);
        if (!closed) {
          writer.close().then(
            () => done(),
            (error: unknown) => done(normalizeFailure(error)),
          );
        } else if (closedError) {
          done(closedError.value);
        } else if (!writable.destroyed) {
          done(prematureClose());
        }
      },
      destroy(error, callback) {
        const done = () => invokeCallbackSafely(callback, error);
        if (!closed) {
          if (error != null) writer.abort(error).then(done, done);
          else writer.close().then(done, done);
          return;
        }
        done();
      },
    });
  } catch (err) {
    try {
      writer.releaseLock();
    } catch {
      // Fall through to rethrow.
    }
    throw err;
  }
  writer.closed.then(
    () => {
      closed = true;
      if (!isWritableEnded(writable)) destroyStream(writable, prematureClose());
    },
    (error: unknown) => {
      closed = true;
      const normalized = normalizeFailure(error);
      closedError = { value: normalized };
      destroyStream(writable, normalized);
    },
  );
  wireAbortSignal(signal, 'signal', writable);
  return writable;
}

function duplexToWeb(
  duplex: unknown,
  options: unknown = {},
): { writable: WritableStream; readable: ReadableStream } {
  if (
    !record(duplex) ||
    typeof duplex._writableState !== 'object' ||
    duplex._writableState === null ||
    typeof duplex._readableState !== 'object' ||
    duplex._readableState === null
  ) {
    throw invalidArgType('duplex', 'stream.Duplex', duplex);
  }
  validateObject(options, 'options');
  const rType = options.readableType ?? options.type;
  if (rType !== undefined && rType !== 'bytes')
    throw invalidArgValue('options.type', rType, "must be one of: 'bytes', undefined");
  const makeClosedReadable = () => {
    const rs = rType === 'bytes' ? new ReadableStream({ type: 'bytes' }) : new ReadableStream();
    void rs.cancel();
    return rs;
  };
  if (callUtilBool('isDestroyed', duplex)) {
    const writable = new WritableStream();
    void writable.close();
    return { readable: makeClosedReadable(), writable };
  }
  let writable: WritableStream;
  if (callUtilBool('isWritable', duplex)) writable = writableToWeb(duplex);
  else {
    writable = new WritableStream();
    void writable.close();
  }
  const readable = callUtilBool('isReadable', duplex)
    ? readableToWeb(duplex, { type: rType })
    : makeClosedReadable();
  return { writable, readable };
}

function duplexFromWeb(pair: unknown = {}, options: unknown = {}): Duplex {
  validateObject(pair, 'pair');
  const { readable: readableStream, writable: writableStream } = pair;
  if (!(readableStream instanceof ReadableStream))
    throw invalidArgType('pair.readable', 'ReadableStream', readableStream);
  if (!(writableStream instanceof WritableStream))
    throw invalidArgType('pair.writable', 'WritableStream', writableStream);
  validateObject(options, 'options');
  const {
    allowHalfOpen = false,
    objectMode = false,
    encoding,
    decodeStrings = true,
    highWaterMark,
    signal,
  } = options;
  if (typeof objectMode !== 'boolean')
    throw invalidArgType('options.objectMode', 'boolean', objectMode);
  if (typeof decodeStrings !== 'boolean')
    throw invalidArgType('options.decodeStrings', 'boolean', decodeStrings);
  if (encoding !== undefined && (typeof encoding !== 'string' || !Buffer.isEncoding(encoding)))
    throw invalidArgValue('options.encoding', encoding);
  validateSignal(signal, 'signal');
  if (writableStream.locked) throw invalidState('Invalid state: WritableStream is locked');
  if (readableStream.locked) throw invalidState('Invalid state: ReadableStream is locked');

  const writer = writableStream.getWriter();
  const reader = readableStream.getReader();
  let readableClosed = false;
  let writableClosed = false;
  let closedError: { value: unknown } | undefined;

  let duplex: Duplex;
  try {
    duplex = new Duplex({
      allowHalfOpen: Boolean(allowHalfOpen),
      objectMode,
      decodeStrings,
      highWaterMark: highWaterMark as number | undefined,
      encoding: encoding as BufferEncoding | undefined,
      read() {
        reader.read().then(
          (chunk) => {
            if (duplex.destroyed) return;
            try {
              if (chunk.done) duplex.push(null);
              else duplex.push(chunk.value);
            } catch (err) {
              queueMicrotask(() => {
                if (!duplex.destroyed) destroyStream(duplex, normalizeFailure(err));
                else throw err;
              });
            }
          },
          (error: unknown) => destroyStream(duplex, normalizeFailure(error)),
        );
      },
      writev(chunks, callback) {
        const run = async () => {
          for (const item of chunks) await writer.write(item.chunk);
        };
        run().then(
          () => invokeCallbackSafely(callback, undefined, duplex),
          (error: unknown) => invokeCallbackSafely(callback, normalizeFailure(error), duplex),
        );
      },
      write(chunk, _enc, callback) {
        writer.write(chunk).then(
          () => invokeCallbackSafely(callback, undefined, duplex),
          (error: unknown) => invokeCallbackSafely(callback, normalizeFailure(error), duplex),
        );
      },
      final(callback) {
        const done = (err?: unknown) => invokeCallbackSafely(callback, err, duplex);
        if (!writableClosed) {
          writer.close().then(
            () => done(),
            (error: unknown) => done(normalizeFailure(error)),
          );
        } else if (closedError) {
          done(closedError.value);
        } else if (!duplex.destroyed) {
          done(prematureClose());
        }
      },
      destroy(error, callback) {
        const done = () => invokeCallbackSafely(callback, error);
        const pending: Promise<unknown>[] = [];
        if (!writableClosed) pending.push(writer.abort(error));
        if (!readableClosed) pending.push(reader.cancel(error));
        if (pending.length > 0) {
          Promise.allSettled(pending).then(done);
          return;
        }
        done();
      },
    });
  } catch (err) {
    try {
      writer.releaseLock();
    } catch {}
    try {
      reader.releaseLock();
    } catch {}
    throw err;
  }

  writer.closed.then(
    () => {
      writableClosed = true;
      if (!isWritableEnded(duplex)) destroyStream(duplex, prematureClose());
    },
    (error: unknown) => {
      const normalized = normalizeFailure(error);
      closedError ??= { value: normalized };
      writableClosed = true;
      if (!readableClosed) reader.cancel(error).catch(noop);
      readableClosed = true;
      destroyStream(duplex, normalized);
    },
  );

  reader.closed.then(
    () => {
      readableClosed = true;
    },
    (error: unknown) => {
      const normalized = normalizeFailure(error);
      closedError ??= { value: normalized };
      readableClosed = true;
      if (!writableClosed) writer.abort(error).catch(noop);
      writableClosed = true;
      destroyStream(duplex, normalized);
    },
  );

  wireAbortSignal(signal, 'signal', duplex);
  return duplex;
}

async function writableAsyncDispose(
  this: Writable & { destroyed?: boolean; writableFinished?: boolean },
): Promise<void> {
  if (!this.destroyed) {
    const error = this.writableFinished ? null : abortError();
    this.destroy(error ?? undefined);
  }
  await new Promise<void>((resolve, reject) => {
    finished(this, (err?: Error | null) => {
      if (err && err.name !== 'AbortError') reject(err);
      else resolve();
    });
  });
}

// Re-export typing guard suppression.
void (noop as AnyFn);

/**
 * Installs Node's Web <-> Node stream adapters on Readable, Writable, and Duplex,
 * installs ReadableStream.from on globalThis.ReadableStream, and defines
 * Writable.prototype[Symbol.asyncDispose].
 */
export function installReadableWebAdapters(target: {
  Readable: typeof Readable;
  Writable: typeof Writable;
  Duplex: typeof Duplex;
}) {
  if (typeof globalThis.ReadableStream === 'function') {
    Object.defineProperty(globalThis.ReadableStream, 'from', {
      value: from,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  Object.assign(target.Readable, { toWeb: readableToWeb, fromWeb: readableFromWeb });
  Object.assign(target.Writable, { toWeb: writableToWeb, fromWeb: writableFromWeb });
  Object.assign(target.Duplex, { toWeb: duplexToWeb, fromWeb: duplexFromWeb });

  if (typeof Symbol.asyncDispose === 'symbol') {
    Object.defineProperty(target.Writable.prototype, Symbol.asyncDispose, {
      value: writableAsyncDispose,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
}
