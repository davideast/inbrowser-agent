import { parse } from 'acorn';
import { decoder, encoder, fault, record } from './protocol';
import { resourceLimits } from './resource-policy';

function invalidType(message: string): TypeError {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' });
}

export type VmProgram = ReturnType<typeof parse>;
type AstNode = Record<string, unknown> & { type: string; start: number; end: number };

function isNode(value: unknown): value is AstNode {
  return (
    record(value) &&
    typeof value.type === 'string' &&
    typeof value.start === 'number' &&
    typeof value.end === 'number'
  );
}

export interface SnapshotScriptOptions {
  filename: string;
  label: string;
  lineOffset: number;
  columnOffset: number;
}

/** Validates script options and snapshots derived label so post-construction mutations have no effect. */
export function snapshotScriptOptions(options: unknown): SnapshotScriptOptions {
  let obj: unknown = options;
  if (obj === undefined) obj = {};
  if (typeof obj === 'string') obj = { filename: obj };
  if (!record(obj) || Array.isArray(obj))
    throw invalidType('VM options must be an object or filename');
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null)
    throw fault('ENOSYS', 'VM options with custom prototypes are not implemented');
  // Read each supported value once.
  const snap: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(obj)) {
    if (key === 'filename' || key === 'lineOffset' || key === 'columnOffset') {
      snap[key] = Reflect.get(obj, key);
      continue;
    }
    const val: unknown = Reflect.get(obj, key);
    if (typeof key === 'string' && val === undefined) continue;
    if (key === 'displayErrors' && typeof val === 'boolean') continue;
    if (key === 'displayErrors')
      throw invalidType('The "options.displayErrors" property must be of type boolean');
    if (key === 'breakOnSigint' && val === false) continue;
    if (key === 'breakOnSigint' && typeof val !== 'boolean')
      throw invalidType('The "options.breakOnSigint" property must be of type boolean');
    if (key === 'produceCachedData' && val === false) continue;
    if (key === 'produceCachedData' && typeof val !== 'boolean')
      throw invalidType('The "options.produceCachedData" property must be of type boolean');
    if (key === 'cachedData' && !ArrayBuffer.isView(val))
      throw invalidType(
        'The "options.cachedData" property must be an instance of Buffer, TypedArray, or DataView',
      );
    throw fault('ENOSYS', `Unsupported VM option ${String(key)}`);
  }
  const filename = snap.filename === undefined ? 'evalmachine.<anonymous>' : snap.filename;
  if (typeof filename !== 'string') throw invalidType('VM filename must be a string');
  const label = sourceLabel(filename);
  const { lineOffset, columnOffset } = checkOffsets(snap);
  return { filename, label, lineOffset, columnOffset };
}

export function extractSourceMapURL(code: string): string | undefined {
  let last: string | undefined;
  const re = /(?:^|\r|\n|\u2028|\u2029)\/\/[#@][ \t]+sourceMappingURL=([^\s]+)/g;
  for (;;) {
    const match = re.exec(code);
    if (!match) break;
    last = match[1];
  }
  return last;
}

export function parseVmScript(code: string): VmProgram {
  if (encoder.encode(code).length > resourceLimits().modules.sourceBytes)
    throw fault('E2BIG', 'VM source exceeds 8 MiB');
  return parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
}

/** Validates source, options and syntax. Returns the parsed program and its label. */
function parseVmSource(
  code: unknown,
  options: unknown,
  preSnap?: SnapshotScriptOptions,
): { program: VmProgram; label: string } {
  if (typeof code !== 'string') throw invalidType('VM source must be a string');
  if (encoder.encode(code).length > resourceLimits().modules.sourceBytes)
    throw fault('E2BIG', 'VM source exceeds 8 MiB');
  const { label } = preSnap ?? snapshotScriptOptions(options);
  // lineOffset/columnOffset are accepted diagnostic hints; browser sourceURL
  // labels do not apply them so raw stack positions remain browser ones.
  const program = parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
  return { program, label };
}

function checkOffsets(options: Record<string, unknown>): {
  lineOffset: number;
  columnOffset: number;
} {
  const out = { lineOffset: 0, columnOffset: 0 };
  for (const key of ['lineOffset', 'columnOffset'] as const) {
    const value = options[key] === undefined ? 0 : options[key];
    if (typeof value !== 'number') throw invalidType(`VM ${key} must be a number`);
    if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647)
      throw Object.assign(new RangeError(`VM ${key} must be a signed 32-bit integer`), {
        code: 'ERR_OUT_OF_RANGE',
      });
    out[key] = value;
  }
  return out;
}

