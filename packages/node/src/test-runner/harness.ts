import path from 'path-browserify';
import type { TestRunnerBuiltinsDeps } from '../builtins/test-runner';
import { getExecArgvValues, hasExecArgvFlag } from '../exec-argv';
import { AssertRegistry, type ContextBackingNode, SuiteContext, TestContext } from './context';
import { type MockTracker, createMockTracker, syncMockTrackerModuleApi } from './mock';
import { createDefaultStdoutSink } from './reporters';
import { createRunFunction, discoverTestFiles, execArgvPatterns, execArgvTimeout } from './run';
import { SnapshotManager, type SnapshotSession } from './snapshot';
import {
  type EventSink,
  type HookOptions,
  type SourceLocation,
  type TestFailureError,
  type TestOptions,
  type TestSummaryCounts,
  type TestsStreamEvent,
  createInvalidArgType,
  createInvalidArgValue,
  createOutOfRange,
  createTestFailureError,
  extractCallerLocation,
  formatSummaryDiagnosticMessages,
  getProcessExecArgv,
  isPromiseLike,
  isRecord,
  isTestFailureError,
  setProcessExitCode,
} from './types';

type HookKind = 'before' | 'after' | 'beforeEach' | 'afterEach';
type UserFn = (ctx: unknown, done?: (err?: unknown) => void) => unknown;

const TIMEOUT_MAX = 2_147_483_647;
const CANCELLED_BY_PARENT_MSG = 'test did not finish before its parent and was cancelled';
const AsyncFunctionCtor = (async () => {}).constructor;
const originNodeMap = new WeakMap<object, TestNode>();

interface HookEntry {
  fn: UserFn;
  options: HookOptions;
  owner: TestNode;
  kind: HookKind;
  runPromise?: Promise<void>;
  failed?: boolean;
  error?: TestFailureError;
  reported?: boolean;
}

interface ParsedTestCall {
  name: string;
  options: TestOptions;
  fn: UserFn | undefined;
}

interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

interface ControllerBridge {
  readonly syncStack: TestNode[];
  readonly syncContextStack: TestNode[];
  readonly als: AsyncLocalStorageLike<TestNode | undefined> | undefined;
  readonly contextAls: AsyncLocalStorageLike<TestNode | undefined> | undefined;
  resolveCurrentParent(): TestNode;
  resolveCurrentContextNode(): TestNode | undefined;
  startCapturing(harness: HarnessInstance): void;
  stopCapturing(harness: HarnessInstance): void;
  rethrowReporterError(err: unknown): void;
  reportLateToDefault(
    kind: 'suite' | 'test',
    nameArg: unknown,
    optionsArg: unknown,
    fnArg: unknown,
    preset?: Partial<TestOptions>,
  ): Promise<void>;
}

function isDirective(value: boolean | string | undefined): boolean {
  return value !== undefined && value !== false;
}

function isAsyncFunction(fn: UserFn): boolean {
  if (fn instanceof AsyncFunctionCtor) return true;
  const ctor: unknown = Reflect.get(fn, 'constructor');
  return typeof ctor === 'function' && ctor.name === 'AsyncFunction';
}

function tryCreateAsyncContextStore<T>(
  deps: TestRunnerBuiltinsDeps,
): AsyncLocalStorageLike<T | undefined> | undefined {
  const ctor = deps.asyncHooks.AsyncLocalStorage;
  if (typeof ctor !== 'function') return undefined;
  try {
    // Invariant: narrowed ctor to a constructor function above.
    const instance = Reflect.construct(ctor as new () => AsyncLocalStorageLike<T | undefined>, []);
    let supported = false;
    instance.run(undefined, () => {
      supported = true;
    });
    return supported ? instance : undefined;
  } catch {
    return undefined;
  }
}

function resolveExpectFailureConfig(raw: unknown): {
  active: boolean;
  eventValue: boolean | string;
  matcher: unknown;
} {
  if (raw === undefined || raw === false) {
    return { active: false, eventValue: false, matcher: undefined };
  }
  if (typeof raw === 'string') {
    return { active: true, eventValue: raw, matcher: undefined };
  }
  if (raw instanceof RegExp || typeof raw === 'function') {
    return { active: true, eventValue: true, matcher: raw };
  }
  if (typeof raw === 'object' && raw !== null) {
    const keys = Object.keys(raw);
    if (keys.every((k) => k === 'label' || k === 'match')) {
      const rec = raw as Record<string, unknown>;
      return {
        active: true,
        eventValue: typeof rec.label === 'string' ? rec.label : true,
        matcher: rec.match,
      };
    }
    return { active: true, eventValue: true, matcher: raw };
  }
  return { active: true, eventValue: true, matcher: undefined };
}

function validateTimeoutOption(value: unknown): number {
  if (typeof value !== 'number') {
    throw createInvalidArgType('options.timeout', 'number', value);
  }
  if (
    Number.isNaN(value) ||
    value < 0 ||
    (value !== Number.POSITIVE_INFINITY && value > TIMEOUT_MAX)
  ) {
    throw createOutOfRange('options.timeout', `>= 0 && <= ${TIMEOUT_MAX}`, value);
  }
  return value;
}

function parseTestCall(nameArg: unknown, optionsArg: unknown, fnArg: unknown): ParsedTestCall {
  let name: string;
  let rawOptions: unknown;
  let fn: unknown;

  if (typeof nameArg === 'function') {
    name = nameArg.name || '<anonymous>';
    rawOptions = {};
    fn = nameArg;
  } else if (nameArg !== undefined && typeof nameArg === 'object' && nameArg !== null) {
    rawOptions = nameArg;
    fn = optionsArg;
    name = typeof fn === 'function' && fn.name ? fn.name : '<anonymous>';
  } else if (typeof nameArg === 'string') {
    name = nameArg;
    if (typeof optionsArg === 'function') {
      rawOptions = {};
      fn = optionsArg;
    } else {
      rawOptions = optionsArg ?? {};
      fn = fnArg;
    }
  } else if (nameArg === undefined) {
    if (typeof optionsArg === 'function') {
      rawOptions = {};
      fn = optionsArg;
    } else if (isRecord(optionsArg)) {
      rawOptions = optionsArg;
      fn = fnArg;
    } else {
      rawOptions = {};
      fn = fnArg;
    }
    name = typeof fn === 'function' && fn.name ? fn.name : '<anonymous>';
  } else {
    throw createInvalidArgType('name', 'string, Object, or Function', nameArg);
  }

  if (rawOptions !== undefined && !isRecord(rawOptions)) {
    throw createInvalidArgType('options', 'Object', rawOptions);
  }
  if (fn !== undefined && typeof fn !== 'function') {
    throw createInvalidArgType('fn', 'Function', fn);
  }

  const optsRecord = isRecord(rawOptions) ? rawOptions : {};
  if (typeof optsRecord.fn === 'function') {
    const optFn = optsRecord.fn as UserFn;
    fn = optFn;
    if (name === '<anonymous>' && optFn.name) {
      name = optFn.name;
    }
  }
  if (typeof optsRecord.name === 'string') {
    name = optsRecord.name;
  }

  const options: TestOptions = {};
  if (optsRecord.concurrency !== undefined && optsRecord.concurrency !== null) {
    if (typeof optsRecord.concurrency === 'boolean') {
      options.concurrency = optsRecord.concurrency;
    } else if (typeof optsRecord.concurrency === 'number') {
      if (!Number.isInteger(optsRecord.concurrency)) {
        throw createOutOfRange('options.concurrency', 'an integer', optsRecord.concurrency);
      }
      if (optsRecord.concurrency < 1 || optsRecord.concurrency > 4_294_967_295) {
        throw createOutOfRange(
          'options.concurrency',
          '>= 1 && <= 4294967295',
          optsRecord.concurrency,
        );
      }
      options.concurrency = optsRecord.concurrency;
    } else {
      throw createInvalidArgType(
        'options.concurrency',
        'boolean or number',
        optsRecord.concurrency,
      );
    }
  }
  if (optsRecord.only !== undefined) {
    options.only = Boolean(optsRecord.only);
  }
  if (optsRecord.signal !== undefined) {
    if (!(optsRecord.signal instanceof AbortSignal)) {
      throw createInvalidArgType('options.signal', 'AbortSignal', optsRecord.signal);
    }
    options.signal = optsRecord.signal;
  }
  if (optsRecord.skip !== undefined) {
    options.skip = typeof optsRecord.skip === 'string' ? optsRecord.skip : Boolean(optsRecord.skip);
  }
  if (optsRecord.todo !== undefined) {
    options.todo = typeof optsRecord.todo === 'string' ? optsRecord.todo : Boolean(optsRecord.todo);
  }
  if (optsRecord.timeout !== undefined && optsRecord.timeout !== null) {
    options.timeout = validateTimeoutOption(optsRecord.timeout);
  }
  if (optsRecord.plan !== undefined) {
    if (
      typeof optsRecord.plan !== 'number' ||
      !Number.isInteger(optsRecord.plan) ||
      optsRecord.plan < 0
    ) {
      throw createInvalidArgType('options.plan', 'non-negative integer', optsRecord.plan);
    }
    options.plan = optsRecord.plan;
  }
  if (optsRecord.expectFailure !== undefined) {
    if (
      typeof optsRecord.expectFailure === 'object' &&
      optsRecord.expectFailure !== null &&
      !(optsRecord.expectFailure instanceof RegExp) &&
      Object.keys(optsRecord.expectFailure).length === 0
    ) {
      throw createInvalidArgValue(
        'options.expectFailure',
        optsRecord.expectFailure,
        'must not be an empty object',
      );
    }
    options.expectFailure = optsRecord.expectFailure;
  }

  return {
    name,
    options,
    // Invariant: narrowed fn to undefined or a callable function above.
    fn: fn as UserFn | undefined,
  };
}

function parseHookCall(
  owner: TestNode,
  kind: HookKind,
  fnArg: unknown,
  optionsArg: unknown,
): HookEntry | undefined {
  if (fnArg === undefined) return undefined;
  if (typeof fnArg !== 'function') {
    throw createInvalidArgType('fn', 'Function', fnArg);
  }
  const options: HookOptions = {};
  if (optionsArg !== undefined) {
    if (!isRecord(optionsArg)) {
      throw createInvalidArgType('options', 'Object', optionsArg);
    }
    if (optionsArg.signal !== undefined) {
      if (!(optionsArg.signal instanceof AbortSignal)) {
        throw createInvalidArgType('options.signal', 'AbortSignal', optionsArg.signal);
      }
      options.signal = optionsArg.signal;
    }
    if (optionsArg.timeout !== undefined) {
      options.timeout = validateTimeoutOption(optionsArg.timeout);
    }
  }
  // Invariant: narrowed fnArg to a callable function above.
  return { fn: fnArg as UserFn, options, owner, kind };
}

function wrapHookFailure(kind: HookKind, err: unknown): TestFailureError {
  if (isTestFailureError(err) && err.failureType === 'hookFailed') {
    return err;
  }
  const cause = isTestFailureError(err) ? err.cause : err;
  if (cause instanceof Error) {
    return createTestFailureError(cause, 'hookFailed', true);
  }
  const wrapper = new Error(`failed running ${kind} hook`);
  return Object.assign(wrapper, {
    code: 'ERR_TEST_FAILURE' as const,
    failureType: 'hookFailed' as const,
    cause,
  });
}

function createAbortFailure(signal: AbortSignal): TestFailureError {
  const reason: unknown = signal.reason;
  const cause =
    reason !== undefined && reason !== null ? reason : new Error('The test was aborted');
  return createTestFailureError(cause, 'testAborted', true);
}

