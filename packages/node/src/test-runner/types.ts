import type { TestRunnerBuiltinsDeps } from '../builtins/test-runner';

export type TestFailureType =
  | 'testCodeFailure'
  | 'expectedFailure'
  | 'hookFailed'
  | 'subtestsFailed'
  | 'cancelledByParent'
  | 'testAborted'
  | 'testTimeoutFailure'
  | 'callbackAndPromisePresent'
  | 'multipleCallbackInvocations'
  | 'parentAlreadyFinished'
  | 'uncaughtException'
  | 'unhandledRejection';

export interface TestFailureError extends Error {
  code: 'ERR_TEST_FAILURE';
  failureType: TestFailureType;
  cause: unknown;
}

export interface CodedError extends Error {
  code: string;
}

export interface SourceLocation {
  file?: string;
  line?: number;
  column?: number;
}

export interface TestSummaryCounts {
  tests: number;
  suites: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  todo: number;
  topLevel: number;
}

export interface TestEnqueueDequeueData extends SourceLocation {
  nesting: number;
  name: string;
  type: 'test' | 'suite';
}

export interface TestStartData extends SourceLocation {
  nesting: number;
  name: string;
}

export interface TestResultDetails {
  duration_ms: number;
  type?: 'test' | 'suite';
  passed?: boolean;
  error?: Error;
}

export interface TestOutcomeData extends SourceLocation {
  name: string;
  nesting: number;
  testNumber: number;
  details: TestResultDetails;
  skip?: string | boolean;
  todo?: string | boolean;
  expectFailure?: unknown;
}

export interface TestPlanData extends SourceLocation {
  nesting: number;
  count: number;
}

export interface TestDiagnosticData extends SourceLocation {
  nesting: number;
  message: string;
  level?: 'info' | 'warn' | 'error';
}

export interface TestStdioData {
  file: string;
  line?: number;
  column?: number;
  message: string;
}

export interface TestSummaryData {
  success: boolean;
  counts: TestSummaryCounts;
  duration_ms: number;
  file?: string;
}

export interface CoverageLineEntry {
  line: number;
  count: number;
}

export interface CoverageBranchEntry {
  line: number;
  count: number;
}

export interface CoverageFunctionEntry {
  name: string;
  line: number;
  count: number;
}

export interface CoverageFileSummary {
  path: string;
  totalLineCount: number;
  totalBranchCount: number;
  totalFunctionCount: number;
  coveredLineCount: number;
  coveredBranchCount: number;
  coveredFunctionCount: number;
  coveredLinePercent: number;
  coveredBranchPercent: number;
  coveredFunctionPercent: number;
  functions: CoverageFunctionEntry[];
  branches: CoverageBranchEntry[];
  lines: CoverageLineEntry[];
}

export interface TestCoverageData {
  nesting: number;
  summary: {
    workingDirectory: string;
    files: CoverageFileSummary[];
    totals?: Record<string, number>;
  };
}

export type TestsStreamEvent =
  | { type: 'test:enqueue'; data: TestEnqueueDequeueData }
  | { type: 'test:dequeue'; data: TestEnqueueDequeueData }
  | { type: 'test:start'; data: TestStartData }
  | { type: 'test:pass'; data: TestOutcomeData }
  | { type: 'test:fail'; data: TestOutcomeData }
  | { type: 'test:complete'; data: TestOutcomeData }
  | { type: 'test:plan'; data: TestPlanData }
  | { type: 'test:diagnostic'; data: TestDiagnosticData }
  | { type: 'test:stdout'; data: TestStdioData }
  | { type: 'test:stderr'; data: TestStdioData }
  | { type: 'test:coverage'; data: TestCoverageData }
  | { type: 'test:summary'; data: TestSummaryData }
  | { type: 'test:watch:drained'; data: undefined };

export type EventSink = (event: TestsStreamEvent) => void;

export interface TestOptions {
  name?: string;
  fn?: unknown;
  concurrency?: number | boolean;
  only?: boolean;
  signal?: AbortSignal;
  skip?: boolean | string;
  timeout?: number;
  todo?: boolean | string;
  plan?: number;
  expectFailure?: unknown;
}

export interface HookOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface WaitForOptions {
  interval?: number;
  timeout?: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' &&
      value !== null &&
      'then' in value &&
      typeof value.then === 'function') ||
    (typeof value === 'function' && 'then' in value && typeof value.then === 'function')
  );
}

export function formatSummaryDiagnosticMessages(
  counts: TestSummaryCounts,
  durationMs: number,
): string[] {
  return [
    `tests ${counts.tests}`,
    `suites ${counts.suites}`,
    `pass ${counts.pass}`,
    `fail ${counts.fail}`,
    `cancelled ${counts.cancelled}`,
    `skipped ${counts.skipped}`,
    `todo ${counts.todo}`,
    `duration_ms ${durationMs}`,
  ];
}

