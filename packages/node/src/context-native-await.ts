// In-process, single-pass asyncContext compiler using native async arrows and
// R(await S(x)) inside a ContextPromise-returning shell. Async generators use
// a sync generator driven by the runtime's ContextPromise-backed queue.
// Pure string-to-string AST transform (no eval, no Function, no host APIs).
import { parse } from 'acorn';
import { methodMark } from './context-lowered';
import { type PostEdit, buildPostEdits } from './context-stack';
import { fault } from './protocol';

type Node = Record<string, unknown> & { type: string; start: number; end: number };
function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string' &&
    typeof (value as { start?: unknown }).start === 'number' &&
    typeof (value as { end?: unknown }).end === 'number'
  );
}

const RE_ASYNC = /\b(?:async|await)\b/;
const RE_ASYNC_EVAL = /\b(?:async|await|eval)\b/;
const RE_ASYNC_IMPORT = /\b(?:async|await|import)\b/;
const RE_ASYNC_EVAL_IMPORT = /\b(?:async|await|eval|import)\b/;
const RE_INLINE_MAP =
  /(?:^|\n)([ \t]*\/\/[#@][ \t]*sourceMappingURL=data:application\/json;(?:charset=[A-Za-z0-9._-]+;)?base64,)([A-Za-z0-9+/=]{256,})/g;

interface StrippedMap {
  /** Offset in stripped `text` where the base64 payload was removed. */
  at: number;
  /** Length of the removed base64 payload in the original `source`. */
  len: number;
}

/**
 * Temporarily removes large start-of-line inline base64 source-map payloads
 * before scanning and parsing. At line start, such a span can only sit in a
 * line comment, block comment, template literal, or continued string, and
 * `[A-Za-z0-9+/=]` cannot alter tokenization in any of those contexts.
 */
export function stripInlineSourceMaps(source: string): {
  text: string;
  maps: StrippedMap[];
} {
  if (!source.includes('sourceMappingURL=data:')) return { text: source, maps: [] };
  RE_INLINE_MAP.lastIndex = 0;
  let match = RE_INLINE_MAP.exec(source);
  if (!match) return { text: source, maps: [] };
  const maps: StrippedMap[] = [];
  let text = '';
  let cursor = 0;
  while (match) {
    const payload = match[2];
    const payloadEnd = match.index + match[0].length;
    const payloadStart = payloadEnd - payload.length;
    text += source.slice(cursor, payloadStart);
    maps.push({ at: text.length, len: payload.length });
    cursor = payloadEnd;
    match = RE_INLINE_MAP.exec(source);
  }
  text += source.slice(cursor);
  return { text, maps };
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isHorizSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 11 || c === 12 || c === 0xfeff || c === 0xa0;
}

function isLineBreak(c: number): boolean {
  return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}

function isGlobalName(name: string): boolean {
  return name === 'globalThis' || name === 'global' || name === 'self';
}

// Whether a non-comment `/` following the previous token starts a regex or divides.
const SLASH_REGEX = 0;
const SLASH_DIV = 1;
const SLASH_AMBIG = 2;

const REGEX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'in',
  'instanceof',
  'new',
  'do',
  'else',
  'export',
  'default',
]);
const AMBIG_KEYWORDS = new Set(['of', 'yield', 'await']);
const COND_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * Conservative fast-skip scanner: returns `false` only when `text` definitely
 * contains no `async` function/method/arrow, no `await` expression/`for await`/
 * `await using`, (if `checkEval`) no `eval` reference or global `.eval`/
 * `['eval']` access, and (if `checkImport`) no dynamic `import(`. Any ambiguous
 * lexical state returns `true` so the full parser decides.
 */
