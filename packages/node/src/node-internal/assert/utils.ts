// Browser-safe `internal/assert/utils` implementing Node.js v22.18.0 `innerOk`
// including guest call-site AST expression extraction via V8 CallSites + acorn.
// Retained/adapted under the Node.js MIT license (vendor/node-v22.18.0/LICENSE).

import { type Node as AcornNode, Parser } from 'acorn';
import AssertionError from 'internal/assert/assertion_error';
import { fileURLToPath } from '../../file-url';
import { BuiltinModule } from '../bootstrap/realm';
import { isErrorStackTraceLimitWritable } from '../errors';
import { activeProcess } from '../process-ref';
import { isError } from '../util';

interface CallSiteLike {
  getFileName(): string | null | undefined;
  getScriptNameOrSourceURL?(): string | null | undefined;
  getLineNumber(): number | null;
  getColumnNumber(): number | null;
  isEval?(): boolean;
  getFunction?(): ((...args: unknown[]) => unknown) | undefined;
  toString?(): string;
}

interface CapturedLocation {
  rawFileName: string;
  oneBasedLine: number;
  oneBasedColumn: number;
  lineAlreadyUnwrapped: boolean;
  hasSourceMap: boolean;
}

interface EsmLineEdit {
  start: number;
  end: number;
  replacedLen: number;
}

// `src/loader.ts` allocates `globalThis["__guestModules_<32hex>"]` (61 chars).
const LOADER_BRIDGE_EXPRESSION_LENGTH = 61;

const escapeSequencesRegExp = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
const meta = [
  '\\u0000',
  '\\u0001',
  '\\u0002',
  '\\u0003',
  '\\u0004',
  '\\u0005',
  '\\u0006',
  '\\u0007',
  '\\b',
  '',
  '',
  '\\u000b',
  '\\f',
  '',
  '\\u000e',
  '\\u000f',
  '\\u0010',
  '\\u0011',
  '\\u0012',
  '\\u0013',
  '\\u0014',
  '\\u0015',
  '\\u0016',
  '\\u0017',
  '\\u0018',
  '\\u0019',
  '\\u001a',
  '\\u001b',
  '\\u001c',
  '\\u001d',
  '\\u001e',
  '\\u001f',
];

const escapeFn = (str: string): string => meta[str.charCodeAt(0)] ?? str;

function isAcornNodeRecord(value: unknown): value is AcornNode & Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  return (
    typeof Reflect.get(value, 'type') === 'string' &&
    typeof Reflect.get(value, 'start') === 'number' &&
    typeof Reflect.get(value, 'end') === 'number'
  );
}

