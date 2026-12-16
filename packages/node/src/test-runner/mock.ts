import { isBuiltin } from '../builtin-modules';
import type { TestRunnerBuiltinsDeps } from '../builtins/test-runner';
import { hasExecArgvFlag } from '../exec-argv';
import { createTimerPromises } from '../timer-promises';
import {
  createInvalidArgType,
  createInvalidArgValue,
  createInvalidState,
  createOutOfRange,
  extractCallerLocation,
  getProcessExecArgv,
  isRecord,
} from './types';

type AnyFn = (this: unknown, ...args: unknown[]) => unknown;

const kCustomPromisifiedSymbol = Symbol.for('nodejs.util.promisify.custom');
const TIMEOUT_MAX = 2_147_483_647;
const BAD_EXPORTS_MESSAGE =
  'Cannot create mock because named exports cannot be applied to the provided default export.';

function isAnyFn(value: unknown): value is AnyFn {
  return typeof value === 'function';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

function validateObjectArg(value: unknown, name: string): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw createInvalidArgType(name, 'of type object', value);
  }
}

export interface MockCallRecord {
  arguments: unknown[];
  error: unknown;
  result: unknown;
  stack: Error;
  target: unknown;
  this: unknown;
}

export interface MockFunctionOptions {
  times?: number;
}

export interface MockMethodOptions extends MockFunctionOptions {
  getter?: boolean;
  setter?: boolean;
}

