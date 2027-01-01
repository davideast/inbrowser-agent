import { parseAlsOptions } from './async-local-storage';
import { type PromiseOutcome, installContextPromise } from './context-promise';
import { fault, record } from './protocol';

type Callback = (...args: unknown[]) => unknown;

const objectCreate = Object.create;
const objectAssign = Object.assign;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectIs = Object.is;
const reflectApply = Reflect.apply;
const reflectDefineProperty = Reflect.defineProperty;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const NativeWeakSet = WeakSet;
const NativeError = Error;
const NativeRangeError = RangeError;
const NativeTypeError = TypeError;

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

const disposeSymbol: symbol =
  typeof Symbol.dispose === 'symbol' ? Symbol.dispose : Symbol.for('Symbol.dispose');
const asyncDisposeSymbol: symbol =
  typeof Symbol.asyncDispose === 'symbol' ? Symbol.asyncDispose : Symbol.for('Symbol.asyncDispose');
const NativeSuppressedError = (
  globalThis as {
    SuppressedError?: new (error: unknown, suppressed: unknown, message?: string) => Error;
  }
).SuppressedError;
const asyncGenInstanceProto = objectCreate(
  objectGetPrototypeOf(objectGetPrototypeOf((async function* () {})())) as object,
) as object;
const syncGenProto = objectGetPrototypeOf(objectGetPrototypeOf((function* () {})())) as {
  next: Callback;
  throw: Callback;
  return: Callback;
};
const syncGenMethods = {
  next: syncGenProto.next,
  throw: syncGenProto.throw,
  return: syncGenProto.return,
};

function invalidArgument(message: string): TypeError {
  return objectAssign(new NativeTypeError(message), { code: 'ERR_INVALID_ARG_TYPE' });
}

/**
 * Owned by one process Worker and `current` is its active frame. Propagation
 * follows Node 24's AsyncContextFrame continuation semantics rather than v22's
 * resource writeback:
 *   - `enterWith` forks a new stores map off current for this continuation;
 *     `run`/`withScope` re-enter prior on finally/dispose (including across await).
 *   - Entering a resource swaps to its captured frame and swaps `previous` back
 *     without writing `current` into the resource, so a reused bound callback or
 *     handle is not poisoned by an async enterWith/withScope inside a prior call.
 *   - A new resource, microtask or derived then-promise captures `current.stores`
 *     by reference at creation, propagating post-enterWith stores forward.
 *   - `disable()` deletes from the current continuation's map in place; it does
 *     not retroactively hide captures in unrelated/already-exited scopes.
 */
