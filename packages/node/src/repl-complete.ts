import { parse as acornParse } from 'acorn';
import { isTrackedGuestProxy } from './node-internal/internal-binding';
import { isProxy } from './node-internal/util/types';

export interface ReplCompleteOptions {
  context: Record<string, unknown>;
  vmGlobal?: unknown;
  commands: Record<string, unknown>;
  builtinModules: readonly string[];
  editorMode: boolean;
  isProxyFn?: (value: unknown) => boolean;
}

interface AstNodeLike {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

type EvalOutcome = { ok: true; value: unknown } | { ok: false };

const LARGE_INDEXED_THRESHOLD = 1024;

const DEPRECATED_OBJECT_PROPS = new Set([
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

const JS_KEYWORDS = [
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'let',
  'new',
  'null',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
] as const;

const IDENT_RE = /^(?:[\p{ID_Start}$_])(?:[\p{ID_Continue}$\u200c\u200d])*$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isObjectOrFunction(value: unknown): value is object {
  return (value !== null && typeof value === 'object') || typeof value === 'function';
}

function isAstNode(value: unknown): value is AstNodeLike {
  return (
    isRecord(value) &&
    typeof value.type === 'string' &&
    typeof value.start === 'number' &&
    typeof value.end === 'number'
  );
}

function isIdentChar(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return /[\p{ID_Continue}\u200c\u200d]/u.test(ch);
}

function isValidCompletionIdentifier(name: string): boolean {
  if (name.length === 0) return false;
  const first = name.charCodeAt(0);
  if (first >= 48 && first <= 57) return false;
  return IDENT_RE.test(name);
}

function commonPrefix(strings: readonly string[]): string {
  if (strings.length === 0) return '';
  let prefix = strings[0];
  for (let i = 1; i < strings.length; i++) {
    const candidate = strings[i];
    let j = 0;
    const limit = Math.min(prefix.length, candidate.length);
    while (j < limit && prefix[j] === candidate[j]) j++;
    prefix = prefix.slice(0, j);
    if (prefix.length === 0) break;
  }
  return prefix;
}

const MAX_AST_DEPTH = 32;
const MAX_PROTO_DEPTH = 32;

function defaultProxyCheck(value: unknown): boolean {
  return isTrackedGuestProxy(value) || isProxy(value);
}

function isBlockedProxy(
  target: unknown,
  vmGlobal: unknown,
  isProxyFn: (value: unknown) => boolean,
): boolean {
  return isObjectOrFunction(target) && target !== vmGlobal && isProxyFn(target);
}

function safeGetDataProperty(
  target: unknown,
  key: string,
  vmGlobal: unknown,
  isProxyFn: (value: unknown) => boolean,
): EvalOutcome {
  if (target === null || target === undefined) return { ok: false };
  const root = isObjectOrFunction(target) ? target : Object(target);
  let cur: object | null = root;
  for (let depth = 0; cur !== null && depth < MAX_PROTO_DEPTH; depth++) {
    if (isBlockedProxy(cur, vmGlobal, isProxyFn)) return { ok: false };
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Reflect.getOwnPropertyDescriptor(cur, key);
    } catch {
      return { ok: false };
    }
    if (desc !== undefined) {
      if ('value' in desc) return { ok: true, value: desc.value };
      // Never invoke accessor getters during completion.
      return { ok: false };
    }
    try {
      cur = Reflect.getPrototypeOf(cur);
    } catch {
      return { ok: false };
    }
  }
  return { ok: false };
}

function resolveIdentifier(
  name: string,
  context: Record<string, unknown>,
  vmGlobal: unknown,
  isProxyFn: (value: unknown) => boolean,
): EvalOutcome {
  if (name === 'undefined') return { ok: true, value: undefined };
  const direct = safeGetDataProperty(context, name, vmGlobal, isProxyFn);
  if (direct.ok) return direct;
  // Do not shadow explicit getters/properties defined directly on `context`.
  try {
    if (Reflect.getOwnPropertyDescriptor(context, name) !== undefined) {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }
  if (vmGlobal !== undefined) {
    return safeGetDataProperty(vmGlobal, name, vmGlobal, isProxyFn);
  }
  return { ok: false };
}

function evalBinaryOp(op: string, left: unknown, right: unknown): EvalOutcome {
  const lhs = left as number;
  const rhs = right as number;
  switch (op) {
    case '+':
      return { ok: true, value: (left as string) + (right as string) };
    case '-':
      return { ok: true, value: lhs - rhs };
    case '*':
      return { ok: true, value: lhs * rhs };
    case '/':
      return { ok: true, value: lhs / rhs };
    case '%':
      return { ok: true, value: lhs % rhs };
    case '**':
      return { ok: true, value: lhs ** rhs };
    case '==':
      // biome-ignore lint/suspicious/noDoubleEquals: faithful JS operator semantics
      return { ok: true, value: left == right };
    case '!=':
      // biome-ignore lint/suspicious/noDoubleEquals: faithful JS operator semantics
      return { ok: true, value: left != right };
    case '===':
      return { ok: true, value: left === right };
    case '!==':
      return { ok: true, value: left !== right };
    case '<':
      return { ok: true, value: lhs < rhs };
    case '<=':
      return { ok: true, value: lhs <= rhs };
    case '>':
      return { ok: true, value: lhs > rhs };
    case '>=':
      return { ok: true, value: lhs >= rhs };
    case '<<':
      return { ok: true, value: lhs << rhs };
    case '>>':
      return { ok: true, value: lhs >> rhs };
    case '>>>':
      return { ok: true, value: lhs >>> rhs };
    case '&':
      return { ok: true, value: lhs & rhs };
    case '|':
      return { ok: true, value: lhs | rhs };
    case '^':
      return { ok: true, value: lhs ^ rhs };
    default:
      return { ok: false };
  }
}

function evalAstNode(
  node: unknown,
  context: Record<string, unknown>,
  vmGlobal: unknown,
  isProxyFn: (value: unknown) => boolean,
  depth: number,
): EvalOutcome {
  if (depth > MAX_AST_DEPTH || !isAstNode(node)) return { ok: false };

  switch (node.type) {
    case 'ChainExpression':
    case 'ParenthesizedExpression':
      return evalAstNode(node.expression, context, vmGlobal, isProxyFn, depth + 1);

    case 'Literal':
      return { ok: true, value: node.value };

    case 'Identifier':
      return typeof node.name === 'string'
        ? resolveIdentifier(node.name, context, vmGlobal, isProxyFn)
        : { ok: false };

    case 'TemplateLiteral': {
      const quasis = Array.isArray(node.quasis) ? node.quasis : [];
      const expressions = Array.isArray(node.expressions) ? node.expressions : [];
      if (quasis.length !== expressions.length + 1) return { ok: false };
      let out = '';
      for (let i = 0; i < quasis.length; i++) {
        const quasi = quasis[i];
        const valueRec = isRecord(quasi) && isRecord(quasi.value) ? quasi.value : undefined;
        const cooked = valueRec?.cooked;
        if (typeof cooked !== 'string') return { ok: false };
        out += cooked;
        if (i < expressions.length) {
          const inner = evalAstNode(expressions[i], context, vmGlobal, isProxyFn, depth + 1);
          if (!inner.ok || typeof inner.value === 'symbol') return { ok: false };
          out += String(inner.value);
        }
      }
      return { ok: true, value: out };
    }

    case 'ArrayExpression': {
      const elements = Array.isArray(node.elements) ? node.elements : [];
      const arr: unknown[] = [];
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        if (el === null) {
          arr.length += 1;
          continue;
        }
        if (isAstNode(el) && el.type === 'SpreadElement') return { ok: false };
        const evaluated = evalAstNode(el, context, vmGlobal, isProxyFn, depth + 1);
        if (!evaluated.ok) return { ok: false };
        arr.push(evaluated.value);
      }
      return { ok: true, value: arr };
    }

    case 'UnaryExpression': {
      const arg = evalAstNode(node.argument, context, vmGlobal, isProxyFn, depth + 1);
      if (!arg.ok) return { ok: false };
      switch (node.operator) {
        case '!':
          return { ok: true, value: !arg.value };
        case '+':
          return typeof arg.value === 'symbol'
            ? { ok: false }
            : { ok: true, value: +Number(arg.value) };
        case '-':
          return typeof arg.value === 'symbol'
            ? { ok: false }
            : { ok: true, value: -Number(arg.value) };
        case '~':
          return typeof arg.value === 'symbol'
            ? { ok: false }
            : { ok: true, value: ~(arg.value as number) };
        case 'typeof':
          return { ok: true, value: typeof arg.value };
        case 'void':
          return { ok: true, value: undefined };
        default:
          return { ok: false };
      }
    }

    case 'BinaryExpression': {
      const left = evalAstNode(node.left, context, vmGlobal, isProxyFn, depth + 1);
      if (!left.ok) return { ok: false };
      const right = evalAstNode(node.right, context, vmGlobal, isProxyFn, depth + 1);
      if (!right.ok) return { ok: false };
      if (typeof left.value === 'symbol' || typeof right.value === 'symbol') return { ok: false };
      if (isObjectOrFunction(left.value) || isObjectOrFunction(right.value)) {
        if (
          node.operator !== '===' &&
          node.operator !== '!==' &&
          node.operator !== '==' &&
          node.operator !== '!='
        ) {
          return { ok: false };
        }
      }
      return typeof node.operator === 'string'
        ? evalBinaryOp(node.operator, left.value, right.value)
        : { ok: false };
    }

    case 'LogicalExpression': {
      const left = evalAstNode(node.left, context, vmGlobal, isProxyFn, depth + 1);
      if (!left.ok) return { ok: false };
      if (node.operator === '&&') {
        return left.value ? evalAstNode(node.right, context, vmGlobal, isProxyFn, depth + 1) : left;
      }
      if (node.operator === '||') {
        return left.value ? left : evalAstNode(node.right, context, vmGlobal, isProxyFn, depth + 1);
      }
      if (node.operator === '??') {
        return left.value !== null && left.value !== undefined
          ? left
          : evalAstNode(node.right, context, vmGlobal, isProxyFn, depth + 1);
      }
      return { ok: false };
    }

    case 'ConditionalExpression': {
      const test = evalAstNode(node.test, context, vmGlobal, isProxyFn, depth + 1);
      if (!test.ok) return { ok: false };
      return evalAstNode(
        test.value ? node.consequent : node.alternate,
        context,
        vmGlobal,
        isProxyFn,
        depth + 1,
      );
    }

    case 'MemberExpression': {
      const objRes = evalAstNode(node.object, context, vmGlobal, isProxyFn, depth + 1);
      if (!objRes.ok || objRes.value === null || objRes.value === undefined) return { ok: false };
      if (isBlockedProxy(objRes.value, vmGlobal, isProxyFn)) return { ok: false };
      let key: string;
      if (node.computed) {
        const keyRes = evalAstNode(node.property, context, vmGlobal, isProxyFn, depth + 1);
        if (!keyRes.ok) return { ok: false };
        if (
          typeof keyRes.value !== 'string' &&
          typeof keyRes.value !== 'number' &&
          typeof keyRes.value !== 'boolean'
        ) {
          return { ok: false };
        }
        key = String(keyRes.value);
      } else if (
        isAstNode(node.property) &&
        node.property.type === 'Identifier' &&
        typeof node.property.name === 'string'
      ) {
        key = node.property.name;
      } else {
        return { ok: false };
      }
      return safeGetDataProperty(objRes.value, key, vmGlobal, isProxyFn);
    }

    default:
      return { ok: false };
  }
}

function evalExpressionSafely(
  exprSrc: string,
  context: Record<string, unknown>,
  vmGlobal: unknown,
  isProxyFn: (value: unknown) => boolean,
): EvalOutcome {
  let ast: unknown;
  try {
    ast = acornParse(exprSrc, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch {
    return { ok: false };
  }
  if (!isAstNode(ast) || !Array.isArray(ast.body) || ast.body.length !== 1) {
    return { ok: false };
  }
  const stmt = ast.body[0];
  if (!isAstNode(stmt) || stmt.type !== 'ExpressionStatement') {
    return { ok: false };
  }
  return evalAstNode(stmt.expression, context, vmGlobal, isProxyFn, 0);
}

function skipBalancedBackward(line: string, closeIdx: number): number {
  const closeCh = line[closeIdx];
  const openCh = closeCh === ']' ? '[' : '(';
  let depth = 1;
  let i = closeIdx - 1;
  while (i >= 0) {
    const ch = line[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quoteStart = findStringStartBackward(line, i);
      if (quoteStart < 0) return -1;
      i = quoteStart - 1;
      continue;
    }
    if (ch === closeCh) depth++;
    else if (ch === openCh) {
      depth--;
      if (depth === 0) return i;
    }
    i--;
  }
  return -1;
}

function findStringStartBackward(line: string, endQuoteIdx: number): number {
  const quote = line[endQuoteIdx];
  let braceDepth = 0;
  for (let i = endQuoteIdx - 1; i >= 0; i--) {
    const ch = line[i];
    // Count preceding backslashes to know whether this quote is escaped.
    let backslashes = 0;
    for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) backslashes++;
    const escaped = (backslashes & 1) === 1;
    if (escaped) continue;
    if (quote === '`') {
      if (ch === '}') {
        braceDepth++;
        continue;
      }
      if (ch === '{' && braceDepth > 0 && i > 0 && line[i - 1] === '$') {
        braceDepth--;
        i--;
        continue;
      }
    }
    if (braceDepth === 0 && ch === quote) return i;
  }
  return -1;
}

function scanExpressionStart(line: string, exprEnd: number): number {
  let pos = exprEnd;
  while (pos > 0) {
    const last = line[pos - 1];
    if (last === ']' || last === ')') {
      const openIdx = skipBalancedBackward(line, pos - 1);
      if (openIdx < 0) return -1;
      pos = openIdx;
      if (pos >= 2 && line.slice(pos - 2, pos) === '?.') {
        pos -= 2;
        continue;
      }
      if (pos >= 1 && line[pos - 1] === '.') return -1;
      if (
        pos >= 1 &&
        (line[pos - 1] === ']' || line[pos - 1] === ')' || isIdentChar(line[pos - 1]))
      ) {
        continue;
      }
      return pos;
    }
    if (last === "'" || last === '"' || last === '`') {
      const startQuote = findStringStartBackward(line, pos - 1);
      if (startQuote < 0) return -1;
      if (startQuote >= 1 && line[startQuote - 1] === '.') return -1;
      return startQuote;
    }
    if (last === '.' && pos >= 2 && line[pos - 2] >= '0' && line[pos - 2] <= '9') {
      let numStart = pos - 2;
      while (numStart > 0 && line[numStart - 1] >= '0' && line[numStart - 1] <= '9') numStart--;
      if (numStart > 0 && isIdentChar(line[numStart - 1])) return -1;
      return numStart;
    }
    if (isIdentChar(last)) {
      let idStart = pos - 1;
      while (idStart > 0 && isIdentChar(line[idStart - 1])) idStart--;
      pos = idStart;
      if (pos >= 2 && line.slice(pos - 2, pos) === '?.') {
        pos -= 2;
        continue;
      }
      if (pos >= 1 && line[pos - 1] === '.') {
        pos -= 1;
        continue;
      }
      return pos;
    }
    return -1;
  }
  return pos;
}

function collectOwnIdentifierKeys(cur: object): string[] {
  let rawNames: string[];
  let startIndex = 0;
  try {
    if (ArrayBuffer.isView(cur) && !(cur instanceof DataView)) {
      const viewLen = Reflect.get(cur, 'length');
      if (typeof viewLen === 'number' && viewLen > LARGE_INDEXED_THRESHOLD) {
        // Object.keys is ~3x faster than getOwnPropertyNames for huge TypedArrays/Buffers.
        rawNames = Object.keys(cur);
        startIndex = viewLen;
      } else {
        rawNames = Object.getOwnPropertyNames(cur);
        if (typeof viewLen === 'number' && viewLen > 0) startIndex = viewLen;
      }
    } else if (Array.isArray(cur) && cur.length > LARGE_INDEXED_THRESHOLD) {
      rawNames = Object.keys(cur);
    } else {
      rawNames = Object.getOwnPropertyNames(cur);
    }
  } catch {
    return [];
  }
  const omitDeprecated = cur === Object.prototype;
  const result: string[] = [];
  for (let i = startIndex; i < rawNames.length; i++) {
    const key = rawNames[i];
    if (omitDeprecated && DEPRECATED_OBJECT_PROPS.has(key)) continue;
    if (isValidCompletionIdentifier(key)) result.push(key);
  }
  return result;
}

function filterAndFormatGroup(
  keys: readonly string[],
  filterLower: string,
  outputPrefix: string,
  seen: Set<string>,
): string[] {
  const matches: string[] = [];
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (filterLower.length === 0 || key.toLowerCase().startsWith(filterLower)) {
      matches.push(key);
    }
  }
  matches.sort();
  return outputPrefix.length > 0 ? matches.map((k) => `${outputPrefix}${k}`) : matches;
}

function joinCompletionGroups(groups: readonly (readonly string[])[]): string[] {
  const nonEmpty = groups.filter((group) => group.length > 0);
  if (nonEmpty.length === 0) return [];
  const joined: string[] = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    if (i > 0) joined.push('');
    for (const item of nonEmpty[i]) joined.push(item);
  }
  return joined;
}

function completeMemberProperties(
  target: unknown,
  partial: string,
  outputPrefix: string,
  vmGlobal: unknown,
  isProxyFn: (value: unknown) => boolean,
): string[] {
  if (target === null || target === undefined) return [];
  const root = isObjectOrFunction(target) ? target : Object(target);
  const seen = new Set<string>();
  const filterLower = partial.toLowerCase();
  const levels: string[][] = [];

  let cur: object | null = root;
  for (let depth = 0; cur !== null && depth < MAX_PROTO_DEPTH; depth++) {
    if (isBlockedProxy(cur, vmGlobal, isProxyFn)) {
      return depth === 0 ? [] : joinCompletionGroups(levels.reverse());
    }
    const keys = collectOwnIdentifierKeys(cur);
    const group = filterAndFormatGroup(keys, filterLower, outputPrefix, seen);
    if (group.length > 0) levels.push(group);
    try {
      cur = Reflect.getPrototypeOf(cur);
    } catch {
      break;
    }
  }

  return joinCompletionGroups(levels.reverse());
}

function completeTopLevel(
  partial: string,
  context: Record<string, unknown>,
  vmGlobal: unknown,
  isProxyFn: (value: unknown) => boolean,
): string[] {
  const filterLower = partial.toLowerCase();
  const seen = new Set<string>();

  const keywordMatches = filterAndFormatGroup(JS_KEYWORDS, filterLower, '', new Set<string>());

  const ownKeys = collectOwnIdentifierKeys(context);
  if (isObjectOrFunction(vmGlobal)) {
    for (const key of collectOwnIdentifierKeys(vmGlobal)) ownKeys.push(key);
  }
  const contextOwnGroup = filterAndFormatGroup(ownKeys, filterLower, '', seen);

  const protoLevels: string[][] = [];
  let cur: object | null = null;
  try {
    cur = Reflect.getPrototypeOf(context);
  } catch {
    cur = null;
  }
  for (let depth = 0; cur !== null && depth < MAX_PROTO_DEPTH; depth++) {
    if (isBlockedProxy(cur, vmGlobal, isProxyFn)) break;
    const keys = collectOwnIdentifierKeys(cur);
    const group = filterAndFormatGroup(keys, filterLower, '', seen);
    if (group.length > 0) protoLevels.push(group);
    try {
      cur = Reflect.getPrototypeOf(cur);
    } catch {
      break;
    }
  }

  return joinCompletionGroups([keywordMatches, contextOwnGroup, ...protoLevels]);
}

/** Computes Node-compatible REPL tab completions without invoking getters, Proxies, or functions. */
export function completeReplLine(line: string, opts: ReplCompleteOptions): [string[], string] {
  const isProxyFn = opts.isProxyFn ?? defaultProxyCheck;
  const finish = (hits: string[], completeOn: string): [string[], string] => {
    if (!opts.editorMode) return [hits, completeOn];
    if (hits.length === 0) return [[], completeOn];
    const nonEmpty = hits.filter((entry) => entry.length > 0);
    return [[commonPrefix(nonEmpty)], completeOn];
  };

  if (/^\s*\.\./.test(line)) {
    return [[], line];
  }

  const cmdMatch = /^\s*\.([^\s]*)$/.exec(line);
  if (cmdMatch) {
    const partial = cmdMatch[1];
    if (!partial.includes('.')) {
      const hits = Object.keys(opts.commands)
        .filter((name) => name.startsWith(partial))
        .sort();
      return finish(hits, partial);
    }
  }

  const reqMatch = /(?:^|[^a-zA-Z0-9_$])require\s*\(\s*(['"])([^'"\\]*)$/.exec(line);
  if (reqMatch) {
    const partial = reqMatch[2];
    const candidates = new Set<string>();
    for (const mod of opts.builtinModules) {
      if (mod.startsWith('_')) continue;
      if (mod.startsWith('node:')) {
        candidates.add(mod);
      } else {
        candidates.add(mod);
        candidates.add(`node:${mod}`);
      }
    }
    const hits = [...candidates]
      .filter((id) =>
        partial.startsWith('node:')
          ? id.startsWith(partial)
          : !id.startsWith('node:') && id.startsWith(partial),
      )
      .sort();
    return finish(hits, partial);
  }

  if (/^\s*$/.test(line)) {
    return finish(completeTopLevel('', opts.context, opts.vmGlobal, isProxyFn), '');
  }

  if (/^\s*(?:let|var)\s+[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(line)) {
    return [[], line];
  }

  const propTail = /([a-zA-Z0-9_$]*)$/.exec(line);
  const partialProp = propTail?.[1] ?? '';
  const beforePropIdx = line.length - partialProp.length;
  const sep =
    beforePropIdx >= 2 && line.slice(beforePropIdx - 2, beforePropIdx) === '?.'
      ? '?.'
      : beforePropIdx >= 1 && line[beforePropIdx - 1] === '.'
        ? '.'
        : undefined;

  if (sep !== undefined) {
    const exprEnd = beforePropIdx - sep.length;
    if (exprEnd > 0) {
      // Distinguish `1.2` float literals from `1..toFixed` property completion.
      const isPlainFloatSuffix =
        sep === '.' &&
        partialProp.length > 0 &&
        partialProp.charCodeAt(0) >= 48 &&
        partialProp.charCodeAt(0) <= 57 &&
        line[exprEnd - 1] >= '0' &&
        line[exprEnd - 1] <= '9' &&
        (exprEnd < 2 || line[exprEnd - 2] !== '.');
      if (isPlainFloatSuffix) {
        return [[], line];
      }
      const exprStart = scanExpressionStart(line, exprEnd);
      if (exprStart >= 0 && exprStart < exprEnd) {
        const baseExpr = line.slice(exprStart, exprEnd);
        const completeOn = line.slice(exprStart);
        if (
          partialProp.length > 0 &&
          partialProp.charCodeAt(0) >= 48 &&
          partialProp.charCodeAt(0) <= 57
        ) {
          return [[], completeOn];
        }
        const evaluated = evalExpressionSafely(baseExpr, opts.context, opts.vmGlobal, isProxyFn);
        if (!evaluated.ok) return [[], completeOn];
        const hits = completeMemberProperties(
          evaluated.value,
          partialProp,
          `${baseExpr}${sep}`,
          opts.vmGlobal,
          isProxyFn,
        );
        return finish(hits, completeOn);
      }
    }
    return [[], line];
  }

  const idTail = /(?:^|[^a-zA-Z0-9_$.])([a-zA-Z_$][a-zA-Z0-9_$]*)$/.exec(line);
  if (idTail) {
    const partial = idTail[1];
    return finish(completeTopLevel(partial, opts.context, opts.vmGlobal, isProxyFn), partial);
  }

  return [[], line];
}