/** The sourceURL comment that names guest source in browser stacks. */
function sourceLabel(filename: string): string {
  if (filename.length > 4096 || /[\r\n\u2028\u2029]/.test(filename))
    throw fault('ENOSYS', 'VM source labels require a single line of at most 4096 characters');
  return '\n//# sourceURL=' + encodeURI(decoder.decode(encoder.encode(filename)));
}

/**
 * Validate the entire tree before execution, including imports inside functions
 * that might be called later. Native browser import must not bypass the loader.
 */
export function rejectImports(program: VmProgram): void {
  const pending: unknown[] = [program];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const value of node) pending.push(value);
    } else if (record(node)) {
      if (node.type === 'ImportExpression')
        throw fault('ENOSYS', 'VM dynamic import callbacks are not implemented');
      for (const value of Object.values(node))
        if (typeof value === 'object' && value !== null) pending.push(value);
    }
  }
}

/** Throws the syntax and option errors `new vm.Script` reports at construction. */
export function checkVmSource(code: unknown, options: unknown = {}): SnapshotScriptOptions {
  if (typeof code !== 'string') throw invalidType('VM source must be a string');
  if (encoder.encode(code).length > resourceLimits().modules.sourceBytes)
    throw fault('E2BIG', 'VM source exceeds 8 MiB');
  const snap = snapshotScriptOptions(options);
  parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
  return snap;
}

function rejectLexicalTopLevel(program: VmProgram, kind: string): void {
  for (const statement of program.body) {
    if (
      statement.type === 'ClassDeclaration' ||
      (statement.type === 'VariableDeclaration' && statement.kind !== 'var')
    )
      throw fault(
        'ENOSYS',
        `VM ${kind} scripts cannot keep top-level let, const or class bindings between runs`,
      );
  }
}

export interface PreparedThisSource {
  source: string;
  label: string;
  filename: string;
  lineOffset: number;
  columnOffset: number;
  strict: boolean;
  vars: string[];
  declared: Set<string>;
}

export function prepareVmThisSource(
  code: unknown,
  options: unknown = {},
  preSnap?: SnapshotScriptOptions,
): PreparedThisSource {
  const snap = preSnap ?? snapshotScriptOptions(options);
  const { program, label } = parseVmSource(code, options, snap);
  rejectLexicalTopLevel(program, 'runInThisContext');
  rejectImports(program);
  const strict = strictBody(program.body);
  let source = String(code);
  const decls = scriptDeclarations(program);
  const declared = new Set([...decls.vars, ...decls.functions]);
  const vars = [...declared];
  if (strict && declared.size > 0) {
    source = rewriteTopDeclarations(source, program, true, true, undefined);
  }
  return {
    source,
    label,
    filename: snap.filename,
    lineOffset: snap.lineOffset,
    columnOffset: snap.columnOffset,
    strict,
    vars,
    declared,
  };
}

export function prepareVmSource(code: unknown, options: unknown = {}): string {
  const p = prepareVmThisSource(code, options);
  return p.source + p.label;
}

const FUNCTION_NODES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ClassDeclaration',
  'ClassExpression',
]);

function bindingNames(pattern: unknown, names: string[]): void {
  if (!record(pattern)) return;
  if (pattern.type === 'Identifier' && typeof pattern.name === 'string') names.push(pattern.name);
  else if (pattern.type === 'ObjectPattern' && Array.isArray(pattern.properties))
    for (const property of pattern.properties)
      bindingNames(
        record(property) && property.type === 'Property' ? property.value : property,
        names,
      );
  else if (pattern.type === 'ArrayPattern' && Array.isArray(pattern.elements))
    for (const element of pattern.elements) bindingNames(element, names);
  else if (pattern.type === 'AssignmentPattern') bindingNames(pattern.left, names);
  else if (pattern.type === 'RestElement') bindingNames(pattern.argument, names);
}

