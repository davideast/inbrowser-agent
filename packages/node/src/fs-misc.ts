// Smaller fs operations written over the primitives in fs.ts: mkdtemp, truncate,
// ftruncate, fsync, fdatasync, chown, lchown, fchown, link, readv, writev and openAsBlob. Every call
// goes through the kernel's syscalls and its owner-bit permission policy.
import { Buffer } from 'buffer';
import path from 'path-browserify';
import {
  invalidArgType,
  invalidArgValue,
  validateAbortSignal,
  validateInteger,
  validateObject,
  validatedPath,
} from './arg-errors';
import { ERRNO, nodeError } from './fs-errors';
import { record } from './protocol';
import { kCustomPromisifyArgsSymbol } from './util-promisify';

type Fs = Record<string, (...args: unknown[]) => unknown>;

const NAME_CHARACTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeValidated(value: string | Uint8Array, syscall: string): string {
  if (typeof value === 'string') return value;
  try {
    const view =
      typeof SharedArrayBuffer === 'function' && value.buffer instanceof SharedArrayBuffer
        ? Uint8Array.from(value)
        : value;
    return utf8Fatal.decode(view);
  } catch {
    throw nodeError('EILSEQ', syscall);
  }
}

/** The `encoding` of Node's getOptions for calls that return a path. */
function pathEncoding(options: unknown): string {
  if (options == null || typeof options === 'function') return 'utf8';
  let encoding: unknown;
  if (typeof options === 'string') encoding = options;
  else if (typeof options === 'object') {
    const opts = options as { encoding?: unknown; signal?: unknown };
    encoding = opts.encoding;
    if (
      encoding !== 'buffer' &&
      encoding &&
      !(typeof encoding === 'string' && Buffer.isEncoding(encoding))
    )
      throw invalidArgValue('encoding', encoding, 'is invalid encoding');
    if (opts.signal !== undefined) validateAbortSignal(opts.signal, 'options.signal');
    return typeof encoding === 'string' && encoding.length > 0 ? encoding : 'utf8';
  } else throw invalidArgType('options', 'of type string or an instance of Object', options);
  if (
    encoding !== 'buffer' &&
    encoding &&
    !(typeof encoding === 'string' && Buffer.isEncoding(encoding))
  )
    throw invalidArgValue('encoding', encoding, 'is invalid encoding');
  return typeof encoding === 'string' && encoding.length > 0 ? encoding : 'utf8';
}