async function raceHookPromise(
  deps: TestRunnerBuiltinsDeps,
  promise: Promise<void>,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const hasTimeout = timeoutMs !== undefined && Number.isFinite(timeoutMs);
  if (!hasTimeout && !signal) {
    await promise;
    return;
  }
  let timer: unknown;
  let onAbort: (() => void) | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    if (hasTimeout) {
      timer = deps.setTimeout(() => {
        timer = undefined;
        reject(createTestFailureError(`test timed out after ${timeoutMs}ms`, 'testTimeoutFailure'));
      }, timeoutMs);
    }
    if (signal) {
      if (signal.aborted) {
        reject(createAbortFailure(signal));
      } else {
        onAbort = () => reject(createAbortFailure(signal));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
  try {
    await Promise.race([promise, guard]);
  } catch (err) {
    promise.catch(() => {});
    throw err;
  } finally {
    if (timer !== undefined) deps.clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export interface FileHarnessContext {
  filePath: string;
  onlyMode?: boolean;
  timeout?: number;
  signal?: AbortSignal;
  concurrency?: number | boolean;
  testNamePatterns?: ReadonlyArray<RegExp>;
  testSkipPatterns?: ReadonlyArray<RegExp>;
  updateSnapshots?: boolean;
  snapshotSession?: SnapshotSession;
  topLevelOffset?: number;
  sink: EventSink;
}

class TestNode implements ContextBackingNode {
  readonly harness: HarnessInstance;
  readonly parent: TestNode | undefined;
  readonly kind: 'root' | 'suite' | 'test';
  readonly name: string;
  readonly fullName: string;
  readonly location: SourceLocation;
  readonly options: TestOptions;
  readonly fn: UserFn | undefined;
  readonly nesting: number;
  readonly resolvedConcurrency: number;
  readonly resolvedTimeout: number | undefined;

  readonly children: TestNode[] = [];
  readonly hooks: Record<HookKind, HookEntry[]> = {
    before: [],
    after: [],
    beforeEach: [],
    afterEach: [],
  };
  readonly bufferedDiagnostics: string[] = [];

  readonly #abortController = new AbortController();
  readonly #abortWaiters = new Set<(err: TestFailureError) => void>();
  #extAbortCleanup: (() => void) | undefined;
  readonly #completionPromise: Promise<void>;
  #resolveCompletion!: () => void;

  #testContext: TestContext | undefined;
  #suiteContext: SuiteContext | undefined;
  #hasSuiteDiscoveryError = false;
  #suiteDiscoveryError: unknown;
  #discoveryPending = false;
  #discoveryPromise: Promise<void> | undefined;

  #preError: TestFailureError | undefined;
  #startCalled = false;
  #runStarted = false;
  #finished = false;
  #passed = false;
  #cancelled = false;
  #error: TestFailureError | null = null;
  #durationMs = 0;
  readonly #attempt = 0;
  #skip: boolean | string | undefined;
  #todo: boolean | string | undefined;
  #expectFailure: unknown;
  #runOnlyChildren: boolean;
  #hasOnlyTests = false;
  #acceptingSubtests = true;
  #plannedCount: number | undefined;
  #planWait: boolean | number | undefined;
  #assertionCount = 0;
  #planWaitResolver: (() => void) | undefined;

  #outputNumber = 0;
  #nextOutputIndex = 1;
  #reportWaitingOn = 1;
  readonly #readyReports = new Map<number, TestNode>();
  #startReported = false;
  readonly #pendingChildren: TestNode[] = [];
  #activeChildren = 0;
  #unfinishedSubtests = 0;
  readonly #subtestsIdleResolvers: Array<() => void> = [];
  #failedSubtestCount = 0;

  constructor(params: {
    harness: HarnessInstance;
    parent: TestNode | undefined;
    kind: 'root' | 'suite' | 'test';
    name: string;
    location: SourceLocation;
    options: TestOptions;
    fn: UserFn | undefined;
    preError?: TestFailureError;
  }) {
    this.harness = params.harness;
    this.parent = params.parent;
    this.kind = params.kind;
    this.name = params.name;
    this.location = params.location;
    this.options = params.options;
    this.fn = params.fn;
    this.#preError = params.preError;
    this.nesting = params.parent
      ? params.parent.kind === 'root'
        ? 0
        : params.parent.nesting + 1
      : -1;
    this.fullName =
      params.parent && params.parent.kind !== 'root'
        ? `${params.parent.fullName} > ${params.name}`
        : params.name;

    this.#skip = params.options.skip;
    this.#todo = params.options.todo;
    if (
      !isDirective(this.#todo) &&
      params.parent &&
      params.parent.kind !== 'root' &&
      isDirective(params.parent.#todo)
    ) {
      this.#todo = true;
    }
    this.#expectFailure =
      params.options.expectFailure !== undefined && params.options.expectFailure !== false
        ? params.options.expectFailure
        : params.parent && params.parent.kind !== 'root'
          ? params.parent.#expectFailure
          : undefined;
    if (params.options.plan !== undefined) {
      this.#plannedCount = params.options.plan;
    }
    this.#runOnlyChildren = params.kind === 'root' ? params.harness.defaultOnlyMode : false;

    if (params.options.concurrency !== undefined) {
      if (params.options.concurrency === true) {
        this.resolvedConcurrency = Number.POSITIVE_INFINITY;
      } else if (params.options.concurrency === false) {
        this.resolvedConcurrency = 1;
      } else {
        this.resolvedConcurrency = Math.floor(params.options.concurrency);
      }
    } else {
      this.resolvedConcurrency = params.parent ? params.parent.resolvedConcurrency : 1;
    }

    if (params.kind === 'root') {
      this.resolvedTimeout = undefined;
    } else if (params.kind === 'suite' && params.options.timeout === undefined) {
      this.resolvedTimeout = undefined;
    } else if (params.options.timeout !== undefined && Number.isFinite(params.options.timeout)) {
      this.resolvedTimeout = params.options.timeout;
    } else if (
      params.options.timeout === undefined &&
      params.harness.defaultTimeout !== undefined &&
      Number.isFinite(params.harness.defaultTimeout)
    ) {
      this.resolvedTimeout = params.harness.defaultTimeout;
    } else {
      this.resolvedTimeout = params.parent ? params.parent.resolvedTimeout : undefined;
    }

    if (params.options.signal && !params.options.signal.aborted) {
      const extSignal = params.options.signal;
      const onAbort = (): void => {
        this.#handleExternalAbort();
      };
      extSignal.addEventListener('abort', onAbort, { once: true });
      this.#extAbortCleanup = () => extSignal.removeEventListener('abort', onAbort);
    }

    this.#completionPromise = new Promise<void>((resolve) => {
      this.#resolveCompletion = resolve;
    });
  }

  get deps(): TestRunnerBuiltinsDeps {
    return this.harness.deps;
  }

  get builtinsTarget(): Record<string, unknown> | undefined {
    return this.harness.builtinsTarget;
  }

  get assertRegistry(): AssertRegistry {
    return this.harness.assertRegistry;
  }

  get snapshotManager(): SnapshotManager {
    return this.harness.snapshotManager;
  }

  get snapshotSession(): SnapshotSession {
    return this.harness.snapshotSession ?? this.harness.snapshotManager.defaultSession;
  }

  get filePath(): string | undefined {
    return this.harness.defaultFilePath ?? this.location.file;
  }

  get signal(): AbortSignal {
    return this.#abortController.signal;
  }

  get passed(): boolean {
    return this.#passed;
  }

  get error(): Error | null {
    return this.#error;
  }

  get attempt(): number {
    return this.#attempt;
  }

  get completion(): Promise<void> {
    return this.#completionPromise;
  }

  get testContext(): TestContext {
    this.#testContext ??= new TestContext(this);
    return this.#testContext;
  }

  get suiteContext(): SuiteContext {
    this.#suiteContext ??= new SuiteContext(this);
    return this.#suiteContext;
  }

  isFinished(): boolean {
    return this.#finished;
  }

  isRunStarted(): boolean {
    return this.#runStarted;
  }

  isAcceptingSubtests(): boolean {
    return this.#acceptingSubtests && !this.#finished;
  }

  isDiscoveryPending(): boolean {
    return this.#discoveryPending;
  }

  markDiscoveryPending(): void {
    this.#discoveryPending = true;
  }

  closeDiscovery(): void {
    this.#acceptingSubtests = false;
  }

  hasUnfinishedSubtests(): boolean {
    return this.#unfinishedSubtests > 0;
  }

  isFailedNonTodo(): boolean {
    return !this.#passed && !isDirective(this.#todo);
  }

  propagateOnly(): void {
    if (this.options.only !== true || !this.parent) return;
    this.parent.#runOnlyChildren = true;
    if (this.parent.kind === 'root' || !this.parent.#runStarted) {
      let cur: TestNode | undefined = this.parent;
      while (cur && !cur.#hasOnlyTests) {
        cur.#hasOnlyTests = true;
        cur = cur.parent;
      }
    }
  }

  addDiagnostic(message: string): void {
    this.bufferedDiagnostics.push(message);
  }

  setPlan(count: number, waitOption?: boolean | number): void {
    if (this.#plannedCount !== undefined) {
      throw createTestFailureError('cannot set plan more than once', 'testCodeFailure');
    }
    this.#plannedCount = count;
    this.#planWait = waitOption;
    this.#assertionCount = 0;
  }

  recordAssertion(): void {
    this.#assertionCount += 1;
    if (
      this.#plannedCount !== undefined &&
      this.#assertionCount >= this.#plannedCount &&
      this.#planWaitResolver
    ) {
      const resolve = this.#planWaitResolver;
      this.#planWaitResolver = undefined;
      resolve();
    }
  }

  setRunOnly(value: boolean): void {
    this.#runOnlyChildren = value;
  }

  markSkip(message?: string): void {
    this.#skip = message ?? true;
  }

  markTodo(message?: string): void {
    this.#todo = message ?? true;
  }

  createSubtest(name?: unknown, options?: unknown, fn?: unknown): Promise<void> {
    this.recordAssertion();
    return this.harness.registerChild(this, 'test', name, options, fn);
  }

  registerHook(kind: HookKind, fn?: unknown, options?: unknown): void {
    if (this.#finished) return;
    if (this.kind === 'root') {
      this.harness.prepareRootMutation();
    }
    const parsed = parseHookCall(this, kind, fn, options);
    if (!parsed) return;
    this.hooks[kind].push(parsed);
    if (kind === 'before' && this.kind === 'test' && this.#runStarted) {
      void this.runBeforeHookOnce(parsed, this.testContext).then(() => {
        if (parsed.failed && parsed.error && this.#error === null && !this.#finished) {
          this.#error = parsed.error;
          this.#passed = false;
        }
      });
    } else if (
      kind === 'before' &&
      this.kind === 'root' &&
      !this.options.signal?.aborted &&
      !this.#abortController.signal.aborted
    ) {
      this.harness.trackRootBefore(this.runBeforeHookOnce(parsed, this.testContext));
    }
  }

  runBeforeHookOnce(hook: HookEntry, ctx: TestContext | SuiteContext): Promise<void> {
    if (hook.runPromise) return hook.runPromise;
    hook.runPromise = this.invokeHookBody(hook, ctx).catch((err: unknown) => {
      hook.failed = true;
      hook.error = createTestFailureError(err, 'testCodeFailure');
    });
    return hook.runPromise;
  }

  async awaitBeforeHooks(ctx: TestContext | SuiteContext, wrapAsHook: boolean): Promise<void> {
    for (let i = 0; i < this.hooks.before.length; i += 1) {
      const hook = this.hooks.before[i];
      await this.runBeforeHookOnce(hook, ctx);
      if (hook.failed && hook.error) {
        if (this.kind === 'root' && wrapAsHook) hook.reported = true;
        if (wrapAsHook) throw wrapHookFailure('before', hook.error);
        throw hook.error;
      }
    }
  }

  private async settleAllOwnBeforeHooks(): Promise<void> {
    let settled = 0;
    while (settled < this.hooks.before.length) {
      const target = this.hooks.before.length;
      const pending: Array<Promise<void>> = [];
      for (let i = settled; i < target; i += 1) {
        pending.push(this.runBeforeHookOnce(this.hooks.before[i], this.testContext));
      }
      await Promise.all(pending);
      settled = target;
    }
  }

  runSyncDiscovery(): void {
    if (!this.fn) {
      this.#acceptingSubtests = false;
      return;
    }
    try {
      const result = this.harness.runInNodeScope(this, () =>
        Reflect.apply(this.fn as UserFn, this.suiteContext, [this.suiteContext]),
      );
      if (isPromiseLike(result)) {
        this.#discoveryPromise = Promise.resolve(result).then(
          () => {
            this.#acceptingSubtests = false;
          },
          (err: unknown) => {
            this.#hasSuiteDiscoveryError = true;
            this.#suiteDiscoveryError = err;
            this.#acceptingSubtests = false;
          },
        );
        this.harness.trackThenableDiscovery(this, this.#discoveryPromise);
      } else {
        this.#acceptingSubtests = false;
      }
    } catch (err) {
      this.#hasSuiteDiscoveryError = true;
      this.#suiteDiscoveryError = err;
      this.#acceptingSubtests = false;
    }
  }

  async runDeferredDiscovery(): Promise<void> {
    if (!this.#discoveryPending) {
      if (this.#discoveryPromise) await this.#discoveryPromise;
      return;
    }
    this.#discoveryPending = false;
    if (
      !this.fn ||
      this.#finished ||
      this.#abortController.signal.aborted ||
      this.options.signal?.aborted ||
      this.harness.root.options.signal?.aborted ||
      this.harness.root.signal.aborted
    ) {
      this.#acceptingSubtests = false;
      return;
    }
    const doRun = async (): Promise<void> => {
      const prev = this.harness.setAsyncDiscoveryNode(this);
      let timer: unknown;
      const tmo = this.resolvedTimeout;
      if (tmo !== undefined && Number.isFinite(tmo)) {
        timer = this.deps.setTimeout(() => {
          timer = undefined;
          if (this.#acceptingSubtests && !this.#finished) {
            this.#applyCancel(
              createTestFailureError(`test timed out after ${tmo}ms`, 'testTimeoutFailure'),
            );
          }
        }, tmo);
      }
      try {
        const result = this.harness.runInNodeScope(this, () =>
          Reflect.apply(this.fn as UserFn, this.suiteContext, [this.suiteContext]),
        );
        if (isPromiseLike(result)) {
          await this.raceWithAbort(Promise.resolve(result));
        }
      } catch (err) {
        if (!this.#abortController.signal.aborted || this.#error === null) {
          this.#hasSuiteDiscoveryError = true;
          this.#suiteDiscoveryError = err;
        }
      } finally {
        if (timer !== undefined) this.deps.clearTimeout(timer);
        this.harness.restoreAsyncDiscoveryNode(this, prev);
        this.#acceptingSubtests = false;
      }
    };
    this.#discoveryPromise = doRun();
    await this.#discoveryPromise;
  }

  locationFields(): SourceLocation {
    const out: SourceLocation = {};
    if (this.location.line !== undefined) out.line = this.location.line;
    if (this.location.column !== undefined) out.column = this.location.column;
    const file = this.filePath;
    if (file !== undefined) out.file = file;
    return out;
  }

  private spaceFullName(): string {
    if (!this.parent || this.parent.kind === 'root') return this.name;
    return `${this.parent.spaceFullName()} ${this.name}`;
  }

  private matchesAnyPattern(patterns: ReadonlyArray<RegExp>): boolean {
    const spaced = this.spaceFullName();
    return patterns.some((re) => {
      const stateful = re.global || re.sticky;
      for (const candidate of [this.name, this.fullName, spaced]) {
        if (stateful) re.lastIndex = 0;
        const matched = re.test(candidate);
        if (stateful) re.lastIndex = 0;
        if (matched) return true;
      }
      return false;
    });
  }

  matchesFilterPatterns(): boolean {
    const namePatterns = this.harness.testNamePatterns;
    const skipPatterns = this.harness.testSkipPatterns;
    if (skipPatterns && skipPatterns.length > 0) {
      let cur: TestNode | undefined = this;
      while (cur && cur.kind !== 'root') {
        if (cur.matchesAnyPattern(skipPatterns)) return false;
        cur = cur.parent;
      }
    }
    if (namePatterns && namePatterns.length > 0) {
      if (this.kind === 'suite' && this.children.some((child) => child.matchesFilterPatterns())) {
        return true;
      }
      let cur: TestNode | undefined = this;
      while (cur && cur.kind !== 'root') {
        if (cur.matchesAnyPattern(namePatterns)) return true;
        cur = cur.parent;
      }
      return false;
    }
    return true;
  }

  isFiltered(): boolean {
    if (
      this.#preError !== undefined ||
      this.#hasSuiteDiscoveryError ||
      (this.#error !== null && !this.#cancelled)
    ) {
      return false;
    }
    if (!this.matchesFilterPatterns()) return true;
    if (this.options.only !== true && !this.#hasOnlyTests && this.parent) {
      if (
        this.parent.#runOnlyChildren ||
        this.parent.#hasOnlyTests ||
        this.options.only === false
      ) {
        return true;
      }
    }
    return false;
  }

  markFilteredRecursive(): void {
    this.#startCalled = true;
    this.#discoveryPending = false;
    this.#acceptingSubtests = false;
    this.#passed = true;
    this.#error = null;
    this.#finished = true;
    this.#finishCleanup();
    for (const child of this.children) {
      if (!child.#finished) child.markFilteredRecursive();
    }
    this.#resolveCompletion();
  }

  #handleExternalAbort(): void {
    if (this.#finished || !this.options.signal) return;
    this.#applyCancel(createAbortFailure(this.options.signal), this.options.signal.reason);
  }

  checkPreAborted(): void {
    if (this.options.signal?.aborted && !this.#abortController.signal.aborted) {
      this.#handleExternalAbort();
    }
  }

  cancelByParent(customErr?: TestFailureError): void {
    if (this.#finished) return;
    const err = customErr ?? createTestFailureError(CANCELLED_BY_PARENT_MSG, 'cancelledByParent');
    this.#applyCancel(err);
  }

  failFromUncaught(err: TestFailureError): void {
    if (this.#finished) return;
    this.#applyCancel(err, undefined, false);
  }

  #applyCancel(err: TestFailureError, abortReason?: unknown, markCancelled = true): void {
    if (this.#finished) return;
    if (this.#error === null) {
      this.#error = err;
      this.#passed = false;
      if (markCancelled) this.#cancelled = true;
    }
    this.#acceptingSubtests = false;
    if (!this.#abortController.signal.aborted) {
      if (abortReason !== undefined) this.#abortController.abort(abortReason);
      else this.#abortController.abort();
    }
    if (this.#abortWaiters.size > 0) {
      const activeErr = this.#error ?? err;
      const waiters = [...this.#abortWaiters];
      this.#abortWaiters.clear();
      for (const waiter of waiters) waiter(activeErr);
    }
    const childErr = this.kind === 'root' && err.failureType === 'testAborted' ? err : undefined;
    for (const child of this.children) {
      if (!child.#finished) child.cancelByParent(childErr);
    }
  }

  private async raceWithAbort<T>(promise: Promise<T>): Promise<T> {
    if (this.#abortController.signal.aborted) {
      promise.catch(() => {});
      throw this.#error ?? createTestFailureError(CANCELLED_BY_PARENT_MSG, 'cancelledByParent');
    }
    let onAbort: ((err: TestFailureError) => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = reject;
      this.#abortWaiters.add(reject);
    });
    try {
      return await Promise.race([promise, abortPromise]);
    } catch (err) {
      promise.catch(() => {});
      throw err;
    } finally {
      if (onAbort) this.#abortWaiters.delete(onAbort);
    }
  }

  startChild(child: TestNode): void {
    if (child.#startCalled) return;
    child.#startCalled = true;
    if (child.isFiltered()) {
      child.markFilteredRecursive();
      return;
    }
    child.#outputNumber = this.#nextOutputIndex;
    this.#nextOutputIndex += 1;
    this.#unfinishedSubtests += 1;
    this.harness.emit({
      type: 'test:enqueue',
      data: {
        nesting: child.nesting,
        name: child.name,
        type: child.kind === 'suite' ? 'suite' : 'test',
        ...child.locationFields(),
      },
    });
    this.#pendingChildren.push(child);
    this.pumpChildren();
  }

  startDynamicChild(child: TestNode): void {
    if (child.#discoveryPending || child.#discoveryPromise) {
      this.#unfinishedSubtests += 1;
      void this.harness.drainPendingDiscoveries().finally(() => {
        if (!this.#finished && !child.#startCalled) {
          this.startChild(child);
        }
        this.#unfinishedSubtests -= 1;
        this.notifySubtestsIdle();
      });
      return;
    }
    this.startChild(child);
  }

  private pumpChildren(): void {
    const limit = this.resolvedConcurrency;
    while (this.#activeChildren < limit && this.#pendingChildren.length > 0) {
      const child = this.#pendingChildren.shift();
      if (!child) break;
      this.#activeChildren += 1;
      void child.execute().then(() => {
        this.#activeChildren -= 1;
        if (child.isFailedNonTodo()) this.#failedSubtestCount += 1;
        this.#unfinishedSubtests -= 1;
        this.pumpChildren();
        this.notifySubtestsIdle();
      });
    }
  }

  private notifySubtestsIdle(): void {
    if (this.#unfinishedSubtests === 0 && this.#subtestsIdleResolvers.length > 0) {
      const resolvers = this.#subtestsIdleResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
  }

  awaitUnfinishedSubtests(): Promise<void> {
    if (this.#unfinishedSubtests === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#subtestsIdleResolvers.push(resolve);
    });
  }

  async execute(): Promise<void> {
    this.#runStarted = true;
    const startNs = this.deps.hrtimeNs();
    const loc = this.locationFields();

    this.harness.emit({
      type: 'test:dequeue',
      data: {
        nesting: this.nesting,
        name: this.name,
        type: this.kind === 'suite' ? 'suite' : 'test',
        ...loc,
      },
    });

    if (
      !isDirective(this.#todo) &&
      this.parent &&
      this.parent.kind !== 'root' &&
      isDirective(this.parent.#todo)
    ) {
      this.#todo = true;
    }

    if (this.#preError === undefined) {
      if (this.options.signal?.aborted && this.#error === null) {
        this.#handleExternalAbort();
      } else if (
        this.parent &&
        this.parent.#abortController.signal.aborted &&
        !this.#abortController.signal.aborted
      ) {
        const propErr =
          this.parent.kind === 'root' && this.parent.#error?.failureType === 'testAborted'
            ? this.parent.#error
            : undefined;
        this.cancelByParent(propErr);
      }
    }

    let timeoutTimer: unknown;
    let ranBeforeEachPhase = false;
    let ancestralAfterEach: HookEntry[] = [];
    const wasSkippedBeforeRun = isDirective(this.#skip);

    if (this.#preError !== undefined) {
      this.#error = this.#preError;
      this.#passed = false;
      this.#acceptingSubtests = false;
    } else if (this.#abortController.signal.aborted) {
      if (this.#error === null) {
        this.#error = createTestFailureError(CANCELLED_BY_PARENT_MSG, 'cancelledByParent');
        this.#cancelled = true;
      }
      this.#passed = false;
      this.#acceptingSubtests = false;
    } else {
      this.harness.pushRunning(this);
      try {
        if (this.kind === 'suite') {
          if (this.#discoveryPending) {
            await this.raceWithAbort(this.harness.drainPendingDiscoveries());
          }
          if (this.#discoveryPromise) {
            await this.raceWithAbort(this.#discoveryPromise);
          }
          this.#acceptingSubtests = false;
          if (this.#hasSuiteDiscoveryError) {
            throw createTestFailureError(this.#suiteDiscoveryError, 'testCodeFailure');
          }
          if (this.parent && this.parent.hooks.before.length > 0) {
            const pctx =
              this.parent.kind === 'suite' ? this.parent.suiteContext : this.parent.testContext;
            await this.raceWithAbort(this.parent.awaitBeforeHooks(pctx, true));
          }
          if (!wasSkippedBeforeRun && this.hooks.before.length > 0) {
            await this.raceWithAbort(this.awaitBeforeHooks(this.suiteContext, true));
          }
          if (this.#error === null && !wasSkippedBeforeRun) {
            const tmo = this.resolvedTimeout;
            if (tmo !== undefined && Number.isFinite(tmo)) {
              timeoutTimer = this.deps.setTimeout(() => {
                timeoutTimer = undefined;
                if (this.#finished) return;
                this.#applyCancel(
                  createTestFailureError(`test timed out after ${tmo}ms`, 'testTimeoutFailure'),
                );
              }, tmo);
            }
            for (const child of this.children) {
              this.startChild(child);
            }
            await this.awaitUnfinishedSubtests();
          }
        } else {
          if (this.parent && this.parent.hooks.before.length > 0) {
            const pctx =
              this.parent.kind === 'suite' ? this.parent.suiteContext : this.parent.testContext;
            await this.raceWithAbort(this.parent.awaitBeforeHooks(pctx, true));
          }
          if (!wasSkippedBeforeRun) {
            const ancestralBeforeEach = this.collectAncestralHooks('beforeEach');
            ancestralAfterEach = this.collectAncestralHooks('afterEach');
            ranBeforeEachPhase = true;
            for (const hook of ancestralBeforeEach) {
              try {
                await this.raceWithAbort(this.invokeHookBody(hook, this.testContext, this));
              } catch (err) {
                if (this.#abortController.signal.aborted && this.#error !== null) {
                  throw this.#error;
                }
                throw wrapHookFailure('beforeEach', err);
              }
            }
            for (const preHook of this.hooks.before) {
              void this.runBeforeHookOnce(preHook, this.testContext);
            }
            const tmo = this.resolvedTimeout;
            if (tmo !== undefined && Number.isFinite(tmo)) {
              timeoutTimer = this.deps.setTimeout(() => {
                timeoutTimer = undefined;
                if (this.#finished) return;
                this.#applyCancel(
                  createTestFailureError(`test timed out after ${tmo}ms`, 'testTimeoutFailure'),
                );
              }, tmo);
            }
            if (this.fn) {
              this.harness.pushBodyRunning(this);
              try {
                await this.raceWithAbort(
                  this.callUserFn(this.fn, this.testContext, this, (cbErr) => {
                    if (this.#error === null) {
                      this.#error = cbErr;
                      this.#passed = false;
                    }
                  }),
                );
              } finally {
                this.harness.popBodyRunning(this);
              }
            }
            for (;;) {
              await this.raceWithAbort(this.awaitUnfinishedSubtests());
              if (
                this.#plannedCount !== undefined &&
                this.#planWait !== undefined &&
                this.#planWait !== false &&
                this.#assertionCount < this.#plannedCount
              ) {
                await this.waitForPlannedAssertions();
                if (this.#unfinishedSubtests > 0) continue;
              }
              break;
            }
            await this.raceWithAbort(this.settleAllOwnBeforeHooks());
            await this.raceWithAbort(this.awaitUnfinishedSubtests());
            this.#acceptingSubtests = false;
            for (const hook of this.hooks.before) {
              if (hook.failed && hook.error) {
                if (this.#error === null) {
                  this.#error = hook.error;
                  this.#passed = false;
                }
                break;
              }
            }
            if (this.#plannedCount !== undefined && this.#assertionCount !== this.#plannedCount) {
              throw createTestFailureError(
                `plan expected ${this.#plannedCount} assertions but received ${this.#assertionCount}`,
                'testCodeFailure',
              );
            }
          }
        }
      } catch (err) {
        if (this.#error === null) {
          this.#error = createTestFailureError(err, 'testCodeFailure');
          this.#passed = false;
        }
      } finally {
        if (timeoutTimer !== undefined) {
          this.deps.clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        this.#acceptingSubtests = false;
        if (this.#unfinishedSubtests > 0) {
          for (const child of this.children) {
            if (!child.#finished) child.cancelByParent();
          }
          await this.awaitUnfinishedSubtests();
        }
        const efConfig = resolveExpectFailureConfig(this.#expectFailure);
        if (efConfig.active && !wasSkippedBeforeRun && !this.#abortController.signal.aborted) {
          if (this.#error === null) {
            this.#error = createTestFailureError(
              'test was expected to fail but passed',
              'expectedFailure',
            );
          } else {
            const actualErr = isTestFailureError(this.#error) ? this.#error.cause : this.#error;
            if (efConfig.matcher !== undefined) {
              const rawAssert = this.deps.loadModule('node:assert');
              const assertThrows =
                (typeof rawAssert === 'function' || isRecord(rawAssert)) &&
                typeof Reflect.get(rawAssert, 'throws') === 'function'
                  ? (Reflect.get(rawAssert, 'throws') as (
                      block: () => unknown,
                      error: unknown,
                    ) => void)
                  : undefined;
              try {
                if (assertThrows) {
                  assertThrows.call(
                    rawAssert,
                    () => {
                      throw actualErr;
                    },
                    efConfig.matcher,
                  );
                }
                this.#error = null;
              } catch (matchErr) {
                this.#error = createTestFailureError(matchErr, 'testCodeFailure');
              }
            } else {
              this.#error = null;
            }
          }
        }
        if (this.#error === null && this.#failedSubtestCount > 0) {
          const n = this.#failedSubtestCount;
          this.#error = createTestFailureError(
            `${n} subtest${n === 1 ? '' : 's'} failed`,
            'subtestsFailed',
          );
        }
        this.#passed = this.#error === null;

        if (this.kind === 'test' && ranBeforeEachPhase) {
          for (const hook of ancestralAfterEach) {
            try {
              await this.invokeHookBody(hook, this.testContext, this);
            } catch (hookErr) {
              if (this.#error === null) {
                this.#error = wrapHookFailure('afterEach', hookErr);
                this.#passed = false;
              }
            }
          }
        }
        if (this.hooks.after.length > 0 && !(this.kind === 'suite' && wasSkippedBeforeRun)) {
          const ctx = this.kind === 'suite' ? this.suiteContext : this.testContext;
          for (const hook of this.hooks.after) {
            if (hook.runPromise) continue;
            hook.runPromise = this.invokeHookBody(hook, ctx).catch((err: unknown) => {
              hook.failed = true;
              hook.error = createTestFailureError(err, 'testCodeFailure');
            });
            await hook.runPromise;
            if (hook.failed && hook.error && this.#error === null) {
              this.#error = wrapHookFailure('after', hook.error);
              this.#passed = false;
            }
          }
        }
        this.#testContext?.resetOwnMocks();
        this.harness.popRunning(this);
      }
    }

    for (const child of this.children) {
      if (!child.#startCalled) {
        await child.cancelUnstartedRecursive();
      }
    }
    if (this.#error === null && this.#failedSubtestCount > 0) {
      const n = this.#failedSubtestCount;
      this.#error = createTestFailureError(
        `${n} subtest${n === 1 ? '' : 's'} failed`,
        'subtestsFailed',
      );
      this.#passed = false;
    }

    const durationMs = Number(this.deps.hrtimeNs() - startNs) / 1_000_000;
    this.#durationMs = durationMs;
    this.#finished = true;
    if (!this.#abortController.signal.aborted) {
      this.#abortController.abort();
    }
    this.#finishCleanup();
    this.emitComplete(durationMs);
    if (this.parent) {
      this.parent.#readyReports.set(this.#outputNumber, this);
      this.parent.flushReadyReports(false);
    }
    this.#resolveCompletion();
  }

  async cancelUnstartedRecursive(): Promise<void> {
    if (this.#startCalled) return;
    this.#startCalled = true;
    if (this.#discoveryPromise) {
      try {
        await this.#discoveryPromise;
      } catch {
        // Captured on the node.
      }
    }
    this.#discoveryPending = false;
    this.#acceptingSubtests = false;
    if (
      !isDirective(this.#todo) &&
      this.parent &&
      this.parent.kind !== 'root' &&
      isDirective(this.parent.#todo)
    ) {
      this.#todo = true;
    }
    if (this.isFiltered()) {
      this.markFilteredRecursive();
      return;
    }
    if (this.parent) {
      this.#outputNumber = this.parent.#nextOutputIndex;
      this.parent.#nextOutputIndex += 1;
    }
    const loc = this.locationFields();
    const nodeType: 'test' | 'suite' = this.kind === 'suite' ? 'suite' : 'test';
    this.harness.emit({
      type: 'test:enqueue',
      data: { nesting: this.nesting, name: this.name, type: nodeType, ...loc },
    });
    this.harness.emit({
      type: 'test:dequeue',
      data: { nesting: this.nesting, name: this.name, type: nodeType, ...loc },
    });
    if (this.#error === null) {
      if (this.#preError !== undefined) {
        this.#error = this.#preError;
      } else if (this.#hasSuiteDiscoveryError) {
        this.#error = createTestFailureError(this.#suiteDiscoveryError, 'testCodeFailure');
      } else {
        this.#error = createTestFailureError(CANCELLED_BY_PARENT_MSG, 'cancelledByParent');
        this.#cancelled = true;
      }
    }
    this.#passed = false;
    for (const child of this.children) {
      if (!child.#startCalled) {
        await child.cancelUnstartedRecursive();
      }
    }
    this.#durationMs = 0;
    this.#finished = true;
    if (!this.#abortController.signal.aborted) this.#abortController.abort();
    this.#finishCleanup();
    this.emitComplete(0);
    if (this.parent) {
      if (this.isFailedNonTodo()) this.parent.#failedSubtestCount += 1;
      this.parent.#readyReports.set(this.#outputNumber, this);
      this.parent.flushReadyReports(false);
    }
    this.#resolveCompletion();
  }

  #finishCleanup(): void {
    if (this.#extAbortCleanup) {
      const cleanup = this.#extAbortCleanup;
      this.#extAbortCleanup = undefined;
      cleanup();
    }
    this.#abortWaiters.clear();
  }

  cleanupRoot(): void {
    this.#finishCleanup();
  }

  allocateRootHookOutputNumber(): number {
    const num = this.#nextOutputIndex;
    this.#nextOutputIndex += 1;
    if (this.#reportWaitingOn === num) this.#reportWaitingOn += 1;
    return num + this.harness.topLevelOffset;
  }

  resetOutputOrdering(): void {
    this.#nextOutputIndex = 1;
    this.#reportWaitingOn = 1;
    this.#readyReports.clear();
    this.#failedSubtestCount = 0;
    this.#hasOnlyTests = false;
    this.#runOnlyChildren = this.harness.defaultOnlyMode;
  }

  private emittedTestNumber(): number {
    return this.nesting === 0
      ? this.#outputNumber + this.harness.topLevelOffset
      : this.#outputNumber;
  }

  private directiveFields(): {
    skip?: string | boolean;
    todo?: string | boolean;
    expectFailure?: unknown;
  } {
    const out: { skip?: string | boolean; todo?: string | boolean; expectFailure?: unknown } = {};
    if (isDirective(this.#skip)) out.skip = this.#skip;
    else if (isDirective(this.#todo)) out.todo = this.#todo;
    const ef = resolveExpectFailureConfig(this.#expectFailure);
    if (ef.active) out.expectFailure = ef.eventValue;
    return out;
  }

  private emitComplete(durationMs: number): void {
    const nodeType: 'test' | 'suite' = this.kind === 'suite' ? 'suite' : 'test';
    this.harness.emit({
      type: 'test:complete',
      data: {
        name: this.name,
        nesting: this.nesting,
        testNumber: this.emittedTestNumber(),
        details: {
          duration_ms: durationMs,
          type: nodeType,
          passed: this.#passed,
          ...(this.#error ? { error: this.#error } : {}),
        },
        ...this.locationFields(),
        ...this.directiveFields(),
      },
    });
  }

  private isClearToSend(): boolean {
    if (this.kind === 'root') return true;
    if (this.#outputNumber === 0 || !this.parent) return false;
    return this.parent.#reportWaitingOn === this.#outputNumber && this.parent.isClearToSend();
  }

  flushReadyReports(forceSend: boolean): void {
    let canSend = forceSend;
    for (;;) {
      const sub = this.#readyReports.get(this.#reportWaitingOn);
      if (!sub) return;
      if (!canSend) {
        if (!this.isClearToSend()) return;
        canSend = true;
      }
      this.#readyReports.delete(this.#reportWaitingOn);
      sub.finalizeReport();
      this.#reportWaitingOn += 1;
    }
  }

  private reportStarted(): void {
    if (this.#startReported || this.kind === 'root') return;
    this.#startReported = true;
    this.parent?.reportStarted();
    this.harness.emit({
      type: 'test:start',
      data: {
        nesting: this.nesting,
        name: this.name,
        ...this.locationFields(),
      },
    });
  }

  private finalizeReport(): void {
    this.flushReadyReports(true);
    this.reportStarted();
    const loc = this.locationFields();
    const outputCount = this.#nextOutputIndex - 1;
    if (outputCount > 0) {
      this.harness.emit({
        type: 'test:plan',
        data: {
          nesting: this.nesting + 1,
          count: outputCount,
          ...loc,
        },
      });
    }
    this.recordSelfCount();
    const nodeType: 'test' | 'suite' = this.kind === 'suite' ? 'suite' : 'test';
    this.harness.emit({
      type: this.#passed ? 'test:pass' : 'test:fail',
      data: {
        name: this.name,
        nesting: this.nesting,
        testNumber: this.emittedTestNumber(),
        details: {
          duration_ms: this.#durationMs,
          type: nodeType,
          ...(this.#error ? { error: this.#error } : {}),
        },
        ...loc,
        ...this.directiveFields(),
      },
    });
    for (const msg of this.bufferedDiagnostics) {
      this.harness.emit({
        type: 'test:diagnostic',
        data: {
          nesting: this.nesting,
          message: msg,
          level: 'info',
          ...loc,
        },
      });
    }
    this.bufferedDiagnostics.length = 0;
  }

  private recordSelfCount(): void {
    const counts = this.harness.counts;
    if (this.nesting === 0) counts.topLevel += 1;
    if (this.kind === 'suite') {
      counts.suites += 1;
      if (!this.#passed && !isDirective(this.#todo)) {
        this.harness.markFailed();
      }
      return;
    }
    if (isDirective(this.#skip)) {
      counts.skipped += 1;
    } else if (isDirective(this.#todo)) {
      counts.todo += 1;
    } else if (this.#cancelled) {
      counts.cancelled += 1;
      this.harness.markFailed();
    } else if (!this.#passed) {
      counts.fail += 1;
      this.harness.markFailed();
    } else {
      counts.pass += 1;
    }
    counts.tests += 1;
  }

  private collectAncestralHooks(kind: 'beforeEach' | 'afterEach'): HookEntry[] {
    const chain: TestNode[] = [];
    let cur = this.parent;
    while (cur) {
      chain.push(cur);
      cur = cur.parent;
    }
    if (kind === 'beforeEach') {
      chain.reverse();
    }
    const entries: HookEntry[] = [];
    for (const ancestor of chain) {
      entries.push(...ancestor.hooks[kind]);
    }
    return entries;
  }

  private async waitForPlannedAssertions(): Promise<void> {
    if (
      this.#plannedCount === undefined ||
      this.#planWait === undefined ||
      this.#planWait === false ||
      this.#assertionCount >= this.#plannedCount
    ) {
      return;
    }
    const waitMs = typeof this.#planWait === 'number' ? this.#planWait : undefined;
    let timer: unknown;
    let localResolver: (() => void) | undefined;
    try {
      const waitPromise = new Promise<void>((resolve, reject) => {
        if (waitMs !== undefined) {
          timer = this.deps.setTimeout(() => {
            timer = undefined;
            if (this.#planWaitResolver === localResolver) {
              this.#planWaitResolver = undefined;
            }
            const err = createTestFailureError(
              `plan timed out after ${waitMs}ms with ${this.#assertionCount} assertions when expecting ${this.#plannedCount}`,
              'testTimeoutFailure',
            );
            this.#applyCancel(err);
            reject(err);
          }, waitMs);
        }
        localResolver = () => {
          resolve();
        };
        this.#planWaitResolver = localResolver;
      });
      await this.raceWithAbort(waitPromise);
    } finally {
      if (timer !== undefined) this.deps.clearTimeout(timer);
      if (localResolver && this.#planWaitResolver === localResolver) {
        this.#planWaitResolver = undefined;
      }
    }
  }

  async invokeHookBody(
    hook: HookEntry,
    ctx: TestContext | SuiteContext,
    scopeOverride?: TestNode,
  ): Promise<void> {
    if (hook.options.signal?.aborted) {
      throw createAbortFailure(hook.options.signal);
    }
    const hookTimeout = hook.options.timeout ?? this.harness.defaultTimeout;
    this.harness.pushHookOwner(hook.owner);
    try {
      const runPromise = this.callUserFn(
        hook.fn,
        ctx,
        scopeOverride ?? hook.owner,
        undefined,
        hook.owner,
      );
      await raceHookPromise(this.deps, runPromise, hookTimeout, hook.options.signal);
    } finally {
      this.harness.popHookOwner(hook.owner);
    }
  }

  private async callUserFn(
    fn: UserFn,
    ctx: TestContext | SuiteContext,
    scopeNode: TestNode,
    onCbAndPromise?: (err: TestFailureError) => void,
    contextNode: TestNode = scopeNode,
  ): Promise<void> {
    if (fn.length === 2) {
      let calledCount = 0;
      let resolveCb!: () => void;
      let rejectCb!: (err: unknown) => void;
      const cbPromise = new Promise<void>((res, rej) => {
        resolveCb = res;
        rejectCb = rej;
      });
      cbPromise.catch(() => {});
      const done = (err?: unknown): void => {
        calledCount += 1;
        if (calledCount > 1) {
          if (calledCount === 2) {
            const multiErr = createTestFailureError(
              'callback invoked multiple times',
              'multipleCallbackInvocations',
            );
            originNodeMap.set(multiErr, scopeNode);
            throw multiErr;
          }
          return;
        }
        if (err) rejectCb(err);
        else resolveCb();
      };
      const ret = this.harness.runInNodeScope(
        scopeNode,
        () => Reflect.apply(fn, ctx, [ctx, done]),
        contextNode,
      );
      if (isPromiseLike(ret)) {
        const cbErr = createTestFailureError(
          'passed a callback but also returned a Promise',
          'callbackAndPromisePresent',
        );
        onCbAndPromise?.(cbErr);
        try {
          await Promise.resolve(ret);
        } catch {
          // callbackAndPromisePresent takes precedence as the first failure.
        }
        throw cbErr;
      }
      await cbPromise;
      return;
    }

    const ret = this.harness.runInNodeScope(
      scopeNode,
      () => Reflect.apply(fn, ctx, [ctx]),
      contextNode,
    );
    if (isPromiseLike(ret)) {
      await Promise.resolve(ret);
    }
  }
}

export class HarnessInstance {
  readonly deps: TestRunnerBuiltinsDeps;
  readonly builtinsTarget: Record<string, unknown> | undefined;
  readonly assertRegistry: AssertRegistry;
  readonly snapshotManager: SnapshotManager;
  readonly snapshotSession: SnapshotSession | undefined;
  readonly mock: MockTracker;
  readonly root: TestNode;
  readonly defaultFilePath: string | undefined;
  readonly defaultOnlyMode: boolean;
  readonly defaultTimeout: number | undefined;
  readonly testNamePatterns: ReadonlyArray<RegExp> | undefined;
  readonly testSkipPatterns: ReadonlyArray<RegExp> | undefined;
  readonly topLevelOffset: number;
  readonly counts: TestSummaryCounts = {
    tests: 0,
    suites: 0,
    pass: 0,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
    topLevel: 0,
  };

  readonly #sink: EventSink;
  readonly #isFileSubHarness: boolean;
  readonly #bridge: ControllerBridge;
  readonly #runningNodes: TestNode[] = [];
  readonly #bodyRunningNodes: TestNode[] = [];
  readonly #hookOwnerStack: TestNode[] = [];
  readonly #pendingDiscoveries: TestNode[] = [];
  readonly #inFlightThenables = new Set<Promise<void>>();
  #drainingDiscoveries: Promise<void> | undefined;
  #asyncDiscoveryNode: TestNode | undefined;
  #scheduled = false;
  #scheduledHandle: unknown;
  #runningRoot = false;
  #currentRunPromise: Promise<void> | undefined;
  #rootNextChildIdx = 0;
  #rootStartNs: bigint | undefined;
  #pendingRootBeforeCount = 0;
  #failed = false;
  #importSettled = false;
  #drainedFile = false;
  #muted = false;
  #bootstrapped = false;
  #capturing = false;
  #finalized = false;
  #beforeExitHandler: (() => void) | undefined;
  #exitHandler: (() => void) | undefined;
  #rootDrainPromise:
    | Promise<{ success: boolean; counts: TestSummaryCounts; durationMs: number }>
    | undefined;

  constructor(
    deps: TestRunnerBuiltinsDeps,
    shared: {
      builtinsTarget?: Record<string, unknown>;
      assertRegistry: AssertRegistry;
      snapshotManager: SnapshotManager;
      mock: MockTracker;
      bridge: ControllerBridge;
    },
    fileContext?: FileHarnessContext,
  ) {
    this.deps = deps;
    this.builtinsTarget = shared.builtinsTarget;
    this.assertRegistry = shared.assertRegistry;
    this.snapshotManager = shared.snapshotManager;
    this.snapshotSession = fileContext?.snapshotSession;
    this.mock = shared.mock;
    this.#bridge = shared.bridge;
    this.defaultFilePath = fileContext ? fileContext.filePath : deps.entryFile;
    const execArgv = getProcessExecArgv(deps);
    this.defaultOnlyMode = Boolean(
      fileContext?.onlyMode ?? hasExecArgvFlag(execArgv, '--test-only'),
    );
    this.defaultTimeout = fileContext ? fileContext.timeout : execArgvTimeout(execArgv);
    this.testNamePatterns = fileContext
      ? fileContext.testNamePatterns
      : execArgvPatterns(execArgv, '--test-name-pattern');
    this.testSkipPatterns = fileContext
      ? fileContext.testSkipPatterns
      : execArgvPatterns(execArgv, '--test-skip-pattern');
    this.topLevelOffset = fileContext?.topLevelOffset ?? 0;
    this.#sink = fileContext?.sink ?? createDefaultStdoutSink(deps);
    this.#isFileSubHarness = Boolean(fileContext);

    this.root = new TestNode({
      harness: this,
      parent: undefined,
      kind: 'root',
      name: '<root>',
      location: this.defaultFilePath ? { file: this.defaultFilePath } : {},
      options: { signal: fileContext?.signal, concurrency: fileContext?.concurrency },
      fn: undefined,
    });
  }

  emit(event: TestsStreamEvent): void {
    if (this.#muted) return;
    try {
      this.#sink(event);
    } catch (err) {
      this.#bridge.rethrowReporterError(err);
    }
  }

  markFailed(): void {
    this.#failed = true;
    if (!this.#isFileSubHarness) {
      setProcessExitCode(this.deps, 1);
    }
  }

  isImportSettled(): boolean {
    return this.#importSettled;
  }

  isDrainedFile(): boolean {
    return this.#drainedFile;
  }

  getAsyncDiscoveryNode(): TestNode | undefined {
    return this.#asyncDiscoveryNode;
  }

  setAsyncDiscoveryNode(node: TestNode): TestNode | undefined {
    const prev = this.#asyncDiscoveryNode;
    this.#asyncDiscoveryNode = node;
    return prev;
  }

  restoreAsyncDiscoveryNode(node: TestNode, prev: TestNode | undefined): void {
    if (this.#asyncDiscoveryNode === node) {
      this.#asyncDiscoveryNode = prev;
    }
  }

  pushRunning(node: TestNode): void {
    this.#runningNodes.push(node);
  }

  popRunning(node: TestNode): void {
    const idx = this.#runningNodes.lastIndexOf(node);
    if (idx !== -1) this.#runningNodes.splice(idx, 1);
  }

  pushBodyRunning(node: TestNode): void {
    this.#bodyRunningNodes.push(node);
  }

  popBodyRunning(node: TestNode): void {
    const idx = this.#bodyRunningNodes.lastIndexOf(node);
    if (idx !== -1) this.#bodyRunningNodes.splice(idx, 1);
  }

  pushHookOwner(node: TestNode): void {
    this.#hookOwnerStack.push(node);
  }

  popHookOwner(node: TestNode): void {
    const idx = this.#hookOwnerStack.lastIndexOf(node);
    if (idx !== -1) this.#hookOwnerStack.splice(idx, 1);
  }

  currentHookOwner(): TestNode | undefined {
    return this.#hookOwnerStack.length > 0
      ? this.#hookOwnerStack[this.#hookOwnerStack.length - 1]
      : undefined;
  }

  deepestBodyRunningNode(): TestNode | undefined {
    let best: TestNode | undefined;
    for (let i = this.#bodyRunningNodes.length - 1; i >= 0; i -= 1) {
      const cand = this.#bodyRunningNodes[i];
      if (!cand.isFinished() && (!best || cand.nesting > best.nesting)) {
        best = cand;
      }
    }
    return best;
  }

  runInNodeScope<R>(node: TestNode, fn: () => R, contextNode: TestNode = node): R {
    this.#bridge.syncStack.push(node);
    this.#bridge.syncContextStack.push(contextNode);
    const runWithContext = (): R =>
      this.#bridge.contextAls ? this.#bridge.contextAls.run(contextNode, fn) : fn();
    try {
      if (this.#bridge.als) {
        return this.#bridge.als.run(node, runWithContext);
      }
      return runWithContext();
    } finally {
      this.#bridge.syncContextStack.pop();
      this.#bridge.syncStack.pop();
    }
  }

  trackThenableDiscovery(node: TestNode, promise: Promise<void>): void {
    let settled = false;
    const wrapped = promise.finally(() => {
      settled = true;
      this.#inFlightThenables.delete(wrapped);
      if (this.#asyncDiscoveryNode === node) {
        this.#asyncDiscoveryNode = undefined;
      }
    });
    this.#inFlightThenables.add(wrapped);
    queueMicrotask(() => {
      if (!settled && this.#asyncDiscoveryNode === undefined) {
        this.#asyncDiscoveryNode = node;
      }
    });
  }

  async drainPendingDiscoveries(): Promise<void> {
    if (this.#drainingDiscoveries) {
      await this.#drainingDiscoveries;
      if (this.#pendingDiscoveries.length > 0 || this.#inFlightThenables.size > 0) {
        await this.drainPendingDiscoveries();
      }
      return;
    }
    const run = async (): Promise<void> => {
      while (this.#pendingDiscoveries.length > 0 || this.#inFlightThenables.size > 0) {
        if (this.#inFlightThenables.size > 0) {
          await Promise.all([...this.#inFlightThenables]);
          continue;
        }
        const node = this.#pendingDiscoveries.shift();
        if (!node || !node.isDiscoveryPending()) continue;
        await node.runDeferredDiscovery();
      }
    };
    this.#drainingDiscoveries = run();
    try {
      await this.#drainingDiscoveries;
    } finally {
      this.#drainingDiscoveries = undefined;
    }
  }

  registerChild(
    explicitParent: TestNode | undefined,
    kind: 'suite' | 'test',
    nameArg: unknown,
    optionsArg: unknown,
    fnArg: unknown,
    preset?: Partial<TestOptions>,
    fromGlobal = false,
    forcedPreError?: TestFailureError,
  ): Promise<void> {
    if (this.#isFileSubHarness && this.#drainedFile) {
      return this.#bridge.reportLateToDefault(kind, nameArg, optionsArg, fnArg, preset);
    }
    const parsed = parseTestCall(nameArg, optionsArg, fnArg);
    if (preset) {
      for (const [k, v] of Object.entries(preset)) {
        if (k === 'expectFailure' && parsed.options.expectFailure !== undefined) continue;
        Reflect.set(parsed.options, k, v);
      }
    }
    let parent = explicitParent ?? this.root;
    if (parent.kind === 'root') {
      this.prepareRootMutation();
    }
    let preError = forcedPreError;
    if (parent.kind !== 'root' && !parent.isAcceptingSubtests()) {
      parent = this.root;
      this.prepareRootMutation();
      preError ??= createTestFailureError(
        'test could not be started because its parent finished',
        'parentAlreadyFinished',
      );
    }

    const location = extractCallerLocation(this.defaultFilePath);
    const node = new TestNode({
      harness: this,
      parent,
      kind,
      name: parsed.name,
      location,
      options: parsed.options,
      fn: parsed.fn,
      preError,
    });

    parent.children.push(node);
    if (preError === undefined) {
      node.propagateOnly();
    }

    if (kind === 'suite') {
      if (preError !== undefined || isDirective(parsed.options.skip) || !parsed.fn) {
        node.closeDiscovery();
      } else if (isAsyncFunction(parsed.fn)) {
        node.markDiscoveryPending();
        this.#pendingDiscoveries.push(node);
      } else {
        node.runSyncDiscovery();
      }
    }

    if (parent.kind === 'root') {
      this.scheduleRootExecution();
    } else if (parent.kind === 'test' && parent.isRunStarted() && parent.isAcceptingSubtests()) {
      parent.startDynamicChild(node);
    }

    if (fromGlobal && parent.kind === 'suite') {
      return Promise.resolve();
    }
    return node.completion;
  }

  prepareRootMutation(): void {
    if (this.#finalized) {
      this.resetAfterFinalize();
    }
    if (!this.#isFileSubHarness) {
      this.ensureBootstrapped();
    }
  }

  trackRootBefore(promise: Promise<void>): void {
    this.#rootStartNs ??= this.deps.hrtimeNs();
    this.#pendingRootBeforeCount += 1;
    const shouldRetain = !this.#isFileSubHarness;
    if (shouldRetain) this.deps.retain();
    void promise.finally(() => {
      this.#pendingRootBeforeCount -= 1;
      if (shouldRetain) this.deps.release();
    });
  }

  startCapturing(): void {
    if (this.#capturing) return;
    this.#capturing = true;
    this.#bridge.startCapturing(this);
  }

  stopCapturing(): void {
    if (!this.#capturing) return;
    this.#capturing = false;
    this.#bridge.stopCapturing(this);
  }

  handleAsyncError(err: unknown, origin: 'uncaughtException' | 'unhandledRejection'): void {
    const tagged = isRecord(err) ? originNodeMap.get(err) : undefined;
    let target: TestNode | undefined = tagged && tagged.harness === this ? tagged : undefined;
    if (!target) {
      const store = this.#bridge.als?.getStore();
      if (store && store.harness === this) target = store;
    }
    if (!target) {
      for (let i = this.#runningNodes.length - 1; i >= 0; i -= 1) {
        const cand = this.#runningNodes[i];
        if (!cand.isFinished() && cand.kind !== 'root') {
          if (!target || cand.nesting > target.nesting) target = cand;
        }
      }
    }
    if (!target && this.#asyncDiscoveryNode && !this.#asyncDiscoveryNode.isFinished()) {
      target = this.#asyncDiscoveryNode;
    }
    if (target && !target.isFinished() && target.kind !== 'root') {
      target.failFromUncaught(createTestFailureError(err, origin, true));
      return;
    }
    let rendered: string;
    try {
      rendered = String(err);
    } catch {
      rendered = 'Error';
    }
    let msg: string;
    if (target && target.kind !== 'root') {
      const loc = target.locationFields();
      const locInfo =
        loc.file && loc.line !== undefined && loc.column !== undefined
          ? ` at ${loc.file}:${loc.line}:${loc.column}`
          : '';
      msg =
        `Error: Test "${target.name}"${locInfo} generated asynchronous activity after the ` +
        `test ended. This activity created the error "${rendered}" and would have caused the ` +
        `test to fail, but instead triggered an ${origin} event.`;
    } else {
      msg =
        'Error: A resource generated asynchronous activity after the test ended. ' +
        `This activity created the error "${rendered}" which triggered an ${origin} event, ` +
        'caught by the test runner.';
    }
    this.root.bufferedDiagnostics.push(msg);
    this.markFailed();
  }

  private ensureBootstrapped(): void {
    if (this.#bootstrapped || this.#isFileSubHarness) return;
    this.#bootstrapped = true;
    this.#rootStartNs ??= this.deps.hrtimeNs();
    const proc = this.deps.process;
    if (typeof proc.on !== 'function') return;
    const onBeforeExit = (): void => {
      if (this.#finalized || this.#runningRoot || this.#scheduled) return;
      if (this.hasPendingRootWork()) {
        this.scheduleRootExecution();
        return;
      }
      this.finalizeRootAuto();
    };
    const onExit = (): void => {
      this.uninstallProcessListeners();
    };
    this.#beforeExitHandler = onBeforeExit;
    this.#exitHandler = onExit;
    proc.on('beforeExit', onBeforeExit);
    if (typeof proc.prependListener === 'function') {
      proc.prependListener('exit', onExit);
    } else {
      proc.on('exit', onExit);
    }
  }

  private uninstallProcessListeners(): void {
    this.stopCapturing();
    const proc = this.deps.process;
    if (typeof proc.removeListener === 'function') {
      if (this.#beforeExitHandler) proc.removeListener('beforeExit', this.#beforeExitHandler);
      if (this.#exitHandler) proc.removeListener('exit', this.#exitHandler);
    }
    this.#beforeExitHandler = undefined;
    this.#exitHandler = undefined;
    this.#bootstrapped = false;
  }

  private scheduleRootExecution(): void {
    if (this.#finalized) {
      this.resetAfterFinalize();
    }
    if (!this.#isFileSubHarness) {
      this.ensureBootstrapped();
    }
    if (this.#scheduled || this.#runningRoot) return;
    this.#scheduled = true;
    this.#rootStartNs ??= this.deps.hrtimeNs();
    this.deps.retain();
    this.#scheduledHandle = this.deps.setImmediate(() => {
      this.#scheduled = false;
      this.#scheduledHandle = undefined;
      if (this.#runningRoot || this.#drainedFile) {
        this.deps.release();
        return;
      }
      void this.runRootLoop().finally(() => {
        this.deps.release();
      });
    });
  }

  private clearScheduled(): void {
    if (!this.#scheduled) return;
    this.#scheduled = false;
    if (this.#scheduledHandle !== undefined) {
      this.deps.clearImmediate(this.#scheduledHandle);
      this.#scheduledHandle = undefined;
    }
    this.deps.release();
  }

  private hasPendingChildOrDiscoveryWork(): boolean {
    return (
      this.#rootNextChildIdx < this.root.children.length ||
      this.#pendingDiscoveries.length > 0 ||
      this.#inFlightThenables.size > 0 ||
      this.#drainingDiscoveries !== undefined ||
      this.root.hasUnfinishedSubtests()
    );
  }

  private hasUnrunRootHooks(): boolean {
    if (this.#pendingRootBeforeCount > 0) return true;
    for (const hook of this.root.hooks.before) {
      if (!hook.runPromise) return true;
    }
    for (const hook of this.root.hooks.after) {
      if (!hook.runPromise) return true;
    }
    return false;
  }

  private hasPendingRootWork(): boolean {
    if (this.hasPendingChildOrDiscoveryWork()) return true;
    if (!this.#isFileSubHarness || this.#importSettled) return this.hasUnrunRootHooks();
    return false;
  }

  private async pumpRootOnce(): Promise<void> {
    this.root.checkPreAborted();
    for (;;) {
      if (
        this.#pendingDiscoveries.length > 0 ||
        this.#inFlightThenables.size > 0 ||
        this.#drainingDiscoveries
      ) {
        await this.drainPendingDiscoveries();
      }
      let startedAny = false;
      while (this.#rootNextChildIdx < this.root.children.length) {
        const child = this.root.children[this.#rootNextChildIdx];
        this.#rootNextChildIdx += 1;
        this.root.startChild(child);
        startedAny = true;
      }
      if (this.root.hasUnfinishedSubtests()) {
        await this.root.awaitUnfinishedSubtests();
        continue;
      }
      if (startedAny || this.hasPendingChildOrDiscoveryWork()) continue;
      break;
    }
  }

  private async settleRootBeforeHooks(): Promise<void> {
    if (this.root.hooks.before.length === 0) return;
    if (this.root.signal.aborted) return;
    const settle = (async (): Promise<void> => {
      for (let i = 0; i < this.root.hooks.before.length; i += 1) {
        await this.root.runBeforeHookOnce(this.root.hooks.before[i], this.root.testContext);
      }
    })();
    if (!this.root.options.signal) {
      await settle;
      return;
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      if (this.root.signal.aborted) {
        resolve();
        return;
      }
      onAbort = resolve;
      this.root.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([settle, aborted]);
    } finally {
      if (onAbort) this.root.signal.removeEventListener('abort', onAbort);
    }
  }

  private async runPendingRootAfterHooks(): Promise<void> {
    for (let i = 0; i < this.root.hooks.after.length; i += 1) {
      const hook = this.root.hooks.after[i];
      if (hook.runPromise) continue;
      const startNs = this.deps.hrtimeNs();
      hook.runPromise = this.root
        .invokeHookBody(hook, this.root.testContext)
        .catch((err: unknown) => {
          hook.failed = true;
          hook.error = createTestFailureError(err, 'testCodeFailure');
        });
      await hook.runPromise;
      if (hook.failed && hook.error && !hook.reported) {
        hook.reported = true;
        this.emitRootHookFailure(
          'after',
          wrapHookFailure('after', hook.error),
          Number(this.deps.hrtimeNs() - startNs) / 1_000_000,
        );
      }
    }
  }

  private checkUnreportedRootBeforeFailures(): void {
    for (const hook of this.root.hooks.before) {
      if (hook.failed && hook.error) {
        this.markFailed();
        if (!hook.reported) {
          hook.reported = true;
          this.emitRootHookFailure('before', wrapHookFailure('before', hook.error), 0);
        }
      }
    }
  }

  private emitRootHookFailure(
    kind: 'before' | 'after',
    wrapped: TestFailureError,
    durationMs: number,
  ): void {
    this.root.flushReadyReports(true);
    const testNumber = this.root.allocateRootHookOutputNumber();
    const name = this.defaultFilePath ?? `<root ${kind} hook>`;
    const loc = this.root.locationFields();
    this.emit({ type: 'test:start', data: { nesting: 0, name, ...loc } });
    this.emit({
      type: 'test:complete',
      data: {
        name,
        nesting: 0,
        testNumber,
        details: { duration_ms: durationMs, type: 'test', passed: false, error: wrapped },
        ...loc,
      },
    });
    this.emit({
      type: 'test:fail',
      data: {
        name,
        nesting: 0,
        testNumber,
        details: { duration_ms: durationMs, type: 'test', error: wrapped },
        ...loc,
      },
    });
    this.counts.topLevel += 1;
    this.counts.tests += 1;
    this.counts.fail += 1;
    this.markFailed();
  }

  private async runRootLoop(): Promise<void> {
    if (this.#runningRoot) {
      if (this.#currentRunPromise) await this.#currentRunPromise;
      return;
    }
    this.#runningRoot = true;
    this.#rootStartNs ??= this.deps.hrtimeNs();
    if (!this.#isFileSubHarness) this.startCapturing();
    const task = (async (): Promise<void> => {
      for (;;) {
        await this.pumpRootOnce();
        if (!this.#isFileSubHarness || this.#importSettled) {
          await this.settleRootBeforeHooks();
          await this.runPendingRootAfterHooks();
        }
        if (this.hasPendingChildOrDiscoveryWork()) continue;
        if ((!this.#isFileSubHarness || this.#importSettled) && this.hasUnrunRootHooks()) {
          if (this.root.signal.aborted) break;
          continue;
        }
        break;
      }
      this.root.flushReadyReports(true);
    })();
    this.#currentRunPromise = task;
    try {
      await task;
    } finally {
      this.#currentRunPromise = undefined;
      this.#runningRoot = false;
      if (!this.#drainedFile && this.hasPendingChildOrDiscoveryWork()) {
        this.scheduleRootExecution();
      } else if (!this.#isFileSubHarness && !this.hasPendingRootWork()) {
        try {
          this.snapshotManager.flushSession(this.snapshotManager.defaultSession);
        } catch (err) {
          this.markFailed();
          this.root.bufferedDiagnostics.push(err instanceof Error ? err.message : String(err));
        }
        if (hasExecArgvFlag(getProcessExecArgv(this.deps), '--test-force-exit')) {
          this.#maybeForceExit();
        }
      }
    }
  }

  #forceExitScheduled = false;

  #maybeForceExit(): void {
    if (this.#forceExitScheduled || this.#finalized || this.#isFileSubHarness) return;
    this.#forceExitScheduled = true;
    const tick = (): void => {
      if (this.#finalized || this.#runningRoot || this.#scheduled || this.hasPendingRootWork()) {
        this.#forceExitScheduled = false;
        return;
      }
      if (this.deps.isEvaluating?.()) {
        this.deps.setTimeout(tick, 5);
        return;
      }
      this.#forceExitScheduled = false;
      this.finalizeRootAuto();
      const proc = this.deps.process;
      const code =
        isRecord(proc) && typeof proc.exitCode === 'number' ? proc.exitCode : this.#failed ? 1 : 0;
      if (typeof this.deps.exit === 'function') {
        this.deps.exit(code);
      } else if (isRecord(proc) && typeof proc.exit === 'function') {
        Reflect.apply(proc.exit, proc, [code]);
      }
    };
    this.deps.setImmediate(tick);
  }

  private finalizeRootAuto(): void {
    if (this.#finalized || this.#isFileSubHarness) return;
    try {
      this.snapshotManager.flushSession(this.snapshotManager.defaultSession);
    } catch (err) {
      this.markFailed();
      this.root.bufferedDiagnostics.push(err instanceof Error ? err.message : String(err));
    }
    this.checkUnreportedRootBeforeFailures();
    this.#finalized = true;
    const startNs = this.#rootStartNs ?? this.deps.hrtimeNs();
    this.emit({
      type: 'test:plan',
      data: {
        nesting: 0,
        count: this.counts.topLevel,
      },
    });
    for (const msg of this.root.bufferedDiagnostics) {
      this.emit({
        type: 'test:diagnostic',
        data: { nesting: 0, message: msg, level: 'info' },
      });
    }
    this.root.bufferedDiagnostics.length = 0;
    const durationMs = Number(this.deps.hrtimeNs() - startNs) / 1_000_000;
    for (const message of formatSummaryDiagnosticMessages(this.counts, durationMs)) {
      this.emit({
        type: 'test:diagnostic',
        data: { nesting: 0, message, level: 'info' },
      });
    }
    const success = !this.#failed && this.counts.fail === 0 && this.counts.cancelled === 0;
    this.emit({
      type: 'test:summary',
      data: {
        success,
        counts: { ...this.counts },
        duration_ms: durationMs,
      },
    });
    if (!success) {
      setProcessExitCode(this.deps, 1);
    }
    this.uninstallProcessListeners();
    this.root.cleanupRoot();
  }

  private resetAfterFinalize(): void {
    this.#finalized = false;
    this.#failed = false;
    this.#rootStartNs = undefined;
    this.counts.tests = 0;
    this.counts.suites = 0;
    this.counts.pass = 0;
    this.counts.fail = 0;
    this.counts.cancelled = 0;
    this.counts.skipped = 0;
    this.counts.todo = 0;
    this.counts.topLevel = 0;
    this.root.resetOutputOrdering();
    if (!this.#isFileSubHarness) this.snapshotManager.resetDefaultSession();
  }

  async drainFileHarness(): Promise<{
    success: boolean;
    counts: TestSummaryCounts;
    durationMs: number;
  }> {
    if (this.#rootDrainPromise) return this.#rootDrainPromise;
    this.#importSettled = true;
    this.clearScheduled();
    this.#rootDrainPromise = (async () => {
      this.#rootStartNs ??= this.deps.hrtimeNs();
      while (
        this.#runningRoot ||
        this.hasPendingChildOrDiscoveryWork() ||
        (!this.root.signal.aborted && this.hasUnrunRootHooks())
      ) {
        if (this.#runningRoot && this.#currentRunPromise) {
          await this.#currentRunPromise;
        } else {
          await this.runRootLoop();
        }
      }
      if (this.root.signal.aborted) {
        await this.runPendingRootAfterHooks();
      }
      this.clearScheduled();
      this.checkUnreportedRootBeforeFailures();
      for (const msg of this.root.bufferedDiagnostics) {
        this.emit({
          type: 'test:diagnostic',
          data: { nesting: 0, message: msg, level: 'info' },
        });
      }
      this.root.bufferedDiagnostics.length = 0;
      this.#drainedFile = true;
      this.root.cleanupRoot();
      const startNs = this.#rootStartNs ?? this.deps.hrtimeNs();
      const durationMs = Number(this.deps.hrtimeNs() - startNs) / 1_000_000;
      const success = !this.#failed && this.counts.fail === 0 && this.counts.cancelled === 0;
      return { success, counts: { ...this.counts }, durationMs };
    })();
    return this.#rootDrainPromise;
  }

  async abortFileHarness(): Promise<void> {
    this.#muted = true;
    this.#importSettled = true;
    this.clearScheduled();
    this.root.cancelByParent();
    this.#pendingDiscoveries.length = 0;
    if (this.#runningRoot && this.#currentRunPromise) {
      try {
        await this.#currentRunPromise;
      } catch {
        // Ignore teardown errors during file abort.
      }
    }
    for (const child of this.root.children) {
      if (!child.isFinished()) child.markFilteredRecursive();
    }
    this.#rootNextChildIdx = this.root.children.length;
    this.clearScheduled();
    this.#drainedFile = true;
    this.root.cleanupRoot();
  }
}

export interface TestModuleController {
  readonly testExport: unknown;
  getEnclosingFileHarness(): object | undefined;
  withRunLock<R>(enclosing: object | undefined, fn: () => Promise<R>): Promise<R>;
  runWithFileHarness<R>(
    fileContext: FileHarnessContext,
    fn: (hasActivity: () => boolean) => Promise<R>,
  ): Promise<{
    result: R;
    summary: { success: boolean; counts: TestSummaryCounts; durationMs: number };
  }>;
  checkpointIsolation(): () => void;
  syncExecArgv(): void;
  runCli(argv: readonly string[]): void;
}

export function createTestModuleController(
  deps: TestRunnerBuiltinsDeps,
  builtinsTarget?: Record<string, unknown>,
): TestModuleController {
  const assertRegistry = new AssertRegistry(deps);
  const snapshotManager = new SnapshotManager(deps);
  const rootMock = createMockTracker(deps, builtinsTarget);
  const syncStack: TestNode[] = [];
  const syncContextStack: TestNode[] = [];
  const als = tryCreateAsyncContextStore<TestNode>(deps);
  const contextAls = tryCreateAsyncContextStore<TestNode>(deps);
  const fileHarnessStack: HarnessInstance[] = [];
  const capturingStack: HarnessInstance[] = [];
  const lockTails = new Map<object | undefined, Promise<void>>();

  let strictDedupScheduled = false;
  let strictDedupError: unknown;
  let hasStrictDedup = false;
  let rethrowingReporter = false;
  let uncaughtHandler: ((err: unknown) => void) | undefined;
  let rejectionHandler: ((reason: unknown) => void) | undefined;

  const dispatchAsyncError = (
    err: unknown,
    origin: 'uncaughtException' | 'unhandledRejection',
  ): void => {
    if (rethrowingReporter || (isRecord(deps.process) && deps.process._exiting === true)) {
      throw err;
    }
    if (origin === 'unhandledRejection' && hasStrictDedup && Object.is(strictDedupError, err)) {
      return;
    }
    if (origin === 'uncaughtException') {
      hasStrictDedup = true;
      strictDedupError = err;
      if (!strictDedupScheduled) {
        strictDedupScheduled = true;
        queueMicrotask(() => {
          strictDedupScheduled = false;
          hasStrictDedup = false;
          strictDedupError = undefined;
        });
      }
    }
    const tagged = isRecord(err) ? originNodeMap.get(err) : undefined;
    let targetHarness: HarnessInstance | undefined;
    if (tagged && capturingStack.includes(tagged.harness)) {
      targetHarness = tagged.harness;
    }
    if (!targetHarness) {
      const store = als?.getStore();
      if (store && capturingStack.includes(store.harness)) {
        targetHarness = store.harness;
      }
    }
    if (!targetHarness && capturingStack.length > 0) {
      targetHarness = capturingStack[capturingStack.length - 1];
    }
    if (!targetHarness) {
      throw err;
    }
    targetHarness.handleAsyncError(err, origin);
  };

  const installGlobalHandlers = (): void => {
    if (uncaughtHandler || typeof deps.process.on !== 'function') return;
    uncaughtHandler = (err: unknown): void => dispatchAsyncError(err, 'uncaughtException');
    rejectionHandler = (reason: unknown): void => dispatchAsyncError(reason, 'unhandledRejection');
    deps.process.on('uncaughtException', uncaughtHandler);
    deps.process.on('unhandledRejection', rejectionHandler);
  };

  const uninstallGlobalHandlers = (): void => {
    if (typeof deps.process.removeListener === 'function') {
      if (uncaughtHandler) deps.process.removeListener('uncaughtException', uncaughtHandler);
      if (rejectionHandler) deps.process.removeListener('unhandledRejection', rejectionHandler);
    }
    uncaughtHandler = undefined;
    rejectionHandler = undefined;
  };

  const bridge: ControllerBridge = {
    syncStack,
    syncContextStack,
    als,
    contextAls,
    resolveCurrentContextNode(): TestNode | undefined {
      if (syncContextStack.length > 0) return syncContextStack[syncContextStack.length - 1];
      const fromAls = contextAls?.getStore();
      if (fromAls) return fromAls;
      const fh =
        fileHarnessStack.length > 0 ? fileHarnessStack[fileHarnessStack.length - 1] : undefined;
      const harness = fh ?? defaultHarness;
      const hookOwner = harness.currentHookOwner();
      if (hookOwner) return hookOwner;
      const discovering = harness.getAsyncDiscoveryNode();
      if (discovering) return discovering;
      return harness.deepestBodyRunningNode();
    },
    resolveCurrentParent(): TestNode {
      if (syncStack.length > 0) return syncStack[syncStack.length - 1];
      const fromAls = als?.getStore();
      if (fromAls) return fromAls;
      const fh =
        fileHarnessStack.length > 0 ? fileHarnessStack[fileHarnessStack.length - 1] : undefined;
      const harness = fh ?? defaultHarness;
      const discovering = harness.getAsyncDiscoveryNode();
      if (discovering) return discovering;
      const allowBodyFallback = fh
        ? fh.isImportSettled()
        : deps.isEvaluating !== undefined && !deps.isEvaluating();
      if (allowBodyFallback) {
        const running = harness.deepestBodyRunningNode();
        if (running) return running;
      }
      return harness.root;
    },
    startCapturing(harness: HarnessInstance): void {
      if (!capturingStack.includes(harness)) {
        capturingStack.push(harness);
      }
      installGlobalHandlers();
    },
    stopCapturing(harness: HarnessInstance): void {
      const idx = capturingStack.lastIndexOf(harness);
      if (idx !== -1) capturingStack.splice(idx, 1);
      if (capturingStack.length === 0) uninstallGlobalHandlers();
    },
    rethrowReporterError(err: unknown): void {
      queueMicrotask(() => {
        rethrowingReporter = true;
        queueMicrotask(() => {
          rethrowingReporter = false;
        });
        throw err;
      });
    },
    reportLateToDefault(kind, nameArg, optionsArg, fnArg, preset): Promise<void> {
      const preError = createTestFailureError(
        'test could not be started because its parent finished',
        'parentAlreadyFinished',
      );
      return defaultHarness.registerChild(
        defaultHarness.root,
        kind,
        nameArg,
        optionsArg,
        fnArg,
        preset,
        false,
        preError,
      );
    },
  };

  const defaultHarness = new HarnessInstance(deps, {
    builtinsTarget,
    assertRegistry,
    snapshotManager,
    mock: rootMock,
    bridge,
  });

  const registerGlobal = (
    kind: 'suite' | 'test',
    name: unknown,
    options: unknown,
    fn: unknown,
    preset?: Partial<TestOptions>,
  ): Promise<void> => {
    const parent = bridge.resolveCurrentParent();
    return parent.harness.registerChild(parent, kind, name, options, fn, preset, true);
  };

  const test = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('test', name, options, fn);

  const testOnly = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('test', name, options, fn, { only: true });

  const testSkip = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('test', name, options, fn, { skip: true });

  const testTodo = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('test', name, options, fn, { todo: true });

  const testExpectFailure = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('test', name, options, fn, { expectFailure: true });

  const suite = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('suite', name, options, fn);

  const suiteOnly = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('suite', name, options, fn, { only: true });

  const suiteSkip = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('suite', name, options, fn, { skip: true });

  const suiteTodo = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('suite', name, options, fn, { todo: true });

  const suiteExpectFailure = (name?: unknown, options?: unknown, fn?: unknown): Promise<void> =>
    registerGlobal('suite', name, options, fn, { expectFailure: true });

  const getTestContext = (): TestContext | undefined => {
    const node = bridge.resolveCurrentContextNode();
    return node ? node.testContext : undefined;
  };

  Object.defineProperties(suite, {
    name: { value: 'suite', writable: false, enumerable: false, configurable: true },
    skip: { value: suiteSkip, writable: true, enumerable: true, configurable: true },
    todo: { value: suiteTodo, writable: true, enumerable: true, configurable: true },
    only: { value: suiteOnly, writable: true, enumerable: true, configurable: true },
    expectFailure: {
      value: suiteExpectFailure,
      writable: true,
      enumerable: true,
      configurable: true,
    },
  });

  const before = (fn?: unknown, options?: unknown): void => {
    bridge.resolveCurrentParent().registerHook('before', fn, options);
  };
  const after = (fn?: unknown, options?: unknown): void => {
    bridge.resolveCurrentParent().registerHook('after', fn, options);
  };
  const beforeEach = (fn?: unknown, options?: unknown): void => {
    bridge.resolveCurrentParent().registerHook('beforeEach', fn, options);
  };
  const afterEach = (fn?: unknown, options?: unknown): void => {
    bridge.resolveCurrentParent().registerHook('afterEach', fn, options);
  };

  const controller: TestModuleController = {
    testExport: test,
    getEnclosingFileHarness(): object | undefined {
      return fileHarnessStack.length > 0
        ? fileHarnessStack[fileHarnessStack.length - 1]
        : undefined;
    },
    async withRunLock<R>(enclosing: object | undefined, fn: () => Promise<R>): Promise<R> {
      const prev = lockTails.get(enclosing) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = prev.then(() => gate);
      lockTails.set(enclosing, next);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (lockTails.get(enclosing) === next) {
          lockTails.delete(enclosing);
        }
      }
    },
    async runWithFileHarness<R>(
      fileContext: FileHarnessContext,
      fn: (hasActivity: () => boolean) => Promise<R>,
    ): Promise<{
      result: R;
      summary: { success: boolean; counts: TestSummaryCounts; durationMs: number };
    }> {
      const fileHarness = new HarnessInstance(
        deps,
        { builtinsTarget, assertRegistry, snapshotManager, mock: rootMock, bridge },
        fileContext,
      );
      const hasActivity = (): boolean => {
        const root = fileHarness.root;
        return (
          root.children.length > 0 ||
          root.hooks.before.length > 0 ||
          root.hooks.after.length > 0 ||
          root.hooks.beforeEach.length > 0 ||
          root.hooks.afterEach.length > 0
        );
      };
      fileHarnessStack.push(fileHarness);
      fileHarness.startCapturing();
      try {
        let result: R;
        try {
          result = await fn(hasActivity);
        } catch (err) {
          await fileHarness.abortFileHarness();
          throw err;
        }
        const summary = await fileHarness.drainFileHarness();
        return { result, summary };
      } finally {
        fileHarness.stopCapturing();
        const idx = fileHarnessStack.lastIndexOf(fileHarness);
        if (idx !== -1) fileHarnessStack.splice(idx, 1);
      }
    },
    checkpointIsolation(): () => void {
      const mockMark = rootMock.checkpoint();
      const restoreSnap = snapshotManager.checkpoint();
      const restoreAssert = assertRegistry.checkpoint();
      return () => {
        restoreAssert();
        restoreSnap();
        rootMock.resetSince(mockMark);
      };
    },
    syncExecArgv(): void {
      syncMockTrackerModuleApi(rootMock, deps);
    },
    runCli(argv: readonly string[]): void {
      const execArgv = getProcessExecArgv(deps);
      const opts: Record<string, unknown> = {};
      const isoVals = [
        ...getExecArgvValues(execArgv, '--experimental-test-isolation'),
        ...getExecArgvValues(execArgv, '--test-isolation'),
      ];
      if (isoVals.length > 0) opts.isolation = isoVals[isoVals.length - 1];
      const shardVals = getExecArgvValues(execArgv, '--test-shard');
      if (shardVals.length > 0) {
        const raw = shardVals[shardVals.length - 1];
        const m = /^(\d+)\/(\d+)$/.exec(raw);
        if (!m) {
          throw createInvalidArgValue(
            '--test-shard',
            raw,
            'must be in the form of <index>/<total>',
          );
        }
        opts.shard = { index: Number(m[1]), total: Number(m[2]) };
      }
      const concVals = getExecArgvValues(execArgv, '--test-concurrency');
      if (concVals.length > 0) {
        const raw = concVals[concVals.length - 1];
        const parsed = raw.trim() === '' ? Number.NaN : Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 4_294_967_295) {
          throw createInvalidArgValue('--test-concurrency', raw, 'must be a non-negative integer');
        }
      }
      if (argv.length > 0) {
        const base = deps.cwd();
        const statSync = deps.fs.statSync;
        const files: string[] = [];
        const seen = new Set<string>();
        const add = (fp: string): void => {
          if (!seen.has(fp)) {
            seen.add(fp);
            files.push(fp);
          }
        };
        for (const arg of argv) {
          const abs = path.resolve(base, arg);
          let isFile = false;
          if (typeof statSync === 'function') {
            try {
              const st = statSync.call(deps.fs, abs);
              isFile = isRecord(st) && typeof st.isFile === 'function' && Boolean(st.isFile());
            } catch {
              isFile = false;
            }
          }
          if (isFile) {
            add(abs);
            continue;
          }
          const matched = discoverTestFiles(deps.fs, base, [arg]);
          if (matched.length > 0) {
            for (const fp of matched) add(fp);
          } else {
            add(abs);
          }
        }
        opts.files = files;
      }
      const sink = createDefaultStdoutSink(deps);
      const stream = runFn(opts);
      const forceExit = hasExecArgvFlag(execArgv, '--test-force-exit');
      deps.retain();
      void (async () => {
        try {
          for await (const raw of stream) {
            if (isRecord(raw) && typeof raw.type === 'string') {
              const ev = raw as unknown as TestsStreamEvent;
              sink(ev);
              if (ev.type === 'test:summary' && ev.data.file === undefined && !ev.data.success) {
                setProcessExitCode(deps, 1);
              }
            }
          }
        } catch (err) {
          setProcessExitCode(deps, 1);
          deps.setTimeout(() => {
            throw err;
          }, 0);
        } finally {
          deps.release();
          if (forceExit) {
            deps.setImmediate(() => {
              const proc = deps.process;
              const code = isRecord(proc) && typeof proc.exitCode === 'number' ? proc.exitCode : 0;
              if (typeof deps.exit === 'function') deps.exit(code);
              else if (isRecord(proc) && typeof proc.exit === 'function')
                Reflect.apply(proc.exit, proc, [code]);
            });
          }
        }
      })();
    },
  };

  const runFn = createRunFunction(deps, controller, snapshotManager, builtinsTarget);
  const assertNamespace = assertRegistry.createNamespace();
  const snapshotNamespace = snapshotManager.createNamespace();

  Object.defineProperties(test, {
    name: { value: 'test', writable: false, enumerable: false, configurable: true },
    skip: { value: testSkip, writable: true, enumerable: true, configurable: true },
    todo: { value: testTodo, writable: true, enumerable: true, configurable: true },
    only: { value: testOnly, writable: true, enumerable: true, configurable: true },
    expectFailure: {
      value: testExpectFailure,
      writable: true,
      enumerable: true,
      configurable: true,
    },
    getTestContext: { value: getTestContext, writable: true, enumerable: true, configurable: true },
    after: { value: after, writable: true, enumerable: true, configurable: true },
    afterEach: { value: afterEach, writable: true, enumerable: true, configurable: true },
    before: { value: before, writable: true, enumerable: true, configurable: true },
    beforeEach: { value: beforeEach, writable: true, enumerable: true, configurable: true },
    describe: { value: suite, writable: true, enumerable: true, configurable: true },
    it: { value: test, writable: true, enumerable: true, configurable: true },
    run: { value: runFn, writable: true, enumerable: true, configurable: true },
    suite: { value: suite, writable: true, enumerable: true, configurable: true },
    test: { value: test, writable: true, enumerable: true, configurable: true },
    mock: {
      get() {
        syncMockTrackerModuleApi(rootMock, deps);
        return rootMock;
      },
      enumerable: true,
      configurable: true,
    },
    snapshot: {
      get() {
        return snapshotNamespace;
      },
      enumerable: true,
      configurable: true,
    },
    assert: {
      get() {
        return assertNamespace;
      },
      enumerable: true,
      configurable: true,
    },
  });

  return controller;
}
