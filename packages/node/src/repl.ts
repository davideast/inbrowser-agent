import type { EventEmitter } from 'events';
import { Parser as AcornParser, parse as acornParse, tokTypes as acornTokTypes } from 'acorn';
import path from 'path-browserify';
import { inspect as fallbackInspect } from 'util/';
import { builtinModules as fallbackBuiltinModules } from './builtin-modules';
import type { DomainInstance, DomainModule } from './domain';
import { invalidArgType, nodeError } from './node-errors';
import { completeReplLine } from './repl-complete';

export const REPL_MODE_SLOPPY = Symbol('repl-sloppy');
export const REPL_MODE_STRICT = Symbol('repl-strict');

const kBufferedCommandSymbol = Symbol('bufferedCommand');

export interface ReplDeps {
  process: EventEmitter;
  fs: Record<string, unknown>;
  cwd: () => string;
  util: Record<string, unknown>;
  events: unknown;
  readline: unknown;
  stream: unknown;
  console: Record<string, unknown>;
  vm: unknown;
  module: unknown;
  getDomainModule: () => DomainModule;
}

export interface ReplCommand {
  help?: string;
  action: (this: ReplServerInstance, text: string) => void;
}

export interface ReplServerInstance extends EventEmitter {
  context: Record<string, unknown>;
  input: EventEmitter;
  output: { write: (chunk: string) => boolean; isTTY?: boolean };
  commands: Record<string, ReplCommand>;
  lines: string[] & { level?: unknown[] };
  editorMode: boolean;
  useColors: boolean;
  useGlobal: boolean;
  ignoreUndefined: boolean;
  replMode: symbol;
  terminal: boolean;
  last: unknown;
  lastError: unknown;
  underscoreAssigned: boolean;
  underscoreErrAssigned: boolean;
  writer: ((obj: unknown) => string) & { options?: Record<string, unknown> };
  eval: (
    code: string,
    context: Record<string, unknown>,
    file: string,
    cb: (err: unknown, result?: unknown) => void,
  ) => void;
  _domain: DomainInstance;
  _initialPrompt: string;
  [kBufferedCommandSymbol]: string;
  setPrompt: (prompt: string) => void;
  getPrompt: () => string;
  prompt: (preserveCursor?: boolean) => void;
  close: () => void;
  write: (data: string, key?: Record<string, unknown>) => void;
  clearBufferedCommand: () => void;
  complete: (line: string, callback: (err: unknown, result?: [string[], string]) => void) => void;
  completer?: (line: string, callback: (err: unknown, result?: [string[], string]) => void) => void;
  defineCommand: (
    keyword: string,
    cmd: ReplCommand | ((this: ReplServerInstance, text: string) => void),
  ) => void;
  displayPrompt: (preserveCursor?: boolean) => void;
  setupHistory: (
    historyConfig: unknown,
    cb: (err: Error | null, repl: ReplServerInstance) => void,
  ) => void;
  resetContext: () => Record<string, unknown>;
  createContext: () => Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isObjectOrFunction(value: unknown): value is Record<string, unknown> {
  return (value !== null && typeof value === 'object') || typeof value === 'function';
}

export interface RecoverableInstance extends SyntaxError {
  err: Error;
}

export interface RecoverableConstructor {
  new (err: Error): RecoverableInstance;
  (this: RecoverableInstance, err: Error): void;
  prototype: RecoverableInstance;
}

function RecoverableImpl(this: unknown, err: Error): RecoverableInstance {
  if (!(this instanceof Recoverable)) {
    return new Recoverable(err);
  }
  this.err = err;
  return this;
}
Object.setPrototypeOf(RecoverableImpl.prototype, SyntaxError.prototype);
Object.setPrototypeOf(RecoverableImpl, SyntaxError);
// Invariant: `RecoverableImpl` constructs instances inheriting from `SyntaxError.prototype`.
export const Recoverable = RecoverableImpl as unknown as RecoverableConstructor;

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    isRecord(value) &&
    typeof value.type === 'string' &&
    typeof value.start === 'number' &&
    typeof value.end === 'number'
  );
}

function createReplLines(): string[] & { level: unknown[] } {
  const arr: string[] = [];
  const level: unknown[] = [];
  return Object.assign(arr, { level });
}

function collectPatternNames(pattern: unknown, out: string[]): void {
  if (!isRecord(pattern)) return;
  const type = pattern.type;
  if (type === 'Identifier' && typeof pattern.name === 'string') {
    out.push(pattern.name);
  } else if (type === 'ObjectPattern' && Array.isArray(pattern.properties)) {
    for (const prop of pattern.properties) {
      if (isRecord(prop)) {
        collectPatternNames(prop.type === 'Property' ? prop.value : prop.argument, out);
      }
    }
  } else if (type === 'ArrayPattern' && Array.isArray(pattern.elements)) {
    for (const el of pattern.elements) {
      collectPatternNames(el, out);
    }
  } else if (type === 'AssignmentPattern') {
    collectPatternNames(pattern.left, out);
  } else if (type === 'RestElement') {
    collectPatternNames(pattern.argument, out);
  }
}

function isObjectLiteralCandidate(src: string): boolean {
  const trimmed = src.trim();
  return trimmed.startsWith('{') && trimmed.endsWith('}');
}

interface RecoverableParserLike {
  type: unknown;
  input: string;
  lastTokStart: number;
  pos: number;
  nextToken(): void;
  raise(pos: number, message: string): never;
}

let recoverableFlag = false;
const RecoverableParser = AcornParser.extend((Base) => {
  // Acorn exposes nextToken/raise/type at runtime but not on public Parser types.
  const BaseCtor = Base as unknown as new (...args: unknown[]) => RecoverableParserLike;
  class RecoverableSubclass extends BaseCtor {
    override nextToken(): void {
      super.nextToken();
      if (this.type === acornTokTypes.eof) recoverableFlag = true;
    }
    override raise(pos: number, message: string): never {
      if (message === 'Unterminated template' || message === 'Unterminated comment') {
        recoverableFlag = true;
      } else if (message === 'Unterminated string constant') {
        const token = this.input.slice(this.lastTokStart, this.pos);
        if (/\\(?:\r\n?|\n|\u2028|\u2029)$/.test(token)) recoverableFlag = true;
      }
      return super.raise(pos, message);
    }
  }
  return RecoverableSubclass as unknown as typeof Base;
});

function isRecoverableError(code: string, allowAwait = false): boolean {
  // Leading `{` may be an incomplete object literal wrapped later by defaultEval.
  if (/^\s*\{/.test(code) && isRecoverableError(`(${code}`, allowAwait)) return true;
  recoverableFlag = false;
  try {
    RecoverableParser.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: allowAwait,
    });
    return false;
  } catch {
    return recoverableFlag;
  } finally {
    recoverableFlag = false;
  }
}