function adjustEsmColumnOffset(
  source: string,
  lineStartOffset: number,
  lineEndOffset: number,
  columnOffset: number,
  rawFileName: string,
): number {
  const lastSlash = rawFileName.lastIndexOf('/');
  if (lastSlash === -1) return columnOffset;
  const baseDir = rawFileName.slice(0, lastSlash + 1);
  let selfIdentity: string;
  try {
    selfIdentity = decodeURIComponent(rawFileName.slice(lastSlash + 1));
  } catch {
    return columnOffset;
  }
  if (!selfIdentity.startsWith('file://')) return columnOffset;

  let ast: AcornNode;
  try {
    ast = Parser.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch {
    return columnOffset;
  }

  const edits: EsmLineEdit[] = [];
  const selfIdentityLiteralLen = JSON.stringify(selfIdentity).length;

  function resolveStaticSpecifierLength(specifier: string): number | undefined {
    let dependency: string | undefined;
    if (specifier.startsWith('node:') || BuiltinModule.exists(specifier)) {
      dependency = specifier.startsWith('node:') ? specifier : `node:${specifier}`;
    } else if (
      specifier.startsWith('.') ||
      specifier.startsWith('/') ||
      specifier.startsWith('file:')
    ) {
      try {
        dependency = new URL(specifier, selfIdentity).href;
      } catch {
        return undefined;
      }
    }
    if (!dependency) return undefined;
    return JSON.stringify(`${baseDir}${encodeURIComponent(dependency)}`).length;
  }

  function collect(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (!isAcornNodeRecord(value)) return;
    if (value.end < lineStartOffset || value.start > lineEndOffset) return;

    if (
      (value.type === 'ImportDeclaration' ||
        value.type === 'ExportNamedDeclaration' ||
        value.type === 'ExportAllDeclaration') &&
      isAcornNodeRecord(value.source) &&
      typeof value.source.value === 'string' &&
      value.source.start >= lineStartOffset &&
      value.source.end <= lineEndOffset
    ) {
      const replacedLen = resolveStaticSpecifierLength(value.source.value);
      if (replacedLen !== undefined) {
        edits.push({
          start: value.source.start - lineStartOffset,
          end: value.source.end - lineStartOffset,
          replacedLen,
        });
      }
    } else if (
      value.type === 'ImportExpression' &&
      value.start >= lineStartOffset &&
      value.start + 6 <= lineEndOffset
    ) {
      edits.push({
        start: value.start - lineStartOffset,
        end: value.start + 6 - lineStartOffset,
        replacedLen: LOADER_BRIDGE_EXPRESSION_LENGTH + 18 + selfIdentityLiteralLen + 1,
      });
    } else if (
      value.type === 'MetaProperty' &&
      value.start >= lineStartOffset &&
      value.end <= lineEndOffset
    ) {
      edits.push({
        start: value.start - lineStartOffset,
        end: value.end - lineStartOffset,
        replacedLen: LOADER_BRIDGE_EXPRESSION_LENGTH + 6 + selfIdentityLiteralLen + 1,
      });
    }

    for (const [key, child] of Object.entries(value)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') {
        continue;
      }
      collect(child);
    }
  }

  collect(ast);
  if (edits.length === 0) return columnOffset;
  edits.sort((a, b) => a.start - b.start);

  let shift = 0;
  for (const edit of edits) {
    const rewrittenStart = edit.start + shift;
    const rewrittenEnd = rewrittenStart + edit.replacedLen;
    if (columnOffset <= rewrittenStart) break;
    if (columnOffset < rewrittenEnd) return edit.start;
    shift += edit.replacedLen - (edit.end - edit.start);
  }
  return Math.max(0, columnOffset - shift);
}

function resolveGuestLocation(
  rawFileName: string,
  oneBasedLine: number,
  lineAlreadyUnwrapped: boolean,
): { guestPath: string; zeroBasedLine: number; isPublishedEsm: boolean } | undefined {
  if (rawFileName.startsWith('guest:')) {
    // `src/loader.ts` compiles CJS with `new Function(...)` (2-line header) and `//# sourceURL=guest:<encoded>`.
    return {
      guestPath: decodeURI(rawFileName.slice('guest:'.length)),
      zeroBasedLine: lineAlreadyUnwrapped ? oneBasedLine - 1 : oneBasedLine - 3,
      isPublishedEsm: false,
    };
  }
  if (rawFileName.startsWith('file://')) {
    return {
      guestPath: fileURLToPath(rawFileName),
      zeroBasedLine: oneBasedLine - 1,
      isPublishedEsm: false,
    };
  }
  const encodedFileIdx = rawFileName.indexOf('file%3A%2F%2F');
  if (encodedFileIdx !== -1) {
    const decoded = decodeURIComponent(rawFileName.slice(encodedFileIdx));
    return {
      guestPath: fileURLToPath(decoded),
      zeroBasedLine: oneBasedLine - 1,
      isPublishedEsm: true,
    };
  }
  if (rawFileName.startsWith('/')) {
    return {
      guestPath: rawFileName,
      zeroBasedLine: oneBasedLine - 1,
      isPublishedEsm: false,
    };
  }
  return undefined;
}

const errorCache = new Map<string, string | undefined>();