export function createAsyncContext() {
  const NativePromise = globalThis.Promise;
  type Frame = {
    stores: Map<unknown, unknown>;
    id: number;
    trigger: number;
    /** What `executionAsyncResource()` returns while this frame is current. */
    resource: object;
  };
  /**
   * A resource with a `type` was announced to hooks by `init` and gets
   * `before`/`after` around every call; one without is runtime plumbing that
   * keeps its creator's identity.
   */
  type Resource = { frame: Frame; type?: string };
  const initial: Frame = { stores: new Map(), id: 1, trigger: 0, resource: {} };
  let current = initial;
  // The frame an unowned job starts in. It follows `current` only while no
  // resource scope and no module segment is active, which is how a CommonJS
  // entry's top-level `enterWith` reaches later work.
  let base = current;
  let scopes = 0;
  // A module body cannot be wrapped in a function, so its segments are entered
  // without a scope. The segment ends when the job's stack empties; the queued
  // microtask is the first thing that runs after that and puts `base` back.
  let unscoped = false;
  let nextId = 2;
  const hostQueue = globalThis.queueMicrotask.bind(globalThis);
  // Captured before the loader installs guest timers in this realm.
  const hostTimeout = globalThis.setTimeout.bind(globalThis);
  const nativePromiseProto = NativePromise.prototype;
  const nativeThen = nativePromiseProto.then;
  const ignore = () => {};
  // Abandoned inner native promises (and deferred cleanup callbacks) recorded
  // when a stack overflow aborts an async shell before it can settle cleanly.
  const orphans: unknown[] = [];
  let lateOrphans: WeakSet<object> | undefined;
  let drainScheduled = false;
  let scheduleRejects: () => boolean = () => false;
  let markGuestHandled: (value: unknown) => boolean = () => false;
  const scheduleDrain = () => {
    if (drainScheduled) return;
    try {
      hostQueue(runScheduledDrain);
      drainScheduled = true;
    } catch {}
  };
  const drainOrphans = (shallow: boolean) => {
    while (orphans.length > 0) {
      const item = orphans[orphans.length - 1];
      orphans.length--;
      // Always invoked once after the loop so a re-overflow cannot spin here.
      if (item === scheduleRejects) continue;
      try {
        if (typeof item === 'function') {
          (item as () => void)();
        } else if (typeof item === 'object' && item !== null) {
          if (!markGuestHandled(item) && objectGetPrototypeOf(item) === nativePromiseProto) {
            reflectApply(nativeThen, item, [undefined, ignore]);
          }
        }
      } catch (err) {
        if (!shallow && err instanceof NativeRangeError) {
          orphans[orphans.length] = item;
          throw err;
        }
      }
    }
    scheduleRejects();
  };
  const tryDrainOrphans = (shallow = false) => {
    try {
      drainOrphans(shallow);
    } catch {
      if (!shallow) {
        try {
          scheduleDrain();
        } catch {}
      }
    }
  };
  function runScheduledDrain() {
    drainScheduled = false;
    tryDrainOrphans(true);
  }
  type HookCallbacks = {
    init?: Callback;
    before?: Callback;
    after?: Callback;
    destroy?: Callback;
    promiseResolve?: Callback;
  };
  // Enabled hooks in enable order. Replaced, never mutated, so an emission that
  // enables or disables a hook finishes with the list it started with.
  let enabledHooks: readonly HookCallbacks[] = [];
  let fatal: (error: unknown) => void = (error) => {
    throw error;
  };
  function emit(kind: keyof HookCallbacks, ...args: unknown[]) {
    for (const callbacks of enabledHooks) {
      const hook = callbacks[kind];
      if (!hook) continue;
      try {
        hook(...args);
      } catch (error) {
        // Node treats a throwing hook as fatal: it cannot be caught by the code
        // that happened to create or enter the resource.
        fatal(error);
      }
    }
  }
  // Node delivers destroy from the event loop, after the current callback and
  // its microtasks and before any later timer. The host task covers the first
  // two; guest timers flush before they run for the third.
  let destroyed: number[] = [];
  function flushDestroys(): boolean {
    const hadOrphans = orphans.length > 0;
    if (hadOrphans) tryDrainOrphans(true);
    const scheduled = scheduleRejects();
    const ids = destroyed;
    destroyed = [];
    for (const id of ids) emit('destroy', id);
    return hadOrphans || scheduled;
  }
  function queueDestroy(id: number) {
    const idx = destroyed.length;
    destroyed[idx] = id;
    if (idx === 0) hostTimeout(flushDestroys, 0);
  }
  function setCurrent(frame: Frame) {
    current = frame;
    if (scopes === 0 && !unscoped) base = frame;
  }
  /** Captured by reference, as AsyncContextFrame.current() is in v24. */
  function propagated(): Map<unknown, unknown> {
    return current.stores;
  }
  // Node enters a timer, tick or host callback from native code, which does not
  // unwind the resource when the callback throws: the `uncaughtException`
  // listener still observes it. The frame is kept until the job that threw ends.
  let escaped: { error: unknown; frame: Frame } | undefined;
  function runIn(
    resource: Resource,
    fn: Callback,
    receiver: unknown,
    args: unknown[],
    native = false,
  ) {
    const previous = current;
    current = resource.frame;
    scopes++;
    const announced = resource.type !== undefined && enabledHooks.length > 0;
    try {
      if (announced) emit('before', resource.frame.id);
      return reflectApply(fn, receiver, args);
    } catch (error) {
      if (native && (!escaped || escaped.error !== error)) {
        if (!escaped)
          hostQueue(() => {
            escaped = undefined;
          });
        escaped = { error, frame: current };
      }
      throw error;
    } finally {
      if (resource.type !== undefined && enabledHooks.length > 0) emit('after', resource.frame.id);
      scopes--;
      current = previous;
      if (orphans.length > 0) {
        try {
          tryDrainOrphans();
        } catch {}
      }
    }
  }
  /** A new resource of a type hooks can observe; `init` fires before it returns. */
  function createResource(type: string, object: object, trigger = current.id): Resource {
    const frame = { stores: propagated(), id: nextId++, trigger, resource: object };
    if (enabledHooks.length) emit('init', frame.id, type, trigger, object);
    return { frame, type };
  }
  function enterUnscoped(frame: Frame) {
    current = frame;
    if (unscoped) return;
    unscoped = true;
    hostQueue(() => {
      unscoped = false;
      current = base;
    });
  }
  function capture(fn: Callback): Callback {
    const resource: Resource = { frame: { ...current, stores: propagated() } };
    return function (this: unknown, ...args: unknown[]) {
      return runIn(resource, fn, this, args, true);
    };
  }
  class AsyncLocalStorage {
    #defaultValue: unknown;
    #name: string;
    constructor(options: unknown = undefined) {
      const parsed = parseAlsOptions(options);
      this.#defaultValue = parsed.defaultValue;
      this.#name = parsed.name;
    }
    get name() {
      return this.#name;
    }
    getStore() {
      return current.stores.has(this) ? current.stores.get(this) : this.#defaultValue;
    }
    disable() {
      current.stores.delete(this);
    }
    run(store: unknown, fn: unknown, ...args: unknown[]) {
      // Like Node v24, `prior` is `getStore()` (which resolves absent/disabled to
      // defaultValue), identical values short-circuit, `finally` re-enters prior
      // even across an inner disable(), and fn is left to throw natively if non-callable.
      const prior = this.getStore();
      if (objectIs(prior, store)) {
        try {
          return reflectApply(fn as Callback, null, args);
        } finally {
          if (orphans.length > 0) {
            try {
              tryDrainOrphans();
            } catch {}
          }
        }
      }
      this.enterWith(store);
      try {
        return reflectApply(fn as Callback, null, args);
      } finally {
        this.enterWith(prior);
        if (orphans.length > 0) {
          try {
            tryDrainOrphans();
          } catch {}
        }
      }
    }
    enterWith(store: unknown) {
      // Always fork (matching `new AsyncContextFrame(this, data)`), but canonicalize
      // defaultValue to absent: defaultValue is immutable per storage and disable()
      // also falls back to it via getStore(), avoiding dead-key growth in `base`
      // when run() unwinds at top level.
      const stores = new Map(current.stores);
      if (
        typeof this === 'object' &&
        this !== null &&
        #defaultValue in this &&
        objectIs(store, this.#defaultValue)
      )
        stores.delete(this);
      else stores.set(this, store);
      setCurrent({ ...current, stores });
    }
    exit(fn: unknown, ...args: unknown[]) {
      // v24 `exit` is `run(undefined, ...)`: if defaultValue is non-undefined,
      // getStore() inside exit is undefined, not the default.
      return this.run(undefined, fn, ...args);
    }
    withScope(store: unknown) {
      return new RunScope(this, store);
    }
    static bind(fn: unknown) {
      return AsyncResource.bind(fn);
    }
    static snapshot() {
      return AsyncLocalStorage.bind((fn: unknown, ...args: unknown[]) =>
        reflectApply(fn as Callback, undefined, args),
      );
    }
  }
  Object.defineProperty(AsyncLocalStorage, 'name', {
    configurable: true,
    value: 'AsyncLocalStorage',
  });
  class RunScope {
    #storage: AsyncLocalStorage;
    #previousStore: unknown;
    #disposed = false;
    constructor(storage: AsyncLocalStorage, store: unknown) {
      this.#storage = storage;
      this.#previousStore = storage.getStore();
      storage.enterWith(store);
    }
    dispose() {
      if (this.#disposed) return;
      this.#disposed = true;
      this.#storage.enterWith(this.#previousStore);
    }
    [disposeSymbol]() {
      this.dispose();
    }
  }
  Object.defineProperty(RunScope, 'name', { configurable: true, value: 'RunScope' });
  class AsyncResource {
    #resource: Resource;
    constructor(type: unknown, options: unknown = {}) {
      if (typeof type !== 'string')
        throw invalidArgument(
          `The "type" argument must be of type string. Received ${type === null ? 'null' : typeof type}`,
        );
      // Node only rejects an empty type while an init hook could observe it.
      if (type.length === 0 && enabledHooks.some((callbacks) => callbacks.init))
        throw objectAssign(new NativeTypeError('Invalid name for async "type": '), {
          code: 'ERR_ASYNC_TYPE',
        });
      // Property access on null throws the engine's TypeError, as it does in Node.
      const supplied =
        typeof options === 'number'
          ? options
          : (options as { triggerAsyncId?: unknown }).triggerAsyncId;
      const trigger = supplied === undefined ? current.id : supplied;
      if (typeof trigger !== 'number' || !Number.isSafeInteger(trigger) || trigger < -1)
        throw objectAssign(
          new NativeRangeError(`Invalid triggerAsyncId value: ${String(trigger)}`),
          {
            code: 'ERR_INVALID_ASYNC_ID',
          },
        );
      this.#resource = createResource(type, this, trigger);
    }
    runInAsyncScope(fn: unknown, receiver?: unknown, ...args: unknown[]) {
      return runIn(this.#resource, fn as Callback, receiver, args);
    }
    bind(fn: unknown, receiver?: unknown) {
      if (typeof fn !== 'function')
        throw invalidArgument(
          `The "fn" argument must be of type function. Received ${fn === null ? 'null' : typeof fn}`,
        );
      const holder: { owner: unknown } = { owner: this };
      // Without a fixed receiver the bound function forwards its call-site receiver.
      const forward = (target: unknown, args: unknown[]) =>
        this.runInAsyncScope(fn, target, ...args);
      const bound =
        receiver === undefined
          ? function (this: unknown, ...args: unknown[]) {
              return forward(this, args);
            }
          : this.runInAsyncScope.bind(this, fn, receiver);
      Object.defineProperties(bound, {
        name: {
          configurable: true,
          value: receiver === undefined ? 'bound' : 'bound runInAsyncScope',
        },
        length: { configurable: true, enumerable: false, writable: false, value: fn.length },
        // Deprecated in Node (DEP0172) but still an own enumerable accessor.
        asyncResource: {
          configurable: true,
          enumerable: true,
          get: () => holder.owner,
          set(value: unknown) {
            holder.owner = value;
          },
        },
      });
      return bound;
    }
    static bind(fn: unknown, type?: unknown, receiver?: unknown) {
      // Node reads `fn.name` before validating `fn`, so null and undefined are
      // the engine's TypeError and other non-functions are ERR_INVALID_ARG_TYPE.
      type = type || (fn as { name?: unknown }).name;
      return new AsyncResource(type || 'bound-anonymous-fn').bind(fn, receiver);
    }
    asyncId() {
      return this.#resource.frame.id;
    }
    triggerAsyncId() {
      return this.#resource.frame.trigger;
    }
    emitDestroy() {
      // Every call is delivered, as in Node. A detached call fails the private read.
      queueDestroy(this.#resource.frame.id);
      return this;
    }
  }
  Object.defineProperty(AsyncResource, 'name', { configurable: true, value: 'AsyncResource' });
  type PromiseLike = { then(fulfilled: Callback, rejected: Callback): unknown };
  let resolvePromise: (value: unknown) => PromiseLike = () => {
    throw fault('EPROTO', 'Async context is not installed');
  };
  type Executor = (resolve: Callback, reject: Callback) => void;
  let createPromise: (executor: Executor) => unknown = () => resolvePromise(undefined);
  let awaitOutcome: (
    value: unknown,
    asyncOwner?: Resource,
  ) => { outcome: Promise<PromiseOutcome>; owner: Resource } = () => {
    throw fault('EPROTO', 'Async context is not installed');
  };
  let createDeferred: () => {
    promise: object;
    resolve: Callback;
    reject: Callback;
    owner: Resource;
    markHandled: () => void;
  } = () => {
    throw fault('EPROTO', 'Async context is not installed');
  };
  const settleResource = (owner: Resource) => {
    if (owner.frame.stores !== current.stores)
      owner.frame = { ...owner.frame, stores: current.stores };
    if (enabledHooks.length) emit('promiseResolve', owner.frame.id);
  };
  type Suspension = { frame: Frame; ok: boolean; value: unknown };
  // ESM evaluation. The browser engine owns linking and evaluation order, so the
  // loader reports the static graph and each compiled module reports when its
  // body starts and, for a top-level-await module, when it finishes.
  const pendingImports = new Map<number, Frame>();
  const dependencies = new Map<number, number[]>();
  const awaiting = new Set<number>();
  const started = new Map<number, Frame>();
  const finished = new Map<number, number>();
  let completions = 0;
  const modules = {
    /** Called synchronously by `import()`: the graph evaluates in the importer's frame. */
    open(evaluation: number) {
      pendingImports.set(evaluation, { ...current, stores: propagated() });
    },
    /** First statement of an import's evaluation job. */
    begin(evaluation: number) {
      const frame = pendingImports.get(evaluation);
      pendingImports.delete(evaluation);
      if (frame) enterUnscoped(frame);
    },
    close(evaluation: number) {
      pendingImports.delete(evaluation);
    },
    define(id: number, topLevelAwait: boolean) {
      if (topLevelAwait) awaiting.add(id);
    },
    link(id: number, imports: number[]) {
      dependencies.set(id, imports);
    },
    /**
     * First statement of a module body. Within one evaluation job modules share
     * the job's frame. A module that starts in a later job is an ancestor that
     * waited for top-level await: Node runs it in the frame its last-finishing
     * awaiting dependency started with.
     */
    enter(id: number) {
      if (!unscoped) {
        let frame = base;
        let latest = 0;
        const seen = new Set<number>([id]);
        const pending = [...(dependencies.get(id) ?? [])];
        while (pending.length) {
          const next = pending[pending.length - 1];
          pending.length--;
          if (next === undefined || seen.has(next)) continue;
          seen.add(next);
          const order = finished.get(next);
          const snapshot = started.get(next);
          if (order !== undefined && snapshot && order > latest) {
            latest = order;
            frame = snapshot;
          }
          const deps = dependencies.get(next);
          if (deps) {
            for (let i = 0; i < deps.length; i++) pending[pending.length] = deps[i];
          }
        }
        enterUnscoped(frame);
      }
      if (awaiting.has(id)) started.set(id, current);
    },
    leave(id: number) {
      finished.set(id, ++completions);
    },
    /** `await value` at module top level: settle through the guest promise, then resume here. */
    suspend(value: unknown): Promise<Suspension> {
      const frame = { ...current, stores: propagated() };
      return new NativePromise<Suspension>((resolve) => {
        resolvePromise(value).then(
          (result) => resolve({ frame, ok: true, value: result }),
          (error) => resolve({ frame, ok: false, value: error }),
        );
      });
    },
    resume(suspension: Suspension) {
      enterUnscoped(suspension.frame);
      if (suspension.ok) return suspension.value;
      throw suspension.value;
    },
    /** Iterator for a top-level `for await`, with the semantics of the lowered form. */
    forAwait(iterable: unknown) {
      // Property access on a non-object throws the same TypeError the engine would.
      const source = iterable as Record<symbol, unknown>;
      const asyncMethod = source[Symbol.asyncIterator];
      if (asyncMethod !== undefined && asyncMethod !== null)
        return reflectApply(asyncMethod as Callback, source, []);
      const iterator = reflectApply(source[Symbol.iterator] as Callback, source, []) as Record<
        string,
        unknown
      >;
      const wrapped: Record<string, Callback> = {};
      const keys = ['next', 'return', 'throw'];
      for (const key of keys) {
        const method = iterator[key];
        if (typeof method !== 'function') continue;
        wrapped[key] = (...args: unknown[]) =>
          createPromise((resolve: Callback, reject: Callback) => {
            const step = reflectApply(method, iterator, args) as {
              done?: boolean;
              value?: unknown;
            };
            const done = step.done;
            resolvePromise(step.value).then(
              (value) => resolve({ value, done }),
              key !== 'return' && !done
                ? (error) => {
                    try {
                      const ret = iterator.return;
                      if (typeof ret === 'function') reflectApply(ret, iterator, []);
                    } catch {
                      // Original rejection wins per AsyncFromSyncIteratorContinuation.
                    }
                    reject(error);
                  }
                : reject,
            );
          });
      }
      return wrapped;
    },
    nativeAwait: (() => {
      type AsyncCtx = {
        owner: Resource;
        resolve: Callback;
        reject: Callback;
        v: unknown;
        failed: boolean;
        done: boolean;
        active: Resource | undefined;
        prev: Frame | undefined;
        pending: Resource | undefined;
      };
      // mode: 0 = normal await, 1 = yield* return, 2 = yield* close before missing-throw TypeError.
      class AwaitMark {
        v: unknown;
        mode: 0 | 1 | 2;
        constructor(v: unknown, mode: 0 | 1 | 2 = 0) {
          this.v = v;
          this.mode = mode;
        }
      }
      class RawYield {
        v: unknown;
        constructor(v: unknown) {
          this.v = v;
        }
      }
      type DisposeItem = { a: boolean; s: boolean; fn: Callback | undefined; v: unknown };
      // [hasError, error, awaitFlags (1 = needsAwait, 2 = hasAwaited)]
      type ErrBox = [number, unknown?, number?];
      const defineMethod = (target: object, name: string, value: Callback) => {
        const desc = objectCreate(null) as PropertyDescriptor;
        desc.configurable = true;
        desc.writable = true;
        desc.enumerable = false;
        desc.value = value;
        reflectDefineProperty(target, name, desc);
      };
      const closeActive = (ctx: AsyncCtx) => {
        const active = ctx.active;
        if (!active) return;
        const prev = ctx.prev!;
        ctx.active = undefined;
        ctx.prev = undefined;
        try {
          settleResource(active);
          if (enabledHooks.length) emit('after', active.frame.id);
        } finally {
          scopes--;
          current = prev;
        }
      };
      const makeCtx = () => {
        const d = createDeferred();
        const ctx: AsyncCtx = {
          owner: d.owner,
          resolve: d.resolve,
          reject: d.reject,
          v: undefined,
          failed: false,
          done: false,
          active: undefined,
          prev: undefined,
          pending: undefined,
        };
        return { promise: d.promise, markHandled: d.markHandled, ctx };
      };
      const recordDisposeError = (box: ErrBox, err: unknown) => {
        if (box[0]) {
          box[1] = NativeSuppressedError
            ? new NativeSuppressedError(err, box[1], 'An error was suppressed during disposal.')
            : objectAssign(new NativeError('An error was suppressed during disposal.'), {
                name: 'SuppressedError',
                error: err,
                suppressed: box[1],
              });
        } else {
          box[0] = 1;
          box[1] = err;
        }
      };
      return {
        sy: (fn: Callback) =>
          createPromise((resolve) => {
            const val = fn();
            try {
              resolve(val);
            } catch (err) {
              if (typeof val === 'object' && val !== null) {
                orphans[orphans.length] = val;
                try {
                  scheduleDrain();
                } catch {}
              }
              throw err;
            }
          }),
        sya: (args: ArrayLike<unknown>, fn: Callback) =>
          createPromise((resolve) => {
            const val = reflectApply(fn, undefined, args);
            try {
              resolve(val);
            } catch (err) {
              if (typeof val === 'object' && val !== null) {
                orphans[orphans.length] = val;
                try {
                  scheduleDrain();
                } catch {}
              }
              throw err;
            }
          }),
        fn: (start: (ctx: AsyncCtx) => unknown) => {
          const { promise, markHandled, ctx } = makeCtx();
          let inner: unknown;
          try {
            inner = start(ctx);
          } catch (err) {
            try {
              ctx.reject(err);
              ctx.done = true;
            } catch (rejectErr) {
              orphans[orphans.length] = markHandled;
              if (!drainScheduled) {
                try {
                  hostQueue(runScheduledDrain);
                  drainScheduled = true;
                } catch {}
              }
              throw rejectErr;
            }
            if (orphans.length > 0) {
              try {
                tryDrainOrphans();
              } catch {}
            }
            return promise;
          }
          if (!ctx.done && ctx.pending === undefined) {
            // Only reachable if a stack overflow aborted the async arrow before
            // `en()` settled; record both its rejected inner promise and the
            // abandoned shell's handler before unwinding. If `hostQueue` also
            // overflows with zero stack left, outer unwind hooks and
            // `lifecycle.isOrphan` drain and suppress it once stack returns.
            orphans[orphans.length] = inner;
            orphans[orphans.length] = markHandled;
            if (!drainScheduled) {
              try {
                hostQueue(runScheduledDrain);
                drainScheduled = true;
              } catch {}
            }
            throw new NativeRangeError('Maximum call stack size exceeded');
          }
          if (orphans.length > 0) {
            try {
              tryDrainOrphans();
            } catch {}
          }
          return promise;
        },
        fna: (args: ArrayLike<unknown>, make: (ctx: AsyncCtx) => Callback) => {
          const { promise, markHandled, ctx } = makeCtx();
          let inner: unknown;
          try {
            inner = reflectApply(make(ctx), undefined, args);
          } catch (err) {
            try {
              ctx.reject(err);
              ctx.done = true;
            } catch (rejectErr) {
              orphans[orphans.length] = markHandled;
              if (!drainScheduled) {
                try {
                  hostQueue(runScheduledDrain);
                  drainScheduled = true;
                } catch {}
              }
              throw rejectErr;
            }
            if (orphans.length > 0) {
              try {
                tryDrainOrphans();
              } catch {}
            }
            return promise;
          }
          if (!ctx.done && ctx.pending === undefined) {
            orphans[orphans.length] = inner;
            orphans[orphans.length] = markHandled;
            if (!drainScheduled) {
              try {
                hostQueue(runScheduledDrain);
                drainScheduled = true;
              } catch {}
            }
            throw new NativeRangeError('Maximum call stack size exceeded');
          }
          if (orphans.length > 0) {
            try {
              tryDrainOrphans();
            } catch {}
          }
          return promise;
        },
        as: (ctx: AsyncCtx, value: unknown): Promise<PromiseOutcome> => {
          let awaited: { outcome: Promise<PromiseOutcome>; owner: Resource };
          try {
            awaited = awaitOutcome(value, ctx.owner);
          } catch (err) {
            if (err instanceof NativeRangeError && typeof value === 'object' && value !== null) {
              orphans[orphans.length] = value;
              try {
                scheduleDrain();
              } catch {}
            }
            throw err;
          }
          let reaction: Resource;
          try {
            reaction = createResource('PROMISE', {}, awaited.owner.frame.id);
            if (ctx.active !== undefined) closeActive(ctx);
          } catch (err) {
            orphans[orphans.length] = awaited.outcome;
            try {
              scheduleDrain();
            } catch {}
            throw err;
          }
          ctx.pending = reaction;
          return awaited.outcome;
        },
        ar: (ctx: AsyncCtx, outcome: PromiseOutcome): unknown => {
          const reaction = ctx.pending!;
          ctx.pending = undefined;
          ctx.prev = current;
          ctx.active = reaction;
          current = reaction.frame;
          scopes++;
          if (enabledHooks.length) emit('before', reaction.frame.id);
          if (outcome.ok) return outcome.value;
          throw outcome.value;
        },
        v: (ctx: AsyncCtx, value?: unknown): undefined => {
          ctx.v = value;
          return undefined;
        },
        en: (ctx: AsyncCtx): void => {
          ctx.pending = undefined;
          try {
            if (ctx.failed) ctx.reject(ctx.v);
            else ctx.resolve(ctx.v);
            ctx.done = true;
          } catch (err) {
            if (!ctx.failed && typeof ctx.v === 'object' && ctx.v !== null)
              orphans[orphans.length] = ctx.v;
            throw err;
          } finally {
            ctx.v = undefined;
            if (ctx.active !== undefined) closeActive(ctx);
          }
          if (orphans.length > 0) {
            try {
              tryDrainOrphans();
            } catch {}
          }
        },
        sb: (fn: unknown, self: unknown) =>
          typeof fn === 'function'
            ? (...args: unknown[]) => reflectApply(fn as Callback, self, args)
            : fn,
        aw: (value: unknown) => new AwaitMark(value),
        ad: (iter: Record<string, unknown>) => {
          let pending: 'none' | 'step' | 'ret' = 'none';
          const pump = (kind: 'next' | 'throw' | 'return', arg: unknown, method: Callback) => {
            pending = kind === 'return' ? 'ret' : 'step';
            return {
              value: new AwaitMark(reflectApply(method, iter, [arg]), kind === 'return' ? 1 : 0),
              done: false,
            };
          };
          const wrapper: Record<string | symbol, unknown> = {
            next(arg: unknown) {
              if (pending !== 'none') {
                pending = 'none';
                if (isObjectLike(arg) && !arg.done)
                  return { value: new RawYield(arg.value), done: false };
                return arg;
              }
              return pump('next', arg, iter.next as Callback);
            },
            throw(arg: unknown) {
              if (pending !== 'none') {
                pending = 'none';
                throw arg;
              }
              const thr = iter.throw;
              if (thr !== undefined && thr !== null) {
                if (typeof thr !== 'function')
                  throw new NativeTypeError('iterator.throw is not a function');
                return pump('throw', arg, thr as Callback);
              }
              const ret = iter.return;
              if (ret !== undefined && ret !== null) {
                if (typeof ret !== 'function')
                  throw new NativeTypeError('iterator.return is not a function');
                pending = 'step';
                return { value: new AwaitMark(reflectApply(ret, iter, []), 2), done: false };
              }
              throw new NativeTypeError('The iterator does not provide a "throw" method.');
            },
            return(arg: unknown) {
              if (pending === 'ret') {
                pending = 'none';
                return arg;
              }
              const ret = iter.return;
              if (ret === undefined || ret === null) return { value: arg, done: true };
              if (typeof ret !== 'function')
                throw new NativeTypeError('iterator.return is not a function');
              return pump('return', arg, ret as Callback);
            },
            [Symbol.iterator]() {
              return this;
            },
          };
          return wrapper;
        },
        ag: (self: unknown, args: ArrayLike<unknown>, genFn: Callback) => {
          const gen = reflectApply(genFn, self, args) as Generator<unknown, unknown, unknown>;
          type Kind = 'next' | 'throw' | 'return';
          type Req = { kind: Kind; arg: unknown; resolve: Callback; reject: Callback };
          const queue: (Req | undefined)[] = [];
          let head = 0;
          let started = false;
          let completed = false;
          let busy = false;
          let draining = false;
          let suspended = false;
          const finish = (ok: boolean, val: unknown) => {
            const req = queue[head]!;
            queue[head] = undefined;
            head++;
            if (head === queue.length) {
              queue.length = 0;
              head = 0;
            } else if (head > 1024 && head * 2 >= queue.length) {
              const rem = queue.length - head;
              for (let i = 0; i < rem; i++) queue[i] = queue[head + i];
              queue.length = rem;
              head = 0;
            }
            suspended = false;
            try {
              if (ok) req.resolve(val);
              else req.reject(val);
            } catch (err) {
              if (!draining) busy = false;
              throw err;
            }
            if (!draining) drain();
          };
          const awaitVal = (value: unknown, onOk: Callback, onErr: Callback) => {
            try {
              resolvePromise(value).then(onOk, onErr);
            } catch (err) {
              onErr(err);
            }
          };
          const step = (kind: Kind, arg: unknown) => {
            let res: IteratorResult<unknown, unknown>;
            try {
              res = reflectApply(syncGenMethods[kind], gen, [arg]) as IteratorResult<
                unknown,
                unknown
              >;
            } catch (err) {
              completed = true;
              finish(false, err);
              return;
            }
            if (res.value instanceof AwaitMark) {
              const mode = res.value.mode;
              awaitVal(
                res.value.v,
                (val) => {
                  if (mode === 2) {
                    step(
                      'throw',
                      new NativeTypeError(
                        isObjectLike(val)
                          ? 'The iterator does not provide a "throw" method.'
                          : 'Iterator result is not an object',
                      ),
                    );
                    return;
                  }
                  if (mode === 1 && isObjectLike(val)) {
                    let done: boolean;
                    let value: unknown;
                    try {
                      done = Boolean(val.done);
                      value = val.value;
                    } catch (err) {
                      step('throw', err);
                      return;
                    }
                    step(done ? 'return' : 'next', { value, done });
                    return;
                  }
                  step('next', val);
                },
                (err) => step('throw', err),
              );
              return;
            }
            if (res.value instanceof RawYield) {
              finish(true, { value: res.value.v, done: false });
              return;
            }
            if (res.done) {
              completed = true;
              finish(true, { value: res.value, done: true });
              return;
            }
            awaitVal(
              res.value,
              (val) => finish(true, { value: val, done: false }),
              (err) => step('throw', err),
            );
          };
          const drain = () => {
            if (draining) return;
            draining = true;
            busy = true;
            try {
              while (head < queue.length) {
                const req = queue[head]!;
                suspended = true;
                if (req.kind === 'return') {
                  if (!started || completed) {
                    completed = true;
                    awaitVal(
                      req.arg,
                      (val) => finish(true, { value: val, done: true }),
                      (err) => finish(false, err),
                    );
                  } else {
                    awaitVal(
                      req.arg,
                      (val) => step('return', val),
                      (err) => step('throw', err),
                    );
                  }
                } else if (completed) {
                  if (req.kind === 'throw') finish(false, req.arg);
                  else finish(true, { value: undefined, done: true });
                } else if (!started && req.kind === 'throw') {
                  completed = true;
                  finish(false, req.arg);
                } else {
                  started = true;
                  step(req.kind, req.arg);
                }
                if (suspended) return;
              }
              busy = false;
            } catch (err) {
              if (!suspended) busy = false;
              throw err;
            } finally {
              draining = false;
            }
          };
          const push = (kind: Kind, arg: unknown) =>
            createPromise((resolve, reject) => {
              queue[queue.length] = { kind, arg, resolve, reject };
              if (!busy) drain();
            });
          const iter = objectCreate(asyncGenInstanceProto) as Record<string, Callback>;
          defineMethod(iter, 'next', (arg?: unknown) => push('next', arg));
          defineMethod(iter, 'throw', (arg?: unknown) => push('throw', arg));
          defineMethod(iter, 'return', (arg?: unknown) => push('return', arg));
          return iter;
        },
        u: (stack: DisposeItem[], value: unknown, isAsync: number) => {
          if (value === null || value === undefined) {
            if (isAsync) stack[stack.length] = { a: true, s: false, fn: undefined, v: undefined };
            return value;
          }
          if (!isObjectLike(value)) throw new NativeTypeError('Object expected');
          const target = value as Record<symbol, unknown>;
          let method: unknown;
          let syncFallback = false;
          if (isAsync) {
            method = target[asyncDisposeSymbol];
            if (method === undefined || method === null) {
              method = target[disposeSymbol];
              syncFallback = true;
            }
          } else {
            method = target[disposeSymbol];
          }
          if (typeof method !== 'function') throw new NativeTypeError('Object not disposable');
          stack[stack.length] = {
            a: Boolean(isAsync),
            s: syncFallback,
            fn: method as Callback,
            v: value,
          };
          return value;
        },
        dp: (stack: DisposeItem[], box: ErrBox): { v: unknown } | undefined => {
          let flags = box[2] ?? 0;
          while (stack.length > 0) {
            const item = stack[stack.length - 1];
            stack.length--;
            if (!item.a) {
              try {
                reflectApply(item.fn!, item.v, []);
              } catch (err) {
                recordDisposeError(box, err);
              }
              continue;
            }
            if (!item.fn) {
              flags |= 1;
              continue;
            }
            try {
              const res = reflectApply(item.fn, item.v, []);
              box[2] = flags | 2;
              return { v: item.s ? undefined : res };
            } catch (err) {
              recordDisposeError(box, err);
            }
          }
          if ((flags & 1) !== 0 && (flags & 2) === 0) {
            box[2] = flags | 2;
            return { v: undefined };
          }
          box[2] = flags;
          return undefined;
        },
        de: recordDisposeError,
        df: (box: ErrBox): void => {
          if (box[0]) throw box[1];
        },
      };
    })() as Record<string, unknown>,
  };
  /**
   * Node's MessagePort and BroadcastChannel are handles: their listeners run in
   * the context that created the channel, not the one that registered or posted.
   * The engine dispatches these events itself, so each listener is wrapped.
   */
  function bindTarget(target: EventTarget, handlers: string[]) {
    const scope = capture((fn: unknown, receiver: unknown, args: unknown) =>
      // Only called below, with a callable and its argument list.
      reflectApply(fn as Callback, receiver, args as unknown[]),
    );
    const wrappers = new WeakMap<object, EventListener>();
    const wrap = (listener: unknown): unknown => {
      if (typeof listener !== 'function' && !record(listener)) return listener;
      let wrapper = reflectApply(weakMapGet, wrappers, [listener]) as EventListener | undefined;
      if (!wrapper) {
        wrapper = function (this: unknown, event: Event) {
          if (typeof listener === 'function') return scope(listener, this, [event]);
          const handle = listener.handleEvent;
          if (typeof handle === 'function') scope(handle, listener, [event]);
        };
        reflectApply(weakMapSet, wrappers, [listener, wrapper]);
      }
      return wrapper;
    };
    const { addEventListener, removeEventListener } = target;
    Object.defineProperties(target, {
      addEventListener: {
        configurable: true,
        writable: true,
        value(type: string, listener: unknown, options?: unknown) {
          return reflectApply(addEventListener, this, [type, wrap(listener), options]);
        },
      },
      removeEventListener: {
        configurable: true,
        writable: true,
        value(type: string, listener: unknown, options?: unknown) {
          const wrapper =
            typeof listener === 'function' || record(listener)
              ? (reflectApply(weakMapGet, wrappers, [listener]) as EventListener | undefined)
              : undefined;
          return reflectApply(removeEventListener, this, [type, wrapper ?? listener, options]);
        },
      },
    });
    for (const name of handlers) {
      let prototype: object | null = Object.getPrototypeOf(target);
      let descriptor: PropertyDescriptor | undefined;
      while (prototype && !(descriptor = Object.getOwnPropertyDescriptor(prototype, name)))
        prototype = Object.getPrototypeOf(prototype);
      const setter = descriptor?.set;
      if (!setter) continue;
      let assigned: unknown = null;
      Object.defineProperty(target, name, {
        configurable: true,
        enumerable: true,
        get: () => assigned,
        set(value: unknown) {
          assigned = typeof value === 'function' || record(value) ? value : null;
          reflectApply(setter, target, [typeof value === 'function' ? wrap(value) : value]);
        },
      });
    }
  }
  function installChannels() {
    const NativeChannel = globalThis.MessageChannel;
    const NativeBroadcast = globalThis.BroadcastChannel;
    const handlers = ['onmessage', 'onmessageerror'];
    const replace = (
      name: string,
      Native: { prototype: object },
      construct: (args: unknown[]) => object,
    ) => {
      const Context = function (this: unknown, ...args: unknown[]) {
        if (!new.target)
          throw new TypeError(`Class constructor ${name} cannot be invoked without 'new'`);
        return construct(args);
      };
      Context.prototype = Native.prototype;
      Object.defineProperty(Context, 'name', { configurable: true, value: name });
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: Context,
      });
    };
    replace('MessageChannel', NativeChannel, () => {
      const channel = new NativeChannel();
      bindTarget(channel.port1, handlers);
      bindTarget(channel.port2, handlers);
      return channel;
    });
    replace('BroadcastChannel', NativeBroadcast, (args) => {
      const channel: BroadcastChannel = Reflect.construct(NativeBroadcast, args);
      bindTarget(channel, handlers);
      return channel;
    });
  }
  /** Node's `events.EventEmitterAsyncResource`: every emit runs in the resource's scope. */
  function createEventEmitterAsyncResource(
    Emitter: new (
      options?: object,
    ) => {
      emit(event: string | symbol, ...args: unknown[]): boolean;
    },
  ) {
    const resources = new WeakMap<object, AsyncResource>();
    class EventEmitterReferencingAsyncResource extends AsyncResource {
      #emitter: object;
      constructor(emitter: object, type: unknown, options: unknown) {
        super(type, options);
        this.#emitter = emitter;
      }
      get eventEmitter() {
        return this.#emitter;
      }
    }
    const resourceOf = (emitter: object) => {
      const resource = reflectApply(weakMapGet, resources, [emitter]) as AsyncResource | undefined;
      if (!resource)
        throw Object.assign(
          new TypeError('Value of "this" must be of type EventEmitterAsyncResource'),
          {
            code: 'ERR_INVALID_THIS',
          },
        );
      return resource;
    };
    class GuestEventEmitterAsyncResource extends Emitter {
      constructor(options?: unknown) {
        let name: unknown;
        if (typeof options === 'string') {
          name = options;
          options = undefined;
        } else {
          const supplied = record(options) ? options.name : undefined;
          if (new.target === GuestEventEmitterAsyncResource && typeof supplied !== 'string')
            throw Object.assign(
              new TypeError('The "options.name" property must be of type string.'),
              { code: 'ERR_INVALID_ARG_TYPE' },
            );
          name = supplied || new.target.name;
        }
        super(record(options) ? options : undefined);
        reflectApply(weakMapSet, resources, [
          this,
          new EventEmitterReferencingAsyncResource(this, name, options),
        ]);
      }
      emit(event: string | symbol, ...args: unknown[]): boolean {
        // Truthiness of the listener result is the emitter's own return value.
        return Boolean(resourceOf(this).runInAsyncScope(super.emit, this, event, ...args));
      }
      emitDestroy() {
        resourceOf(this).emitDestroy();
      }
      get asyncId() {
        return resourceOf(this).asyncId();
      }
      get triggerAsyncId() {
        return resourceOf(this).triggerAsyncId();
      }
      get asyncResource() {
        return resourceOf(this);
      }
    }
    Object.defineProperty(GuestEventEmitterAsyncResource, 'name', {
      configurable: true,
      value: 'EventEmitterAsyncResource',
    });
    return GuestEventEmitterAsyncResource;
  }
  class AsyncHook {
    #callbacks: HookCallbacks;
    constructor(callbacks: HookCallbacks) {
      for (const name of ['init', 'before', 'after', 'destroy', 'promiseResolve'] as const) {
        const hook = callbacks[name];
        if (hook !== undefined && typeof hook !== 'function')
          throw Object.assign(new TypeError(`hook.${name} must be a function`), {
            code: 'ERR_ASYNC_CALLBACK',
          });
      }
      this.#callbacks = callbacks;
    }
    enable() {
      if (!enabledHooks.includes(this.#callbacks))
        enabledHooks = [...enabledHooks, this.#callbacks];
      return this;
    }
    disable() {
      enabledHooks = enabledHooks.filter((callbacks) => callbacks !== this.#callbacks);
      return this;
    }
  }
  function createHook(callbacks: unknown) {
    // Destructuring undefined or null is the engine's TypeError, as in Node.
    const { init, before, after, destroy, promiseResolve } = callbacks as HookCallbacks;
    return new AsyncHook({ init, before, after, destroy, promiseResolve });
  }
  /** A handle the runtime owns: a timer. The owner says when it is destroyed. */
  function resource(type: string, object: object) {
    const owned = createResource(type, object);
    return {
      run: (fn: Callback, receiver: unknown, args: unknown[]) =>
        runIn(owned, fn, receiver, args, true),
      destroy: () => queueDestroy(owned.frame.id),
    };
  }
  /** A one-shot callback resource, destroyed after it runs: a tick. */
  function once(fn: Callback, type: string): Callback {
    const owned = createResource(type, {});
    return function (this: unknown, ...args: unknown[]) {
      try {
        return runIn(owned, fn, this, args, true);
      } finally {
        queueDestroy(owned.frame.id);
      }
    };
  }
  let guestPromise: (native: object) => { promise: object; owner: Resource } | undefined = () =>
    undefined;
  /** Runs a process lifecycle listener in `frame` without announcing a resource. */
  const enter = (frame: Frame, fn: () => void) => {
    runIn({ frame }, fn, undefined, []);
  };
  // The frames Node runs the process lifecycle listeners in.
  const lifecycle = {
    /** `beforeExit` and a natural `exit` come from the loop itself: no context. */
    root: (fn: () => void) => enter(initial, fn),
    /** The frame `error` escaped from, if a timer, tick or host callback threw it. */
    thrown(error: unknown, fn: () => void) {
      if (escaped && escaped.error === error) {
        const frame = escaped.frame;
        escaped = undefined;
        enter(frame, fn);
      } else fn();
    },
    /** A rejection is reported as the promise's async ID with settlement-time stores. */
    promise(native: object) {
      const guest = guestPromise(native);
      return (
        guest && {
          promise: guest.promise,
          run: (fn: () => void) => enter(guest.owner.frame, fn),
        }
      );
    },
    /** True when `native` is an internal promise abandoned by a stack overflow. */
    isOrphan(native: object): boolean {
      const guest = guestPromise(native)?.promise;
      if (
        lateOrphans &&
        (reflectApply(weakSetHas, lateOrphans, [native]) ||
          (guest !== undefined && reflectApply(weakSetHas, lateOrphans, [guest])))
      )
        return true;
      if (orphans.length === 0) return false;
      if (!lateOrphans) lateOrphans = new NativeWeakSet();
      let found = false;
      for (let i = 0; i < orphans.length; i++) {
        const item = orphans[i];
        if (typeof item === 'object' && item !== null) {
          reflectApply(weakSetAdd, lateOrphans, [item]);
          if (item === native || item === guest) found = true;
        }
      }
      tryDrainOrphans(true);
      return found;
    },
  };
  function install() {
    const installed = installContextPromise<Resource>(capture, {
      create: (promise, parent) => createResource('PROMISE', promise, parent?.frame.id),
      run: (owner, fn, args) => runIn(owner, fn, undefined, args),
      adopt: (owner) => ({ frame: { ...owner.frame, stores: current.stores }, type: owner.type }),
      settled: settleResource,
      drain: () => {
        if (orphans.length > 0) tryDrainOrphans(true);
      },
      onOverflow: (item) => {
        orphans[orphans.length] = item;
      },
    });
    const { ContextPromise, guest } = installed;
    guestPromise = guest;
    resolvePromise = (value) => ContextPromise.resolve(value);
    createPromise = (executor) => new ContextPromise(executor);
    awaitOutcome = installed.awaitOutcome;
    createDeferred = installed.createDeferred;
    scheduleRejects = installed.scheduleRejects;
    markGuestHandled = installed.markHandled;
    // Eagerly touch the drain path once so stack-overflow recovery does not
    // pay lazy-compilation stack frames on first overflow.
    tryDrainOrphans();
    // Node implements queueMicrotask with an AsyncResource of type Microtask.
    globalThis.queueMicrotask = (fn) => {
      if (typeof fn !== 'function')
        throw invalidArgument(
          `The "callback" argument must be of type function. Received ${fn === null ? 'null' : typeof fn}`,
        );
      const microtask = new AsyncResource('Microtask', { requireManualDestroy: true });
      hostQueue(() => {
        try {
          microtask.runInAsyncScope(fn);
        } finally {
          microtask.emitDestroy();
        }
      });
    };
    installChannels();
  }
  return {
    install,
    capture,
    resource,
    once,
    flushDestroys,
    /** How a throwing hook ends the process; set by the bootstrap that owns stderr and exit. */
    setFatal(handler: (error: unknown) => void) {
      fatal = handler;
    },
    modules,
    lifecycle,
    createEventEmitterAsyncResource,
    hooks: {
      AsyncLocalStorage,
      AsyncResource,
      executionAsyncId: () => current.id,
      triggerAsyncId: () => current.trigger,
      executionAsyncResource: () => current.resource,
      createHook,
    },
  };
}