function hasStrictDirective(statements: readonly AstNode[]): boolean {
  for (const st of statements) {
    if (typeof st.directive !== 'string') return false;
    if (st.directive === 'use strict') return true;
  }
  return false;
}

function directivePrologueEnd(statements: readonly AstNode[]): number {
  let end = -1;
  for (const st of statements) {
    if (typeof st.directive === 'string') end = st.end;
    else break;
  }
  return end;
}

interface PreparedReplCode {
  script: string;
  isAsync: boolean;
}

const ASYNC_PREFIX = '(async () => {\n';
const ASYNC_SUFFIX = '\n})()';

/** Parses async-wrapped source and returns the arrow block body iff wrapper bounds are intact. */
function parseAsyncWrapped(rawCode: string): { wrapped: string; block: AstNode } {
  const wrapped = `${ASYNC_PREFIX}${rawCode}${ASYNC_SUFFIX}`;
  const ast: unknown = acornParse(wrapped, { ecmaVersion: 'latest', sourceType: 'script' });
  if (!isAstNode(ast) || !Array.isArray(ast.body) || ast.body.length !== 1)
    throw new SyntaxError('Unexpected token');
  const stmt = ast.body[0];
  if (!isAstNode(stmt) || stmt.type !== 'ExpressionStatement')
    throw new SyntaxError('Unexpected token');
  const call = stmt.expression;
  if (
    !isAstNode(call) ||
    call.type !== 'CallExpression' ||
    !Array.isArray(call.arguments) ||
    call.arguments.length !== 0
  )
    throw new SyntaxError('Unexpected token');
  const arrow = call.callee;
  if (
    !isAstNode(arrow) ||
    arrow.type !== 'ArrowFunctionExpression' ||
    arrow.async !== true ||
    !Array.isArray(arrow.params) ||
    arrow.params.length !== 0
  )
    throw new SyntaxError('Unexpected token');
  const block = arrow.body;
  if (
    !isAstNode(block) ||
    block.type !== 'BlockStatement' ||
    !Array.isArray(block.body) ||
    block.start !== ASYNC_PREFIX.length - 2 ||
    block.end !== ASYNC_PREFIX.length + rawCode.length + 2
  )
    throw new SyntaxError('Unexpected token');
  return { wrapped, block };
}

function isValidWrappedObject(wrappedObj: string): boolean {
  try {
    const { block } = parseAsyncWrapped(wrappedObj);
    const body = Array.isArray(block.body) ? block.body : [];
    return body.length === 1 && isAstNode(body[0]) && body[0].type === 'ExpressionStatement';
  } catch {
    return false;
  }
}

interface TlaAnalysis {
  containsAwait: boolean;
  containsReturn: boolean;
  hoistedVars: Set<string>;
  fnHoists: string[];
  edits: Array<{ start: number; end: number; text: string }>;
}

function analyzeTla(wrapped: string, block: AstNode, strict: boolean): TlaAnalysis {
  const hoistedVars = new Set<string>();
  const fnHoists: string[] = [];
  const edits: Array<{ start: number; end: number; text: string }> = [];
  let containsAwait = false;
  let containsReturn = false;

  const visit = (node: unknown, parent: AstNode | undefined, parentKey: string): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parent, parentKey);
      return;
    }
    if (!isAstNode(node)) return;
    const ty = node.type;
    if (ty === 'FunctionExpression' || ty === 'ArrowFunctionExpression' || ty === 'StaticBlock')
      return;
    if (ty === 'AwaitExpression') containsAwait = true;
    if (ty === 'ForOfStatement' && node.await === true) containsAwait = true;
    if (ty === 'ReturnStatement') containsReturn = true;

    const isTop = parent === block && parentKey === 'body';
    if (ty === 'FunctionDeclaration') {
      if (isAstNode(node.id) && typeof node.id.name === 'string') {
        const name = node.id.name;
        if (isTop) {
          hoistedVars.add(name);
          const anon =
            wrapped.slice(node.start, node.id.start) + wrapped.slice(node.id.end, node.end);
          fnHoists.push(`void (${name} = ${anon});`);
          edits.push({ start: node.start, end: node.end, text: ';' });
        } else if (!strict) {
          // Sloppy block function: keep block hoist and publish on top-level `this`.
          hoistedVars.add(name);
          if (parent?.type === 'BlockStatement') {
            edits.push({ start: node.start, end: node.start, text: `this.${name} = ${name}; ` });
          } else {
            edits.push({
              start: node.start,
              end: node.end,
              text: `{ this.${name} = ${name}; ${wrapped.slice(node.start, node.end)} }`,
            });
          }
        }
      }
      return;
    }
    if (
      ty === 'ClassDeclaration' &&
      isTop &&
      isAstNode(node.id) &&
      typeof node.id.name === 'string'
    ) {
      const name = node.id.name;
      hoistedVars.add(name);
      edits.push({
        start: node.start,
        end: node.end,
        text: `void (${name} = ${wrapped.slice(node.start, node.end)});`,
      });
      // Still scan extends/computed keys for await; methods stop at FunctionExpression/StaticBlock.
    }
    if (
      ty === 'VariableDeclaration' &&
      Array.isArray(node.declarations) &&
      (node.kind === 'var' || (isTop && (node.kind === 'let' || node.kind === 'const')))
    ) {
      const decls = node.declarations.filter(isAstNode);
      const names: string[] = [];
      for (const d of decls) collectPatternNames(d.id, names);
      for (const n of names) hoistedVars.add(n);
      if (
        parentKey === 'left' &&
        (parent?.type === 'ForInStatement' || parent?.type === 'ForOfStatement')
      ) {
        const id = decls[0]?.id;
        if (isAstNode(id))
          edits.push({ start: node.start, end: node.end, text: wrapped.slice(id.start, id.end) });
      } else {
        const parts: string[] = [];
        for (const d of decls) {
          if (!isAstNode(d.id)) continue;
          if (isAstNode(d.init)) {
            parts.push(
              `(${wrapped.slice(d.id.start, d.id.end)} = (${wrapped.slice(d.init.start, d.init.end)}))`,
            );
          } else if (node.kind !== 'var') {
            parts.push(`(${wrapped.slice(d.id.start, d.id.end)} = undefined)`);
          }
        }
        if (parentKey === 'init' && parent?.type === 'ForStatement') {
          edits.push({ start: node.start, end: node.end, text: parts.join(', ') });
        } else {
          edits.push({
            start: node.start,
            end: node.end,
            text: parts.length > 0 ? `void (${parts.join(', ')});` : ';',
          });
        }
      }
      // Continue visiting initializers so `var x = await p` registers await;
      // any nested var would be inside a function expression and ignored.
    }

    for (const [k, val] of Object.entries(node)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      if (val !== null && typeof val === 'object') visit(val, node, k);
    }
  };

  visit(block.body, block, 'body');
  return { containsAwait, containsReturn, hoistedVars, fnHoists, edits };
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new SyntaxError(String(err));
}

