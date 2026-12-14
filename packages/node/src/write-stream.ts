import { Buffer } from 'buffer';
import { Writable } from 'readable-stream/lib/stream.js';
import {
  invalidArgType,
  validateBoolean,
  validateFunction,
  validateInteger,
  validatedPath,
  withNodeCode,
} from './arg-errors';
import { kIsFileHandle } from './file-handle';
import type { createFs } from './fs';
import { fault, record } from './protocol';
import { resourceLimits } from './resource-policy';

export const kFileHandle = kIsFileHandle;

function invalidArgValue(message: string): TypeError {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' });
}

function parseMode(mode: unknown): number {
  if (mode === undefined || mode === null) return 0o666;
  const value = typeof mode === 'string' && /^[0-7]+$/.test(mode) ? Number.parseInt(mode, 8) : mode;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw invalidArgValue('The write stream mode is invalid');
  return value;
}

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
}

function streamDestroyed(op: string): Error {
  return Object.assign(new Error(`Cannot call ${op} after a stream was destroyed`), {
    code: 'ERR_STREAM_DESTROYED',
  });
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

type Done = (error?: Error | null) => void;
type FsLike = Record<string, unknown>;

const kFs = Symbol('kFs');
const kHandle = Symbol('kHandle');
const kIsPerformingIO = Symbol('kIsPerformingIO');
const kIoDone = Symbol('kIoDone');
const kModeFailure = Symbol('kModeFailure');
const kUseDefaultOpen = Symbol('kUseDefaultOpen');

interface WriteStreamInstance extends Writable {
  fd: number | null;
  bytesWritten: number;
  path?: unknown;
  flags?: unknown;
  mode?: unknown;
  start: number | undefined;
  pos: number | undefined;
  autoClose: boolean;
  flush: boolean;
  open(): void;
  _writableState: { autoDestroy: boolean };
  [kFs]: FsLike;
  [kHandle]?: unknown;
  [kIsPerformingIO]: boolean;
  [kModeFailure]?: Error;
  [kUseDefaultOpen]?: boolean;
}

function callFs(ops: FsLike, name: string, args: unknown[]): void {
  const fn = ops[name];
  if (typeof fn !== 'function') throw invalidArgType(`options.fs.${name}`, 'of type function', fn);
  Reflect.apply(fn, ops, args);
}

function callPromise(target: object, name: string, args: unknown[]): Promise<unknown> {
  try {
    const fn: unknown = Reflect.get(target, name);
    if (typeof fn !== 'function')
      return Promise.reject(invalidArgType(name, 'of type function', fn));
    return Promise.resolve(Reflect.apply(fn, target, args));
  } catch (error) {
    return Promise.reject(error);
  }
}

function fileHandleOps(handle: object): FsLike {
  return {
    open(_p: unknown, _f: unknown, _m: unknown, _cb: unknown) {
      throw Object.assign(new Error('The open() method is not implemented'), {
        code: 'ERR_METHOD_NOT_IMPLEMENTED',
      });
    },
    close(_fd: unknown, cb: Done) {
      callPromise(handle, 'close', []).then(
        () => cb(),
        (err: unknown) => cb(asError(err)),
      );
    },
    fsync(_fd: unknown, cb: Done) {
      callPromise(handle, 'sync', []).then(
        () => cb(),
        (err: unknown) => cb(asError(err)),
      );
    },
    write(
      _fd: unknown,
      buf: unknown,
      off: unknown,
      len: unknown,
      pos: unknown,
      cb: (e: Error | null, n: number, b: unknown) => void,
    ) {
      callPromise(handle, 'write', [buf, off, len, pos]).then(
        (r) =>
          cb(
            null,
            record(r) && typeof r.bytesWritten === 'number' ? r.bytesWritten : 0,
            record(r) ? r.buffer : buf,
          ),
        (err: unknown) => cb(asError(err), 0, buf),
      );
    },
    writev(
      _fd: unknown,
      bufs: unknown,
      pos: unknown,
      cb: (e: Error | null, n: number, b: unknown) => void,
    ) {
      callPromise(handle, 'writev', [bufs, pos]).then(
        (r) =>
          cb(
            null,
            record(r) && typeof r.bytesWritten === 'number' ? r.bytesWritten : 0,
            record(r) ? r.buffers : bufs,
          ),
        (err: unknown) => cb(asError(err), 0, bufs),
      );
    },
  };
}

function fallbackAsyncFs(fs: ReturnType<typeof createFs>): FsLike {
  const wrap =
    (syncName: string, extra?: number) =>
    (...args: unknown[]) => {
      const cb = args.pop();
      if (typeof cb !== 'function') throw fault('EINVAL', 'Callback required');
      queueMicrotask(() => {
        let result: unknown;
        try {
          const fn = Reflect.get(fs, syncName);
          if (typeof fn !== 'function') throw fault('ENOSYS', `Missing ${syncName}`);
          result = Reflect.apply(fn, fs, args);
        } catch (error) {
          cb(asError(error));
          return;
        }
        if (extra !== undefined) cb(null, result, args[extra]);
        else cb(null, result);
      });
    };
  return {
    open: typeof fs.open === 'function' ? fs.open : wrap('openSync'),
    close: typeof fs.close === 'function' ? fs.close : wrap('closeSync'),
    write: typeof fs.write === 'function' ? fs.write : wrap('writeSync', 1),
    writev: typeof fs.writev === 'function' ? fs.writev : undefined,
    fsync: typeof fs.fsync === 'function' ? fs.fsync : undefined,
  };
}

export interface WriteStreamDeps {
  /** Lazy lookup of the exported `fs` module so runtime monkey-patching takes effect. */
  getFs?: () => FsLike;
  deprecate?: <F extends (...args: unknown[]) => unknown>(fn: F, msg: string, code: string) => F;
}

/**
 * Node's fs.WriteStream is a function constructor over Writable using `_construct`
 * for deferred open, callable without `new` or on a pre-allocated subclass `this`.
 * Liveness follows standard v4 construct/destroy microtask and process-shim-nextTick
 * edges (or custom fs async primitives), so an open unended stream does not pin the loop.
 */
export function createWriteStreamClass(
  fs: ReturnType<typeof createFs>,
  _retain: () => void,
  _release: () => void,
  deps?: WriteStreamDeps,
) {
  let cachedFallback: FsLike | undefined;
  const resolveDefaultFs = (): FsLike => {
    if (deps?.getFs) return deps.getFs();
    cachedFallback ??= fallbackAsyncFs(fs);
    return cachedFallback;
  };

  const noopOpen = function open() {};
  const openWriteFs = deps?.deprecate
    ? deps.deprecate(noopOpen, 'WriteStream.prototype.open() is deprecated', 'DEP0135')
    : noopOpen;

  function WriteStream(this: unknown, path: unknown, options?: unknown): unknown {
    if (!(this instanceof WriteStream)) return Reflect.construct(WriteStream, [path, options]);
    // Invariant: `this` inherits WriteStream.prototype and is initialized below.
    const stream = this as WriteStreamInstance;
    if (options == null || typeof options === 'function') options = {};
    else if (typeof options === 'string') options = { encoding: options };
    else if (typeof options !== 'object')
      throw invalidArgType('options', 'one of type string or Object', options);
    // Copy own/inherited enumerable non-dangerous properties (extra unknown keys ignored, per v24).
    const src = options as Record<string, unknown>;
    const opts: Record<string, unknown> = {};
    for (const key in src) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      opts[key] = src[key];
    }
    const encoding = opts.encoding;
    if (encoding != null && encoding !== 'buffer') {
      if (typeof encoding !== 'string' || !Buffer.isEncoding(encoding))
        throw invalidArgValue(
          `The argument 'encoding' is invalid encoding. Received ${String(encoding)}`,
        );
    }
    const signal = opts.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal))
      throw invalidArgType('options.signal', 'an instance of AbortSignal', signal);

    if (opts.fs != null && !record(opts.fs))
      throw invalidArgType('options.fs', 'of type Object', opts.fs);
    const customFs = record(opts.fs) ? (opts.fs as FsLike) : undefined;

    let abortOnHandleClose: (() => void) | undefined;
    if (opts.fd != null && opts.windowsHandle != null) {
      throw withNodeCode(
        new TypeError('Option "windowsHandle" cannot be used in combination with option "fd"'),
        'ERR_INCOMPATIBLE_OPTION_PAIR',
      );
    }
    if (opts.windowsHandle != null) {
      throw withNodeCode(
        new TypeError(
          'The feature windowsHandle is unavailable in the current Node.js build and platform',
        ),
        'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
      );
    }
    if (opts.fd == null) {
      stream.fd = null;
      stream[kFs] = customFs ?? resolveDefaultFs();
      validateFunction(stream[kFs].open, 'options.fs.open');
      stream.path = validatedPath(path, 'path');
      const flags = opts.flags === undefined ? 'w' : opts.flags;
      if (typeof flags !== 'string' && typeof flags !== 'number')
        throw invalidArgValue('The write stream flags are invalid');
      stream.flags = flags;
      const rawMode = opts.mode === undefined ? 0o666 : opts.mode;
      try {
        stream.mode = parseMode(rawMode);
      } catch (error) {
        stream.mode = rawMode;
        stream[kModeFailure] = asError(error);
      }
    } else if (typeof opts.fd === 'number') {
      stream[kFs] = customFs ?? resolveDefaultFs();
      validateInteger(opts.fd, 'fd', 0, 2147483647);
      stream.fd = opts.fd;
    } else if (record(opts.fd) && Reflect.get(opts.fd, kFileHandle) === true) {
      if (customFs)
        throw Object.assign(new Error('The FileHandle with fs method is not implemented'), {
          code: 'ERR_METHOD_NOT_IMPLEMENTED',
        });
      const hfd: unknown = Reflect.get(opts.fd, 'fd');
      validateInteger(hfd, 'fd', 0, 2147483647);
      stream[kHandle] = opts.fd;
      stream[kFs] = fileHandleOps(opts.fd);
      stream.fd = hfd as number;
      const onFn: unknown = Reflect.get(opts.fd, 'on');
      if (typeof onFn === 'function') {
        const handle = opts.fd;
        abortOnHandleClose = () => {
          Reflect.apply(onFn, handle, [
            'close',
            () => {
              const closeFn: unknown = Reflect.get(stream, 'close');
              if (typeof closeFn === 'function') Reflect.apply(closeFn, stream, []);
            },
          ]);
        };
      }
    } else {
      throw invalidArgType('options.fd', 'of type number or an instance of FileHandle', opts.fd);
    }

    const autoClose = opts.autoClose === undefined ? true : opts.autoClose;
    validateBoolean(autoClose, 'options.autoClose');
    const emitClose = opts.emitClose === undefined ? true : opts.emitClose;
    validateBoolean(emitClose, 'options.emitClose');

    if (!stream[kFs].write && !stream[kFs].writev)
      throw invalidArgType('options.fs.write', 'of type function', stream[kFs].write);
    if (stream[kFs].write) validateFunction(stream[kFs].write, 'options.fs.write');
    if (stream[kFs].writev) validateFunction(stream[kFs].writev, 'options.fs.writev');
    if (autoClose) validateFunction(stream[kFs].close, 'options.fs.close');

    if (opts.flush == null) {
      stream.flush = false;
    } else {
      validateBoolean(opts.flush, 'options.flush');
      validateFunction(stream[kFs].fsync, 'options.fs.fsync');
      stream.flush = opts.flush as boolean;
    }

    const highWaterMark = opts.highWaterMark ?? 64 * 1024;
    if (
      typeof highWaterMark !== 'number' ||
      !Number.isSafeInteger(highWaterMark) ||
      highWaterMark < 0
    )
      throw invalidArgValue('The write stream highWaterMark is invalid');

    stream.start = undefined;
    stream.pos = undefined;
    stream.bytesWritten = 0;
    stream[kIsPerformingIO] = false;
    if (opts.start !== undefined) {
      validateInteger(opts.start, 'start', 0, Number.MAX_SAFE_INTEGER);
      stream.start = opts.start as number;
      stream.pos = stream.start;
    }

    // Invariant: readable-stream's Writable function ctor initializes a `this`
    // inheriting Writable.prototype. Signal attached after so pre-aborted
    // destroy waits on kDestroy and cannot leak the fd opened by _construct.
    Reflect.apply(Writable as unknown as (o: object) => void, stream, [
      {
        highWaterMark,
        autoDestroy: autoClose,
        emitClose,
        decodeStrings: true,
      },
    ]);
    // Lock in whether open() was overridden in the creating turn: _construct
    // defers via shim nextTick (macrotask), which would otherwise be clobbered
    // by a later process.nextTick/microtask prototype patch for a different stream.
    queueMicrotask(() => {
      if (stream[kUseDefaultOpen] === undefined)
        stream[kUseDefaultOpen] = stream.open === openWriteFs;
    });
    if (!stream[kFs].writev)
      Object.defineProperty(stream, '_writev', { value: null, writable: true, configurable: true });
    if (encoding) stream.setDefaultEncoding(encoding as BufferEncoding);
    abortOnHandleClose?.();
    if (signal) {
      const onAbort = () => {
        stream.destroy(abortError(signal));
      };
      if (signal.aborted) onAbort();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        stream.once('close', () => signal.removeEventListener('abort', onAbort));
      }
    }
    return undefined;
  }

  function writeAll(
    stream: WriteStreamInstance,
    data: Uint8Array,
    offset: number,
    pos: number | undefined,
    cb: (er?: Error | null) => void,
    retries = 0,
  ) {
    const remaining = data.byteLength - offset;
    const limit = Math.max(1, resourceLimits().filesystem.descriptorWriteBytes);
    const len = Math.min(remaining, limit);
    const slice =
      offset === 0 && len === data.byteLength ? data : data.subarray(offset, offset + len);
    const at = pos === undefined ? null : pos;
    let invoked = false;
    const onDone = (er: unknown, bytesWritten?: unknown) => {
      if (invoked) return;
      invoked = true;
      let err = er ? asError(er) : null;
      let bw = bytesWritten;
      if (err && (err as { code?: unknown }).code === 'EAGAIN') {
        err = null;
        bw = 0;
      }
      if (stream.destroyed || err) {
        cb(err || streamDestroyed('write'));
        return;
      }
      if (typeof bw !== 'number' || !Number.isInteger(bw) || bw < 0 || bw > len) {
        cb(fault('EPROTO', 'Invalid stream write') as Error);
        return;
      }
      stream.bytesWritten += bw;
      const nextRetries = bw ? 0 : retries + 1;
      const nextOffset = offset + bw;
      const nextPos = pos === undefined ? undefined : pos + bw;
      if (nextOffset >= data.byteLength) cb();
      else if (nextRetries > 5) cb(fault('EIO', 'Stream write stalled') as Error);
      else writeAll(stream, data, nextOffset, nextPos, cb, nextRetries);
    };
    try {
      callFs(stream[kFs], 'write', [stream.fd, slice, 0, len, at, onDone]);
    } catch (error) {
      if (!invoked) queueMicrotask(() => onDone(error, 0));
    }
  }

  function finishWrite(stream: WriteStreamInstance, cb: Done, er?: Error | null) {
    stream[kIsPerformingIO] = false;
    if (stream.destroyed) {
      cb(er);
      stream.emit(kIoDone, er);
      return;
    }
    cb(er);
  }

  function doClose(stream: WriteStreamInstance, err: Error | null, cb: Done) {
    if (stream.fd == null) {
      cb(err);
      return;
    }
    const fd = stream.fd;
    let invoked = false;
    const onDone = (er?: unknown) => {
      if (invoked) return;
      invoked = true;
      stream.fd = null;
      cb(er ? asError(er) : err);
    };
    try {
      callFs(stream[kFs], 'close', [fd, onDone]);
    } catch (error) {
      stream.fd = null;
      if (!invoked) queueMicrotask(() => onDone(error));
      return;
    }
    stream.fd = null;
  }

  function closeWithFlush(stream: WriteStreamInstance, err: Error | null, cb: Done) {
    if (stream.fd == null) {
      cb(err);
    } else if (stream.flush) {
      let invoked = false;
      const onDone = (flushErr?: unknown) => {
        if (invoked) return;
        invoked = true;
        doClose(stream, err || (flushErr ? asError(flushErr) : null), cb);
      };
      try {
        callFs(stream[kFs], 'fsync', [stream.fd, onDone]);
      } catch (error) {
        if (!invoked) queueMicrotask(() => onDone(error));
      }
    } else {
      doClose(stream, err, cb);
    }
  }

  const methods: ThisType<WriteStreamInstance> & Record<string, unknown> = {
    open: openWriteFs,
    _construct(callback: Done) {
      if (typeof this.fd === 'number') {
        callback();
        return;
      }
      const useDefault = this[kUseDefaultOpen] ?? this.open === openWriteFs;
      this[kUseDefaultOpen] = useDefault;
      if (!useDefault) {
        // Backwards-compat path for graceful-fs-style monkey-patched open():
        // learn success/failure from emitted events and consume that error.
        const original = this.emit;
        const intercept = function (
          this: WriteStreamInstance,
          event: string | symbol,
          ...args: unknown[]
        ) {
          if (event === 'open') {
            this.emit = original;
            callback();
            return Reflect.apply(original, this, [event, ...args]);
          }
          if (event === 'error') {
            this.emit = original;
            callback(asError(args[0]));
            return true;
          }
          return Reflect.apply(original, this, [event, ...args]);
        };
        // Invariant: intercept forwards other events unchanged to the original.
        this.emit = intercept as WriteStreamInstance['emit'];
        this.open();
        return;
      }
      const modeFailure = this[kModeFailure];
      if (modeFailure) {
        queueMicrotask(() => callback(modeFailure));
        return;
      }
      let invoked = false;
      const onOpen = (er: unknown, fd?: unknown) => {
        if (invoked) return;
        invoked = true;
        if (er) {
          const failure = asError(er);
          if (typeof (failure as { code?: unknown }).code === 'string' && !('syscall' in failure))
            Object.assign(failure, { syscall: 'open', path: this.path });
          callback(failure);
          return;
        }
        if (typeof fd !== 'number') {
          callback(fault('EPROTO', 'Invalid stream descriptor') as Error);
          return;
        }
        this.fd = fd;
        callback();
        this.emit('open', this.fd);
        this.emit('ready');
      };
      try {
        callFs(this[kFs], 'open', [this.path, this.flags, this.mode, onOpen]);
      } catch (error) {
        if (!invoked) queueMicrotask(() => onOpen(error));
      }
    },
    _write(chunk: Uint8Array, _encoding: string, cb: Done) {
      if (typeof this[kFs].write !== 'function') {
        Reflect.apply(methods._writev as (data: unknown[], done: Done) => void, this, [
          [{ chunk }],
          cb,
        ]);
        return;
      }
      this[kIsPerformingIO] = true;
      const pos = this.pos;
      if (this.pos !== undefined) this.pos += chunk.byteLength;
      writeAll(this, chunk, 0, pos, (er) => finishWrite(this, cb, er));
    },
    _writev(entries: { chunk: Uint8Array }[], cb: Done) {
      const limit = Math.max(1, resourceLimits().filesystem.descriptorWriteBytes);
      let size = 0;
      let anyOver = false;
      const chunks: Uint8Array[] = [];
      for (const entry of entries) {
        chunks.push(entry.chunk);
        size += entry.chunk.byteLength;
        if (entry.chunk.byteLength > limit) anyOver = true;
      }
      if (typeof this[kFs].writev !== 'function') {
        const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
        this[kIsPerformingIO] = true;
        const pos = this.pos;
        if (this.pos !== undefined) this.pos += size;
        writeAll(this, combined, 0, pos, (er) => finishWrite(this, cb, er));
        return;
      }
      // Split oversize elements to stay within descriptorWriteBytes syscall caps.
      let sendChunks = chunks;
      if (anyOver) {
        sendChunks = [];
        for (const c of chunks) {
          if (c.byteLength <= limit) sendChunks.push(c);
          else
            for (let o = 0; o < c.byteLength; o += limit)
              sendChunks.push(c.subarray(o, Math.min(c.byteLength, o + limit)));
        }
      }
      this[kIsPerformingIO] = true;
      const startPos = this.pos;
      if (this.pos !== undefined) this.pos += size;
      let curChunks = sendChunks;
      let curPos = startPos;
      let remaining = size;
      let retries = 0;
      const step = () => {
        let invoked = false;
        const onDone = (er: unknown, bytesWritten?: unknown) => {
          if (invoked) return;
          invoked = true;
          let err = er ? asError(er) : null;
          let bw = bytesWritten;
          if (err && (err as { code?: unknown }).code === 'EAGAIN') {
            err = null;
            bw = 0;
          }
          if (this.destroyed || err) {
            finishWrite(this, cb, err || streamDestroyed('writev'));
            return;
          }
          if (typeof bw !== 'number' || !Number.isInteger(bw) || bw < 0 || bw > remaining) {
            finishWrite(this, cb, fault('EPROTO', 'Invalid stream write') as Error);
            return;
          }
          this.bytesWritten += bw;
          retries = bw ? 0 : retries + 1;
          remaining -= bw;
          if (curPos !== undefined) curPos += bw;
          if (remaining === 0) {
            finishWrite(this, cb);
            return;
          }
          if (retries > 5) {
            finishWrite(this, cb, fault('EIO', 'Stream write stalled') as Error);
            return;
          }
          let skip = bw;
          let idx = 0;
          while (idx < curChunks.length && skip >= curChunks[idx]!.byteLength) {
            skip -= curChunks[idx]!.byteLength;
            idx++;
          }
          curChunks = curChunks.slice(idx);
          if (skip > 0 && curChunks.length > 0) curChunks[0] = curChunks[0]!.subarray(skip);
          step();
        };
        try {
          callFs(this[kFs], 'writev', [
            this.fd,
            curChunks,
            curPos === undefined ? undefined : curPos,
            onDone,
          ]);
        } catch (error) {
          if (!invoked) queueMicrotask(() => onDone(error, 0));
        }
      };
      step();
    },
    _destroy(error: Error | null, done: Done) {
      if (this[kIsPerformingIO]) {
        this.once(kIoDone, (er?: Error | null) => closeWithFlush(this, error || er || null, done));
      } else {
        closeWithFlush(this, error, done);
      }
    },
    close(callback?: Done) {
      if (callback) {
        if (this.closed) {
          queueMicrotask(() => callback());
          return;
        }
        this.on('close', callback);
      }
      if (!this.autoClose) {
        if (this.writableFinished && !this.destroyed) {
          queueMicrotask(() => {
            if (!this.destroyed) this.destroy();
          });
        } else {
          this.on('finish', this.destroy);
        }
      }
      this.end();
    },
    destroySoon() {
      this.end();
    },
  };
  Object.setPrototypeOf(WriteStream.prototype, Writable.prototype);
  Object.setPrototypeOf(WriteStream, Writable);
  for (const [name, value] of Object.entries(methods))
    Object.defineProperty(WriteStream.prototype, name, {
      value,
      writable: true,
      configurable: true,
    });
  Object.defineProperty(WriteStream.prototype, 'autoClose', {
    get(this: unknown) {
      if (!record(this) || !(kFs in this))
        throw Object.assign(new TypeError('Value of "this" must be of type WriteStream'), {
          code: 'ERR_INVALID_THIS',
        });
      const ws = (this as { _writableState?: { autoDestroy?: boolean } })._writableState;
      return ws ? Boolean(ws.autoDestroy) : false;
    },
    set(this: unknown, val: unknown) {
      if (!record(this) || !(kFs in this))
        throw Object.assign(new TypeError('Value of "this" must be of type WriteStream'), {
          code: 'ERR_INVALID_THIS',
        });
      const ws = (this as { _writableState?: { autoDestroy?: unknown } })._writableState;
      if (ws) ws.autoDestroy = val;
    },
    configurable: true,
  });
  Object.defineProperty(WriteStream.prototype, 'pending', {
    get(this: WriteStreamInstance) {
      return this.fd === null;
    },
    configurable: true,
  });
  // Invariant: WriteStream's prototype inherits Writable and supports `new` or bare calls.
  return WriteStream as unknown as new (
    path: unknown,
    options?: unknown,
  ) => WriteStreamInstance;
}
