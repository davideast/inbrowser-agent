import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import path from 'path-browserify';
import {
  getFsOptions,
  invalidArgType,
  invalidArgValue,
  validateBoolean,
  validatedPath,
} from './arg-errors';
import { ERRNO, decodeValidatedPath, nodeError } from './fs-errors';
import { GLOBSTAR, Matcher } from './glob-match';
import { type Syscalls, VERSION, fault, record } from './protocol';

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);

const regExpSourceGet = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')?.get;

function isRegExp(value: unknown): value is RegExp {
  if (value instanceof RegExp) return true;
  if (value === null || typeof value !== 'object' || !regExpSourceGet) return false;
  try {
    regExpSourceGet.call(value);
    return true;
  } catch {
    return false;
  }
}

function validateIgnoreEntry(value: unknown, name: string): void {
  if (typeof value === 'string') {
    if (value.length === 0) throw invalidArgValue(name, value, 'must be a non-empty string');
    return;
  }
  if (typeof value === 'function' || isRegExp(value)) return;
  throw invalidArgType(name, 'one of type string or function or an instance of RegExp', value);
}

export function validateIgnoreOption(ignore: unknown, name = 'options.ignore'): void {
  if (ignore == null) return;
  if (Array.isArray(ignore)) {
    for (let i = 0; i < ignore.length; i++) validateIgnoreEntry(ignore[i], `${name}[${i}]`);
    return;
  }
  validateIgnoreEntry(ignore, name);
}

export function createIgnoreMatcher(ignore: unknown): ((filename: string) => boolean) | null {
  if (ignore == null) return null;
  const list = Array.isArray(ignore) ? ignore : [ignore];
  if (list.length === 0) return null;
  const compiled: Array<(filename: string) => boolean> = [];
  for (const matcher of list) {
    if (typeof matcher === 'string') {
      const mm = new Matcher(matcher);
      // matchBase: slash-free brace expansions match the trailing path segment.
      const baseSegs = mm.set.filter((s) => s.length === 1).map((s) => s[0]!);
      compiled.push((filename) => {
        if (filename === '') return false;
        if (mm.match(filename)) return true;
        if (baseSegs.length === 0 || !filename.includes('/')) return false;
        const base = path.basename(filename);
        if (base === '') return false;
        for (const seg of baseSegs) {
          if (seg === GLOBSTAR) {
            if (!base.startsWith('.')) return true;
          } else if (typeof seg === 'string') {
            if (base === seg) return true;
          } else if (seg.test(base)) {
            return true;
          }
        }
        return false;
      });
    } else if (isRegExp(matcher)) {
      compiled.push((filename) => {
        if (matcher.global || matcher.sticky) matcher.lastIndex = 0;
        return RegExp.prototype.exec.call(matcher, filename) !== null;
      });
    } else if (typeof matcher === 'function') {
      const fn = matcher as (filename: string) => unknown;
      compiled.push((filename) => Boolean(fn(filename)));
    }
  }
  return (filename: string): boolean => {
    for (const check of compiled) if (check(filename)) return true;
    return false;
  };
}

function shouldIgnore(
  matcher: (filename: string) => boolean,
  filename: string,
  recursive: boolean,
): boolean {
  if (recursive) {
    // Mirror shallow-to-deep recursive pruning: an ignored ancestor excludes descendants.
    let idx = filename.indexOf('/');
    while (idx !== -1) {
      if (idx > 0 && matcher(filename.slice(0, idx))) return true;
      idx = filename.indexOf('/', idx + 1);
    }
  }
  return matcher(filename);
}