export function mayNeedContextRewrite(
  text: string,
  checkEval: boolean,
  checkImport = false,
): boolean {
  const re = checkEval
    ? checkImport
      ? RE_ASYNC_EVAL_IMPORT
      : RE_ASYNC_EVAL
    : checkImport
      ? RE_ASYNC_IMPORT
      : RE_ASYNC;
  if (!re.test(text)) return false;

  const len = text.length;
  let i = 0;
  if (len >= 2 && text.charCodeAt(0) === 35 && text.charCodeAt(1) === 33) {
    while (i < len && !isLineBreak(text.charCodeAt(i))) i++;
  }
  let slash = SLASH_REGEX;
  let afterDot = false;
  let afterCond = false;
  let prevGlobal = false;
  let afterGlobalDot = false;
  let afterGlobalBracket = false;
  const parens: number[] = [];
  // Brace stack: 1 = template `${...}` expression, 0 = ordinary `{...}`.
  const braces: number[] = [];

  const clearFlags = () => {
    afterDot = false;
    afterCond = false;
    prevGlobal = false;
    afterGlobalDot = false;
    afterGlobalBracket = false;
  };

  const scanTemplate = (): boolean => {
    while (i < len) {
      const c = text.charCodeAt(i++);
      if (c === 92) {
        i++;
      } else if (c === 96) {
        slash = SLASH_DIV;
        clearFlags();
        return true;
      } else if (c === 36 && i < len && text.charCodeAt(i) === 123) {
        i++;
        braces.push(1);
        slash = SLASH_REGEX;
        clearFlags();
        return true;
      }
    }
    return false;
  };

  while (i < len) {
    const c = text.charCodeAt(i);
    if (c <= 32 || c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029) {
      i++;
      continue;
    }
    // Single- or double-quoted string literal.
    if (c === 39 || c === 34) {
      const start = ++i;
      let escaped = false;
      while (i < len) {
        const ch = text.charCodeAt(i);
        if (ch === 92) {
          escaped = true;
          i += 2;
          continue;
        }
        if (ch === c) break;
        if (ch === 10 || ch === 13) return true;
        i++;
      }
      if (i >= len) return true;
      if (
        checkEval &&
        afterGlobalBracket &&
        (escaped || (i - start === 4 && text.startsWith('eval', start)))
      )
        return true;
      i++;
      slash = SLASH_DIV;
      clearFlags();
      continue;
    }
    // Template literal.
    if (c === 96) {
      i++;
      if (!scanTemplate()) return true;
      continue;
    }
    // Comments, division, or regex literal.
    if (c === 47) {
      const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      if (next === 47) {
        i += 2;
        while (i < len && !isLineBreak(text.charCodeAt(i))) i++;
        continue;
      }
      if (next === 42) {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) return true;
        i = end + 2;
        continue;
      }
      if (slash === SLASH_AMBIG) return true;
      if (slash === SLASH_DIV) {
        i += next === 61 ? 2 : 1;
        slash = SLASH_REGEX;
        clearFlags();
        continue;
      }
      // Regex literal: bail conservatively on nested `[` (/v) or newline.
      i++;
      let inClass = false;
      while (i < len) {
        const ch = text.charCodeAt(i++);
        if (ch === 92) {
          if (i >= len || isLineBreak(text.charCodeAt(i))) return true;
          i++;
        } else if (isLineBreak(ch)) {
          return true;
        } else if (inClass) {
          if (ch === 91) return true;
          if (ch === 93) inClass = false;
        } else if (ch === 91) {
          inClass = true;
        } else if (ch === 47) {
          while (i < len && isIdentPart(text.charCodeAt(i))) i++;
          break;
        }
      }
      slash = SLASH_DIV;
      clearFlags();
      continue;
    }
    // Identifier or keyword.
    if (isIdentStart(c)) {
      const start = i++;
      while (i < len && isIdentPart(text.charCodeAt(i))) i++;
      if (i < len) {
        const tail = text.charCodeAt(i);
        if (tail === 92 || tail >= 0x80) return true;
      }
      const wlen = i - start;
      const dot = afterDot;
      const globalDot = afterGlobalDot;
      clearFlags();
      if (!dot) {
        if (wlen === 5 && c === 97) {
          if (text.startsWith('async', start)) {
            let j = i;
            while (j < len && isHorizSpace(text.charCodeAt(j))) j++;
            if (j < len) {
              const nc = text.charCodeAt(j);
              // `async` has [no LineTerminator here] in all async forms, and
              // cannot start an async form before these punctuators (`/` is
              // excluded for `async/*c*/function`; `.` before a digit allows
              // `async .5() {}`).
              const isDotNonNum = nc === 46 && !(j + 1 < len && isDigit(text.charCodeAt(j + 1)));
              if (
                !isLineBreak(nc) &&
                !isDotNonNum &&
                nc !== 58 && // :
                nc !== 44 && // ,
                nc !== 59 && // ;
                nc !== 41 && // )
                nc !== 93 && // ]
                nc !== 125 && // }
                nc !== 61 && // = (incl. ==, ===, =>)
                nc !== 63 && // ?
                nc !== 38 && // &
                nc !== 124 && // |
                nc !== 33 && // !
                nc !== 43 && // +
                nc !== 45 && // -
                nc !== 37 && // %
                nc !== 94 && // ^
                nc !== 126 && // ~
                nc !== 60 && // <
                nc !== 62 // >
              )
                return true;
            }
          } else if (text.startsWith('await', start)) {
            let j = i;
            while (j < len && isHorizSpace(text.charCodeAt(j))) j++;
            if (j < len) {
              const nc = text.charCodeAt(j);
              if (nc !== 58 && nc !== 44 && nc !== 59 && nc !== 41 && nc !== 93 && nc !== 125)
                return true;
            }
          }
        } else if (checkImport && wlen === 6 && c === 105 && text.startsWith('import', start)) {
          let j = i;
          while (j < len && (isHorizSpace(text.charCodeAt(j)) || isLineBreak(text.charCodeAt(j))))
            j++;
          if (j < len) {
            const nc = text.charCodeAt(j);
            if (nc === 40 || nc === 46 || nc === 47) return true;
          }
        }
      }
      if (
        checkEval &&
        (!dot || globalDot) &&
        wlen === 4 &&
        c === 101 &&
        text.startsWith('eval', start)
      ) {
        return true;
      }
      if (!dot && wlen >= 2 && wlen <= 10) {
        const word = text.slice(start, i);
        if (COND_KEYWORDS.has(word)) {
          afterCond = true;
          slash = SLASH_REGEX;
        } else if (REGEX_KEYWORDS.has(word)) {
          slash = SLASH_REGEX;
        } else if (AMBIG_KEYWORDS.has(word)) {
          slash = SLASH_AMBIG;
        } else {
          if (checkEval && isGlobalName(word)) prevGlobal = true;
          slash = SLASH_DIV;
        }
      } else {
        slash = SLASH_DIV;
      }
      continue;
    }
    // Numbers (including hex/bin/oct/bigint/separators/exponents).
    if (isDigit(c) || (c === 46 && i + 1 < len && isDigit(text.charCodeAt(i + 1)))) {
      const isHex =
        c === 48 &&
        i + 1 < len &&
        (text.charCodeAt(i + 1) === 120 || text.charCodeAt(i + 1) === 88);
      i++;
      while (i < len) {
        const ch = text.charCodeAt(i);
        if (isIdentPart(ch) || ch === 46) {
          if (
            !isHex &&
            (ch === 101 || ch === 69) &&
            i + 1 < len &&
            (text.charCodeAt(i + 1) === 43 || text.charCodeAt(i + 1) === 45)
          )
            i++;
          i++;
        } else break;
      }
      slash = SLASH_DIV;
      clearFlags();
      continue;
    }
    // Non-ASCII or backslash escape outside strings/comments: stay conservative.
    if (c === 92 || c >= 0x80) return true;
    // Punctuators.
    if (c === 40) {
      const keepBracket: boolean = afterGlobalBracket;
      parens.push(afterCond ? 1 : 0);
      i++;
      slash = SLASH_REGEX;
      clearFlags();
      afterGlobalBracket = keepBracket;
      continue;
    }
    if (c === 41) {
      const cond = parens.pop();
      i++;
      slash = cond === 1 ? SLASH_REGEX : cond === 0 ? SLASH_DIV : SLASH_AMBIG;
      clearFlags();
      // `(globalThis).eval` / `(globalThis)['eval']` stays conservative.
      if (checkEval) prevGlobal = true;
      continue;
    }
    if (c === 91) {
      const globalAccess = prevGlobal || afterGlobalDot;
      i++;
      slash = SLASH_REGEX;
      clearFlags();
      afterGlobalBracket = globalAccess;
      continue;
    }
    if (c === 93) {
      i++;
      slash = SLASH_DIV;
      clearFlags();
      continue;
    }
    if (c === 123) {
      braces.push(0);
      i++;
      slash = SLASH_REGEX;
      clearFlags();
      continue;
    }
    if (c === 125) {
      const kind = braces.pop();
      i++;
      if (kind === 1) {
        if (!scanTemplate()) return true;
        continue;
      }
      slash = SLASH_AMBIG;
      clearFlags();
      continue;
    }
    if (
      c === 63 &&
      i + 1 < len &&
      text.charCodeAt(i + 1) === 46 &&
      !(i + 2 < len && isDigit(text.charCodeAt(i + 2)))
    ) {
      const wasGlobal = prevGlobal;
      i += 2;
      slash = SLASH_REGEX;
      clearFlags();
      afterDot = true;
      afterGlobalDot = wasGlobal;
      continue;
    }
    if (c === 46) {
      if (i + 2 < len && text.charCodeAt(i + 1) === 46 && text.charCodeAt(i + 2) === 46) {
        i += 3;
        clearFlags();
      } else {
        const wasGlobal = prevGlobal;
        i++;
        clearFlags();
        afterDot = true;
        afterGlobalDot = wasGlobal;
      }
      slash = SLASH_REGEX;
      continue;
    }
    if ((c === 43 || c === 45) && i + 1 < len && text.charCodeAt(i + 1) === c) {
      // HTML-like close comment `-->` in sloppy script: bail conservatively.
      if (c === 45 && i + 2 < len && text.charCodeAt(i + 2) === 62) return true;
      i += 2;
      slash = SLASH_AMBIG;
      clearFlags();
      continue;
    }
    // Private identifier `#async` / `#await` / `#eval` is never a keyword.
    if (c === 35 && i + 1 < len && isIdentStart(text.charCodeAt(i + 1))) {
      i += 2;
      while (i < len && isIdentPart(text.charCodeAt(i))) i++;
      slash = SLASH_DIV;
      clearFlags();
      continue;
    }
    // HTML-like open comment `<!--` in sloppy script: bail conservatively.
    if (c === 60 && text.startsWith('<!--', i)) return true;
    i++;
    slash = SLASH_REGEX;
    clearFlags();
  }
  return false;
}

function skipTrivia(text: string, pos: number): number {
  const len = text.length;
  while (pos < len) {
    const c = text.charCodeAt(pos);
    if (c <= 32 || c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029) {
      pos++;
    } else if (c === 47 && text.charCodeAt(pos + 1) === 47) {
      pos += 2;
      while (pos < len && !isLineBreak(text.charCodeAt(pos))) pos++;
    } else if (c === 47 && text.charCodeAt(pos + 1) === 42) {
      const end = text.indexOf('*/', pos + 2);
      if (end < 0) return len;
      pos = end + 2;
    } else {
      break;
    }
  }
  return pos;
}

function findChar(text: string, pos: number, ch: string): number {
  const code = ch.charCodeAt(0);
  let p = skipTrivia(text, pos);
  while (p < text.length && text.charCodeAt(p) !== code) {
    p = skipTrivia(text, p + 1);
  }
  return p;
}

function hashbangEnd(text: string): number {
  if (!text.startsWith('#!')) return 0;
  const nl = text.indexOf('\n');
  return nl < 0 ? text.length : nl + 1;
}

