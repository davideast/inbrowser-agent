import type { EventEmitter } from 'events';
import { getFsOptions, validateBoolean, validatedPath } from '../arg-errors';
import { checkAborted, createOpen, isFileHandle, preparePromiseWriteData } from '../file-handle';
import type { createFs } from '../fs';
import {
  Stats,
  UV_DIRENT_BLOCK,
  UV_DIRENT_CHAR,
  UV_DIRENT_DIR,
  UV_DIRENT_FIFO,
  UV_DIRENT_FILE,
  UV_DIRENT_LINK,
  UV_DIRENT_SOCKET,
  UV_DIRENT_UNKNOWN,
} from '../fs-stats';
import { createPromisesWatch, createWatchFile } from '../fs-watch-file';
import type { Syscalls } from '../protocol';
import { createReadStreamClass } from '../read-stream';
import { createDeprecate } from '../util-promisify';
import { fault, record } from '../value-guards';
import { createWatch } from '../watch';
import { createWriteStreamClass } from '../write-stream';

export interface FsBuiltinsDeps {
  fs: ReturnType<typeof createFs>;
  sys: Syscalls;
  port: MessagePort;
  cwd: () => string;
  retain: () => void;
  release: () => void;
  worked: () => void;
  capture?: Parameters<typeof createWatch>[5];
  process?: EventEmitter;
  events?: unknown;
  stream?: unknown;
  setTimeout?: (fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => unknown;
  clearTimeout?: (timer: unknown) => void;
  setInterval?: (fn: (...args: unknown[]) => void, delay?: unknown, ...args: unknown[]) => unknown;
  clearInterval?: (timer: unknown) => void;
  setImmediate?: (fn: (...args: unknown[]) => void, ...args: unknown[]) => unknown;
  wrapDomainCallback?: (cb: (...args: unknown[]) => void) => (...args: unknown[]) => void;
}

const EXCLUDED_FS_CONSTANTS = new Set(['SEEK_SET', 'SEEK_CUR', 'SEEK_END']);

export function createFsBuiltins({
  fs,
  sys,
  port,
  cwd,
  retain,
  release,
  worked,
  capture,
  process: guestProcess,
  setInterval,
  clearInterval,
  wrapDomainCallback,
}: FsBuiltinsDeps) {
  const emitWarning = (message: string, type?: string, code?: string): void => {
    if (!guestProcess) return;
    if (type === 'DeprecationWarning' && Reflect.get(guestProcess, 'noDeprecation')) return;
    const fn = Reflect.get(guestProcess, 'emitWarning');
    if (typeof fn !== 'function') return;
    const args: unknown[] = [message];
    if (type !== undefined) args.push(type);
    if (code !== undefined) args.push(code);
    Reflect.apply(fn, guestProcess, args);
  };
  const setEmit = Reflect.get(fs, 'setEmitWarning');
  if (typeof setEmit === 'function') Reflect.apply(setEmit, fs, [emitWarning]);
  if (wrapDomainCallback) {
    const setDomainWrap = Reflect.get(fs, 'setDomainCallbackWrapper');
    if (typeof setDomainWrap === 'function') {
      Reflect.apply(setDomainWrap, fs, [wrapDomainCallback]);
    }
  }

  const deprecate = createDeprecate(() =>
    guestProcess && typeof Reflect.get(guestProcess, 'emitWarning') === 'function'
      ? guestProcess
      : { noDeprecation: true },
  );
  const fsBox: { current?: Record<string, unknown> } = {};
  const ReadStream = createReadStreamClass(fs, retain, release, {
    getFs: () => fsBox.current ?? (fs as unknown as Record<string, unknown>),
    deprecate: deprecate as <F extends (...args: unknown[]) => unknown>(
      fn: F,
      msg: string,
      code: string,
    ) => F,
  });
  const WriteStream = createWriteStreamClass(fs, retain, release, {
    getFs: () => fsBox.current ?? (fs as unknown as Record<string, unknown>),
    deprecate: deprecate as <F extends (...args: unknown[]) => unknown>(
      fn: F,
      msg: string,
      code: string,
    ) => F,
  });
  const rawConstants = sys.call('fs.constants', []);
  if (
    !record(rawConstants) ||
    !Object.values(rawConstants).every((value) => typeof value === 'number')
  )
    throw fault('EPROTO', 'Invalid filesystem constants');

  const defaultLinuxConstants: Record<string, number> = {
    O_DSYNC: 4096,
    UV_FS_O_FILEMAP: 0,
    UV_DIRENT_UNKNOWN,
    UV_DIRENT_FILE,
    UV_DIRENT_DIR,
    UV_DIRENT_LINK,
    UV_DIRENT_FIFO,
    UV_DIRENT_SOCKET,
    UV_DIRENT_CHAR,
    UV_DIRENT_BLOCK,
  };

  const numericConstants: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawConstants)) {
    if (typeof value === 'number' && !EXCLUDED_FS_CONSTANTS.has(key)) numericConstants[key] = value;
  }
  for (const [key, fallback] of Object.entries(defaultLinuxConstants)) {
    if (typeof numericConstants[key] !== 'number') numericConstants[key] = fallback;
  }

  const fsConstants = Object.create(null) as Record<string, number>;
  for (const [key, value] of Object.entries(numericConstants)) {
    Object.defineProperty(fsConstants, key, {
      value,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  Object.freeze(fsConstants);
  const legacyConstants = { ...numericConstants };

  const watch = createWatch(sys, port, cwd, retain, release, capture);
  fs.watch = watch;
  const { StatWatcher, watchFile, unwatchFile } = createWatchFile(
    (target, opts) => fs.statSync(target, opts),
    cwd,
    retain,
    release,
    setInterval ? (fn, delay) => setInterval(fn, delay) : undefined,
    clearInterval,
  );

  const openHandle = createOpen(
    fs,
    numericConstants,
    cwd,
    worked,
    (target) => Boolean(fs.throughFile(target)),
    {
      createReadStream: (options) => new ReadStream(undefined, options),
      createWriteStream: (options) => new WriteStream(null, options),
      emitWarning,
    },
  );

  const promiseWrite = async (
    target: unknown,
    data: unknown,
    options: unknown,
    defaultFlag: 'w' | 'a',
  ): Promise<void> => {
    const opts = getFsOptions(options, {
      encoding: 'utf8',
      mode: 0o666,
      flag: defaultFlag,
      flush: false,
    });
    const flag = opts.flag || defaultFlag;
    const flush = opts.flush ?? false;
    validateBoolean(flush, 'options.flush');
    const prepared = preparePromiseWriteData(data, opts.encoding);
    const signal = opts.signal as AbortSignal | undefined;
    if (isFileHandle(target)) {
      await target.writeFile(prepared, { encoding: opts.encoding, signal });
      return;
    }
    checkAborted(signal);
    const fh = await openHandle(target, flag, opts.mode);
    let opErr: unknown;
    let failed = false;
    try {
      await fh.writeFile(prepared, { encoding: opts.encoding, signal });
      if (flush) await fh.sync();
    } catch (error) {
      failed = true;
      opErr = error;
    }
    try {
      await fh.close();
    } catch (closeErr) {
      if (!failed) throw closeErr;
    }
    if (failed) throw opErr;
  };

  const fsPromises = {
    constants: fsConstants,
    open: openHandle,
    ...Object.fromEntries(
      [
        'access',
        'mkdir',
        'copyFile',
        'unlink',
        'symlink',
        'readlink',
        'realpath',
        'chmod',
        'stat',
        'rename',
        'readdir',
        'rmdir',
        'rm',
        'utimes',
        'lutimes',
      ].map((name) => [
        name,
        async (...args: unknown[]) => {
          worked();
          return fs[name + 'Sync'](...args);
        },
      ]),
    ),
    lstat: async (target: unknown, options?: unknown) => {
      worked();
      const bigint =
        options !== null &&
        typeof options === 'object' &&
        (options as Record<string, unknown>).bigint === true;
      return fs.lstatSync(target, { bigint });
    },
    writeFile: (target: unknown, data: unknown, options?: unknown) =>
      promiseWrite(target, data, options, 'w'),
    appendFile: (target: unknown, data: unknown, options?: unknown) =>
      promiseWrite(target, data, options, 'a'),
    lchmod: async (_path: unknown, _mode: unknown) => {
      worked();
      throw Object.assign(new Error('The lchmod() method is not implemented'), {
        code: 'ERR_METHOD_NOT_IMPLEMENTED',
      });
    },
    watch: createPromisesWatch(watch),
    statfs: async (target: unknown, options?: unknown) => {
      worked();
      return fs.statfsSync(target, options);
    },
    ...fs.promiseForms,
    readFile: async (target: unknown, options?: unknown) => {
      const opts = getFsOptions(options, { flag: 'r' });
      const flag = opts.flag || 'r';
      if (isFileHandle(target)) return target.readFile(opts);
      const signal = opts.signal as AbortSignal | undefined;
      checkAborted(signal);
      validatedPath(target, 'path');
      worked();
      if (signal) {
        await Promise.resolve();
        await Promise.resolve();
        checkAborted(signal);
      }
      return fs.readFileSync(
        target,
        typeof options === 'string' ? options : { encoding: opts.encoding, flag },
      );
    },
    // Unlike opendirSync, the asynchronous forms report the path in their errors.
    opendir: (target: unknown, options?: unknown) =>
      new Promise((resolve, reject) =>
        fs.opendir(
          target,
          typeof options === 'function' ? undefined : options,
          (error: unknown, dir: unknown) => (error ? reject(error) : resolve(dir)),
        ),
      ),
  };

  let statsCtorWarned = false;
  function StatsCtor(this: unknown, ...args: number[]): Stats {
    if (!statsCtorWarned && guestProcess && !Reflect.get(guestProcess, 'noDeprecation')) {
      statsCtorWarned = true;
      emitWarning('fs.Stats constructor is deprecated.', 'DeprecationWarning', 'DEP0180');
    }
    return new Stats(...args);
  }
  Object.defineProperty(StatsCtor, 'name', { value: 'Stats', configurable: true });
  StatsCtor.prototype = Stats.prototype;

  const fsModule = {
    ...fs,
    Stats: StatsCtor,
    promises: fsPromises,
    lchmod: undefined,
    lchmodSync: undefined,
    watchFile,
    unwatchFile,
    StatWatcher,
    constants: fsConstants,
    ReadStream,
    FileReadStream: ReadStream,
    createReadStream: (path: unknown, options?: unknown) => new ReadStream(path, options),
    WriteStream,
    FileWriteStream: WriteStream,
    createWriteStream: (path: unknown, options?: unknown) => new WriteStream(path, options),
  };
  fsBox.current = fsModule as unknown as Record<string, unknown>;
  const setMod = Reflect.get(fs, 'setModuleRef');
  if (typeof setMod === 'function')
    Reflect.apply(setMod, fs, [() => fsModule as unknown as Record<string, unknown>]);

  const deprecatedAccessConstant = (name: 'F_OK' | 'R_OK' | 'W_OK' | 'X_OK', fallback: number) => ({
    enumerable: false,
    configurable: false,
    get: deprecate(
      function get() {
        return numericConstants[name] ?? fallback;
      },
      `fs.${name} is deprecated, use fs.constants.${name} instead`,
      'DEP0176',
    ),
  });

  Object.defineProperties(fsModule, {
    F_OK: deprecatedAccessConstant('F_OK', 0),
    R_OK: deprecatedAccessConstant('R_OK', 4),
    W_OK: deprecatedAccessConstant('W_OK', 2),
    X_OK: deprecatedAccessConstant('X_OK', 1),
    promises: {
      get: () => fsPromises,
      enumerable: true,
      configurable: true,
    },
  });

  return {
    // Legacy constants exposes the supported virtual filesystem flags. Keep a
    // distinct object, as Node does; OS/crypto constant groups are not added here.
    constants: legacyConstants,
    fs: fsModule,
    'fs/promises': fsPromises,
  };
}
