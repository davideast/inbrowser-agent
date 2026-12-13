import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import path from 'path-browserify';
import {
  invalidArgType,
  invalidArgValue,
  makeAbortError,
  validateAbortSignal,
  validateBoolean,
  validateInteger,
  validateObject,
  validatedPath,
} from './arg-errors';
import { decodeValidatedPath } from './fs-errors';
import { BigIntStats, Stats } from './fs-stats';
import { record } from './protocol';
import { validateIgnoreOption } from './watch';

function makeEmptyStat(bigint: boolean): Stats | BigIntStats {
  if (bigint) return new BigIntStats();
  return new Stats(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
}

function statsChanged(a: Stats | BigIntStats, b: Stats | BigIntStats): boolean {
  return (
    a.mtimeMs !== b.mtimeMs ||
    a.size !== b.size ||
    a.mode !== b.mode ||
    a.nlink !== b.nlink ||
    a.ino !== b.ino ||
    a.ctimeMs !== b.ctimeMs
  );
}

export class StatWatcher extends EventEmitter {
  #stopFn: () => boolean;
  #refFn: () => void;
  #unrefFn: () => void;

  constructor(stopFn: () => boolean, refFn: () => void, unrefFn: () => void) {
    super();
    this.#stopFn = stopFn;
    this.#refFn = refFn;
    this.#unrefFn = unrefFn;
  }

  start(): void {}

  ref(): this {
    this.#refFn();
    return this;
  }

  unref(): this {
    this.#unrefFn();
    return this;
  }

  stop(): void {
    if (!this.#stopFn()) return;
    queueMicrotask(() => this.emit('stop'));
  }
}

export function createWatchFile(
  statSync: (target: string, options: { bigint: boolean; throwIfNoEntry: boolean }) => unknown,
  cwd: () => string,
  retain: () => void,
  release: () => void,
  setIntervalFn: (fn: () => void, delay: number) => unknown = (fn, delay) =>
    globalThis.setInterval(fn, delay),
  clearIntervalFn: (timer: unknown) => void = (t) =>
    // Narrowed: default `t` is the interval handle returned by `setIntervalFn` above.
    globalThis.clearInterval(t as ReturnType<typeof setInterval>),
) {
  const watchers = new Map<string, StatWatcher>();

  function sampleStat(
    resolved: string,
    bigint: boolean,
  ): { stat: Stats | BigIntStats; missing: boolean } {
    try {
      const res = statSync(resolved, { bigint, throwIfNoEntry: false });
      if (res instanceof Stats || res instanceof BigIntStats) return { stat: res, missing: false };
    } catch {
      // Missing or inaccessible entry maps to zeroed Stats in fs.watchFile.
    }
    return { stat: makeEmptyStat(bigint), missing: true };
  }

  function watchFile(filename: unknown, options?: unknown, listener?: unknown): StatWatcher {
    const rawPath = decodeValidatedPath(validatedPath(filename, 'filename'), 'stat');
    const resolved = path.resolve(cwd(), rawPath);

    let opts: Record<string, unknown> | null = null;
    let cb: unknown = listener;
    if (options === null || typeof options !== 'object') {
      cb = options;
    } else {
      opts = options as Record<string, unknown>;
    }
    const merged: Record<string, unknown> = { interval: 5007, persistent: true, ...opts };
    if (typeof cb !== 'function') {
      throw invalidArgType('listener', 'of type function', cb);
    }

    let watcher = watchers.get(resolved);
    if (!watcher) {
      const bigint = Boolean(merged.bigint);
      const persistent = Boolean(merged.persistent);
      validateInteger(merged.interval, 'interval', 0, 0xffffffff);
      // setInterval overflows past i32max to a 1ms busy-poll; cap at ~24.8 days.
      const interval = Math.min(0x7fffffff, Math.max(1, (merged.interval as number) + 0));

      let stopped = false;
      let holding = false;
      const initial = sampleStat(resolved, bigint);
      let prev = initial.stat;
      let prevMissing = initial.missing;

      const timer = setIntervalFn(() => {
        if (stopped) return;
        const sampled = sampleStat(resolved, bigint);
        if (sampled.missing && prevMissing) return;
        if (sampled.missing !== prevMissing || statsChanged(sampled.stat, prev)) {
          const prior = prev;
          prev = sampled.stat;
          prevMissing = sampled.missing;
          watcher?.emit('change', sampled.stat, prior);
        }
      }, interval);
      if (record(timer) && typeof timer.unref === 'function') {
        timer.unref();
      }

      const refFn = () => {
        if (!stopped && !holding) {
          holding = true;
          retain();
        }
      };
      const unrefFn = () => {
        if (!stopped && holding) {
          holding = false;
          release();
        }
      };
      const stopFn = (): boolean => {
        if (stopped) return false;
        stopped = true;
        clearIntervalFn(timer);
        if (watchers.get(resolved) === watcher) watchers.delete(resolved);
        if (holding) {
          holding = false;
          release();
        }
        return true;
      };

      watcher = new StatWatcher(stopFn, refFn, unrefFn);
      if (persistent) refFn();
      watchers.set(resolved, watcher);

      if (initial.missing) {
        // uv_fs_poll reports an initial ENOENT asynchronously with zeroed stats.
        const target = watcher;
        queueMicrotask(() => {
          if (stopped) return;
          target.emit('change', makeEmptyStat(bigint), makeEmptyStat(bigint));
        });
      }
    }

    watcher.addListener('change', cb as (...args: unknown[]) => void);
    return watcher;
  }

  function unwatchFile(filename: unknown, listener?: unknown): void {
    const rawPath = decodeValidatedPath(validatedPath(filename, 'filename'), 'stat');
    const resolved = path.resolve(cwd(), rawPath);
    const watcher = watchers.get(resolved);
    if (!watcher) return;
    if (typeof listener === 'function') {
      watcher.removeListener('change', listener as (...args: unknown[]) => void);
    } else {
      watcher.removeAllListeners('change');
    }
    if (watcher.listenerCount('change') === 0) {
      watcher.stop();
    }
  }

  return { StatWatcher, watchFile, unwatchFile };
}

export function createPromisesWatch(
  watchFn: (
    filename: unknown,
    options?: unknown,
    listener?: (eventType: string, filename: string | Buffer | null) => void,
  ) => EventEmitter & { close(): void },
) {
  return async function* watch(
    filename: unknown,
    options: unknown = {},
  ): AsyncGenerator<{ eventType: string; filename: string | Buffer | null }, void, unknown> {
    validatedPath(filename, 'filename');
    validateObject(options, 'options');
    const opts = options as Record<string, unknown>;

    const persistent = opts.persistent === undefined ? true : opts.persistent;
    const recursive = opts.recursive === undefined ? false : opts.recursive;
    const encoding = opts.encoding === undefined ? 'utf8' : opts.encoding;
    const maxQueue = opts.maxQueue === undefined ? 2048 : opts.maxQueue;
    const overflow = opts.overflow === undefined ? 'ignore' : opts.overflow;

    validateBoolean(persistent, 'options.persistent');
    validateBoolean(recursive, 'options.recursive');
    validateInteger(maxQueue, 'options.maxQueue', Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    if (overflow !== 'ignore' && overflow !== 'error') {
      throw invalidArgValue('options.overflow', overflow, "must be one of: 'ignore', 'error'");
    }
    const signal = validateAbortSignal(opts.signal, 'options.signal');
    validateIgnoreOption(opts.ignore, 'options.ignore');
    if (
      encoding &&
      encoding !== 'buffer' &&
      !(typeof encoding === 'string' && Buffer.isEncoding(encoding))
    ) {
      throw invalidArgValue('encoding', encoding, 'is invalid encoding');
    }

    if (signal?.aborted) {
      throw makeAbortError(signal.reason);
    }

    const forwardOpts: Record<string, unknown> = { persistent, recursive, encoding };
    if (opts.ignore !== undefined) forwardOpts.ignore = opts.ignore;

    const queue: Array<{ eventType: string; filename: string | Buffer | null }> = [];
    const queueLimit = Math.max(0, maxQueue as number);
    let pendingError: unknown = undefined;
    let closed = false;
    let notify: (() => void) | undefined;

    const wake = () => {
      const fn = notify;
      notify = undefined;
      fn?.();
    };

    const watcher = watchFn(filename, forwardOpts, (eventType, changedName) => {
      if (pendingError !== undefined) return;
      if (queue.length < queueLimit) {
        queue.push({ eventType, filename: changedName });
        wake();
      } else if (overflow === 'error') {
        queue.length = 0;
        pendingError = Object.assign(
          new Error(`The watch queue has exceeded maxQueue size of ${maxQueue}`),
          { code: 'ERR_FS_WATCH_QUEUE_OVERFLOW' },
        );
        wake();
      }
    });

    watcher.on('error', (err: unknown) => {
      pendingError = err;
      closed = true;
      wake();
    });
    watcher.on('close', () => {
      closed = true;
      wake();
    });

    const onAbort = () => {
      pendingError = makeAbortError(signal?.reason);
      closed = true;
      watcher.close();
      wake();
    };
    if (signal && typeof signal.addEventListener === 'function')
      signal.addEventListener('abort', onAbort, { once: true });

    try {
      for (;;) {
        let next = queue.shift();
        while (next !== undefined) {
          yield next;
          next = queue.shift();
        }
        if (pendingError !== undefined) {
          throw pendingError;
        }
        if (closed) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      if (signal && typeof signal.removeEventListener === 'function')
        signal.removeEventListener('abort', onAbort);
      watcher.close();
    }
  };
}