export function createWatch(
  sys: Syscalls,
  port: MessagePort,
  cwd: () => string,
  retain: () => void,
  release: () => void,
  capture?: (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
) {
  const deliveries = new Map<number, (message: unknown) => unknown>();
  let nextId = 0;
  port.addEventListener('message', (event: MessageEvent<unknown>) => {
    const message = event.data;
    if (
      !record(message) ||
      message.version !== VERSION ||
      message.type !== 'watch' ||
      typeof message.id !== 'number'
    )
      return;
    const handler = deliveries.get(message.id);
    if (!handler) return;
    pendingAcks.set(message.id, (pendingAcks.get(message.id) ?? 0) + 1);
    pendingTotal++;
    if (!ackScheduled && pendingTotal < 32) {
      ackScheduled = true;
      hostSetTimeout(() => {
        ackScheduled = false;
        flushAcks();
      }, 0);
    }
    try {
      handler(message);
    } finally {
      if (pendingTotal >= 32) flushAcks();
    }
  });
  const pendingAcks = new Map<number, number>();
  let pendingTotal = 0;
  let ackScheduled = false;
  const flushAcks = () => {
    pendingTotal = 0;
    if (pendingAcks.size === 0) return;
    const payload: number[] = [];
    for (const [wid, cnt] of pendingAcks) if (deliveries.has(wid)) payload.push(wid, cnt);
    pendingAcks.clear();
    if (payload.length === 0) return;
    try {
      sys.call('watch.ack', payload);
    } catch {
      // Channel closed/poisoned or process exiting.
    }
  };
  port.start();
  return (filename: unknown, options?: unknown, listener?: unknown) => {
    const cb = typeof options === 'function' ? options : listener;
    const opts = getFsOptions(
      options && typeof options === 'object'
        ? { ...(options as Record<string, unknown>) }
        : options,
    );
    const rawEncoding = opts.encoding;
    const signal = opts.signal as AbortSignal | undefined;
    const persistent = opts.persistent === undefined ? true : opts.persistent;
    const recursive = opts.recursive === undefined ? false : opts.recursive;
    const throwIfNoEntry = opts.throwIfNoEntry === undefined ? true : opts.throwIfNoEntry;
    validateBoolean(persistent, 'options.persistent');
    validateBoolean(recursive, 'options.recursive');
    validateBoolean(throwIfNoEntry, 'options.throwIfNoEntry');
    const target = decodeValidatedPath(validatedPath(filename, 'filename'), 'watch');
    validateIgnoreOption(opts.ignore, 'options.ignore');
    if (cb && typeof cb !== 'function') throw invalidArgType('listener', 'of type function', cb);

    const encoding: string =
      typeof rawEncoding === 'string' && rawEncoding.length > 0 ? rawEncoding : 'utf8';
    const ignoreMatcher = createIgnoreMatcher(opts.ignore);

    const id = ++nextId;
    let started = false;
    let closed = false;
    let referenced = persistent as boolean;
    let onAbort: (() => void) | undefined;
    const watcher = Object.assign(new EventEmitter(), {
      start() {},
      close() {
        if (closed || !started) return;
        closed = true;
        if (signal && onAbort && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
        const stale = pendingAcks.get(id);
        if (stale !== undefined) {
          pendingTotal = Math.max(0, pendingTotal - stale);
          pendingAcks.delete(id);
        }
        deliveries.delete(id);
        try {
          sys.call('unwatch', [id]);
        } finally {
          if (referenced) {
            referenced = false;
            release();
          }
          queueMicrotask(() => watcher.emit('close'));
        }
      },
      ref() {
        if (started && !closed && !referenced) {
          referenced = true;
          retain();
        }
        return watcher;
      },
      unref() {
        if (started && !closed && referenced) {
          referenced = false;
          release();
        }
        return watcher;
      },
    });
    if (typeof cb === 'function')
      watcher.on('change', cb as (event: string, name: string | Buffer | null) => void);

    if (target.length === 0) {
      if (!throwIfNoEntry) return watcher;
      const err = nodeError('ENOENT', 'watch', '');
      Object.assign(err, { filename: '' });
      throw err;
    }
    const base = cwd();
    const abs = path.isAbsolute(target)
      ? target
      : base === '/'
        ? '/' + target
        : base + '/' + target;
    // Always request utf8 so ignore runs on decoded names and any encoding is served.
    try {
      sys.call('watch', [id, abs, recursive, 'utf8']);
    } catch (error) {
      if (record(error) && error.code === 'ENOENT' && !throwIfNoEntry) return watcher;
      if (
        record(error) &&
        typeof error.code === 'string' &&
        error.syscall === 'watch' &&
        Object.prototype.hasOwnProperty.call(ERRNO, error.code)
      ) {
        const [errno, desc] = ERRNO[error.code]!;
        error.errno = errno;
        error.path = target;
        error.filename = target;
        error.message = `${error.code}: ${desc}, watch '${target}'`;
      }
      throw error;
    }
    started = true;
    const isRecursive = recursive as boolean;
    const isUtf8 = encoding === 'utf8' || encoding === 'utf-8';
    const deliver = (message: unknown) => {
      if (closed || !record(message)) return;
      if (message.event === 'error' && record(message.error)) {
        watcher.close();
        watcher.emit('error', fault(String(message.error.code), String(message.error.message)));
      } else if (
        (message.event === 'rename' || message.event === 'change') &&
        (typeof message.filename === 'string' ||
          message.filename === null ||
          message.filename instanceof Uint8Array)
      ) {
        const raw = message.filename;
        const asStr =
          raw === null
            ? null
            : typeof raw === 'string'
              ? raw
              : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
        if (asStr !== null && ignoreMatcher && shouldIgnore(ignoreMatcher, asStr, isRecursive))
          return;
        let out: string | Buffer | null;
        if (asStr === null) {
          out = null;
        } else if (encoding === 'buffer') {
          out = Buffer.from(asStr, 'utf8');
        } else if (isUtf8) {
          out = asStr;
        } else {
          out = Buffer.from(asStr, 'utf8').toString(encoding as BufferEncoding);
        }
        watcher.emit('change', message.event, out);
      }
    };
    deliveries.set(id, capture ? capture(deliver) : deliver);
    if (referenced) retain();
    if (signal) {
      if (signal.aborted) {
        queueMicrotask(() => watcher.close());
      } else if (typeof signal.addEventListener === 'function') {
        onAbort = () => watcher.close();
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    return watcher;
  };
}
