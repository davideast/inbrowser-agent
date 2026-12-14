import { Buffer } from 'buffer';
import { Readable, finished } from 'readable-stream/lib/stream.js';
import {
  getFsOptions,
  invalidArgType,
  invalidArgValue,
  makeAbortError,
  outOfRange,
  validateBoolean,
  validateFunction,
  validateInteger,
  validatedPath,
  withNodeCode,
} from './arg-errors';
import { isFileHandle } from './file-handle';
import type { createFs } from './fs';
import { record } from './protocol';
import { resourceLimits } from './resource-policy';

type Done = (error?: Error | null) => void;
type FsLike = Record<string, unknown>;

const kFs = Symbol('kFs');
const kHandle = Symbol('kHandle');
const kIsPerformingIO = Symbol('kIsPerformingIO');
const kIoDone = Symbol('kIoDone');
const kUseDefaultOpen = Symbol('kUseDefaultOpen');
const kAbortCleanup = Symbol('kAbortCleanup');

export interface ReadStreamExtras {
  getFs?: () => FsLike;
  deprecate?: <F extends (...args: unknown[]) => unknown>(fn: F, msg: string, code: string) => F;
}

interface ReadStreamInstance extends Readable {
  fd: number | null;
  path?: string | Uint8Array;
  flags?: unknown;
  mode?: unknown;
  start: number | undefined;
  end: number;
  pos: number | undefined;
  bytesRead: number;
  autoClose: boolean;
  readonly pending: boolean;
  open(): void;
  close(cb?: unknown): void;
  _readableState: { autoDestroy: boolean; errored?: Error | null };
  [kFs]: FsLike;
  [kHandle]?: Record<string, unknown>;
  [kIsPerformingIO]: boolean;
  [kUseDefaultOpen]?: boolean;
  [kAbortCleanup]?: () => void;
}