export function describeReceivedValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'function') {
    return `function ${value.name || ''}`.trim();
  }
  if (typeof value === 'object') {
    if (Array.isArray(value)) return 'an instance of Array';
    const ctorName = value.constructor?.name;
    return ctorName ? `an instance of ${ctorName}` : 'Object';
  }
  if (typeof value === 'string') {
    const truncated = value.length > 26 ? `${value.slice(0, 23)}...` : value;
    return `type string ('${truncated.replace(/'/g, "\\'")}')`;
  }
  return `type ${typeof value} (${String(value)})`;
}

function formatExpectedTypeDescription(expected: string): string {
  if (
    expected.startsWith('of type ') ||
    expected.startsWith('one of ') ||
    expected.startsWith('an ') ||
    expected.startsWith('a ')
  ) {
    return expected;
  }
  const lower = expected.toLowerCase();
  if (
    lower === 'string' ||
    lower === 'number' ||
    lower === 'boolean' ||
    lower === 'function' ||
    lower === 'object' ||
    lower === 'symbol' ||
    lower === 'bigint' ||
    lower === 'undefined'
  ) {
    return `of type ${lower}`;
  }
  if (expected === 'AbortSignal') return 'an instance of AbortSignal';
  if (expected === 'boolean or number') return 'one of type boolean or number';
  if (expected === 'non-negative integer') return 'a non-negative integer';
  return expected;
}

export function createInvalidArgType(name: string, expected: string, actual: unknown): CodedError {
  const kind = name.includes('.') ? 'property' : 'argument';
  const err = new TypeError(
    `The "${name}" ${kind} must be ${formatExpectedTypeDescription(expected)}. Received ${describeReceivedValue(actual)}`,
  );
  return Object.assign(err, { code: 'ERR_INVALID_ARG_TYPE' });
}

export function createInvalidArgValue(
  name: string,
  value: unknown,
  reason = 'is invalid',
): CodedError {
  let rendered: string;
  if (typeof value === 'string') rendered = `'${value.replace(/'/g, "\\'")}'`;
  else if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0 &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    rendered = '{}';
  } else {
    try {
      rendered = String(value);
    } catch {
      rendered = Object.prototype.toString.call(value);
    }
  }
  const kind = name.includes('.') ? 'property' : 'argument';
  const err = new TypeError(`The ${kind} '${name}' ${reason}. Received ${rendered}`);
  return Object.assign(err, { code: 'ERR_INVALID_ARG_VALUE' });
}

export function createOutOfRange(name: string, range: string, value: unknown): CodedError {
  const err = new RangeError(
    `The value of "${name}" is out of range. It must be ${range}. Received ${String(value)}`,
  );
  return Object.assign(err, { code: 'ERR_OUT_OF_RANGE' });
}

export function createInvalidState(message: string): CodedError {
  const full = message.startsWith('Invalid state: ') ? message : `Invalid state: ${message}`;
  const err = new Error(full);
  return Object.assign(err, { code: 'ERR_INVALID_STATE' });
}

export function isTestFailureError(value: unknown): value is TestFailureError {
  return (
    value instanceof Error &&
    'code' in value &&
    value.code === 'ERR_TEST_FAILURE' &&
    'failureType' in value &&
    typeof value.failureType === 'string'
  );
}

export function createTestFailureError(
  cause: unknown,
  failureType: TestFailureType,
  forceWrap = false,
): TestFailureError {
  if (!forceWrap && isTestFailureError(cause)) {
    return cause;
  }
  const message =
    cause instanceof Error
      ? cause.message
      : isRecord(cause) && typeof cause.message === 'string'
        ? cause.message
        : typeof cause === 'string'
          ? cause
          : String(cause);
  const err = new Error(message);
  if (cause instanceof Error && cause.stack) {
    err.stack = cause.stack;
  }
  return Object.assign(err, {
    code: 'ERR_TEST_FAILURE' as const,
    failureType,
    cause,
  });
}

