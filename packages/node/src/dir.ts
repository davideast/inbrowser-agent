import { Buffer } from 'buffer';
import {
  invalidArgType,
  invalidArgValue,
  validateInteger,
  validatedPath,
  withNodeCode,
} from './arg-errors';
import { fault, record } from './protocol';

type Dirent = Record<string, unknown> & { isDirectory(): boolean };
type Callback = (error: Error | null, value?: unknown) => void;

const closedError = () => withNodeCode(new Error('Directory handle was closed'), 'ERR_DIR_CLOSED');
const concurrentError = () =>
  withNodeCode(
    new Error('Cannot do synchronous work on an asynchronous iteration of a directory handle'),
    'ERR_DIR_CONCURRENT_OPERATION',
  );
const invalidThis = () =>
  withNodeCode(new TypeError('Value of "this" must be of type Dir'), 'ERR_INVALID_THIS');

const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface DirHandle {
  path: string;
  entries: Dirent[];
  closed: boolean;
  inflight: number;
  closing: boolean;
}

const kHandle = Symbol('kDirHandle');

function getHandle(self: unknown): DirHandle {
  if (self === null || typeof self !== 'object') throw invalidThis();
  if (!Object.prototype.hasOwnProperty.call(self, kHandle)) throw invalidThis();
  const h = (self as Record<symbol, unknown>)[kHandle];
  if (!h || typeof h !== 'object') throw invalidThis();
  return h as DirHandle;
}

export interface PreparedOpendir {
  path: string;
  encoding: string;
  recursive: boolean;
}

export function prepareOpendir(target: unknown, options: unknown): PreparedOpendir {
  const validated = validatedPath(target, 'path');
  let pathStr: string;
  if (typeof validated === 'string') {
    pathStr = validated;
  } else {
    try {
      const view =
        typeof SharedArrayBuffer === 'function' && validated.buffer instanceof SharedArrayBuffer
          ? Uint8Array.from(validated)
          : validated;
      pathStr = utf8Fatal.decode(view);
    } catch {
      throw Object.assign(new Error('EILSEQ: illegal byte sequence, opendir'), {
        code: 'EILSEQ',
        errno: -84,
        syscall: 'opendir',
      });
    }
  }
  let settings: Record<string, unknown>;
  if (options == null) {
    settings = {};
  } else if (typeof options === 'string') {
    settings = { encoding: options };
  } else if (typeof options === 'object') {
    settings = options as Record<string, unknown>;
  } else {
    throw invalidArgType('options', 'of type string or an instance of Object', options);
  }
  const encoding = settings.encoding ?? 'utf8';
  if (encoding !== 'buffer' && !(typeof encoding === 'string' && Buffer.isEncoding(encoding))) {
    throw invalidArgValue('encoding', encoding, 'is invalid encoding');
  }
  const bufferSize = settings.bufferSize === undefined ? 32 : settings.bufferSize;
  validateInteger(bufferSize, 'options.bufferSize', 1, 0xffffffff);
  const recursive = settings.recursive === undefined ? false : settings.recursive;
  if (typeof recursive !== 'boolean') {
    throw invalidArgType('options.recursive', 'of type boolean', recursive);
  }
  return { path: pathStr, encoding: encoding as string, recursive };
}

/**
 * Node's fs.Dir (lib/internal/fs/dir.js) over the virtual filesystem. The
 * directory is listed once when opened; entries created or removed after
 * opening may differ from native batched readdir.
 */
