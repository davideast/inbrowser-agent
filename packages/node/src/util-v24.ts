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
  const hadPrepare = Object.prototype.hasOwnProperty.call(ErrorCtor, 'prepareStackTrace');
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
    if (hadPrepare) ErrorCtor.prepareStackTrace = prevPrepare;
    else Reflect.deleteProperty(ErrorCtor, 'prepareStackTrace');
    ErrorCtor.stackTraceLimit = prevLimit;
  }

  const frames: CallSiteObject[] = [];
  for (let i = 0; i < captured.length && i < limit; i++) {
    const site = captured[i];
    const columnNumber = site.getColumnNumber?.() ?? 0;
    const rawScriptId = site.getScriptId?.();
    let scriptName = site.getScriptNameOrSourceURL?.() ?? site.getFileName?.() ?? '';
    let lineNumber = site.getLineNumber?.() ?? 0;
    if (scriptName.startsWith('guest:')) {
      // CJS guest modules are wrapped via new Function with a 2-line prologue
      // and `//# sourceURL=guest:<encoded path>`; expose plain `__filename` paths.
      try {
        scriptName = decodeURI(scriptName.slice(6));
      } catch {
        scriptName = scriptName.slice(6);
      }
      if (lineNumber > 2) lineNumber -= 2;
    } else if (scriptName.includes('/__modules__/')) {
      const encodedIdx = scriptName.indexOf('file%3A%2F%2F');
      if (encodedIdx !== -1) {
        try {
          scriptName = decodeURIComponent(scriptName.slice(encodedIdx));
        } catch {
          // leave raw on bad encoding
        }
      }
    }
    const entry = Object.create(null) as CallSiteObject;
    entry.functionName = site.getFunctionName?.() ?? '';
    entry.scriptId = rawScriptId === undefined ? '' : String(rawScriptId);
    entry.scriptName = scriptName;
    entry.lineNumber = lineNumber;
    entry.columnNumber = columnNumber;
    entry.column = columnNumber;
    frames.push(entry);
  }
  return frames;
}
