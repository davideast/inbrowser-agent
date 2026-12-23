import { Buffer } from 'buffer';
import path from 'path-browserify';
import {
  getFsOptions as getOptions,
  invalidArgType,
  invalidArgValue,
  makeAbortError,
  outOfRange,
  parseFileMode,
  validateBoolean,
  validateInteger,
  validateObject,
  validatedPath,
} from './arg-errors';
import { copyFileMode } from './copy-file-mode';
import { DEFAULT_DESCRIPTOR_READ_LIMIT } from './descriptor-read-limit';
import { type PreparedOpendir, createDir, prepareOpendir } from './dir';
import { errorTaxonomy } from './errors';
import { createCp } from './fs-cp';
import { ERRNO, decodeValidatedPath, nodeError } from './fs-errors';
import { createGlob } from './fs-glob';
import { createMisc } from './fs-misc';
import { Dirent, Stats, toStatFsInstance, toStatsInstance } from './fs-stats';
import type { Syscalls } from './protocol';
import { SEEK_SET, fault, record } from './protocol';
import { resourceLimits } from './resource-policy';
import { kCustomPromisifiedSymbol, kCustomPromisifyArgsSymbol } from './util-promisify';

export interface FsStdioHooks {
  writeOutput?: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => void;
  onCloseFd?: (fd: number) => void;
  /** Returns current stdin epoch before a non-blocking attempt; waitStdin then blocks on EAGAIN. */
  loadStdinEpoch?: () => number;
  waitStdin?: (epoch: number, state?: { since: number; key: string }, maxMs?: number) => void;
  /** Async fd-0 routing for callback-form read/readFile and readv when unredirected. */
  isAsyncStdin?: (fd: unknown) => boolean;
  asyncRead?: (
    buffer: ArrayBufferView,
    offset: number,
    length: number,
    callback: (error: Error | null, bytesRead: number, buffer: ArrayBufferView) => void,
    // biome-ignore lint/suspicious/noConfusingVoidType: allow void implementers that ignore cancel
  ) => (() => void) | undefined | void;
  onRequestStart?: (request: object) => void;
  onRequestEnd?: (request: object) => void;
}

type VoidCb = (err: unknown) => void;
type ValueCb = (err: unknown, value?: unknown) => void;

const VALID_STRING_FLAGS = new Set([
  'r',
  'rs',
  'sr',
  'r+',
  'rs+',
  'sr+',
  'w',
  'wx',
  'xw',
  'w+',
  'wx+',
  'xw+',
  'a',
  'ax',
  'xa',
  'as',
  'sa',
  'a+',
  'ax+',
  'xa+',
  'as+',
  'sa+',
]);

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_I64_BIG = 9223372036854775807n;

function isFd(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= -2147483648 &&
    value <= 2147483647
  );
}

function validateDescriptor(fd: unknown): number {
  if (Object.is(fd, -0)) return 0;
  validateInteger(fd, 'fd', 0, 2147483647);
  return fd as number;
}

function validateFlags(flags: unknown, fallback: string | number, name = 'flags'): string | number {
  if (typeof flags === 'number') {
    validateInteger(flags, name, -2147483648, 2147483647);
    return Object.is(flags, -0) ? 0 : flags;
  }
  if (flags == null) return fallback;
  if (typeof flags === 'string' && VALID_STRING_FLAGS.has(flags)) return flags;
  throw invalidArgValue(name, flags);
}

function requireCb(cb: unknown): (...args: unknown[]) => void {
  if (typeof cb !== 'function') throw invalidArgType('cb', 'of type function', cb);
  return cb as (...args: unknown[]) => void;
}

function validateBuffer(buffer: unknown, name = 'buffer'): asserts buffer is ArrayBufferView {
  if (!ArrayBuffer.isView(buffer))
    throw invalidArgType(name, 'an instance of Buffer, TypedArray, or DataView', buffer);
}

function validateNullableOptions(value: unknown): void {
  if (value === null) return;
  if (Array.isArray(value) || typeof value !== 'object')
    throw invalidArgType('options', 'of type object', value);
}

function validateOffsetLengthRead(offset: number, length: number, byteLength: number): void {
  if (offset < 0) throw outOfRange('offset', '>= 0', offset);
  if (length < 0) throw outOfRange('length', '>= 0', length);
  if (offset + length > byteLength) throw outOfRange('length', `<= ${byteLength - offset}`, length);
}

function validateOffsetLengthWrite(offset: number, length: number, byteLength: number): void {
  if (offset > byteLength) throw outOfRange('offset', `<= ${byteLength}`, offset);
  if (length > byteLength - offset) throw outOfRange('length', `<= ${byteLength - offset}`, length);
  if (length < 0) throw outOfRange('length', '>= 0', length);
  validateInteger(length, 'length', 0, 2147483647);
}

function validatePosition(position: unknown, name: string, length: number): number | null {
  if (typeof position === 'number') {
    validateInteger(position, name, -1, Number.MAX_SAFE_INTEGER);
    return position < 0 ? null : Object.is(position, -0) ? 0 : position;
  }
  if (typeof position === 'bigint') {
    const maxPos = MAX_I64_BIG - BigInt(length < 0 ? 0 : length);
    if (!(position >= -1n && position <= maxPos))
      throw outOfRange(name, `>= -1 && <= ${maxPos}`, position);
    if (position < 0n) return null;
    if (position > MAX_SAFE_BIG) throw outOfRange(name, `<= ${Number.MAX_SAFE_INTEGER}`, position);
    return Number(position);
  }
  throw invalidArgType(name, 'of type integer or bigint', position);
}

function validateRmdirOptions(
  options: unknown,
  defaults: { recursive: boolean; force?: boolean; retryDelay: number; maxRetries: number },
): { recursive: boolean; force?: boolean; retryDelay: number; maxRetries: number } {
  if (options === undefined) return defaults;
  validateObject(options, 'options');
  const merged = { ...defaults, ...(options as Record<string, unknown>) };
  validateBoolean(merged.recursive, 'options.recursive');
  validateInteger(merged.retryDelay, 'options.retryDelay', 0, 2147483647);
  validateInteger(merged.maxRetries, 'options.maxRetries', 0, 0xffffffff);
  return merged as { recursive: boolean; force?: boolean; retryDelay: number; maxRetries: number };
}

const DEFAULT_RMDIR_OPTS = { recursive: false, retryDelay: 100, maxRetries: 0 };
const DEFAULT_RM_OPTS = { recursive: false, force: false, retryDelay: 100, maxRetries: 0 };

function validateSymlinkType(type: unknown): void {
  if (
    type !== undefined &&
    type !== null &&
    type !== 'dir' &&
    type !== 'file' &&
    type !== 'junction'
  ) {
    throw invalidArgValue(
      'type',
      type,
      "must be one of: 'dir', 'file', 'junction', null, undefined",
    );
  }
}

function unknownBufferEncoding(): Error {
  return Object.assign(new TypeError('Unknown encoding: buffer'), {
    code: 'ERR_UNKNOWN_ENCODING',
  });
}

function dateMs(value: unknown): number | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    return Date.prototype.getTime.call(value);
  } catch {
    return undefined;
  }
}

/** Node's fs._toUnixTimestamp: seconds from numeric string, finite number or Date. */
function toUnixTimestamp(time: unknown, name = 'time'): number {
  // Loose compare mirrors v24's `+time == time` numeric-string rule.
  // biome-ignore lint/suspicious/noDoubleEquals: intentional v24 coercion check
  if (typeof time === 'string' && +time == (time as unknown)) return +time;
  if (typeof time === 'number' && Number.isFinite(time)) {
    if (time < 0) return Date.now() / 1000;
    return time;
  }
  const ms = dateMs(time);
  if (ms !== undefined) return ms / 1000;
  throw invalidArgType(name, 'an instance of Date or Time in seconds', time);
}

function defaultCloseCallback(err: unknown): void {
  if (err) throw err;
}