function mapFrameWithPrepare(
  savedPrepare: (err: Error, stack: CallSiteLike[]) => unknown,
  rawFileName: string,
  rawLine: number,
  rawColumn: number,
):
  | { line: number; column: number; lineAlreadyUnwrapped: boolean; hasSourceMap: boolean }
  | 'generated'
  | undefined {
  try {
    const zeroProbe: CallSiteLike = {
      getFileName: () => rawFileName,
      getScriptNameOrSourceURL: () => rawFileName,
      getLineNumber: () => 0,
      getColumnNumber: () => 1,
      toString: () => `${rawFileName}:0:1`,
    };
    const zeroFormatted = savedPrepare(new Error(''), [zeroProbe]);
    if (typeof zeroFormatted !== 'string') return undefined;
    const hasSourceMap = zeroFormatted === 'Error';
    const lineAlreadyUnwrapped =
      hasSourceMap || zeroFormatted !== `Error\n    at ${rawFileName}:0:1`;

    const siteProbe: CallSiteLike = {
      getFileName: () => rawFileName,
      getScriptNameOrSourceURL: () => rawFileName,
      getLineNumber: () => rawLine,
      getColumnNumber: () => rawColumn,
      toString: () => `${rawFileName}:${rawLine}:${rawColumn}`,
    };
    const formatted = savedPrepare(new Error(''), [siteProbe]);
    if (formatted === 'Error') return 'generated';
    const prefix = `Error\n    at ${rawFileName}:`;
    if (typeof formatted === 'string' && formatted.startsWith(prefix)) {
      const rest = formatted.slice(prefix.length);
      const colonIdx = rest.indexOf(':');
      if (colonIdx > 0) {
        const mappedLine = Number(rest.slice(0, colonIdx));
        const mappedColumn = Number(rest.slice(colonIdx + 1));
        if (Number.isInteger(mappedLine) && Number.isInteger(mappedColumn)) {
          return {
            line: mappedLine,
            column: mappedColumn,
            lineAlreadyUnwrapped,
            hasSourceMap,
          };
        }
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const fnToString = Function.prototype.toString;
const memberAccessTokens = new Set(['.', '?.', '[', ']']);
const memberNameTokens = new Set(['name', 'string', 'num']);

interface TokInfo {
  start: number;
  label: string;
}

/** v24 `getFirstExpression`: single-line token scan around startColumn (may be incomplete JS). */
function getFirstExpression(code: string, startColumn: number): string | undefined {
  let lastToken: TokInfo | undefined;
  let firstMember: TokInfo | undefined;
  let terminatingCol: number | undefined;
  let parenLvl = 0;
  try {
    for (const tok of Parser.tokenizer(code, { ecmaVersion: 'latest' })) {
      const label = tok.type.label;
      if (tok.start < startColumn) {
        if (label === ';') {
          firstMember = undefined;
          continue;
        }
        if (memberAccessTokens.has(label) && lastToken?.label === 'name') {
          firstMember ??= lastToken;
        } else if (!memberAccessTokens.has(label) && !memberNameTokens.has(label)) {
          firstMember = undefined;
        }
        lastToken = { start: tok.start, label };
        continue;
      }
      if (label === '(') {
        parenLvl++;
      } else if (label === ')') {
        parenLvl--;
        if (parenLvl === 0) {
          terminatingCol = tok.start + 1;
          break;
        }
      } else if (label === ';') {
        terminatingCol = tok.start;
        break;
      }
    }
  } catch {
    // Unterminated literals on a partial multiline call (e.g. ok(`\n); take to EOL.
  }
  const start = firstMember?.start ?? startColumn;
  if (start < 0 || start >= code.length) return undefined;
  const out = code.slice(start, terminatingCol);
  return out.length > 0 ? out : undefined;
}

function captureFrames(fn: (...args: never[]) => unknown):
  | {
      frames: CallSiteLike[];
      savedPrepare: ((err: Error, stack: CallSiteLike[]) => unknown) | undefined;
    }
  | undefined {
  // Invariant: V8's `Error` hosts optional `stackTraceLimit`/`prepareStackTrace`/`captureStackTrace`.
  const ErrCtor = Error as ErrorConstructor & {
    stackTraceLimit?: number;
    prepareStackTrace?: (err: Error, stack: CallSiteLike[]) => unknown;
    captureStackTrace?: (target: object, ctor?: (...args: never[]) => unknown) => void;
  };
  if (typeof ErrCtor.captureStackTrace !== 'function') return undefined;

  const limitWritable = isErrorStackTraceLimitWritable();
  const savedLimit = ErrCtor.stackTraceLimit;
  const hadPrepare = Object.prototype.hasOwnProperty.call(ErrCtor, 'prepareStackTrace');
  const savedPrepare = ErrCtor.prepareStackTrace;

  let frames: CallSiteLike[] | undefined;
  try {
    if (limitWritable) ErrCtor.stackTraceLimit = 10;
    ErrCtor.prepareStackTrace = (_err, stack) => stack;
    const holder: { stack?: unknown } = {};
    ErrCtor.captureStackTrace(holder, fn);
    if (Array.isArray(holder.stack) && holder.stack.length > 0) {
      // Invariant: prepareStackTrace above returns V8's CallSite array directly.
      frames = holder.stack as CallSiteLike[];
    }
  } catch {
    return undefined;
  } finally {
    if (hadPrepare) ErrCtor.prepareStackTrace = savedPrepare;
    else Reflect.deleteProperty(ErrCtor, 'prepareStackTrace');
    if (limitWritable) ErrCtor.stackTraceLimit = savedLimit;
  }

  return frames
    ? { frames, savedPrepare: typeof savedPrepare === 'function' ? savedPrepare : undefined }
    : undefined;
}

function readGuestSource(guestPath: string): string | undefined {
  const fsCandidate: unknown = activeProcess().getBuiltinModule?.('fs');
  const readFileSync =
    typeof fsCandidate === 'object' && fsCandidate !== null && 'readFileSync' in fsCandidate
      ? fsCandidate.readFileSync
      : undefined;
  if (typeof readFileSync !== 'function') return undefined;
  return String(Reflect.apply(readFileSync, fsCandidate, [guestPath, 'utf8'])).replace(
    /^#![^\n]*/,
    '',
  );
}

function extractLine(
  source: string,
  zeroBasedLine: number,
  oneBasedColumn: number,
  isPublishedEsm: boolean,
  hasSourceMap: boolean,
  rawFileName: string,
): { line: string; col: number } | undefined {
  const lines = source.split('\n');
  if (zeroBasedLine < 0 || zeroBasedLine >= lines.length) return undefined;
  let col = Math.max(0, oneBasedColumn - 1);
  if (isPublishedEsm && !hasSourceMap) {
    let lineStartOffset = 0;
    for (let i = 0; i < zeroBasedLine; i++) lineStartOffset += lines[i].length + 1;
    col = adjustEsmColumnOffset(
      source,
      lineStartOffset,
      lineStartOffset + lines[zeroBasedLine].length,
      col,
      rawFileName,
    );
  }
  return { line: lines[zeroBasedLine].replace(/\r$/, ''), col };
}

function resolveNamedFrame(
  call: CallSiteLike,
  rawFileName: string,
  rawLine: number,
  rawColumn: number,
  savedPrepare: ((err: Error, stack: CallSiteLike[]) => unknown) | undefined,
): CapturedLocation | 'generated' {
  void call;
  if (savedPrepare) {
    const mapped = mapFrameWithPrepare(savedPrepare, rawFileName, rawLine, rawColumn);
    if (mapped === 'generated') return 'generated';
    if (mapped) {
      return {
        rawFileName,
        oneBasedLine: mapped.line,
        oneBasedColumn: mapped.column,
        lineAlreadyUnwrapped: mapped.lineAlreadyUnwrapped,
        hasSourceMap: mapped.hasSourceMap,
      };
    }
  }
  return {
    rawFileName,
    oneBasedLine: rawLine,
    oneBasedColumn: rawColumn,
    lineAlreadyUnwrapped: false,
    hasSourceMap: false,
  };
}

// Best-effort recovery for direct `eval('literal')` when JS cannot reach
// compiled-script text the way Node's internalBinding('errors') can.
function tryExtractEvalLiteral(
  outerSource: string,
  outerZeroLine: number,
  outerCol: number,
): string | undefined {
  const lines = outerSource.split('\n');
  if (outerZeroLine < 0 || outerZeroLine >= lines.length) return undefined;
  let offset = 0;
  for (let i = 0; i < outerZeroLine; i++) offset += lines[i].length + 1;
  offset += outerCol;
  let best: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  try {
    for (const tok of Parser.tokenizer(lines[outerZeroLine], { ecmaVersion: 'latest' })) {
      if (tok.type.label !== 'name' || lines[outerZeroLine].slice(tok.start, tok.end) !== 'eval')
        continue;
      try {
        let expr = Parser.parseExpressionAt(outerSource, offset - outerCol + tok.start, {
          ecmaVersion: 'latest',
        }) as unknown as Record<string, unknown>;
        if (
          expr.type === 'SequenceExpression' &&
          Array.isArray(expr.expressions) &&
          expr.expressions.length > 0
        ) {
          expr = expr.expressions[0] as Record<string, unknown>;
        }
        if (expr.type !== 'CallExpression') continue;
        const callee = expr.callee as Record<string, unknown> | undefined;
        if (callee?.type !== 'Identifier' || callee.name !== 'eval') continue;
        const args = expr.arguments as Array<Record<string, unknown>> | undefined;
        if (!Array.isArray(args) || args.length < 1) continue;
        const first = args[0];
        let val: string | undefined;
        if (first.type === 'Literal' && typeof first.value === 'string') val = first.value;
        else if (
          first.type === 'TemplateLiteral' &&
          Array.isArray(first.expressions) &&
          first.expressions.length === 0
        ) {
          const quasis = first.quasis as Array<{ value?: { cooked?: unknown } }>;
          const cooked = quasis?.[0]?.value?.cooked;
          if (typeof cooked === 'string') val = cooked;
        }
        const dist = Math.abs(tok.start - outerCol);
        if (val !== undefined && dist < bestDist) {
          bestDist = dist;
          best = val;
        }
      } catch {
        // Keep scanning.
      }
    }
  } catch {
    // Ignore tokenization errors.
  }
  return best;
}

function getErrMessage(
  message: string | undefined,
  fn: (...args: never[]) => unknown,
): string | undefined {
  const captured = captureFrames(fn);
  if (!captured) return message;
  const { frames, savedPrepare } = captured;

  let sourceInfo: { line: string; col: number } | undefined;
  let identifier: string | undefined;

  for (let fi = 0; fi < frames.length; fi++) {
    const call = frames[fi];
    const rawFileName = call.getFileName() || call.getScriptNameOrSourceURL?.();
    const rawLine = call.getLineNumber();
    const rawColumn = call.getColumnNumber();
    if (rawLine === null || rawColumn === null) return undefined;

    if (!rawFileName) {
      if (!call.isEval?.()) return undefined;
      // Sloppy `new Function(...)` bodies expose `getFunction()`.
      try {
        const gf = call.getFunction?.();
        if (typeof gf === 'function') {
          const text = Reflect.apply(fnToString, gf, []) as string;
          const lines = text.split('\n');
          if (text.startsWith('function anonymous(') && rawLine >= 1 && rawLine <= lines.length) {
            sourceInfo = {
              line: lines[rawLine - 1].replace(/\r$/, ''),
              col: Math.max(0, rawColumn - 1),
            };
          }
        }
      } catch {
        // Ignore.
      }
      if (!sourceInfo) {
        // Walk up to the first named/non-null caller (the eval invocation site).
        for (let oi = fi + 1; oi < frames.length; oi++) {
          const oc = frames[oi];
          const oname = oc.getFileName() || oc.getScriptNameOrSourceURL?.();
          const oline = oc.getLineNumber();
          const ocol = oc.getColumnNumber();
          if (!oname || oline === null || ocol === null) continue;
          try {
            const loc = resolveNamedFrame(oc, oname, oline, ocol, savedPrepare);
            if (loc === 'generated') continue;
            const res = resolveGuestLocation(
              loc.rawFileName,
              loc.oneBasedLine,
              loc.lineAlreadyUnwrapped,
            );
            if (!res) break;
            const src = readGuestSource(res.guestPath);
            if (src === undefined) break;
            const oloc = extractLine(
              src,
              res.zeroBasedLine,
              loc.oneBasedColumn,
              res.isPublishedEsm,
              loc.hasSourceMap,
              loc.rawFileName,
            );
            if (!oloc) break;
            const evalSrc = tryExtractEvalLiteral(src, res.zeroBasedLine, oloc.col);
            if (evalSrc !== undefined) {
              const elines = evalSrc.split('\n');
              if (rawLine >= 1 && rawLine <= elines.length) {
                sourceInfo = {
                  line: elines[rawLine - 1].replace(/\r$/, ''),
                  col: Math.max(0, rawColumn - 1),
                };
              }
            }
          } catch {
            // Ignore.
          }
          break;
        }
      }
      break;
    }

    const loc = resolveNamedFrame(call, rawFileName, rawLine, rawColumn, savedPrepare);
    if (loc === 'generated') continue;
    if (loc.rawFileName.startsWith('node:') && BuiltinModule.exists(loc.rawFileName.slice(5))) {
      if (
        loc.rawFileName === 'node:test' ||
        loc.rawFileName === 'node:assert' ||
        loc.rawFileName === 'node:assert/strict'
      ) {
        continue;
      }
      return undefined;
    }
    identifier = `${loc.rawFileName}:${loc.oneBasedLine}:${loc.oneBasedColumn}:${loc.lineAlreadyUnwrapped ? 1 : 0}:${loc.hasSourceMap ? 1 : 0}`;
    if (errorCache.has(identifier)) return errorCache.get(identifier);
    try {
      const resolved = resolveGuestLocation(
        loc.rawFileName,
        loc.oneBasedLine,
        loc.lineAlreadyUnwrapped,
      );
      if (
        !resolved &&
        (loc.rawFileName.startsWith('http://') ||
          loc.rawFileName.startsWith('https://') ||
          loc.rawFileName.startsWith('blob:'))
      ) {
        continue;
      }
      if (resolved && resolved.zeroBasedLine >= 0) {
        const src = readGuestSource(resolved.guestPath);
        if (src !== undefined) {
          sourceInfo = extractLine(
            src,
            resolved.zeroBasedLine,
            loc.oneBasedColumn,
            resolved.isPublishedEsm,
            loc.hasSourceMap,
            loc.rawFileName,
          );
        }
      }
    } catch {
      sourceInfo = undefined;
    }
    break;
  }

  let built: string | undefined;
  if (sourceInfo) {
    const expr = getFirstExpression(sourceInfo.line, sourceInfo.col);
    if (expr) {
      built = `The expression evaluated to a falsy value:\n\n  ${expr.replace(escapeSequencesRegExp, escapeFn)}\n`;
    }
  }
  if (identifier !== undefined) errorCache.set(identifier, built);
  return built;
}

export function innerOk(
  fn: (...args: never[]) => unknown,
  argLen: number,
  value: unknown,
  message?: unknown,
): void {
  if (!value) {
    let generatedMessage = false;
    let resolvedMessage: string | undefined;

    if (argLen === 0) {
      generatedMessage = true;
      resolvedMessage = 'No value argument passed to `assert.ok()`';
    } else if (message == null) {
      generatedMessage = true;
      resolvedMessage = getErrMessage(undefined, fn);
    } else if (isError(message)) {
      throw message;
    } else {
      resolvedMessage = String(message);
    }

    const err = new AssertionError({
      actual: value,
      expected: true,
      message: resolvedMessage,
      operator: '==',
      stackStartFn: fn,
    });
    err.generatedMessage = generatedMessage;
    throw err;
  }
}