/**
 * A script's var-scoped declarations: `var` names anywhere outside functions and
 * classes, and function declarations directly in the script body. `nested`
 * records function declarations inside blocks (Annex B hoists them in sloppy mode).
 */
export function scriptDeclarations(program: VmProgram) {
  const vars: string[] = [];
  const functions: string[] = [];
  let nested = false;
  const visit = (node: unknown, top: boolean): void => {
    if (Array.isArray(node)) {
      for (const value of node) visit(value, top);
      return;
    }
    if (!record(node)) return;
    if (node.type === 'FunctionDeclaration') {
      if (!top) nested = true;
      else if (record(node.id) && typeof node.id.name === 'string') functions.push(node.id.name);
      return;
    }
    if (typeof node.type === 'string' && FUNCTION_NODES.has(node.type)) return;
    if (
      node.type === 'VariableDeclaration' &&
      node.kind === 'var' &&
      Array.isArray(node.declarations)
    )
      for (const declaration of node.declarations)
        if (record(declaration)) bindingNames(declaration.id, vars);
    for (const value of Object.values(node))
      if (typeof value === 'object' && value !== null) visit(value, false);
  };
  for (const statement of program.body) visit(statement, true);
  return { vars, functions, nested };
}

export function strictBody(statements: readonly unknown[]): boolean {
  for (const statement of statements) {
    if (!record(statement) || typeof statement.directive !== 'string') return false;
    if (statement.directive === 'use strict') return true;
  }
  return false;
}

interface SpanEdit {
  start: number;
  end: number;
  text: string;
}

function applyEdits(source: string, edits: SpanEdit[]): string {
  if (edits.length === 0) return source;
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let cur = 0;
  for (const e of edits) {
    if (e.start < cur) continue;
    out += source.slice(cur, e.start) + e.text;
    cur = e.end;
  }
  return out + source.slice(cur);
}

/**
 * Rewrites top-level function declarations to hoisted anonymous-function
 * assignments (so inner `f = x` targets the global slot and strict/async modes
 * have no hoist window race), and optionally rewrites top var-scope
 * declarations to assignments for strict script mode.
 */