function parseSource(text: string, module: boolean): Node {
  try {
    return parse(text, {
      ecmaVersion: 'latest',
      sourceType: module ? 'module' : 'script',
      allowReturnOutsideFunction: !module,
      allowAwaitOutsideFunction: module,
      allowHashBang: true,
      preserveParens: true,
    }) as unknown as Node;
  } catch (error) {
    if (module) throw error;
    // CJS and Function bodies are wrapped in a function by the loader, so a
    // top-level `using` is valid there even though script parsing rejects it.
    if (/\busing\b/.test(text)) {
      try {
        return parse(text, {
          ecmaVersion: 'latest',
          sourceType: 'module',
          allowReturnOutsideFunction: true,
          allowAwaitOutsideFunction: false,
          allowHashBang: true,
          preserveParens: true,
        }) as unknown as Node;
      } catch {
        throw error;
      }
    }
    throw error;
  }
}

function unwrapExpr(value: unknown): Node | undefined {
  let cur = value;
  while (isNode(cur) && cur.type === 'ParenthesizedExpression') cur = cur.expression;
  return isNode(cur) ? cur : undefined;
}

function collectPatternNames(pattern: unknown, out: Set<string>): void {
  if (!isNode(pattern)) return;
  if (pattern.type === 'Identifier' && typeof pattern.name === 'string') out.add(pattern.name);
  else if (pattern.type === 'ArrayPattern' && Array.isArray(pattern.elements))
    for (const el of pattern.elements) collectPatternNames(el, out);
  else if (pattern.type === 'ObjectPattern' && Array.isArray(pattern.properties))
    for (const prop of pattern.properties)
      collectPatternNames(isNode(prop) && prop.type === 'Property' ? prop.value : prop, out);
  else if (pattern.type === 'AssignmentPattern') collectPatternNames(pattern.left, out);
  else if (pattern.type === 'RestElement') collectPatternNames(pattern.argument, out);
}

function isSimpleParams(params: unknown[]): boolean {
  for (const p of params) {
    if (!isNode(p)) return false;
    if (p.type === 'Identifier') continue;
    if (p.type === 'RestElement' && isNode(p.argument) && p.argument.type === 'Identifier')
      continue;
    return false;
  }
  return true;
}

function expectedLength(params: unknown[]): number {
  let n = 0;
  for (const p of params) {
    if (!isNode(p) || p.type === 'AssignmentPattern' || p.type === 'RestElement') break;
    n++;
  }
  return n;
}

function inferredName(node: Node, parent: Node | undefined): string | undefined {
  if (!parent) return undefined;
  const identifier = (value: unknown) =>
    isNode(value) && value.type === 'Identifier' && typeof value.name === 'string'
      ? value.name
      : undefined;
  switch (parent.type) {
    case 'VariableDeclarator':
      return parent.init === node ? identifier(parent.id) : undefined;
    case 'AssignmentExpression':
      return parent.right === node &&
        (parent.operator === '=' ||
          parent.operator === '||=' ||
          parent.operator === '&&=' ||
          parent.operator === '??=')
        ? identifier(parent.left)
        : undefined;
    case 'AssignmentPattern':
      return parent.right === node ? identifier(parent.left) : undefined;
    case 'ExportDefaultDeclaration':
      return 'default';
    case 'Property':
    case 'PropertyDefinition': {
      if (parent.value !== node) return undefined;
      if (parent.type === 'Property' && (parent.kind !== 'init' || parent.shorthand === true))
        return undefined;
      if (parent.computed === true) return parent.type === 'Property' ? '' : undefined;
      const key = parent.key;
      if (isNode(key) && key.type === 'PrivateIdentifier' && typeof key.name === 'string')
        return '#' + key.name;
      const name = identifier(key) ?? (isNode(key) && key.type === 'Literal' ? key.value : null);
      if (name === '__proto__' && parent.type === 'Property') return undefined;
      return typeof name === 'string' || typeof name === 'number' || typeof name === 'bigint'
        ? String(name)
        : undefined;
    }
    default:
      return undefined;
  }
}

interface Edit {
  start: number;
  end: number;
  text: string;
  rank: number;
}

interface AsyncFrame {
  kind: 'fn' | 'gen' | 'mod' | 'none';
  ctx: string;
  hasAwait: boolean;
  returns: { node: Node; depth: number }[];
  vars: Set<string>;
  /** Enclosing async generator's super-helper names (inherited by arrows). */
  superCtx?: { get: string; set: string; used: boolean };
}

const NONE_FRAME: AsyncFrame = {
  kind: 'none',
  ctx: '',
  hasAwait: false,
  returns: [],
  vars: new Set(),
};

export interface NativeAwaitOptions {
  module?: number;
  generated?: boolean;
  skipEval?: boolean;
  /** Compute `PostEdit` spans for `context-stack.ts` (only needed for named scripts). */
  trackEdits?: boolean;
}

export interface NativeAwaitResult {
  source: string;
  topLevelAwait: boolean;
  edits?: PostEdit[];
  /** True when `acorn.parse` was skipped by the fast scanner. */
  skipped?: boolean;
}

/**
 * Rewrites a script, module, or generated `eval`/`Function` body in a single
 * `acorn` pass for experimental async context without esbuild.
 */
