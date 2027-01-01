import { fault } from './protocol';

type Callback = (...args: unknown[]) => unknown;
function callable(value: unknown): value is Callback {
  return typeof value === 'function';
}

/** How the owning async context sees guest promises: each one is a PROMISE resource. */
export interface PromiseTracker<Owner> {
  /** Announces a new promise. `parent` is the promise `then` was called on. */
  create(promise: object, parent?: Owner): Owner;
  /** Runs a reaction or adoption job as the promise's resource. */
  run(owner: Owner, fn: Callback, args: unknown[]): unknown;
  /** Rebinds `owner` to the continuation that called resolve(thenable). */
  adopt?(owner: Owner): Owner;
  /** The promise was fulfilled or rejected. */
  settled(owner: Owner): void;
  /** Drains abandoned async-function promises before reporting unhandled rejections. */
  drain?(): void;
  /** Records a retry callback when scheduling a microtask fails on stack overflow. */
  onOverflow?(retry: () => void): void;
}

/** Settled box returned to native-await suspension without an extra `.then` tick. */
export interface PromiseOutcome {
  ok: boolean;
  value: unknown;
}

const objectCreate = Object.create;
const reflectApply = Reflect.apply;
const reflectGet = Reflect.get;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const NativeTypeError = TypeError;

const noop = () => {};
function makeOutcome(ok: boolean, value: unknown): PromiseOutcome {
  const out = objectCreate(null) as PromiseOutcome;
  out.ok = ok;
  out.value = value;
  return out;
}