export function rewriteTopDeclarations(
  source: string,
  program: VmProgram,
  rewriteVars: boolean,
  rewriteFns: boolean,
  holderKey: string | undefined,
  rewriteLexical = false,
): string {
  const edits: SpanEdit[] = [];
  const fnHoists: string[] = [];
  let directiveEnd = 0;
  let needSemi = false;
  let lastDirectiveIdx = -1;
  for (let i = 0; i < program.body.length; i++) {
    const st = program.body[i];
    if (record(st) && typeof st.directive === 'string') {
      directiveEnd = st.end;
      needSemi = source[st.end - 1] !== ';';
      lastDirectiveIdx = i;
    } else break;
  }

  if (rewriteFns) {
    for (const st of program.body) {
      if (st.type !== 'FunctionDeclaration') continue;
      const id = (st as unknown as Record<string, unknown>).id;
      if (!isNode(id) || typeof id.name !== 'string') continue;
      const name = id.name;
      // Strip the name between `function` / `*` and `(`.
      const anon = source.slice(st.start, id.start) + source.slice(id.end, st.end);
      fnHoists.push(
        holderKey
          ? `void ${holderKey}.df(${JSON.stringify(name)}, ${anon});`
          : `void (${name} = ${anon});`,
      );
      edits.push({ start: st.start, end: st.end, text: ';' });
    }
  }

  if (rewriteLexical && holderKey) {
    for (const st of program.body) {
      if (st.type === 'ClassDeclaration') {
        const id = (st as unknown as Record<string, unknown>).id;
        if (!isNode(id) || typeof id.name !== 'string') continue;
        const name = id.name;
        const expr = source.slice(st.start, st.end);
        edits.push({
          start: st.start,
          end: st.end,
          text: `void ${holderKey}.dl(${JSON.stringify(name)}, (${expr}), false);`,
        });
      } else if (st.type === 'VariableDeclaration' && st.kind !== 'var') {
        const isConst = st.kind === 'const';
        const decls = (st as unknown as { declarations?: AstNode[] }).declarations ?? [];
        const parts: string[] = [];
        let hasPattern = false;
        for (const d of decls) {
          const id = d.id as AstNode | undefined;
          if (!id) continue;
          if (id.type !== 'Identifier') {
            hasPattern = true;
            break;
          }
        }
        if (!hasPattern) {
          for (const d of decls) {
            const id = d.id as AstNode | undefined;
            const init = d.init as AstNode | null | undefined;
            if (!id || typeof (id as unknown as Record<string, unknown>).name !== 'string')
              continue;
            const name = String((id as unknown as Record<string, unknown>).name);
            const initSrc = init ? `(${source.slice(init.start, init.end)})` : 'undefined';
            parts.push(`${holderKey}.dl(${JSON.stringify(name)}, ${initSrc}, ${isConst})`);
          }
          edits.push({
            start: st.start,
            end: st.end,
            text: parts.length > 0 ? `void (${parts.join(', ')});` : ';',
          });
        } else {
          const names: string[] = [];
          for (const d of decls) bindingNames(d.id, names);
          const declSrc = source.slice(st.start, st.end);
          const defines = names
            .map((name) => `${holderKey}.dl(${JSON.stringify(name)}, ${name}, ${isConst})`)
            .join(', ');
          edits.push({
            start: st.start,
            end: st.end,
            text: `{ ${declSrc}${declSrc.endsWith(';') ? '' : ';'} void (${defines}); }`,
          });
        }
      }
    }
  }

  let lastRewrittenVarEnd = -1;
  if (rewriteVars) {
    const visit = (node: unknown, parentType?: string, parentKey?: string): void => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item, parentType, parentKey);
        return;
      }
      if (!isNode(node)) return;
      if (FUNCTION_NODES.has(node.type)) return;
      if (
        node.type === 'VariableDeclaration' &&
        node.kind === 'var' &&
        Array.isArray(node.declarations)
      ) {
        const decls = node.declarations as AstNode[];
        if (
          parentKey === 'left' &&
          (parentType === 'ForInStatement' || parentType === 'ForOfStatement')
        ) {
          const id = decls[0]?.id as AstNode | undefined;
          if (id)
            edits.push({ start: node.start, end: node.end, text: source.slice(id.start, id.end) });
          return;
        }
        const parts: string[] = [];
        for (const d of decls) {
          const init = d.init as AstNode | null | undefined;
          const id = d.id as AstNode | undefined;
          if (init && id) {
            const assign = `${source.slice(id.start, id.end)} = (${source.slice(init.start, init.end)})`;
            parts.push(id.type === 'ObjectPattern' ? `(${assign})` : assign);
          }
        }
        if (parentKey === 'init' && parentType === 'ForStatement') {
          edits.push({ start: node.start, end: node.end, text: parts.join(', ') });
        } else if (parts.length === 0) {
          edits.push({ start: node.start, end: node.end, text: ';' });
        } else {
          if (node.end > lastRewrittenVarEnd) lastRewrittenVarEnd = node.end;
          edits.push({ start: node.start, end: node.end, text: `void (${parts.join(', ')});` });
        }
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === 'object' && v !== null) visit(v, node.type, k);
      }
    };
    for (const st of program.body) visit(st, 'Program', 'body');
  }

  // Preserve completion when a trailing top-level expression/directive would
  // otherwise be overwritten by hoisted or var-init `void (...)` statements.
  let suffix = '';
  let localCv = '';
  if (fnHoists.length > 0 || lastRewrittenVarEnd >= 0) {
    let lastIdx = -1;
    for (let i = program.body.length - 1; i >= 0; i--) {
      const st = program.body[i];
      if (st.type === 'EmptyStatement') continue;
      if (rewriteFns && st.type === 'FunctionDeclaration') continue;
      if (rewriteVars && st.type === 'VariableDeclaration' && st.kind === 'var') continue;
      lastIdx = i;
      break;
    }
    if (lastIdx >= 0) {
      const st = program.body[lastIdx];
      const clobbered =
        (fnHoists.length > 0 && lastIdx <= lastDirectiveIdx) || lastRewrittenVarEnd > st.end;
      if (clobbered && st.type === 'ExpressionStatement') {
        const expr = (st as unknown as Record<string, unknown>).expression;
        if (lastIdx <= lastDirectiveIdx && isNode(expr) && expr.type === 'Literal') {
          suffix = `\n;${source.slice(expr.start, expr.end)};`;
        } else if (isNode(expr)) {
          const base = holderKey ? `${holderKey}_c` : '__vmCv';
          let n = 0;
          while (source.includes(`${base}${n}`)) n++;
          const cv = `${base}${n}`;
          localCv = `let ${cv};`;
          edits.push({ start: expr.start, end: expr.start, text: `(${cv} = (` });
          edits.push({ start: expr.end, end: expr.end, text: '))' });
          suffix = `\n;${cv};`;
        }
      }
    }
  }

  if (fnHoists.length > 0 || localCv) {
    const prefix = (needSemi ? ';' : '') + localCv + fnHoists.join('');
    edits.unshift({ start: directiveEnd, end: directiveEnd, text: prefix });
  }
  return applyEdits(source, edits) + suffix;
}