export function createFs(
  sys: Syscalls,
  cwd: () => string,
  descriptorReadLimit = DEFAULT_DESCRIPTOR_READ_LIMIT,
  /** Told when a callback operation is queued: Node counts it as event loop work. */
  worked: () => void = () => {},
  stdioHooks?: FsStdioHooks,
) {
  let suppressStdinBlock = 0;
  let suppressStdinEof = 0;
  let appendHint: 'append' | 'noAppend' | undefined;
  let emitWarningFn: ((message: string, type?: string, code?: string) => void) | undefined;
  let getModule: (() => Record<string, unknown>) | undefined;
  let wrapDomainCallback:
    | ((fn: (...args: unknown[]) => void) => (...args: unknown[]) => void)
    | undefined;
  let showExistsDeprecation = true;
  let recursiveRmdirWarned = false;

  const requireCb = (callback: unknown): ((...args: unknown[]) => void) => {
    if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
    const fn = callback as (...args: unknown[]) => void;
    return wrapDomainCallback ? wrapDomainCallback(fn) : fn;
  };

  const emitWarning = (message: string, type?: string, code?: string): void => {
    emitWarningFn?.(message, type, code);
  };
  const emitRecursiveRmdirWarning = (): void => {
    if (recursiveRmdirWarned || !emitWarningFn) return;
    recursiveRmdirWarned = true;
    emitWarningFn(
      'In future versions of Node.js, fs.rmdir(path, { recursive: true }) ' +
        'will be removed. Use fs.rm(path, { recursive: true }) instead',
      'DeprecationWarning',
      'DEP0147',
    );
  };

  const normalizeGiven = (value: unknown, label = 'path', syscall = 'open'): string =>
    decodeValidatedPath(validatedPath(value, label), syscall);
  // Relative paths are joined with cwd without path.resolve collapsing `.`, `..`
  // or trailing slashes: the kernel must follow intermediate symlinks and honor
  // non-directory or missing components before interpreting subsequent dots.
  // An empty string passes through so it ENOENTs instead of targeting cwd.
  const absolutize = (given: string): string => {
    if (given.length === 0 || path.isAbsolute(given)) return given;
    const base = cwd();
    return base === '/' ? '/' + given : base + '/' + given;
  };
  const call = (method: string, args: unknown[]) => sys.call(`fs.${method}`, args);
  const callWithPath = (method: string, args: unknown[], given: string, dest?: string): unknown => {
    try {
      return call(method, args);
    } catch (error) {
      if (
        record(error) &&
        typeof error.code === 'string' &&
        !error.code.startsWith('ERR_') &&
        errorTaxonomy(error).kind === undefined &&
        typeof error.syscall === 'string' &&
        typeof error.path === 'string'
      ) {
        const useDest = dest !== undefined && typeof error.dest === 'string' ? dest : undefined;
        if (Object.prototype.hasOwnProperty.call(ERRNO, error.code)) {
          const [errno, desc] = ERRNO[error.code]!;
          error.errno = errno;
          error.message =
            `${error.code}: ${desc}, ${error.syscall} '${given}'` +
            (useDest === undefined ? '' : ` -> '${useDest}'`);
        }
        error.path = given;
        if (useDest !== undefined) error.dest = useDest;
      } else if (record(error) && error.code === 'ERR_FS_EISDIR') {
        error.path = given;
        error.message = `Path is a directory: rm returned EISDIR (is a directory) ${given}`;
      }
      throw error;
    }
  };

  class FSReqCallback {}
  const queueVoid = (cb: VoidCb, run: () => void): void => {
    const req = new FSReqCallback();
    stdioHooks?.onRequestStart?.(req);
    worked();
    queueMicrotask(() => {
      stdioHooks?.onRequestEnd?.(req);
      try {
        run();
      } catch (error) {
        cb(error);
        return;
      }
      cb(null);
    });
  };
  const queueValue = (cb: ValueCb, run: () => unknown): void => {
    const req = new FSReqCallback();
    stdioHooks?.onRequestStart?.(req);
    worked();
    queueMicrotask(() => {
      stdioHooks?.onRequestEnd?.(req);
      let result: unknown;
      try {
        result = run();
      } catch (error) {
        cb(error);
        return;
      }
      cb(null, result);
    });
  };

  const methods: Record<string, (...args: unknown[]) => unknown> = {};

  methods.unlinkSync = (target) => {
    const given = normalizeGiven(target, 'path', 'unlink');
    callWithPath('unlinkSync', [absolutize(given)], given);
  };
  methods.unlink = (target, callback) => {
    const cb = requireCb(callback) as VoidCb;
    const given = normalizeGiven(target, 'path', 'unlink');
    const abs = absolutize(given);
    queueVoid(cb, () => {
      callWithPath('unlinkSync', [abs], given);
    });
  };

  methods.renameSync = (oldPath, newPath) => {
    const src = normalizeGiven(oldPath, 'oldPath', 'rename');
    const dst = normalizeGiven(newPath, 'newPath', 'rename');
    callWithPath('renameSync', [absolutize(src), absolutize(dst)], src, dst);
  };
  methods.rename = (oldPath, newPath, callback) => {
    const cb = requireCb(callback) as VoidCb;
    const src = normalizeGiven(oldPath, 'oldPath', 'rename');
    const dst = normalizeGiven(newPath, 'newPath', 'rename');
    const absSrc = absolutize(src);
    const absDst = absolutize(dst);
    queueVoid(cb, () => {
      callWithPath('renameSync', [absSrc, absDst], src, dst);
    });
  };

  methods.symlinkSync = (target, linkPath, type) => {
    validateSymlinkType(type);
    const tgt = normalizeGiven(target, 'target', 'symlink');
    const dst = normalizeGiven(linkPath, 'path', 'symlink');
    callWithPath(
      'symlinkSync',
      type === undefined ? [tgt, absolutize(dst)] : [tgt, absolutize(dst), type],
      tgt,
      dst,
    );
  };
  methods.symlink = (target, linkPath, type, callback) => {
    let cbRaw = callback;
    let resolvedType = type;
    if (cbRaw === undefined) {
      cbRaw = type;
      resolvedType = undefined;
    } else {
      validateSymlinkType(resolvedType);
    }
    const cb = requireCb(cbRaw) as VoidCb;
    const tgt = normalizeGiven(target, 'target', 'symlink');
    const dst = normalizeGiven(linkPath, 'path', 'symlink');
    const absDst = absolutize(dst);
    queueVoid(cb, () => {
      callWithPath(
        'symlinkSync',
        resolvedType === undefined ? [tgt, absDst] : [tgt, absDst, resolvedType],
        tgt,
        dst,
      );
    });
  };

  const encodingOpt = (opts: Record<string, unknown>): string => {
    const enc = opts.encoding;
    return typeof enc === 'string' && enc.length > 0 ? enc : 'utf8';
  };

  methods.readlinkSync = (target, options) => {
    const opts = getOptions(options);
    const given = normalizeGiven(target, 'path', 'readlink');
    const result = callWithPath('readlinkSync', [absolutize(given), encodingOpt(opts)], given);
    return result instanceof Uint8Array ? Buffer.from(result) : result;
  };
  methods.readlink = (target, options, callback) => {
    const cb = requireCb(typeof options === 'function' ? options : callback) as ValueCb;
    const opts = getOptions(options);
    const given = normalizeGiven(target, 'path', 'readlink');
    const abs = absolutize(given);
    const enc = encodingOpt(opts);
    queueValue(cb, () => {
      const result = callWithPath('readlinkSync', [abs, enc], given);
      return result instanceof Uint8Array ? Buffer.from(result) : result;
    });
  };

  methods.realpathSync = (target, options) => {
    const opts = getOptions(options);
    const given = normalizeGiven(target, 'path', 'lstat');
    const result = callWithPath('realpathSync', [absolutize(given), encodingOpt(opts)], given);
    return result instanceof Uint8Array ? Buffer.from(result) : result;
  };
  Object.assign(methods.realpathSync, { native: methods.realpathSync });
  methods.realpath = (target, options, callback) => {
    const cb = requireCb(typeof options === 'function' ? options : callback) as ValueCb;
    const opts = getOptions(options);
    const given = normalizeGiven(target, 'path', 'lstat');
    const abs = absolutize(given);
    const enc = encodingOpt(opts);
    queueValue(cb, () => {
      const result = callWithPath('realpathSync', [abs, enc], given);
      return result instanceof Uint8Array ? Buffer.from(result) : result;
    });
  };
  Object.assign(methods.realpath, { native: methods.realpath });

  methods.chmodSync = (target, mode) => {
    const given = normalizeGiven(target, 'path', 'chmod');
    const parsed = parseFileMode(mode, 'mode') & 0o7777;
    callWithPath('chmodSync', [absolutize(given), parsed], given);
  };
  methods.chmod = (target, mode, callback) => {
    const given = normalizeGiven(target, 'path', 'chmod');
    const parsed = parseFileMode(mode, 'mode') & 0o7777;
    const cb = requireCb(callback) as VoidCb;
    const abs = absolutize(given);
    queueVoid(cb, () => {
      callWithPath('chmodSync', [abs, parsed], given);
    });
  };

  const prepareRmdir = (options: unknown): boolean => {
    if (record(options) && options.recursive) {
      emitRecursiveRmdirWarning();
      const merged = validateRmdirOptions({ ...options, force: false }, DEFAULT_RM_OPTS);
      validateBoolean(merged.force, 'options.force');
      return merged.recursive;
    }
    validateRmdirOptions(options, DEFAULT_RMDIR_OPTS);
    return false;
  };
  methods.rmdirSync = (target, options) => {
    const given = normalizeGiven(target, 'path', 'rmdir');
    const recursive = prepareRmdir(options);
    callWithPath('rmdirSync', [absolutize(given), { recursive }], given);
  };
  methods.rmdir = (target, options, callback) => {
    let opts = options;
    let cbRaw = callback;
    if (typeof opts === 'function') {
      cbRaw = opts;
      opts = undefined;
    }
    const cb = requireCb(cbRaw) as VoidCb;
    const given = normalizeGiven(target, 'path', 'rmdir');
    const recursive = prepareRmdir(opts);
    const abs = absolutize(given);
    queueVoid(cb, () => {
      callWithPath('rmdirSync', [abs, { recursive }], given);
    });
  };

  const prepareRm = (options: unknown): { force: boolean; recursive: boolean } => {
    const merged = validateRmdirOptions(options, DEFAULT_RM_OPTS);
    validateBoolean(merged.force, 'options.force');
    return { force: merged.force as boolean, recursive: merged.recursive };
  };
  methods.rmSync = (target, options) => {
    const rmOpts = prepareRm(options);
    const given = normalizeGiven(target, 'path', 'rm');
    callWithPath('rmSync', [absolutize(given), rmOpts], given);
  };
  methods.rm = (target, options, callback) => {
    let opts = options;
    let cbRaw = callback;
    if (typeof opts === 'function') {
      cbRaw = opts;
      opts = undefined;
    }
    const given = normalizeGiven(target, 'path', 'rm');
    const rmOpts = prepareRm(opts);
    const cb = requireCb(cbRaw) as VoidCb;
    const abs = absolutize(given);
    queueVoid(cb, () => {
      callWithPath('rmSync', [abs, rmOpts], given);
    });
  };

  methods.ftruncateSync = (fd, len) => call('ftruncateSync', [fd, len]);

  methods.openSync = (filename, flags, mode) => {
    const given = normalizeGiven(filename, 'path', 'open');
    const validatedFlags = validateFlags(flags, 'r');
    const parsedMode = parseFileMode(mode, 'mode', 0o666) & 0o7777;
    return callWithPath('openSync', [absolutize(given), validatedFlags, parsedMode], given);
  };
  methods.open = (...args) => {
    const given = normalizeGiven(args[0], 'path', 'open');
    let flags: unknown = args[1];
    const mode: unknown = args[2];
    let cbRaw: unknown = args[3];
    let parsedMode = 0o666;
    if (args.length < 3) {
      cbRaw = flags;
      flags = 'r';
    } else if (typeof mode === 'function') {
      cbRaw = mode;
    } else {
      parsedMode = parseFileMode(mode, 'mode', 0o666) & 0o7777;
    }
    const validatedFlags = validateFlags(flags, 'r');
    const cb = requireCb(cbRaw) as ValueCb;
    const abs = absolutize(given);
    queueValue(cb, () => callWithPath('openSync', [abs, validatedFlags, parsedMode], given));
  };

  const validateAccessMode = (mode: unknown): number => {
    if (mode == null) return 0;
    validateInteger(mode, 'mode', 0, 7);
    return Object.is(mode, -0) ? 0 : (mode as number);
  };
  methods.accessSync = (filename, mode) => {
    const given = normalizeGiven(filename, 'path', 'access');
    const parsed = validateAccessMode(mode);
    callWithPath('accessSync', [absolutize(given), parsed], given);
  };
  methods.access = (filename, mode, callback) => {
    let m = mode;
    let cbRaw = callback;
    if (typeof m === 'function') {
      cbRaw = m;
      m = 0;
    }
    const given = normalizeGiven(filename, 'path', 'access');
    const cb = requireCb(cbRaw) as VoidCb;
    const parsed = validateAccessMode(m);
    const abs = absolutize(given);
    queueVoid(cb, () => {
      callWithPath('accessSync', [abs, parsed], given);
    });
  };

  methods.copyFileSync = (source, destination, mode) => {
    const src = normalizeGiven(source, 'src', 'copyfile');
    const dst = normalizeGiven(destination, 'dest', 'copyfile');
    const flags = copyFileMode(mode);
    callWithPath('copyFileSync', [absolutize(src), absolutize(dst), flags], src, dst);
  };
  methods.copyFile = (source, destination, mode, callback) => {
    let m = mode;
    let cbRaw = callback;
    if (typeof m === 'function') {
      cbRaw = m;
      m = 0;
    }
    const src = normalizeGiven(source, 'src', 'copyfile');
    const dst = normalizeGiven(destination, 'dest', 'copyfile');
    const cb = requireCb(cbRaw) as VoidCb;
    const flags = copyFileMode(m);
    const absSrc = absolutize(src);
    const absDst = absolutize(dst);
    queueVoid(cb, () => {
      callWithPath('copyFileSync', [absSrc, absDst, flags], src, dst);
    });
  };

  // The raw hard-link syscall; fs-misc validates and reports.
  methods.linkSync = (existing, created) =>
    call('linkSync', [absolutize(normalizeGiven(existing)), absolutize(normalizeGiven(created))]);

  const existsSyncInternal = (given: string): boolean => {
    if (given.length === 0) return false;
    try {
      return Boolean(call('existsSync', [absolutize(given)]));
    } catch {
      return false;
    }
  };
  methods.existsSync = (target) => {
    let given: string;
    try {
      given = normalizeGiven(target, 'path', 'stat');
    } catch (err) {
      if (
        showExistsDeprecation &&
        emitWarningFn &&
        record(err) &&
        err.code === 'ERR_INVALID_ARG_TYPE'
      ) {
        showExistsDeprecation = false;
        emitWarningFn(
          'Passing invalid argument types to fs.existsSync is deprecated',
          'DeprecationWarning',
          'DEP0187',
        );
      }
      return false;
    }
    return existsSyncInternal(given);
  };
  methods.exists = (target, callback) => {
    const cb = requireCb(callback) as (exists: boolean) => void;
    let given: string;
    try {
      given = normalizeGiven(target, 'path', 'access');
    } catch {
      cb(false);
      return;
    }
    const abs = absolutize(given);
    worked();
    queueMicrotask(() => {
      let ok = false;
      if (given.length > 0) {
        try {
          call('accessSync', [abs, 0]);
          ok = true;
        } catch {
          ok = false;
        }
      }
      cb(ok);
    });
  };
  Object.defineProperty(methods.exists, kCustomPromisifiedSymbol, {
    value: function exists(target: unknown): Promise<boolean> {
      return new Promise((resolve) => {
        methods.exists(target, resolve);
      });
    },
    configurable: true,
  });

  const parseMkdirOptions = (options: unknown): { mode: number; recursive: boolean } => {
    let mode = 0o777;
    let recursive = false;
    if (typeof options === 'number' || typeof options === 'string') {
      mode = parseFileMode(options, 'mode');
    } else if (options) {
      const obj = options as Record<string, unknown>;
      if (obj.recursive !== undefined) {
        validateBoolean(obj.recursive, 'options.recursive');
        recursive = obj.recursive as boolean;
      }
      if (obj.mode !== undefined) {
        mode = parseFileMode(obj.mode, 'options.mode');
      }
    }
    return { mode: mode & 0o7777, recursive };
  };
  const runMkdir = (
    given: string,
    isAbs: boolean,
    base: string,
    abs: string,
    opts: { mode: number; recursive: boolean },
  ): unknown => {
    if (opts.recursive && !isAbs) {
      // Recursive creation must not resurrect a removed cwd; probe base first.
      let baseStat: unknown;
      try {
        baseStat = call('statSync', [base, {}]);
      } catch (error) {
        const code = record(error) ? error.code : undefined;
        if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERRNO, code))
          throw nodeError(code, 'mkdir', given);
        throw error;
      }
      if (
        !record(baseStat) ||
        typeof baseStat.mode !== 'number' ||
        (baseStat.mode & 0o170000) !== 0o040000
      )
        throw nodeError('ENOTDIR', 'mkdir', given);
    }
    const result = callWithPath('mkdirSync', [abs, opts], given);
    if (!opts.recursive) return undefined;
    if (typeof result !== 'string' || isAbs) return result;
    const prefix = base === '/' ? '/' : base + '/';
    if (result.startsWith(prefix) && result.length > prefix.length)
      return result.slice(prefix.length);
    return result;
  };
  methods.mkdirSync = (target, options) => {
    const opts = parseMkdirOptions(options);
    const given = normalizeGiven(target, 'path', 'mkdir');
    const isAbs = given.length === 0 || path.isAbsolute(given);
    const base = isAbs ? '' : cwd();
    const abs = isAbs ? given : base === '/' ? '/' + given : base + '/' + given;
    return runMkdir(given, isAbs, base, abs, opts);
  };
  methods.mkdir = (target, options, callback) => {
    let cbRaw = callback;
    let optRaw = options;
    if (typeof optRaw === 'function') {
      cbRaw = optRaw;
      optRaw = undefined;
    }
    const opts = parseMkdirOptions(optRaw);
    const cb = requireCb(cbRaw) as ValueCb;
    const given = normalizeGiven(target, 'path', 'mkdir');
    const isAbs = given.length === 0 || path.isAbsolute(given);
    const base = isAbs ? '' : cwd();
    const abs = isAbs ? given : base === '/' ? '/' + given : base + '/' + given;
    worked();
    queueMicrotask(() => {
      let result: unknown;
      try {
        result = runMkdir(given, isAbs, base, abs, opts);
      } catch (error) {
        cb(error);
        return;
      }
      if (opts.recursive) cb(null, result);
      else (cb as VoidCb)(null);
    });
  };

  const prepareReaddir = (
    opts: Record<string, unknown>,
  ): { encoding: string; withFileTypes: boolean; recursive: boolean } => {
    let recursive = false;
    if (opts.recursive != null) {
      validateBoolean(opts.recursive, 'options.recursive');
      recursive = opts.recursive as boolean;
    }
    return { encoding: encodingOpt(opts), withFileTypes: Boolean(opts.withFileTypes), recursive };
  };
  const runReaddir = (
    givenDir: string,
    absDir: string,
    cleanOpts: { encoding: string; withFileTypes: boolean; recursive: boolean },
  ): unknown[] => {
    const entries = callWithPath('readdirSync', [absDir, cleanOpts], givenDir);
    if (!Array.isArray(entries)) throw fault('EPROTO', 'Invalid directory listing');
    if (!cleanOpts.withFileTypes)
      return entries.map((name) => (name instanceof Uint8Array ? Buffer.from(name) : name));
    let fallbackParent = absDir;
    while (fallbackParent.length > 1 && fallbackParent.endsWith('/'))
      fallbackParent = fallbackParent.slice(0, -1);
    const resolvedPrefix = fallbackParent === '/' ? '/' : fallbackParent + '/';
    return entries.map((entry: unknown) => {
      if (
        !record(entry) ||
        typeof entry.mode !== 'number' ||
        !Number.isInteger(entry.mode) ||
        (typeof entry.name !== 'string' && !(entry.name instanceof Uint8Array))
      )
        throw fault('EPROTO', 'Invalid directory entry');
      let entryParent =
        typeof entry.parentPath === 'string'
          ? entry.parentPath
          : typeof entry.path === 'string'
            ? entry.path
            : fallbackParent;
      if (entryParent === fallbackParent) {
        // Direct children keep the verbatim given path; deeper descendants are normalized via join.
        entryParent = givenDir;
      } else if (entryParent.startsWith(resolvedPrefix)) {
        entryParent = path.join(givenDir, entryParent.slice(resolvedPrefix.length));
      }
      return new Dirent(entry.name, entry.mode, entryParent);
    });
  };
  methods.readdirSync = (directory, options) => {
    const opts = getOptions(options);
    const givenDir = normalizeGiven(directory, 'path', 'scandir');
    const cleanOpts = prepareReaddir(opts);
    return runReaddir(givenDir, absolutize(givenDir), cleanOpts);
  };
  methods.readdir = (directory, options, callback) => {
    const cb = requireCb(typeof options === 'function' ? options : callback) as ValueCb;
    const opts = getOptions(options);
    const givenDir = normalizeGiven(directory, 'path', 'scandir');
    const cleanOpts = prepareReaddir(opts);
    const absDir = absolutize(givenDir);
    queueValue(cb, () => runReaddir(givenDir, absDir, cleanOpts));
  };

  // True when lookup reports a non-directory ancestor; kernel lstat covers loops and .. ordering.
  const throughFile = (target: unknown) => {
    if (typeof target !== 'string' || target.length === 0 || target.includes('\0')) return false;
    try {
      call('lstatSync', [absolutize(target), { throwIfNoEntry: false }]);
      return false;
    } catch (error) {
      return record(error) && error.code === 'ENOTDIR';
    }
  };

  const statOpts = (
    raw: unknown,
    allowNoEntry: boolean,
  ): { bigint: boolean; throwIfNoEntry: boolean } => {
    if (raw === null || typeof raw !== 'object') return { bigint: false, throwIfNoEntry: true };
    const obj = raw as Record<string, unknown>;
    return {
      bigint: obj.bigint === true,
      throwIfNoEntry: allowNoEntry ? obj.throwIfNoEntry !== false : true,
    };
  };
  const runPathStat = (
    name: 'statSync' | 'lstatSync',
    given: string,
    abs: string,
    opts: { bigint: boolean; throwIfNoEntry: boolean },
  ): unknown => {
    const noEntry = !opts.throwIfNoEntry;
    let stat: unknown;
    const reqArgs = !opts.bigint && opts.throwIfNoEntry ? [abs] : [abs, opts];
    try {
      stat = callWithPath(name, reqArgs, given);
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      if (noEntry && (code === 'ENOENT' || (code === 'ENOTDIR' && name === 'statSync')))
        return undefined;
      throw error;
    }
    if (stat == null && noEntry) return undefined;
    if (!record(stat) || (typeof stat.mode !== 'number' && typeof stat.mode !== 'bigint'))
      throw fault('EPROTO', 'Invalid stat');
    return toStatsInstance(stat);
  };
  const runFstat = (fd: number, bigint: boolean): unknown => {
    const stat = call('fstatSync', [fd, { bigint }]);
    if (!record(stat) || (typeof stat.mode !== 'number' && typeof stat.mode !== 'bigint'))
      throw fault('EPROTO', 'Invalid stat');
    return toStatsInstance(stat);
  };

  methods.statSync = (target, options) => {
    const given = normalizeGiven(target, 'path', 'stat');
    return runPathStat('statSync', given, absolutize(given), statOpts(options, true));
  };
  methods.lstatSync = (target, options) => {
    const given = normalizeGiven(target, 'path', 'lstat');
    return runPathStat('lstatSync', given, absolutize(given), statOpts(options, true));
  };
  methods.fstatSync = (fd, options) => {
    const descriptor = validateDescriptor(fd);
    return runFstat(descriptor, statOpts(options, false).bigint);
  };

  methods.stat = (target, options, callback) => {
    let cbRaw = callback;
    let optObj: Record<string, unknown> = {};
    if (typeof options === 'function') {
      cbRaw = options;
    } else if (options !== null && typeof options === 'object') {
      optObj = getOptions(options, { bigint: false });
    }
    const cb = requireCb(cbRaw) as ValueCb;
    const given = normalizeGiven(target, 'path', 'stat');
    const signal = optObj.signal as AbortSignal | undefined;
    if (signal?.aborted) {
      worked();
      const reason = signal.reason;
      queueMicrotask(() => cb(makeAbortError(reason)));
      return;
    }
    const clean = statOpts(optObj, true);
    const abs = absolutize(given);
    if (signal) {
      worked();
      queueMicrotask(() => {
        queueMicrotask(() => {
          if (signal.aborted) {
            cb(makeAbortError(signal.reason));
            return;
          }
          let result: unknown;
          try {
            result = runPathStat('statSync', given, abs, clean);
          } catch (error) {
            cb(error);
            return;
          }
          cb(null, result);
        });
      });
      return;
    }
    queueValue(cb, () => runPathStat('statSync', given, abs, clean));
  };
  methods.lstat = (target, options, callback) => {
    let cbRaw = callback;
    let optRaw = options;
    if (typeof optRaw === 'function') {
      cbRaw = optRaw;
      optRaw = undefined;
    }
    const cb = requireCb(cbRaw) as ValueCb;
    const given = normalizeGiven(target, 'path', 'lstat');
    const clean = statOpts(optRaw, false);
    const abs = absolutize(given);
    queueValue(cb, () => runPathStat('lstatSync', given, abs, clean));
  };
  methods.fstat = (fd, options, callback) => {
    let cbRaw = callback;
    let optRaw = options;
    if (typeof optRaw === 'function') {
      cbRaw = optRaw;
      optRaw = undefined;
    }
    const cb = requireCb(cbRaw) as ValueCb;
    const descriptor = validateDescriptor(fd);
    const bigint = statOpts(optRaw, false).bigint;
    queueValue(cb, () => runFstat(descriptor, bigint));
  };

  const runStatfs = (given: string, abs: string, bigint: boolean): unknown => {
    const raw = callWithPath('statfsSync', [abs, { bigint }], given);
    if (!record(raw)) throw fault('EPROTO', 'Invalid statfs');
    return toStatFsInstance(raw);
  };
  methods.statfsSync = (target, options) => {
    const given = normalizeGiven(target, 'path', 'statfs');
    return runStatfs(given, absolutize(given), statOpts(options, false).bigint);
  };
  methods.statfs = (target, options, callback) => {
    let cbRaw = callback;
    let optRaw = options;
    if (typeof optRaw === 'function') {
      cbRaw = optRaw;
      optRaw = undefined;
    }
    const cb = requireCb(cbRaw) as ValueCb;
    const given = normalizeGiven(target, 'path', 'statfs');
    const bigint = statOpts(optRaw, false).bigint;
    const abs = absolutize(given);
    queueValue(cb, () => runStatfs(given, abs, bigint));
  };

  // An invalid Date yields NaN, which libuv treats as "omit"; null carries that
  // across syscall transport.
  const seconds = (time: unknown, name: string): number | null => {
    const value = toUnixTimestamp(time, name);
    if (Number.isNaN(value)) return null;
    if (!Number.isFinite(value) || Math.abs(value) > 8.64e12)
      throw outOfRange(name, 'within the supported Date range', value);
    return value;
  };
  methods._toUnixTimestamp = (time, name = 'time') => toUnixTimestamp(time, String(name));
  methods.utimesSync = (target, atime, mtime) => {
    const given = normalizeGiven(target, 'path', 'utime');
    const times = [seconds(atime, 'time'), seconds(mtime, 'time')];
    callWithPath('utimesSync', [absolutize(given), ...times], given);
  };
  methods.lutimesSync = (target, atime, mtime) => {
    const given = normalizeGiven(target, 'path', 'lutime');
    const times = [seconds(atime, 'time'), seconds(mtime, 'time')];
    callWithPath('lutimesSync', [absolutize(given), ...times], given);
  };
  methods.futimesSync = (fd, atime, mtime) => {
    const descriptor = validateDescriptor(fd);
    const times = [seconds(atime, 'atime'), seconds(mtime, 'mtime')];
    call('futimesSync', [descriptor, ...times]);
  };
  methods.utimes = (target, atime, mtime, callback) => {
    const cb = requireCb(callback) as VoidCb;
    const given = normalizeGiven(target, 'path', 'utime');
    const times = [seconds(atime, 'time'), seconds(mtime, 'time')];
    const abs = absolutize(given);
    queueVoid(cb, () => {
      callWithPath('utimesSync', [abs, ...times], given);
    });
  };
  methods.lutimes = (target, atime, mtime, callback) => {
    const cb = requireCb(callback) as VoidCb;
    const given = normalizeGiven(target, 'path', 'lutime');
    const times = [seconds(atime, 'time'), seconds(mtime, 'time')];
    const abs = absolutize(given);
    queueVoid(cb, () => {
      callWithPath('lutimesSync', [abs, ...times], given);
    });
  };
  methods.futimes = (fd, atime, mtime, callback) => {
    const times = [seconds(atime, 'atime'), seconds(mtime, 'mtime')];
    const cb = requireCb(callback) as VoidCb;
    const descriptor = validateDescriptor(fd);
    queueVoid(cb, () => {
      call('futimesSync', [descriptor, ...times]);
    });
  };

  methods.closeSync = (fd) => {
    const descriptor = validateDescriptor(fd);
    const result = call('closeSync', [descriptor]);
    stdioHooks?.onCloseFd?.(descriptor);
    return result;
  };
  methods.close = (fd, callback) => {
    const cb = (callback === undefined ? defaultCloseCallback : requireCb(callback)) as VoidCb;
    const descriptor = validateDescriptor(fd);
    queueVoid(cb, () => {
      methods.closeSync(descriptor);
    });
  };

  methods.lseekSync = (fd, offset, whence = SEEK_SET) => call('lseekSync', [fd, offset, whence]);
  methods.lseek = (...args) => {
    const cb = requireCb(args.pop()) as ValueCb;
    queueValue(cb, () => methods.lseekSync(...args));
  };

  const asByteView = (value: ArrayBufferView): Uint8Array =>
    value instanceof Uint8Array
      ? value
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);

  const runWriteBuffer = (
    fd: number,
    view: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number => {
    const writeLimit = resourceLimits().filesystem.descriptorWriteBytes;
    if (length > writeLimit)
      throw fault('E2BIG', `Write exceeds ${writeLimit} byte limit`, {
        limit: writeLimit,
        actual: length,
      });
    let total = 0;
    do {
      const chunk = view.subarray(offset + total, offset + length);
      const count = call('writeSync', [
        fd,
        chunk,
        0,
        chunk.length,
        position !== null ? position + total : null,
        ...(appendHint !== undefined ? [appendHint] : []),
      ]);
      if (record(count) && (count.outputStream === 'stdout' || count.outputStream === 'stderr')) {
        stdioHooks?.writeOutput?.(count.outputStream, chunk);
        total += chunk.byteLength;
        break;
      }
      if (
        typeof count !== 'number' ||
        !Number.isInteger(count) ||
        count < 0 ||
        count > chunk.length
      )
        throw fault('EPROTO', 'Invalid write reply');
      total += count;
      if (count < chunk.length || chunk.length === 0) break;
    } while (total < length);
    return total;
  };

  const encodeWriteString = (input: string, encoding: unknown): Uint8Array => {
    if (typeof encoding === 'string' && encoding.toLowerCase() === 'hex' && input.length % 2 !== 0)
      throw invalidArgValue('encoding', encoding, `is invalid for data of length ${input.length}`);
    const enc = typeof encoding === 'string' && Buffer.isEncoding(encoding) ? encoding : 'utf8';
    return Buffer.from(input, enc);
  };

  const parseWritePosition = (position: unknown, length: number): number | null => {
    if (position == null) return null;
    return validatePosition(position, 'position', length);
  };

  methods.writeSync = (fd, input, offsetOrOptions, length, position) => {
    if (ArrayBuffer.isView(input)) {
      let off: unknown = offsetOrOptions;
      let len: unknown = length;
      let pos: unknown = position;
      if (typeof off === 'object') {
        const obj = (off ?? {}) as Record<string, unknown>;
        off = obj.offset === undefined ? 0 : obj.offset;
        len =
          obj.length === undefined
            ? typeof off === 'number'
              ? input.byteLength - off
              : undefined
            : obj.length;
        pos = obj.position === undefined ? null : obj.position;
      }
      if (off == null) {
        off = 0;
      } else {
        validateInteger(off, 'offset', 0, Number.MAX_SAFE_INTEGER);
      }
      const resolvedOff = off as number;
      const resolvedLen = typeof len !== 'number' ? input.byteLength - resolvedOff : len;
      validateOffsetLengthWrite(resolvedOff, resolvedLen, input.byteLength);
      const descriptor = validateDescriptor(fd);
      const resolvedPos = parseWritePosition(pos, resolvedLen);
      return runWriteBuffer(descriptor, asByteView(input), resolvedOff, resolvedLen, resolvedPos);
    }
    if (typeof input !== 'string')
      throw invalidArgType(
        'buffer',
        'of type string or an instance of Buffer, TypedArray, or DataView',
        input,
      );
    const bytes = encodeWriteString(input, length);
    const descriptor = validateDescriptor(fd);
    // Node's string overload treats non-safe/negative/NaN positions as null cursor writes.
    const strPos =
      typeof offsetOrOptions === 'number' &&
      Number.isSafeInteger(offsetOrOptions) &&
      offsetOrOptions >= 0
        ? offsetOrOptions
        : null;
    return runWriteBuffer(descriptor, bytes, 0, bytes.byteLength, strPos);
  };

  methods.write = (fd, input, offsetOrOptions, length, position, callback) => {
    const descriptor = validateDescriptor(fd);
    if (ArrayBuffer.isView(input)) {
      const cb = requireCb(callback || position || length || offsetOrOptions) as (
        err: unknown,
        written: number,
        buf: unknown,
      ) => void;
      let off: unknown = offsetOrOptions;
      let len: unknown = length;
      let pos: unknown = position;
      if (typeof off === 'object') {
        const obj = (off ?? {}) as Record<string, unknown>;
        off = obj.offset === undefined ? 0 : obj.offset;
        len =
          obj.length === undefined
            ? typeof off === 'number'
              ? input.byteLength - off
              : undefined
            : obj.length;
        pos = obj.position === undefined ? null : obj.position;
      }
      if (off == null || typeof off === 'function') {
        off = 0;
      } else {
        validateInteger(off, 'offset', 0, Number.MAX_SAFE_INTEGER);
      }
      const resolvedOff = off as number;
      const resolvedLen = typeof len !== 'number' ? input.byteLength - resolvedOff : len;
      if (typeof pos !== 'number' && typeof pos !== 'bigint') pos = null;
      validateOffsetLengthWrite(resolvedOff, resolvedLen, input.byteLength);
      const resolvedPos = parseWritePosition(pos, resolvedLen);
      const view = asByteView(input);
      worked();
      queueMicrotask(() => {
        let written = 0;
        try {
          written = runWriteBuffer(descriptor, view, resolvedOff, resolvedLen, resolvedPos);
        } catch (error) {
          cb(error, 0, input);
          return;
        }
        cb(null, written, input);
      });
      return;
    }
    if (typeof input !== 'string')
      throw invalidArgType(
        'buffer',
        'of type string or an instance of Buffer, TypedArray, or DataView',
        input,
      );
    let pos: unknown = offsetOrOptions;
    let enc: unknown = length;
    let cbRaw: unknown = position;
    if (typeof cbRaw !== 'function') {
      if (typeof pos === 'function') {
        cbRaw = pos;
        pos = null;
      } else {
        cbRaw = enc;
      }
      enc = 'utf8';
    }
    const bytes = encodeWriteString(input, enc);
    const cb = requireCb(cbRaw) as (err: unknown, written: number, buf: unknown) => void;
    const strPos = typeof pos === 'number' && Number.isSafeInteger(pos) && pos >= 0 ? pos : null;
    worked();
    queueMicrotask(() => {
      let written = 0;
      try {
        written = runWriteBuffer(descriptor, bytes, 0, bytes.byteLength, strPos);
      } catch (error) {
        cb(error, 0, input);
        return;
      }
      cb(null, written, input);
    });
  };
  Object.defineProperty(methods.write, kCustomPromisifyArgsSymbol, {
    value: ['bytesWritten', 'buffer'],
    enumerable: false,
  });

  const encodeWholeFile = (data: unknown, encoding: unknown): Uint8Array => {
    if (ArrayBuffer.isView(data)) return asByteView(data);
    if (typeof data !== 'string')
      throw invalidArgType(
        'data',
        'of type string or an instance of Buffer, TypedArray, or DataView',
        data,
      );
    const enc = encoding || 'utf8';
    if (enc === 'buffer') throw unknownBufferEncoding();
    if (typeof enc !== 'string' || !Buffer.isEncoding(enc))
      throw invalidArgValue('encoding', enc, 'is invalid encoding');
    return Buffer.from(data, enc);
  };

  interface PreparedWrite {
    bytes: Uint8Array;
    flush: boolean;
    signal: AbortSignal | undefined;
    userFd: number | undefined;
    given: string;
    flag: string | number;
    mode: number;
  }
  const prepareWrite = (
    target: unknown,
    data: unknown,
    options: unknown,
    defaultFlag: 'w' | 'a',
  ): PreparedWrite => {
    const opts = getOptions(options, {
      encoding: 'utf8',
      mode: 0o666,
      flag: defaultFlag,
      flush: false,
    });
    const flush = opts.flush ?? false;
    validateBoolean(flush, 'options.flush');
    const bytes = encodeWholeFile(data, opts.encoding);
    const signal = opts.signal as AbortSignal | undefined;
    if (isFd(target)) {
      return {
        bytes,
        flush: flush as boolean,
        signal,
        userFd: Object.is(target, -0) ? 0 : target,
        given: '',
        flag: defaultFlag,
        mode: 0o666,
      };
    }
    const flag = validateFlags(opts.flag || defaultFlag, defaultFlag);
    const mode = parseFileMode(opts.mode, 'mode', 0o666) & 0o7777;
    const given = normalizeGiven(target, 'path', 'open');
    return { bytes, flush: flush as boolean, signal, userFd: undefined, given, flag, mode };
  };

  const checkWriteLimit = (bytes: Uint8Array): void => {
    const writeLimit = resourceLimits().filesystem.descriptorWriteBytes;
    if (bytes.byteLength > writeLimit)
      throw fault('E2BIG', `Write exceeds ${writeLimit} byte limit`, {
        limit: writeLimit,
        actual: bytes.byteLength,
      });
  };

  const writeAllSyncFd = (fd: number, bytes: Uint8Array): void => {
    let written = 0;
    while (written < bytes.byteLength) {
      const count = runWriteBuffer(fd, bytes, written, bytes.byteLength - written, null);
      if (count <= 0) throw fault('EIO', 'File write stalled');
      written += count;
    }
  };

  const doFsyncSync = (fd: number): void => {
    const mod = getModule?.();
    const fn = mod && typeof mod.fsyncSync === 'function' ? mod.fsyncSync : methods.fsyncSync;
    Reflect.apply(fn as (...args: unknown[]) => unknown, mod ?? methods, [fd]);
  };

  const runWriteFileSync = (
    prep: PreparedWrite,
    opName: 'writeFileSync' | 'appendFileSync',
  ): void => {
    checkWriteLimit(prep.bytes);
    if (prep.userFd !== undefined) {
      // Node's fd write loop skips zero-length payloads entirely, ignoring bad/rdonly fds.
      if (prep.bytes.byteLength > 0) {
        if (prep.userFd < 0) throw nodeError('EBADF', 'write');
        writeAllSyncFd(prep.userFd, prep.bytes);
      }
      if (prep.flush) doFsyncSync(prep.userFd);
      return;
    }
    const abs = absolutize(prep.given);
    if (prep.flush) {
      const fd = callWithPath('openSync', [abs, prep.flag, prep.mode], prep.given) as number;
      try {
        if (prep.bytes.byteLength > 0) writeAllSyncFd(fd, prep.bytes);
        doFsyncSync(fd);
      } finally {
        methods.closeSync(fd);
      }
      return;
    }
    callWithPath(opName, [abs, prep.bytes, { flag: prep.flag, mode: prep.mode }], prep.given);
  };

  methods.writeFileSync = (target, data, options) => {
    runWriteFileSync(prepareWrite(target, data, options, 'w'), 'writeFileSync');
  };
  methods.appendFileSync = (target, data, options) => {
    runWriteFileSync(prepareWrite(target, data, options, 'a'), 'appendFileSync');
  };

  const runWriteFileAsync = (
    target: unknown,
    data: unknown,
    options: unknown,
    callback: unknown,
    defaultFlag: 'w' | 'a',
    opName: 'writeFileSync' | 'appendFileSync',
  ): void => {
    const cb = requireCb(callback || options) as VoidCb;
    const prep = prepareWrite(target, data, options, defaultFlag);
    if (prep.userFd !== undefined && prep.userFd < 0) validateDescriptor(prep.userFd);
    if (prep.signal?.aborted) {
      worked();
      const reason = prep.signal.reason;
      queueMicrotask(() => cb(makeAbortError(reason)));
      return;
    }
    const abs = prep.userFd === undefined ? absolutize(prep.given) : '';
    const execute = () => {
      if (prep.signal?.aborted) {
        cb(makeAbortError(prep.signal.reason));
        return;
      }
      if (!prep.flush) {
        try {
          checkWriteLimit(prep.bytes);
          if (prep.userFd !== undefined) {
            if (prep.bytes.byteLength > 0) writeAllSyncFd(prep.userFd, prep.bytes);
          } else {
            callWithPath(
              opName,
              [abs, prep.bytes, { flag: prep.flag, mode: prep.mode }],
              prep.given,
            );
          }
        } catch (error) {
          cb(error);
          return;
        }
        cb(null);
        return;
      }
      let fd: number;
      let owned = false;
      try {
        checkWriteLimit(prep.bytes);
        if (prep.userFd !== undefined) {
          fd = prep.userFd;
        } else {
          fd = callWithPath('openSync', [abs, prep.flag, prep.mode], prep.given) as number;
          owned = true;
        }
        if (prep.bytes.byteLength > 0) writeAllSyncFd(fd, prep.bytes);
      } catch (error) {
        if (owned) {
          try {
            methods.closeSync(fd!);
          } catch {
            // Best-effort close on failed write.
          }
        }
        cb(error);
        return;
      }
      const mod = getModule?.();
      const fsyncFn = mod && typeof mod.fsync === 'function' ? mod.fsync : methods.fsync;
      let dispatched = false;
      try {
        Reflect.apply(fsyncFn as (...args: unknown[]) => unknown, mod ?? methods, [
          fd,
          (syncErr: unknown) => {
            if (dispatched) return;
            dispatched = true;
            if (owned) {
              owned = false;
              try {
                methods.closeSync(fd);
              } catch (closeErr) {
                cb(syncErr ?? closeErr);
                return;
              }
            }
            cb(syncErr ?? null);
          },
        ]);
      } catch (error) {
        if (dispatched) throw error;
        dispatched = true;
        if (owned) {
          owned = false;
          try {
            methods.closeSync(fd);
          } catch {
            // Best-effort close on failed fsync dispatch.
          }
        }
        cb(error);
      }
    };
    worked();
    if (prep.signal) queueMicrotask(() => queueMicrotask(execute));
    else queueMicrotask(execute);
  };

  methods.writeFile = (target, data, options, callback) => {
    runWriteFileAsync(target, data, options, callback, 'w', 'writeFileSync');
  };
  methods.appendFile = (target, data, options, callback) => {
    runWriteFileAsync(target, data, options, callback, 'a', 'appendFileSync');
  };

  const runReadBuffer = (
    fd: number,
    view: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number => {
    if (length > descriptorReadLimit)
      throw fault('E2BIG', `Read exceeds ${descriptorReadLimit} byte limit`, {
        limit: descriptorReadLimit,
        actual: length,
      });
    if (length === 0) return 0;
    const noBlock = fd === 0 && suppressStdinBlock > 0;
    let result: unknown;
    let waitState: { since: number; key: string } | undefined;
    for (;;) {
      const epoch = !noBlock && fd === 0 ? stdioHooks?.loadStdinEpoch?.() : undefined;
      try {
        result = call('readSync', [
          fd,
          null,
          0,
          length,
          position,
          ...(noBlock && suppressStdinEof > 0 ? ['noEof'] : []),
        ]);
        break;
      } catch (error) {
        if (
          epoch !== undefined &&
          stdioHooks?.waitStdin &&
          record(error) &&
          error.code === 'EAGAIN'
        ) {
          waitState ??= { since: 0, key: '' };
          stdioHooks.waitStdin(epoch, waitState);
          continue;
        }
        throw error;
      }
    }
    if (
      !record(result) ||
      !(result.buffer instanceof Uint8Array) ||
      typeof result.bytesRead !== 'number' ||
      !Number.isInteger(result.bytesRead) ||
      result.bytesRead < 0 ||
      result.bytesRead > length ||
      result.buffer.length !== result.bytesRead
    )
      throw fault('EPROTO', 'Invalid read reply');
    if (result.bytesRead > 0) view.set(result.buffer, offset);
    return result.bytesRead;
  };

  methods.readSync = (...args) => {
    const fd = args[0];
    const target = args[1];
    validateBuffer(target);
    let off: unknown = args[2];
    let len: unknown = args[3];
    let pos: unknown = args[4];
    if (args.length <= 3 || typeof off === 'object') {
      if (off !== undefined) validateNullableOptions(off);
      const obj = (off ?? {}) as Record<string, unknown>;
      off = obj.offset === undefined ? 0 : obj.offset;
      len =
        obj.length === undefined
          ? typeof off === 'number'
            ? target.byteLength - off
            : undefined
          : obj.length;
      pos = obj.position === undefined ? null : obj.position;
    }
    if (off === undefined) {
      off = 0;
    } else {
      validateInteger(off, 'offset', 0, Number.MAX_SAFE_INTEGER);
    }
    const resolvedOff = off as number;
    const resolvedLen = (len as number) | 0;
    const resolvedPos = pos == null ? null : validatePosition(pos, 'position', resolvedLen);
    if (resolvedLen === 0) return 0;
    if (target.byteLength === 0)
      throw invalidArgValue('buffer', target, 'is empty and cannot be written');
    validateOffsetLengthRead(resolvedOff, resolvedLen, target.byteLength);
    const descriptor = validateDescriptor(fd);
    return runReadBuffer(descriptor, asByteView(target), resolvedOff, resolvedLen, resolvedPos);
  };

  methods.read = (...args) => {
    const descriptor = validateDescriptor(args[0]);
    let buffer: unknown = args[1];
    let off: unknown = args[2];
    let len: unknown = args[3];
    let pos: unknown = args[4];
    let cbRaw: unknown = args[5];
    if (args.length <= 4) {
      let params: unknown = null;
      if (args.length === 4) {
        validateNullableOptions(off);
        cbRaw = len;
        params = off;
      } else if (args.length === 3) {
        if (!ArrayBuffer.isView(buffer)) {
          params = buffer;
          const pbuf =
            params != null && typeof params === 'object'
              ? (params as Record<string, unknown>).buffer
              : undefined;
          buffer = pbuf === undefined ? Buffer.alloc(16384) : pbuf;
        }
        cbRaw = off;
      } else {
        cbRaw = buffer;
        buffer = Buffer.alloc(16384);
      }
      if (params !== undefined) validateNullableOptions(params);
      const obj = (params ?? {}) as Record<string, unknown>;
      off = obj.offset === undefined ? 0 : obj.offset;
      len =
        obj.length === undefined
          ? ArrayBuffer.isView(buffer) && typeof off === 'number'
            ? buffer.byteLength - off
            : undefined
          : obj.length;
      pos = obj.position === undefined ? null : obj.position;
    }
    validateBuffer(buffer);
    const cb = requireCb(cbRaw) as (err: unknown, count: number, buf: unknown) => void;
    if (off == null) {
      off = 0;
    } else {
      validateInteger(off, 'offset', 0, Number.MAX_SAFE_INTEGER);
    }
    const resolvedOff = off as number;
    const resolvedLen = (len as number) | 0;
    const resolvedPos = pos == null ? null : validatePosition(pos, 'position', resolvedLen);
    if (resolvedLen === 0) {
      worked();
      queueMicrotask(() => cb(null, 0, buffer));
      return;
    }
    if (buffer.byteLength === 0)
      throw invalidArgValue('buffer', buffer, 'is empty and cannot be written');
    validateOffsetLengthRead(resolvedOff, resolvedLen, buffer.byteLength);
    if (stdioHooks?.asyncRead && stdioHooks.isAsyncStdin?.(descriptor)) {
      worked();
      if (resolvedPos !== null) {
        queueMicrotask(() => cb(nodeError('ESPIPE', 'read'), 0, buffer));
        return;
      }
      stdioHooks.asyncRead(buffer, resolvedOff, resolvedLen, (err, count, buf) =>
        cb(err, count, buf),
      );
      return;
    }
    const view = asByteView(buffer);
    worked();
    queueMicrotask(() => {
      let count = 0;
      try {
        count = runReadBuffer(descriptor, view, resolvedOff, resolvedLen, resolvedPos);
      } catch (error) {
        cb(error, 0, buffer);
        return;
      }
      cb(null, count, buffer);
    });
  };
  Object.defineProperty(methods.read, kCustomPromisifyArgsSymbol, {
    value: ['bytesRead', 'buffer'],
    enumerable: false,
  });

  const readFileFromFd = (fd: number, owned: boolean, encoding: unknown): Buffer | string => {
    try {
      const stat = methods.fstatSync(fd);
      if (!record(stat) || typeof stat.size !== 'number')
        throw fault('EPROTO', 'Invalid file size');
      if (typeof stat.isDirectory === 'function' && (stat.isDirectory as () => boolean)())
        throw nodeError('EISDIR', 'read');
      const limit = resourceLimits().filesystem.fileReadBytes;
      if (owned && stat.size > limit)
        throw fault('E2BIG', `File exceeds ${limit} byte read limit`, {
          limit,
          actual: stat.size,
        });
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const step = Math.max(
          1,
          Math.min(
            total < stat.size ? stat.size - total : 64 * 1024,
            descriptorReadLimit,
            Math.max(1, limit - total + 1),
          ),
        );
        const chunk = Buffer.alloc(step);
        let count: number;
        try {
          count = runReadBuffer(fd, chunk, 0, chunk.length, null);
        } catch (error) {
          if (total > 0 && record(error) && error.code === 'EAGAIN') break;
          throw error;
        }
        if (!count) break;
        total += count;
        if (total > limit)
          throw fault('E2BIG', `File exceeds ${limit} byte read limit`, {
            limit,
            actual: total,
          });
        chunks.push(count === chunk.length ? chunk : Buffer.from(chunk.subarray(0, count)));
      }
      const bytes =
        chunks.length === 1 && chunks[0]!.byteLength === total
          ? Buffer.from(chunks[0]!.buffer, chunks[0]!.byteOffset, total)
          : Buffer.concat(chunks, total);
      if (encoding === 'buffer') throw unknownBufferEncoding();
      return typeof encoding === 'string' && encoding.length > 0 && Buffer.isEncoding(encoding)
        ? bytes.toString(encoding)
        : bytes;
    } finally {
      if (owned) methods.closeSync(fd);
    }
  };

  methods.readFileSync = (filename, options) => {
    const opts = getOptions(options, { flag: 'r' });
    if (isFd(filename)) {
      const descriptor = validateDescriptor(filename);
      return readFileFromFd(descriptor, false, opts.encoding);
    }
    const flag = validateFlags(opts.flag, 'r');
    const given = normalizeGiven(filename, 'path', 'open');
    const raw = callWithPath(
      'readFileSync',
      flag === 'r' ? [absolutize(given)] : [absolutize(given), { flag }],
      given,
    );
    if (!(raw instanceof Uint8Array)) throw fault('EPROTO', 'Invalid read result');
    const encoding = opts.encoding;
    if (encoding === 'buffer') throw unknownBufferEncoding();
    const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    return typeof encoding === 'string' && encoding.length > 0 && Buffer.isEncoding(encoding)
      ? bytes.toString(encoding)
      : bytes;
  };

  methods.readFile = (filename, options, callback) => {
    const cb = requireCb(callback || options) as ValueCb;
    const opts = getOptions(options, { flag: 'r' });
    const signal = opts.signal as AbortSignal | undefined;
    const encoding = opts.encoding;
    const userFd = isFd(filename) ? (Object.is(filename, -0) ? 0 : filename) : undefined;
    if (userFd !== undefined && stdioHooks?.asyncRead && stdioHooks.isAsyncStdin?.(userFd)) {
      if (signal?.aborted) {
        worked();
        const reason = signal.reason;
        queueMicrotask(() => cb(makeAbortError(reason)));
        return;
      }
      const asyncRead = stdioHooks.asyncRead;
      worked();
      const limit = resourceLimits().filesystem.fileReadBytes;
      const chunks: Uint8Array[] = [];
      let total = 0;
      let done = false;
      let cancelCurrent: (() => void) | undefined;
      const onAbort = () => {
        if (done) return;
        done = true;
        const cancel = cancelCurrent;
        cancelCurrent = undefined;
        cancel?.();
        if (signal && typeof signal.removeEventListener === 'function')
          signal.removeEventListener('abort', onAbort);
        const reason = signal?.reason;
        worked();
        queueMicrotask(() => cb(makeAbortError(reason)));
      };
      if (signal && typeof signal.addEventListener === 'function')
        signal.addEventListener('abort', onAbort, { once: true });
      const finish = (err: unknown, out?: unknown) => {
        if (done) return;
        done = true;
        cancelCurrent = undefined;
        if (signal && typeof signal.removeEventListener === 'function')
          signal.removeEventListener('abort', onAbort);
        if (err) cb(err);
        else cb(null, out);
      };
      const pump = () => {
        if (done) return;
        const step = Math.max(1, Math.min(64 * 1024, descriptorReadLimit, limit - total + 1));
        const chunk = Buffer.alloc(step);
        let settled = false;
        try {
          const maybeCancel = asyncRead(chunk, 0, step, (err, count) => {
            settled = true;
            cancelCurrent = undefined;
            if (done) return;
            if (signal?.aborted) {
              finish(makeAbortError(signal.reason));
              return;
            }
            if (err) {
              finish(err);
              return;
            }
            if (!count) {
              const bytes = Buffer.concat(chunks, total);
              let out: unknown;
              try {
                if (encoding === 'buffer') throw unknownBufferEncoding();
                out =
                  typeof encoding === 'string' && encoding.length > 0 && Buffer.isEncoding(encoding)
                    ? bytes.toString(encoding)
                    : bytes;
              } catch (decodeErr) {
                finish(decodeErr);
                return;
              }
              finish(null, out);
              return;
            }
            total += count;
            if (total > limit) {
              finish(
                fault('E2BIG', `File exceeds ${limit} byte read limit`, {
                  limit,
                  actual: total,
                }),
              );
              return;
            }
            chunks.push(count === step ? chunk : Buffer.from(chunk.subarray(0, count)));
            pump();
          });
          if (!settled && !done && typeof maybeCancel === 'function') cancelCurrent = maybeCancel;
        } catch (err) {
          queueMicrotask(() => finish(err));
        }
      };
      pump();
      return;
    }
    let given = '';
    let abs = '';
    let flag: string | number = 'r';
    if (userFd === undefined) {
      if (signal?.aborted) {
        worked();
        const reason = signal.reason;
        queueMicrotask(() => cb(makeAbortError(reason)));
        return;
      }
      flag = validateFlags(opts.flag, 'r', 'options.flag');
      given = normalizeGiven(filename, 'path', 'open');
      abs = absolutize(given);
    } else if (signal?.aborted) {
      worked();
      const reason = signal.reason;
      queueMicrotask(() => cb(makeAbortError(reason)));
      return;
    }
    const execute = () => {
      if (signal?.aborted) {
        cb(makeAbortError(signal.reason));
        return;
      }
      let out: unknown;
      try {
        if (userFd !== undefined) {
          out = readFileFromFd(validateDescriptor(userFd), false, encoding);
        } else {
          const fd = callWithPath('openSync', [abs, flag, 0o666], given) as number;
          out = readFileFromFd(fd, true, encoding);
        }
      } catch (error) {
        cb(error);
        return;
      }
      if (signal?.aborted) {
        cb(makeAbortError(signal.reason));
        return;
      }
      cb(null, out);
    };
    worked();
    if (signal) queueMicrotask(() => queueMicrotask(execute));
    else queueMicrotask(execute);
  };

  Object.defineProperty(methods, 'withNonblockStdin', {
    value: <T>(fn: () => T, skipEof = true): T => {
      suppressStdinBlock++;
      if (skipEof) suppressStdinEof++;
      try {
        return fn();
      } finally {
        if (skipEof) suppressStdinEof--;
        suppressStdinBlock--;
      }
    },
  });
  Object.defineProperty(methods, 'isAsyncStdin', {
    value: (fd: unknown): boolean =>
      Boolean(stdioHooks?.asyncRead && stdioHooks.isAsyncStdin?.(fd)),
  });
  Object.defineProperty(methods, 'withAppendHint', {
    value: <T>(hint: 'append' | 'noAppend', fn: () => T): T => {
      const prev = appendHint;
      appendHint = hint;
      try {
        return fn();
      } finally {
        appendHint = prev;
      }
    },
  });
  Object.defineProperty(methods, 'stdinWaitHooks', {
    value:
      stdioHooks?.loadStdinEpoch && stdioHooks.waitStdin
        ? { load: stdioHooks.loadStdinEpoch, wait: stdioHooks.waitStdin }
        : undefined,
  });
  Object.defineProperty(methods, 'setEmitWarning', {
    value: (fn: (message: string, type?: string, code?: string) => void): void => {
      emitWarningFn = fn;
    },
  });
  Object.defineProperty(methods, 'setDomainCallbackWrapper', {
    value: (
      fn: ((cb: (...args: unknown[]) => void) => (...args: unknown[]) => void) | undefined,
    ): void => {
      wrapDomainCallback = fn;
    },
  });
  Object.defineProperty(methods, 'setModuleRef', {
    value: (fn: () => Record<string, unknown>): void => {
      getModule = fn;
    },
  });

  // chmod via the fd's inode in the kernel avoids rename/unlink races and also
  // covers inherited or unlinked descriptors with no tracked path.
  const applyFchmod = (fd: number, parsedMode: number): void => {
    try {
      call('fchmodSync', [fd, parsedMode]);
    } catch (error) {
      if (record(error) && error.code === 'EBADF') throw nodeError('EBADF', 'fchmod');
      throw error;
    }
  };
  methods.fchmodSync = (fd, mode) => {
    const descriptor = validateDescriptor(fd);
    const parsedMode = parseFileMode(mode, 'mode') & 0o7777;
    applyFchmod(descriptor, parsedMode);
  };
  methods.fchmod = (fd, mode, callback) => {
    const descriptor = validateDescriptor(fd);
    const parsedMode = parseFileMode(mode, 'mode') & 0o7777;
    const done = requireCb(callback) as VoidCb;
    queueVoid(done, () => applyFchmod(descriptor, parsedMode));
  };

  const promiseForms: Record<string, unknown> = {};
  Object.defineProperty(methods, 'promiseForms', { value: promiseForms });
  Object.defineProperty(methods, 'throughFile', { value: throughFile });
  const copy = createCp(methods, throughFile, cwd, worked);
  methods.cpSync = copy.cpSync;
  methods.cp = copy.cp;
  promiseForms.cp = copy.cpPromise;
  const globbing = createGlob(methods, cwd, worked);
  methods.globSync = globbing.globSync;
  methods.glob = globbing.glob;
  promiseForms.glob = globbing.globPromise;
  const misc = createMisc(methods, throughFile, cwd, worked, emitWarning);
  methods.mkdtempSync = misc.mkdtempSync;
  methods.mkdtemp = misc.mkdtemp;
  methods.mkdtempDisposableSync = misc.mkdtempDisposableSync;
  methods.truncateSync = misc.truncateSync;
  methods.truncate = misc.truncate;
  methods.ftruncateSync = misc.ftruncateSync;
  methods.ftruncate = misc.ftruncate;
  methods.fsyncSync = misc.fsyncSync;
  methods.fsync = misc.fsync;
  methods.fdatasyncSync = misc.fdatasyncSync;
  methods.fdatasync = misc.fdatasync;
  methods.linkSync = misc.linkSync;
  methods.link = misc.link;
  methods.readvSync = misc.readvSync;
  methods.readv = misc.readv;
  methods.writevSync = misc.writevSync;
  methods.writev = misc.writev;
  methods.openAsBlob = misc.openAsBlob;
  for (const name of ['chown', 'lchown', 'fchown']) {
    methods[name + 'Sync'] = misc[(name + 'Sync') as 'chownSync'];
    methods[name] = misc[name as 'chown'];
  }
  Object.assign(promiseForms, misc.promises);
  const directories = createDir((target, options) => methods.readdirSync(target, options));
  methods.opendirSync = (target, options) => directories.opendir(target, options, false);
  methods.opendir = (target, options, callback) => {
    const cbRaw = typeof options === 'function' ? options : callback;
    if (typeof cbRaw !== 'function') throw invalidArgType('callback', 'of type function', cbRaw);
    const cb = cbRaw as ValueCb;
    const settings = typeof options === 'function' ? undefined : options;
    const prepared: PreparedOpendir = prepareOpendir(target, settings);
    queueValue(cb, () => directories.openPrepared(prepared, true));
  };
  methods.Dir = directories.Dir as unknown as (...args: unknown[]) => unknown;
  methods.Stats = Stats as unknown as (...args: unknown[]) => unknown;
  methods.Dirent = Dirent as unknown as (...args: unknown[]) => unknown;
  return methods;
}