export function compileNativeAwait(
  source: string,
  helper: string,
  options: NativeAwaitOptions = {},
): NativeAwaitResult {
  const isModule = options.module !== undefined;
  const checkEval = !options.skipEval;
  const checkImport = options.generated === true;
  const prologue = isModule ? `${helper}.m(${options.module});` : '';
  const { text, maps } = stripInlineSourceMaps(source);
  const prologueAt = isModule ? hashbangEnd(text) : 0;

  const plain = (skipped: boolean): NativeAwaitResult => {
    if (!isModule) return { source, topLevelAwait: false, skipped };
    const edits = options.trackEdits
      ? buildPostEdits(source, [{ start: prologueAt, end: prologueAt, text: prologue }])
      : undefined;
    const out =
      prologueAt === 0
        ? prologue + source
        : source.slice(0, prologueAt) + prologue + source.slice(prologueAt);
    return { source: out, topLevelAwait: false, edits, skipped };
  };

  if (!mayNeedContextRewrite(text, checkEval, checkImport)) return plain(true);

  const tree = parseSource(text, isModule);

  const toOrig = (pos: number): number => {
    if (maps.length === 0) return pos;
    let shift = 0;
    for (let i = 0; i < maps.length && maps[i].at < pos; i++) shift += maps[i].len;
    return pos + shift;
  };
  const origSlice = (start: number, end: number): string =>
    maps.length === 0 ? text.slice(start, end) : source.slice(toOrig(start), toOrig(end));

  const edits: Edit[] = [];
  // Ranges replaced wholesale after rendering their inner edits (for-await headers, computed super).
  const replacedRanges: [number, number][] = [];
  let uid = 0;
  const fresh = (tag: string) => `${helper}_${tag}${uid++}`;

  // At any offset, closes run first (innermost/largest depth first, then smaller
  // sub-layer), then opens (outermost/smallest depth first, then smaller
  // sub-layer), and finally non-empty replacements (rank 0).
  const add = (start: number, end: number, replacement: string, rank = 0) => {
    edits.push({ start, end, text: replacement, rank });
  };
  const openAt = (pos: number, depth: number, s: string, sub = 0) =>
    add(pos, pos, s, -1_000_000_000 + depth * 10 + sub);
  const closeAt = (pos: number, depth: number, s: string, sub = 0) =>
    add(pos, pos, s, -2_000_000_000 - depth * 10 + sub);
  // Empty (or directive-only) bodies share `pos === endPos`, so emit open+close together.
  const wrapBody = (pos: number, endPos: number, depth: number, open: string, close: string) => {
    if (pos === endPos) {
      openAt(pos, depth, open + close, 2);
    } else {
      openAt(pos, depth, open, 2);
      closeAt(endPos, depth, close, 2);
    }
  };

  const emitAwait = (frame: AsyncFrame, expr: string): string => {
    if (frame.kind === 'fn')
      return `${helper}.ar(${frame.ctx},await ${helper}.as(${frame.ctx},${expr}))`;
    if (frame.kind === 'gen') return `(yield ${helper}.aw(${expr}))`;
    return `${helper}.r(await ${helper}.s(${expr}))`;
  };

  const scopeMarks = new Map<number, { depth: number; text: string }>();
  const addScopeMark = (pos: number, depth: number, stmt: string) => {
    const prev = scopeMarks.get(pos);
    if (prev) prev.text += stmt;
    else scopeMarks.set(pos, { depth, text: stmt });
  };
  const needsSemiAt = new Set<number>();
  const scopeStart = (body: Node, statements: unknown[]): { pos: number; semi: boolean } => {
    let pos =
      body.type === 'StaticBlock'
        ? findChar(text, body.start + 6, '{') + 1
        : body.type !== 'Program'
          ? body.start + 1
          : hashbangEnd(text);
    let sawDirective = false;
    for (const item of statements) {
      if (
        isNode(item) &&
        item.type === 'ExpressionStatement' &&
        typeof item.directive === 'string'
      ) {
        pos = item.end;
        sawDirective = true;
      } else break;
    }
    const semi = sawDirective && pos > 0 && text[pos - 1] !== ';';
    if (semi) needsSemiAt.add(pos);
    return { pos, semi };
  };

  const declared = new Map<Node, Map<string, Node>>();
  const declarations: {
    node: Node;
    scope: Node;
    name: string;
    at: number;
    depth: number;
    text: string;
  }[] = [];
  const containers = new Map<Node, { depth: number; pub: boolean; stat: string; inst: string }>();
  const deferredForAwait: {
    outerStart: number;
    labels: string;
    node: Node;
    frame: AsyncFrame;
    depth: number;
  }[] = [];
  const deferredSuper: {
    node: Node;
    outer: Node;
    ep: Node | undefined;
    epDepth: number;
    ctx: { get: string; set: string };
  }[] = [];
  const handledForAwait = new Set<Node>();
  // Active ancestor chain (excludes the node currently being visited).
  const stack: Node[] = [];

  const unwrapParent = (
    node: Node,
  ): { outer: Node; parent: Node | undefined; parentDepth: number } => {
    let outer = node;
    let idx = stack.length - 1;
    while (idx >= 0 && stack[idx].type === 'ParenthesizedExpression') {
      outer = stack[idx--];
    }
    return { outer, parent: idx >= 0 ? stack[idx] : undefined, parentDepth: idx };
  };

  const rootFrame: AsyncFrame = {
    kind: isModule ? 'mod' : 'none',
    ctx: '',
    hasAwait: false,
    returns: [],
    vars: new Set(),
  };

  const disposeFooter = (frame: AsyncFrame, st: string, de: string): string => {
    const e = fresh('e');
    const d = fresh('d');
    return (
      `;}catch(${e}){${helper}.de(${de},${e})}` +
      `finally{for(let ${d};${d}=${helper}.dp(${st},${de});){` +
      `try{${emitAwait(frame, `${d}.v`)}}catch(${e}){${helper}.de(${de},${e})}}` +
      `${helper}.df(${de})}`
    );
  };

  const rewriteUsingDecl = (decl: Node, st: string, declaratorDepth: number) => {
    const isAsync = decl.kind === 'await using' ? 1 : 0;
    const decls = decl.declarations;
    if (!Array.isArray(decls) || decls.length === 0 || !isNode(decls[0])) return;
    add(decl.start, decls[0].start, 'const ', 0);
    for (const d of decls) {
      if (isNode(d) && isNode(d.init)) {
        openAt(d.init.start, declaratorDepth, `${helper}.u(${st},(`);
        closeAt(d.init.end, declaratorDepth, `),${isAsync})`);
      }
    }
  };

  const rewriteUsingBlock = (
    block: Node,
    frame: AsyncFrame,
    isFnBody: boolean,
    depth: number,
  ): void => {
    const stmts = block.body;
    if (!Array.isArray(stmts)) return;
    let hasAwaitUsing = false;
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (isNode(s) && s.type === 'VariableDeclaration' && s.kind === 'await using') {
        hasAwaitUsing = true;
        break;
      }
    }
    if (!hasAwaitUsing) return;
    frame.hasAwait = true;
    const st = fresh('st');
    const de = fresh('de');
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (
        isNode(s) &&
        s.type === 'VariableDeclaration' &&
        (s.kind === 'using' || s.kind === 'await using')
      ) {
        rewriteUsingDecl(s, st, depth + 2);
      }
    }
    const startInfo = isFnBody ? scopeStart(block, stmts) : { pos: block.start + 1, semi: false };
    // sub 1: after enclosing async-fn open (depth - 1), before fnHoist (sub 2) and scopeMarks (sub 3).
    openAt(startInfo.pos, depth, `${startInfo.semi ? ';' : ''}const ${st}=[],${de}=[0];try{`, 1);
    closeAt(block.end - 1, depth, disposeFooter(frame, st, de), 1);
  };

  type EvalKind = 'expr' | 'mutate' | 'bind';

  const visit = (
    value: unknown,
    scope: Node | undefined,
    scopeDepth: number,
    frame: AsyncFrame,
    varFrame: AsyncFrame | undefined,
    evalKind: EvalKind,
    inAsyncBody: boolean,
  ): void => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++)
        visit(value[i], scope, scopeDepth, frame, varFrame, evalKind, inAsyncBody);
      return;
    }
    if (!isNode(value)) return;
    const node = value;
    const ty = node.type;

    // Fast path for the most common leaf nodes.
    if (
      ty === 'Literal' ||
      ty === 'PrivateIdentifier' ||
      ty === 'ThisExpression' ||
      ty === 'Super'
    ) {
      return;
    }
    if (ty === 'Identifier') {
      if (!checkEval || node.name !== 'eval') return;
      const { outer, parent: ep, parentDepth } = unwrapParent(node);
      const ptype = ep?.type;
      if (ptype === 'MemberExpression' && ep?.property === outer && !ep.computed) return;
      if (
        (ptype === 'Property' || ptype === 'MethodDefinition' || ptype === 'PropertyDefinition') &&
        ep?.key === outer &&
        !ep.computed
      )
        return;
      if (
        (ptype === 'LabeledStatement' ||
          ptype === 'BreakStatement' ||
          ptype === 'ContinueStatement') &&
        ep?.label === outer
      )
        return;
      if (
        ptype === 'ImportSpecifier' ||
        ptype === 'ExportSpecifier' ||
        ptype === 'ExportAllDeclaration' ||
        ptype === 'ImportAttribute'
      )
        return;
      if (evalKind === 'bind')
        throw fault('ENOSYS', 'Shadowed eval is unsupported in experimental async context');
      if (evalKind === 'mutate')
        throw fault('ENOSYS', 'Eval mutation is unsupported in experimental async context');
      if (ptype !== 'CallExpression' || ep?.callee !== outer || ep.optional === true) {
        if (ptype === 'Property' && ep?.value === outer && ep.shorthand === true) {
          add(node.start, node.end, `eval: ${helper}.indirect`, 0);
          return;
        }
        add(node.start, node.end, `${helper}.indirect`, 0);
        return;
      }
      const args = ep.arguments;
      if (
        !Array.isArray(args) ||
        args.length !== 1 ||
        !isNode(args[0]) ||
        args[0].type === 'SpreadElement'
      )
        throw fault('ENOSYS', 'Experimental direct eval requires one argument');
      openAt(args[0].start, parentDepth, `${helper}(eval,`);
      closeAt(args[0].end, parentDepth, ')');
      return;
    }

    const depth = stack.length;
    const parent = depth > 0 ? stack[depth - 1] : undefined;

    if (ty === 'ParenthesizedExpression') {
      stack.push(node);
      visit(node.expression, scope, scopeDepth, frame, varFrame, evalKind, inAsyncBody);
      stack.pop();
      return;
    }

    // Dynamic import() inside generated eval/Function source.
    if (checkImport && ty === 'ImportExpression') {
      add(node.start, node.start + 6, `${helper}.import`, 0);
    }

    if (ty === 'MemberExpression') {
      if (checkEval) {
        const obj = unwrapExpr(node.object);
        const prop = unwrapExpr(node.property);
        if (
          obj &&
          obj.type === 'Identifier' &&
          typeof obj.name === 'string' &&
          isGlobalName(obj.name) &&
          prop &&
          (node.computed ? prop.value === 'eval' : prop.name === 'eval')
        ) {
          if (evalKind === 'mutate')
            throw fault('ENOSYS', 'Eval mutation is unsupported in experimental async context');
          add(node.start, node.end, `${helper}.indirect`, 0);
          return;
        }
      }
      if (frame.superCtx && isNode(node.object) && node.object.type === 'Super') {
        frame.superCtx.used = true;
        const { outer, parent: ep, parentDepth } = unwrapParent(node);
        deferredSuper.push({ node, outer, ep, epDepth: parentDepth, ctx: frame.superCtx });
      }
    }

    // Track `var` bindings for the enclosing async function body.
    if (ty === 'VariableDeclaration') {
      if (node.kind === 'var' && varFrame && Array.isArray(node.declarations)) {
        for (const d of node.declarations) if (isNode(d)) collectPatternNames(d.id, varFrame.vars);
      }
      if (node.kind === 'await using' && frame.kind === 'mod') {
        throw fault('ENOSYS', 'Top-level await using is unsupported in experimental async context');
      }
    }

    // Async and sync functions.
    if (
      ty === 'FunctionDeclaration' ||
      ty === 'FunctionExpression' ||
      ty === 'ArrowFunctionExpression'
    ) {
      if (ty === 'FunctionDeclaration' && isNode(node.id) && typeof node.id.name === 'string') {
        const owner = parent?.type === 'SwitchCase' ? parent : scope;
        if (owner) {
          let names = declared.get(owner);
          if (!names) {
            names = new Map();
            declared.set(owner, names);
          }
          names.set(node.id.name, node);
        }
      }
      const isAsync = node.async === true;
      const isGen = node.generator === true;
      const isArrow = ty === 'ArrowFunctionExpression';
      const params = Array.isArray(node.params) ? node.params : [];
      const body = node.body;
      if (!isNode(body)) throw fault('EPROTO', 'Missing function body');

      if (!isAsync) {
        const childFrame =
          isArrow && frame.superCtx ? { ...NONE_FRAME, superCtx: frame.superCtx } : NONE_FRAME;
        stack.push(node);
        if (isNode(node.id))
          visit(node.id, scope, scopeDepth, childFrame, undefined, 'bind', false);
        visit(params, scope, scopeDepth, childFrame, undefined, 'bind', false);
        visit(body, scope, scopeDepth, childFrame, undefined, 'expr', false);
        stack.pop();
        return;
      }

      const isMethod = Boolean(
        parent &&
          ((parent.type === 'MethodDefinition' && parent.value === node) ||
            (parent.type === 'Property' && parent.value === node && parent.method === true)),
      );
      const ctxName = isGen ? '' : fresh('c');
      const superCtx =
        isGen && isMethod
          ? { get: fresh('sg'), set: fresh('ss'), used: false }
          : isArrow
            ? frame.superCtx
            : undefined;
      const childFrame: AsyncFrame = {
        kind: isGen ? 'gen' : 'fn',
        ctx: ctxName,
        hasAwait: false,
        returns: [],
        vars: new Set(),
        superCtx,
      };
      const paramFrame = !isGen && superCtx ? { ...NONE_FRAME, superCtx } : NONE_FRAME;
      stack.push(node);
      if (isNode(node.id)) visit(node.id, scope, scopeDepth, paramFrame, undefined, 'bind', false);
      visit(params, scope, scopeDepth, paramFrame, undefined, 'bind', false);
      visit(body, scope, scopeDepth, childFrame, childFrame, 'expr', true);
      stack.pop();

      emitAsyncFunction(node, parent, scope, scopeDepth, params, body, childFrame, isMethod, depth);
      return;
    }

    // Class static blocks open a new scope and have no enclosing async/var/super frame.
    if (ty === 'StaticBlock') {
      stack.push(node);
      visit(node.body, node, depth, NONE_FRAME, undefined, 'expr', false);
      stack.pop();
      return;
    }

    // Class field initializers are separate evaluation scopes (cannot await or return),
    // while computed keys evaluate in the enclosing scope.
    if (ty === 'PropertyDefinition') {
      stack.push(node);
      visit(node.key, scope, scopeDepth, frame, varFrame, 'expr', false);
      if (node.value) visit(node.value, scope, scopeDepth, NONE_FRAME, undefined, 'expr', false);
      stack.pop();
      return;
    }

    // `await expr`
    if (ty === 'AwaitExpression' && frame.kind !== 'none') {
      frame.hasAwait = true;
      const arg = node.argument;
      if (!isNode(arg)) throw fault('EPROTO', 'Missing await argument');
      if (frame.kind === 'fn') {
        add(node.start, arg.start, `${helper}.ar(${frame.ctx},await ${helper}.as(${frame.ctx},`, 0);
        closeAt(arg.end, depth, '))');
      } else if (frame.kind === 'gen') {
        add(node.start, arg.start, `(yield ${helper}.aw(`, 0);
        closeAt(arg.end, depth, '))');
      } else {
        add(node.start, arg.start, `${helper}.r(await ${helper}.s(`, 0);
        closeAt(arg.end, depth, '))');
      }
      stack.push(node);
      visit(arg, scope, scopeDepth, frame, varFrame, 'expr', false);
      stack.pop();
      return;
    }

    // `yield* expr` inside an async generator.
    if (ty === 'YieldExpression' && node.delegate === true && frame.kind === 'gen') {
      const arg = node.argument;
      if (isNode(arg)) {
        openAt(arg.start, depth, `${helper}.ad(${helper}.f(`);
        closeAt(arg.end, depth, '))');
      }
    }

    // `return` belonging to an async (non-generator) function.
    if (ty === 'ReturnStatement' && frame.kind === 'fn') {
      frame.returns.push({ node, depth });
    }

    // Labeled `for await` chain.
    if (ty === 'LabeledStatement') {
      let cur: Node = node;
      let labels = '';
      while (cur.type === 'LabeledStatement' && isNode(cur.label) && isNode(cur.body)) {
        labels += `${String(cur.label.name)}:`;
        cur = cur.body;
      }
      if (cur.type === 'ForOfStatement' && cur.await === true && !handledForAwait.has(cur)) {
        if (frame.kind === 'mod') {
          throw fault(
            'ENOSYS',
            'Labeled top-level for await is unsupported in experimental async context',
          );
        }
        handledForAwait.add(cur);
        frame.hasAwait = true;
        deferredForAwait.push({ outerStart: node.start, labels, node: cur, frame, depth });
      }
    }

    // Unlabeled `for await`, and sync `for (await using x of xs)`.
    if (ty === 'ForOfStatement') {
      if (node.await === true && !handledForAwait.has(node)) {
        handledForAwait.add(node);
        frame.hasAwait = true;
        deferredForAwait.push({ outerStart: node.start, labels: '', node, frame, depth });
      } else if (
        node.await !== true &&
        isNode(node.left) &&
        node.left.type === 'VariableDeclaration' &&
        node.left.kind === 'await using' &&
        frame.kind !== 'mod' &&
        Array.isArray(node.left.declarations) &&
        isNode(node.left.declarations[0]) &&
        isNode(node.left.declarations[0].id) &&
        isNode(node.body)
      ) {
        frame.hasAwait = true;
        const idName = origSlice(
          node.left.declarations[0].id.start,
          node.left.declarations[0].id.end,
        );
        const tmp = fresh('v');
        const st = fresh('st');
        const de = fresh('de');
        add(node.left.start, node.left.end, `const ${tmp}`, 0);
        openAt(
          node.body.start,
          depth,
          `{const ${st}=[],${de}=[0];try{const ${idName}=${helper}.u(${st},${tmp},1);`,
        );
        closeAt(node.body.end, depth, `${disposeFooter(frame, st, de)}}`);
      }
    }

    // C-style `for (await using x = ...; ; )`.
    if (
      ty === 'ForStatement' &&
      isNode(node.init) &&
      node.init.type === 'VariableDeclaration' &&
      node.init.kind === 'await using' &&
      frame.kind !== 'mod'
    ) {
      if (parent?.type === 'LabeledStatement') {
        throw fault(
          'ENOSYS',
          'Labeled for-loop with await using is unsupported in experimental async context',
        );
      }
      frame.hasAwait = true;
      const st = fresh('st');
      const de = fresh('de');
      rewriteUsingDecl(node.init, st, depth + 2);
      openAt(node.start, depth, `{const ${st}=[],${de}=[0];try{`);
      closeAt(node.end, depth, `${disposeFooter(frame, st, de)}}`);
    }

    // `await using` inside a BlockStatement.
    if (ty === 'BlockStatement' && (frame.kind === 'fn' || frame.kind === 'gen')) {
      rewriteUsingBlock(node, frame, inAsyncBody, depth);
    }

    const opensScope = ty === 'Program' || ty === 'BlockStatement';
    const nextScope = opensScope ? node : scope;
    const nextScopeDepth = opensScope ? depth : scopeDepth;
    stack.push(node);
    for (const key in node) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (ty === 'Property' && node.shorthand === true && key === 'key') continue;
      const child = node[key];
      if (typeof child !== 'object' || child === null) continue;
      let nextKind: EvalKind = 'expr';
      if (checkEval) {
        if (
          (ty === 'VariableDeclarator' && key === 'id') ||
          ((ty === 'ClassDeclaration' || ty === 'ClassExpression') && key === 'id') ||
          (ty === 'CatchClause' && key === 'param')
        ) {
          nextKind = 'bind';
        } else if (
          (ty === 'AssignmentExpression' && key === 'left') ||
          ((ty === 'ForInStatement' || ty === 'ForOfStatement') &&
            key === 'left' &&
            (!isNode(child) || child.type !== 'VariableDeclaration')) ||
          (ty === 'UpdateExpression' && key === 'argument') ||
          (ty === 'UnaryExpression' && node.operator === 'delete' && key === 'argument')
        ) {
          nextKind = 'mutate';
        } else if (
          evalKind !== 'expr' &&
          ((ty === 'ArrayPattern' && key === 'elements') ||
            (ty === 'ObjectPattern' && key === 'properties') ||
            (ty === 'Property' && key === 'value') ||
            (ty === 'RestElement' && key === 'argument') ||
            (ty === 'AssignmentPattern' && key === 'left'))
        ) {
          nextKind = evalKind;
        }
      }
      visit(child, nextScope, nextScopeDepth, frame, varFrame, nextKind, false);
    }
    stack.pop();
  };

  const emitAsyncFunction = (
    node: Node,
    parent: Node | undefined,
    scope: Node | undefined,
    scopeDepth: number,
    params: unknown[],
    body: Node,
    frame: AsyncFrame,
    isMethod: boolean,
    depth: number,
  ): void => {
    const bodyDepth = depth + 1;
    const ty = node.type;
    const isGen = node.generator === true;
    const isArrow = ty === 'ArrowFunctionExpression';
    const isBlock = body.type === 'BlockStatement';
    const kind: 'a' | 'g' = isGen ? 'g' : 'a';
    const simple = isGen || isSimpleParams(params);
    const len = simple ? 0 : expectedLength(params);
    const guard = !isArrow && !isMethod ? `if(new.target)${helper}.x(new.target);` : '';

    // Preserve parameter values when a body `var` shares a parameter name.
    const collidingParams: string[] = [];
    if (isBlock && frame.vars.size > 0 && params.length > 0 && (simple || frame.hasAwait)) {
      const pnames = new Set<string>();
      for (const p of params) collectPatternNames(p, pnames);
      for (const name of pnames) if (frame.vars.has(name)) collidingParams.push(name);
    }
    let paramSave = '';
    let paramRestore = '';
    if (collidingParams.length > 0) {
      const saves: string[] = [];
      const restores: string[] = [];
      for (const name of collidingParams) {
        const tmp = fresh('p');
        saves.push(`${tmp}=${name}`);
        restores.push(`${name}=${tmp}`);
      }
      paramSave = `const ${saves.join(',')};`;
      paramRestore = `var ${restores.join(',')};`;
    }

    // Handle `function g()` colliding with another `function g()` or `var g`
    // when an awaiting async function body is wrapped in `try { ... }`.
    let fnHoist = '';
    if (!isGen && frame.hasAwait && isBlock && Array.isArray(body.body)) {
      const counts = new Map<string, number>();
      for (const st of body.body) {
        if (isNode(st) && st.type === 'FunctionDeclaration' && isNode(st.id)) {
          const nm = String(st.id.name);
          counts.set(nm, (counts.get(nm) ?? 0) + 1);
        }
      }
      if (counts.size > 0) {
        const lastAlias = new Map<string, string>();
        for (const st of body.body) {
          if (isNode(st) && st.type === 'FunctionDeclaration' && isNode(st.id)) {
            const nm = String(st.id.name);
            if ((counts.get(nm) ?? 0) > 1 || frame.vars.has(nm)) {
              const alias = fresh('fn');
              add(st.id.start, st.id.end, alias, 0);
              lastAlias.set(nm, alias);
            }
          }
        }
        if (lastAlias.size > 0) {
          const parts: string[] = [];
          for (const [nm, alias] of lastAlias) {
            parts.push(`${nm}=${helper}.rn(${alias},${JSON.stringify(nm)})`);
          }
          fnHoist = `var ${parts.join(',')};`;
        }
      }
    }

    // Anonymous `export default async function` gets a synthetic name for hoisting.
    const isAnonDefaultDecl =
      ty === 'FunctionDeclaration' &&
      !isNode(node.id) &&
      scope?.type === 'Program' &&
      parent?.type === 'ExportDefaultDeclaration';
    const synthName = isAnonDefaultDecl ? `${helper}_d` : undefined;

    // 1. Strip `async` (and `*` for generators) from the header.
    let paramsOpen = -1;
    let paramsClose = -1;
    if (isMethod && parent) {
      let p = parent.start;
      if (parent.type === 'MethodDefinition' && parent.static === true) {
        p = skipTrivia(text, p + 6);
      }
      const afterAsync = p + 5;
      // Keep ASI after a preceding class field without a semicolon:
      // `class C { a = 1\n async [k]() {} }` must not become `a = 1[k]()`.
      const needSemi =
        parent.type === 'MethodDefinition' && parent.static !== true && parent.computed === true;
      add(p, afterAsync, needSemi ? ';' : '', 0);
      if (isGen) {
        const star = findChar(text, afterAsync, '*');
        add(star, star + 1, ' ', 0);
      }
      paramsOpen = node.start;
    } else if (isArrow) {
      const afterAsync = node.start + 5;
      if (simple) {
        add(node.start, afterAsync, '', 0);
      } else {
        const rest = fresh('a');
        const fn = frame.hasAwait ? 'fna' : 'sya';
        const prefix = frame.hasAwait ? `(${frame.ctx})=>` : '';
        add(node.start, afterAsync, `(...${rest})=>${helper}.${fn}(${rest},${prefix}`, 0);
      }
    } else {
      const fnKw = skipTrivia(text, node.start + 5);
      add(node.start, node.start + 5, '', 0);
      let afterFn = fnKw + 8;
      if (isGen) {
        const star = findChar(text, afterFn, '*');
        add(star, star + 1, ' ', 0);
        afterFn = star + 1;
      }
      if (synthName) {
        openAt(fnKw + 8, depth, ` ${synthName}`, 1);
      }
      const afterId = isNode(node.id) ? node.id.end : afterFn;
      paramsOpen = findChar(text, afterId, '(');
    }

    if (!simple && !isArrow) {
      const last = params[params.length - 1] as Node;
      paramsClose = findChar(text, last.end, ')') + 1;
    }

    // 2. Rewrite body and return statements.
    const isPrivateMethod =
      isMethod &&
      parent?.type === 'MethodDefinition' &&
      isNode(parent.key) &&
      parent.key.type === 'PrivateIdentifier';
    const markSuffix = isMethod && !isPrivateMethod ? methodMark(helper, kind) : '';

    if (isGen) {
      const stmts = Array.isArray(body.body) ? body.body : [];
      const { pos, semi } = scopeStart(body, stmts);
      const superDecl =
        frame.superCtx && frame.superCtx.used
          ? `const ${frame.superCtx.get}=(k)=>super[k],${frame.superCtx.set}=(k,v)=>(super[k]=v);`
          : '';
      wrapBody(
        pos,
        body.end - 1,
        depth,
        `${semi ? ';' : ''}${guard}${superDecl}${paramSave}return ${helper}.ag(this,arguments,function*(){${paramRestore}`,
        `});${markSuffix}`,
      );
    } else if (!frame.hasAwait) {
      // Zero-await async function: execute synchronously inside a ContextPromise.
      if (isArrow) {
        if (simple) {
          if (isBlock) {
            const stmts = Array.isArray(body.body) ? body.body : [];
            const { pos, semi } = scopeStart(body, stmts);
            wrapBody(
              pos,
              body.end - 1,
              depth,
              `${semi ? ';' : ''}${paramSave}return ${helper}.sy(()=>{${paramRestore}`,
              '});',
            );
          } else {
            openAt(body.start, depth, `${helper}.sy(()=>(`, 2);
            closeAt(body.end, depth, '))', 2);
          }
        } else {
          closeAt(body.end, depth, ')', 2);
        }
      } else if (simple) {
        const stmts = Array.isArray(body.body) ? body.body : [];
        const { pos, semi } = scopeStart(body, stmts);
        wrapBody(
          pos,
          body.end - 1,
          depth,
          `${semi ? ';' : ''}${guard}${paramSave}return ${helper}.sy(()=>{${paramRestore}`,
          `});${markSuffix}`,
        );
      } else {
        const dummies = Array.from({ length: len }, () => fresh('d')).join(',');
        openAt(paramsOpen, depth, `(${dummies}){${guard}return ${helper}.sya(arguments,`, 2);
        openAt(paramsClose, depth, '=>', 2);
        closeAt(body.end, depth, `);${markSuffix}}`, 2);
      }
    } else {
      // Awaiting async function: native async arrow + H.ar/H.as + ContextPromise shell.
      const c = frame.ctx;
      const e = fresh('e');
      for (const { node: ret, depth: rd } of frame.returns) {
        if (isNode(ret.argument)) {
          openAt(ret.start + 6, rd, ` ${helper}.v(${c},`, 0);
          openAt(ret.argument.start, rd, '(', 1);
          closeAt(ret.argument.end, rd, '))', 0);
        } else {
          closeAt(ret.start + 6, rd, ` ${helper}.v(${c})`, 0);
        }
      }
      const tryClose = `;${helper}.v(${c})}catch(${e}){${helper}.er(${c},${e})}finally{${helper}.en(${c})}`;
      if (isArrow) {
        if (simple) {
          if (isBlock) {
            const stmts = Array.isArray(body.body) ? body.body : [];
            const { pos, semi } = scopeStart(body, stmts);
            wrapBody(
              pos,
              body.end - 1,
              depth,
              `${semi ? ';' : ''}${paramSave}return ${helper}.fn(async(${c})=>{${paramRestore}try{`,
              `${tryClose}});`,
            );
            if (fnHoist) openAt(pos, bodyDepth, fnHoist, 2);
          } else {
            openAt(body.start, depth, `${helper}.fn(async(${c})=>{try{${helper}.v(${c},(`, 2);
            closeAt(
              body.end,
              depth,
              `))}catch(${e}){${helper}.er(${c},${e})}finally{${helper}.en(${c})}})`,
              2,
            );
          }
        } else if (isBlock) {
          const stmts = Array.isArray(body.body) ? body.body : [];
          const { pos, semi } = scopeStart(body, stmts);
          const wrapOpen = paramSave ? `{${paramSave}return(async()=>` : '(async()=>';
          const wrapClose = paramSave ? ')();})' : ')())';
          openAt(body.start, depth, wrapOpen, 2);
          wrapBody(pos, body.end - 1, depth, `${semi ? ';' : ''}${paramRestore}try{`, tryClose);
          if (fnHoist) openAt(pos, bodyDepth, fnHoist, 2);
          closeAt(body.end, depth, wrapClose, 2);
        } else {
          openAt(body.start, depth, `(async()=>{try{${helper}.v(${c},(`, 2);
          closeAt(
            body.end,
            depth,
            `))}catch(${e}){${helper}.er(${c},${e})}finally{${helper}.en(${c})}})())`,
            2,
          );
        }
      } else if (simple) {
        const stmts = Array.isArray(body.body) ? body.body : [];
        const { pos, semi } = scopeStart(body, stmts);
        wrapBody(
          pos,
          body.end - 1,
          depth,
          `${semi ? ';' : ''}${guard}${paramSave}return ${helper}.fn(async(${c})=>{${paramRestore}try{`,
          `${tryClose}});${markSuffix}`,
        );
        if (fnHoist) openAt(pos, bodyDepth, fnHoist, 2);
      } else {
        const stmts = Array.isArray(body.body) ? body.body : [];
        const { pos, semi } = scopeStart(body, stmts);
        const dummies = Array.from({ length: len }, () => fresh('d')).join(',');
        const wrapOpen = paramSave ? `=>{${paramSave}return(async()=>` : '=>(async()=>';
        const wrapClose = paramSave ? ')();});' : ')());';
        openAt(
          paramsOpen,
          depth,
          `(${dummies}){${guard}return ${helper}.fna(arguments,(${c})=>`,
          2,
        );
        openAt(paramsClose, depth, wrapOpen, 2);
        wrapBody(pos, body.end - 1, depth, `${semi ? ';' : ''}${paramRestore}try{`, tryClose);
        if (fnHoist) openAt(pos, bodyDepth, fnHoist, 2);
        closeAt(body.end, depth, `${wrapClose}${markSuffix}}`, 2);
      }
    }

    // 3. Mark prototype (and name/length where needed) in the same pass.
    const mark = `${helper}.${kind}`;
    if (ty === 'FunctionDeclaration') {
      const name = isNode(node.id) && typeof node.id.name === 'string' ? node.id.name : undefined;
      if (synthName && scope) {
        const stmts = Array.isArray(scope.body) ? scope.body : [];
        const { pos } = scopeStart(scope, stmts);
        addScopeMark(pos, scopeDepth, `${mark}(${synthName},"default",true);`);
      } else if (name && scope && parent) {
        const stmts = Array.isArray(scope.body) ? scope.body : [];
        const stmt = `${mark}(${name});`;
        if (parent.type === 'SwitchCase') {
          declarations.push({
            node,
            scope: parent,
            name,
            at: node.start,
            depth: depth - 1,
            text: stmt,
          });
        } else if (
          parent === scope ||
          ((parent.type === 'ExportNamedDeclaration' ||
            parent.type === 'ExportDefaultDeclaration') &&
            scope.type === 'Program')
        ) {
          declarations.push({
            node,
            scope,
            name,
            at: scopeStart(scope, stmts).pos,
            depth: scopeDepth,
            text: stmt,
          });
        }
      }
    } else if (isMethod && parent) {
      const container = depth >= 2 ? stack[depth - 2] : undefined;
      if (container) {
        const info = containers.get(container) ?? {
          depth: depth - 2,
          pub: false,
          stat: '',
          inst: '',
        };
        if (isPrivateMethod && isNode(parent.key) && typeof parent.key.name === 'string') {
          const call = `${mark}(this.#${parent.key.name});`;
          if (parent.static === true) info.stat += call;
          else info.inst += call;
        } else {
          info.pub = true;
        }
        containers.set(container, info);
      }
    } else {
      const { outer, parent: ep, parentDepth } = unwrapParent(node);
      // A named async function expression can observe itself inside its body.
      const isIife = ep?.type === 'CallExpression' && ep.callee === outer && !isNode(node.id);
      if (!isIife) {
        const anonymous = isArrow || !isNode(node.id);
        const name = anonymous ? inferredName(outer, ep) : undefined;
        const needLen = isArrow && !simple && len > 0;
        const isNewCallee = ep?.type === 'NewExpression' && ep.callee === outer;
        const openParen = isNewCallee ? '(' : '';
        const closeParen = isNewCallee ? ')' : '';
        const lenArg = needLen ? `,false,${len}` : '';
        openAt(node.start, depth, `${openParen}${mark}(`, 0);
        let tail: string;
        if (name === undefined) {
          tail = needLen ? `,void 0,false,${len})${closeParen}` : `)${closeParen}`;
        } else if (name === '' && ep && isNode(ep.key)) {
          openAt(ep.key.start, parentDepth, `${helper}.k((`, 0);
          closeAt(ep.key.end, parentDepth, '))', 0);
          tail = `,${helper}.n()${lenArg})${closeParen}`;
        } else {
          tail = `,${JSON.stringify(name)}${lenArg})${closeParen}`;
        }
        closeAt(node.end, depth, tail, 5);
      }
    }
  };

  visit(tree, undefined, 0, rootFrame, undefined, 'expr', false);

  // Hoisted declaration marks and class/object method marks.
  for (const { node, scope, name, at, depth, text: stmt } of declarations) {
    if (declared.get(scope)?.get(name) === node) {
      addScopeMark(at, depth, stmt);
    }
  }
  for (const [pos, entry] of scopeMarks) {
    openAt(pos, entry.depth, (needsSemiAt.has(pos) ? ';' : '') + entry.text, 3);
  }
  for (const [container, info] of containers) {
    if (container.type === 'ClassBody') {
      let s = '';
      if (info.pub || info.stat) s += `static{${info.pub ? `${helper}.c(this);` : ''}${info.stat}}`;
      if (info.inst) s += `#${helper}_pm=(${info.inst.replaceAll(';', ',')}0);`;
      openAt(container.start + 1, info.depth, s, 3);
    } else {
      openAt(container.start, info.depth, `${helper}.o(`, 0);
      closeAt(container.end, info.depth, ')', 5);
    }
  }

  const isSwallowed = (e: Edit): boolean => {
    for (let i = 0; i < replacedRanges.length; i++) {
      const [rs, re] = replacedRanges[i];
      if (e.start === rs && e.end === re) continue;
      if (e.start > rs && e.start < re) return true;
      if (e.start === rs && e.end > rs && e.end < re) return true;
    }
    return false;
  };

  const renderSpan = (from: number, to: number): string => {
    const inner = edits
      .filter((e) => e.start >= from && e.end <= to && !isSwallowed(e))
      .sort((a, b) => a.start - b.start || a.rank - b.rank);
    let out = '';
    let cur = from;
    for (const e of inner) {
      if (e.start < cur) continue;
      out += origSlice(cur, e.start) + e.text;
      cur = e.end;
    }
    return out + origSlice(cur, to);
  };

  // Rewrite `super` inside async generator methods (innermost first).
  if (deferredSuper.length > 0) {
    deferredSuper.sort((a, b) => b.node.start - a.node.start);
    for (const { node, outer, ep, epDepth, ctx } of deferredSuper) {
      const prop = node.property;
      if (!isNode(prop)) continue;
      const computed = node.computed === true;
      const keyExpr = computed
        ? `(${renderSpan(prop.start, prop.end)})`
        : JSON.stringify(String(prop.name));
      if (ep?.type === 'AssignmentExpression' && ep.left === outer) {
        if (ep.operator !== '=' || !isNode(ep.right))
          throw fault(
            'ENOSYS',
            'Compound super assignment in async generator is unsupported in experimental async context',
          );
        replacedRanges.push([ep.start, ep.right.start]);
        add(ep.start, ep.right.start, `${ctx.set}(${keyExpr},(`, 0);
        closeAt(ep.right.end, epDepth, '))', 0);
      } else if (
        (ep?.type === 'UpdateExpression' && ep.argument === outer) ||
        (ep?.type === 'UnaryExpression' && ep.operator === 'delete' && ep.argument === outer)
      ) {
        throw fault(
          'ENOSYS',
          'Update or delete on super in async generator is unsupported in experimental async context',
        );
      } else if (ep?.type === 'CallExpression' && ep.callee === outer && !ep.optional) {
        const args = Array.isArray(ep.arguments) ? ep.arguments : [];
        const open = findChar(text, outer.end, '(');
        if (computed) replacedRanges.push([node.start, node.end]);
        add(node.start, node.end, `${ctx.get}(${keyExpr}).call`, 0);
        openAt(open + 1, epDepth, args.length > 0 ? 'this,' : 'this', 0);
      } else {
        if (computed) replacedRanges.push([node.start, node.end]);
        add(node.start, node.end, `${ctx.get}(${keyExpr})`, 0);
      }
    }
  }

  // Render `for await` headers innermost-first so nested functions inside a
  // header are already rewritten before the enclosing header captures them.
  if (deferredForAwait.length > 0) {
    deferredForAwait.sort((a, b) => b.outerStart - a.outerStart);
    for (const { outerStart, labels, node, frame, depth } of deferredForAwait) {
      const left = node.left;
      const right = node.right;
      const body = node.body;
      if (!isNode(left) || !isNode(right) || !isNode(body))
        throw fault('EPROTO', 'Missing for-await syntax positions');
      const it = fresh('i');
      const more = fresh('m');
      const step = fresh('t');
      const err = fresh('e');
      const caught = fresh('k');
      let bind: string;
      let bindClose = '';
      if (left.type === 'VariableDeclaration') {
        const decls = left.declarations;
        if (!Array.isArray(decls) || !isNode(decls[0]) || !isNode(decls[0].id))
          throw fault('EPROTO', 'Missing for-await binding');
        const idText = renderSpan(decls[0].id.start, decls[0].id.end);
        if (left.kind === 'await using') {
          const st = fresh('st');
          const de = fresh('de');
          bind = `const ${st}=[],${de}=[0];try{const ${idText}=${helper}.u(${st},${step}.value,1);`;
          bindClose = disposeFooter(frame, st, de);
        } else {
          bind = `${String(left.kind)} ${idText}=${step}.value;`;
        }
      } else {
        bind = `(${renderSpan(left.start, left.end)}=${step}.value);`;
      }
      const rhs = renderSpan(right.start, right.end);
      const header =
        `{const ${it}=${helper}.f(${rhs});let ${more},${step},${err};` +
        `try{${labels}for(;${more}=!(${step}=${emitAwait(frame, `${it}.next()`)}).done;${more}=false){${bind}`;
      const footer =
        `${bindClose}}}` +
        `catch(${caught}){${err}=[${caught}]}` +
        `finally{try{${more}&&(${step}=${it}.return)&&${emitAwait(frame, `${step}.call(${it})`)}}` +
        `finally{if(${err})throw ${err}[0]}}}`;
      replacedRanges.push([outerStart, body.start]);
      add(outerStart, body.start, header, 0);
      closeAt(body.end, depth, footer, 5);
    }
  }

  if (edits.length === 0 && !rootFrame.hasAwait) return plain(false);

  if (isModule) {
    add(prologueAt, prologueAt, prologue, -3_000_000_000);
    if (rootFrame.hasAwait) {
      add(text.length, text.length, `\n;${helper}.l(${options.module});`, 3_000_000_000);
    }
  }

  const active = replacedRanges.length === 0 ? edits : edits.filter((e) => !isSwallowed(e));
  active.sort((a, b) => a.start - b.start || a.rank - b.rank);

  let out = '';
  let cur = 0;
  const origEdits: { start: number; end: number; text: string }[] | undefined = options.trackEdits
    ? []
    : undefined;
  for (const e of active) {
    if (e.start < cur) continue;
    const os = toOrig(e.start);
    const oe = toOrig(e.end);
    out += source.slice(toOrig(cur), os) + e.text;
    if (origEdits) {
      const prev = origEdits[origEdits.length - 1];
      if (prev && prev.start === os && prev.end === os && oe === os) {
        prev.text += e.text;
      } else {
        origEdits.push({ start: os, end: oe, text: e.text });
      }
    }
    cur = e.end;
  }
  out += source.slice(toOrig(cur));

  return {
    source: out,
    topLevelAwait: rootFrame.hasAwait,
    edits: origEdits ? buildPostEdits(source, origEdits) : undefined,
    skipped: false,
  };
}