export interface VmContextSource {
  /** Raw source text (without sourceURL), ready for hoist-rewrite + compile. */
  source: string;
  label: string;
  filename: string;
  lineOffset: number;
  columnOffset: number;
  strict: boolean;
  /** Top-level function declarations. */
  functions: string[];
  /** Top-level var declarations. */
  vars: string[];
  /** Top-level let/const/class declarations persisted per context. */
  lexicals: string[];
  /** Every var-scoped name the guest declared, so compiler-added ones can be told apart. */
  declared: Set<string>;
}

/**
 * The context-evaluation policy: var, function, and persistent let/const/class
 * declarations (sloppy or strict), control flow and expressions. Sloppy
 * block-level function hoisting rejects with ENOSYS before any effect.
 */
export function prepareVmContextSource(
  code: unknown,
  options: unknown = {},
  preSnap?: SnapshotScriptOptions,
): VmContextSource {
  const snap = preSnap ?? snapshotScriptOptions(options);
  const { program, label } = parseVmSource(code, options, snap);
  const strict = strictBody(program.body);
  const { vars, functions, nested } = scriptDeclarations(program);
  if (nested && !strict)
    throw fault('ENOSYS', 'VM context scripts with block-level function declarations');
  rejectImports(program);
  const lexicals: string[] = [];
  for (const statement of program.body) {
    if (statement.type === 'ClassDeclaration') {
      const id = (statement as unknown as Record<string, unknown>).id;
      if (isNode(id) && typeof id.name === 'string') lexicals.push(id.name);
    } else if (
      statement.type === 'VariableDeclaration' &&
      statement.kind !== 'var' &&
      Array.isArray(statement.declarations)
    ) {
      for (const declaration of statement.declarations) {
        if (record(declaration)) bindingNames(declaration.id, lexicals);
      }
    }
  }
  return {
    source: String(code),
    label,
    filename: snap.filename,
    lineOffset: snap.lineOffset,
    columnOffset: snap.columnOffset,
    strict,
    functions,
    vars,
    lexicals,
    declared: new Set([...vars, ...functions, ...lexicals]),
  };
}

/** Names a compiler added at the top of `compiled` that the guest did not declare. */
export function addedDeclarations(compiled: string, declared: ReadonlySet<string>): Set<string> {
  const program = parse(compiled, { ecmaVersion: 'latest', sourceType: 'script' });
  const { vars, functions } = scriptDeclarations(program);
  return new Set([...vars, ...functions].filter((name) => !declared.has(name)));
}

/** Rewrites top-level compiler-injected `var __foo` bindings to `let` so sloppy indirect eval keeps them scoped. */
export function localizeAddedVars(compiled: string, added: ReadonlySet<string>): string {
  if (added.size === 0) return compiled;
  const program = parse(compiled, { ecmaVersion: 'latest', sourceType: 'script' });
  const edits: SpanEdit[] = [];
  for (const st of program.body) {
    if (st.type !== 'VariableDeclaration' || st.kind !== 'var') continue;
    const names: string[] = [];
    for (const d of st.declarations) bindingNames(d.id, names);
    if (names.length > 0 && names.every((n) => added.has(n))) {
      edits.push({ start: st.start, end: st.start + 3, text: 'let' });
    }
  }
  return applyEdits(compiled, edits);
}

