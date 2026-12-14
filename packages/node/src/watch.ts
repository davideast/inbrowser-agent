import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import path from 'path-browserify';
import { invalidArgType } from './arg-errors';
import { fileURLToPath } from './file-url';
import { ERRNO, decodeValidatedPath } from './fs-errors';
import { type Syscalls, VERSION, fault, record } from './protocol';

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);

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
  return (filename: unknown, options: unknown = {}, listener?: unknown) => {
    if (typeof options === 'function') {
      listener = options;
      options = {};
    }
    if (typeof options === 'string') options = { encoding: options };
    if (filename instanceof URL) filename = fileURLToPath(filename);
    else if (filename instanceof Uint8Array) {
      if (filename.includes(0))
        throw Object.assign(new TypeError("The argument 'filename' must not contain null bytes"), {
          code: 'ERR_INVALID_ARG_VALUE',
        });
      filename = decodeValidatedPath(filename, 'watch');
    }
    if (
      typeof filename !== 'string' ||
      !record(options) ||
      (listener !== undefined && typeof listener !== 'function')
    )
      throw fault('EINVAL', 'Invalid watcher arguments');
    if (filename.includes('\0'))
      throw Object.assign(new TypeError("The argument 'filename' must not contain null bytes"), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    if (filename.length === 0)
      throw Object.assign(fault('ENOENT', "ENOENT: no such file or directory, watch ''"), {
        errno: -2,
        syscall: 'watch',
        path: '',
      });
    if (
      Object.keys(options).some(
        (key) => !['persistent', 'recursive', 'encoding', 'signal'].includes(key),
      )
    )
      throw fault('ENOSYS', 'Unsupported watcher option');
    const rawSignal = options.signal;
    let signal: AbortSignal | undefined;
    if (rawSignal !== undefined) {
      if (
        !record(rawSignal) ||
        typeof rawSignal.aborted !== 'boolean' ||
        typeof rawSignal.addEventListener !== 'function' ||
        typeof rawSignal.removeEventListener !== 'function'
      ) {
        throw invalidArgType('options.signal', 'an instance of AbortSignal', rawSignal);
      }
      signal = rawSignal as unknown as AbortSignal;
    }
    if (
      (options.persistent !== undefined && typeof options.persistent !== 'boolean') ||
      (options.recursive !== undefined && typeof options.recursive !== 'boolean')
    )
      throw fault('EINVAL', 'Watcher flags must be boolean');
    const encoding = options.encoding ?? 'utf8';
    if (encoding !== 'utf8' && encoding !== 'buffer')
      throw fault('ENOSYS', 'Unsupported watcher filename encoding');
    const id = ++nextId;
    let closed = false;
    let referenced = options.persistent !== false;
    let onAbort: (() => void) | undefined;
    const watcher = Object.assign(new EventEmitter(), {
      close() {
        if (closed) return;
        closed = true;
        if (signal && onAbort) {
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
        if (!closed && !referenced) {
          referenced = true;
          retain();
        }
        return watcher;
      },
      unref() {
        if (!closed && referenced) {
          referenced = false;
          release();
        }
        return watcher;
      },
    });
    if (typeof listener === 'function')
      watcher.on('change', (event, name) => listener.call(watcher, event, name));
    const base = cwd();
    const abs = path.isAbsolute(filename)
      ? filename
      : base === '/'
        ? '/' + filename
        : base + '/' + filename;
    try {
      sys.call('watch', [id, abs, options.recursive ?? false, encoding]);
    } catch (error) {
      if (
        record(error) &&
        typeof error.code === 'string' &&
        error.syscall === 'watch' &&
        Object.prototype.hasOwnProperty.call(ERRNO, error.code)
      ) {
        const [errno, desc] = ERRNO[error.code]!;
        error.errno = errno;
        error.path = filename;
        error.message = `${error.code}: ${desc}, watch '${filename}'`;
      }
      throw error;
    }
    const deliver = (message: unknown) => {
      if (!record(message)) return;
      if (message.event === 'error' && record(message.error)) {
        watcher.close();
        watcher.emit('error', fault(String(message.error.code), String(message.error.message)));
      } else if (
        (message.event === 'rename' || message.event === 'change') &&
        (typeof message.filename === 'string' ||
          message.filename === null ||
          message.filename instanceof Uint8Array)
      ) {
        watcher.emit(
          'change',
          message.event,
          message.filename instanceof Uint8Array ? Buffer.from(message.filename) : message.filename,
        );
      }
    };
    deliveries.set(id, capture ? capture(deliver) : deliver);
    if (referenced) retain();
    if (signal) {
      if (signal.aborted) {
        queueMicrotask(() => watcher.close());
      } else {
        onAbort = () => watcher.close();
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    return watcher;
  };
}
