import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import {
  getFsOptions,
  invalidArgType,
  invalidArgValue,
  makeAbortError,
  outOfRange,
  parseFileMode,
  validateBoolean,
  validateInteger,
  validatedPath,
} from './arg-errors';
import { ERRNO, decodeValidatedPath, nodeError } from './fs-errors';
import { fault, record } from './protocol';
import { resourceLimits } from './resource-policy';

type Filesystem = Record<string, (...args: unknown[]) => unknown>;

const WRITE_FILE_CHUNK = 512 * 1024;

export const kIsFileHandle = Symbol('kIsFileHandle');

function closedHandleError(syscall: string): Error {
  return Object.assign(new Error('file closed'), { code: 'EBADF', syscall });
}

function stringToFlags(flags: unknown, constants: Record<string, number>): number {
  if (typeof flags === 'number') {
    validateInteger(flags, 'flags', -2147483648, 2147483647);
    return Object.is(flags, -0) ? 0 : flags;
  }
  const O_RDONLY = constants.O_RDONLY ?? 0;
  const O_WRONLY = constants.O_WRONLY ?? 1;
  const O_RDWR = constants.O_RDWR ?? 2;
  const O_CREAT = constants.O_CREAT ?? 64;
  const O_EXCL = constants.O_EXCL ?? 128;
  const O_TRUNC = constants.O_TRUNC ?? 512;
  const O_APPEND = constants.O_APPEND ?? 1024;
  const O_SYNC = constants.O_SYNC ?? 0;
  if (flags == null) return O_RDONLY;
  switch (flags) {
    case 'r':
      return O_RDONLY;
    case 'rs':
    case 'sr':
      return O_RDONLY | O_SYNC;
    case 'r+':
      return O_RDWR;
    case 'rs+':
    case 'sr+':
      return O_RDWR | O_SYNC;
    case 'w':
      return O_TRUNC | O_CREAT | O_WRONLY;
    case 'wx':
    case 'xw':
      return O_TRUNC | O_CREAT | O_WRONLY | O_EXCL;
    case 'w+':
      return O_TRUNC | O_CREAT | O_RDWR;
    case 'wx+':
    case 'xw+':
      return O_TRUNC | O_CREAT | O_RDWR | O_EXCL;
    case 'a':
      return O_APPEND | O_CREAT | O_WRONLY;
    case 'ax':
    case 'xa':
      return O_APPEND | O_CREAT | O_WRONLY | O_EXCL;
    case 'as':
    case 'sa':
      return O_APPEND | O_CREAT | O_WRONLY | O_SYNC;
    case 'a+':
      return O_APPEND | O_CREAT | O_RDWR;
    case 'ax+':
    case 'xa+':
      return O_APPEND | O_CREAT | O_RDWR | O_EXCL;
    case 'as+':
    case 'sa+':
      return O_APPEND | O_CREAT | O_RDWR | O_SYNC;
    default:
      throw invalidArgValue('flags', flags);
  }
}

export function isCustomIterable(
  value: unknown,
): value is Iterable<unknown> | AsyncIterable<unknown> {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  if (ArrayBuffer.isView(value)) return false;
  const rec = value as Record<symbol, unknown>;
  return (
    typeof rec[Symbol.asyncIterator] === 'function' || typeof rec[Symbol.iterator] === 'function'
  );
}

export function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw makeAbortError(signal.reason);
}

function encodeString(data: string, encoding: unknown): Uint8Array {
  const enc = encoding || 'utf8';
  if (enc === 'buffer')
    throw Object.assign(new TypeError('Unknown encoding: buffer'), {
      code: 'ERR_UNKNOWN_ENCODING',
    });
  if (typeof enc !== 'string' || !Buffer.isEncoding(enc))
    throw invalidArgValue('encoding', enc, 'is invalid encoding');
  return Buffer.from(data, enc);
}