interface InsEdit {
  pos: number;
  end: number;
  text: string;
  // Ordering at same pos: closes (-2M), opens (-1M outer-first), replaces (0).
  order: number;
}

function findCallOpenParen(source: string, from: number, limit: number): number {
  let i = from;
  while (i < limit) {
    const ch = source.charCodeAt(i);
    if (ch === 40) return i; // (
    if (ch === 41 || /\s/.test(source[i])) {
      i++;
      continue;
    }
    if (ch === 47 && source.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < limit && !/[\r\n\u2028\u2029]/.test(source[i])) i++;
      continue;
    }
    if (ch === 47 && source.charCodeAt(i + 1) === 42) {
      const close = source.indexOf('*/', i + 2);
      if (close < 0 || close >= limit) return -1;
      i = close + 2;
      continue;
    }
    return -1;
  }
  return -1;
}

/**
 * Post-compile transform for with(scope) context evaluation: typeof undeclared
 * guard, strict undeclared-assignment interception, `this` normalization,
 * bare-call unbinding, and direct-eval source interception.
 */
export function rewriteVmRuntime(
  source: string,
  holderKey: string,
  skipNames: ReadonlySet<string>,
  helperPrefix: string,
  baseStrict: boolean,
  baseThisStrict = baseStrict,
  baseInWith = false,
  baseAtTop = true,
): string {
  const program = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const edits: InsEdit[] = [];
  let seq = 0;
  const wrap = (node: AstNode, before: string, after: string): void => {
    const id = ++seq;
    edits.push({ pos: node.start, end: node.start, text: before, order: -1_000_000 + id });
    edits.push({ pos: node.end, end: node.end, text: after, order: -2_000_000 - id });
  };
  const replace = (node: AstNode, text: string): void => {
    edits.push({ pos: node.start, end: node.end, text, order: 0 });
  };
  const isSkipped = (name: string): boolean =>
    name === holderKey ||
    name.startsWith(holderKey + '_') ||
    skipNames.has(name) ||
    name.startsWith(helperPrefix);

  const fnStrict = (node: AstNode, outer: boolean): boolean => {
    if (outer) return true;
    const body = node.body;
    if (isNode(body) && body.type === 'BlockStatement' && Array.isArray(body.body)) {
      return strictBody(body.body);
    }
    return false;
  };

  const rewriteStrictTarget = (
    pat: unknown,
    st: boolean,
    ts: boolean,
    iw: boolean,
    top: boolean,
  ): void => {
    if (!isNode(pat)) return;
    if (pat.type === 'Identifier' && typeof pat.name === 'string') {
      if (!isSkipped(pat.name)) {
        const n = pat.name;
        const p = `${holderKey}_v`;
        replace(pat, `${holderKey}.sr((${p}) => ${n} = ${p}).v`);
      }
      return;
    }
    if (pat.type === 'ArrayPattern' && Array.isArray(pat.elements)) {
      for (const el of pat.elements) rewriteStrictTarget(el, st, ts, iw, top);
      return;
    }
    if (pat.type === 'ObjectPattern' && Array.isArray(pat.properties)) {
      for (const prop of pat.properties) {
        if (!isNode(prop)) continue;
        if (prop.type === 'RestElement') {
          rewriteStrictTarget(prop.argument, st, ts, iw, top);
          continue;
        }
        if (prop.computed) visit(prop.key, st, ts, iw, top);
        const val = prop.value;
        if (prop.shorthand && isNode(val)) {
          if (val.type === 'Identifier' && typeof val.name === 'string' && !isSkipped(val.name)) {
            const n = val.name;
            const p = `${holderKey}_v`;
            replace(prop, `${n}: ${holderKey}.sr((${p}) => ${n} = ${p}).v`);
            continue;
          }
          if (
            val.type === 'AssignmentPattern' &&
            isNode(val.left) &&
            val.left.type === 'Identifier' &&
            typeof val.left.name === 'string' &&
            !isSkipped(val.left.name)
          ) {
            const id = ++seq;
            edits.push({
              pos: prop.start,
              end: prop.start,
              text: `${val.left.name}: `,
              order: -1_000_000 + id,
            });
            rewriteStrictTarget(val, st, ts, iw, top);
            continue;
          }
        }
        rewriteStrictTarget(val, st, ts, iw, top);
      }
      return;
    }
    if (pat.type === 'AssignmentPattern') {
      rewriteStrictTarget(pat.left, st, ts, iw, top);
      if (
        isNode(pat.left) &&
        pat.left.type === 'Identifier' &&
        typeof pat.left.name === 'string' &&
        !isSkipped(pat.left.name) &&
        isAnonFnLike(pat.right) &&
        isNode(pat.right)
      ) {
        wrap(pat.right, `${holderKey}.nm(`, `, ${JSON.stringify(pat.left.name)})`);
      }
      visit(pat.right, st, ts, iw, top);
      return;
    }
    if (pat.type === 'RestElement') {
      rewriteStrictTarget(pat.argument, st, ts, iw, top);
      return;
    }
    // MemberExpression target etc.
    visit(pat, st, ts, iw, top);
  };

  const isAnonFnLike = (node: unknown): boolean =>
    isNode(node) &&
    (node.type === 'ArrowFunctionExpression' ||
      ((node.type === 'FunctionExpression' || node.type === 'ClassExpression') && !node.id));

  const visit = (value: unknown, st: boolean, ts: boolean, iw: boolean, top: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, st, ts, iw, top);
      return;
    }
    if (!isNode(value)) return;
    const ty = value.type;

    if (ty === 'FunctionDeclaration' || ty === 'FunctionExpression') {
      const inner = fnStrict(value, st);
      visit(value.params, inner, inner, iw, false);
      visit(value.body, inner, inner, iw, false);
      return;
    }
    if (ty === 'ArrowFunctionExpression') {
      const inner = fnStrict(value, st);
      visit(value.params, inner, ts, iw, false);
      visit(value.body, inner, ts, iw, false);
      return;
    }
    if (ty === 'ClassDeclaration' || ty === 'ClassExpression') {
      // Class bodies/extends are strict, but extends and computed keys inherit outer this.
      visit(value.superClass, true, ts, iw, false);
      const body = value.body;
      if (isNode(body) && Array.isArray(body.body)) {
        for (const el of body.body) {
          if (!isNode(el)) continue;
          if (el.type === 'StaticBlock') {
            visit(el.body, true, true, iw, false);
          } else {
            if (el.computed) visit(el.key, true, ts, iw, false);
            visit(el.value, true, true, iw, false);
          }
        }
      }
      return;
    }
    if (ty === 'WithStatement') {
      visit(value.object, st, ts, iw, top);
      visit(value.body, st, ts, true, top);
      return;
    }
    if (ty === 'ThisExpression') {
      if (!ts) replace(value, `(${holderKey}.th(this))`);
      else if (!top) replace(value, `(${holderKey}.st(this))`);
      return;
    }
    if (
      ty === 'UnaryExpression' &&
      value.operator === 'typeof' &&
      isNode(value.argument) &&
      value.argument.type === 'Identifier' &&
      typeof value.argument.name === 'string' &&
      !isSkipped(value.argument.name)
    ) {
      wrap(value, `${holderKey}.tof(${JSON.stringify(value.argument.name)}, () => `, ')');
      return;
    }
    if (st && ty === 'AssignmentExpression' && value.operator === '=') {
      rewriteStrictTarget(value.left, st, ts, iw, top);
      if (
        isNode(value.left) &&
        value.left.type === 'Identifier' &&
        typeof value.left.name === 'string' &&
        !isSkipped(value.left.name) &&
        isAnonFnLike(value.right) &&
        isNode(value.right)
      ) {
        wrap(value.right, `${holderKey}.nm(`, `, ${JSON.stringify(value.left.name)})`);
      }
      visit(value.right, st, ts, iw, top);
      return;
    }
    if (
      st &&
      (ty === 'ForInStatement' || ty === 'ForOfStatement') &&
      isNode(value.left) &&
      value.left.type !== 'VariableDeclaration'
    ) {
      rewriteStrictTarget(value.left, st, ts, iw, top);
      visit(value.right, st, ts, iw, top);
      visit(value.body, st, ts, iw, top);
      return;
    }
    if (
      ty === 'CallExpression' &&
      isNode(value.callee) &&
      value.callee.type === 'Identifier' &&
      value.callee.name === 'eval' &&
      value.optional !== true &&
      Array.isArray(value.arguments)
    ) {
      const args = value.arguments as AstNode[];
      const hasSpread = args.some((a) => isNode(a) && a.type === 'SpreadElement');
      if (hasSpread) {
        // Spread invocation is indirect in JS/V8; unbind callee when outside user with.
        if (!iw) wrap(value.callee, '(0, ', ')');
        visit(args, st, ts, iw, top);
        return;
      }
      const openIdx = findCallOpenParen(source, value.callee.end, value.end);
      if (openIdx !== -1) {
        const b = (x: boolean) => (x ? 'true' : 'false');
        edits.push({
          pos: value.start,
          end: openIdx + 1,
          text: `(${holderKey}.ds(eval, [`,
          order: 0,
        });
        const fallback = iw ? `eval(...${holderKey}.dnp())` : `${holderKey}.dni()`;
        edits.push({
          pos: value.end - 1,
          end: value.end,
          text: `]) ? eval(${holderKey}.dp(${b(st)}, ${b(ts)}, ${b(iw)}, ${b(top)})) : ${fallback})`,
          order: 0,
        });
        visit(args, st, ts, iw, top);
        return;
      }
    }
    if (!iw && (ty === 'CallExpression' || ty === 'TaggedTemplateExpression')) {
      const target = ty === 'CallExpression' ? value.callee : value.tag;
      if (
        isNode(target) &&
        target.type === 'Identifier' &&
        typeof target.name === 'string' &&
        !isSkipped(target.name)
      ) {
        wrap(target, '(0, ', ')');
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (k === 'start' || k === 'end' || k === 'type') continue;
      if (typeof v === 'object' && v !== null) visit(v, st, ts, iw, top);
    }
  };

  const scriptStrict = baseStrict || strictBody(program.body);
  // Top-level this is already bound to the context global; inner eval inherits caller this-binding.
  const scriptThisStrict = baseAtTop ? true : baseThisStrict;
  for (const st of program.body) {
    if (
      skipNames.size > 0 &&
      st.type === 'VariableDeclaration' &&
      (st.kind === 'var' || st.kind === 'let')
    ) {
      const names: string[] = [];
      for (const d of st.declarations) bindingNames(d.id, names);
      if (names.length > 0 && names.every((n) => skipNames.has(n))) continue;
    }
    visit(st, scriptStrict, scriptThisStrict, baseInWith, baseAtTop);
  }

  if (edits.length === 0) return source;
  edits.sort((a, b) => a.pos - b.pos || a.order - b.order);
  let out = '';
  let cur = 0;
  for (const e of edits) {
    if (e.pos < cur) continue;
    out += source.slice(cur, e.pos) + e.text;
    cur = e.end;
  }
  return out + source.slice(cur);
}