function validateTimesOption(times: unknown): number {
  if (times === undefined || times === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (typeof times !== 'number') {
    throw createInvalidArgType('options.times', 'of type number', times);
  }
  if (!Number.isSafeInteger(times) || times < 1) {
    throw createOutOfRange('options.times', '>= 1 && <= 9007199254740991', times);
  }
  return times;
}

export class MockFunctionContext {
  readonly #calls: MockCallRecord[] = [];
  readonly #original: AnyFn;
  #implementation: AnyFn;
  readonly #times: number;
  readonly #onceImplementations = new Map<number, AnyFn>();
  readonly #unhook: (() => void) | undefined;

  constructor(original: AnyFn, implementation: AnyFn, times: number, unhook?: () => void) {
    this.#original = original;
    this.#implementation = implementation;
    this.#times = times;
    this.#unhook = unhook;
  }

  get calls(): MockCallRecord[] {
    return this.#calls.slice();
  }

  callCount(): number {
    return this.#calls.length;
  }

  mockImplementation(implementation: AnyFn): void {
    if (typeof implementation !== 'function') {
      throw createInvalidArgType('implementation', 'of type function', implementation);
    }
    this.#implementation = implementation;
  }

  mockImplementationOnce(implementation: AnyFn, onCall?: number): void {
    if (typeof implementation !== 'function') {
      throw createInvalidArgType('implementation', 'of type function', implementation);
    }
    const currentCallCount = this.#calls.length;
    let targetCall = currentCallCount;
    if (onCall !== undefined) {
      if (typeof onCall !== 'number') {
        throw createInvalidArgType('onCall', 'of type number', onCall);
      }
      if (!Number.isSafeInteger(onCall) || onCall < currentCallCount) {
        throw createOutOfRange('onCall', `>= ${currentCallCount} && <= 9007199254740991`, onCall);
      }
      targetCall = onCall;
    }
    this.#onceImplementations.set(targetCall, implementation);
  }

  restore(): void {
    if (this.#unhook) {
      this.#unhook();
    } else {
      this.#implementation = this.#original;
    }
  }

  resetCalls(): void {
    this.#calls.length = 0;
  }

  invoke(thisArg: unknown, args: unknown[], target: unknown, newTarget: unknown): unknown {
    const callIdx = this.#calls.length;
    const onceFn = this.#onceImplementations.get(callIdx);
    const activeFn = onceFn ?? this.#implementation;
    if (callIdx + 1 === this.#times) {
      this.restore();
    }
    if (onceFn !== undefined) this.#onceImplementations.delete(callIdx);

    const capturedArgs = [...args];
    let result: unknown;
    let error: unknown;
    try {
      result =
        newTarget !== undefined
          ? Reflect.construct(
              activeFn,
              capturedArgs,
              typeof newTarget === 'function' ? newTarget : activeFn,
            )
          : Reflect.apply(activeFn, thisArg, capturedArgs);
      return result;
    } catch (err) {
      error = err;
      throw err;
    } finally {
      const baseRecord: Record<string, unknown> = Object.create(null);
      const record: MockCallRecord = Object.assign(baseRecord, {
        arguments: capturedArgs,
        error,
        result,
        stack: new Error(),
        target: newTarget !== undefined ? target : undefined,
        this: newTarget !== undefined ? result : thisArg,
      });
      this.#calls.push(record);
    }
  }
}

function createMockProxy(
  baseFn: AnyFn,
  ctx: MockFunctionContext,
): AnyFn & { mock: MockFunctionContext } {
  const proxy = new Proxy(baseFn, {
    apply(target, thisArg, argArray) {
      return ctx.invoke(thisArg, argArray, target, undefined);
    },
    construct(target, argArray, newTarget) {
      const out = ctx.invoke(undefined, argArray, target, newTarget);
      return isRecord(out) || typeof out === 'function' ? out : {};
    },
    get(target, prop, receiver) {
      if (prop === 'mock') return ctx;
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (prop === 'mock') return true;
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'mock') {
        return {
          value: ctx,
          writable: false,
          enumerable: false,
          configurable: true,
        };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  // Invariant: Proxy over baseFn intercepts .mock reads with ctx.
  return proxy as AnyFn & { mock: MockFunctionContext };
}

function findPropertyDescriptor(
  object: object,
  propName: PropertyKey,
): { ownDesc: PropertyDescriptor | undefined; resolvedDesc: PropertyDescriptor | undefined } {
  const ownDesc = Object.getOwnPropertyDescriptor(object, propName);
  let protoHolder: object | null = object;
  let resolvedDesc = ownDesc;
  while (!resolvedDesc && protoHolder !== null) {
    protoHolder = Object.getPrototypeOf(protoHolder);
    if (protoHolder !== null) {
      resolvedDesc = Object.getOwnPropertyDescriptor(protoHolder, propName);
    }
  }
  return { ownDesc, resolvedDesc };
}

export interface MockPropertyAccessRecord {
  type: 'get' | 'set';
  value: unknown;
  stack: Error;
}

export class MockPropertyContext implements Restorable {
  #currentValue: unknown;
  readonly #accesses: MockPropertyAccessRecord[] = [];
  readonly #onceValues = new Map<number, unknown>();
  readonly #restoreFn: () => void;

  constructor(initialValue: unknown, restoreFn: () => void) {
    this.#currentValue = initialValue;
    this.#restoreFn = restoreFn;
  }

  get accesses(): MockPropertyAccessRecord[] {
    return this.#accesses.slice();
  }

  accessCount(): number {
    return this.#accesses.length;
  }

  mockImplementation(value: unknown): void {
    this.recordSet(value);
  }

  mockImplementationOnce(value: unknown, onAccess?: number): void {
    const minAccess = this.#accesses.length;
    let index = minAccess;
    if (onAccess !== undefined) {
      if (typeof onAccess !== 'number') {
        throw createInvalidArgType('onAccess', 'of type number', onAccess);
      }
      if (!Number.isInteger(onAccess)) {
        throw createOutOfRange('onAccess', 'an integer', onAccess);
      }
      if (onAccess < minAccess || onAccess > Number.MAX_SAFE_INTEGER) {
        throw createOutOfRange('onAccess', `>= ${minAccess} && <= 9007199254740991`, onAccess);
      }
      index = onAccess;
    }
    this.#onceValues.set(index, value);
  }

  resetAccesses(): void {
    this.#accesses.length = 0;
  }

  restore(): void {
    this.#restoreFn();
  }

  /** @internal */
  recordGet(): unknown {
    const index = this.#accesses.length;
    let value: unknown;
    if (this.#onceValues.has(index)) {
      value = this.#onceValues.get(index);
      this.#onceValues.delete(index);
    } else {
      value = this.#currentValue;
    }
    const entry = Object.assign(Object.create(null) as Record<string, unknown>, {
      type: 'get',
      value,
      stack: new Error(),
    }) as unknown as MockPropertyAccessRecord;
    this.#accesses.push(entry);
    return value;
  }

  /** @internal */
  recordSet(value: unknown): void {
    this.#currentValue = value;
    const entry = Object.assign(Object.create(null) as Record<string, unknown>, {
      type: 'set',
      value,
      stack: new Error(),
    }) as unknown as MockPropertyAccessRecord;
    this.#accesses.push(entry);
  }
}

type TimerApiName =
  | 'setTimeout'
  | 'setInterval'
  | 'setImmediate'
  | 'Date'
  | 'scheduler.wait'
  | 'AbortSignal.timeout';

const DEFAULT_TIMER_APIS: ReadonlyArray<TimerApiName> = [
  'setTimeout',
  'setInterval',
  'setImmediate',
  'Date',
  'scheduler.wait',
  'AbortSignal.timeout',
];
const SUPPORTED_TIMER_APIS = new Set<string>(DEFAULT_TIMER_APIS);
const currentlyMockedApis = new Set<string>();
const activeNumericCancels = new Set<(id: number) => boolean>();
let nextMockTimerId = 1;
const realDateGetTime = Date.prototype.getTime;

function tryGetDateTime(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return realDateGetTime.call(value);
  } catch {
    return undefined;
  }
}

function normalizeDelay(delay: unknown, isInterval: boolean): number {
  if (delay === undefined) return isInterval ? 1 : 0;
  const num = typeof delay === 'number' ? delay : Number(delay);
  if (!Number.isFinite(num) || num < 0 || num > TIMEOUT_MAX) return 1;
  const truncated = Math.trunc(num);
  if (isInterval && truncated < 1) return 1;
  return truncated;
}

interface ScheduledMockTimer {
  id: number;
  runAt: number;
  order: number;
  delay: number;
  immediate: boolean;
  interval: number | undefined;
  callback: (...args: unknown[]) => void;
  args: unknown[];
  cleared: boolean;
  queued: boolean;
  refed: boolean;
}

interface HandleOwner {
  refreshEntry(entry: ScheduledMockTimer): void;
  closeEntry(entry: ScheduledMockTimer): void;
}

class MockTimerHandle {
  readonly #entry: ScheduledMockTimer;
  readonly #owner: HandleOwner;
  constructor(entry: ScheduledMockTimer, owner: HandleOwner) {
    this.#entry = entry;
    this.#owner = owner;
  }
  get entry(): ScheduledMockTimer {
    return this.#entry;
  }
  hasRef(): boolean {
    return this.#entry.refed;
  }
  ref(): this {
    this.#entry.refed = true;
    return this;
  }
  unref(): this {
    this.#entry.refed = false;
    return this;
  }
  refresh(): this {
    this.#owner.refreshEntry(this.#entry);
    return this;
  }
  close(): this {
    this.#owner.closeEntry(this.#entry);
    return this;
  }
  [Symbol.dispose](): void {
    this.#owner.closeEntry(this.#entry);
  }
  [Symbol.toPrimitive](): number {
    return this.#entry.id;
  }
}

interface SavedPropertyPatch {
  holder: object;
  key: PropertyKey;
  descriptor: PropertyDescriptor | undefined;
}

export interface MockTimersEnableOptions {
  apis?: ReadonlyArray<TimerApiName>;
  now?: number | Date;
}

export class MockTimers {
  readonly #deps: TestRunnerBuiltinsDeps;
  #enabled = false;
  #now = 0;
  #nextOrder = 1;
  #executing: ScheduledMockTimer | undefined;
  readonly #queue: ScheduledMockTimer[] = [];
  readonly #patches: SavedPropertyPatch[] = [];
  readonly #claimedApis: string[] = [];
  readonly #cancelNumeric = (id: number): boolean => {
    if (this.#executing && this.#executing.id === id) {
      this.#executing.cleared = true;
      if (this.#executing.queued) this.#dequeue(this.#executing);
      return true;
    }
    const idx = this.#queue.findIndex((entry) => entry.id === id);
    if (idx >= 0) {
      const entry = this.#queue[idx];
      entry.cleared = true;
      entry.queued = false;
      this.#queue.splice(idx, 1);
      return true;
    }
    return false;
  };
  readonly #handleOwner: HandleOwner = {
    refreshEntry: (entry) => {
      if (!this.#enabled || entry.immediate || entry.cleared) return;
      if (entry.queued) this.#dequeue(entry);
      entry.runAt = this.#now + entry.delay;
      entry.order = this.#nextOrder++;
      this.#insertSorted(entry);
    },
    closeEntry: (entry) => {
      entry.cleared = true;
      if (entry.queued) this.#dequeue(entry);
    },
  };

  constructor(deps: TestRunnerBuiltinsDeps) {
    this.#deps = deps;
  }

  enable(options?: MockTimersEnableOptions | ReadonlyArray<TimerApiName>): void {
    if (this.#enabled) {
      throw createInvalidState('MockTimers is already enabled!');
    }

    let apis: ReadonlyArray<unknown> = DEFAULT_TIMER_APIS;
    let initialNow = 0;

    if (Array.isArray(options)) {
      apis = options;
    } else if (options !== undefined) {
      if (!isRecord(options)) {
        throw createInvalidArgType('options', 'of type object', options);
      }
      if (options.apis !== undefined && options.apis !== null) {
        if (!Array.isArray(options.apis)) {
          throw createInvalidArgType('options.apis', 'an instance of Array', options.apis);
        }
        apis = options.apis;
      }
      if (options.now !== undefined && options.now !== null) {
        const dateTs = tryGetDateTime(options.now);
        if (dateTs !== undefined) {
          if (!Number.isFinite(dateTs)) {
            throw createInvalidArgValue('options.now', options.now, 'must be a valid Date');
          }
          initialNow = dateTs;
        } else if (typeof options.now === 'number') {
          if (!Number.isFinite(options.now) || options.now < 0) {
            throw createInvalidArgValue(
              'options.now',
              options.now,
              'must be a non-negative finite number',
            );
          }
          initialNow = options.now;
        } else {
          throw createInvalidArgType('options.now', 'of type number or Date', options.now);
        }
      }
    }

    const enabledSet = new Set<TimerApiName>();
    for (const api of apis) {
      if (typeof api !== 'string' || !SUPPORTED_TIMER_APIS.has(api)) {
        throw createInvalidArgValue('options.apis', api, `option ${String(api)} is not supported`);
      }
      // Invariant: validated api against SUPPORTED_TIMER_APIS above.
      enabledSet.add(api as TimerApiName);
    }
    const patchSchedulerWait = enabledSet.has('setTimeout') || enabledSet.has('scheduler.wait');
    const claimSet = new Set<string>(enabledSet);
    if (patchSchedulerWait) claimSet.add('scheduler.wait');
    for (const api of claimSet) {
      if (currentlyMockedApis.has(api)) {
        throw createInvalidState(`${api} is already being mocked!`);
      }
    }

    this.#enabled = true;
    this.#now = initialNow;
    this.#queue.length = 0;
    activeNumericCancels.add(this.#cancelNumeric);

    try {
      for (const api of claimSet) {
        currentlyMockedApis.add(api);
        this.#claimedApis.push(api);
      }

      const patchProperty = (holder: object, key: PropertyKey, value: unknown): void => {
        const existing = Object.getOwnPropertyDescriptor(holder, key);
        this.#patches.push({ holder, key, descriptor: existing });
        Object.defineProperty(holder, key, {
          value,
          writable: true,
          enumerable: existing?.enumerable ?? true,
          configurable: true,
        });
      };

      let timersMod: Record<string, unknown> | undefined;
      let timersPromisesMod: Record<string, unknown> | undefined;
      try {
        const mod = this.#deps.loadModule('node:timers');
        if (isRecord(mod)) timersMod = mod;
      } catch {
        // Optional in isolated test stubs.
      }
      try {
        const mod = this.#deps.loadModule('node:timers/promises');
        if (isRecord(mod)) timersPromisesMod = mod;
      } catch {
        // Optional in isolated test stubs.
      }

      const mockSetTimeout = (
        callback: (...args: unknown[]) => void,
        delay?: unknown,
        ...args: unknown[]
      ): MockTimerHandle => {
        if (typeof callback !== 'function') {
          throw createInvalidArgType('callback', 'of type function', callback);
        }
        const ms = normalizeDelay(delay, false);
        return this.#schedule(callback, ms, false, undefined, args);
      };
      const origClearTimeout = globalThis.clearTimeout;
      const mockClearTimeout = (handle: unknown): void => {
        if (!this.#cancelHandle(handle) && typeof origClearTimeout === 'function') {
          Reflect.apply(origClearTimeout, globalThis, [handle]);
        }
      };

      const mockSetInterval = (
        callback: (...args: unknown[]) => void,
        delay?: unknown,
        ...args: unknown[]
      ): MockTimerHandle => {
        if (typeof callback !== 'function') {
          throw createInvalidArgType('callback', 'of type function', callback);
        }
        const ms = normalizeDelay(delay, true);
        return this.#schedule(callback, ms, false, ms, args);
      };
      const origClearInterval = globalThis.clearInterval;
      const mockClearInterval = (handle: unknown): void => {
        if (!this.#cancelHandle(handle) && typeof origClearInterval === 'function') {
          Reflect.apply(origClearInterval, globalThis, [handle]);
        }
      };

      const mockSetImmediate = (
        callback: (...args: unknown[]) => void,
        ...args: unknown[]
      ): MockTimerHandle => {
        if (typeof callback !== 'function') {
          throw createInvalidArgType('callback', 'of type function', callback);
        }
        return this.#schedule(callback, 0, true, undefined, args);
      };
      const origClearImmediate = Reflect.get(globalThis, 'clearImmediate');
      const mockClearImmediate = (handle: unknown): void => {
        if (!this.#cancelHandle(handle) && typeof origClearImmediate === 'function') {
          Reflect.apply(origClearImmediate, globalThis, [handle]);
        }
      };

      const mockPromises = createTimerPromises<MockTimerHandle>(
        (cb, delay) => mockSetTimeout(cb, delay),
        (timer) => {
          this.#cancelHandle(timer);
        },
        {
          scheduleImmediate: (cb) => mockSetImmediate(cb),
          cancelImmediate: (timer) => {
            this.#cancelHandle(timer);
          },
          scheduleInterval: (cb, delay) => mockSetInterval(cb, delay),
          cancelInterval: (timer) => {
            this.#cancelHandle(timer);
          },
        },
      );

      Object.defineProperty(mockSetTimeout, kCustomPromisifiedSymbol, {
        configurable: true,
        enumerable: true,
        value: mockPromises.setTimeout,
      });
      Object.defineProperty(mockSetImmediate, kCustomPromisifiedSymbol, {
        configurable: true,
        enumerable: true,
        value: mockPromises.setImmediate,
      });

      if (enabledSet.has('setTimeout')) {
        patchProperty(globalThis, 'setTimeout', mockSetTimeout);
        patchProperty(globalThis, 'clearTimeout', mockClearTimeout);
        if (timersMod) {
          patchProperty(timersMod, 'setTimeout', mockSetTimeout);
          patchProperty(timersMod, 'clearTimeout', mockClearTimeout);
        }
        if (timersPromisesMod) {
          patchProperty(timersPromisesMod, 'setTimeout', mockPromises.setTimeout);
        }
      }

      if (patchSchedulerWait && timersPromisesMod && isRecord(timersPromisesMod.scheduler)) {
        patchProperty(timersPromisesMod.scheduler, 'wait', (delay?: unknown, opts?: unknown) =>
          mockPromises.setTimeout(delay, undefined, opts),
        );
      }

      if (enabledSet.has('setInterval')) {
        patchProperty(globalThis, 'setInterval', mockSetInterval);
        patchProperty(globalThis, 'clearInterval', mockClearInterval);
        if (timersMod) {
          patchProperty(timersMod, 'setInterval', mockSetInterval);
          patchProperty(timersMod, 'clearInterval', mockClearInterval);
        }
        if (timersPromisesMod) {
          patchProperty(timersPromisesMod, 'setInterval', mockPromises.setInterval);
        }
      }

      if (enabledSet.has('setImmediate')) {
        patchProperty(globalThis, 'setImmediate', mockSetImmediate);
        patchProperty(globalThis, 'clearImmediate', mockClearImmediate);
        if (timersMod) {
          patchProperty(timersMod, 'setImmediate', mockSetImmediate);
          patchProperty(timersMod, 'clearImmediate', mockClearImmediate);
        }
        if (timersPromisesMod) {
          patchProperty(timersPromisesMod, 'setImmediate', mockPromises.setImmediate);
        }
      }

      if (enabledSet.has('AbortSignal.timeout') && typeof AbortSignal === 'function') {
        patchProperty(AbortSignal, 'timeout', function timeout(delay: unknown): AbortSignal {
          if (typeof delay !== 'number') {
            throw createInvalidArgType('delay', 'of type number', delay);
          }
          if (!Number.isInteger(delay) || delay < 0 || delay > 4_294_967_295) {
            throw createOutOfRange('delay', '>= 0 && <= 4294967295', delay);
          }
          const controller = new AbortController();
          mockSetTimeout(() => {
            controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
          }, delay);
          return controller.signal;
        });
      }

      if (enabledSet.has('Date')) {
        if (Reflect.get(globalThis.Date, 'isMock') === true) {
          throw createInvalidState('Date is already being mocked!');
        }
        const RealDate = globalThis.Date;
        const getNow = (): number => this.#now;
        const MockDate = new Proxy(RealDate, {
          construct(target, argArray, newTarget) {
            if (argArray.length === 0) {
              return Reflect.construct(target, [getNow()], newTarget);
            }
            return Reflect.construct(target, argArray, newTarget);
          },
          apply(target) {
            return new target(getNow()).toString();
          },
          has(target, prop) {
            if (prop === 'isMock') return true;
            return Reflect.has(target, prop);
          },
          get(target, prop, receiver) {
            if (prop === 'isMock') {
              return true;
            }
            if (prop === 'toString') {
              return () => RealDate.toString();
            }
            if (prop === 'now') {
              return () => getNow();
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        patchProperty(globalThis, 'Date', MockDate);
      }
    } catch (err) {
      this.reset();
      throw err;
    }
  }

  tick(milliseconds = 1): void {
    this.#ensureEnabled();
    if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 0) {
      throw createInvalidArgValue('milliseconds', milliseconds, 'must be a non-negative number');
    }
    this.#now += milliseconds;
    const maxIterations = 10_000;
    let iterations = 0;
    while (this.#enabled && this.#queue.length > 0) {
      const next = this.#queue[0];
      if (next.cleared) {
        this.#queue.shift();
        next.queued = false;
        continue;
      }
      if (next.runAt > this.#now) break;
      this.#queue.shift();
      next.queued = false;
      iterations += 1;
      if (iterations > maxIterations) {
        throw createInvalidState('MockTimers exceeded maximum synchronous timer iterations');
      }
      const prevExecuting = this.#executing;
      this.#executing = next;
      try {
        next.callback(...next.args);
      } finally {
        this.#executing = prevExecuting;
        if (this.#enabled && next.interval !== undefined && !next.cleared && !next.queued) {
          next.runAt += next.interval;
          this.#insertSorted(next);
        }
      }
    }
  }

  runAll(): void {
    this.#ensureEnabled();
    let maxRunAt = Number.NEGATIVE_INFINITY;
    let found = false;
    for (const entry of this.#queue) {
      if (entry.cleared) continue;
      found = true;
      if (entry.runAt > maxRunAt) maxRunAt = entry.runAt;
    }
    if (!found) return;
    this.tick(Math.max(0, maxRunAt - this.#now));
  }

  setTime(milliseconds = 0): void {
    if (typeof milliseconds !== 'number') {
      throw createInvalidArgType('time', 'of type number', milliseconds);
    }
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw createInvalidArgValue('time', milliseconds, 'must be a non-negative number');
    }
    this.#ensureEnabled();
    this.#now = milliseconds;
  }

  isEnabled(): boolean {
    return this.#enabled;
  }

  reset(): void {
    if (!this.#enabled) return;
    for (let i = this.#patches.length - 1; i >= 0; i -= 1) {
      const patch = this.#patches[i];
      if (patch.descriptor === undefined) {
        Reflect.deleteProperty(patch.holder, patch.key);
      } else {
        Object.defineProperty(patch.holder, patch.key, patch.descriptor);
      }
    }
    this.#patches.length = 0;
    for (const api of this.#claimedApis) currentlyMockedApis.delete(api);
    this.#claimedApis.length = 0;
    activeNumericCancels.delete(this.#cancelNumeric);
    for (const entry of this.#queue) {
      entry.queued = false;
      entry.cleared = true;
    }
    this.#queue.length = 0;
    this.#enabled = false;
    this.#now = 0;
  }

  [Symbol.dispose](): void {
    this.reset();
  }

  #ensureEnabled(): void {
    if (!this.#enabled) {
      throw createInvalidState(
        'You should enable MockTimers first by calling the .enable function',
      );
    }
  }

  #schedule(
    callback: (...args: unknown[]) => void,
    delay: number,
    immediate: boolean,
    interval: number | undefined,
    args: unknown[],
  ): MockTimerHandle {
    const entry: ScheduledMockTimer = {
      id: nextMockTimerId++,
      runAt: this.#now + delay,
      order: this.#nextOrder++,
      delay,
      immediate,
      interval,
      callback,
      args,
      cleared: false,
      queued: false,
      refed: true,
    };
    this.#insertSorted(entry);
    return new MockTimerHandle(entry, this.#handleOwner);
  }

  #insertSorted(entry: ScheduledMockTimer): void {
    let idx = this.#queue.length;
    while (idx > 0) {
      const prev = this.#queue[idx - 1];
      if (prev.runAt < entry.runAt) break;
      if (prev.runAt === entry.runAt) {
        if (prev.immediate && !entry.immediate) break;
        if (prev.immediate === entry.immediate && prev.order <= entry.order) break;
      }
      idx -= 1;
    }
    this.#queue.splice(idx, 0, entry);
    entry.queued = true;
  }

  #dequeue(entry: ScheduledMockTimer): void {
    const idx = this.#queue.indexOf(entry);
    if (idx >= 0) this.#queue.splice(idx, 1);
    entry.queued = false;
  }

  #cancelHandle(handle: unknown): boolean {
    if (handle instanceof MockTimerHandle) {
      handle.close();
      return true;
    }
    if (typeof handle === 'number') {
      if (this.#cancelNumeric(handle)) return true;
      for (const cancel of activeNumericCancels) {
        if (cancel !== this.#cancelNumeric && cancel(handle)) return true;
      }
    }
    return false;
  }
}

const nodejsDispose: symbol = Symbol.for('nodejs.dispose');
const standardDispose: symbol | undefined = Symbol.dispose;
if (nodejsDispose !== standardDispose) {
  Object.defineProperty(MockTimers.prototype, nodejsDispose, {
    value: MockTimers.prototype[Symbol.dispose],
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

export class MockModuleContext {
  readonly #restoreFn: () => void;
  #restored = false;

  constructor(restoreFn: () => void) {
    this.#restoreFn = restoreFn;
  }

  restore(): void {
    if (this.#restored) return;
    this.#restored = true;
    this.#restoreFn();
  }
}

export interface MockModuleOptions {
  cache?: boolean;
  defaultExport?: unknown;
  namedExports?: Record<string, unknown>;
  exports?: Record<string, unknown>;
}

interface Restorable {
  restore(): void;
}

function makeDefaultOriginal(): AnyFn {
  function original(): undefined {
    return undefined;
  }
  return original;
}

export class MockTracker {
  protected readonly deps: TestRunnerBuiltinsDeps;
  protected readonly builtinsTarget: Record<string, unknown> | undefined;
  #timers: MockTimers | undefined;
  readonly #restorables: Restorable[] = [];

  constructor(deps: TestRunnerBuiltinsDeps, builtinsTarget?: Record<string, unknown>) {
    this.deps = deps;
    this.builtinsTarget = builtinsTarget;
  }

  get timers(): MockTimers {
    this.#timers ??= new MockTimers(this.deps);
    return this.#timers;
  }

  fn(
    original?: unknown,
    implementation?: unknown,
    options?: MockFunctionOptions,
  ): AnyFn & { mock: MockFunctionContext } {
    let origVal: unknown = original;
    let implVal: unknown = implementation;
    let optsVal: unknown = options;

    if (isRecord(origVal)) {
      optsVal = origVal;
      origVal = undefined;
      implVal = undefined;
    } else if (isRecord(implVal)) {
      optsVal = implVal;
      implVal = undefined;
    }

    const origFn: AnyFn =
      origVal === undefined
        ? makeDefaultOriginal()
        : isAnyFn(origVal)
          ? origVal
          : (() => {
              throw createInvalidArgType('original', 'of type function', origVal);
            })();
    const implFn: AnyFn =
      implVal === undefined
        ? origFn
        : isAnyFn(implVal)
          ? implVal
          : (() => {
              throw createInvalidArgType('implementation', 'of type function', implVal);
            })();
    let optsRecord: Record<string, unknown> = {};
    if (optsVal !== undefined) {
      validateObjectArg(optsVal, 'options');
      optsRecord = optsVal;
    }

    const times = validateTimesOption(optsRecord.times);
    const ctx = new MockFunctionContext(origFn, implFn, times);
    this.#restorables.push(ctx);
    return createMockProxy(origFn, ctx);
  }

  method(
    object: unknown,
    methodName: PropertyKey,
    implementation?: unknown,
    options?: MockMethodOptions,
  ): AnyFn & { mock: MockFunctionContext } {
    if (typeof methodName !== 'string' && typeof methodName !== 'symbol') {
      throw createInvalidArgType('methodName', 'one of type string or symbol', methodName);
    }
    if ((typeof object !== 'object' || object === null) && typeof object !== 'function') {
      throw createInvalidArgType('object', 'of type object', object);
    }

    let implVal: unknown = implementation;
    let optsVal: unknown = options;
    if (isRecord(implVal)) {
      optsVal = implVal;
      implVal = undefined;
    }
    let implFn: AnyFn | undefined;
    if (implVal !== undefined) {
      if (!isAnyFn(implVal)) {
        throw createInvalidArgType('implementation', 'of type function', implVal);
      }
      implFn = implVal;
    }
    let optsRecord: Record<string, unknown> = {};
    if (optsVal !== undefined) {
      validateObjectArg(optsVal, 'options');
      optsRecord = optsVal;
    }

    const isGetter = optsRecord.getter === undefined ? false : optsRecord.getter;
    const isSetter = optsRecord.setter === undefined ? false : optsRecord.setter;
    if (typeof isGetter !== 'boolean') {
      throw createInvalidArgType('options.getter', 'of type boolean', isGetter);
    }
    if (typeof isSetter !== 'boolean') {
      throw createInvalidArgType('options.setter', 'of type boolean', isSetter);
    }
    const times = validateTimesOption(optsRecord.times);
    if (isGetter && isSetter) {
      throw createInvalidArgValue(
        'options.setter',
        isSetter,
        "cannot be used with 'options.getter'",
      );
    }

    const { ownDesc, resolvedDesc } = findPropertyDescriptor(object, methodName);

    const originalVal: unknown = isGetter
      ? resolvedDesc?.get
      : isSetter
        ? resolvedDesc?.set
        : resolvedDesc?.value;
    if (!isAnyFn(originalVal) || !resolvedDesc) {
      throw createInvalidArgValue('methodName', originalVal, 'must be a method');
    }

    let restored = false;
    const unhook = (): void => {
      if (restored) return;
      restored = true;
      if (ownDesc === undefined) {
        Object.defineProperty(object, methodName, {
          ...resolvedDesc,
          configurable: true,
        });
      } else {
        Object.defineProperty(object, methodName, ownDesc);
      }
    };

    const ctx = new MockFunctionContext(originalVal, implFn ?? originalVal, times, unhook);
    const proxy = createMockProxy(originalVal, ctx);
    const configurable = ownDesc ? Boolean(ownDesc.configurable) : true;
    const enumerable = Boolean(resolvedDesc.enumerable);

    if (isGetter) {
      Object.defineProperty(object, methodName, {
        get: proxy,
        set: resolvedDesc.set,
        enumerable,
        configurable,
      });
    } else if (isSetter) {
      Object.defineProperty(object, methodName, {
        get: resolvedDesc.get,
        set: proxy,
        enumerable,
        configurable,
      });
    } else {
      Object.defineProperty(object, methodName, {
        value: proxy,
        writable: Boolean(resolvedDesc.writable),
        enumerable,
        configurable,
      });
    }

    this.#restorables.push(ctx);
    return proxy;
  }

  getter(
    object: unknown,
    methodName: PropertyKey,
    implementation?: unknown,
    options?: MockFunctionOptions,
  ): AnyFn & { mock: MockFunctionContext } {
    let implVal: unknown = implementation;
    let optsVal: unknown = options;
    if (isRecord(implVal)) {
      optsVal = implVal;
      implVal = undefined;
    }
    let baseOpts: Record<string, unknown> = {};
    if (optsVal !== undefined) {
      validateObjectArg(optsVal, 'options');
      baseOpts = optsVal;
    }
    const getterVal = baseOpts.getter === undefined ? true : baseOpts.getter;
    if (getterVal === false) {
      throw createInvalidArgValue('options.getter', getterVal, 'cannot be false');
    }
    return this.method(object, methodName, implVal, {
      ...baseOpts,
      getter: getterVal as boolean,
    });
  }

  setter(
    object: unknown,
    methodName: PropertyKey,
    implementation?: unknown,
    options?: MockFunctionOptions,
  ): AnyFn & { mock: MockFunctionContext } {
    let implVal: unknown = implementation;
    let optsVal: unknown = options;
    if (isRecord(implVal)) {
      optsVal = implVal;
      implVal = undefined;
    }
    let baseOpts: Record<string, unknown> = {};
    if (optsVal !== undefined) {
      validateObjectArg(optsVal, 'options');
      baseOpts = optsVal;
    }
    const setterVal = baseOpts.setter === undefined ? true : baseOpts.setter;
    if (setterVal === false) {
      throw createInvalidArgValue('options.setter', setterVal, 'cannot be false');
    }
    return this.method(object, methodName, implVal, {
      ...baseOpts,
      setter: setterVal as boolean,
    });
  }

  property(
    object: unknown,
    propertyName: PropertyKey,
    value?: unknown,
  ): Record<PropertyKey, unknown> & { mock: MockPropertyContext } {
    if ((typeof object !== 'object' || object === null) && typeof object !== 'function') {
      throw createInvalidArgType('object', 'of type object', object);
    }
    if (typeof propertyName !== 'string' && typeof propertyName !== 'symbol') {
      throw createInvalidArgType('propertyName', 'one of type string or symbol', propertyName);
    }

    const { ownDesc, resolvedDesc } = findPropertyDescriptor(object, propertyName);
    if (!resolvedDesc) {
      throw createInvalidArgValue('propertyName', propertyName, 'is not a property of the object');
    }

    const initialValue = arguments.length >= 3 ? value : resolvedDesc.value;
    const writable =
      'writable' in resolvedDesc ? Boolean(resolvedDesc.writable) : Boolean(resolvedDesc.set);
    let restored = false;
    const restoreFn = (): void => {
      if (restored) return;
      restored = true;
      if (ownDesc === undefined) {
        Reflect.deleteProperty(object, propertyName);
      } else {
        Object.defineProperty(object, propertyName, ownDesc);
      }
    };

    const ctx = new MockPropertyContext(initialValue, restoreFn);
    Object.defineProperty(object, propertyName, {
      configurable: ownDesc ? Boolean(ownDesc.configurable) : true,
      enumerable: Boolean(resolvedDesc.enumerable),
      get() {
        return ctx.recordGet();
      },
      set(nextVal: unknown) {
        if (!writable) {
          throw createInvalidArgValue('propertyName', propertyName, 'cannot be set');
        }
        ctx.recordSet(nextVal);
      },
    });

    this.registerRestorable(ctx);
    return new Proxy(object as Record<PropertyKey, unknown>, {
      get(target, prop, receiver) {
        if (prop === 'mock') return ctx;
        return Reflect.get(target, prop, receiver);
      },
      has(target, prop) {
        if (prop === 'mock') return true;
        return Reflect.has(target, prop);
      },
    }) as Record<PropertyKey, unknown> & { mock: MockPropertyContext };
  }

  restoreAll(): void {
    for (let i = this.#restorables.length - 1; i >= 0; i -= 1) {
      this.#restorables[i].restore();
    }
  }

  reset(): void {
    this.restoreAll();
    this.#timers?.reset();
    this.#restorables.length = 0;
  }

  checkpoint(): { count: number; timersEnabled: boolean } {
    return {
      count: this.#restorables.length,
      timersEnabled: this.#timers?.isEnabled() === true,
    };
  }

  resetSince(mark: { count: number; timersEnabled: boolean }): void {
    for (let i = this.#restorables.length - 1; i >= mark.count; i -= 1) {
      this.#restorables[i].restore();
    }
    if (this.#restorables.length > mark.count) {
      this.#restorables.length = mark.count;
    }
    if (!mark.timersEnabled && this.#timers?.isEnabled()) {
      this.#timers.reset();
    }
  }

  protected registerRestorable<T extends Restorable>(item: T): T {
    this.#restorables.push(item);
    return item;
  }
}

interface NormalizedModuleMock {
  cache: boolean;
  keys: string[];
  hasDefault: boolean;
  getValue: (key: string) => unknown;
}

function normalizeModuleMockOptions(options: unknown): NormalizedModuleMock {
  let optsRecord: Record<string, unknown> = {};
  if (options !== undefined) {
    validateObjectArg(options, 'options');
    optsRecord = options;
  }
  const cache = optsRecord.cache === undefined ? false : optsRecord.cache;
  if (typeof cache !== 'boolean') {
    throw createInvalidArgType('options.cache', 'of type boolean', cache);
  }
  if (optsRecord.exports !== undefined) {
    validateObjectArg(optsRecord.exports, 'options.exports');
    if (optsRecord.namedExports !== undefined) {
      throw createInvalidArgValue(
        'options.exports',
        optsRecord.exports,
        "cannot be used with 'options.namedExports'",
      );
    }
    if (Object.hasOwn(optsRecord, 'defaultExport') || optsRecord.defaultExport !== undefined) {
      throw createInvalidArgValue(
        'options.exports',
        optsRecord.exports,
        "cannot be used with 'options.defaultExport'",
      );
    }
    const exportsObj = optsRecord.exports;
    const keys = Object.keys(exportsObj);
    return {
      cache,
      keys,
      hasDefault: keys.includes('default'),
      getValue: (key) => Reflect.get(exportsObj, key),
    };
  }
  const rawNamed = optsRecord.namedExports;
  let namedObj: Record<string, unknown> = {};
  if (rawNamed !== undefined) {
    validateObjectArg(rawNamed, 'options.namedExports');
    namedObj = rawNamed;
  }
  const hasExplicitDefault = 'defaultExport' in optsRecord;
  const defaultVal = optsRecord.defaultExport;
  const keys = Object.keys(namedObj);
  if (hasExplicitDefault && !keys.includes('default')) keys.unshift('default');
  return {
    cache,
    keys,
    hasDefault: keys.includes('default'),
    getValue: (key) =>
      hasExplicitDefault && key === 'default' ? defaultVal : Reflect.get(namedObj, key),
  };
}

function instantiateCjsMock(spec: NormalizedModuleMock): unknown {
  const otherKeys = spec.keys.filter((k) => k !== 'default');
  if (spec.hasDefault) {
    const def = spec.getValue('default');
    if (otherKeys.length > 0) {
      if (typeof def !== 'object' || def === null) {
        throw new Error(BAD_EXPORTS_MESSAGE);
      }
      for (const key of otherKeys) {
        const val = spec.getValue(key);
        if (key === '__proto__') {
          Object.defineProperty(def, key, {
            value: val,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        } else {
          Reflect.set(def, key, val);
        }
      }
    }
    return def;
  }
  const out: Record<string, unknown> = {};
  for (const key of otherKeys) {
    Object.defineProperty(out, key, {
      value: spec.getValue(key),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out;
}

function instantiateEsmMock(spec: NormalizedModuleMock): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const key of spec.keys) {
    out[key] = spec.getValue(key);
  }
  return out;
}

function isCjsLikeFormat(format: string): boolean {
  return (
    format === 'builtin' ||
    format === 'commonjs' ||
    format === 'commonjs-typescript' ||
    format === 'require-commonjs' ||
    format === 'commonjs-sync'
  );
}

let nextModuleMockId = 1;
const fallbackMockedByTarget = new WeakMap<object, Set<string>>();

class ExperimentalModuleMockTracker extends MockTracker {
  module(specifier: unknown, options?: MockModuleOptions): MockModuleContext {
    let spec: string;
    if (typeof specifier === 'string') {
      spec = specifier;
    } else if (specifier instanceof URL) {
      spec = specifier.href;
    } else {
      throw createInvalidArgType('specifier', 'of type string or an instance of URL', specifier);
    }
    const normalized = normalizeModuleMockOptions(options);
    const callerFile = this.#resolveCallerFile();

    if (spec.startsWith('node:') && !isBuiltin(spec)) {
      const err = new Error(`Cannot find package '${spec.slice(5)}' imported from ${callerFile}`);
      throw Object.assign(err, { code: 'ERR_MODULE_NOT_FOUND' });
    }

    const loaderMocks = this.deps.moduleMocks;
    if (loaderMocks) {
      const resolved = loaderMocks.resolve(spec, callerFile);
      if (
        resolved.format === 'addon' ||
        (resolved.format !== 'builtin' &&
          resolved.format !== 'module' &&
          resolved.format !== 'module-typescript' &&
          resolved.format !== 'commonjs' &&
          resolved.format !== 'commonjs-typescript' &&
          resolved.format !== 'json' &&
          resolved.format !== 'typescript')
      ) {
        throw createInvalidArgValue('format', resolved.format, 'is not a mockable module format');
      }
      if (loaderMocks.has(resolved.url) || (resolved.cjsUrl && loaderMocks.has(resolved.cjsUrl))) {
        throw createInvalidState(`Cannot mock '${spec}'. The module is already mocked.`);
      }
      const urls = resolved.cjsUrl ? [resolved.url, resolved.cjsUrl] : [resolved.url];
      const mockId = nextModuleMockId++;
      let version = 0;
      const esmIdentities: string[] = [];
      let cachedCjs: { value: unknown } | undefined;
      const getCjsValue = (): unknown => {
        if (normalized.cache && cachedCjs) return cachedCjs.value;
        const value = instantiateCjsMock(normalized);
        if (normalized.cache) cachedCjs = { value };
        return value;
      };
      const uninstall = loaderMocks.install(urls, {
        cache: normalized.cache,
        loadCjs: () => getCjsValue(),
        getEsm: (format) => {
          const cjsLike = isCjsLikeFormat(format);
          const v = normalized.cache ? 0 : version++;
          const identity = `test-mock:///${mockId}/${cjsLike ? 'c' : 'm'}/${v}`;
          if (!esmIdentities.includes(identity)) esmIdentities.push(identity);
          return {
            identity,
            keys: normalized.keys.slice(),
            cjsLike,
            load: cjsLike ? getCjsValue : () => instantiateEsmMock(normalized),
          };
        },
      });
      return this.registerRestorable(
        new MockModuleContext(() => {
          uninstall();
          cachedCjs = undefined;
          loaderMocks.cleanupEsm(esmIdentities);
          esmIdentities.length = 0;
        }),
      );
    }

    // Fallback for isolated stubs without a full loader integration.
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    const builtinsTarget = this.builtinsTarget;
    if (
      builtinsTarget &&
      isBuiltin(spec) &&
      (spec.startsWith('node:') || Object.hasOwn(builtinsTarget, bare))
    ) {
      let claimed = fallbackMockedByTarget.get(builtinsTarget);
      if (!claimed) {
        claimed = new Set();
        fallbackMockedByTarget.set(builtinsTarget, claimed);
      }
      const key = `node:${bare}`;
      if (claimed.has(key)) {
        throw createInvalidState(`Cannot mock '${spec}'. The module is already mocked.`);
      }
      const synthesized = instantiateCjsMock(normalized);
      claimed.add(key);
      const prevDesc = Object.getOwnPropertyDescriptor(builtinsTarget, bare);
      Object.defineProperty(builtinsTarget, bare, {
        value: synthesized,
        writable: true,
        enumerable: prevDesc?.enumerable ?? true,
        configurable: true,
      });
      this.#syncBuiltinEsmIfAvailable();
      return this.registerRestorable(
        new MockModuleContext(() => {
          claimed.delete(key);
          if (prevDesc === undefined) {
            Reflect.deleteProperty(builtinsTarget, bare);
          } else {
            Object.defineProperty(builtinsTarget, bare, prevDesc);
          }
          this.#syncBuiltinEsmIfAvailable();
        }),
      );
    }

    const modBuiltin = this.#tryLoadModuleBuiltin();
    if (modBuiltin && typeof modBuiltin.createRequire === 'function') {
      const req = Reflect.apply(modBuiltin.createRequire, modBuiltin, [callerFile]);
      if (
        (typeof req === 'function' || isRecord(req)) &&
        'resolve' in req &&
        typeof req.resolve === 'function' &&
        'cache' in req &&
        isRecord(req.cache)
      ) {
        const resolved = String(Reflect.apply(req.resolve, req, [spec]));
        const cacheObj = req.cache;
        const hadPrev = Object.hasOwn(cacheObj, resolved);
        const prevEntry = cacheObj[resolved];
        const synthesized = instantiateCjsMock(normalized);
        let stub: Record<string, unknown>;
        if (typeof modBuiltin === 'function') {
          try {
            stub = Reflect.construct(modBuiltin, [resolved]) as Record<string, unknown>;
          } catch {
            stub = { id: resolved, children: [] };
          }
        } else {
          stub = { id: resolved, children: [] };
        }
        stub.filename = resolved;
        stub.loaded = true;
        stub.exports = synthesized;
        if (!Array.isArray(stub.paths)) stub.paths = [];
        cacheObj[resolved] = stub;
        return this.registerRestorable(
          new MockModuleContext(() => {
            if (hadPrev) cacheObj[resolved] = prevEntry;
            else Reflect.deleteProperty(cacheObj, resolved);
          }),
        );
      }
    }

    throw createInvalidState(`Cannot mock module '${spec}' in current loader state`);
  }

  #resolveCallerFile(): string {
    const loc = extractCallerLocation();
    if (loc.file) return loc.file;
    if (typeof this.deps.entryFile === 'string' && this.deps.entryFile.startsWith('/')) {
      return this.deps.entryFile;
    }
    const baseDir = this.deps.cwd();
    return baseDir.endsWith('/') ? `${baseDir}__mock__.mjs` : `${baseDir}/__mock__.mjs`;
  }

  #tryLoadModuleBuiltin(): Record<string, unknown> | undefined {
    try {
      let mod: unknown;
      if (this.builtinsTarget) {
        if (!Object.hasOwn(this.builtinsTarget, 'module')) return undefined;
        mod = this.builtinsTarget.module;
      } else {
        mod = this.deps.loadModule('node:module');
      }
      if (isRecord(mod) || typeof mod === 'function') {
        return mod as unknown as Record<string, unknown>;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  #syncBuiltinEsmIfAvailable(): void {
    const mod = this.#tryLoadModuleBuiltin();
    if (mod && typeof mod.syncBuiltinESMExports === 'function') {
      try {
        Reflect.apply(mod.syncBuiltinESMExports, mod, []);
      } catch {
        // Ignore if loader ESM cache has not materialized this builtin yet.
      }
    }
  }
}

export function syncMockTrackerModuleApi(tracker: MockTracker, deps: TestRunnerBuiltinsDeps): void {
  const want = hasExecArgvFlag(getProcessExecArgv(deps), '--experimental-test-module-mocks')
    ? ExperimentalModuleMockTracker.prototype
    : MockTracker.prototype;
  if (Object.getPrototypeOf(tracker) !== want) Object.setPrototypeOf(tracker, want);
}

export function createMockTracker(
  deps: TestRunnerBuiltinsDeps,
  builtinsTarget?: Record<string, unknown>,
): MockTracker {
  const tracker = new ExperimentalModuleMockTracker(deps, builtinsTarget);
  syncMockTrackerModuleApi(tracker, deps);
  return tracker;
}
