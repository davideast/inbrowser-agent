import type { TestRunnerBuiltinsDeps } from '../builtins/test-runner';
import { type MockTracker, createMockTracker } from './mock';
import type { SnapshotManager, SnapshotSerializer, SnapshotSession } from './snapshot';
import {
  type WaitForOptions,
  createInvalidArgType,
  createInvalidArgValue,
  createOutOfRange,
  isRecord,
} from './types';

const TIMEOUT_MAX = 2_147_483_647;
const UNCOPIED_ASSERT_KEYS = new Set([
  'AssertionError',
  'CallTracker',
  'strict',
  'Assert',
  'options',
]);

function validateMockFn(fn: unknown): Array<{ arguments: unknown[] }> {
  if (typeof fn !== 'function' && !isRecord(fn)) {
    throw createInvalidArgType('fn', 'mock function', fn);
  }
  const mockObj = Reflect.get(fn, 'mock');
  if (!isRecord(mockObj) || !Array.isArray(mockObj.calls)) {
    throw createInvalidArgType('fn', 'mock function', fn);
  }
  return mockObj.calls as Array<{ arguments: unknown[] }>;
}

function getAssertionErrorCtor(deps: TestRunnerBuiltinsDeps): new (opts: {
  message?: string;
  actual?: unknown;
  expected?: unknown;
  operator?: string;
  stackStartFn?: (...args: unknown[]) => unknown;
}) => Error {
  const assertMod = deps.loadModule('node:assert');
  const ctor =
    isRecord(assertMod) || typeof assertMod === 'function'
      ? Reflect.get(assertMod, 'AssertionError')
      : undefined;
  if (typeof ctor === 'function') {
    return ctor as new (
      opts: Record<string, unknown>,
    ) => Error;
  }
  return class FallbackAssertionError extends Error {
    readonly code = 'ERR_ASSERTION';
    constructor(opts: { message?: string }) {
      super(opts.message);
    }
  };
}

export interface ContextBackingNode {
  readonly name: string;
  readonly fullName: string;
  readonly filePath: string | undefined;
  readonly signal: AbortSignal;
  readonly passed: boolean;
  readonly error: Error | null;
  readonly attempt: number;
  readonly deps: TestRunnerBuiltinsDeps;
  readonly builtinsTarget: Record<string, unknown> | undefined;
  readonly assertRegistry: AssertRegistry;
  readonly snapshotManager: SnapshotManager;
  readonly snapshotSession: SnapshotSession;
  addDiagnostic(message: string): void;
  setPlan(count: number, waitOption?: boolean | number): void;
  recordAssertion(): void;
  setRunOnly(value: boolean): void;
  markSkip(message?: string): void;
  markTodo(message?: string): void;
  createSubtest(name?: unknown, options?: unknown, fn?: unknown): Promise<void>;
  registerHook(
    kind: 'before' | 'after' | 'beforeEach' | 'afterEach',
    fn?: unknown,
    options?: unknown,
  ): void;
}

export class AssertRegistry {
  readonly #deps: TestRunnerBuiltinsDeps;
  readonly #custom = new Map<string, (this: TestContext, ...args: unknown[]) => unknown>();

  constructor(deps: TestRunnerBuiltinsDeps) {
    this.#deps = deps;
  }

  register(name: unknown, fn: unknown): void {
    if (typeof name !== 'string') {
      throw createInvalidArgType('name', 'string', name);
    }
    if (typeof fn !== 'function') {
      throw createInvalidArgType('fn', 'Function', fn);
    }
    // Invariant: narrowed fn to a callable function above.
    this.#custom.set(name, fn as (this: TestContext, ...args: unknown[]) => unknown);
  }