export interface VmFunctionSource {
  source: string;
  label: string;
  strict: boolean;
  declared: Set<string>;
}

/**
 * `vm.compileFunction` source: one parenthesized function expression whose
 * parameters and body must be exactly the ones given, so neither can close the
 * wrapper early.
 */
export function prepareVmFunctionSource(
  code: string,
  params: string[],
  filename: string,
  offsets: Record<string, unknown>,
): VmFunctionSource {
  if (encoder.encode(code).length > resourceLimits().modules.sourceBytes)
    throw fault('E2BIG', 'VM source exceeds 8 MiB');
  const label = filename === '' ? '' : sourceLabel(filename);
  checkOffsets(offsets);
  const header = `(function (${params.join(', ')}) {\n`;
  const source = header + code + '\n})';
  const program = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const statement = program.body[0];
  const expression = statement?.type === 'ExpressionStatement' ? statement.expression : undefined;
  if (
    program.body.length !== 1 ||
    expression?.type !== 'FunctionExpression' ||
    expression.body.start !== header.length - 2 ||
    expression.body.end !== source.length - 1 ||
    expression.params.length !== params.length ||
    expression.params.some(
      (param, index) => param.type !== 'Identifier' || param.name !== params[index],
    )
  )
    throw new SyntaxError('Invalid compileFunction parameters or body');
  rejectImports(program);
  return { source, label, strict: strictBody(expression.body.body), declared: new Set() };
}