export interface ReadStreamConstructor {
  new (path: unknown, options?: unknown): ReadStreamInstance;
  (path: unknown, options?: unknown): ReadStreamInstance;
  prototype: ReadStreamInstance;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function callFs(obj: FsLike, method: string, args: unknown[]): void {
  const fn = obj[method];
  if (typeof fn !== 'function')
    throw invalidArgType(`options.fs.${method}`, 'of type function', fn);
  Reflect.apply(fn, obj, args);
}

function fileHandleOps(handle: Record<string, unknown>): FsLike {
  return {
    open() {
      throw withNodeCode(
        new Error('The open() method is not implemented'),
        'ERR_METHOD_NOT_IMPLEMENTED',
      );
    },
    close(_fd: unknown, cb: Done) {
      const fn = handle.close;
      if (typeof fn !== 'function') {
        queueMicrotask(() => cb());
        return;
      }
      Promise.resolve()
        .then(() => Reflect.apply(fn, handle, []))
        .then(
          () => queueMicrotask(() => cb()),
          (err: unknown) => queueMicrotask(() => cb(asError(err))),
        );
    },
    read(
      _fd: unknown,
      buf: Buffer,
      offset: number,
      length: number,
      pos: number | null | undefined,
      cb: (err: Error | null, bytesRead: number, buffer: Buffer) => void,
    ) {
      const fn = handle.read;
      if (typeof fn !== 'function') {
        queueMicrotask(() => cb(invalidArgType('options.fs.read', 'of type function', fn), 0, buf));
        return;
      }
      Promise.resolve()
        .then(() => Reflect.apply(fn, handle, [buf, offset, length, pos]))
        .then(
          (res: unknown) => {
            const n = record(res) && typeof res.bytesRead === 'number' ? res.bytesRead : 0;
            queueMicrotask(() => cb(null, n, buf));
          },
          (err: unknown) => queueMicrotask(() => cb(asError(err), 0, buf)),
        );
    },
  };
}

function closeStream(stream: ReadStreamInstance, err: Error | null, cb: Done): void {
  if (stream.fd == null) {
    cb(err);
    return;
  }
  const fd = stream.fd;
  const fsObj = stream[kFs];
  if (typeof fsObj.close !== 'function') {
    stream.fd = null;
    cb(err);
    return;
  }
  let invoked = false;
  const onClose = (er?: unknown) => {
    if (invoked) return;
    invoked = true;
    stream.fd = null;
    cb(er ? asError(er) : err);
  };
  try {
    Reflect.apply(fsObj.close, fsObj, [fd, onClose]);
  } catch (closeErr) {
    stream.fd = null;
    if (invoked) throw closeErr;
    queueMicrotask(() => onClose(closeErr));
    return;
  }
  stream.fd = null;
}

function errorOrDestroy(stream: ReadStreamInstance, err: Error): void {
  if (stream.destroyed) return;
  const state = stream._readableState;
  if (state?.autoDestroy) {
    stream.destroy(err);
    return;
  }
  if (state && !state.errored) state.errored = err;
  stream.emit('error', err);
}

export function createReadStreamClass(
  fs: ReturnType<typeof createFs>,
  _retain: () => void,
  _release: () => void,
  extras?: ReadStreamExtras,
): ReadStreamConstructor {
  const resolveDefaultFs = (): FsLike => extras?.getFs?.() ?? (fs as unknown as FsLike);
  const noopOpen = function open() {};
  const openReadFs = extras?.deprecate
    ? extras.deprecate(noopOpen, 'ReadStream.prototype.open() is deprecated', 'DEP0135')
    : noopOpen;

  function ReadStream(this: unknown, targetPath: unknown, options?: unknown): unknown {
    if (!(this instanceof ReadStream)) return Reflect.construct(ReadStream, [targetPath, options]);
    const stream = this as ReadStreamInstance;

    const opts = getFsOptions(
      options && typeof options === 'object'
        ? { ...(options as Record<string, unknown>) }
        : options,
    );
    const encoding = opts.encoding;
    const signal = opts.signal as AbortSignal | undefined;

    const hwmLimit = resourceLimits().filesystem.readStreamHighWaterMarkBytes;
    const highWaterMark =
      opts.highWaterMark === undefined ? Math.min(64 * 1024, hwmLimit) : opts.highWaterMark;
    if (
      typeof highWaterMark !== 'number' ||
      !Number.isSafeInteger(highWaterMark) ||
      highWaterMark < 0
    ) {
      throw invalidArgValue('options.highWaterMark', highWaterMark);
    }
    if (highWaterMark > hwmLimit)
      throw outOfRange('options.highWaterMark', `<= ${hwmLimit}`, highWaterMark);

    const customFs: FsLike | undefined =
      opts.fs == null
        ? undefined
        : typeof opts.fs === 'object' || typeof opts.fs === 'function'
          ? (opts.fs as FsLike)
          : {};

    let onHandleAttached: (() => void) | undefined;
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
      stream.path = validatedPath(targetPath, 'path');
      stream.flags = opts.flags === undefined ? 'r' : opts.flags;
      stream.mode = opts.mode === undefined ? 0o666 : opts.mode;
    } else if (typeof opts.fd === 'number') {
      stream[kFs] = customFs ?? resolveDefaultFs();
      const rawFd = Object.is(opts.fd, -0) ? 0 : opts.fd;
      validateInteger(rawFd, 'fd', 0, 2147483647);
      stream.fd = rawFd;
    } else if (isFileHandle(opts.fd)) {
      if (customFs) {
        throw withNodeCode(
          new Error('The FileHandle with fs method is not implemented'),
          'ERR_METHOD_NOT_IMPLEMENTED',
        );
      }
      const handle = opts.fd as unknown as Record<string, unknown>;
      const hfd = handle.fd;
      validateInteger(hfd, 'fd', 0, 2147483647);
      stream[kHandle] = handle;
      stream[kFs] = fileHandleOps(handle);
      stream.fd = hfd as number;
      const onFn = handle.on;
      if (typeof onFn === 'function') {
        onHandleAttached = () => {
          Reflect.apply(onFn, handle, ['close', () => stream.close()]);
        };
      }
    } else {
      throw invalidArgType('options.fd', 'of type number or an instance of FileHandle', opts.fd);
    }

    const autoClose = opts.autoClose === undefined ? true : opts.autoClose;
    validateBoolean(autoClose, 'options.autoClose');
    const emitClose = opts.emitClose === undefined ? true : opts.emitClose;
    validateBoolean(emitClose, 'options.emitClose');

    validateFunction(stream[kFs].read, 'options.fs.read');
    if (autoClose) validateFunction(stream[kFs].close, 'options.fs.close');

    stream.start = undefined;
    stream.pos = undefined;
    stream.bytesRead = 0;
    stream[kIsPerformingIO] = false;

    if (opts.start !== undefined) {
      validateInteger(opts.start, 'start', 0, Number.MAX_SAFE_INTEGER);
      stream.start = Object.is(opts.start, -0) ? 0 : (opts.start as number);
      stream.pos = stream.start;
    }

    if (opts.end === undefined) {
      stream.end = Number.POSITIVE_INFINITY;
    } else if (opts.end === Number.POSITIVE_INFINITY) {
      stream.end = Number.POSITIVE_INFINITY;
    } else {
      validateInteger(opts.end, 'end', 0, Number.MAX_SAFE_INTEGER);
      stream.end = Object.is(opts.end, -0) ? 0 : (opts.end as number);
      if (stream.start !== undefined && stream.start > stream.end) {
        throw outOfRange('start', `<= "end" (here: ${stream.end})`, stream.start);
      }
    }

    if (encoding === 'buffer') {
      throw withNodeCode(new TypeError('Unknown encoding: buffer'), 'ERR_UNKNOWN_ENCODING');
    }

    Reflect.apply(Readable as unknown as (o: object) => void, stream, [
      { highWaterMark, autoDestroy: autoClose, emitClose },
    ]);

    // Lock whether open() was overridden in the creating turn since readable-stream
    // defers _construct via shim nextTick (macrotask), behind guest microtask ticks.
    queueMicrotask(() => {
      if (stream[kUseDefaultOpen] === undefined)
        stream[kUseDefaultOpen] = stream.open === openReadFs;
    });

    if (typeof encoding === 'string' && encoding.length > 0 && Buffer.isEncoding(encoding))
      stream.setEncoding(encoding);

    onHandleAttached?.();

    if (signal) {
      const onAbort = () => {
        stream.destroy(makeAbortError(signal.reason));
      };
      if (signal.aborted) {
        onAbort();
      } else if (typeof signal.addEventListener === 'function') {
        const cleanup = () => {
          if (typeof signal.removeEventListener === 'function')
            signal.removeEventListener('abort', onAbort);
          stream[kAbortCleanup] = undefined;
        };
        stream[kAbortCleanup] = cleanup;
        signal.addEventListener('abort', onAbort, { once: true });
        stream.once('close', cleanup);
      }
    }
    return undefined;
  }