  checkpoint(): () => void {
    const saved = new Map(this.#custom);
    return () => {
      this.#custom.clear();
      for (const [k, v] of saved) this.#custom.set(k, v);
    };
  }

  createNamespace(): Record<string, unknown> {
    const registerCall = (name: unknown, fn: unknown): void => {
      this.register(name, fn);
    };
    function register(name: unknown, fn: unknown): void {
      registerCall(name, fn);
    }
    const ns: Record<string, unknown> = Object.create(null);
    Object.defineProperty(ns, 'register', {
      value: register,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return ns;
  }

  createContextAssert(ctx: TestContext, node: ContextBackingNode): Record<string, unknown> {
    const rawAssert = this.#deps.loadModule('node:assert/strict');
    const assertObj: Record<string, unknown> = {};
    const AssertionErrorCtor = getAssertionErrorCtor(this.#deps);

    const wrapFn = (
      fn: (...args: unknown[]) => unknown,
      receiverMode: 'assert' | 'context',
    ): ((...args: unknown[]) => unknown) => {
      function contextAssertWrapper(...args: unknown[]): unknown {
        node.recordAssertion();
        try {
          return fn.apply(receiverMode === 'context' ? ctx : assertObj, args);
        } catch (err) {
          if (
            err instanceof Error &&
            Reflect.get(err, 'code') === 'ERR_ASSERTION' &&
            typeof Error.captureStackTrace === 'function'
          ) {
            Error.captureStackTrace(err, contextAssertWrapper);
          }
          throw err;
        }
      }
      return contextAssertWrapper;
    };

    if (typeof rawAssert === 'function' || isRecord(rawAssert)) {
      for (const key of Reflect.ownKeys(rawAssert)) {
        if (key === 'length' || key === 'name' || key === 'prototype') continue;
        if (typeof key !== 'string' || UNCOPIED_ASSERT_KEYS.has(key)) continue;
        const val = Reflect.get(rawAssert, key);
        if (typeof val === 'function') {
          // Invariant: narrowed val to a callable function above.
          assertObj[key] = wrapFn(val as (...args: unknown[]) => unknown, 'assert');
        } else {
          assertObj[key] = val;
        }
      }
    }

    const deepStrictEqual =
      (typeof rawAssert === 'function' || isRecord(rawAssert)) &&
      typeof Reflect.get(rawAssert, 'deepStrictEqual') === 'function'
        ? (Reflect.get(rawAssert, 'deepStrictEqual') as (a: unknown, b: unknown) => void)
        : undefined;

    const assertCallArgsMatched = (
      callNum: number,
      actualArgs: unknown[],
      expectedArgs: unknown[],
      stackStartFn: (...args: unknown[]) => unknown,
    ): void => {
      try {
        if (deepStrictEqual) {
          deepStrictEqual.call(rawAssert, actualArgs, expectedArgs);
          return;
        }
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const sep = rawMsg.indexOf('\n\n');
        const diff = sep >= 0 ? rawMsg.slice(sep + 2) : rawMsg;
        throw new AssertionErrorCtor({
          message: `Expected call ${callNum} of mock function to have been called with:\n${diff}`,
          actual: actualArgs,
          expected: expectedArgs,
          operator: 'deepStrictEqual',
          stackStartFn,
        });
      }
      if (actualArgs.length !== expectedArgs.length) {
        throw new AssertionErrorCtor({
          message: `Expected call ${callNum} of mock function to have been called with expected arguments`,
          actual: actualArgs,
          expected: expectedArgs,
          operator: 'deepStrictEqual',
          stackStartFn,
        });
      }
    };

    assertObj.called = function called(fn: unknown): void {
      node.recordAssertion();
      const calls = validateMockFn(fn);
      if (calls.length === 0) {
        throw new AssertionErrorCtor({
          message: 'Expected mock function to have been called',
          actual: 0,
          expected: 1,
          operator: 'called',
          stackStartFn: called,
        });
      }
    };

    assertObj.callCount = function callCount(fn: unknown, times: unknown): void {
      node.recordAssertion();
      const calls = validateMockFn(fn);
      if (typeof times !== 'number') {
        throw createInvalidArgType('times', 'number', times);
      }
      if (!Number.isInteger(times)) {
        throw createOutOfRange('times', 'an integer', times);
      }
      if (times < 0 || times > Number.MAX_SAFE_INTEGER) {
        throw createOutOfRange('times', '>= 0 && <= 9007199254740991', times);
      }
      if (calls.length !== times) {
        throw new AssertionErrorCtor({
          message: `Expected mock function to have been called ${times} times, but it was called ${calls.length} times`,
          actual: calls.length,
          expected: times,
          operator: 'callCount',
          stackStartFn: callCount,
        });
      }
    };

    assertObj.nthCalledWith = function nthCalledWith(
      fn: unknown,
      n: unknown,
      ...expectedArgs: unknown[]
    ): void {
      node.recordAssertion();
      const calls = validateMockFn(fn);
      if (typeof n !== 'number') {
        throw createInvalidArgType('n', 'number', n);
      }
      if (!Number.isInteger(n)) {
        throw createOutOfRange('n', 'an integer', n);
      }
      if (n < 1 || n > Number.MAX_SAFE_INTEGER) {
        throw createOutOfRange('n', '>= 1 && <= 9007199254740991', n);
      }
      if (calls.length < n) {
        throw new AssertionErrorCtor({
          message: `Expected mock function to have been called at least ${n} times, but it was called ${calls.length} times`,
          actual: calls.length,
          expected: n,
          operator: 'nthCalledWith',
          stackStartFn: nthCalledWith,
        });
      }
      assertCallArgsMatched(n, calls[n - 1]!.arguments, expectedArgs, nthCalledWith);
    };

    assertObj.lastCalledWith = function lastCalledWith(
      fn: unknown,
      ...expectedArgs: unknown[]
    ): void {
      node.recordAssertion();
      const calls = validateMockFn(fn);
      if (calls.length === 0) {
        throw new AssertionErrorCtor({
          message: 'Expected mock function to have been called',
          actual: 0,
          expected: 1,
          operator: 'lastCalledWith',
          stackStartFn: lastCalledWith,
        });
      }
      assertCallArgsMatched(
        calls.length,
        calls[calls.length - 1]!.arguments,
        expectedArgs,
        lastCalledWith,
      );
    };

    assertObj.snapshot = (
      value: unknown,
      options?: { serializers?: ReadonlyArray<SnapshotSerializer> },
    ): void => {
      node.recordAssertion();
      node.snapshotManager.assertSnapshot(
        { fullName: ctx.fullName, filePath: ctx.filePath, session: node.snapshotSession },
        value,
        options,
      );
    };

    assertObj.fileSnapshot = (
      value: unknown,
      snapshotPath: string,
      options?: { serializers?: ReadonlyArray<SnapshotSerializer> },
    ): void => {
      node.recordAssertion();
      node.snapshotManager.assertFileSnapshot(value, snapshotPath, options, node.snapshotSession);
    };

    for (const [customName, customFn] of this.#custom.entries()) {
      assertObj[customName] = (...args: unknown[]): unknown => {
        node.recordAssertion();
        return customFn.apply(ctx, args);
      };
    }

    return assertObj;
  }
}

export class SuiteContext {
  readonly #node: ContextBackingNode;

  constructor(node: ContextBackingNode) {
    this.#node = node;
  }

  get signal(): AbortSignal {
    return this.#node.signal;
  }

  get name(): string {
    return this.#node.name;
  }

  get fullName(): string {
    return this.#node.fullName;
  }

  get filePath(): string | undefined {
    return this.#node.filePath;
  }

  get passed(): boolean {
    return this.#node.passed;
  }

  get attempt(): number {
    return this.#node.attempt;
  }

  diagnostic(message: string): void {
    this.#node.addDiagnostic(String(message));
  }
}

export class TestContext {
  readonly #node: ContextBackingNode;
  #assert: Record<string, unknown> | undefined;
  #mock: MockTracker | undefined;

  constructor(node: ContextBackingNode) {
    this.#node = node;
  }

  get signal(): AbortSignal {
    return this.#node.signal;
  }

  get name(): string {
    return this.#node.name;
  }

  get fullName(): string {
    return this.#node.fullName;
  }

  get filePath(): string | undefined {
    return this.#node.filePath;
  }

  get error(): Error | null {
    return this.#node.error;
  }

  get passed(): boolean {
    return this.#node.passed;
  }

  get attempt(): number {
    return this.#node.attempt;
  }

  diagnostic(message: string): void {
    this.#node.addDiagnostic(String(message));
  }

  plan(count: number, options?: { wait?: boolean | number }): void {
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw createInvalidArgValue('count', count, 'must be a non-negative integer');
    }
    let waitOption: boolean | number | undefined;
    if (options !== undefined) {
      if (!isRecord(options)) {
        throw createInvalidArgType('options', 'Object', options);
      }
      const rawWait = options.wait;
      if (
        rawWait !== undefined &&
        typeof rawWait !== 'boolean' &&
        (typeof rawWait !== 'number' ||
          !Number.isFinite(rawWait) ||
          rawWait < 0 ||
          rawWait > TIMEOUT_MAX)
      ) {
        throw createInvalidArgType('options.wait', 'boolean or number', rawWait);
      }
      waitOption = rawWait;
    }
    this.#node.setPlan(count, waitOption);
  }

  get assert(): Record<string, unknown> {
    this.#assert ??= this.#node.assertRegistry.createContextAssert(this, this.#node);
    return this.#assert;
  }

  get mock(): MockTracker {
    this.#mock ??= createMockTracker(this.#node.deps, this.#node.builtinsTarget);
    return this.#mock;
  }

  resetOwnMocks(): void {
    this.#mock?.reset();
  }

  runOnly(value = true): void {
    if (typeof value !== 'boolean') {
      throw createInvalidArgType('value', 'boolean', value);
    }
    this.#node.setRunOnly(value);
  }

  skip(message?: string): void {
    this.#node.markSkip(message === undefined ? undefined : String(message));
  }

  todo(message?: string): void {
    this.#node.markTodo(message === undefined ? undefined : String(message));
  }

  test(name?: unknown, options?: unknown, fn?: unknown): Promise<void> {
    return this.#node.createSubtest(name, options, fn);
  }

  before(fn?: unknown, options?: unknown): void {
    this.#node.registerHook('before', fn, options);
  }

  after(fn?: unknown, options?: unknown): void {
    this.#node.registerHook('after', fn, options);
  }

  beforeEach(fn?: unknown, options?: unknown): void {
    this.#node.registerHook('beforeEach', fn, options);
  }

  afterEach(fn?: unknown, options?: unknown): void {
    this.#node.registerHook('afterEach', fn, options);
  }

  waitFor(condition: () => unknown, options?: WaitForOptions): Promise<unknown> {
    if (typeof condition !== 'function') {
      throw createInvalidArgType('condition', 'Function', condition);
    }
    let interval = 50;
    let timeout = 1000;
    if (options !== undefined) {
      if (!isRecord(options)) {
        throw createInvalidArgType('options', 'Object', options);
      }
      if (options.interval !== undefined) {
        if (
          typeof options.interval !== 'number' ||
          !Number.isFinite(options.interval) ||
          options.interval < 0 ||
          options.interval > TIMEOUT_MAX
        ) {
          throw createInvalidArgType('options.interval', 'number', options.interval);
        }
        interval = options.interval;
      }
      if (options.timeout !== undefined) {
        if (
          typeof options.timeout !== 'number' ||
          !Number.isFinite(options.timeout) ||
          options.timeout < 0 ||
          options.timeout > TIMEOUT_MAX
        ) {
          throw createInvalidArgType('options.timeout', 'number', options.timeout);
        }
        timeout = options.timeout;
      }
    }

    const signal = this.#node.signal;
    const makeAbortError = (): Error => {
      if (this.#node.error) return this.#node.error;
      const reason = signal.reason;
      if (reason instanceof Error) return reason;
      const err = new Error('The test was aborted');
      err.name = 'AbortError';
      if (reason !== undefined) {
        Object.assign(err, { cause: reason });
      }
      return err;
    };

    if (signal.aborted) {
      return Promise.reject(makeAbortError());
    }

    const deps = this.#node.deps;
    const startNs = deps.hrtimeNs();
    const timeoutNs = BigInt(Math.round(timeout * 1_000_000));

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let hasCause = false;
      let lastCause: unknown;
      let pollerId: unknown;
      let timeoutId: unknown;

      const onAbort = (): void => {
        finish(false, makeAbortError());
      };

      const finish = (ok: boolean, value: unknown): void => {
        if (settled) return;
        settled = true;
        if (pollerId !== undefined) {
          deps.clearTimeout(pollerId);
          pollerId = undefined;
        }
        if (timeoutId !== undefined) {
          deps.clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        signal.removeEventListener('abort', onAbort);
        if (ok) resolve(value);
        else reject(value);
      };

      const failTimeout = (): void => {
        const err = new Error('waitFor() timed out');
        if (hasCause) {
          Object.assign(err, { cause: lastCause });
        }
        finish(false, err);
      };

      signal.addEventListener('abort', onAbort, { once: true });
      timeoutId = deps.setTimeout(() => {
        timeoutId = undefined;
        failTimeout();
      }, timeout);

      const poll = async (): Promise<void> => {
        if (settled) return;
        try {
          const result = await condition();
          finish(true, result);
        } catch (err) {
          if (settled) return;
          hasCause = true;
          lastCause = err;
          const elapsedNs = deps.hrtimeNs() - startNs;
          if (elapsedNs >= timeoutNs) {
            failTimeout();
            return;
          }
          pollerId = deps.setTimeout(() => {
            pollerId = undefined;
            void poll();
          }, interval);
        }
      };

      void poll();
    });
  }
}