function applyReplEdits(
  src: string,
  edits: ReadonlyArray<{ start: number; end: number; text: string }>,
): string {
  if (edits.length === 0) return src;
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let cur = 0;
  for (const e of sorted) {
    if (e.start < cur) continue;
    out += src.slice(cur, e.start) + e.text;
    cur = e.end;
  }
  return out + src.slice(cur);
}

/**
 * Rewrites REPL input into `var`-hoisted code compatible with `vm.runInContext`,
 * supporting persistent `const`/`let`/`class` bindings, `{ a: 1 }` object literal
 * convenience wrapping, strict mode, and top-level `await`.
 */
function prepareReplCode(inputCode: string, strictMode: boolean): PreparedReplCode {
  let rawCode = inputCode;
  if (isObjectLiteralCandidate(rawCode)) {
    const wrappedObj = `(${rawCode.trim()}\n)`;
    if (isValidWrappedObject(wrappedObj)) rawCode = wrappedObj;
  }

  const strictPrefix = strictMode ? "'use strict'; void 0;\n" : '';

  if (/\bawait\b/.test(rawCode)) {
    let parsed: { wrapped: string; block: AstNode } | undefined;
    let asyncErr: unknown;
    try {
      parsed = parseAsyncWrapped(rawCode);
    } catch (err) {
      asyncErr = err;
    }

    if (parsed) {
      const statements = Array.isArray(parsed.block.body)
        ? parsed.block.body.filter(isAstNode)
        : [];
      const innerStrict = strictMode || hasStrictDirective(statements);
      const analysis = analyzeTla(parsed.wrapped, parsed.block, innerStrict);
      if (analysis.containsAwait && !analysis.containsReturn) {
        // Wrap the trailing expression as `{ value: (expr) }` so promise-valued
        // results (e.g. `(await x).p`) are not implicitly awaited again.
        for (let i = statements.length - 1; i >= 0; i--) {
          const st = statements[i];
          if (st.type === 'EmptyStatement') continue;
          if (st.type === 'ExpressionStatement' && isAstNode(st.expression)) {
            const exprText = parsed.wrapped.slice(st.expression.start, st.expression.end);
            analysis.edits.push({
              start: st.start,
              end: st.end,
              text: `return { value: (${exprText}) };`,
            });
          }
          break;
        }
        if (analysis.fnHoists.length > 0) {
          const dEnd = directivePrologueEnd(statements);
          const at = dEnd >= 0 ? dEnd : ASYNC_PREFIX.length;
          const semi = dEnd >= 0 && parsed.wrapped[dEnd - 1] !== ';' ? ';' : '';
          analysis.edits.unshift({
            start: at,
            end: at,
            text: semi + analysis.fnHoists.join('') + '\n',
          });
        }
        const rewritten = applyReplEdits(parsed.wrapped, analysis.edits);
        const hoistPrefix =
          analysis.hoistedVars.size > 0 ? `var ${[...analysis.hoistedVars].join(', ')};\n` : '';
        return { script: `${strictPrefix}${hoistPrefix}${rewritten}`, isAsync: true };
      }
      // No top-level await or a stray `return`: fall through to sync handling.
    } else if (asyncErr) {
      const stripped = rawCode.replace(/\bawait\b/g, '');
      if (isRecoverableError(rawCode, true) && isRecoverableError(stripped, false)) {
        throw new Recoverable(toError(asyncErr));
      }
      // If the error precedes the first await, defer to the standard sync parse
      // error (and if stripped code is valid for a dangling `await`, match v24's
      // fall-through to sync execution/ReferenceError).
      const errPos = isRecord(asyncErr) ? Reflect.get(asyncErr, 'pos') : undefined;
      const awaitPos = rawCode.indexOf('await');
      const beforeAwait =
        typeof errPos === 'number' && awaitPos >= 0 && errPos - ASYNC_PREFIX.length < awaitPos;
      let danglingFallthrough = false;
      if (
        !beforeAwait &&
        typeof errPos === 'number' &&
        errPos >= ASYNC_PREFIX.length + rawCode.trimEnd().length
      ) {
        try {
          acornParse(stripped, { ecmaVersion: 'latest', sourceType: 'script' });
          acornParse(rawCode, { ecmaVersion: 'latest', sourceType: 'script' });
          danglingFallthrough = true;
        } catch {
          danglingFallthrough = false;
        }
      }
      if (!beforeAwait && !danglingFallthrough) throw asyncErr;
    }
  }

  let parsedProgram: AstNode | undefined;
  try {
    const ast: unknown = acornParse(rawCode, { ecmaVersion: 'latest', sourceType: 'script' });
    if (isAstNode(ast)) parsedProgram = ast;
  } catch (syncErr) {
    if (isRecoverableError(rawCode, false)) {
      throw new Recoverable(toError(syncErr));
    }
    throw syncErr;
  }

  // Rewrite top-level `let`/`const`/`class` into `var` so vm bindings persist across lines.
  const bodyStatements = Array.isArray(parsedProgram?.body)
    ? parsedProgram.body.filter(isAstNode)
    : [];
  const hoistedVars: string[] = [];
  const edits: Array<{ start: number; end: number; text: string }> = [];

  for (const stmt of bodyStatements) {
    if (
      stmt.type === 'VariableDeclaration' &&
      (stmt.kind === 'let' || stmt.kind === 'const') &&
      Array.isArray(stmt.declarations)
    ) {
      const decls = stmt.declarations.filter(isAstNode);
      const assignParts: string[] = [];
      for (const d of decls) {
        collectPatternNames(d.id, hoistedVars);
        if (isAstNode(d.id)) {
          const idText = rawCode.slice(d.id.start, d.id.end);
          const initText = isAstNode(d.init)
            ? `(${rawCode.slice(d.init.start, d.init.end)})`
            : 'undefined';
          assignParts.push(`(${idText} = ${initText})`);
        }
      }
      edits.push({
        start: stmt.start,
        end: stmt.end,
        text: `void (${assignParts.join(', ')});`,
      });
    } else if (
      stmt.type === 'ClassDeclaration' &&
      isRecord(stmt.id) &&
      typeof stmt.id.name === 'string'
    ) {
      const name = stmt.id.name;
      hoistedVars.push(name);
      const classText = rawCode.slice(stmt.start, stmt.end);
      edits.push({
        start: stmt.start,
        end: stmt.end,
        text: `void (${name} = (${classText}));`,
      });
    }
  }

  const uniqueHoisted = [...new Set(hoistedVars)];
  if (uniqueHoisted.length > 0) {
    const dEnd = directivePrologueEnd(bodyStatements);
    const at = dEnd >= 0 ? dEnd : 0;
    const semi = dEnd >= 0 && rawCode[dEnd - 1] !== ';' ? ';' : '';
    edits.unshift({ start: at, end: at, text: `${semi}var ${uniqueHoisted.join(', ')};\n` });
  }
  const out = applyReplEdits(rawCode, edits);
  return { script: `${strictPrefix}${out}`, isAsync: false };
}