/** Native promises schedule reactions; boxed values keep thenable adoption under context control. */
export function installContextPromise<Owner>(
  capture: (fn: Callback) => Callback,
  tracker: PromiseTracker<Owner>,
) {
  const NativePromise = globalThis.Promise;
  const nativeThen = NativePromise.prototype.then;
  const nativeResolve = NativePromise.resolve.bind(NativePromise);
  const enqueue = globalThis.queueMicrotask.bind(globalThis);
  const nativeAll = NativePromise.all;
  const nativeAllSettled = NativePromise.allSettled;
  const nativeRace = NativePromise.race;
  const nativeAny = NativePromise.any;
  const nullOutcome =
    typeof __INBROWSER_NATIVE_AWAIT__ !== 'undefined' && __INBROWSER_NATIVE_AWAIT__
      ? nativeResolve(makeOutcome(true, null))
      : undefined;
  const undefOutcome =
    typeof __INBROWSER_NATIVE_AWAIT__ !== 'undefined' && __INBROWSER_NATIVE_AWAIT__
      ? nativeResolve(makeOutcome(true, undefined))
      : undefined;
  type Box = { value: unknown };
  // The engine promise behind each guest promise only schedules reactions. Its
  // species keeps the promises that scheduling derives out of the guest's sight.
  class SchedulingPromise<Value> extends NativePromise<Value> {
    static get [Symbol.species]() {
      return NativePromise;
    }
  }
  // Set by `then` for the promise it is about to construct.
  let parent: Owner | undefined;
  // The engine reports an unhandled rejection against the scheduling promise.
  // This names the guest promise it stands for and the resource that owns it.
  const guests = new WeakMap<object, { promise: object; owner: Owner }>();
  let awaitOutcome: (
    value: unknown,
    asyncOwner?: Owner,
  ) => { outcome: Promise<PromiseOutcome>; owner: Owner } = () => {
    throw fault('EPROTO', 'Native-await promise bridge is disabled');
  };
  let createDeferred: () => {
    promise: object;
    resolve: Callback;
    reject: Callback;
    owner: Owner;
    markHandled: () => void;
  } = () => {
    throw fault('EPROTO', 'Native-await promise bridge is disabled');
  };
  let markHandledValue: (value: unknown) => void = noop;
  // Rejections still unhandled when this microtask runs receive an engine
  // sentinel promise (still within the same microtask checkpoint), avoiding
  // sentinel allocation on synchronously caught rejections and keeping
  // `new SchedulingPromise` / `PromiseRejectCallback` off exhausted stacks.
  let pendingRejects: ContextPromise[] = [];
  let rejectsScheduled = false;
  let flushRejects: () => void = noop;
  const scheduleRejects = () => {
    if (rejectsScheduled || pendingRejects.length === 0) return;
    try {
      enqueue(flushRejects);
      rejectsScheduled = true;
    } catch {
      try {
        tracker.onOverflow?.(scheduleRejects);
      } catch {}
    }
  };
  class ContextPromise {
    #native: Promise<Box> | undefined;
    #owner: Owner;
    #outcome: PromiseOutcome | undefined;
    #waiters: Array<(outcome: PromiseOutcome) => void> | undefined;
    #handled = false;
    constructor(executor: unknown) {
      if (!callable(executor)) throw new NativeTypeError('Promise resolver is not a function');
      const ownerParent = parent;
      parent = undefined;
      const owner = tracker.create(this, ownerParent);
      this.#owner = owner;
      const runExecutor = (fulfill: (value: unknown) => void, reject: (error: unknown) => void) => {
        let resolved = false;
        let committed = false;
        const adopt = (value: unknown): void => {
          if (value === this) {
            reject(new NativeTypeError('Chaining cycle detected for promise'));
            return;
          }
          if ((typeof value === 'object' && value !== null) || callable(value)) {
            let then: unknown;
            try {
              then = reflectGet(value, 'then');
            } catch (error) {
              reject(error);
              return;
            }
            if (callable(then)) {
              const invoke = then;
              // The adoption job belongs to the promise being resolved.
              const task = () => {
                let called = false;
                try {
                  reflectApply(invoke, value, [
                    (next: unknown) => {
                      if (!called) {
                        called = true;
                        adopt(next);
                      }
                    },
                    (error: unknown) => {
                      if (!called) {
                        called = true;
                        reject(error);
                      }
                    },
                  ]);
                } catch (error) {
                  if (!called) {
                    called = true;
                    reject(error);
                  }
                }
              };
              try {
                const adoptOwner = tracker.adopt ? tracker.adopt(owner) : owner;
                enqueue(() => {
                  tracker.run(adoptOwner, task, []);
                });
              } catch (error) {
                if (#native in value) {
                  const target = value as ContextPromise;
                  if (!target.#native) target.#handled = true;
                  else
                    try {
                      target.#markHandled();
                    } catch {}
                }
                throw error;
              }
              return;
            }
          }
          fulfill(value);
        };
        try {
          executor(
            (value: unknown) => {
              if (!resolved) {
                resolved = true;
                adopt(value);
                committed = true;
              }
            },
            (error: unknown) => {
              if (!resolved) {
                resolved = true;
                reject(error);
                committed = true;
              }
            },
          );
        } catch (error) {
          if (!resolved) {
            resolved = true;
            reject(error);
            committed = true;
          } else if (!committed) {
            // `adopt` or `reject` aborted (e.g. stack overflow) before
            // settling or queuing adoption; rethrow instead of returning a
            // permanently pending ContextPromise.
            if (!this.#native) this.#handled = true;
            else
              try {
                this.#markHandled();
              } catch {}
            throw error;
          }
        }
      };
      if (typeof __INBROWSER_NATIVE_AWAIT__ !== 'undefined' && __INBROWSER_NATIVE_AWAIT__) {
        const settle = (ok: boolean, value: unknown) => {
          const outcome = makeOutcome(ok, value);
          // Notify `promiseResolve` hooks before setting `#outcome` so any
          // `p.then()` registered inside the hook queues after prior waiters.
          try {
            tracker.settled(owner);
          } finally {
            this.#outcome = outcome;
            if (!ok && !this.#handled) {
              pendingRejects[pendingRejects.length] = this;
              if (!rejectsScheduled) {
                try {
                  scheduleRejects();
                } catch {}
              }
            }
            const waiters = this.#waiters;
            if (waiters) {
              this.#waiters = undefined;
              for (let i = 0; i < waiters.length; i++) waiters[i](outcome);
            }
          }
        };
        runExecutor(
          (value) => settle(true, value),
          (error) => settle(false, error),
        );
      } else {
        const native = new SchedulingPromise<Box>((settleFulfilled, settleRejected) => {
          // Hooks observe settlement, not the call that started resolution.
          runExecutor(
            (value) => {
              tracker.settled(owner);
              settleFulfilled({ value });
            },
            (error) => {
              tracker.settled(owner);
              settleRejected(error);
            },
          );
        });
        this.#native = native;
        reflectApply(weakMapSet, guests, [native, { promise: this, owner }]);
      }
    }
    #markHandled() {
      if (this.#handled) return;
      const native = this.#native;
      if (native) {
        reflectApply(nativeThen, native, [undefined, noop]);
        this.#native = undefined;
      } else if (pendingRejects.length > 0 && pendingRejects[pendingRejects.length - 1] === this) {
        pendingRejects.length--;
      }
      this.#handled = true;
    }
    static {
      if (typeof __INBROWSER_NATIVE_AWAIT__ !== 'undefined' && __INBROWSER_NATIVE_AWAIT__) {
        markHandledValue = (value: unknown) => {
          if (typeof value === 'object' && value !== null && #native in value) {
            (value as ContextPromise).#markHandled();
          }
        };
        flushRejects = () => {
          try {
            tracker.drain?.();
          } finally {
            rejectsScheduled = false;
          }
          while (pendingRejects.length > 0) {
            const list = pendingRejects;
            pendingRejects = [];
            for (let i = 0; i < list.length; i++) {
              const p = list[i];
              if (p.#handled || p.#native !== undefined) continue;
              const outcome = p.#outcome;
              if (!outcome || outcome.ok) continue;
              let rejectNative!: (reason: unknown) => void;
              const native = new SchedulingPromise<Box>((_res, rej) => {
                rejectNative = rej;
              });
              // Record ownership before rejecting so an overflow in WeakMap.set
              // can never leave an unowned rejected sentinel promise.
              reflectApply(weakMapSet, guests, [native, { promise: p, owner: p.#owner }]);
              p.#native = native;
              rejectNative(outcome.value);
            }
          }
        };
        awaitOutcome = (value: unknown, asyncOwner?: Owner) => {
          if (value === null || (typeof value !== 'object' && !callable(value))) {
            const outcome =
              value === null
                ? nullOutcome!
                : value === undefined
                  ? undefOutcome!
                  : nativeResolve(makeOutcome(true, value));
            const owner = tracker.create({}, asyncOwner);
            tracker.settled(owner);
            return { outcome, owner };
          }
          let target: ContextPromise;
          if (#native in value && value.constructor === ContextPromise) {
            target = value as ContextPromise;
          } else {
            parent = asyncOwner;
            target = new ContextPromise((resolve: Callback) => resolve(value));
          }
          target.#markHandled();
          if (target.#outcome !== undefined) {
            return { outcome: nativeResolve(target.#outcome), owner: target.#owner };
          }
          const outcome = new NativePromise<PromiseOutcome>((resolve) => {
            if (!target.#waiters) target.#waiters = [resolve];
            else target.#waiters[target.#waiters.length] = resolve;
          });
          return { outcome, owner: target.#owner };
        };
        createDeferred = () => {
          let resolve!: Callback;
          let reject!: Callback;
          const promise = new ContextPromise((res: Callback, rej: Callback) => {
            resolve = res;
            reject = rej;
          });
          return {
            promise,
            resolve,
            reject,
            owner: promise.#owner,
            markHandled: () => promise.#markHandled(),
          };
        };
      }
    }
    // Engine promises reach guest code from host APIs and from the runtime's own
    // async functions. They pass this constructor's brand checks, and their
    // reactions capture context through the patched engine `then`. Their
    // `constructor` stays the engine's: redirecting it would route the engine's
    // own species lookups, and so every internal await, through guest promises.
    static [Symbol.hasInstance](value: unknown) {
      return (
        typeof value === 'object' &&
        value !== null &&
        (#native in value || value instanceof NativePromise)
      );
    }
    then(fulfilled?: unknown, rejected?: unknown): unknown {
      if (!(#native in this)) {
        if (!((this as unknown) instanceof NativePromise))
          throw new NativeTypeError(
            'Method Promise.prototype.then called on incompatible receiver',
          );
        return reflectApply(NativePromise.prototype.then, this, [fulfilled, rejected]);
      }
      const onFulfilled = callable(fulfilled) ? fulfilled : undefined;
      const onRejected = callable(rejected) ? rejected : undefined;
      // The experiment currently supports its own Promise class, not species overrides.
      if (this.constructor !== ContextPromise)
        throw fault('ENOSYS', 'Promise subclasses are not supported in experimental async context');
      // The derived promise is the resource its reaction runs as. The reaction
      // only runs in a later job, after `derived` has been assigned.
      parent = this.#owner;
      const derived: ContextPromise = new ContextPromise((resolve: Callback, reject: Callback) => {
        if (typeof __INBROWSER_NATIVE_AWAIT__ !== 'undefined' && __INBROWSER_NATIVE_AWAIT__) {
          this.#markHandled();
          const react = (outcome: PromiseOutcome) =>
            tracker.run(
              derived.#owner,
              () => {
                try {
                  if (outcome.ok) resolve(onFulfilled ? onFulfilled(outcome.value) : outcome.value);
                  else if (onRejected) resolve(onRejected(outcome.value));
                  else reject(outcome.value);
                } catch (caught) {
                  reject(caught);
                }
              },
              [],
            );
          const settled = this.#outcome;
          if (settled !== undefined) {
            enqueue(() => react(settled));
          } else {
            const waiter = (outcome: PromiseOutcome) => enqueue(() => react(outcome));
            if (!this.#waiters) this.#waiters = [waiter];
            else this.#waiters[this.#waiters.length] = waiter;
          }
          return;
        }
        reflectApply(nativeThen, this.#native, [
          (value: unknown) =>
            tracker.run(
              derived.#owner,
              () => {
                // The private native promise is fulfilled exclusively with Box values.
                const box = value as Box;
                try {
                  resolve(onFulfilled ? onFulfilled(box.value) : box.value);
                } catch (error) {
                  reject(error);
                }
              },
              [],
            ),
          (error: unknown) =>
            tracker.run(
              derived.#owner,
              () => {
                try {
                  if (onRejected) resolve(onRejected(error));
                  else reject(error);
                } catch (caught) {
                  reject(caught);
                }
              },
              [],
            ),
        ]);
      });
      return derived;
    }
    catch(rejected?: unknown) {
      return this.then(undefined, rejected);
    }
    finally(fn?: unknown) {
      if (!callable(fn)) return this.then(fn, fn);
      return this.then(
        (value: unknown) => ContextPromise.resolve(fn()).then(() => value),
        (error: unknown) =>
          ContextPromise.resolve(fn()).then(() => {
            throw error;
          }),
      );
    }
    static resolve(value?: unknown): ContextPromise {
      // An engine promise is adopted like any thenable, which makes it a guest promise.
      if (value instanceof ContextPromise && value.constructor === this) return value;
      return new this((resolve: Callback) => resolve(value));
    }
    static reject(error: unknown) {
      return new this((_resolve: Callback, reject: Callback) => reject(error));
    }
    static all(values: Iterable<unknown>) {
      return reflectApply(nativeAll, this, [values]);
    }
    static allSettled(values: Iterable<unknown>) {
      return reflectApply(nativeAllSettled, this, [values]);
    }
    static race(values: Iterable<unknown>) {
      return reflectApply(nativeRace, this, [values]);
    }
    static any(values: Iterable<unknown>) {
      return reflectApply(nativeAny, this, [values]);
    }
    static get [Symbol.species]() {
      return this;
    }
    get [Symbol.toStringTag]() {
      return 'Promise';
    }
  }
  Object.defineProperty(ContextPromise, 'name', { configurable: true, value: 'Promise' });
  Object.defineProperty(globalThis, 'Promise', {
    configurable: true,
    writable: true,
    value: ContextPromise,
  });
  const wrap = (fn: unknown) => (callable(fn) ? capture(fn) : fn);
  Object.defineProperty(NativePromise.prototype, 'then', {
    ...Object.getOwnPropertyDescriptor(NativePromise.prototype, 'then'),
    value: function (this: Promise<unknown>, fulfilled?: unknown, rejected?: unknown) {
      return reflectApply(nativeThen, this, [wrap(fulfilled), wrap(rejected)]);
    },
  });
  return {
    ContextPromise,
    /** The guest promise and owner behind a scheduling promise the engine reported. */
    guest: (native: object) =>
      reflectApply(weakMapGet, guests, [native]) as { promise: object; owner: Owner } | undefined,
    awaitOutcome,
    createDeferred,
    scheduleRejects,
    markHandled: markHandledValue,
  };
}