export function inspectWithDeps(
  deps: TestRunnerBuiltinsDeps,
  value: unknown,
  options?: Record<string, unknown>,
): string {
  const inspectFn = deps.util.inspect;
  if (typeof inspectFn === 'function') {
    const out = inspectFn(value, options);
    if (typeof out === 'string') return out;
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function getProcessExecArgv(deps: TestRunnerBuiltinsDeps): string[] {
  if (!isRecord(deps.process)) return [];
  const raw = deps.process.execArgv;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

export function getProcessArgv(deps: TestRunnerBuiltinsDeps): string[] {
  if (!isRecord(deps.process)) return [];
  const raw = deps.process.argv;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

export function setProcessExitCode(deps: TestRunnerBuiltinsDeps, code: number): void {
  if (isRecord(deps.process)) {
    deps.process.exitCode = code;
  }
}

export function writeProcessStdout(deps: TestRunnerBuiltinsDeps, chunk: string): void {
  if (!isRecord(deps.process)) return;
  const stdout = deps.process.stdout;
  if (isRecord(stdout) && typeof stdout.write === 'function') {
    stdout.write.call(stdout, chunk);
  }
}

export function isProcessStdoutTTY(deps: TestRunnerBuiltinsDeps): boolean {
  if (!isRecord(deps.process)) return false;
  const stdout = deps.process.stdout;
  return isRecord(stdout) && stdout.isTTY === true;
}

function isVirtualEvalPath(filePath: string): boolean {
  const slash = filePath.lastIndexOf('/');
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  return (
    base === '[worker eval]' ||
    base === '[test-runner].cjs' ||
    /^\[eval\d*\](?:\.[mc]?[jt]s)?$/.test(base)
  );
}

function isGuestLineUnwrapped(rawFile: string): boolean {
  const errCtor = Error as unknown as {
    prepareStackTrace?: (err: Error, stack: ReadonlyArray<Record<string, unknown>>) => unknown;
  };
  const prepare = errCtor.prepareStackTrace;
  if (typeof prepare !== 'function') return false;
  try {
    const probe = (name: string): unknown =>
      prepare(new Error(''), [
        {
          getFileName: () => name,
          getScriptNameOrSourceURL: () => name,
          getLineNumber: () => 0,
          getColumnNumber: () => 1,
          toString: () => `${name}:0:1`,
        },
      ]);
    const out = probe(rawFile);
    if (typeof out !== 'string' || out === `Error\n    at ${rawFile}:0:1`) return false;
    // Distinguish the async-context script-map rewriter from an arbitrary user
    // prepareStackTrace by checking that an unregistered frame passes through.
    const unregistered = 'guest:/__unregistered_probe__.cjs';
    return probe(unregistered) === `Error\n    at ${unregistered}:0:1`;
  } catch {
    return false;
  }
}

export function extractCallerLocation(fallbackFile?: string): SourceLocation {
  const errCtor = Error as unknown as { stackTraceLimit?: number };
  const prevLimit = errCtor.stackTraceLimit;
  const raisedLimit = typeof prevLimit === 'number' && prevLimit < 25;
  let stack: unknown;
  try {
    if (raisedLimit) errCtor.stackTraceLimit = 25;
    stack = new Error().stack;
  } catch {
    stack = undefined;
  } finally {
    if (raisedLimit) errCtor.stackTraceLimit = prevLimit;
  }
  if (typeof stack === 'string') {
    const lines = stack.split('\n').slice(1);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      const match =
        /\(([^()]+):(\d+):(\d+)\)$/.exec(trimmed) ?? /at\s+([^\s()]+):(\d+):(\d+)$/.exec(trimmed);
      if (!match) continue;
      let file = match[1];
      let line = Number.parseInt(match[2], 10);
      const column = Number.parseInt(match[3], 10);
      if (file.startsWith('guest:')) {
        let decoded: string;
        try {
          decoded = decodeURI(file.slice(6));
        } catch {
          continue;
        }
        if (!decoded.startsWith('/') || isVirtualEvalPath(decoded)) continue;
        if (!isGuestLineUnwrapped(file)) line = Math.max(1, line - 2);
        return { file: decoded, line, column };
      }
      if (file.startsWith('http://') || file.startsWith('https://')) {
        const encIdx = file.indexOf('file%3A%2F%2F');
        if (encIdx < 0) continue;
        try {
          const decoded = decodeURIComponent(file.slice(encIdx));
          const parsed = decodeURIComponent(new URL(decoded).pathname);
          if (!parsed.startsWith('/') || isVirtualEvalPath(parsed)) continue;
          return { file: parsed, line, column };
        } catch {
          continue;
        }
      }
      if (
        trimmed.includes('/test-runner/') ||
        trimmed.includes('/builtins/test-runner') ||
        trimmed.includes('/process.js') ||
        trimmed.includes('/runtime.js') ||
        trimmed.includes('node:internal/') ||
        trimmed.includes('/node_modules/') ||
        trimmed.includes('.unit.test.')
      ) {
        continue;
      }
      if (file.startsWith('[eval]') || file.startsWith('evalmachine') || file.startsWith('blob:')) {
        continue;
      }
      if (file.startsWith('file://')) {
        try {
          file = decodeURIComponent(new URL(file).pathname);
        } catch {
          continue;
        }
      }
      if (!file.startsWith('/') || isVirtualEvalPath(file)) continue;
      return { file, line, column };
    }
  }
  if (fallbackFile) {
    return { file: fallbackFile, line: 1, column: 1 };
  }
  return {};
}
