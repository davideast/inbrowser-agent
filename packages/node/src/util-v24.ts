import { SIGNALS_CONSTANTS } from './builtins/os';
import { invalidArgType, invalidArgValue, validateInteger, validateObject } from './node-errors';

const SIGNAL_NAMES = Object.keys(SIGNALS_CONSTANTS);
const VALID_SIGNALS_REASON = `must be one of: ${SIGNAL_NAMES.map((s) => `'${s}'`).join(', ')}`;

export interface CallSiteObject {
  functionName: string;
  scriptId: string;
  scriptName: string;
  lineNumber: number;
  columnNumber: number;
  column: number;
}

interface V8CallSite {
  getFunctionName?(): string | null;
  getScriptId?(): number | string;
  getScriptNameOrSourceURL?(): string | null;
  getFileName?(): string | null;
  getLineNumber?(): number | null;
  getColumnNumber?(): number | null;
}

interface V8ErrorConstructor {
  prepareStackTrace?: (err: Error, stack: V8CallSite[]) => unknown;
  stackTraceLimit?: number;
  captureStackTrace?(target: object, constructorOpt?: unknown): void;
}

/** Converts a POSIX signal name (e.g. `'SIGTERM'`) to its `128 + signo` exit code. */
export function convertProcessSignalToExitCode(signalCode: unknown): number {
  if (typeof signalCode !== 'string' || !Object.hasOwn(SIGNALS_CONSTANTS, signalCode)) {
    throw invalidArgValue('signalCode', signalCode, VALID_SIGNALS_REASON);
  }
  return 128 + SIGNALS_CONSTANTS[signalCode as keyof typeof SIGNALS_CONSTANTS];
}

function validateGetCallSitesOptions(options: unknown): void {
  validateObject(options, 'options');
  if (options.sourceMap !== undefined && typeof options.sourceMap !== 'boolean') {
    throw invalidArgType('options.sourceMap', 'boolean', options.sourceMap);
  }
}

/** Captures up to `frameCount` (1..200, default 10) V8 call-site frames matching Node v24. */
export function getCallSites(frameCount: unknown = 10, options?: unknown): CallSiteObject[] {
  let count: unknown = frameCount;
  if (options === undefined) {
    if (typeof frameCount === 'object') {
      validateGetCallSitesOptions(frameCount);
      count = 10;
    }
  } else {
    validateGetCallSitesOptions(options);
  }
  validateInteger(count, 'frameCount', 1, 200);
  const limit = count as number;

  const ErrorCtor = Error as unknown as V8ErrorConstructor;
  if (typeof ErrorCtor.captureStackTrace !== 'function') {
    return [];
  }
  const prevPrepare = ErrorCtor.prepareStackTrace;
  const prevLimit = ErrorCtor.stackTraceLimit;
  let captured: V8CallSite[] = [];
  try {
    ErrorCtor.stackTraceLimit = limit;
    ErrorCtor.prepareStackTrace = (_err, stack) => {
      captured = stack;
      return stack;
    };
    const holder: { stack?: unknown } = {};
    ErrorCtor.captureStackTrace(holder, getCallSites);
    void holder.stack;
  } finally {
    ErrorCtor.prepareStackTrace = prevPrepare;
    ErrorCtor.stackTraceLimit = prevLimit;
  }

  const frames: CallSiteObject[] = [];
  for (let i = 0; i < captured.length && i < limit; i++) {
    const site = captured[i];
    const columnNumber = site.getColumnNumber?.() ?? 0;
    const rawScriptId = site.getScriptId?.();
    const entry = Object.create(null) as CallSiteObject;
    entry.functionName = site.getFunctionName?.() ?? '';
    entry.scriptId = rawScriptId === undefined ? '' : String(rawScriptId);
    entry.scriptName = site.getScriptNameOrSourceURL?.() ?? site.getFileName?.() ?? '';
    entry.lineNumber = site.getLineNumber?.() ?? 0;
    entry.columnNumber = columnNumber;
    entry.column = columnNumber;
    frames.push(entry);
  }
  return frames;
}