export function createMisc(
  fs: Fs,
  /** True when a proper ancestor of the path is a non-directory (ENOTDIR, not ENOENT). */
  throughFile: (target: unknown) => boolean,
  cwd: () => string,
  /** Told when a callback or promise operation starts: Node counts it as loop work. */
  worked: () => void,
  emitWarning?: (message: string, type?: string, code?: string) => void,
) {
  let nonPortableTemplateWarned = false;
  const randomName = () => {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
    return Array.from(bytes, (byte) => NAME_CHARACTERS[byte % NAME_CHARACTERS.length]).join('');
  };

  // mkdtemp(3): the prefix plus six random characters, created with mode 0700.
  // The asynchronous forms report the name that failed (libuv rewrites the template); the
  // synchronous form reports the template.
  const createTemporaryRaw = (prefix: string, reveal: boolean): string => {
    const template = prefix + 'XXXXXX';
    for (let attempt = 0; attempt < 256; attempt++) {
      const name = prefix + randomName();
      try {
        fs.mkdirSync(name, 0o700);
      } catch (error) {
        const code = record(error) ? error.code : undefined;
        if (code === 'EEXIST') continue;
        if (typeof code === 'string' && code in ERRNO)
          throw nodeError(
            code === 'ENOENT' && throughFile(name) ? 'ENOTDIR' : code,
            'mkdtemp',
            reveal ? name : template,
          );
        throw error;
      }
      return name;
    }
    throw nodeError('EEXIST', 'mkdtemp', template);
  };
  const encodeTemporaryName = (name: string, encoding: string): string | Buffer => {
    if (encoding === 'buffer') return Buffer.from(name);
    return encoding === 'utf8' || encoding === 'utf-8'
      ? name
      : Buffer.from(name).toString(encoding as BufferEncoding);
  };
  const makeTemporary = (prefix: string, encoding: string, reveal: boolean) =>
    encodeTemporaryName(createTemporaryRaw(prefix, reveal), encoding);
  const prepare = (prefix: unknown, options: unknown) => {
    const encoding = pathEncoding(options);
    const base = decodeValidated(validatedPath(prefix, 'prefix'), 'mkdtemp');
    if (!nonPortableTemplateWarned && base.endsWith('X') && emitWarning) {
      nonPortableTemplateWarned = true;
      emitWarning(
        'mkdtemp() templates ending with X are not portable. For details see: https://nodejs.org/api/fs.html',
      );
    }
    return { base, encoding };
  };
  const prepareDisposable = (prefix: unknown, options: unknown) => {
    const prepared = prepare(prefix, options);
    if (prepared.encoding === 'buffer') {
      throw invalidArgType('paths[1]', 'of type string', Buffer.from(prepared.base));
    }
    return prepared;
  };

  function mkdtempSync(prefix: unknown, options?: unknown): string | Buffer {
    const { base, encoding } = prepare(prefix, options);
    return makeTemporary(base, encoding, false);
  }

  function mkdtempDisposableSync(prefix: unknown, options?: unknown) {
    const { base, encoding } = prepareDisposable(prefix, options);
    const rawName = createTemporaryRaw(base, false);
    const created = encodeTemporaryName(rawName, encoding) as string;
    const resolved =
      typeof fs.realpathSync === 'function'
        ? (fs.realpathSync(rawName) as string)
        : path.resolve(cwd(), rawName);
    const cleanup = () => {
      fs.rmSync(resolved, { recursive: true, force: true });
    };
    return {
      path: created,
      remove() {
        cleanup();
      },
      [Symbol.dispose]() {
        cleanup();
      },
    };
  }

  async function mkdtempDisposablePromise(prefix: unknown, options?: unknown) {
    const { base, encoding } = prepareDisposable(prefix, options);
    worked();
    const rawName = createTemporaryRaw(base, true);
    const created = encodeTemporaryName(rawName, encoding) as string;
    const resolved =
      typeof fs.realpathSync === 'function'
        ? (fs.realpathSync(rawName) as string)
        : path.resolve(cwd(), rawName);
    const cleanup = () => {
      worked();
      fs.rmSync(resolved, { recursive: true, force: true });
    };
    return Object.assign(Object.create(null) as Record<PropertyKey, unknown>, {
      path: created,
      async remove() {
        cleanup();
      },
      async [Symbol.asyncDispose]() {
        cleanup();
      },
    });
  }

  function mkdtemp(prefix: unknown, options?: unknown, callback?: unknown): void {
    if (typeof options === 'function') {
      callback = options;
      options = undefined;
    }
    if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
    const done = callback as (error: unknown, value?: unknown) => void;
    const { base, encoding } = prepare(prefix, options);
    worked();
    queueMicrotask(() => {
      let created: string | Buffer;
      try {
        created = makeTemporary(base, encoding, true);
      } catch (error) {
        done(error);
        return;
      }
      done(null, created);
    });
  }

  async function mkdtempPromise(prefix: unknown, options?: unknown): Promise<string | Buffer> {
    const { base, encoding } = prepare(prefix, options);
    worked();
    return makeTemporary(base, encoding, true);
  }

  // ---- truncate and ftruncate ---------------------------------------------------

  // The kernel's descriptor truncation, captured before this module replaces the name.
  const rawFtruncate = fs.ftruncateSync;

  /** Node's getValidatedFd. */
  const validatedFd = (fd: unknown): number => {
    if (Object.is(fd, -0)) return 0;
    validateInteger(fd, 'fd', 0, 2147483647);
    return fd as number;
  };
  /** The length of ftruncate: an integer, negative lengths becoming zero. */
  const truncationLength = (len: unknown): number => {
    validateInteger(len, 'len', Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    return Math.max(0, len as number);
  };
  const truncateDescriptor = (fd: number, len: number) => {
    // The kernel enforces descriptorWriteBytes against growth delta and maxTotalBytes
    // against absolute size, so shrinking or no-op truncates on large files succeed.
    try {
      rawFtruncate(fd, len);
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      if (typeof code === 'string' && code in ERRNO) throw nodeError(code, 'ftruncate');
      throw error;
    }
  };

  function ftruncateSync(fd: unknown, len: unknown = 0): void {
    const descriptor = validatedFd(fd);
    truncateDescriptor(descriptor, truncationLength(len));
  }

  function ftruncate(fd: unknown, len: unknown = 0, callback?: unknown): void {
    if (typeof len === 'function') {
      callback = len;
      len = 0;
    }
    const descriptor = validatedFd(fd);
    const length = truncationLength(len);
    if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
    const done = callback as (error: unknown) => void;
    worked();
    queueMicrotask(() => {
      try {
        truncateDescriptor(descriptor, length);
      } catch (error) {
        done(error);
        return;
      }
      done(null);
    });
  }

  // Opens `target` for reading and writing, truncates it, and closes it, reporting an
  // open failure as Node does (syscall open, the path as given).
  const truncatePath = (target: string | Uint8Array, len: unknown) => {
    const given = String(Buffer.from(target));
    let fd: unknown;
    try {
      fd = fs.openSync(given, 'r+');
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      if (typeof code === 'string' && code in ERRNO)
        throw nodeError(code === 'ENOENT' && throughFile(given) ? 'ENOTDIR' : code, 'open', given);
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd) as { mode: number };
      if ((stat.mode & 0o170000) === 0o040000) throw nodeError('EISDIR', 'open', given);
      truncateDescriptor(validatedFd(fd), truncationLength(len));
    } finally {
      fs.closeSync(fd);
    }
  };

  function truncateSync(target: unknown, len?: unknown): void {
    // Truncating by descriptor number is deprecated in Node (DEP0081) and still works.
    if (typeof target === 'number') {
      ftruncateSync(target, len);
      return;
    }
    if (len === undefined) len = 0;
    truncatePath(validatedPath(target, 'path'), len);
  }

  function truncate(target: unknown, len?: unknown, callback?: unknown): void {
    if (typeof target === 'number') {
      ftruncate(target, len as unknown, callback);
      return;
    }
    if (typeof len === 'function') {
      callback = len;
      len = 0;
    } else if (len === undefined) {
      len = 0;
    }
    // The callback form checks the length before it opens anything.
    truncationLength(len);
    if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
    const done = callback as (error: unknown) => void;
    const location = validatedPath(target, 'path');
    worked();
    queueMicrotask(() => {
      try {
        truncatePath(location, len);
      } catch (error) {
        done(error);
        return;
      }
      done(null);
    });
  }

  async function truncatePromise(target: unknown, len: unknown = 0): Promise<void> {
    worked();
    truncatePath(validatedPath(target, 'path'), len);
  }

  // ---- fsync and fdatasync ------------------------------------------------------

  // The filesystem is memory-resident: a write is as durable as it will get when it
  // returns, so there is nothing to flush. The call still checks the descriptor.
  const flushOperation = (syscall: string) => {
    function flushSync(fd: unknown): void {
      const descriptor = validatedFd(fd);
      try {
        fs.fstatSync(descriptor);
      } catch (error) {
        const code = record(error) ? error.code : undefined;
        if (code === 'EBADF') throw nodeError('EBADF', syscall);
        throw error;
      }
    }
    function flush(fd: unknown, callback?: unknown): void {
      const descriptor = validatedFd(fd);
      if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
      const done = callback as (error: unknown) => void;
      worked();
      queueMicrotask(() => {
        try {
          flushSync(descriptor);
        } catch (error) {
          done(error);
          return;
        }
        done(null);
      });
    }
    return { flushSync, flush };
  };
  const fsyncForms = flushOperation('fsync');
  const fdatasyncForms = flushOperation('fdatasync');

  // ---- chown, lchown and fchown -------------------------------------------------

  // The virtual filesystem has a single owner and every process acts as that owner, so
  // keeping the owner (-1, or the current id) is the only change that can be made, as
  // for an unprivileged Node process; giving a file away is EPERM.
  const MAX_ID = 4294967295;
  const validatedOwner = (uid: unknown, gid: unknown) => {
    validateInteger(uid, 'uid', -1, MAX_ID);
    validateInteger(gid, 'gid', -1, MAX_ID);
    return [uid as number, gid as number] as const;
  };
  // -1 and its unsigned form mean "leave unchanged".
  const changes = (wanted: number, current: unknown) =>
    wanted !== -1 && wanted !== MAX_ID && wanted !== current;
  const refuse = (
    syscall: string,
    target: string | undefined,
    owner: readonly [number, number],
    stat: unknown,
  ) => {
    const current = record(stat) ? stat : {};
    if (changes(owner[0], current.uid) || changes(owner[1], current.gid))
      throw nodeError('EPERM', syscall, target);
  };
  const ownerOfPath = (syscall: string, follow: boolean, given: string) => {
    try {
      return fs[follow ? 'statSync' : 'lstatSync'](given);
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      if (typeof code === 'string' && code in ERRNO)
        throw nodeError(code === 'ENOENT' && throughFile(given) ? 'ENOTDIR' : code, syscall, given);
      throw error;
    }
  };
  const ownerOfDescriptor = (syscall: string, fd: number) => {
    try {
      return fs.fstatSync(fd);
    } catch (error) {
      if (record(error) && error.code === 'EBADF') throw nodeError('EBADF', syscall);
      throw error;
    }
  };

  const pathOwnerForms = (syscall: 'chown' | 'lchown') => {
    const follow = syscall === 'chown';
    const change = (location: string | Uint8Array, owner: readonly [number, number]) => {
      const given = String(Buffer.from(location));
      refuse(syscall, given, owner, ownerOfPath(syscall, follow, given));
    };
    const sync = (target: unknown, uid: unknown, gid: unknown): void => {
      const location = validatedPath(target, 'path');
      change(location, validatedOwner(uid, gid));
    };
    const callback = (target: unknown, uid: unknown, gid: unknown, done?: unknown): void => {
      if (typeof done !== 'function') throw invalidArgType('cb', 'of type function', done);
      const location = validatedPath(target, 'path');
      const owner = validatedOwner(uid, gid);
      worked();
      queueMicrotask(() => {
        try {
          change(location, owner);
        } catch (error) {
          done(error);
          return;
        }
        done(null);
      });
    };
    const promise = async (target: unknown, uid: unknown, gid: unknown): Promise<void> => {
      const location = validatedPath(target, 'path');
      const owner = validatedOwner(uid, gid);
      worked();
      change(location, owner);
    };
    return { sync, callback, promise };
  };
  const chownForms = pathOwnerForms('chown');
  const lchownForms = pathOwnerForms('lchown');

  function fchownSync(fd: unknown, uid: unknown, gid: unknown): void {
    const descriptor = validatedFd(fd);
    const owner = validatedOwner(uid, gid);
    refuse('fchown', undefined, owner, ownerOfDescriptor('fchown', descriptor));
  }
  function fchown(fd: unknown, uid: unknown, gid: unknown, callback?: unknown): void {
    const descriptor = validatedFd(fd);
    const owner = validatedOwner(uid, gid);
    if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
    const done = callback as (error: unknown) => void;
    worked();
    queueMicrotask(() => {
      try {
        refuse('fchown', undefined, owner, ownerOfDescriptor('fchown', descriptor));
      } catch (error) {
        done(error);
        return;
      }
      done(null);
    });
  }

  // ---- link ------------------------------------------------------------------------

  // The kernel's hard-link syscall, captured before this module replaces the name.
  const rawLink = fs.linkSync;
  const makeLink = (existing: string | Uint8Array, created: string | Uint8Array) => {
    const from = String(Buffer.from(existing));
    const to = String(Buffer.from(created));
    try {
      // The empty path names nothing; resolving it would name the working directory.
      if (from === '' || to === '')
        throw Object.assign(new Error('empty path'), { code: 'ENOENT' });
      rawLink(from, to);
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      if (typeof code === 'string' && code in ERRNO) throw nodeError(code, 'link', from, to);
      throw error;
    }
  };
  const linkPaths = (existing: unknown, created: unknown) =>
    [validatedPath(existing, 'existingPath'), validatedPath(created, 'newPath')] as const;

  function linkSync(existing: unknown, created: unknown): void {
    makeLink(...linkPaths(existing, created));
  }
  function link(existing: unknown, created: unknown, callback?: unknown): void {
    if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
    const done = callback as (error: unknown) => void;
    const paths = linkPaths(existing, created);
    worked();
    queueMicrotask(() => {
      try {
        makeLink(...paths);
      } catch (error) {
        done(error);
        return;
      }
      done(null);
    });
  }
  async function linkPromise(existing: unknown, created: unknown): Promise<void> {
    const paths = linkPaths(existing, created);
    worked();
    makeLink(...paths);
  }

  // ---- readv and writev ----------------------------------------------------------

  const validatedBuffers = (buffers: unknown): ArrayBufferView[] => {
    if (!Array.isArray(buffers) || !buffers.every((entry) => ArrayBuffer.isView(entry)))
      throw invalidArgType('buffers', 'an ArrayBufferView[]', buffers);
    return buffers as ArrayBufferView[];
  };
  // One vector call as a run of positioned or sequential descriptor calls; a short read
  // ends it, as the kernel's single readv would.
  const vectored = (syscall: 'read' | 'write') => {
    const base = fs[syscall === 'read' ? 'readSync' : 'writeSync'];
    const nonblock = Reflect.get(fs, 'withNonblockStdin') as
      | (<T>(fn: () => T, skipEof?: boolean) => T)
      | undefined;
    const isAsyncStdin = Reflect.get(fs, 'isAsyncStdin') as ((fd: unknown) => boolean) | undefined;
    const run = (fd: number, buffers: ArrayBufferView[], position: unknown): number => {
      if (syscall === 'read' && buffers.length === 0) throw nodeError('EINVAL', 'read');
      let total = 0;
      let invoked = false;
      try {
        for (const view of buffers) {
          if (view.byteLength === 0 && invoked) continue;
          invoked = true;
          const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
          // Only a non-negative integer is a position; anything else means the cursor.
          const at =
            typeof position === 'number' && Number.isSafeInteger(position) && position >= 0
              ? position + total
              : null;
          let raw: unknown;
          try {
            raw =
              syscall === 'read' && total > 0 && nonblock
                ? nonblock(() => base(fd, bytes, 0, bytes.byteLength, at))
                : base(fd, bytes, 0, bytes.byteLength, at);
          } catch (error) {
            if (syscall === 'read' && total > 0 && record(error) && error.code === 'EAGAIN') break;
            throw error;
          }
          const count = Number(raw);
          total += count;
          if (count < bytes.byteLength) break;
        }
      } catch (error) {
        const code = record(error) ? error.code : undefined;
        if (typeof code === 'string' && code in ERRNO) throw nodeError(code, syscall);
        throw error;
      }
      return total;
    };
    function sync(fd: unknown, buffers: unknown, position?: unknown): number {
      const descriptor = validatedFd(fd);
      return run(descriptor, validatedBuffers(buffers), position);
    }
    function callback(fd: unknown, buffers: unknown, position?: unknown, done?: unknown): void {
      const descriptor = validatedFd(fd);
      const views = validatedBuffers(buffers);
      const completion = done || position;
      if (typeof completion !== 'function')
        throw invalidArgType('cb', 'of type function', completion);
      const finish = completion as (error: unknown, count: number, buffers: unknown) => void;
      if (
        syscall === 'read' &&
        typeof fs.read === 'function' &&
        typeof isAsyncStdin === 'function' &&
        isAsyncStdin(descriptor)
      ) {
        // Route through async stdin FIFO directly so a later readv cannot
        // steal kernel-buffered bytes ahead of an earlier pending async read.
        if (views.length === 0) {
          worked();
          queueMicrotask(() => finish(nodeError('EINVAL', 'read'), 0, buffers));
          return;
        }
        const at =
          typeof position === 'number' && Number.isSafeInteger(position) && position >= 0
            ? position
            : null;
        if (at !== null) {
          worked();
          queueMicrotask(() => finish(nodeError('ESPIPE', 'read'), 0, buffers));
          return;
        }
        const first = views.find((v) => v.byteLength > 0) ?? views[0]!;
        try {
          fs.read(descriptor, first, 0, first.byteLength, null, (err: unknown, n: unknown) => {
            if (err) {
              const code = record(err) ? err.code : undefined;
              finish(
                typeof code === 'string' && code in ERRNO ? nodeError(code, 'read') : err,
                0,
                buffers,
              );
            } else {
              finish(null, typeof n === 'number' ? n : 0, buffers);
            }
          });
        } catch (err) {
          worked();
          queueMicrotask(() => finish(err, 0, buffers));
        }
        return;
      }
      worked();
      queueMicrotask(() => {
        let count: number;
        try {
          count =
            syscall === 'read' && nonblock
              ? nonblock(() => run(descriptor, views, position), false)
              : run(descriptor, views, position);
        } catch (error) {
          const first =
            syscall === 'read' &&
            descriptor === 0 &&
            record(error) &&
            error.code === 'EAGAIN' &&
            typeof fs.read === 'function'
              ? views.find((v) => v.byteLength > 0)
              : undefined;
          if (first) {
            try {
              fs.read(descriptor, first, 0, first.byteLength, null, (err: unknown, n: unknown) => {
                if (err) finish(err, 0, buffers);
                else finish(null, typeof n === 'number' ? n : 0, buffers);
              });
              return;
            } catch (readErr) {
              finish(readErr, 0, buffers);
              return;
            }
          }
          finish(error, 0, buffers);
          return;
        }
        finish(null, count, buffers);
      });
    }
    return { sync, callback };
  };
  const readvForms = vectored('read');
  const writevForms = vectored('write');
  Object.defineProperty(readvForms.callback, kCustomPromisifyArgsSymbol, {
    value: ['bytesRead', 'buffers'],
    enumerable: false,
  });
  Object.defineProperty(writevForms.callback, kCustomPromisifyArgsSymbol, {
    value: ['bytesWritten', 'buffers'],
    enumerable: false,
  });

  // ---- openAsBlob ------------------------------------------------------------------

  // Node's blob is backed by the file and fails with NotReadableError if the file changes
  // later or names a directory. This runtime stats eagerly (propagating ENOENT/ENOTDIR
  // synchronously as Node 24's createBlobFromFilePath does) and snapshots regular files.
  function makeUnreadableBlob(type: string, size: number): Blob {
    const notReadable = () => new DOMException('The blob could not be read', 'NotReadableError');
    const blob = new Blob([], { type });
    Object.defineProperties(blob, {
      type: { value: type, configurable: true },
      size: { value: size, configurable: true },
      text: { value: () => Promise.reject(notReadable()), configurable: true },
      arrayBuffer: { value: () => Promise.reject(notReadable()), configurable: true },
      bytes: { value: () => Promise.reject(notReadable()), configurable: true },
      stream: {
        value: () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(notReadable());
            },
          }),
        configurable: true,
      },
      slice: {
        value: (start?: number, end?: number, contentType?: string) => {
          const toInt = (value: number) => {
            const num = Number(value);
            if (Number.isNaN(num) || num === 0) return 0;
            if (!Number.isFinite(num)) return num;
            return Math.trunc(num);
          };
          const s = start === undefined ? 0 : toInt(start);
          const relStart = s < 0 ? Math.max(size + s, 0) : Math.min(s, size);
          const e = end === undefined ? size : toInt(end);
          const relEnd = e < 0 ? Math.max(size + e, 0) : Math.min(e, size);
          const span = Math.max(relEnd - relStart, 0);
          const normalizedType = new Blob([], {
            type: contentType === undefined ? '' : String(contentType),
          }).type;
          return makeUnreadableBlob(normalizedType, span);
        },
        configurable: true,
      },
    });
    return blob;
  }

  function openAsBlob(target: unknown, options: unknown = {}): Promise<Blob> {
    validateObject(options, 'options');
    const type = (options as { type?: unknown }).type || '';
    if (typeof type !== 'string') throw invalidArgType('options.type', 'of type string', type);
    const given = String(Buffer.from(validatedPath(target, 'path')));
    const stat = ownerOfPath('stat', true, given);
    if (
      record(stat) &&
      typeof stat.isDirectory === 'function' &&
      (stat.isDirectory as () => boolean)()
    ) {
      const size = typeof stat.size === 'number' ? stat.size : 0;
      return Promise.resolve(makeUnreadableBlob(type, size));
    }
    let bytes: Uint8Array;
    try {
      bytes = fs.readFileSync(given) as Uint8Array;
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      if (typeof code === 'string' && code in ERRNO) throw nodeError(code, 'read', given);
      throw error;
    }
    const blob = new Blob([new Uint8Array(bytes)], { type });
    // The constructor lowercases the type; Node keeps the string it was given.
    Object.defineProperty(blob, 'type', { value: type, configurable: true });
    return Promise.resolve(blob);
  }

  return {
    mkdtempSync,
    mkdtemp,
    mkdtempDisposableSync,
    truncateSync,
    truncate,
    ftruncateSync,
    ftruncate,
    fsyncSync: fsyncForms.flushSync,
    fsync: fsyncForms.flush,
    fdatasyncSync: fdatasyncForms.flushSync,
    fdatasync: fdatasyncForms.flush,
    chownSync: chownForms.sync,
    chown: chownForms.callback,
    lchownSync: lchownForms.sync,
    lchown: lchownForms.callback,
    fchownSync,
    fchown,
    linkSync,
    link,
    readvSync: readvForms.sync,
    readv: readvForms.callback,
    writevSync: writevForms.sync,
    writev: writevForms.callback,
    openAsBlob,
    promises: {
      link: linkPromise,
      mkdtemp: mkdtempPromise,
      mkdtempDisposable: mkdtempDisposablePromise,
      truncate: truncatePromise,
      chown: chownForms.promise,
      lchown: lchownForms.promise,
    },
  };
}