// Node/Web globals exposed on a fresh non-global REPL context.
const EXTRA_CONTEXT_GLOBALS = [
  'AbortController',
  'AbortSignal',
  'Blob',
  'BroadcastChannel',
  'Buffer',
  'ByteLengthQueuingStrategy',
  'CloseEvent',
  'CompressionStream',
  'CountQueuingStrategy',
  'Crypto',
  'CryptoKey',
  'CustomEvent',
  'DOMException',
  'DecompressionStream',
  'Event',
  'EventTarget',
  'File',
  'FormData',
  'Headers',
  'MessageChannel',
  'MessageEvent',
  'MessagePort',
  'Navigator',
  'Performance',
  'PerformanceEntry',
  'PerformanceMark',
  'PerformanceMeasure',
  'PerformanceObserver',
  'PerformanceObserverEntryList',
  'PerformanceResourceTiming',
  'ReadableByteStreamController',
  'ReadableStream',
  'ReadableStreamBYOBReader',
  'ReadableStreamBYOBRequest',
  'ReadableStreamDefaultController',
  'ReadableStreamDefaultReader',
  'Request',
  'Response',
  'SubtleCrypto',
  'TextDecoder',
  'TextDecoderStream',
  'TextEncoder',
  'TextEncoderStream',
  'TransformStream',
  'TransformStreamDefaultController',
  'URL',
  'URLPattern',
  'URLSearchParams',
  'WebSocket',
  'WritableStream',
  'WritableStreamDefaultController',
  'WritableStreamDefaultWriter',
  'atob',
  'btoa',
  'clearImmediate',
  'clearInterval',
  'clearTimeout',
  'crypto',
  'fetch',
  'navigator',
  'performance',
  'queueMicrotask',
  'setImmediate',
  'setInterval',
  'setTimeout',
  'structuredClone',
] as const;

function turnOffEditorMode(repl: ReplServerInstance): void {
  repl.editorMode = false;
  repl.setPrompt(repl._initialPrompt);
}