  Object.setPrototypeOf(ReadStream.prototype, Readable.prototype);
  Object.setPrototypeOf(ReadStream, Readable);

  const proto: ThisType<ReadStreamInstance> & Record<string, unknown> = {
    open: openReadFs,
    _construct(callback: Done) {
      if (typeof this.fd === 'number') {
        callback();
        return;
      }
      const useDefault = this[kUseDefaultOpen] ?? this.open === openReadFs;
      this[kUseDefaultOpen] = useDefault;
      if (!useDefault) {
        const original = this.emit;
        const intercept = function (
          this: ReadStreamInstance,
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
        this.emit = intercept as ReadStreamInstance['emit'];
        this.open();
        return;
      }
      let invoked = false;
      const onOpen = (er: unknown, fd?: unknown) => {
        if (invoked) return;
        invoked = true;
        if (er) {
          callback(asError(er));
          return;
        }
        if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0) {
          callback(invalidArgType('fd', 'of type number', fd));
          return;
        }
        this.fd = fd;
        callback();
        this.emit('open', fd);
        this.emit('ready');
      };
      try {
        callFs(this[kFs], 'open', [this.path, this.flags, this.mode, onOpen]);
      } catch (error) {
        if (invoked) throw error;
        queueMicrotask(() => onOpen(error));
      }
    },
    _read(size: number) {
      const remaining =
        this.pos !== undefined ? this.end - this.pos + 1 : this.end - this.bytesRead + 1;
      const n = Math.min(remaining, size, resourceLimits().filesystem.descriptorReadBytes);
      if (n <= 0) {
        this.push(null);
        return;
      }
      if (this.fd === null) return;
      this[kIsPerformingIO] = true;
      const buf = Buffer.alloc(n);
      let invoked = false;
      const onRead = (er: unknown, bytesRead?: unknown, outBuf?: unknown) => {
        if (invoked) return;
        invoked = true;
        this[kIsPerformingIO] = false;
        if (this.destroyed) {
          const handle = this[kHandle];
          const closedHandle =
            er && handle && handle.fd === -1 && record(er) && er.code === 'EBADF';
          this.emit(kIoDone, closedHandle ? null : er ? asError(er) : null);
          return;
        }
        if (er) {
          errorOrDestroy(this, asError(er));
          return;
        }
        const count = bytesRead === undefined ? 0 : bytesRead;
        if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > n) {
          errorOrDestroy(this, outOfRange('bytesRead', `>= 0 && <= ${n}`, count));
          return;
        }
        if (count > 0) {
          if (this.pos !== undefined) this.pos += count;
          this.bytesRead += count;
          const src = Buffer.isBuffer(outBuf) && outBuf.length >= count ? outBuf : buf;
          this.push(count === src.length ? src : Buffer.from(src.subarray(0, count)));
        } else {
          this.push(null);
        }
      };
      try {
        callFs(this[kFs], 'read', [this.fd, buf, 0, n, this.pos ?? null, onRead]);
      } catch (error) {
        if (invoked) throw error;
        queueMicrotask(() => onRead(error));
      }
    },
    _destroy(err: Error | null, cb: Done) {
      this[kAbortCleanup]?.();
      if (this[kIsPerformingIO]) {
        this.once(kIoDone, (er: Error | null) => closeStream(this, err || er || null, cb));
      } else {
        closeStream(this, err, cb);
      }
    },
    close(cb?: unknown) {
      if (typeof cb === 'function') finished(this, cb as Done);
      this.destroy();
    },
  };

  Object.assign(ReadStream.prototype, proto);
  Object.defineProperty(ReadStream.prototype, 'autoClose', {
    configurable: true,
    get(this: ReadStreamInstance) {
      if (!this || typeof this !== 'object' || !(kFs in this))
        throw withNodeCode(
          new TypeError('Value of "this" must be of type ReadStream'),
          'ERR_INVALID_THIS',
        );
      return this._readableState.autoDestroy;
    },
    set(this: ReadStreamInstance, val: boolean) {
      if (!this || typeof this !== 'object' || !(kFs in this))
        throw withNodeCode(
          new TypeError('Value of "this" must be of type ReadStream'),
          'ERR_INVALID_THIS',
        );
      this._readableState.autoDestroy = val;
    },
  });
  Object.defineProperty(ReadStream.prototype, 'pending', {
    configurable: true,
    get(this: ReadStreamInstance) {
      return this.fd === null;
    },
  });
  Object.defineProperty(ReadStream, 'name', { value: 'ReadStream', configurable: true });

  return ReadStream as unknown as ReadStreamConstructor;
}
