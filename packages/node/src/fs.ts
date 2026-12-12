import { Buffer } from 'buffer';
import path from 'path-browserify';
import { invalidArgType, validateInteger } from './arg-errors';
import { copyFileMode } from './copy-file-mode';
import { DEFAULT_DESCRIPTOR_READ_LIMIT } from './descriptor-read-limit';
import { createDir } from './dir';
import { errorTaxonomy } from './errors';
import { fileURLToPath } from './file-url';
import { createCp } from './fs-cp';
import { ERRNO, nodeError } from './fs-errors';
import { createGlob } from './fs-glob';
import { createMisc } from './fs-misc';
import { Dirent, Stats, toStatsInstance } from './fs-stats';
import type { Syscalls } from './protocol';
import { SEEK_SET, fault, record } from './protocol';
import { resourceLimits } from './resource-policy';

export interface FsStdioHooks {
  writeOutput?: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => void;
  onCloseFd?: (fd: number) => void;
  /** Returns current stdin epoch before a non-blocking attempt; waitStdin then blocks on EAGAIN. */
  loadStdinEpoch?: () => number;
  waitStdin?: (epoch: number, state?: { since: number; key: string }, maxMs?: number) => void;
  /** Async fd-0 routing for callback-form read/readFile and readv/promises when unredirected. */
  isAsyncStdin?: (fd: unknown) => boolean;
  asyncRead?: (
    buffer: ArrayBufferView,
    offset: number,
    length: number,
    callback: (error: Error | null, bytesRead: number, buffer: ArrayBufferView) => void,
  ) => void;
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
  const nullByteError = (label: string) =>
    Object.assign(
      new TypeError(
        `The argument '${label}' must be a string, Uint8Array, or URL without null bytes`,
      ),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
  const normalizeGiven = (value: unknown, label = 'path'): string => {
    const converted = value instanceof URL ? fileURLToPath(value) : value;
    let str: string;
    if (typeof converted === 'string') {
      str = converted;
    } else if (converted instanceof Uint8Array) {
      if (converted.includes(0)) throw nullByteError(label);
      str = Buffer.from(converted.buffer, converted.byteOffset, converted.byteLength).toString(
        'utf8',
      );
    } else {
      throw invalidArgType(label, 'of type string or an instance of Buffer or URL', value);
    }
    if (str.includes('\0')) throw nullByteError(label);
    return str;
  };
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

  const methods: Record<string, (...args: unknown[]) => unknown> = {};
  for (const name of [
    'writeFileSync',
    'appendFileSync',
    'chmodSync',
    'rmdirSync',
    'rmSync',
    'realpathSync',
    'readlinkSync',
    'unlinkSync',
  ]) {
    methods[name] = (...args) => {
      const given = normalizeGiven(args[0]);
      args[0] = absolutize(given);
      const result = callWithPath(name, args, given);
      return result instanceof Uint8Array ? Buffer.from(result) : result;
    };
  }
  methods.renameSync = (oldPath, newPath) => {
    const src = normalizeGiven(oldPath, 'oldPath');
    const dst = normalizeGiven(newPath, 'newPath');
    callWithPath('renameSync', [absolutize(src), absolutize(dst)], src, dst);
  };
  methods.symlinkSync = (target, linkPath, type) => {
    const tgt = normalizeGiven(target, 'target');
    const dst = normalizeGiven(linkPath, 'path');
    callWithPath(
      'symlinkSync',
      type === undefined ? [tgt, absolutize(dst)] : [tgt, absolutize(dst), type],
      tgt,
      dst,
    );
  };
  methods.ftruncateSync = (fd, len) => call('ftruncateSync', [fd, len]);
  methods.openSync = (filename, flags = 'r', mode?: unknown) => {
    const given = normalizeGiven(filename);
    return callWithPath('openSync', [absolutize(given), flags ?? 'r', mode ?? 0o666], given);
  };
  methods.accessSync = (filename, mode = 0) => {
    if (typeof mode !== 'number')
      throw Object.assign(new TypeError('Access mode must be a number'), {
        code: 'ERR_INVALID_ARG_TYPE',
      });
    if (!Number.isInteger(mode) || mode < 0 || mode > 7)
      throw fault('ERR_OUT_OF_RANGE', 'Access mode must be an integer from 0 through 7');
    const given = normalizeGiven(filename);
    callWithPath('accessSync', [absolutize(given), mode], given);
  };
  methods.copyFileSync = (source, destination, mode) => {
    const flags = copyFileMode(mode);
    const src = normalizeGiven(source, 'src');
    const dst = normalizeGiven(destination, 'dest');
    callWithPath('copyFileSync', [absolutize(src), absolutize(dst), flags], src, dst);
  };
  // The raw hard-link syscall; fs-misc validates and reports.
  methods.linkSync = (existing, created) =>
    call('linkSync', [absolutize(normalizeGiven(existing)), absolutize(normalizeGiven(created))]);
  // Both entry points resolve against the same canonical virtual filesystem.
  Object.assign(methods.realpathSync, { native: methods.realpathSync });
  methods.existsSync = (target) => {
    let candidate: string;
    if (typeof target === 'string') {
      candidate = target;
    } else if (target instanceof URL) {
      if (target.protocol !== 'file:') return false;
      try {
        candidate = fileURLToPath(target);
      } catch {
        return false;
      }
    } else if (target instanceof Uint8Array) {
      if (target.includes(0)) return false;
      candidate = Buffer.from(target.buffer, target.byteOffset, target.byteLength).toString('utf8');
    } else {
      return false;
    }
    if (candidate.length === 0 || candidate.includes('\0')) return false;
    try {
      return Boolean(call('existsSync', [absolutize(candidate)]));
    } catch {
      return false;
    }
  };
  methods.mkdirSync = (target, options) => {
    const given = normalizeGiven(target);
    const isAbs = given.length === 0 || path.isAbsolute(given);
    const base = isAbs ? '' : cwd();
    const abs = isAbs ? given : base === '/' ? '/' + given : base + '/' + given;
    const result = callWithPath('mkdirSync', options === undefined ? [abs] : [abs, options], given);
    if (typeof result !== 'string' || isAbs) return result;
    const prefix = base === '/' ? '/' : base + '/';
    if (result.startsWith(prefix) && result.length > prefix.length)
      return result.slice(prefix.length);
    return result;
  };
  methods.readdirSync = (directory, options) => {
    const givenDir = normalizeGiven(directory);
    const absDir = absolutize(givenDir);
    const entries = callWithPath('readdirSync', [absDir, options], givenDir);
    if (!Array.isArray(entries)) throw fault('EPROTO', 'Invalid directory listing');
    if (!record(options) || !options.withFileTypes)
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
  for (const name of ['statSync', 'lstatSync', 'fstatSync']) {
    methods[name] = (...args) => {
      const noEntry = name !== 'fstatSync' && record(args[1]) && args[1].throwIfNoEntry === false;
      let stat: unknown;
      if (name === 'fstatSync') {
        stat = call(name, args);
      } else {
        const given = normalizeGiven(args[0]);
        args[0] = absolutize(given);
        try {
          stat = callWithPath(name, args, given);
        } catch (error) {
          const code = record(error) ? error.code : undefined;
          if (noEntry && (code === 'ENOENT' || (code === 'ENOTDIR' && name === 'statSync')))
            return undefined;
          throw error;
        }
      }
      if (stat == null && noEntry) return undefined;
      if (!record(stat) || (typeof stat.mode !== 'number' && typeof stat.mode !== 'bigint'))
        throw fault('EPROTO', 'Invalid stat');
      return toStatsInstance(stat);
    };
  }
  // Node's toUnixTimestamp: seconds from a numeric string, a finite number
  // (negative means now) or a Date. An invalid Date yields NaN, which libuv
  // treats as "omit"; null carries that across syscall transport.
  const seconds = (time: unknown, name: string) => {
    let value: number;
    if (typeof time === 'string' && !Number.isNaN(Number(time))) value = Number(time);
    else if (typeof time === 'number' && Number.isFinite(time))
      value = time < 0 ? Date.now() / 1000 : time;
    else if (Object.prototype.toString.call(time) === '[object Date]')
      value = Date.prototype.getTime.call(time) / 1000;
    else
      throw Object.assign(
        new TypeError(`The "${name}" argument must be of type number or an instance of Date`),
        { code: 'ERR_INVALID_ARG_TYPE' },
      );
    if (Number.isNaN(value)) return null;
    if (!Number.isFinite(value) || Math.abs(value) > 8.64e12)
      throw fault('ERR_OUT_OF_RANGE', `The "${name}" time is beyond the supported Date range`);
    return value;
  };
  for (const name of ['utimesSync', 'lutimesSync', 'futimesSync'] as const) {
    methods[name] = (target, atime, mtime) => {
      if (name === 'futimesSync') {
        const times = [seconds(atime, 'atime'), seconds(mtime, 'mtime')];
        call(name, [target, ...times]);
        return;
      }
      const given = normalizeGiven(target);
      const times = [seconds(atime, 'atime'), seconds(mtime, 'mtime')];
      callWithPath(name, [absolutize(given), ...times], given);
    };
  }
  methods.closeSync = (...args) => {
    const result = call('closeSync', args);
    if (typeof args[0] === 'number') stdioHooks?.onCloseFd?.(args[0]);
    return result;
  };
  methods.lseekSync = (fd, offset, whence = SEEK_SET) => call('lseekSync', [fd, offset, whence]);
  const asByteView = (value: unknown): Uint8Array | null =>
    value instanceof Uint8Array
      ? value
      : ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : null;
  const maxSafeBig = BigInt(Number.MAX_SAFE_INTEGER);
  const normalizePosition = (pos: unknown): unknown => {
    if (pos === -1 || pos === -1n) return null;
    if (typeof pos === 'bigint' && pos >= 0n && pos <= maxSafeBig) return Number(pos);
    return pos;
  };
  methods.writeSync = (fd, input, offset, length, position) => {
    const writeLimit = resourceLimits().filesystem.descriptorWriteBytes;
    if (typeof input === 'string') {
      if (typeof length === 'string' && length.toLowerCase() === 'hex' && input.length % 2 !== 0)
        throw Object.assign(
          new TypeError(
            `The argument 'encoding' is invalid for data of length ${input.length}. Received '${length}'`,
          ),
          { code: 'ERR_INVALID_ARG_VALUE' },
        );
      const enc = typeof length === 'string' && Buffer.isEncoding(length) ? length : 'utf8';
      const bytes = Buffer.from(input, enc);
      // Node's string overload treats non-safe/negative/NaN positions as null cursor writes.
      const strPos =
        typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : null;
      return methods.writeSync(fd, bytes, 0, bytes.byteLength, strPos);
    }
    const view = asByteView(input);
    offset ??= 0;
    if (length === undefined && view !== null && typeof offset === 'number')
      length = view.byteLength - offset;
    position = normalizePosition(position);
    if (
      view === null ||
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      offset + length > view.byteLength ||
      (position != null &&
        (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0))
    )
      throw fault('EINVAL', 'Invalid descriptor write arguments');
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
        typeof position === 'number' ? position + total : null,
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
  const singleCallBytes = 64 * 1024;
  const wholeFilePayload = (data: unknown, options: unknown): Uint8Array => {
    const encoding =
      typeof options === 'string'
        ? options
        : record(options) && options.encoding !== undefined && options.encoding !== null
          ? options.encoding
          : 'utf8';
    // Node validates encoding for Buffer/TypedArray payloads and fd targets too.
    if (typeof encoding !== 'string' || !Buffer.isEncoding(encoding))
      throw Object.assign(new TypeError("The argument 'encoding' is invalid encoding"), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    if (typeof data === 'string') return Buffer.from(data, encoding);
    const view = asByteView(data);
    if (!view)
      throw invalidArgType(
        'data',
        'of type string or an instance of Buffer, TypedArray, or DataView',
        data,
      );
    return view;
  };
  for (const name of ['writeFileSync', 'appendFileSync'] as const) {
    const singleCall = methods[name];
    methods[name] = (target, data, options) => {
      if (options != null && typeof options !== 'string' && !record(options))
        throw invalidArgType('options', 'of type object or string', options);
      const descriptor =
        typeof target === 'number' &&
        Number.isInteger(target) &&
        target >= -2147483648 &&
        target <= 2147483647;
      if (!descriptor) normalizeGiven(target);
      const normalizedData =
        ArrayBuffer.isView(data) && !(data instanceof Uint8Array)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : data;
      const writeLimit = resourceLimits().filesystem.descriptorWriteBytes;
      const bytes = wholeFilePayload(normalizedData, options);
      if (bytes.byteLength > writeLimit)
        throw fault('E2BIG', `Write exceeds ${writeLimit} byte limit`, {
          limit: writeLimit,
          actual: bytes.byteLength,
        });
      if (descriptor) {
        // Node's fd write loop skips zero-length payloads entirely, ignoring bad/rdonly fds.
        if (bytes.byteLength === 0) return;
        let written = 0;
        while (written < bytes.byteLength) {
          const count = methods.writeSync(target, bytes, written, bytes.byteLength - written, null);
          if (typeof count !== 'number' || count <= 0) throw fault('EIO', 'File write stalled');
          written += count;
        }
        return;
      }
      if (bytes.byteLength <= singleCallBytes) return singleCall(target, normalizedData, options);
      const binaryOptions = record(options)
        ? {
            ...(options.flag !== undefined ? { flag: options.flag } : {}),
            ...(options.mode !== undefined ? { mode: options.mode } : {}),
          }
        : undefined;
      return singleCall(target, bytes, binaryOptions);
    };
  }
  methods.readSync = (fd, target, offset, length, position) => {
    const view = asByteView(target);
    offset ??= 0;
    if (length === undefined && view !== null && typeof offset === 'number')
      length = view.byteLength - offset;
    position = normalizePosition(position);
    if (
      view === null ||
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      offset + length > view.byteLength ||
      (position != null &&
        (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0))
    )
      throw fault('EINVAL', 'Invalid descriptor read arguments');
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
          typeof position === 'number' ? position : null,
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
  methods.readFileSync = (filename, options) => {
    if (options != null && typeof options !== 'string' && !record(options))
      throw Object.assign(new TypeError('Invalid readFile options'), {
        code: 'ERR_INVALID_ARG_TYPE',
      });
    const encoding =
      typeof options === 'string' ? options : record(options) ? options.encoding : null;
    if (encoding != null && (typeof encoding !== 'string' || !Buffer.isEncoding(encoding)))
      throw Object.assign(new TypeError('Unknown encoding'), { code: 'ERR_INVALID_ARG_VALUE' });
    const owned = typeof filename !== 'number';
    const fd = owned
      ? methods.openSync(filename, record(options) ? (options.flag ?? 'r') : 'r')
      : filename;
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
        let count: unknown;
        try {
          count = methods.readSync(fd, chunk, 0, chunk.length, null);
        } catch (error) {
          if (total > 0 && record(error) && error.code === 'EAGAIN') break;
          throw error;
        }
        if (
          typeof count !== 'number' ||
          !Number.isInteger(count) ||
          count < 0 ||
          count > chunk.length
        )
          throw fault('EPROTO', 'Invalid read length');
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
      return typeof encoding === 'string' && Buffer.isEncoding(encoding)
        ? bytes.toString(encoding)
        : bytes;
    } finally {
      if (owned) methods.closeSync(fd);
    }
  };
  for (const [name, method] of Object.entries({ ...methods })) {
    methods[name.slice(0, -4)] = (...args) => {
      const callback = args.pop();
      if (typeof callback !== 'function') throw fault('EINVAL', 'Callback required');
      worked();
      queueMicrotask(() => {
        let result: unknown;
        try {
          result = method(...args);
        } catch (error) {
          callback(error);
          return;
        }
        if (name === 'readSync') callback(null, result, args[1]);
        else callback(null, result);
      });
    };
  }
  const baseRead = methods.read!;
  methods.read = (...args) => {
    const callback = args.pop();
    if (typeof callback !== 'function') throw fault('EINVAL', 'Callback required');
    const cb = callback as (err: unknown, count?: number, buf?: unknown) => void;
    if (stdioHooks?.asyncRead && stdioHooks.isAsyncStdin?.(args[0])) {
      const target = args[1];
      const offset = args[2] ?? 0;
      let length = args[3];
      let position = args[4];
      if (length === undefined && ArrayBuffer.isView(target) && typeof offset === 'number')
        length = target.byteLength - offset;
      position = normalizePosition(position);
      if (
        !ArrayBuffer.isView(target) ||
        typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        typeof length !== 'number' ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        offset + length > target.byteLength ||
        (position != null &&
          (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0))
      )
        throw fault('EINVAL', 'Invalid descriptor read arguments');
      worked();
      if (length === 0) {
        queueMicrotask(() => cb(null, 0, target));
        return;
      }
      if (position != null) {
        queueMicrotask(() => cb(nodeError('ESPIPE', 'read'), 0, target));
        return;
      }
      stdioHooks.asyncRead(target, offset, length, (err, count, buf) => cb(err, count, buf));
      return;
    }
    baseRead(...args, callback);
  };
  const baseReadFile = methods.readFile!;
  methods.readFile = (...args) => {
    const callback = args.pop();
    if (typeof callback !== 'function') throw fault('EINVAL', 'Callback required');
    const cb = callback as (err: unknown, data?: unknown) => void;
    if (stdioHooks?.asyncRead && stdioHooks.isAsyncStdin?.(args[0])) {
      const options = args[1];
      let earlyErr: unknown;
      if (options != null && typeof options !== 'string' && !record(options))
        earlyErr = Object.assign(new TypeError('Invalid readFile options'), {
          code: 'ERR_INVALID_ARG_TYPE',
        });
      const encoding =
        typeof options === 'string' ? options : record(options) ? options.encoding : null;
      if (
        !earlyErr &&
        encoding != null &&
        (typeof encoding !== 'string' || !Buffer.isEncoding(encoding))
      )
        earlyErr = Object.assign(new TypeError('Unknown encoding'), {
          code: 'ERR_INVALID_ARG_VALUE',
        });
      const asyncRead = stdioHooks.asyncRead;
      worked();
      if (earlyErr) {
        queueMicrotask(() => cb(earlyErr));
        return;
      }
      const limit = resourceLimits().filesystem.fileReadBytes;
      const chunks: Uint8Array[] = [];
      let total = 0;
      const pump = () => {
        const step = Math.max(1, Math.min(64 * 1024, descriptorReadLimit, limit - total + 1));
        const chunk = Buffer.alloc(step);
        try {
          asyncRead(chunk, 0, step, (err, count) => {
            if (err) {
              cb(err);
              return;
            }
            if (!count) {
              const bytes = Buffer.concat(chunks, total);
              let out: unknown;
              try {
                out =
                  typeof encoding === 'string' && Buffer.isEncoding(encoding)
                    ? bytes.toString(encoding)
                    : bytes;
              } catch (decodeErr) {
                cb(decodeErr);
                return;
              }
              cb(null, out);
              return;
            }
            total += count;
            if (total > limit) {
              cb(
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
        } catch (err) {
          queueMicrotask(() => cb(err));
        }
      };
      pump();
      return;
    }
    baseReadFile(...args, callback);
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
  Object.assign(methods.realpath, { native: methods.realpath });

  const parseChmodMode = (mode: unknown): number => {
    if (typeof mode === 'string') {
      if (!/^[0-7]+$/.test(mode))
        throw Object.assign(new TypeError("The argument 'mode' is invalid"), {
          code: 'ERR_INVALID_ARG_VALUE',
        });
      const parsed = Number.parseInt(mode, 8);
      validateInteger(parsed, 'mode', 0, 0xffffffff);
      return parsed & 0o7777;
    }
    validateInteger(mode, 'mode', 0, 0xffffffff);
    return (mode as number) & 0o7777;
  };
  const validateDescriptor = (fd: unknown): number => {
    if (Object.is(fd, -0)) return 0;
    validateInteger(fd, 'fd', 0, 2147483647);
    return fd as number;
  };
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
    const parsedMode = parseChmodMode(mode);
    applyFchmod(descriptor, parsedMode);
  };
  methods.fchmod = (fd, mode, callback) => {
    const descriptor = validateDescriptor(fd);
    const parsedMode = parseChmodMode(mode);
    if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
    const done = callback as (err: unknown) => void;
    worked();
    queueMicrotask(() => {
      try {
        applyFchmod(descriptor, parsedMode);
      } catch (error) {
        done(error);
        return;
      }
      done(null);
    });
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
  const misc = createMisc(methods, throughFile, cwd, worked);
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
    const done = typeof options === 'function' ? options : callback;
    if (typeof done !== 'function')
      throw fault('ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function');
    const settings = typeof options === 'function' ? undefined : options;
    worked();
    queueMicrotask(() => {
      let dir: unknown;
      try {
        dir = directories.opendir(target, settings, true);
      } catch (error) {
        done(error);
        return;
      }
      done(null, dir);
    });
  };
  methods.Dir = directories.Dir as unknown as (...args: unknown[]) => unknown;
  methods.Stats = Stats as unknown as (...args: unknown[]) => unknown;
  methods.Dirent = Dirent as unknown as (...args: unknown[]) => unknown;
  return methods;
}