export function createReplBuiltin(deps: ReplDeps): Record<string, unknown> {
  const rawInspect = deps.util.inspect;
  const inspectFn = (val: unknown, opts?: Record<string, unknown>): string => {
    if (typeof rawInspect === 'function') {
      return String(Reflect.apply(rawInspect, deps.util, [val, opts]));
    }
    return fallbackInspect(val, opts);
  };

  const inspectObj = isObjectOrFunction(deps.util.inspect)
    ? (deps.util.inspect as unknown as Record<string, unknown>)
    : undefined;
  let replDefaults: Record<string, unknown>;
  if (inspectObj && isRecord(inspectObj.replDefaults)) {
    replDefaults = inspectObj.replDefaults;
  } else {
    const baseDefaults =
      inspectObj && isRecord(inspectObj.defaultOptions) ? inspectObj.defaultOptions : {};
    replDefaults = { ...baseDefaults, showProxy: true };
    if (inspectObj) {
      Object.defineProperty(inspectObj, 'replDefaults', {
        value: replDefaults,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  const writerOptions: Record<string, unknown> = Object.create(replDefaults) as Record<
    string,
    unknown
  >;

  const writer: ((obj: unknown) => string) & { options: Record<string, unknown> } = Object.assign(
    (obj: unknown): string => inspectFn(obj, writer.options),
    { options: writerOptions },
  );
  Object.defineProperty(writer, 'name', { configurable: true, value: 'writer' });

  const rawReadline = deps.readline;
  if (!isObjectOrFunction(rawReadline) || typeof rawReadline.Interface !== 'function') {
    throw new TypeError('repl requires readline.Interface');
  }
  // Invariant: narrowed `rawReadline.Interface` to constructor function above.
  const ReadlineInterface = rawReadline.Interface as unknown as {
    new (...args: unknown[]): EventEmitter;
    prototype: Record<string, unknown>;
  };
  const baseSetPrompt = Reflect.get(ReadlineInterface.prototype, 'setPrompt');
  const setReadlinePrompt = (repl: ReplServerInstance, prompt: string): void => {
    if (typeof baseSetPrompt === 'function') {
      Reflect.apply(baseSetPrompt, repl, [prompt]);
    } else {
      repl.setPrompt(prompt);
    }
  };

  if (!isObjectOrFunction(deps.vm)) {
    throw new TypeError('repl requires vm module');
  }
  const vmRecord: Record<string, unknown> = deps.vm;

  const moduleObj = deps.module;
  const rawBuiltinModules =
    isObjectOrFunction(moduleObj) && Array.isArray(moduleObj.builtinModules)
      ? moduleObj.builtinModules.map(String)
      : [...fallbackBuiltinModules];
  let builtinLibs = rawBuiltinModules.filter(
    (name) => !name.startsWith('_') && !name.includes(':'),
  );

  let nextReplId = 1;

  function addBuiltinsToContext(
    context: Record<string, unknown>,
    loadBuiltin: (id: string) => unknown,
  ): void {
    for (const name of builtinLibs) {
      // `crypto` is WebCrypto on global (inherited on WorkerGlobalScope in browsers);
      // shadowing it with node:crypto would break / recurse WebCrypto accessors.
      if (name.includes('/') || name === 'crypto' || name in context) {
        continue;
      }
      const setReal = (val: unknown): void => {
        Reflect.deleteProperty(context, name);
        context[name] = val;
      };
      Object.defineProperty(context, name, {
        get() {
          const lib = loadBuiltin(name);
          try {
            Object.defineProperty(context, name, {
              get: () => lib,
              set: setReal,
              configurable: true,
              enumerable: false,
            });
          } catch {
            // Ignore non-configurable overrides
          }
          return lib;
        },
        set: setReal,
        configurable: true,
        enumerable: false,
      });
    }
  }

  function REPLServer(
    this: unknown,
    prompt?: unknown,
    stream?: unknown,
    evalArg?: unknown,
    useGlobal?: unknown,
    ignoreUndefined?: unknown,
    replMode?: unknown,
  ): ReplServerInstance {
    if (!new.target) {
      const constructed: unknown = Reflect.construct(REPLServer, [
        prompt,
        stream,
        evalArg,
        useGlobal,
        ignoreUndefined,
        replMode,
      ]);
      // Invariant: `REPLServer` constructs a `ReplServerInstance`.
      return constructed as ReplServerInstance;
    }

    let options: Record<string, unknown>;
    let resolvedPrompt = prompt;
    let resolvedStream = stream;
    let resolvedEval = evalArg;
    let resolvedUseGlobal = useGlobal;
    let resolvedIgnoreUndefined = ignoreUndefined;
    let resolvedReplMode = replMode;

    if (isRecord(prompt)) {
      options = { ...prompt };
      resolvedStream = options.stream ?? options.socket;
      resolvedEval = options.eval;
      resolvedUseGlobal = options.useGlobal;
      resolvedIgnoreUndefined = options.ignoreUndefined;
      resolvedPrompt = options.prompt;
      resolvedReplMode = options.replMode;
    } else {
      options = {};
    }

    if (!options.input && !options.output) {
      const fallbackSource = isRecord(resolvedStream)
        ? resolvedStream
        : {
            stdin: Reflect.get(deps.process, 'stdin'),
            stdout: Reflect.get(deps.process, 'stdout'),
          };
      options.input = fallbackSource.stdin ?? fallbackSource;
      options.output = fallbackSource.stdout ?? fallbackSource;
    }

    const outCandidate = options.output;
    const isTtyOut = isRecord(outCandidate) && Boolean(outCandidate.isTTY);
    const terminal = options.terminal !== undefined ? Boolean(options.terminal) : isTtyOut;
    const useColors =
      options.useColors !== undefined
        ? Boolean(options.useColors)
        : terminal &&
          isRecord(outCandidate) &&
          (typeof outCandidate.hasColors === 'function'
            ? Boolean(Reflect.apply(outCandidate.hasColors, outCandidate, []))
            : Boolean(outCandidate.isTTY));

    const initialPrompt = typeof resolvedPrompt === 'string' ? resolvedPrompt : '> ';

    const defaultCompleter = (line: string, cb?: (err: null, res: [string[], string]) => void) => {
      const tuple = completeReplLine(line, {
        context: self.context,
        vmGlobal: self.useGlobal ? undefined : Reflect.get(self.context, 'global'),
        commands: self.commands,
        builtinModules: builtinLibs,
        editorMode: self.editorMode,
      });
      if (typeof cb === 'function') {
        cb(null, tuple);
        return undefined;
      }
      return tuple;
    };

    const constructedBase: unknown = Reflect.construct(
      ReadlineInterface,
      [
        {
          input: options.input,
          output: options.output,
          completer: typeof options.completer === 'function' ? options.completer : defaultCompleter,
          terminal,
          historySize: options.historySize,
          prompt: initialPrompt,
        },
      ],
      new.target,
    );
    // Invariant: `Reflect.construct(ReadlineInterface, ..., new.target)` constructs a `REPLServer` instance.
    const self = constructedBase as ReplServerInstance;

    self._initialPrompt = initialPrompt;
    self.useColors = useColors;
    self.useGlobal = Boolean(resolvedUseGlobal);
    self.ignoreUndefined = Boolean(resolvedIgnoreUndefined);
    self.replMode = resolvedReplMode === REPL_MODE_STRICT ? REPL_MODE_STRICT : REPL_MODE_SLOPPY;
    self.editorMode = false;
    self.underscoreAssigned = false;
    self.underscoreErrAssigned = false;
    self.last = undefined;
    self.lastError = undefined;
    self.lines = createReplLines();

    const domMod = deps.getDomainModule();
    self._domain = options.domain instanceof domMod.Domain ? options.domain : domMod.create();

    let closed = false;

    self._domain.on('error', (e: unknown) => {
      if (!self.underscoreErrAssigned) {
        self.lastError = e;
      }
      let errText = '';
      try {
        errText = self.writer(e);
      } catch {
        errText = '';
      }
      if (e instanceof Error) {
        const isInvalidReplInput =
          isRecord(e) && Reflect.get(e, 'code') === 'ERR_INVALID_REPL_INPUT';
        const hasUserFrame =
          typeof e.stack === 'string' &&
          e.stack
            .split('\n')
            .slice(1)
            .some(
              (line) =>
                line.trimStart().startsWith('at ') &&
                !line.includes(' (REPL') &&
                !line.includes('eval (<anonymous>)') &&
                !line.includes('Object.evaluate (') &&
                !line.includes('evaluatePreparedHere (') &&
                !line.includes('Object.runInThisContext (') &&
                !line.includes('http://127.0.0.1:') &&
                !line.includes('eval at <anonymous>') &&
                !line.includes('Object.evaluateInScope') &&
                !line.includes('evaluateIn '),
            );
        if (isInvalidReplInput) {
          const header = `TypeError [ERR_INVALID_REPL_INPUT]: ${e.message}`;
          const rest =
            typeof e.stack === 'string' && e.stack.includes('\n')
              ? e.stack.slice(e.stack.indexOf('\n'))
              : '';
          const prefixed = `Uncaught:\n${header}${rest}`;
          self.output.write(prefixed.endsWith('\n') ? prefixed : `${prefixed}\n`);
          self.clearBufferedCommand();
          if (!closed) {
            self.displayPrompt();
          }
          return;
        }
        if (e.name === 'ReferenceError' && !hasUserFrame && Object.keys(e).length === 0) {
          errText = `${e.name}: ${e.message}`;
        } else if (
          typeof e.stack === 'string' &&
          e.stack.length > 0 &&
          Object.keys(e).length === 0 &&
          !errText.includes('\n    at ')
        ) {
          errText = hasUserFrame ? e.stack : `${e.name}: ${e.message}`;
        } else if (errText.startsWith('[') && errText.endsWith(']') && !errText.includes('\n')) {
          errText = errText.slice(1, -1);
        } else if (errText === '' && typeof e.stack === 'string') {
          errText = hasUserFrame ? e.stack : `${e.name}: ${e.message}`;
        }
      } else if (errText === '' && isRecord(e) && typeof e.stack === 'string') {
        errText = e.stack;
      }
      const prefixed = errText.startsWith('Uncaught') ? errText : `Uncaught ${errText}`;
      self.output.write(prefixed.endsWith('\n') ? prefixed : `${prefixed}\n`);
      self.clearBufferedCommand();
      if (!closed) {
        self.displayPrompt();
      }
    });

    self.clearBufferedCommand();

    Object.defineProperty(self, 'inputStream', {
      get: () => self.input,
      set: (val: EventEmitter) => {
        self.input = val;
      },
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(self, 'outputStream', {
      get: () => self.output,
      set: (val: ReplServerInstance['output']) => {
        self.output = val;
      },
      enumerable: false,
      configurable: true,
    });

    const invokeCb = (
      cb: (err: unknown, result?: unknown) => void,
      args: [unknown] | [unknown, unknown],
    ): void => {
      try {
        Reflect.apply(cb, undefined, args);
      } catch (cbErr) {
        if (Reflect.get(deps.process, 'domain') === self._domain) self._domain.exit();
        throw cbErr;
      }
    };

    const emitEvalError = (execErr: unknown): void => {
      if (self.useGlobal && deps.process.listenerCount('uncaughtException') > 0) {
        deps.process.emit('uncaughtException', execErr, 'uncaughtException');
        self.clearBufferedCommand();
        if (!closed) {
          self.displayPrompt();
        }
        return;
      }
      const pd = Reflect.get(deps.process, 'domain');
      if (isObjectOrFunction(pd) && typeof pd.emit === 'function') {
        Reflect.apply(pd.emit, pd, ['error', execErr]);
        return;
      }
      self._domain.emit('error', execErr);
    };

    const defaultEval = (
      code: string,
      context: Record<string, unknown>,
      file: string,
      cb: (err: unknown, result?: unknown) => void,
    ): void => {
      if (code.trim() === '') {
        invokeCb(cb, [null]);
        return;
      }
      let prepared: PreparedReplCode;
      try {
        prepared = prepareReplCode(code, self.replMode === REPL_MODE_STRICT);
      } catch (parseErr) {
        invokeCb(cb, [parseErr]);
        return;
      }

      let evaluated: unknown;
      try {
        if (self.useGlobal) {
          const runThis = vmRecord.runInThisContext;
          if (typeof runThis !== 'function') {
            throw new Error('vm.runInThisContext is unavailable');
          }
          evaluated = Reflect.apply(runThis, vmRecord, [
            prepared.script,
            { filename: file, displayErrors: false },
          ]);
        } else {
          const runCtx = vmRecord.runInContext;
          if (typeof runCtx !== 'function') {
            throw new Error('vm.runInContext is unavailable');
          }
          evaluated = Reflect.apply(runCtx, vmRecord, [
            prepared.script,
            context,
            { filename: file, displayErrors: false },
          ]);
        }
      } catch (execErr) {
        emitEvalError(execErr);
        return;
      }

      if (
        prepared.isAsync &&
        evaluated !== null &&
        (typeof evaluated === 'object' || typeof evaluated === 'function')
      ) {
        let thenCandidate: unknown;
        try {
          thenCandidate = Reflect.get(evaluated, 'then');
        } catch (execErr) {
          emitEvalError(execErr);
          return;
        }
        if (typeof thenCandidate === 'function') {
          try {
            Reflect.apply(thenCandidate, evaluated, [
              (val: unknown) => {
                const unwrapped = isRecord(val) && Object.hasOwn(val, 'value') ? val.value : val;
                cb(null, unwrapped);
              },
              (rejErr: unknown) => {
                self._domain.emit('error', rejErr);
              },
            ]);
          } catch (execErr) {
            emitEvalError(execErr);
          }
          return;
        }
      }

      invokeCb(cb, [null, evaluated]);
    };

    if (resolvedEval !== undefined && typeof resolvedEval !== 'function') {
      throw invalidArgType('options.eval', 'function', resolvedEval);
    }
    const baseEval: ReplServerInstance['eval'] =
      typeof resolvedEval === 'function'
        ? (resolvedEval as ReplServerInstance['eval'])
        : defaultEval;
    self.eval = self._domain.bind(
      baseEval as unknown as (...args: unknown[]) => unknown,
    ) as unknown as ReplServerInstance['eval'];

    if (typeof options.writer === 'function') {
      // Invariant: narrowed `options.writer` to function above.
      self.writer = options.writer as ReplServerInstance['writer'];
    } else {
      const instOpts: Record<string, unknown> = Object.create(writer.options) as Record<
        string,
        unknown
      >;
      instOpts.colors = self.useColors;
      const instWriter = Object.assign(
        function replWriter(obj: unknown): string {
          const base = isRecord(writer.options) ? writer.options : {};
          const own = isRecord(instWriter.options) ? instWriter.options : {};
          return inspectFn(obj, { ...replDefaults, ...base, ...own });
        },
        { options: instOpts },
      );
      self.writer = instWriter;
    }

    const rawCommands: Record<string, ReplCommand> = Object.create(null);
    self.commands = rawCommands;
    defineDefaultCommands(self, deps.fs);
    self.resetContext();

    let sawSIGINT = false;
    let sawCtrlD = false;

    const processNewListener = (eventName: unknown): void => {
      if (eventName === 'uncaughtException' && !self.useGlobal) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_REPL_INPUT',
          'Listeners for `uncaughtException` cannot be used in the REPL',
        );
      }
    };
    deps.process.on('newListener', processNewListener);

    self.on('close', () => {
      deps.process.removeListener('newListener', processNewListener);
      if (!closed) {
        closed = true;
        const nextTickFn = Reflect.get(deps.process, 'nextTick');
        const emitExit = () => {
          self.emit('exit');
        };
        if (typeof nextTickFn === 'function') {
          Reflect.apply(nextTickFn, deps.process, [emitExit]);
        } else {
          queueMicrotask(emitExit);
        }
      }
    });

    self.on('SIGINT', () => {
      const rawLine = Reflect.get(self, 'line');
      const currentLine = typeof rawLine === 'string' ? rawLine : '';
      const hasBuffered = self[kBufferedCommandSymbol].length > 0;
      const clearLineFn = Reflect.get(self, 'clearLine');
      if (typeof clearLineFn === 'function') {
        Reflect.apply(clearLineFn, self, []);
      }
      turnOffEditorMode(self);
      if (!hasBuffered && currentLine.length === 0) {
        if (sawSIGINT) {
          self.close();
          sawSIGINT = false;
          return;
        }
        self.output.write('(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n');
        sawSIGINT = true;
      } else {
        sawSIGINT = false;
      }
      self.clearBufferedCommand();
      self.displayPrompt();
    });

    self.on('line', (rawCmd: unknown) => {
      const cmd = typeof rawCmd === 'string' ? rawCmd : String(rawCmd ?? '');
      sawSIGINT = false;

      if (self.editorMode) {
        self[kBufferedCommandSymbol] += `${cmd}\n`;
        self.lines.push(cmd);
        return;
      }

      const trimmed = cmd.trim();
      if (
        trimmed.length > 0 &&
        trimmed[0] === '.' &&
        trimmed[1] !== '.' &&
        Number.isNaN(Number.parseFloat(trimmed))
      ) {
        const match = /^\.([^\s]+)\s*(.*)$/.exec(trimmed);
        const keyword = match?.[1];
        const rest = match?.[2] ?? '';
        if (keyword && Object.prototype.hasOwnProperty.call(self.commands, keyword)) {
          sawCtrlD = false;
          const entry = self.commands[keyword];
          Reflect.apply(entry.action, self, [rest]);
          return;
        }
        if (!self[kBufferedCommandSymbol]) {
          sawCtrlD = false;
          self.output.write('Invalid REPL keyword\n');
          self.clearBufferedCommand();
          self.displayPrompt();
          return;
        }
      }

      const evalCmd = `${self[kBufferedCommandSymbol]}${cmd}\n`;
      self.lines.push(cmd);
      const resourceName = `REPL${nextReplId}`;
      nextReplId += 1;
      const fromCtrlD = sawCtrlD;
      sawCtrlD = false;

      function finish(err: unknown, ret?: unknown): void {
        if (err !== null && err !== undefined) {
          if (err instanceof Recoverable && !fromCtrlD) {
            self[kBufferedCommandSymbol] += `${cmd}\n`;
            self.displayPrompt();
            return;
          }
          const actualErr = err instanceof Recoverable ? err.err : err;
          self._domain.emit('error', actualErr);
          return;
        }

        self.clearBufferedCommand();
        if (arguments.length === 2 && (!self.ignoreUndefined || ret !== undefined)) {
          if (!self.underscoreAssigned) {
            self.last = ret;
          }
          self.output.write(`${self.writer(ret)}\n`);
        }
        if (!closed) {
          self.displayPrompt();
        }
      }

      self.eval(evalCmd, self.context, resourceName, finish);
    });

    const baseTty = Reflect.get(self, '_ttyWrite');
    if (typeof baseTty === 'function') {
      const ttyWrite = (d: unknown, key: unknown): void => {
        Reflect.apply(baseTty, self, [d, key]);
      };
      Reflect.set(self, '_ttyWrite', (d: unknown, rawKey: unknown) => {
        const key = isRecord(rawKey) ? rawKey : {};
        if (self.editorMode && self.terminal) {
          if (key.ctrl && !key.shift) {
            if (key.name === 'd') {
              turnOffEditorMode(self);
              sawCtrlD = true;
              try {
                ttyWrite(d, { name: 'return' });
              } finally {
                sawCtrlD = false;
              }
              return;
            }
            if (key.name === 'n' || key.name === 'p') return;
          } else if (key.name === 'up' || key.name === 'down') {
            return;
          }
        }
        ttyWrite(d, rawKey);
      });
    }

    self.displayPrompt();
    return self;
  }

  Object.setPrototypeOf(REPLServer.prototype, ReadlineInterface.prototype);
  Object.setPrototypeOf(REPLServer, ReadlineInterface);

  REPLServer.prototype.clearBufferedCommand = function clearBufferedCommand(
    this: ReplServerInstance,
  ): void {
    this[kBufferedCommandSymbol] = '';
  };

  REPLServer.prototype.complete = function complete(
    this: ReplServerInstance,
    line: string,
    callback: (err: unknown, result?: [string[], string]) => void,
  ): void {
    if (typeof this.completer === 'function') {
      Reflect.apply(this.completer, this, [line, callback]);
      return;
    }
    callback(null, [[], line]);
  };

  REPLServer.prototype.setPrompt = function setPrompt(
    this: ReplServerInstance,
    prompt: string,
  ): void {
    this._initialPrompt = prompt;
    if (typeof baseSetPrompt === 'function') {
      Reflect.apply(baseSetPrompt, this, [prompt]);
    }
  };

  REPLServer.prototype.displayPrompt = function displayPrompt(
    this: ReplServerInstance,
    preserveCursor?: boolean,
  ): void {
    let promptStr = this._initialPrompt;
    if (this[kBufferedCommandSymbol].length > 0) {
      promptStr = '| ';
    }
    setReadlinePrompt(this, promptStr);
    this.prompt(preserveCursor);
  };

  REPLServer.prototype.defineCommand = function defineCommand(
    this: ReplServerInstance,
    keyword: string,
    cmd: ReplCommand | ((this: ReplServerInstance, text: string) => void),
  ): void {
    if (typeof cmd === 'function') {
      this.commands[keyword] = { action: cmd };
    } else if (isRecord(cmd) && typeof cmd.action === 'function') {
      const actionFn = cmd.action;
      this.commands[keyword] = {
        help: typeof cmd.help === 'string' ? cmd.help : undefined,
        action(this: ReplServerInstance, text: string) {
          Reflect.apply(actionFn, this, [text]);
        },
      };
    } else {
      throw new TypeError('Command must be a function or an object with an action function');
    }
  };

  REPLServer.prototype.createContext = function createContext(
    this: ReplServerInstance,
  ): Record<string, unknown> {
    let context: Record<string, unknown>;
    if (this.useGlobal) {
      // Invariant: `globalThis` is an object dictionary in every JS realm.
      context = globalThis as unknown as Record<string, unknown>;
    } else {
      const createCtx = vmRecord.createContext;
      if (typeof createCtx !== 'function') {
        throw new Error('vm.createContext is unavailable');
      }
      const seed: Record<string, unknown> = {
        process: deps.process,
      };
      for (const name of EXTRA_CONTEXT_GLOBALS) {
        if (name in globalThis) seed[name] = Reflect.get(globalThis, name);
      }
      const ConsoleCtor = Reflect.get(deps.console, 'Console');
      let ctxConsole: unknown = deps.console;
      if (typeof ConsoleCtor === 'function' && this.output) {
        try {
          ctxConsole = Reflect.construct(ConsoleCtor, [this.output]);
        } catch {
          ctxConsole = deps.console;
        }
      }
      seed.console = ctxConsole;
      const createdCtx: unknown = Reflect.apply(createCtx, vmRecord, [seed]);
      if (!isRecord(createdCtx)) {
        throw new Error('vm.createContext did not return an object');
      }
      context = createdCtx;
      const runCtx = vmRecord.runInContext;
      if (typeof runCtx === 'function') {
        context.global = Reflect.apply(runCtx, vmRecord, ['globalThis', context]);
      }
    }

    let replModule: unknown;
    const ModCtor =
      typeof moduleObj === 'function'
        ? moduleObj
        : isObjectOrFunction(moduleObj) && typeof moduleObj.Module === 'function'
          ? moduleObj.Module
          : undefined;
    if (typeof ModCtor === 'function') {
      try {
        replModule = Reflect.construct(ModCtor, ['<repl>']);
      } catch {
        replModule = undefined;
      }
    }
    if (!isRecord(replModule)) {
      replModule = {
        id: '<repl>',
        exports: {},
        filename: null,
        loaded: false,
        children: [],
        paths: [],
      };
    }
    Object.defineProperty(context, 'module', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: replModule,
    });

    let replReq: ((id: string) => unknown) | undefined;
    if (isObjectOrFunction(moduleObj) && typeof moduleObj.createRequire === 'function') {
      try {
        const reqPath = path.resolve(deps.cwd(), '<repl>');
        const created = Reflect.apply(moduleObj.createRequire, moduleObj, [reqPath]);
        if (typeof created === 'function') {
          replReq = created as (id: string) => unknown;
        }
      } catch {
        // Ignore if createRequire rejects synthetic path
      }
    }
    if (replReq) {
      Object.defineProperty(context, 'require', {
        configurable: true,
        writable: true,
        enumerable: false,
        value: replReq,
      });
      addBuiltinsToContext(context, (id) => Reflect.apply(replReq, undefined, [id]));
    }

    return context;
  };

  REPLServer.prototype.resetContext = function resetContext(
    this: ReplServerInstance,
  ): Record<string, unknown> {
    this.context = this.createContext();
    this.underscoreAssigned = false;
    this.underscoreErrAssigned = false;
    this.lines = createReplLines();

    Object.defineProperty(this.context, '_', {
      configurable: true,
      get: () => this.last,
      set: (value: unknown) => {
        this.last = value;
        if (!this.underscoreAssigned) {
          this.underscoreAssigned = true;
          this.output.write('Expression assignment to _ now disabled.\n');
        }
      },
    });
    Object.defineProperty(this.context, '_error', {
      configurable: true,
      get: () => this.lastError,
      set: (value: unknown) => {
        this.lastError = value;
        if (!this.underscoreErrAssigned) {
          this.underscoreErrAssigned = true;
          this.output.write('Expression assignment to _error now disabled.\n');
        }
      },
    });

    this.emit('reset', this.context);
    return this.context;
  };

  REPLServer.prototype.setupHistory = function setupHistory(
    this: ReplServerInstance,
    historyConfig: unknown,
    cb: (err: Error | null, repl: ReplServerInstance) => void,
  ): void {
    if (typeof cb !== 'function') {
      throw invalidArgType('cb', 'Function', cb);
    }
    void historyConfig;
    cb(null, this);
  };

  function defineDefaultCommands(repl: ReplServerInstance, fsObj: Record<string, unknown>): void {
    repl.defineCommand('break', {
      help: 'Sometimes you get stuck, this gets you out',
      action() {
        turnOffEditorMode(this);
        this.clearBufferedCommand();
        this.displayPrompt();
      },
    });

    const clearHelp = repl.useGlobal
      ? 'Alias for .break'
      : 'Break, and also clear the local context';
    repl.defineCommand('clear', {
      help: clearHelp,
      action() {
        turnOffEditorMode(this);
        this.clearBufferedCommand();
        if (!this.useGlobal) {
          this.output.write('Clearing context...\n');
          this.resetContext();
        }
        this.displayPrompt();
      },
    });

    repl.defineCommand('exit', {
      help: 'Exit the REPL',
      action() {
        this.close();
      },
    });

    repl.defineCommand('help', {
      help: 'Print this help message',
      action() {
        const names = Object.keys(this.commands).sort();
        const longest = names.reduce((max, n) => Math.max(max, n.length), 0);
        for (const name of names) {
          const cmd = this.commands[name];
          const pad = ' '.repeat(longest - name.length + 3);
          const line = `.${name}${cmd.help ? `${pad}${cmd.help}` : ''}\n`;
          this.output.write(line);
        }
        this.output.write('\nPress Ctrl+C to abort current expression, Ctrl+D to exit the REPL\n');
        this.displayPrompt();
      },
    });

    repl.defineCommand('save', {
      help: 'Save all evaluated commands in this REPL session to a file',
      action(file: string) {
        try {
          if (file === '') {
            throw nodeError(TypeError, 'ERR_MISSING_ARGS', 'The "file" argument must be specified');
          }
          const writeSync = fsObj.writeFileSync;
          if (typeof writeSync !== 'function') throw new Error('fs.writeFileSync unavailable');
          Reflect.apply(writeSync, fsObj, [file, this.lines.join('\n')]);
          this.output.write(`Session saved to: ${file}\n`);
        } catch (err) {
          if (isRecord(err) && err.code === 'ERR_MISSING_ARGS' && typeof err.message === 'string') {
            this.output.write(`${err.message}\n`);
          } else {
            this.output.write(`Failed to save: ${file}\n`);
          }
        }
        this.displayPrompt();
      },
    });

    repl.defineCommand('load', {
      help: 'Load JS from a file into the REPL session',
      action(file: string) {
        try {
          if (file === '') {
            throw nodeError(TypeError, 'ERR_MISSING_ARGS', 'The "file" argument must be specified');
          }
          const statSync = fsObj.statSync;
          const readSync = fsObj.readFileSync;
          const stats =
            typeof statSync === 'function' ? Reflect.apply(statSync, fsObj, [file]) : null;
          if (
            isRecord(stats) &&
            typeof stats.isFile === 'function' &&
            stats.isFile() &&
            typeof readSync === 'function'
          ) {
            const content = String(Reflect.apply(readSync, fsObj, [file, 'utf8']));
            let wroteOk = false;
            this.editorMode = true;
            setReadlinePrompt(this, '');
            try {
              this.write(content);
              wroteOk = true;
            } finally {
              turnOffEditorMode(this);
              if (!wroteOk) this.clearBufferedCommand();
            }
            this.write('\n');
            return;
          }
          this.output.write(`Failed to load: ${file} is not a valid file\n`);
        } catch (err) {
          turnOffEditorMode(this);
          if (isRecord(err) && err.code === 'ERR_MISSING_ARGS' && typeof err.message === 'string') {
            this.output.write(`${err.message}\n`);
          } else {
            this.output.write(`Failed to load: ${file}\n`);
          }
        }
        this.displayPrompt();
      },
    });

    if (repl.terminal) {
      repl.defineCommand('editor', {
        help: 'Enter editor mode',
        action() {
          this.editorMode = true;
          setReadlinePrompt(this, '');
          this.output.write('// Entering editor mode (Ctrl+D to finish, Ctrl+C to cancel)\n');
        },
      });
    }
  }

  function start(
    prompt?: unknown,
    source?: unknown,
    evalArg?: unknown,
    useGlobal?: unknown,
    ignoreUndefined?: unknown,
    replMode?: unknown,
  ): ReplServerInstance {
    const constructed: unknown = Reflect.construct(REPLServer, [
      prompt,
      source,
      evalArg,
      useGlobal,
      ignoreUndefined,
      replMode,
    ]);
    // Invariant: `REPLServer` constructs a `ReplServerInstance`.
    return constructed as ReplServerInstance;
  }

  const replExports: Record<string, unknown> = {
    start,
    writer,
    REPLServer,
    REPL_MODE_SLOPPY,
    REPL_MODE_STRICT,
    Recoverable,
  };

  Object.defineProperty(replExports, 'builtinModules', {
    get: () => builtinLibs,
    set: (val: string[]) => {
      builtinLibs = val;
    },
    enumerable: false,
    configurable: true,
  });

  Object.defineProperty(replExports, '_builtinLibs', {
    get: () => builtinLibs,
    set: (val: string[]) => {
      builtinLibs = val;
    },
    enumerable: false,
    configurable: true,
  });

  return replExports;
}