export function preparePromiseWriteData(
  data: unknown,
  encoding: unknown,
): Uint8Array | Iterable<unknown> | AsyncIterable<unknown> {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (isCustomIterable(data)) return data;
  if (typeof data !== 'string')
    throw invalidArgType(
      'data',
      'of type string or an instance of Buffer, TypedArray, or DataView',
      data,
    );
  return encodeString(data, encoding);
}

async function yieldTwice(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

export interface FileHandleLike {
  readonly fd: number;
  writeFile(data: unknown, options?: unknown): Promise<void>;
  readFile(options?: unknown): Promise<unknown>;
  sync(): Promise<void>;
  close(): Promise<void>;
  [kIsFileHandle]: true;
}

export function isFileHandle(value: unknown): value is FileHandleLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Record<symbol, unknown>)[kIsFileHandle] === true
  );
}

export interface OpenExtras {
  createReadStream?: (options: Record<string, unknown>) => unknown;
  createWriteStream?: (options: Record<string, unknown>) => unknown;
  emitWarning?: (message: string, type?: string, code?: string) => void;
}

/** Promise FileHandle around the process's unified kernel descriptor table. */
export function createOpen(
  fs: Filesystem,
  constants: Record<string, number> = {},
  _cwd: () => string = () => '/',
  worked: () => void = () => {},
  throughFile: (target: unknown) => boolean = () => false,
  extras?: OpenExtras,
) {
  class FileHandle extends EventEmitter {
    [kIsFileHandle] = true as const;
    #fd: number;
    #closing = false;
    #readableStreamLocked = false;
    #readableController: ReadableByteStreamController | undefined;
    #readableClosing = false;
    constructor(fd: number) {
      super();
      this.#fd = fd;
    }

    get fd() {
      return this.#fd;
    }

    async read(buffer?: unknown, offset?: unknown, length?: unknown, position?: unknown) {
      worked();
      if (this.#fd === -1) throw closedHandleError('read');
      let target: unknown = buffer;
      let targetOffset: unknown = offset;
      let targetLength: unknown = length;
      let targetPosition: unknown = position;
      if (!ArrayBuffer.isView(target)) {
        if (target !== undefined && target !== null) {
          if (Array.isArray(target) || typeof target !== 'object')
            throw invalidArgType('options', 'of type object', target);
        }
        const opts = (target ?? {}) as Record<string, unknown>;
        target = opts.buffer === undefined ? Buffer.alloc(16384) : opts.buffer;
        targetOffset = opts.offset === undefined ? 0 : opts.offset;
        if (!ArrayBuffer.isView(target))
          throw invalidArgType('buffer', 'an instance of Buffer, TypedArray, or DataView', target);
        targetLength =
          opts.length === undefined
            ? typeof targetOffset === 'number'
              ? target.byteLength - targetOffset
              : undefined
            : opts.length;
        targetPosition = opts.position === undefined ? null : opts.position;
      } else if (targetOffset !== null && typeof targetOffset === 'object') {
        const opts = targetOffset as Record<string, unknown>;
        targetOffset = opts.offset === undefined ? 0 : opts.offset;
        targetLength =
          opts.length === undefined
            ? typeof targetOffset === 'number'
              ? target.byteLength - targetOffset
              : undefined
            : opts.length;
        targetPosition = opts.position === undefined ? null : opts.position;
      }
      if (targetOffset == null) {
        targetOffset = 0;
      } else {
        validateInteger(targetOffset, 'offset', 0, Number.MAX_SAFE_INTEGER);
      }
      if (targetLength == null) targetLength = target.byteLength - (targetOffset as number);
      const bytesRead = fs.readSync(this.#fd, target, targetOffset, targetLength, targetPosition);
      return Object.setPrototypeOf({ bytesRead, buffer: target }, null);
    }

    async write(
      buffer: unknown,
      offsetOrOptions?: unknown,
      lengthOrEncoding?: unknown,
      position?: unknown,
    ) {
      worked();
      if (this.#fd === -1) throw closedHandleError('write');
      if (ArrayBuffer.isView(buffer)) {
        if (buffer.byteLength === 0)
          return Object.setPrototypeOf({ bytesWritten: 0, buffer }, null);
        let targetOffset: unknown = offsetOrOptions;
        let targetLength: unknown = lengthOrEncoding;
        let targetPosition: unknown = position;
        if (typeof targetOffset === 'object') {
          const opts = (targetOffset ?? {}) as Record<string, unknown>;
          targetOffset = opts.offset === undefined ? 0 : opts.offset;
          targetLength =
            opts.length === undefined
              ? typeof targetOffset === 'number'
                ? buffer.byteLength - targetOffset
                : undefined
              : opts.length;
          targetPosition = opts.position === undefined ? null : opts.position;
        }
        if (targetOffset == null) {
          targetOffset = 0;
        } else {
          validateInteger(targetOffset, 'offset', 0, Number.MAX_SAFE_INTEGER);
        }
        if (typeof targetLength !== 'number')
          targetLength = buffer.byteLength - (targetOffset as number);
        if (typeof targetPosition !== 'number' && typeof targetPosition !== 'bigint')
          targetPosition = null;
        if ((targetOffset as number) > buffer.byteLength)
          throw outOfRange('offset', `<= ${buffer.byteLength}`, targetOffset);
        const bytesWritten = fs.writeSync(
          this.#fd,
          buffer,
          targetOffset,
          targetLength,
          targetPosition,
        );
        return Object.setPrototypeOf({ bytesWritten, buffer }, null);
      }
      if (typeof buffer !== 'string') {
        throw invalidArgType(
          'buffer',
          'of type string or an instance of Buffer, TypedArray, or DataView',
          buffer,
        );
      }
      const bytesWritten = fs.writeSync(this.#fd, buffer, offsetOrOptions, lengthOrEncoding);
      return Object.setPrototypeOf({ bytesWritten, buffer }, null);
    }

    async #writeChunked(bytes: Uint8Array, signal: AbortSignal | undefined): Promise<void> {
      const writeLimit = resourceLimits().filesystem.descriptorWriteBytes;
      if (bytes.byteLength > writeLimit)
        throw fault('E2BIG', `Write exceeds ${writeLimit} byte limit`, {
          limit: writeLimit,
          actual: bytes.byteLength,
        });
      let offset = 0;
      while (offset < bytes.byteLength) {
        checkAborted(signal);
        if (this.#fd === -1) throw closedHandleError('write');
        const size = Math.min(WRITE_FILE_CHUNK, bytes.byteLength - offset);
        const written = fs.writeSync(this.#fd, bytes, offset, size, null);
        if (typeof written !== 'number' || written <= 0) throw fault('EIO', 'File write stalled');
        offset += written;
        if (offset < bytes.byteLength) await Promise.resolve();
      }
    }

    async writeFile(data: unknown, options?: unknown): Promise<void> {
      worked();
      if (this.#fd === -1) throw closedHandleError('writeFile');
      const opts = getFsOptions(options, {
        encoding: 'utf8',
        mode: 0o666,
        flag: 'w',
        flush: false,
      });
      const flush = opts.flush ?? false;
      validateBoolean(flush, 'options.flush');
      const prepared = preparePromiseWriteData(data, opts.encoding);
      const signal = opts.signal as AbortSignal | undefined;
      checkAborted(signal);
      if (signal) await yieldTwice();
      checkAborted(signal);
      if (prepared instanceof Uint8Array) {
        if (prepared.byteLength > 0) await this.#writeChunked(prepared, signal);
        return;
      }
      for await (const chunk of prepared as AsyncIterable<unknown>) {
        checkAborted(signal);
        let toWrite: Uint8Array;
        if (ArrayBuffer.isView(chunk)) {
          toWrite = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        } else if (typeof chunk === 'string') {
          toWrite = encodeString(chunk, opts.encoding);
        } else if (Array.isArray(chunk) || chunk instanceof ArrayBuffer) {
          toWrite = Buffer.from(chunk as number[]);
        } else {
          throw invalidArgType(
            'data',
            'of type string or an instance of Buffer, TypedArray, or DataView',
            chunk,
          );
        }
        if (toWrite.byteLength > 0) await this.#writeChunked(toWrite, signal);
        checkAborted(signal);
      }
    }

    async appendFile(data: unknown, options?: unknown): Promise<void> {
      return this.writeFile(data, options);
    }

    async chmod(mode: unknown): Promise<void> {
      worked();
      if (this.#fd === -1) throw closedHandleError('fchmod');
      fs.fchmodSync(this.#fd, mode);
    }

    async chown(uid: unknown, gid: unknown): Promise<void> {
      worked();
      if (this.#fd === -1) throw closedHandleError('fchown');
      fs.fchownSync(this.#fd, uid, gid);
    }

    async utimes(atime: unknown, mtime: unknown): Promise<void> {
      worked();
      if (this.#fd === -1) throw closedHandleError('futimes');
      fs.futimesSync(this.#fd, atime, mtime);
    }

    async sync(): Promise<void> {
      worked();
      if (this.#fd === -1) throw closedHandleError('fsync');
      fs.fsyncSync(this.#fd);
    }

    async datasync(): Promise<void> {
      worked();
      if (this.#fd === -1) throw closedHandleError('fdatasync');
      fs.fdatasyncSync(this.#fd);
    }

    async readFile(options?: unknown) {
      worked();
      if (this.#fd === -1) throw closedHandleError('read');
      const opts = getFsOptions(options, { flag: 'r' });
      const signal = opts.signal as AbortSignal | undefined;
      checkAborted(signal);
      if (signal) {
        await yieldTwice();
        checkAborted(signal);
        if (this.#fd === -1) throw closedHandleError('read');
      }
      return fs.readFileSync(
        this.#fd,
        typeof options === 'string' ? options : { encoding: opts.encoding },
      );
    }

    async stat(options?: unknown) {
      worked();
      if (this.#fd === -1) throw closedHandleError('fstat');
      return fs.fstatSync(this.#fd, options);
    }

    async truncate(len: unknown = 0): Promise<void> {
      worked();
      if (this.#fd === -1) throw closedHandleError('ftruncate');
      fs.ftruncateSync(this.#fd, len);
    }

    async readv(buffers: unknown, position?: unknown) {
      worked();
      if (this.#fd === -1) throw closedHandleError('readv');
      const bytesRead = fs.readvSync(this.#fd, buffers, position);
      if (typeof bytesRead !== 'number') throw fault('EPROTO', 'Invalid readv count');
      return Object.setPrototypeOf({ bytesRead, buffers }, null);
    }

    async writev(buffers: unknown, position?: unknown) {
      worked();
      if (this.#fd === -1) throw closedHandleError('writev');
      const bytesWritten = fs.writevSync(this.#fd, buffers, position);
      if (typeof bytesWritten !== 'number') throw fault('EPROTO', 'Invalid writev count');
      return Object.setPrototypeOf({ bytesWritten, buffers }, null);
    }

    async close() {
      worked();
      if (this.#fd === -1) return;
      this.#closing = true;
      const fd = this.#fd;
      // Invalidate before closing so a recycled descriptor cannot revive this handle.
      this.#fd = -1;
      const controller = this.#readableController;
      if (controller && !this.#readableClosing) {
        this.#readableClosing = true;
        try {
          controller.close();
          controller.byobRequest?.respond(0);
        } catch {
          // Stream may already be closed or errored.
        }
      }
      try {
        fs.closeSync(fd);
      } finally {
        this.emit('close');
      }
    }

    readableWebStream(options: unknown = {}) {
      if (options !== undefined && options !== null) {
        if (Array.isArray(options) || typeof options !== 'object') {
          throw invalidArgType('options', 'of type object', options);
        }
      }
      const opts = (options ?? {}) as Record<string, unknown>;
      const autoClose = opts.autoClose === undefined ? true : opts.autoClose;
      validateBoolean(autoClose, 'options.autoClose');
      if (opts.type !== undefined && opts.type !== 'bytes') {
        extras?.emitWarning?.(
          'A non-"bytes" options.type has no effect. A byte-oriented steam is always created.',
          'ExperimentalWarning',
        );
      }
      if (this.#fd === -1 || this.#closing || this.#readableStreamLocked) {
        throw Object.assign(
          new Error('The FileHandle is closed, closing, or already locked to a ReadableStream'),
          { code: 'ERR_INVALID_STATE' },
        );
      }
      this.#readableStreamLocked = true;
      const closeStream = (controller: ReadableByteStreamController) => {
        if (this.#readableClosing) return;
        this.#readableClosing = true;
        try {
          controller.close();
          controller.byobRequest?.respond(0);
        } catch {
          // Already closed.
        }
      };
      return new ReadableStream({
        type: 'bytes',
        autoAllocateChunkSize: 16384,
        start: (controller) => {
          this.#readableController = controller;
          if (this.#fd === -1 || this.#closing) closeStream(controller);
        },
        pull: (controller) => {
          worked();
          if (this.#fd === -1 || this.#closing) {
            closeStream(controller);
            return;
          }
          const byob = controller.byobRequest;
          const view = byob?.view
            ? new Uint8Array(
                byob.view.buffer,
                byob.view.byteOffset,
                Math.min(byob.view.byteLength, 16384),
              )
            : new Uint8Array(16384);
          let bytesRead: unknown;
          try {
            bytesRead = fs.readSync(this.#fd, view, 0, view.byteLength, null);
          } catch (err) {
            controller.error(err);
            if (autoClose) void this.close();
            return;
          }
          const count = typeof bytesRead === 'number' ? bytesRead : 0;
          if (count === 0) {
            closeStream(controller);
            if (autoClose) void this.close();
            return;
          }
          if (byob) {
            byob.respond(count);
          } else {
            controller.enqueue(view.subarray(0, count));
          }
        },
        cancel: async () => {
          this.#readableClosing = true;
          if (autoClose) await this.close();
        },
      });
    }

    createReadStream(options: unknown = undefined) {
      if (!extras?.createReadStream)
        throw Object.assign(new Error('The createReadStream() method is not implemented'), {
          code: 'ERR_METHOD_NOT_IMPLEMENTED',
        });
      const base =
        options !== null && typeof options === 'object' ? (options as Record<string, unknown>) : {};
      return extras.createReadStream({ ...base, fd: this });
    }

    createWriteStream(options: unknown = undefined) {
      if (!extras?.createWriteStream)
        throw Object.assign(new Error('The createWriteStream() method is not implemented'), {
          code: 'ERR_METHOD_NOT_IMPLEMENTED',
        });
      const base =
        options !== null && typeof options === 'object' ? (options as Record<string, unknown>) : {};
      return extras.createWriteStream({ ...base, fd: this });
    }

    async [Symbol.asyncDispose](): Promise<void> {
      await this.close();
    }
  }

  return async (target: unknown, flags: unknown = 'r', mode?: unknown) => {
    const validated = validatedPath(target, 'path');
    const flagsNumber = stringToFlags(flags, constants);
    const parsedMode = parseFileMode(mode, 'mode', 0o666);
    worked();
    const given = decodeValidatedPath(validated, 'open');
    if (given === '') throw nodeError('ENOENT', 'open', '');
    let fd: unknown;
    try {
      fd = fs.openSync(given, flagsNumber, parsedMode);
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      if (typeof code === 'string' && code in ERRNO) {
        const effective = code === 'ENOENT' && throughFile(given) ? 'ENOTDIR' : code;
        throw nodeError(effective, 'open', given);
      }
      throw error;
    }
    if (typeof fd !== 'number' || !Number.isSafeInteger(fd) || fd < 0)
      throw fault('EPROTO', 'Invalid opened descriptor');
    return new FileHandle(fd);
  };
}