export function createDir(readdir: (path: string, options: object) => unknown) {
  class Dir {
    [kHandle]: DirHandle;

    constructor(handle: unknown, pathArg?: unknown, entriesArg?: unknown) {
      // Public-shape fallback or internal handle object.
      if (
        handle &&
        typeof handle === 'object' &&
        'entries' in handle &&
        Array.isArray((handle as DirHandle).entries) &&
        typeof (handle as DirHandle).path === 'string'
      ) {
        this[kHandle] = handle as DirHandle;
      } else if (typeof handle === 'string' && Array.isArray(pathArg)) {
        this[kHandle] = {
          path: handle,
          entries: pathArg as Dirent[],
          closed: false,
          inflight: 0,
          closing: false,
        };
      } else if (handle == null) {
        throw withNodeCode(
          new Error('Missing internal directory handle handle'),
          'ERR_MISSING_ARGS',
        );
      } else {
        void entriesArg;
        throw invalidArgType('handle', 'an instance of internal dir handle', handle);
      }
    }

    get path() {
      return getHandle(this).path;
    }

    readSync() {
      const h = getHandle(this);
      if (h.inflight > 0) throw concurrentError();
      if (h.closed || h.closing) throw closedError();
      return h.entries.shift() ?? null;
    }

    #readAsync(): Promise<Dirent | null> {
      const h = getHandle(this);
      if (h.closed || h.closing) return Promise.reject(closedError());
      h.inflight++;
      const entry = h.entries.shift() ?? null;
      return new Promise<Dirent | null>((resolve) => {
        queueMicrotask(() => {
          h.inflight--;
          resolve(entry);
        });
      });
    }

    read(callback?: Callback): Promise<Dirent | null> | undefined {
      const h = getHandle(this);
      if (callback === undefined) return this.#readAsync();
      if (typeof callback !== 'function')
        throw invalidArgType('callback', 'of type function', callback);
      if (h.closed || h.closing) throw closedError();
      this.#readAsync().then(
        (entry) => queueMicrotask(() => callback(null, entry)),
        (err: unknown) =>
          queueMicrotask(() => callback(err instanceof Error ? err : new Error(String(err)))),
      );
      return undefined;
    }

    closeSync() {
      const h = getHandle(this);
      if (h.inflight > 0) throw concurrentError();
      if (h.closed || h.closing) throw closedError();
      h.closed = true;
      h.entries = [];
    }

    #closeAsync(): Promise<void> {
      const h = getHandle(this);
      if (h.closed || h.closing) return Promise.reject(closedError());
      h.closing = true;
      return new Promise<void>((resolve) => {
        const tryFinish = () => {
          if (h.inflight > 0) {
            queueMicrotask(tryFinish);
            return;
          }
          h.closed = true;
          h.closing = false;
          h.entries = [];
          resolve();
        };
        queueMicrotask(tryFinish);
      });
    }

    close(callback?: Callback): Promise<void> | undefined {
      getHandle(this);
      if (callback === undefined) return this.#closeAsync();
      if (typeof callback !== 'function')
        throw invalidArgType('callback', 'of type function', callback);
      this.#closeAsync().then(
        () => queueMicrotask(() => callback(null)),
        (err: unknown) =>
          queueMicrotask(() => callback(err instanceof Error ? err : new Error(String(err)))),
      );
      return undefined;
    }

    async *entries() {
      getHandle(this);
      try {
        for (;;) {
          const entry = await this.read();
          if (entry === null) break;
          yield entry;
        }
      } finally {
        const h = this[kHandle];
        if (h && !h.closed && !h.closing) await this.close();
      }
    }

    [Symbol.asyncIterator]() {
      return this.entries();
    }

    [Symbol.dispose](): void {
      const h = getHandle(this);
      if (h.closed || h.closing) return;
      this.closeSync();
    }

    async [Symbol.asyncDispose](): Promise<void> {
      const h = getHandle(this);
      if (h.closed || h.closing) return;
      await this.close();
    }
  }
  Object.defineProperty(Dir, 'name', { value: 'Dir', configurable: true });

  /** Node reports opendir failures with the opendir syscall; `path` names the target. */
  function opendirFailure(error: unknown, target: string | undefined) {
    if (!record(error) || typeof error.code !== 'string' || error.code.startsWith('ERR_'))
      return error;
    const description =
      typeof error.message === 'string'
        ? (/^[A-Z]+: ([^,]+)/.exec(error.message)?.[1] ?? error.code)
        : error.code;
    error.message =
      `${error.code}: ${description}, opendir` + (target === undefined ? '' : ` '${target}'`);
    error.syscall = 'opendir';
    if (target === undefined) delete error.path;
    else error.path = target;
    return error;
  }

  function openPrepared(prepared: PreparedOpendir, reportPath: boolean) {
    let listing: unknown;
    try {
      listing = readdir(prepared.path, {
        withFileTypes: true,
        encoding: prepared.encoding,
        recursive: prepared.recursive,
      });
    } catch (error) {
      throw opendirFailure(error, reportPath ? prepared.path : undefined);
    }
    if (!Array.isArray(listing)) throw fault('EPROTO', 'Invalid directory listing');
    const entries = listing as Dirent[];
    if (!prepared.recursive) {
      for (const entry of entries) {
        entry.parentPath = prepared.path;
        entry.path = prepared.path;
      }
    }
    const handle: DirHandle = {
      path: prepared.path,
      entries,
      closed: false,
      inflight: 0,
      closing: false,
    };
    return new Dir(handle);
  }

  /**
   * Opens `target` as a Dir. `reportPath` is false for the synchronous form, whose
   * native errors carry no path.
   */
  function opendir(target: unknown, options: unknown, reportPath: boolean) {
    return openPrepared(prepareOpendir(target, options), reportPath);
  }

  return { Dir, opendir, openPrepared };
}
