import { Buffer } from 'buffer';
import { invalidArgType, invalidArgValue } from './node-errors';

export interface StripTypeScriptTypesOptions {
  mode?: 'strip' | 'transform';
  sourceMap?: boolean;
  sourceUrl?: string;
}

type Mode = 'strip' | 'transform';

type TokenKind =
  | 'ident'
  | 'private'
  | 'number'
  | 'string'
  | 'regex'
  | 'punct'
  | 'template_no_sub'
  | 'template_head'
  | 'template_middle'
  | 'template_tail'
  | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  start: number;
  end: number;
  lineBefore: boolean;
  hasEscape: boolean;
}

interface Replacement {
  start: number;
  end: number;
  text: string;
  /** True when the range is blanked to spaces, preserving line terminators. */
  blank: boolean;
}

interface SavePoint {
  pos: number;
  tok: Token;
  prevEnd: number;
  editsLen: number;
  ambigLen: number;
}

const MAX_DEPTH = 512;

function unsupportedSyntaxError(message: string): SyntaxError {
  return Object.assign(new SyntaxError(message), {
    code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  });
}

function invalidSyntaxError(message: string): SyntaxError {
  return Object.assign(new SyntaxError(message), {
    code: 'ERR_INVALID_TYPESCRIPT_SYNTAX',
  });
}

const IDENT_START_RE = /[\p{ID_Start}$_]/u;
const IDENT_CONT_RE = /[\p{ID_Continue}$\u200C\u200D]/u;
const SPACE_RE = /\s/;

function isLineTerminatorCode(c: number): boolean {
  return c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029;
}

function isHex(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isIdentStartCp(cp: number): boolean {
  if (cp < 128) {
    return (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 36 || cp === 95;
  }
  return IDENT_START_RE.test(String.fromCodePoint(cp));
}

function isIdentContCp(cp: number): boolean {
  if (cp < 128) {
    return (
      (cp >= 65 && cp <= 90) ||
      (cp >= 97 && cp <= 122) ||
      (cp >= 48 && cp <= 57) ||
      cp === 36 ||
      cp === 95
    );
  }
  return IDENT_CONT_RE.test(String.fromCodePoint(cp));
}

const PARAM_MODIFIERS = new Set(['public', 'private', 'protected', 'readonly', 'override']);
const NO_NEWLINE_MEMBER_MODS = new Set([
  'public',
  'private',
  'protected',
  'readonly',
  'override',
  'declare',
  'async',
  'accessor',
]);
const RESERVED_EXPR_KEYWORDS = new Set([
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
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'return',
  'super',
  'switch',
  'throw',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
]);
const RESERVED_TYPE_KEYWORDS = new Set([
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
  'finally',
  'for',
  'function',
  'if',
  'in',
  'instanceof',
  'let',
  'new',
  'return',
  'super',
  'switch',
  'throw',
  'try',
  'var',
  'while',
  'with',
]);
const DECLARE_STARTERS = new Set([
  'global',
  'module',
  'namespace',
  'enum',
  'const',
  'let',
  'var',
  'using',
  'function',
  'class',
  'abstract',
  'interface',
  'type',
  'async',
]);
const TYPE_ARG_FOLLOW_PUNCTS = new Set([
  '(',
  '.',
  '?.',
  '?',
  ':',
  ';',
  ',',
  ')',
  ']',
  '}',
  '/',
  '/=',
  '*',
  '*=',
  '**',
  '**=',
  '%',
  '%=',
  '&',
  '&=',
  '|',
  '|=',
  '^',
  '^=',
  '&&',
  '&&=',
  '||',
  '||=',
  '??',
  '??=',
  '==',
  '===',
  '!=',
  '!==',
  '=',
  '+=',
  '-=',
]);
const TYPE_ARG_FOLLOW_KWS = new Set(['in', 'instanceof', 'as', 'satisfies']);
const ASSIGN_PUNCTS = new Set([
  '=',
  '+=',
  '-=',
  '*=',
  '**=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '&&=',
  '||=',
  '??=',
]);
const BINARY_PUNCTS = new Set([
  '||',
  '??',
  '&&',
  '|',
  '^',
  '&',
  '==',
  '!=',
  '===',
  '!==',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
]);
const UNARY_PUNCTS = new Set(['+', '-', '~', '!', '++', '--']);
const UNARY_KWS = new Set(['delete', 'void', 'typeof']);
const THREE_PUNCTS = new Set(['...', '===', '!==', '??=', '&&=', '||=', '**=']);
const TWO_PUNCTS = new Set([
  '=>',
  '==',
  '!=',
  '&&',
  '||',
  '??',
  '++',
  '--',
  '**',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
]);
const RISKY_STMT_PUNCTS = new Set(['[', '(', '/', '/=', '+', '-', '*']);
const RISKY_STMT_KWS = new Set(['as', 'satisfies', 'in', 'instanceof', 'of']);

const LITERAL_KEYWORDS = new Set(['this', 'null', 'true', 'false']);

function blankText(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const c = src.charCodeAt(i);
    out += isLineTerminatorCode(c) ? src[i] : ' ';
  }
  return out;
}

/** Filters to non-overlapping outermost edits within [baseStart, baseEnd) and renders. */
function collectNormalizedEdits(
  edits: readonly Replacement[],
  baseStart: number,
  baseEnd: number,
): Replacement[] {
  const within = edits
    .map((e, idx) => ({ e, idx }))
    .filter(({ e }) => e.start >= baseStart && e.end <= baseEnd);
  // Earlier start first; zero-length inserts before spans at same start in original order;
  // among spans, longer first and non-blank before blank.
  within.sort((wa, wb) => {
    const a = wa.e;
    const b = wb.e;
    if (a.start !== b.start) return a.start - b.start;
    const az = a.start === a.end;
    const bz = b.start === b.end;
    if (az !== bz) return az ? -1 : 1;
    if (az) return wa.idx - wb.idx;
    if (a.end !== b.end) return b.end - a.end;
    if (a.blank !== b.blank) return a.blank ? 1 : -1;
    return wa.idx - wb.idx;
  });
  const out: Replacement[] = [];
  let cursor = baseStart;
  for (const { e } of within) {
    if (e.start < cursor) continue;
    out.push(e);
    if (e.end > cursor) cursor = e.end;
  }
  return out;
}

function renderEdits(
  code: string,
  edits: readonly Replacement[],
  baseStart: number,
  baseEnd: number,
): string {
  const norm = collectNormalizedEdits(edits, baseStart, baseEnd);
  if (norm.length === 0) return code.slice(baseStart, baseEnd);
  const parts: string[] = [];
  let cur = baseStart;
  for (const e of norm) {
    if (e.start > cur) parts.push(code.slice(cur, e.start));
    parts.push(e.blank ? blankText(code.slice(e.start, e.end)) : e.text);
    cur = e.end;
  }
  if (cur < baseEnd) parts.push(code.slice(cur, baseEnd));
  return parts.join('');
}

interface CtorSuperFrame {
  props: string[];
  sawSuper: boolean;
}

interface NsContext {
  name: string;
  instantiated: boolean;
}

class Parser {
  readonly code: string;
  readonly len: number;
  readonly mode: Mode;
  pos = 0;
  prevEnd = 0;
  tok: Token;
  edits: Replacement[] = [];
  depth = 0;
  inAsync = true;
  inGenerator = false;
  atTopLevel = true;
  ambient = 0;
  ambigColons: number[] = [];
  forbiddenArrowColons = new Set<number>();
  condRetryDepth = 0;
  superStack: Array<CtorSuperFrame | null> = [];
  nsStack: NsContext[] = [];
  nsCounter = 0;

  constructor(code: string, mode: Mode) {
    this.code = code;
    this.len = code.length;
    this.mode = mode;
    if (code.startsWith('#!')) {
      while (this.pos < this.len && !isLineTerminatorCode(code.charCodeAt(this.pos))) {
        this.pos += 1;
      }
    }
    this.tok = {
      kind: 'eof',
      value: '',
      start: 0,
      end: 0,
      lineBefore: true,
      hasEscape: false,
    };
    this.tok = this.scan(true);
  }

  enter(): void {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw invalidSyntaxError('Maximum nesting depth exceeded');
  }

  leave(): void {
    this.depth -= 1;
  }

  save(): SavePoint {
    return {
      pos: this.pos,
      tok: this.tok,
      prevEnd: this.prevEnd,
      editsLen: this.edits.length,
      ambigLen: this.ambigColons.length,
    };
  }

  restore(sp: SavePoint): void {
    this.pos = sp.pos;
    this.tok = sp.tok;
    this.prevEnd = sp.prevEnd;
    this.edits.length = sp.editsLen;
    this.ambigColons.length = sp.ambigLen;
  }

  blank(start: number, end: number): void {
    if (end > start) this.edits.push({ start, end, text: '', blank: true });
  }

  replace(start: number, end: number, text: string): void {
    this.edits.push({ start, end, text, blank: false });
  }

  /** Replace outer edits in [start, end) with `text` by pruning them out. */
  replaceSubtree(start: number, end: number, text: string): void {
    let w = 0;
    for (let r = 0; r < this.edits.length; r += 1) {
      const e = this.edits[r];
      const inside =
        e.end > e.start ? e.start >= start && e.end <= end : e.start > start && e.start < end;
      if (inside) continue;
      this.edits[w] = e;
      w += 1;
    }
    this.edits.length = w;
    this.edits.push({ start, end, text, blank: false });
  }

  blankSubtree(start: number, end: number, leadingSemi = false): void {
    let w = 0;
    for (let r = 0; r < this.edits.length; r += 1) {
      const e = this.edits[r];
      const inside =
        e.end > e.start ? e.start >= start && e.end <= end : e.start > start && e.start < end;
      if (inside) continue;
      this.edits[w] = e;
      w += 1;
    }
    this.edits.length = w;
    if (end <= start) {
      if (leadingSemi) this.replace(start, start, ';');
      return;
    }
    if (leadingSemi && !isLineTerminatorCode(this.code.charCodeAt(start))) {
      this.replace(start, start + 1, ';');
      if (end > start + 1) this.blank(start + 1, end);
    } else {
      if (leadingSemi) this.replace(start, start, ';');
      this.blank(start, end);
    }
  }

  hasNewlineInRange(start: number, end: number): boolean {
    for (let i = start; i < end; i += 1) {
      if (isLineTerminatorCode(this.code.charCodeAt(i))) return true;
    }
    return false;
  }

  unexpected(msg?: string): never {
    if (msg) throw invalidSyntaxError(msg);
    if (this.tok.kind === 'eof') throw invalidSyntaxError('Unexpected end of input');
    throw invalidSyntaxError(`Unexpected token \`${this.tok.value}\``);
  }

  // ---- Lexer ----

  readUnicodeEscape(at: number): { cp: number; end: number } {
    // at points to '\', at+1 must be 'u'.
    const code = this.code;
    if (code.charCodeAt(at + 1) !== 117) throw invalidSyntaxError('Invalid unicode escape');
    if (code.charCodeAt(at + 2) === 123) {
      let i = at + 3;
      let val = 0;
      if (i >= this.len || !isHex(code.charCodeAt(i))) {
        throw invalidSyntaxError('Invalid unicode escape');
      }
      while (i < this.len && isHex(code.charCodeAt(i))) {
        val = val * 16 + Number.parseInt(code[i], 16);
        if (val > 0x10ffff) throw invalidSyntaxError('Invalid unicode escape');
        i += 1;
      }
      if (code.charCodeAt(i) !== 125) throw invalidSyntaxError('Invalid unicode escape');
      return { cp: val, end: i + 1 };
    }
    if (at + 6 > this.len) throw invalidSyntaxError('Invalid unicode escape');
    for (let k = 2; k < 6; k += 1) {
      if (!isHex(code.charCodeAt(at + k))) throw invalidSyntaxError('Invalid unicode escape');
    }
    return { cp: Number.parseInt(code.slice(at + 2, at + 6), 16), end: at + 6 };
  }

  scanIdentFrom(start: number, prefix: string): { value: string; hasEscape: boolean } {
    const code = this.code;
    let hasEscape = false;
    let value = prefix;
    let chunkStart = this.pos;
    let first = true;
    while (this.pos < this.len) {
      const cu = code.charCodeAt(this.pos);
      if (cu === 92 && code.charCodeAt(this.pos + 1) === 117) {
        const esc = this.readUnicodeEscape(this.pos);
        if (first ? !isIdentStartCp(esc.cp) : !isIdentContCp(esc.cp)) {
          throw invalidSyntaxError('Invalid unicode escape in identifier');
        }
        value += code.slice(chunkStart, this.pos) + String.fromCodePoint(esc.cp);
        this.pos = esc.end;
        chunkStart = this.pos;
        hasEscape = true;
        first = false;
        continue;
      }
      const cp = cu >= 0xd800 && cu <= 0xdbff ? (code.codePointAt(this.pos) ?? cu) : cu;
      if (first ? !isIdentStartCp(cp) : !isIdentContCp(cp)) break;
      this.pos += cp > 0xffff ? 2 : 1;
      first = false;
    }
    if (first) throw invalidSyntaxError(`Unexpected token \`${code[start] ?? ''}\``);
    value += code.slice(chunkStart, this.pos);
    return { value, hasEscape };
  }

  scanTemplateChunk(start: number, isHead: boolean, lineBefore: boolean): Token {
    const code = this.code;
    let i = start + 1;
    while (i < this.len) {
      const c = code.charCodeAt(i);
      if (c === 92) {
        if (i + 1 >= this.len) break;
        if (code.charCodeAt(i + 1) === 13 && code.charCodeAt(i + 2) === 10) i += 3;
        else i += 2;
        continue;
      }
      if (c === 96) {
        i += 1;
        this.pos = i;
        return {
          kind: isHead ? 'template_no_sub' : 'template_tail',
          value: code.slice(start, i),
          start,
          end: i,
          lineBefore,
          hasEscape: false,
        };
      }
      if (c === 36 && code.charCodeAt(i + 1) === 123) {
        i += 2;
        this.pos = i;
        return {
          kind: isHead ? 'template_head' : 'template_middle',
          value: code.slice(start, i),
          start,
          end: i,
          lineBefore,
          hasEscape: false,
        };
      }
      i += 1;
    }
    throw invalidSyntaxError('Unterminated template literal');
  }

  scanDigits(pred: (c: number) => boolean): boolean {
    const code = this.code;
    let saw = false;
    let prevUnderscore = false;
    while (this.pos < this.len) {
      const c = code.charCodeAt(this.pos);
      if (pred(c)) {
        saw = true;
        prevUnderscore = false;
        this.pos += 1;
      } else if (c === 95) {
        if (!saw || prevUnderscore) throw invalidSyntaxError('Invalid numeric literal');
        prevUnderscore = true;
        this.pos += 1;
      } else {
        break;
      }
    }
    if (prevUnderscore) throw invalidSyntaxError('Invalid numeric literal');
    return saw;
  }

  scanNumber(start: number, lineBefore: boolean): Token {
    const code = this.code;
    const isDec = (c: number) => c >= 48 && c <= 57;
    let isFloat = false;
    const c0 = code.charCodeAt(this.pos);
    if (c0 === 46) {
      isFloat = true;
      this.pos += 1;
      this.scanDigits(isDec);
    } else if (c0 === 48) {
      const c1 = code.charCodeAt(this.pos + 1);
      if (c1 === 120 || c1 === 88) {
        this.pos += 2;
        if (!this.scanDigits(isHex)) throw invalidSyntaxError('Invalid hexadecimal literal');
        if (code.charCodeAt(this.pos) === 110) this.pos += 1;
        this.checkNumberTail();
        return this.makeSimple('number', start, lineBefore);
      }
      if (c1 === 111 || c1 === 79) {
        this.pos += 2;
        if (!this.scanDigits((c) => c >= 48 && c <= 55))
          throw invalidSyntaxError('Invalid octal literal');
        if (code.charCodeAt(this.pos) === 110) this.pos += 1;
        this.checkNumberTail();
        return this.makeSimple('number', start, lineBefore);
      }
      if (c1 === 98 || c1 === 66) {
        this.pos += 2;
        if (!this.scanDigits((c) => c === 48 || c === 49))
          throw invalidSyntaxError('Invalid binary literal');
        if (code.charCodeAt(this.pos) === 110) this.pos += 1;
        this.checkNumberTail();
        return this.makeSimple('number', start, lineBefore);
      }
      this.scanDigits(isDec);
    } else {
      this.scanDigits(isDec);
    }
    if (!isFloat && code.charCodeAt(this.pos) === 46) {
      isFloat = true;
      this.pos += 1;
      if (isDec(code.charCodeAt(this.pos))) this.scanDigits(isDec);
    }
    const ce = code.charCodeAt(this.pos);
    if (ce === 101 || ce === 69) {
      isFloat = true;
      this.pos += 1;
      const cs = code.charCodeAt(this.pos);
      if (cs === 43 || cs === 45) this.pos += 1;
      if (!this.scanDigits(isDec)) throw invalidSyntaxError('Invalid numeric literal');
    }
    if (!isFloat && code.charCodeAt(this.pos) === 110) this.pos += 1;
    this.checkNumberTail();
    return this.makeSimple('number', start, lineBefore);
  }

  checkNumberTail(): void {
    if (this.pos >= this.len) return;
    const c = this.code.charCodeAt(this.pos);
    if (c >= 48 && c <= 57) throw invalidSyntaxError('Invalid numeric literal');
    const cp = c >= 0xd800 && c <= 0xdbff ? (this.code.codePointAt(this.pos) ?? c) : c;
    if (isIdentStartCp(cp) || c === 92) {
      throw invalidSyntaxError('Identifier directly after number');
    }
  }

  makeSimple(kind: TokenKind, start: number, lineBefore: boolean): Token {
    return {
      kind,
      value: this.code.slice(start, this.pos),
      start,
      end: this.pos,
      lineBefore,
      hasEscape: false,
    };
  }

  scan(initialLineBefore = false): Token {
    const code = this.code;
    const len = this.len;
    let lineBefore = initialLineBefore;
    while (this.pos < len) {
      const c = code.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 11 || c === 12 || c === 0xa0 || c === 0xfeff) {
        this.pos += 1;
        continue;
      }
      if (isLineTerminatorCode(c)) {
        lineBefore = true;
        this.pos += 1;
        continue;
      }
      if (c > 127 && SPACE_RE.test(code[this.pos])) {
        this.pos += 1;
        continue;
      }
      if (c === 47) {
        const c2 = code.charCodeAt(this.pos + 1);
        if (c2 === 47) {
          this.pos += 2;
          while (this.pos < len && !isLineTerminatorCode(code.charCodeAt(this.pos))) this.pos += 1;
          continue;
        }
        if (c2 === 42) {
          this.pos += 2;
          let closed = false;
          while (this.pos < len) {
            const cc = code.charCodeAt(this.pos);
            if (isLineTerminatorCode(cc)) lineBefore = true;
            if (cc === 42 && code.charCodeAt(this.pos + 1) === 47) {
              this.pos += 2;
              closed = true;
              break;
            }
            this.pos += 1;
          }
          if (!closed) throw invalidSyntaxError('Unterminated block comment');
          continue;
        }
      }
      break;
    }

    const start = this.pos;
    if (start >= len) {
      return { kind: 'eof', value: '', start, end: start, lineBefore, hasEscape: false };
    }
    const c = code.charCodeAt(start);

    if (c === 96) return this.scanTemplateChunk(start, true, lineBefore);

    if (c === 39 || c === 34) {
      this.pos += 1;
      while (this.pos < len) {
        const cc = code.charCodeAt(this.pos);
        if (cc === 92) {
          if (this.pos + 1 >= len) break;
          if (code.charCodeAt(this.pos + 1) === 13 && code.charCodeAt(this.pos + 2) === 10)
            this.pos += 3;
          else this.pos += 2;
          continue;
        }
        if (cc === 10 || cc === 13) throw invalidSyntaxError('Unterminated string literal');
        if (cc === c) {
          this.pos += 1;
          return this.makeSimple('string', start, lineBefore);
        }
        this.pos += 1;
      }
      throw invalidSyntaxError('Unterminated string literal');
    }

    if (
      (c >= 48 && c <= 57) ||
      (c === 46 && code.charCodeAt(start + 1) >= 48 && code.charCodeAt(start + 1) <= 57)
    ) {
      return this.scanNumber(start, lineBefore);
    }

    const cp = c >= 0xd800 && c <= 0xdbff ? (code.codePointAt(start) ?? c) : c;
    if (isIdentStartCp(cp) || (c === 92 && code.charCodeAt(start + 1) === 117)) {
      const res = this.scanIdentFrom(start, '');
      return {
        kind: 'ident',
        value: res.value,
        start,
        end: this.pos,
        lineBefore,
        hasEscape: res.hasEscape,
      };
    }
    if (c === 35) {
      this.pos += 1;
      const res = this.scanIdentFrom(start, '#');
      return {
        kind: 'private',
        value: res.value,
        start,
        end: this.pos,
        lineBefore,
        hasEscape: res.hasEscape,
      };
    }

    if (start + 3 <= len) {
      const three = code.slice(start, start + 3);
      if (THREE_PUNCTS.has(three)) {
        this.pos += 3;
        return { kind: 'punct', value: three, start, end: this.pos, lineBefore, hasEscape: false };
      }
    }
    if (start + 2 <= len) {
      const two = code.slice(start, start + 2);
      if (TWO_PUNCTS.has(two)) {
        this.pos += 2;
        return { kind: 'punct', value: two, start, end: this.pos, lineBefore, hasEscape: false };
      }
      if (two === '?.') {
        const c3 = code.charCodeAt(start + 2);
        if (!(c3 >= 48 && c3 <= 57)) {
          this.pos += 2;
          return { kind: 'punct', value: '?.', start, end: this.pos, lineBefore, hasEscape: false };
        }
      }
    }

    this.pos += 1;
    return {
      kind: 'punct',
      value: code[start],
      start,
      end: this.pos,
      lineBefore,
      hasEscape: false,
    };
  }

  next(): void {
    this.prevEnd = this.tok.end;
    this.tok = this.scan(false);
  }

  rescanRegex(): void {
    const code = this.code;
    const start = this.tok.start;
    let i = start + 1;
    let inClass = false;
    while (i < this.len) {
      const c = code.charCodeAt(i);
      if (isLineTerminatorCode(c)) break;
      if (c === 92) {
        if (i + 1 >= this.len || isLineTerminatorCode(code.charCodeAt(i + 1))) break;
        i += 2;
        continue;
      }
      if (c === 91) inClass = true;
      else if (c === 93) inClass = false;
      else if (c === 47 && !inClass) {
        i += 1;
        while (i < this.len) {
          const fc = code.charCodeAt(i);
          if (fc < 128 && isIdentContCp(fc)) i += 1;
          else if (fc >= 128 && isIdentContCp(code.codePointAt(i) ?? fc)) {
            i += (code.codePointAt(i) ?? fc) > 0xffff ? 2 : 1;
          } else break;
        }
        this.pos = i;
        this.tok = {
          kind: 'regex',
          value: code.slice(start, i),
          start,
          end: i,
          lineBefore: this.tok.lineBefore,
          hasEscape: false,
        };
        return;
      }
      i += 1;
    }
    throw invalidSyntaxError('Unterminated regular expression');
  }

  peek(): Token {
    const savedPos = this.pos;
    const next = this.scan(false);
    this.pos = savedPos;
    return next;
  }

  peek2(): [Token, Token] {
    const savedPos = this.pos;
    const t1 = this.scan(false);
    const t2 = this.scan(false);
    this.pos = savedPos;
    return [t1, t2];
  }

  isKind(k: TokenKind): boolean {
    return this.tok.kind === k;
  }

  isReservedBinding(t: Token = this.tok): boolean {
    return !t.hasEscape && (RESERVED_EXPR_KEYWORDS.has(t.value) || LITERAL_KEYWORDS.has(t.value));
  }

  isPunct(v: string): boolean {
    return this.tok.kind === 'punct' && this.tok.value === v;
  }

  isKw(v: string): boolean {
    return this.tok.kind === 'ident' && !this.tok.hasEscape && this.tok.value === v;
  }

  tokIsKw(t: Token, v: string): boolean {
    return t.kind === 'ident' && !t.hasEscape && t.value === v;
  }

  eatPunct(v: string): boolean {
    if (this.isPunct(v)) {
      this.next();
      return true;
    }
    return false;
  }

  eatKw(v: string): boolean {
    if (this.isKw(v)) {
      this.next();
      return true;
    }
    return false;
  }

  expectPunct(v: string): void {
    if (!this.eatPunct(v)) this.unexpected(`Expected '${v}', got '${this.tok.value || '<eof>'}'`);
  }

  expectKw(v: string): void {
    if (!this.eatKw(v)) this.unexpected(`Expected '${v}', got '${this.tok.value || '<eof>'}'`);
  }

  expectIdent(): Token {
    if (this.tok.kind !== 'ident') this.unexpected('Expected identifier');
    const t = this.tok;
    this.next();
    return t;
  }

  canInsertSemi(): boolean {
    return this.tok.lineBefore || this.tok.kind === 'eof' || this.isPunct('}');
  }

  eatSemi(): void {
    if (this.eatPunct(';')) return;
    if (this.canInsertSemi()) return;
    this.unexpected("Expected ';'");
  }

  needsBlankSemi(): boolean {
    const t = this.tok;
    if (t.kind === 'punct' && RISKY_STMT_PUNCTS.has(t.value)) return true;
    if (t.kind === 'template_no_sub' || t.kind === 'template_head') return true;
    if (t.kind === 'ident' && !t.hasEscape && RISKY_STMT_KWS.has(t.value)) return true;
    return false;
  }

  // ---- Types ----

  parseTypeParams(allowVariance = true): void {
    this.expectPunct('<');
    let first = true;
    while (!this.isPunct('>') && this.tok.kind !== 'eof') {
      first = false;
      while (this.tok.kind === 'ident' && !this.tok.hasEscape) {
        const v = this.tok.value;
        if (v !== 'const' && v !== 'in' && v !== 'out') break;
        const nx = this.peek();
        if (nx.kind === 'ident' && !this.tokIsKw(nx, 'extends')) {
          if (!allowVariance && (v === 'in' || v === 'out')) {
            throw invalidSyntaxError(
              `'${v}' modifier can only appear on a type parameter of a class, interface or type alias`,
            );
          }
          this.next();
          continue;
        }
        break;
      }
      this.expectIdent();
      if (this.eatKw('extends')) this.parseType(false);
      if (this.eatPunct('=')) this.parseType(false);
      if (!this.eatPunct(',')) break;
    }
    if (first) this.unexpected('Type parameter list cannot be empty');
    this.expectPunct('>');
  }

  parseTypeArgs(): void {
    this.expectPunct('<');
    if (this.isPunct('>')) this.unexpected('Type argument list cannot be empty');
    for (;;) {
      this.parseType(false);
      if (!this.eatPunct(',')) break;
      if (this.isPunct('>')) break;
    }
    this.expectPunct('>');
  }

  tryParseTypeArgs(): boolean {
    const sp = this.save();
    try {
      this.parseTypeArgs();
      return true;
    } catch {
      this.restore(sp);
      return false;
    }
  }

  parseFnTypeParams(): void {
    this.expectPunct('(');
    if (this.isKw('this') && this.peek().kind === 'punct' && this.peek().value === ':') {
      this.next();
      this.next();
      this.parseType(false);
      if (!this.eatPunct(',') && !this.isPunct(')')) this.unexpected("Expected ','");
    }
    while (!this.isPunct(')') && this.tok.kind !== 'eof') {
      this.eatPunct('...');
      this.parseBindingPattern(false);
      this.eatPunct('?');
      if (this.eatPunct(':')) this.parseType(false);
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct(')');
  }

  isStartOfFunctionType(): boolean {
    if (this.isPunct('<')) return true;
    if (this.isKw('new')) return true;
    if (this.isKw('abstract') && this.tokIsKw(this.peek(), 'new')) return true;
    if (!this.isPunct('(')) return false;
    const nx = this.peek();
    if (nx.kind === 'punct' && (nx.value === ')' || nx.value === '...')) return true;
    const sp = this.save();
    try {
      this.parseFnTypeParams();
      const ok = this.isPunct('=>');
      this.restore(sp);
      return ok;
    } catch {
      this.restore(sp);
      return false;
    }
  }

  parseTypeOrPredicate(allowPredicate: boolean, noCond = false): void {
    if (allowPredicate && this.tok.kind === 'ident' && !this.tok.hasEscape) {
      if (this.tok.value === 'asserts') {
        const nx = this.peek();
        if (nx.kind === 'ident' && !nx.lineBefore) {
          this.next();
          this.next();
          if (this.isKw('is') && !this.tok.lineBefore) {
            this.next();
            this.parseType(noCond);
          }
          return;
        }
      }
      const v = this.tok.value;
      if (v !== 'true' && v !== 'false' && v !== 'null') {
        const nx = this.peek();
        if (this.tokIsKw(nx, 'is') && !nx.lineBefore) {
          this.next();
          this.next();
          this.parseType(noCond);
          return;
        }
      }
    }
    this.parseType(noCond);
  }

  parseType(noCond = false): void {
    this.enter();
    try {
      if (this.isStartOfFunctionType()) {
        this.parseFunctionOrCtorType(noCond);
        return;
      }
      this.parseUnionType(noCond);
      if (!noCond && !this.tok.lineBefore && this.eatKw('extends')) {
        this.parseType(true);
        this.expectPunct('?');
        this.parseType(false);
        this.expectPunct(':');
        this.parseType(false);
      }
    } finally {
      this.leave();
    }
  }

  parseFunctionOrCtorType(noCond: boolean): void {
    if (this.eatKw('abstract')) this.expectKw('new');
    else this.eatKw('new');
    if (this.isPunct('<')) this.parseTypeParams(false);
    this.parseFnTypeParams();
    this.expectPunct('=>');
    this.parseTypeOrPredicate(true, noCond);
  }

  parseUnionType(noCond: boolean): void {
    this.eatPunct('|');
    this.parseIntersectionType(noCond);
    while (this.eatPunct('|')) {
      this.parseIntersectionType(noCond);
    }
  }

  parseIntersectionType(noCond: boolean): void {
    this.eatPunct('&');
    if (this.isStartOfFunctionType()) {
      this.parseFunctionOrCtorType(noCond);
      return;
    }
    this.parseTypeOperator(noCond);
    while (this.eatPunct('&')) {
      if (this.isStartOfFunctionType()) {
        this.parseFunctionOrCtorType(noCond);
        return;
      }
      this.parseTypeOperator(noCond);
    }
  }

  parseTypeOperator(noCond: boolean): void {
    this.enter();
    try {
      if (this.isKw('keyof') || this.isKw('readonly') || this.isKw('unique')) {
        this.next();
        this.parseTypeOperator(noCond);
        return;
      }
      if (this.eatKw('infer')) {
        this.expectIdent();
        if (!this.tok.lineBefore && this.isKw('extends')) {
          const sp = this.save();
          this.next();
          let bad = false;
          try {
            this.parseType(true);
          } catch {
            bad = true;
          }
          if (bad || (!noCond && this.isPunct('?'))) {
            this.restore(sp);
          }
        }
        return;
      }
      this.parsePostfixType();
    } finally {
      this.leave();
    }
  }

  parsePostfixType(): void {
    this.parsePrimaryType();
    while (this.isPunct('[') && !this.tok.lineBefore) {
      this.next();
      if (!this.isPunct(']')) this.parseType(false);
      this.expectPunct(']');
    }
  }

  parsePrimaryType(): void {
    const t = this.tok;
    if (this.eatPunct('(')) {
      this.parseType(false);
      this.expectPunct(')');
      return;
    }
    if (this.eatPunct('[')) {
      while (!this.isPunct(']') && this.tok.kind !== 'eof') {
        this.eatPunct('...');
        if (this.tok.kind === 'ident') {
          const nx = this.peek();
          if (nx.kind === 'punct' && nx.value === ':') {
            this.next();
            this.next();
            this.parseType(false);
            if (!this.eatPunct(',')) break;
            continue;
          }
          if (nx.kind === 'punct' && nx.value === '?') {
            const [, nx2] = this.peek2();
            if (nx2.kind === 'punct' && nx2.value === ':') {
              this.next();
              this.next();
              this.next();
              this.parseType(false);
              if (!this.eatPunct(',')) break;
              continue;
            }
          }
        }
        this.parseType(false);
        this.eatPunct('?');
        if (!this.eatPunct(',')) break;
      }
      this.expectPunct(']');
      return;
    }
    if (this.isPunct('{')) {
      this.parseObjectOrMappedType();
      return;
    }
    if (this.isPunct('-') || this.isPunct('+')) {
      this.next();
      if (this.tok.kind !== 'number') this.unexpected('Expected number literal type');
      this.next();
      return;
    }
    if (t.kind === 'string' || t.kind === 'number' || t.kind === 'template_no_sub') {
      this.next();
      return;
    }
    if (t.kind === 'template_head') {
      this.next();
      for (;;) {
        this.parseType(false);
        if (!this.isPunct('}')) this.unexpected("Expected '}' in template literal type");
        this.tok = this.scanTemplateChunk(this.tok.start, false, this.tok.lineBefore);
        const done = this.tok.kind === 'template_tail';
        this.next();
        if (done) break;
      }
      return;
    }
    if (this.eatKw('typeof')) {
      if (this.isKw('import') && this.peek().kind === 'punct' && this.peek().value === '(') {
        this.parseImportType();
        return;
      }
      this.expectIdent();
      while (this.isPunct('.') && this.peek().kind === 'ident') {
        this.next();
        this.next();
      }
      if (this.isPunct('<') && !this.tok.lineBefore) this.tryParseTypeArgs();
      return;
    }
    if (this.isKw('import') && this.peek().kind === 'punct' && this.peek().value === '(') {
      this.parseImportType();
      return;
    }
    if (t.kind === 'ident') {
      if (!t.hasEscape && RESERVED_TYPE_KEYWORDS.has(t.value)) this.unexpected();
      this.next();
      while (this.isPunct('.') && this.peek().kind === 'ident') {
        this.next();
        this.next();
      }
      if (this.isPunct('<') && !this.tok.lineBefore) this.tryParseTypeArgs();
      return;
    }
    this.unexpected();
  }

  parseImportType(): void {
    this.expectKw('import');
    this.expectPunct('(');
    this.parseType(false);
    if (this.eatPunct(',')) {
      if (!this.isPunct(')')) this.parseType(false);
      this.eatPunct(',');
    }
    this.expectPunct(')');
    while (this.isPunct('.') && this.peek().kind === 'ident') {
      this.next();
      this.next();
    }
    if (this.isPunct('<') && !this.tok.lineBefore) this.tryParseTypeArgs();
  }

  tryParseMappedType(): boolean {
    const sp = this.save();
    try {
      this.expectPunct('{');
      if (this.isPunct('+') || this.isPunct('-')) {
        this.next();
        this.expectKw('readonly');
      } else {
        this.eatKw('readonly');
      }
      this.expectPunct('[');
      this.expectIdent();
      this.expectKw('in');
      this.parseType(false);
      if (this.eatKw('as')) this.parseType(false);
      this.expectPunct(']');
      if (this.isPunct('+') || this.isPunct('-')) {
        this.next();
        this.expectPunct('?');
      } else {
        this.eatPunct('?');
      }
      if (this.eatPunct(':')) this.parseType(false);
      this.eatPunct(';');
      this.expectPunct('}');
      return true;
    } catch {
      this.restore(sp);
      return false;
    }
  }

  parseObjectOrMappedType(): void {
    if (this.tryParseMappedType()) return;
    this.parseTypeMembersBlock();
  }

  parseTypeMembersBlock(): void {
    this.expectPunct('{');
    while (!this.isPunct('}') && this.tok.kind !== 'eof') {
      if (this.eatPunct(';') || this.eatPunct(',')) continue;
      this.parseTypeMember();
      if (this.eatPunct(';') || this.eatPunct(',')) continue;
      if (this.isPunct('}') || this.tok.lineBefore) continue;
      this.unexpected("Expected ';' or ',' between type members");
    }
    this.expectPunct('}');
  }

  isMemberPropStart(t: Token): boolean {
    return (
      t.kind === 'ident' ||
      t.kind === 'string' ||
      t.kind === 'number' ||
      (t.kind === 'punct' && t.value === '[')
    );
  }

  parseTypeMember(): void {
    if (this.isPunct('<') || this.isPunct('(')) {
      if (this.isPunct('<')) this.parseTypeParams(false);
      this.parseFnTypeParams();
      if (this.eatPunct(':')) this.parseTypeOrPredicate(true);
      return;
    }
    if (this.isKw('new')) {
      const nx = this.peek();
      if (nx.kind === 'punct' && (nx.value === '<' || nx.value === '(')) {
        this.next();
        if (this.isPunct('<')) this.parseTypeParams(false);
        this.parseFnTypeParams();
        if (this.eatPunct(':')) this.parseTypeOrPredicate(true);
        return;
      }
    }
    if (this.isKw('readonly')) {
      const nx = this.peek();
      if (!nx.lineBefore && this.isMemberPropStart(nx)) this.next();
    }
    // Index signature
    if (this.isPunct('[')) {
      const [n1, n2] = this.peek2();
      if (n1.kind === 'ident' && n2.kind === 'punct' && n2.value === ':') {
        this.next();
        this.next();
        this.next();
        this.parseType(false);
        this.expectPunct(']');
        this.expectPunct(':');
        this.parseType(false);
        return;
      }
    }
    let isAccessor = false;
    if (this.isKw('get') || this.isKw('set')) {
      const nx = this.peek();
      if (!nx.lineBefore && this.isMemberPropStart(nx)) {
        isAccessor = true;
        this.next();
      }
    }
    if (this.tok.kind === 'ident' || this.tok.kind === 'string' || this.tok.kind === 'number') {
      this.next();
    } else if (this.eatPunct('[')) {
      this.parseAssignment(true);
      this.expectPunct(']');
    } else {
      this.unexpected();
    }
    if (!isAccessor) this.eatPunct('?');
    if (this.isPunct('<') || this.isPunct('(')) {
      if (this.isPunct('<')) this.parseTypeParams(false);
      this.parseFnTypeParams();
      if (this.eatPunct(':')) this.parseTypeOrPredicate(true);
      return;
    }
    if (isAccessor) this.unexpected("Expected '(' after accessor name");
    if (this.eatPunct(':')) this.parseType(false);
  }

  // ---- Decorators / bindings / params ----

  parseDecorators(): void {
    while (this.eatPunct('@')) {
      if (this.eatPunct('(')) {
        this.parseExpression(true);
        this.expectPunct(')');
      } else {
        this.expectIdent();
      }
      while (this.eatPunct('.')) {
        if (this.tok.kind !== 'ident' && this.tok.kind !== 'private') this.unexpected();
        this.next();
      }
      if (this.isPunct('<')) {
        const sp = this.save();
        const start = this.tok.start;
        if (this.tryParseTypeArgs() && this.isPunct('(')) {
          this.blank(start, this.prevEnd);
        } else {
          this.restore(sp);
        }
      }
      if (this.isPunct('(')) this.parseArgs();
    }
  }

  parseBindingPattern(allowInit: boolean, names?: string[]): void {
    this.enter();
    try {
      if (this.isKind('ident')) {
        if (this.isReservedBinding()) this.unexpected();
        if (names) names.push(this.tok.value);
        this.next();
        return;
      }
      if (this.eatPunct('[')) {
        while (!this.isPunct(']') && this.tok.kind !== 'eof') {
          if (this.eatPunct(',')) continue;
          const rest = this.eatPunct('...');
          this.parseBindingPattern(allowInit, names);
          if (!rest && allowInit && this.eatPunct('=')) this.parseAssignment(true);
          if (!this.eatPunct(',')) break;
        }
        this.expectPunct(']');
        return;
      }
      if (this.eatPunct('{')) {
        while (!this.isPunct('}') && this.tok.kind !== 'eof') {
          if (this.eatPunct('...')) {
            this.parseBindingPattern(allowInit, names);
            this.eatPunct(',');
            break;
          }
          if (this.isKind('ident')) {
            const nx = this.peek();
            if (!(nx.kind === 'punct' && nx.value === ':')) {
              if (this.isReservedBinding()) this.unexpected();
              if (names) names.push(this.tok.value);
              this.next();
              if (allowInit && this.eatPunct('=')) this.parseAssignment(true);
              if (!this.eatPunct(',')) break;
              continue;
            }
          }
          if (this.isKind('ident') || this.isKind('string') || this.isKind('number')) {
            this.next();
          } else if (this.eatPunct('[')) {
            this.parseAssignment(true);
            this.expectPunct(']');
          } else {
            this.unexpected();
          }
          this.expectPunct(':');
          this.parseBindingPattern(allowInit, names);
          if (allowInit && this.eatPunct('=')) this.parseAssignment(true);
          if (!this.eatPunct(',')) break;
        }
        this.expectPunct('}');
        return;
      }
      this.unexpected();
    } finally {
      this.leave();
    }
  }

  /** Returns param-prop names plus metadata for arrow disambiguation. */
  parseParamList(isConstructor: boolean): {
    paramProps: string[];
    ambiguous: boolean;
    openStart: number;
    closeStart: number;
  } {
    const openStart = this.tok.start;
    this.expectPunct('(');
    const paramProps: string[] = [];
    let hasUnambig = false;
    let count = 0;

    if (this.isKw('this')) {
      const start = this.tok.start;
      this.next();
      this.expectPunct(':');
      this.parseType(false);
      if (!this.eatPunct(',') && !this.isPunct(')')) this.unexpected("Expected ','");
      this.blank(start, this.prevEnd);
      hasUnambig = true;
    }

    while (!this.isPunct(')') && this.tok.kind !== 'eof') {
      count += 1;
      if (this.isPunct('@')) {
        hasUnambig = true;
        this.parseDecorators();
      }
      let hadMod = false;
      while (
        this.tok.kind === 'ident' &&
        !this.tok.hasEscape &&
        PARAM_MODIFIERS.has(this.tok.value)
      ) {
        const nx = this.peek();
        if (nx.kind === 'ident' || (nx.kind === 'punct' && nx.value === '@')) {
          if (!isConstructor) {
            throw invalidSyntaxError(
              'A parameter property is only allowed in a constructor implementation',
            );
          }
          if (this.mode === 'strip' && this.ambient === 0) {
            throw unsupportedSyntaxError(
              'TypeScript parameter property is not supported in strip-only mode',
            );
          }
          this.blank(this.tok.start, this.tok.end);
          this.next();
          hadMod = true;
          hasUnambig = true;
          if (this.isPunct('@')) this.parseDecorators();
          continue;
        }
        break;
      }
      if (this.eatPunct('...')) {
        if (hadMod) throw invalidSyntaxError('A parameter property cannot be a rest parameter');
        hasUnambig = true;
      }
      if (hadMod) {
        if (this.tok.kind !== 'ident')
          throw invalidSyntaxError(
            'A parameter property may not be declared using a binding pattern',
          );
        paramProps.push(this.tok.value);
      }
      this.parseBindingPattern(true);
      if (this.isPunct('?')) {
        this.blank(this.tok.start, this.tok.end);
        this.next();
        hasUnambig = true;
      }
      if (this.isPunct(':')) {
        const cs = this.tok.start;
        this.next();
        this.parseType(false);
        this.blank(cs, this.prevEnd);
        hasUnambig = true;
      }
      if (this.eatPunct('=')) {
        this.parseAssignment(true);
      }
      if (!this.eatPunct(',')) break;
      if (this.isPunct(')')) hasUnambig = true;
    }
    const closeStart = this.tok.start;
    this.expectPunct(')');
    return { paramProps, ambiguous: count > 0 && !hasUnambig, openStart, closeStart };
  }

  // ---- Expressions ----

  parseArgs(): void {
    this.expectPunct('(');
    while (!this.isPunct(')') && this.tok.kind !== 'eof') {
      this.eatPunct('...');
      this.parseAssignment(true);
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct(')');
  }

  parseExpression(allowIn: boolean): void {
    this.parseAssignment(allowIn);
    while (this.eatPunct(',')) this.parseAssignment(allowIn);
  }

  tryParseArrowHead(): { isAsync: boolean } | null {
    const sp = this.save();
    try {
      let isAsync = false;
      if (this.isKw('async')) {
        this.next();
        if (this.tok.lineBefore) {
          this.restore(sp);
          return null;
        }
        isAsync = true;
      }
      if (this.tok.kind === 'ident' && !this.isReservedBinding()) {
        this.next();
        if (this.isPunct('=>') && !this.tok.lineBefore) {
          this.next();
          return { isAsync };
        }
        this.restore(sp);
        return null;
      }
      let angleStart = -1;
      let angleEnd = -1;
      if (this.isPunct('<')) {
        angleStart = this.tok.start;
        this.parseTypeParams(false);
        angleEnd = this.prevEnd;
      }
      if (!this.isPunct('(')) {
        this.restore(sp);
        return null;
      }
      const pinfo = this.parseParamList(false);
      if (angleStart !== -1) {
        if (this.hasNewlineInRange(angleStart, pinfo.openStart)) {
          this.replace(angleStart, angleStart + 1, '(');
          this.blank(angleStart + 1, pinfo.openStart + 1);
        } else {
          this.blank(angleStart, angleEnd);
        }
      }
      let retColonStart = -1;
      let retEnd = -1;
      if (this.isPunct(':')) {
        retColonStart = this.tok.start;
        if (angleStart === -1 && pinfo.ambiguous && this.forbiddenArrowColons.has(retColonStart)) {
          this.restore(sp);
          return null;
        }
        this.next();
        this.parseTypeOrPredicate(true);
        retEnd = this.prevEnd;
      }
      if (!this.isPunct('=>') || this.tok.lineBefore) {
        this.restore(sp);
        return null;
      }
      if (retColonStart !== -1) {
        if (this.hasNewlineInRange(pinfo.closeStart, this.tok.start)) {
          const lastCu = this.code.charCodeAt(retEnd - 1);
          const pad = lastCu >= 0xdc00 && lastCu <= 0xdfff ? 2 : 1;
          this.blank(pinfo.closeStart, retEnd - pad);
          this.replace(retEnd - pad, retEnd, pad === 2 ? ' )' : ')');
        } else {
          this.blank(retColonStart, retEnd);
        }
        if (angleStart === -1 && pinfo.ambiguous) this.ambigColons.push(retColonStart);
      }
      this.next();
      return { isAsync };
    } catch {
      this.restore(sp);
      return null;
    }
  }

  isPotentialArrowStart(): boolean {
    if (this.isPunct('(') || this.isPunct('<')) return true;
    if (this.tok.kind === 'ident') {
      const nx = this.peek();
      if (nx.kind === 'punct' && nx.value === '=>' && !nx.lineBefore) return true;
      if (this.isKw('async') && !nx.lineBefore) {
        if (nx.kind === 'punct' && (nx.value === '(' || nx.value === '<')) return true;
        if (nx.kind === 'ident' && !this.tokIsKw(nx, 'function')) {
          const [, n2] = this.peek2();
          if (n2.kind === 'punct' && n2.value === '=>' && !n2.lineBefore) return true;
        }
      }
    }
    return false;
  }

  parseArrowBody(isAsync: boolean, allowIn: boolean): void {
    const prevAsync = this.inAsync;
    const prevGen = this.inGenerator;
    const prevTop = this.atTopLevel;
    this.inAsync = isAsync;
    this.inGenerator = false;
    this.atTopLevel = false;
    try {
      if (this.isPunct('{')) this.parseBlock();
      else this.parseAssignment(allowIn);
    } finally {
      this.inAsync = prevAsync;
      this.inGenerator = prevGen;
      this.atTopLevel = prevTop;
    }
  }

  parseAssignment(allowIn: boolean): void {
    this.enter();
    try {
      if (this.inGenerator && this.isKw('yield')) {
        this.next();
        if (!this.tok.lineBefore) {
          if (this.eatPunct('*')) {
            this.parseAssignment(allowIn);
          } else if (this.canStartExpression()) {
            this.parseAssignment(allowIn);
          }
        }
        return;
      }
      if (this.isPotentialArrowStart()) {
        const head = this.tryParseArrowHead();
        if (head) {
          this.parseArrowBody(head.isAsync, allowIn);
          return;
        }
      }
      this.parseConditional(allowIn);
      const ac = this.assignOpTokCount();
      if (ac > 0) {
        for (let k = 0; k < ac; k += 1) this.next();
        this.parseAssignment(allowIn);
      }
    } finally {
      this.leave();
    }
  }

  assignOpTokCount(): number {
    if (this.tok.kind !== 'punct') return 0;
    if (ASSIGN_PUNCTS.has(this.tok.value)) return 1;
    const s = this.tok.start;
    if (this.tok.value === '<' && this.code.startsWith('<<=', s)) return 3;
    if (this.tok.value === '>') {
      if (this.code.startsWith('>>>=', s)) return 4;
      if (this.code.startsWith('>>=', s)) return 3;
    }
    return 0;
  }

  parseConditional(allowIn: boolean): void {
    this.parseBinary(allowIn);
    if (!this.eatPunct('?')) return;
    const sp = this.save();
    let ok = false;
    let firstErr: unknown;
    try {
      this.parseAssignment(true);
      if (this.isPunct(':')) ok = true;
    } catch (err) {
      firstErr = err;
    }
    if (!ok) {
      const added = this.ambigColons.slice(sp.ambigLen);
      if (added.length > 0 && this.condRetryDepth < 6) {
        const fresh = added.filter((c) => !this.forbiddenArrowColons.has(c));
        if (fresh.length > 0) {
          this.restore(sp);
          for (const c of fresh) this.forbiddenArrowColons.add(c);
          this.condRetryDepth += 1;
          try {
            this.parseAssignment(true);
          } finally {
            this.condRetryDepth -= 1;
            for (const c of fresh) this.forbiddenArrowColons.delete(c);
          }
          ok = true;
        }
      }
      if (!ok) {
        if (firstErr) throw firstErr;
      }
    }
    this.expectPunct(':');
    this.parseAssignment(allowIn);
  }

  binaryOpTokCount(allowIn: boolean): number {
    if (this.tok.kind === 'ident' && !this.tok.hasEscape) {
      if (this.tok.value === 'instanceof') return 1;
      if (this.tok.value === 'in') return allowIn ? 1 : 0;
      return 0;
    }
    if (this.tok.kind !== 'punct') return 0;
    const v = this.tok.value;
    if (BINARY_PUNCTS.has(v)) return 1;
    const s = this.tok.start;
    if (v === '<') {
      if (this.code.startsWith('<<=', s)) return 0;
      if (this.code.charCodeAt(s + 1) === 60) return 2;
      if (this.code.charCodeAt(s + 1) === 61) {
        const nx = this.peek();
        if (nx.kind === 'punct' && nx.value === '=') return 2;
        return 0;
      }
      return 1;
    }
    if (v === '>') {
      if (this.code.startsWith('>>>=', s)) return 0;
      if (this.code.startsWith('>>>', s)) return 3;
      if (this.code.startsWith('>>=', s)) return 0;
      if (this.code.startsWith('>>', s)) return 2;
      if (this.code.charCodeAt(s + 1) === 61) {
        const nx = this.peek();
        if (nx.kind === 'punct' && nx.value === '=') return 2;
        return 0;
      }
      return 1;
    }
    return 0;
  }

  parseBinary(allowIn: boolean): void {
    this.parseUnary();
    for (;;) {
      if (!this.tok.lineBefore && (this.isKw('as') || this.isKw('satisfies'))) {
        const isAs = this.tok.value === 'as';
        const start = this.tok.start;
        this.next();
        if (isAs && this.isKw('const')) this.next();
        else this.parseType(false);
        this.blank(start, this.prevEnd);
        continue;
      }
      const n = this.binaryOpTokCount(allowIn);
      if (n === 0) break;
      for (let k = 0; k < n; k += 1) this.next();
      this.parseUnary();
    }
  }

  canStartExpression(): boolean {
    const t = this.tok;
    if (t.kind === 'eof') return false;
    if (
      t.kind === 'number' ||
      t.kind === 'string' ||
      t.kind === 'regex' ||
      t.kind === 'template_no_sub' ||
      t.kind === 'template_head' ||
      t.kind === 'private'
    ) {
      return true;
    }
    if (t.kind === 'punct') {
      return (
        UNARY_PUNCTS.has(t.value) ||
        t.value === '(' ||
        t.value === '[' ||
        t.value === '{' ||
        t.value === '/' ||
        t.value === '/=' ||
        t.value === '<' ||
        t.value === '@'
      );
    }
    if (t.kind === 'ident') {
      if (t.hasEscape) return true;
      if (
        UNARY_KWS.has(t.value) ||
        t.value === 'new' ||
        t.value === 'super' ||
        t.value === 'import' ||
        t.value === 'function' ||
        t.value === 'class'
      ) {
        return true;
      }
      return !RESERVED_EXPR_KEYWORDS.has(t.value);
    }
    return false;
  }

  parseUnary(): void {
    this.enter();
    try {
      if (this.tok.kind === 'punct' && UNARY_PUNCTS.has(this.tok.value)) {
        this.next();
        this.parseUnary();
        return;
      }
      if (this.tok.kind === 'ident' && !this.tok.hasEscape && UNARY_KWS.has(this.tok.value)) {
        this.next();
        this.parseUnary();
        return;
      }
      if (this.inAsync && this.isKw('await')) {
        const sp = this.save();
        this.next();
        if (!this.atTopLevel || this.canStartExpression()) {
          this.parseUnary();
          return;
        }
        this.restore(sp);
      }
      if (this.isPunct('<')) {
        const sp = this.save();
        const start = this.tok.start;
        let ok = false;
        try {
          this.next();
          if (this.isKw('const') && this.peek().kind === 'punct' && this.peek().value === '>') {
            this.next();
          } else {
            this.parseType(false);
          }
          if (this.eatPunct('>') && this.canStartExpression()) ok = true;
        } catch {
          ok = false;
        }
        if (ok) {
          if (this.mode === 'strip' && this.ambient === 0) {
            throw unsupportedSyntaxError(
              'The angle-bracket syntax for type assertions, `<T>expr`, is not supported in type strip mode',
            );
          }
          // Replace entire <T> and trailing whitespace up to operand so multiline return/throw doesn't ASI.
          this.replace(start, this.tok.start, '');
          this.parseUnary();
          return;
        }
        this.restore(sp);
        this.unexpected('Expression expected');
      }
      this.parseMember(true, false);
      if (!this.tok.lineBefore && (this.isPunct('++') || this.isPunct('--'))) {
        this.next();
      }
    } finally {
      this.leave();
    }
  }

  canFollowTypeArgs(gtEnd: number, inExtends: boolean): boolean {
    const nxtCh = this.code.charCodeAt(gtEnd);
    if (nxtCh === 61 || nxtCh === 62) return false;
    const t = this.tok;
    if (t.kind === 'eof') return true;
    if (t.kind === 'template_no_sub' || t.kind === 'template_head') return true;
    if (t.kind === 'punct' && t.value === '(') return true;
    if (inExtends) {
      if (t.kind === 'punct' && t.value === '{') return true;
      if (this.isKw('implements')) return true;
    }
    if (t.lineBefore) {
      if (t.kind === 'punct' && (t.value === '+' || t.value === '-')) return false;
      return true;
    }
    if (t.kind === 'punct') return TYPE_ARG_FOLLOW_PUNCTS.has(t.value);
    if (t.kind === 'ident' && !t.hasEscape) return TYPE_ARG_FOLLOW_KWS.has(t.value);
    return false;
  }

  parseMember(allowCall: boolean, inExtends: boolean): void {
    this.enter();
    try {
      let sawSuperBare = false;
      let superStart = -1;
      if (this.eatKw('new')) {
        if (this.isPunct('.') && this.tokIsKw(this.peek(), 'target')) {
          this.next();
          this.next();
        } else {
          this.parseMember(false, inExtends);
          if (this.isPunct('(')) this.parseArgs();
        }
      } else if (this.isKw('super')) {
        superStart = this.tok.start;
        this.next();
        sawSuperBare = true;
      } else if (this.eatKw('import')) {
        if (this.eatPunct('.')) {
          if (this.eatKw('meta')) {
            // import.meta
          } else if ((this.eatKw('source') || this.eatKw('defer')) && this.isPunct('(')) {
            this.parseArgs();
          } else {
            this.unexpected();
          }
        } else if (this.isPunct('(')) {
          this.parseArgs();
        } else {
          this.unexpected();
        }
      } else if (this.tok.kind === 'private') {
        this.next();
      } else {
        this.parsePrimary();
      }

      if (sawSuperBare) {
        if (allowCall && this.isPunct('(')) {
          this.parseArgs();
          const frame = this.superStack[this.superStack.length - 1];
          if (frame) {
            frame.sawSuper = true;
            const assigns = frame.props.map((p) => `this.${p} = ${p}`).join(', ');
            this.replace(superStart, superStart, '(');
            this.replace(this.prevEnd, this.prevEnd, `, ${assigns}, this)`);
          }
        } else if (!this.isPunct('.') && !this.isPunct('[')) {
          this.unexpected("'super' must be followed by '(', '.', or '['");
        }
      }

      for (;;) {
        if (this.eatPunct('.')) {
          if (this.tok.kind !== 'ident' && this.tok.kind !== 'private')
            this.unexpected('Expected property name');
          this.next();
          continue;
        }
        if (this.eatPunct('[')) {
          this.parseExpression(true);
          this.expectPunct(']');
          continue;
        }
        if (allowCall && this.isPunct('(')) {
          this.parseArgs();
          continue;
        }
        if (this.tok.kind === 'template_no_sub') {
          this.next();
          continue;
        }
        if (this.tok.kind === 'template_head') {
          this.parseTemplate();
          continue;
        }
        if (allowCall && this.eatPunct('?.')) {
          if (this.tok.kind === 'ident' || this.tok.kind === 'private') {
            this.next();
            continue;
          }
          if (this.eatPunct('[')) {
            this.parseExpression(true);
            this.expectPunct(']');
            continue;
          }
          if (this.isPunct('<')) {
            const start = this.tok.start;
            this.parseTypeArgs();
            this.blank(start, this.prevEnd);
            this.parseArgs();
            continue;
          }
          if (this.isPunct('(')) {
            this.parseArgs();
            continue;
          }
          this.unexpected();
        }
        if (this.isPunct('!') && !this.tok.lineBefore) {
          this.blank(this.tok.start, this.tok.end);
          this.next();
          continue;
        }
        if (this.isPunct('<')) {
          const nc = this.code.charCodeAt(this.tok.start + 1);
          if (nc !== 60 && nc !== 61) {
            const sp = this.save();
            const start = this.tok.start;
            if (this.tryParseTypeArgs() && this.canFollowTypeArgs(this.prevEnd, inExtends)) {
              this.blank(start, this.prevEnd);
              continue;
            }
            this.restore(sp);
          }
        }
        break;
      }
    } finally {
      this.leave();
    }
  }

  parseTemplate(): void {
    this.next(); // consume template_head
    for (;;) {
      this.parseExpression(true);
      if (!this.isPunct('}')) this.unexpected("Expected '}' in template expression");
      this.tok = this.scanTemplateChunk(this.tok.start, false, this.tok.lineBefore);
      const done = this.tok.kind === 'template_tail';
      this.next();
      if (done) break;
    }
  }

  parsePrimary(): void {
    if (this.isPunct('/') || this.isPunct('/=')) {
      this.rescanRegex();
      this.next();
      return;
    }
    const t = this.tok;
    if (
      t.kind === 'number' ||
      t.kind === 'string' ||
      t.kind === 'regex' ||
      t.kind === 'template_no_sub'
    ) {
      this.next();
      return;
    }
    if (t.kind === 'template_head') {
      this.parseTemplate();
      return;
    }
    if (this.eatPunct('(')) {
      this.parseExpression(true);
      this.expectPunct(')');
      return;
    }
    if (this.eatPunct('[')) {
      while (!this.isPunct(']') && this.tok.kind !== 'eof') {
        if (this.eatPunct(',')) continue;
        this.eatPunct('...');
        this.parseAssignment(true);
        if (!this.eatPunct(',')) break;
      }
      this.expectPunct(']');
      return;
    }
    if (this.isPunct('{')) {
      this.parseObjectLiteral();
      return;
    }
    if (this.isPunct('@')) {
      this.parseDecorators();
      if (this.isKw('abstract') && this.tokIsKw(this.peek(), 'class') && !this.peek().lineBefore) {
        this.blank(this.tok.start, this.tok.end);
        this.next();
      }
      this.parseClass(false);
      return;
    }
    if (this.isKw('class')) {
      this.parseClass(false);
      return;
    }
    if (this.isKw('abstract')) {
      const nx = this.peek();
      if (this.tokIsKw(nx, 'class') && !nx.lineBefore) {
        this.blank(this.tok.start, this.tok.end);
        this.next();
        this.parseClass(false);
        return;
      }
    }
    if (this.isKw('function')) {
      this.parseFunctionExpr(false);
      return;
    }
    if (this.isKw('async')) {
      const nx = this.peek();
      if (this.tokIsKw(nx, 'function') && !nx.lineBefore) {
        this.next();
        this.parseFunctionExpr(true);
        return;
      }
    }
    if (t.kind === 'ident') {
      if (!t.hasEscape && RESERVED_EXPR_KEYWORDS.has(t.value)) this.unexpected();
      this.next();
      return;
    }
    this.unexpected('Expression expected');
  }

  parseObjectLiteral(): void {
    this.expectPunct('{');
    while (!this.isPunct('}') && this.tok.kind !== 'eof') {
      if (this.eatPunct('...')) {
        this.parseAssignment(true);
        if (!this.eatPunct(',')) break;
        continue;
      }
      let isAsync = false;
      let isGen = false;
      let isAccessor = false;
      if (this.isKw('async')) {
        const nx = this.peek();
        if (
          !nx.lineBefore &&
          ((nx.kind === 'punct' && nx.value === '*') || this.isMemberPropStart(nx))
        ) {
          isAsync = true;
          this.next();
        }
      }
      if (this.eatPunct('*')) {
        isGen = true;
      } else if (!isAsync && (this.isKw('get') || this.isKw('set'))) {
        const nx = this.peek();
        if (this.isMemberPropStart(nx)) {
          isAccessor = true;
          this.next();
        }
      }
      let isBareIdent = false;
      if (this.tok.kind === 'ident') {
        isBareIdent = !this.isReservedBinding();
        this.next();
      } else if (this.tok.kind === 'string' || this.tok.kind === 'number') {
        this.next();
      } else if (this.eatPunct('[')) {
        this.parseAssignment(true);
        this.expectPunct(']');
      } else {
        this.unexpected();
      }

      if (isAsync || isGen || isAccessor || this.isPunct('<') || this.isPunct('(')) {
        if (this.isPunct('<')) {
          const ts = this.tok.start;
          this.parseTypeParams(false);
          this.blank(ts, this.prevEnd);
        }
        this.parseParamList(false);
        if (this.isPunct(':')) {
          const cs = this.tok.start;
          this.next();
          this.parseTypeOrPredicate(true);
          this.blank(cs, this.prevEnd);
        }
        this.parseFunctionBody(isAsync, isGen, null);
      } else if (this.eatPunct(':')) {
        this.parseAssignment(true);
      } else if (isBareIdent && this.eatPunct('=')) {
        this.parseAssignment(true);
      } else if (!isBareIdent) {
        this.unexpected("Expected ':' in object literal");
      }
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct('}');
  }

  parseFunctionBody(isAsync: boolean, isGen: boolean, superFrame: CtorSuperFrame | null): void {
    const pa = this.inAsync;
    const pg = this.inGenerator;
    const pt = this.atTopLevel;
    this.inAsync = isAsync;
    this.inGenerator = isGen;
    this.atTopLevel = false;
    this.superStack.push(superFrame);
    try {
      this.parseBlock();
    } finally {
      this.superStack.pop();
      this.inAsync = pa;
      this.inGenerator = pg;
      this.atTopLevel = pt;
    }
  }

  parseFunctionExpr(isAsync: boolean): void {
    this.expectKw('function');
    const isGen = this.eatPunct('*');
    if (
      this.tok.kind === 'ident' &&
      (this.tok.hasEscape || !RESERVED_EXPR_KEYWORDS.has(this.tok.value))
    ) {
      this.next();
    }
    if (this.isPunct('<')) {
      const ts = this.tok.start;
      this.parseTypeParams(false);
      this.blank(ts, this.prevEnd);
    }
    this.parseParamList(false);
    if (this.isPunct(':')) {
      const cs = this.tok.start;
      this.next();
      this.parseTypeOrPredicate(true);
      this.blank(cs, this.prevEnd);
    }
    if (!this.isPunct('{')) this.unexpected("Expected '{' for function expression body");
    this.parseFunctionBody(isAsync, isGen, null);
  }

  // ---- Classes ----

  parseHeritageTypeList(): void {
    for (;;) {
      this.expectIdent();
      while (this.isPunct('.') && this.peek().kind === 'ident') {
        this.next();
        this.next();
      }
      if (this.isPunct('<')) this.parseTypeArgs();
      if (!this.eatPunct(',')) break;
    }
  }

  /** Returns class name if present. */
  parseClass(requireName: boolean): string | undefined {
    this.expectKw('class');
    let name: string | undefined;
    if (
      this.tok.kind === 'ident' &&
      !this.isKw('extends') &&
      !this.isKw('implements') &&
      (this.tok.hasEscape || !RESERVED_EXPR_KEYWORDS.has(this.tok.value))
    ) {
      name = this.tok.value;
      this.next();
    } else if (requireName) {
      this.unexpected('Expected class name');
    }
    if (this.isPunct('<')) {
      const ts = this.tok.start;
      this.parseTypeParams(true);
      this.blank(ts, this.prevEnd);
    }
    let hasExtends = false;
    if (this.eatKw('extends')) {
      hasExtends = true;
      this.parseMember(true, true);
    }
    if (this.isKw('implements')) {
      const is = this.tok.start;
      this.next();
      this.parseHeritageTypeList();
      this.blank(is, this.prevEnd);
    }
    const openEnd = this.tok.end;
    this.expectPunct('{');
    const declaredParamProps: string[] = [];
    let prevTerminated = true;
    this.superStack.push(null);
    try {
      while (!this.isPunct('}') && this.tok.kind !== 'eof') {
        if (this.eatPunct(';')) {
          prevTerminated = true;
          continue;
        }
        prevTerminated = this.parseClassMember(hasExtends, declaredParamProps, prevTerminated);
      }
    } finally {
      this.superStack.pop();
    }
    this.expectPunct('}');
    if (declaredParamProps.length > 0 && this.mode === 'transform') {
      const fields = [...new Set(declaredParamProps)].map((p) => `${p};`).join(' ');
      this.replace(openEnd, openEnd, ` ${fields}`);
    }
    return name;
  }

  isClassMemberFollow(t: Token): boolean {
    return (
      t.kind === 'ident' ||
      t.kind === 'private' ||
      t.kind === 'string' ||
      t.kind === 'number' ||
      (t.kind === 'punct' && (t.value === '[' || t.value === '*'))
    );
  }

  isAccessorModifier(): boolean {
    if (!this.isKw('get') && !this.isKw('set')) return false;
    const sp = this.save();
    try {
      this.next();
      if (this.eatPunct('[')) {
        this.parseAssignment(true);
        if (!this.eatPunct(']')) {
          this.restore(sp);
          return false;
        }
      } else if (
        this.tok.kind === 'ident' ||
        this.tok.kind === 'private' ||
        this.tok.kind === 'string' ||
        this.tok.kind === 'number'
      ) {
        this.next();
      } else {
        this.restore(sp);
        return false;
      }
      const ok = this.isPunct('(') || this.isPunct('<');
      this.restore(sp);
      return ok;
    } catch {
      this.restore(sp);
      return false;
    }
  }

  putSemiAtBlankStart(pos: number): void {
    for (let idx = this.edits.length - 1; idx >= 0; idx -= 1) {
      const e = this.edits[idx];
      if (e.blank && e.start === pos && e.end > pos) {
        if (e.end === pos + 1) this.edits.splice(idx, 1);
        else e.start = pos + 1;
        this.replace(pos, pos + 1, ';');
        return;
      }
    }
  }

  /** Returns true if the member ended with `;` or `}` in emitted JS. */
  parseClassMember(
    hasExtends: boolean,
    declaredParamProps: string[],
    prevTerminated: boolean,
  ): boolean {
    const memberStart = this.tok.start;
    if (this.isPunct('@')) this.parseDecorators();

    if (this.isKw('static')) {
      const nx = this.peek();
      if (nx.kind === 'punct' && nx.value === '{') {
        this.next();
        this.parseFunctionBody(false, false, null);
        return true;
      }
    }

    let isDeclare = false;
    let isAbstract = false;
    let isAsync = false;
    let isStatic = false;
    let isAccessor = false;
    let firstBlankedModStart = -1;

    while (this.tok.kind === 'ident' && !this.tok.hasEscape) {
      const v = this.tok.value;
      if (NO_NEWLINE_MEMBER_MODS.has(v)) {
        const nx = this.peek();
        if (!nx.lineBefore && this.isClassMemberFollow(nx)) {
          if (PARAM_MODIFIERS.has(v)) {
            if (firstBlankedModStart === -1) firstBlankedModStart = this.tok.start;
            this.blank(this.tok.start, this.tok.end);
          } else if (v === 'declare') {
            isDeclare = true;
            if (firstBlankedModStart === -1) firstBlankedModStart = this.tok.start;
            this.blank(this.tok.start, this.tok.end);
          } else if (v === 'async') {
            isAsync = true;
          }
          this.next();
          continue;
        }
        break;
      }
      if (v === 'static' || v === 'abstract') {
        const nx = this.peek();
        if (this.isClassMemberFollow(nx)) {
          if (v === 'abstract') {
            isAbstract = true;
            if (firstBlankedModStart === -1) firstBlankedModStart = this.tok.start;
            this.blank(this.tok.start, this.tok.end);
          } else {
            isStatic = true;
          }
          this.next();
          continue;
        }
        break;
      }
      if (v === 'get' || v === 'set') {
        if (this.isAccessorModifier()) {
          isAccessor = true;
          this.next();
        }
        break;
      }
      break;
    }

    const emitModSemi = (): void => {
      if (
        !prevTerminated &&
        firstBlankedModStart === memberStart &&
        !isDeclare &&
        !isAbstract &&
        this.ambient === 0
      ) {
        this.putSemiAtBlankStart(firstBlankedModStart);
      }
    };

    // Index signature: [k: T]: U
    if (this.isPunct('[')) {
      const [n1, n2] = this.peek2();
      if (n1.kind === 'ident' && n2.kind === 'punct' && n2.value === ':') {
        this.next();
        this.next();
        this.next();
        this.parseType(false);
        this.expectPunct(']');
        this.expectPunct(':');
        this.parseType(false);
        this.eatPunct(';');
        const semi = !prevTerminated && this.needsMemberBlankSemi();
        this.blankSubtree(memberStart, this.prevEnd, semi);
        return prevTerminated || semi;
      }
    }

    const isGen = this.eatPunct('*');
    let isCtorName = false;
    let keywordFieldName = false;
    if (this.tok.kind === 'ident') {
      isCtorName =
        !isStatic && !isAsync && !isGen && !isAccessor && this.tok.value === 'constructor';
      const nv = this.tok.value;
      keywordFieldName =
        nv === 'get' || nv === 'set' || nv === 'static' || nv === 'async' || nv === 'accessor';
      this.next();
    } else if (
      this.tok.kind === 'private' ||
      this.tok.kind === 'string' ||
      this.tok.kind === 'number'
    ) {
      this.next();
    } else if (this.eatPunct('[')) {
      this.parseAssignment(true);
      this.expectPunct(']');
    } else {
      this.unexpected();
    }

    let firstStrippedFieldPunct = -1;
    if ((this.isPunct('?') || this.isPunct('!')) && !this.tok.lineBefore) {
      firstStrippedFieldPunct = this.tok.start;
      this.blank(this.tok.start, this.tok.end);
      this.next();
    }

    let hasTypeParams = false;
    if (this.isPunct('<') && !this.tok.lineBefore) {
      const ts = this.tok.start;
      this.parseTypeParams(false);
      this.blank(ts, this.prevEnd);
      hasTypeParams = true;
    }

    if (
      (this.isPunct('(') && !this.tok.lineBefore) ||
      hasTypeParams ||
      isAccessor ||
      isGen ||
      isAsync
    ) {
      const pinfo = this.parseParamList(isCtorName);
      if (this.isPunct(':')) {
        const cs = this.tok.start;
        this.next();
        this.parseTypeOrPredicate(true);
        this.blank(cs, this.prevEnd);
      }
      if (this.isPunct('{')) {
        const bodyOpenEnd = this.tok.end;
        const needProps = pinfo.paramProps.length > 0 && this.mode === 'transform';
        const frame: CtorSuperFrame | null =
          needProps && hasExtends ? { props: pinfo.paramProps, sawSuper: false } : null;
        if (needProps) for (const p of pinfo.paramProps) declaredParamProps.push(p);
        this.parseFunctionBody(isAsync, isGen, frame);
        if (needProps && !hasExtends) {
          const assigns = pinfo.paramProps.map((p) => `this.${p} = ${p};`).join(' ');
          this.replace(bodyOpenEnd, bodyOpenEnd, ` ${assigns}`);
        }
        if (isAbstract || isDeclare) {
          const semi = !prevTerminated && this.needsMemberBlankSemi();
          this.blankSubtree(memberStart, this.prevEnd, semi);
          return prevTerminated || semi;
        }
        emitModSemi();
        return true;
      }
      if (pinfo.paramProps.length > 0 && this.ambient === 0) {
        throw invalidSyntaxError(
          'A parameter property is only allowed in a constructor implementation',
        );
      }
      this.eatSemi();
      const semi = !prevTerminated && this.needsMemberBlankSemi();
      this.blankSubtree(memberStart, this.prevEnd, semi);
      return prevTerminated || semi;
    }

    if (this.isPunct(':')) {
      const cs = this.tok.start;
      if (firstStrippedFieldPunct === -1) firstStrippedFieldPunct = cs;
      this.next();
      this.parseType(false);
      this.blank(cs, this.prevEnd);
    }
    let hasInit = false;
    if (this.eatPunct('=')) {
      hasInit = true;
      const pt = this.atTopLevel;
      const pa = this.inAsync;
      const pg = this.inGenerator;
      this.atTopLevel = false;
      this.inAsync = false;
      this.inGenerator = false;
      try {
        this.parseAssignment(true);
      } finally {
        this.atTopLevel = pt;
        this.inAsync = pa;
        this.inGenerator = pg;
      }
    }
    const hadExplicitSemi = this.isPunct(';');
    this.eatSemi();
    if (isDeclare || isAbstract) {
      const semi = !prevTerminated && this.needsMemberBlankSemi();
      this.blankSubtree(memberStart, this.prevEnd, semi);
      return prevTerminated || semi;
    }
    emitModSemi();
    if (
      keywordFieldName &&
      !hasInit &&
      !hadExplicitSemi &&
      firstStrippedFieldPunct !== -1 &&
      this.ambient === 0
    ) {
      this.putSemiAtBlankStart(firstStrippedFieldPunct);
      return true;
    }
    return hadExplicitSemi;
  }

  needsMemberBlankSemi(): boolean {
    const t = this.tok;
    if (t.kind === 'punct' && (t.value === '}' || t.value === ';')) return false;
    if (t.kind === 'eof') return false;
    return true;
  }

  // ---- Statements and declarations ----

  parseBlock(): void {
    this.expectPunct('{');
    while (!this.isPunct('}') && this.tok.kind !== 'eof') {
      this.parseStatement(true);
    }
    this.expectPunct('}');
  }

  parseImportAttributesOpt(): void {
    if (this.tok.lineBefore) return;
    if (!this.isKw('with') && !this.isKw('assert')) return;
    const nx = this.peek();
    if (nx.kind !== 'punct' || nx.value !== '{') return;
    this.next();
    this.next();
    while (!this.isPunct('}') && this.tok.kind !== 'eof') {
      if (this.tok.kind !== 'ident' && this.tok.kind !== 'string') this.unexpected();
      this.next();
      this.expectPunct(':');
      if (this.tok.kind !== 'string') this.unexpected('Expected string import attribute value');
      this.next();
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct('}');
  }

  parseFromClause(): void {
    this.expectKw('from');
    if (this.tok.kind !== 'string') this.unexpected('Expected module specifier string');
    this.next();
    this.parseImportAttributesOpt();
  }

  parseNamedSpecifiers(): void {
    this.expectPunct('{');
    while (!this.isPunct('}') && this.tok.kind !== 'eof') {
      let isType = false;
      let typeStart = -1;
      if (this.isKw('type')) {
        const [n1, n2] = this.peek2();
        if (n1.kind === 'ident' || n1.kind === 'string') {
          if (this.tokIsKw(n1, 'as')) {
            // `type as foo` is binding type as foo (unless `type as as foo` or `type as,` or `type as }`).
            if (
              (n2.kind === 'punct' && (n2.value === ',' || n2.value === '}')) ||
              this.tokIsKw(n2, 'as')
            ) {
              // For `type as as`: check further via save.
              if (this.tokIsKw(n2, 'as')) {
                const sp = this.save();
                this.next();
                this.next();
                this.next();
                const term = this.isPunct(',') || this.isPunct('}');
                this.restore(sp);
                if (!term) isType = true;
              } else {
                isType = true;
              }
            }
          } else {
            isType = true;
          }
        }
        if (isType) {
          typeStart = this.tok.start;
          this.next();
        }
      }
      if (this.tok.kind !== 'ident' && this.tok.kind !== 'string') this.unexpected();
      this.next();
      if (this.eatKw('as')) {
        if (this.tok.kind !== 'ident' && this.tok.kind !== 'string') this.unexpected();
        this.next();
      }
      const hadComma = this.eatPunct(',');
      if (isType) this.blank(typeStart, this.prevEnd);
      if (!hadComma) break;
    }
    this.expectPunct('}');
  }

  isImportEquals(): { typeOnly: boolean } | null {
    // tok is after `import`.
    if (this.tok.kind !== 'ident') return null;
    const [n1, n2] = this.peek2();
    if (n1.kind === 'punct' && n1.value === '=') return { typeOnly: false };
    if (this.isKw('type') && n1.kind === 'ident' && n2.kind === 'punct' && n2.value === '=') {
      return { typeOnly: true };
    }
    return null;
  }

  parseImportEquals(stmtStart: number, isExport: boolean, typeOnly: boolean): void {
    if (typeOnly) this.expectKw('type');
    const nameTok = this.expectIdent();
    this.expectPunct('=');
    const rhsStart = this.tok.start;
    if (this.isKw('require') && this.peek().kind === 'punct' && this.peek().value === '(') {
      this.next();
      this.next();
      if (this.tok.kind !== 'string') this.unexpected('Expected string in require()');
      this.next();
      this.expectPunct(')');
    } else {
      this.expectIdent();
      while (this.eatPunct('.')) this.expectIdent();
    }
    const rhsEnd = this.prevEnd;
    this.eatSemi();
    if (typeOnly || this.ambient > 0) {
      this.blankSubtree(stmtStart, this.prevEnd, this.needsBlankSemi());
      return;
    }
    if (this.mode === 'strip') {
      throw unsupportedSyntaxError('TypeScript import equals is not supported in strip-only mode');
    }
    const rhs = this.code.slice(rhsStart, rhsEnd);
    const ns = this.nsStack[this.nsStack.length - 1];
    if (ns) {
      ns.instantiated = true;
      const tail = isExport ? ` ${ns.name}.${nameTok.value} = ${nameTok.value};` : '';
      this.replaceSubtree(stmtStart, this.prevEnd, `const ${nameTok.value} = ${rhs};${tail}`);
    } else {
      const prefix = isExport ? 'export ' : '';
      this.replaceSubtree(stmtStart, this.prevEnd, `${prefix}const ${nameTok.value} = ${rhs};`);
    }
  }

  parseImportDecl(): void {
    if (!this.atTopLevel && this.ambient === 0 && this.nsStack.length === 0) {
      this.unexpected("'import' and 'export' may only appear at the top level");
    }
    const start = this.tok.start;
    this.expectKw('import');
    const ie = this.isImportEquals();
    if (ie) {
      this.parseImportEquals(start, false, ie.typeOnly);
      return;
    }
    if (this.tok.kind === 'string') {
      this.next();
      this.parseImportAttributesOpt();
      this.eatSemi();
      return;
    }
    // `import type ...` disambiguation.
    let typeOnly = false;
    if (this.isKw('type')) {
      const [n1, n2] = this.peek2();
      if (n1.kind === 'punct' && (n1.value === '{' || n1.value === '*')) {
        typeOnly = true;
      } else if (n1.kind === 'ident') {
        // `import type from './x'` has n1=from, n2=string -> NOT typeOnly.
        if (!(this.tokIsKw(n1, 'from') && n2.kind === 'string')) {
          typeOnly = true;
        }
      }
      if (typeOnly) this.next();
    } else if (this.isKw('defer') && this.peek().kind === 'punct' && this.peek().value === '*') {
      this.next();
    } else if (this.isKw('source')) {
      const [n1, n2] = this.peek2();
      if (n1.kind === 'ident' && !(this.tokIsKw(n1, 'from') && n2.kind === 'string')) {
        this.next();
      }
    }

    if (this.eatPunct('*')) {
      this.expectKw('as');
      this.expectIdent();
    } else if (this.isPunct('{')) {
      this.parseNamedSpecifiers();
    } else {
      this.expectIdent();
      if (this.eatPunct(',')) {
        if (this.eatPunct('*')) {
          this.expectKw('as');
          this.expectIdent();
        } else {
          this.parseNamedSpecifiers();
        }
      }
    }
    this.parseFromClause();
    this.eatSemi();
    if (typeOnly) {
      this.blankSubtree(start, this.prevEnd, this.needsBlankSemi());
    }
  }

  parseExportDecl(decStart = -1): void {
    const ns = this.nsStack[this.nsStack.length - 1];
    if (!this.atTopLevel && this.ambient === 0 && !ns) {
      this.unexpected("'import' and 'export' may only appear at the top level");
    }
    const exportStart = this.tok.start;
    const exportEnd = this.tok.end;
    const stmtStart = decStart !== -1 ? decStart : exportStart;
    this.expectKw('export');

    if (decStart === -1 && this.eatPunct('=')) {
      if (this.mode === 'strip' && this.ambient === 0) {
        throw unsupportedSyntaxError(
          'TypeScript export assignment is not supported in strip-only mode',
        );
      }
      if (this.ambient === 0) {
        this.replace(exportStart, this.prevEnd, 'module.exports =');
      }
      this.parseAssignment(true);
      this.eatSemi();
      return;
    }

    if (decStart === -1 && this.isKw('as')) {
      const [n1, n2] = this.peek2();
      if (this.tokIsKw(n1, 'namespace') && n2.kind === 'ident') {
        this.next();
        this.next();
        this.next();
        this.eatSemi();
        this.blankSubtree(stmtStart, this.prevEnd, this.needsBlankSemi());
        return;
      }
    }

    if (decStart === -1 && this.isKw('import')) {
      this.next();
      const ie = this.isImportEquals();
      if (!ie) this.unexpected('Expected import equals declaration');
      this.parseImportEquals(stmtStart, true, ie.typeOnly);
      return;
    }

    if (decStart === -1 && this.isKw('type')) {
      const nx = this.peek();
      if (nx.kind === 'punct' && (nx.value === '{' || nx.value === '*')) {
        this.next();
        if (this.isPunct('{')) {
          this.parseNamedSpecifiers();
          if (this.isKw('from')) this.parseFromClause();
        } else {
          this.next();
          if (this.eatKw('as')) {
            if (this.tok.kind !== 'ident' && this.tok.kind !== 'string') this.unexpected();
            this.next();
          }
          this.parseFromClause();
        }
        this.eatSemi();
        this.blankSubtree(stmtStart, this.prevEnd, this.needsBlankSemi());
        return;
      }
    }

    if (decStart === -1 && this.isPunct('{')) {
      this.parseNamedSpecifiers();
      if (this.isKw('from')) this.parseFromClause();
      this.eatSemi();
      if (ns) ns.instantiated = true;
      return;
    }

    if (decStart === -1 && this.eatPunct('*')) {
      if (this.eatKw('as')) {
        if (this.tok.kind !== 'ident' && this.tok.kind !== 'string') this.unexpected();
        this.next();
      }
      this.parseFromClause();
      this.eatSemi();
      if (ns) ns.instantiated = true;
      return;
    }

    if (this.eatKw('default')) {
      if (ns && this.ambient === 0)
        this.unexpected('A default export is not allowed in a namespace');
      if (this.isPunct('@')) this.parseDecorators();
      if (this.isKw('interface')) {
        const nx = this.peek();
        if (nx.kind === 'ident' && !nx.lineBefore) {
          this.parseInterface(stmtStart);
          return;
        }
      }
      if (this.isKw('abstract') && this.tokIsKw(this.peek(), 'class') && !this.peek().lineBefore) {
        this.blank(this.tok.start, this.tok.end);
        this.next();
        this.parseClass(false);
        return;
      }
      if (this.isKw('class')) {
        this.parseClass(false);
        return;
      }
      if (decStart !== -1) this.unexpected('Decorators are not valid here');
      if (this.isKw('function')) {
        this.parseFunctionDecl(stmtStart, false, true);
        return;
      }
      if (this.isKw('async')) {
        const nx = this.peek();
        if (this.tokIsKw(nx, 'function') && !nx.lineBefore) {
          this.next();
          this.parseFunctionDecl(stmtStart, true, true);
          return;
        }
      }
      this.parseAssignment(true);
      this.eatSemi();
      return;
    }

    if (this.isPunct('@')) {
      this.parseDecorators();
      if (ns && this.mode === 'transform' && this.ambient === 0) this.blank(exportStart, exportEnd);
      if (this.isKw('abstract') && this.tokIsKw(this.peek(), 'class') && !this.peek().lineBefore) {
        this.blank(this.tok.start, this.tok.end);
        this.next();
      }
      const nm = this.parseClass(true);
      if (ns && this.ambient === 0) {
        ns.instantiated = true;
        if (this.mode === 'transform' && nm)
          this.replace(this.prevEnd, this.prevEnd, ` ${ns.name}.${nm} = ${nm};`);
      }
      return;
    }

    if (decStart !== -1) {
      if (ns && this.mode === 'transform' && this.ambient === 0) this.blank(exportStart, exportEnd);
      if (this.isKw('abstract') && this.tokIsKw(this.peek(), 'class') && !this.peek().lineBefore) {
        this.blank(this.tok.start, this.tok.end);
        this.next();
      }
      const nm = this.parseClass(true);
      if (ns && this.ambient === 0) {
        ns.instantiated = true;
        if (this.mode === 'transform' && nm)
          this.replace(this.prevEnd, this.prevEnd, ` ${ns.name}.${nm} = ${nm};`);
      }
      return;
    }

    if (this.isDeclareStart()) {
      if (ns && this.ambient === 0) ns.instantiated = true;
      this.parseDeclare(stmtStart);
      return;
    }
    if (this.isInterfaceStart()) {
      this.parseInterface(stmtStart);
      return;
    }
    if (this.isTypeAliasStart()) {
      this.parseTypeAlias(stmtStart);
      return;
    }
    if (this.isEnumStart()) {
      if (ns && this.ambient === 0) ns.instantiated = true;
      this.parseEnum(stmtStart, true);
      return;
    }
    if (this.isNamespaceStart()) {
      this.parseNamespace(stmtStart, true);
      return;
    }
    if (this.isKw('abstract') && this.tokIsKw(this.peek(), 'class') && !this.peek().lineBefore) {
      if (ns && this.mode === 'transform' && this.ambient === 0) this.blank(exportStart, exportEnd);
      this.blank(this.tok.start, this.tok.end);
      this.next();
      const nm = this.parseClass(true);
      if (ns && this.ambient === 0) {
        ns.instantiated = true;
        if (this.mode === 'transform' && nm)
          this.replace(this.prevEnd, this.prevEnd, ` ${ns.name}.${nm} = ${nm};`);
      }
      return;
    }
    if (this.isKw('class')) {
      if (ns && this.mode === 'transform' && this.ambient === 0) this.blank(exportStart, exportEnd);
      const nm = this.parseClass(true);
      if (ns && this.ambient === 0) {
        ns.instantiated = true;
        if (this.mode === 'transform' && nm)
          this.replace(this.prevEnd, this.prevEnd, ` ${ns.name}.${nm} = ${nm};`);
      }
      return;
    }
    if (
      this.isKw('function') ||
      (this.isKw('async') && this.tokIsKw(this.peek(), 'function') && !this.peek().lineBefore)
    ) {
      if (ns && this.mode === 'transform' && this.ambient === 0) this.blank(exportStart, exportEnd);
      const isAsync = this.eatKw('async');
      const info = this.parseFunctionDecl(stmtStart, isAsync, false);
      if (ns && this.ambient === 0) {
        ns.instantiated = true;
        if (this.mode === 'transform' && info.name && !info.overload) {
          this.replace(this.prevEnd, this.prevEnd, ` ${ns.name}.${info.name} = ${info.name};`);
        }
      }
      return;
    }
    if (this.isKw('const') || this.isKw('let') || this.isKw('var')) {
      const kind = this.tok.value;
      if (ns && this.mode === 'transform' && this.ambient === 0) this.blank(exportStart, exportEnd);
      const names: string[] = [];
      this.parseVarStatement(names);
      if (ns && this.ambient === 0) {
        ns.instantiated = true;
        if (this.mode === 'transform' && names.length > 0) {
          const uniq = [...new Set(names)];
          const tail =
            kind === 'const'
              ? uniq.map((n) => `${ns.name}.${n} = ${n};`).join(' ')
              : uniq
                  .map(
                    (n) =>
                      `Object.defineProperty(${ns.name}, ${JSON.stringify(n)}, { get() { return ${n}; }, set(v) { ${n} = v; }, enumerable: true, configurable: true });`,
                  )
                  .join(' ');
          const needSemi = this.code[this.prevEnd - 1] !== ';';
          this.replace(this.prevEnd, this.prevEnd, `${needSemi ? ';' : ''} ${tail}`);
        }
      }
      return;
    }
    this.unexpected();
  }

  isDeclareStart(): boolean {
    if (!this.isKw('declare')) return false;
    const nx = this.peek();
    return !nx.lineBefore && nx.kind === 'ident' && !nx.hasEscape && DECLARE_STARTERS.has(nx.value);
  }

  parseDeclare(stmtStart: number): void {
    this.expectKw('declare');
    this.ambient += 1;
    const pa = this.atTopLevel;
    this.atTopLevel = true;
    try {
      if (this.isKw('global') && this.peek().kind === 'punct' && this.peek().value === '{') {
        this.next();
        this.parseBlock();
      } else if (this.isKw('module') && this.peek().kind === 'string') {
        this.next();
        this.next();
        if (this.isPunct('{')) this.parseBlock();
        else this.eatSemi();
      } else {
        this.parseStatement(true);
      }
    } finally {
      this.atTopLevel = pa;
      this.ambient -= 1;
    }
    if (this.ambient === 0) {
      this.blankSubtree(stmtStart, this.prevEnd, this.needsBlankSemi());
    }
  }

  isInterfaceStart(): boolean {
    if (!this.isKw('interface')) return false;
    const nx = this.peek();
    return nx.kind === 'ident' && !nx.lineBefore;
  }

  parseInterface(stmtStart: number): void {
    this.expectKw('interface');
    this.expectIdent();
    if (this.isPunct('<')) this.parseTypeParams(true);
    if (this.eatKw('extends')) this.parseHeritageTypeList();
    this.parseTypeMembersBlock();
    if (this.ambient === 0) {
      this.blankSubtree(stmtStart, this.prevEnd, this.needsBlankSemi());
    }
  }

  isTypeAliasStart(): boolean {
    if (!this.isKw('type')) return false;
    const nx = this.peek();
    if (nx.kind !== 'ident' || nx.lineBefore) return false;
    const sp = this.save();
    try {
      this.next();
      this.next();
      if (this.isPunct('<')) this.parseTypeParams(true);
      const ok = this.isPunct('=');
      this.restore(sp);
      return ok;
    } catch {
      this.restore(sp);
      return false;
    }
  }

  parseTypeAlias(stmtStart: number): void {
    this.expectKw('type');
    this.expectIdent();
    if (this.isPunct('<')) this.parseTypeParams(true);
    this.expectPunct('=');
    this.parseType(false);
    this.eatSemi();
    if (this.ambient === 0) {
      this.blankSubtree(stmtStart, this.prevEnd, this.needsBlankSemi());
    }
  }

  isEnumStart(): boolean {
    if (this.isKw('enum')) return true;
    if (this.isKw('const')) {
      const nx = this.peek();
      return this.tokIsKw(nx, 'enum') && !nx.lineBefore;
    }
    return false;
  }

  parseEnum(stmtStart: number, isExport: boolean): void {
    this.eatKw('const');
    this.expectKw('enum');
    const nameTok = this.expectIdent();
    const openTok = this.tok;
    this.expectPunct('{');
    if (this.mode === 'strip' && this.ambient === 0) {
      throw unsupportedSyntaxError('TypeScript enum is not supported in strip-only mode');
    }

    const name = nameTok.value;
    const members: Array<{ key: string; keyExpr: string; initStart: number; initEnd: number }> = [];
    while (!this.isPunct('}') && this.tok.kind !== 'eof') {
      let key: string;
      let keyExpr: string;
      if (this.tok.kind === 'ident') {
        key = this.tok.value;
        keyExpr = JSON.stringify(key);
        this.next();
      } else if (this.tok.kind === 'string') {
        key = decodeSimpleString(this.tok.value);
        keyExpr = JSON.stringify(key);
        this.next();
      } else {
        this.unexpected('Expected enum member name');
      }
      let initStart = -1;
      let initEnd = -1;
      if (this.eatPunct('=')) {
        initStart = this.tok.start;
        this.parseAssignment(true);
        initEnd = this.prevEnd;
      }
      members.push({ key, keyExpr, initStart, initEnd });
      if (!this.eatPunct(',')) break;
    }
    this.expectPunct('}');
    void openTok;
    if (this.ambient > 0) return;

    const known = new Map<string, number | string>();
    const declaredKeys = new Set<string>();
    const stmts: string[] = [];
    let nextAuto: number | null = 0;
    let prevKeyExpr: string | null = null;
    for (const m of members) {
      if (m.initStart !== -1) {
        const stripped = renderEdits(this.code, this.edits, m.initStart, m.initEnd).trim();
        const folded = tryEvalEnumConst(stripped, name, known);
        if (typeof folded === 'number' && Number.isFinite(folded)) {
          const lit = Object.is(folded, -0) ? '-0' : String(folded);
          stmts.push(`${name}[${name}[${m.keyExpr}] = ${lit}] = ${m.keyExpr};`);
          known.set(m.key, folded);
          nextAuto = folded + 1;
        } else if (typeof folded === 'string') {
          stmts.push(`${name}[${m.keyExpr}] = ${JSON.stringify(folded)};`);
          known.set(m.key, folded);
          nextAuto = null;
        } else {
          const rewritten = rewriteEnumBareRefs(stripped, name, declaredKeys);
          stmts.push(
            `((__v) => typeof __v === "number" ? (${name}[${name}[${m.keyExpr}] = __v] = ${m.keyExpr}) : (${name}[${m.keyExpr}] = __v))(${rewritten});`,
          );
          nextAuto = null;
        }
      } else if (nextAuto !== null) {
        stmts.push(`${name}[${name}[${m.keyExpr}] = ${nextAuto}] = ${m.keyExpr};`);
        known.set(m.key, nextAuto);
        nextAuto += 1;
      } else if (prevKeyExpr !== null) {
        stmts.push(`${name}[${name}[${m.keyExpr}] = ${name}[${prevKeyExpr}] + 1] = ${m.keyExpr};`);
      } else {
        stmts.push(`${name}[${name}[${m.keyExpr}] = 0] = ${m.keyExpr};`);
        known.set(m.key, 0);
        nextAuto = 1;
      }
      declaredKeys.add(m.key);
      prevKeyExpr = m.keyExpr;
    }

    const ns = this.nsStack[this.nsStack.length - 1];
    const body = stmts.join(' ');
    let out: string;
    if (ns && isExport) {
      out = `var ${name}; (function (${name}) { ${body} })(${name} = ${ns.name}.${name} || (${ns.name}.${name} = {}));`;
    } else {
      const prefix = isExport ? 'export ' : '';
      out = `${prefix}var ${name}; (function (${name}) { ${body} })(${name} || (${name} = {}));`;
    }
    this.replaceSubtree(stmtStart, this.prevEnd, out);
  }

  isNamespaceStart(): boolean {
    if (!this.isKw('namespace') && !this.isKw('module')) return false;
    const nx = this.peek();
    if (nx.kind !== 'ident' || nx.lineBefore) return false;
    const sp = this.save();
    this.next();
    this.next();
    while (this.isPunct('.') && this.peek().kind === 'ident') {
      this.next();
      this.next();
    }
    const ok = this.isPunct('{');
    this.restore(sp);
    return ok;
  }

  parseNamespace(stmtStart: number, isExport: boolean): void {
    const isModuleKw = this.isKw('module');
    this.next();
    const parts: string[] = [this.expectIdent().value];
    while (this.eatPunct('.')) parts.push(this.expectIdent().value);
    if (isModuleKw && this.ambient === 0) {
      throw unsupportedSyntaxError('`module` keyword is not supported. Use `namespace` instead.');
    }
    const bodyOpenEnd = this.tok.end;
    this.expectPunct('{');
    const allocAlias = (): string => {
      let alias = `__ns_${this.nsCounter}_`;
      this.nsCounter += 1;
      while (this.code.includes(alias)) {
        alias = `__ns_${this.nsCounter}_`;
        this.nsCounter += 1;
      }
      return alias;
    };
    const aliases = parts.map(() => allocAlias());
    const nsAlias = aliases[aliases.length - 1];
    const ctx: NsContext = { name: nsAlias, instantiated: false };
    const pa = this.inAsync;
    const pg = this.inGenerator;
    const pt = this.atTopLevel;
    this.inAsync = false;
    this.inGenerator = false;
    this.atTopLevel = false;
    this.nsStack.push(ctx);
    this.superStack.push(null);
    try {
      while (!this.isPunct('}') && this.tok.kind !== 'eof') {
        if (this.isKw('export')) {
          this.parseExportDecl(-1);
        } else if (this.isInterfaceStart()) {
          this.parseInterface(this.tok.start);
        } else if (this.isTypeAliasStart()) {
          this.parseTypeAlias(this.tok.start);
        } else if (this.isNamespaceStart()) {
          this.parseNamespace(this.tok.start, false);
        } else {
          ctx.instantiated = true;
          this.parseStatement(true);
        }
      }
    } finally {
      this.superStack.pop();
      this.nsStack.pop();
      this.inAsync = pa;
      this.inGenerator = pg;
      this.atTopLevel = pt;
    }
    const bodyCloseStart = this.tok.start;
    this.expectPunct('}');
    if (this.ambient > 0) return;

    const outerNs = this.nsStack[this.nsStack.length - 1];
    if (!ctx.instantiated) {
      this.blankSubtree(stmtStart, this.prevEnd, this.needsBlankSemi());
      return;
    }
    if (outerNs) outerNs.instantiated = true;
    if (this.mode === 'strip') {
      throw unsupportedSyntaxError(
        'TypeScript namespace declaration is not supported in strip-only mode',
      );
    }

    let body = renderEdits(this.code, this.edits, bodyOpenEnd, bodyCloseStart);
    for (let idx = parts.length - 1; idx >= 0; idx -= 1) {
      const nm = parts[idx];
      const param = aliases[idx];
      if (idx > 0) {
        const parent = aliases[idx - 1];
        body = ` var ${nm}; (function (${param}) {${body}\n})(${nm} = ${parent}.${nm} || (${parent}.${nm} = {})); `;
      } else if (outerNs && isExport) {
        body = `var ${nm}; (function (${param}) {${body}\n})(${nm} = ${outerNs.name}.${nm} || (${outerNs.name}.${nm} = {}));`;
      } else {
        const prefix = isExport ? 'export ' : '';
        body = `${prefix}var ${nm}; (function (${param}) {${body}\n})(${nm} || (${nm} = {}));`;
      }
    }
    this.replaceSubtree(stmtStart, this.prevEnd, body);
  }

  parseFunctionDecl(
    stmtStart: number,
    isAsync: boolean,
    isDefault: boolean,
  ): { name: string | undefined; overload: boolean } {
    this.expectKw('function');
    const isGen = this.eatPunct('*');
    let name: string | undefined;
    if (this.tok.kind === 'ident') {
      name = this.tok.value;
      this.next();
    } else if (!isDefault) {
      this.unexpected('Expected function name');
    }
    if (this.isPunct('<')) {
      const ts = this.tok.start;
      this.parseTypeParams(false);
      this.blank(ts, this.prevEnd);
    }
    this.parseParamList(false);
    if (this.isPunct(':')) {
      const cs = this.tok.start;
      this.next();
      this.parseTypeOrPredicate(true);
      this.blank(cs, this.prevEnd);
    }
    if (this.isPunct('{')) {
      this.parseFunctionBody(isAsync, isGen, null);
      return { name, overload: false };
    }
    this.eatSemi();
    if (this.ambient === 0) {
      this.blankSubtree(stmtStart, this.prevEnd, this.needsBlankSemi());
    }
    return { name, overload: true };
  }

  isLetStart(): boolean {
    if (!this.isKw('let')) return false;
    const nx = this.peek();
    if (nx.kind === 'punct' && (nx.value === '[' || nx.value === '{')) return true;
    if (nx.kind === 'ident') {
      if (!nx.hasEscape && RESERVED_EXPR_KEYWORDS.has(nx.value)) return false;
      return true;
    }
    return false;
  }

  isUsingStart(afterAwait: boolean, inFor: boolean): boolean {
    const sp = this.save();
    try {
      if (afterAwait) {
        if (!this.eatKw('await')) return false;
        if (this.tok.lineBefore) return false;
      }
      if (!this.eatKw('using')) return false;
      if (this.tok.lineBefore || this.tok.kind !== 'ident') return false;
      if (!this.tok.hasEscape && RESERVED_EXPR_KEYWORDS.has(this.tok.value)) return false;
      if (inFor && this.isKw('of')) {
        const nx = this.peek();
        if (
          !this.tokIsKw(nx, 'of') &&
          !(nx.kind === 'punct' && (nx.value === ':' || nx.value === '='))
        ) {
          return false;
        }
      }
      this.next();
      if (this.eatPunct(':')) {
        this.parseType(false);
        return this.isPunct('=') || this.ambient > 0 || (inFor && this.isKw('of'));
      }
      if (this.isPunct('=')) return true;
      if (inFor && this.isKw('of')) return true;
      return false;
    } catch {
      return false;
    } finally {
      this.restore(sp);
    }
  }

  parseVarDeclarators(
    allowIn: boolean,
    names?: string[],
    isUsing = false,
    requireInit = false,
  ): {
    count: number;
    hasInit: boolean;
    hasType: boolean;
  } {
    let count = 0;
    let hasInit = false;
    let hasType = false;
    for (;;) {
      count += 1;
      if (isUsing && this.tok.kind !== 'ident')
        this.unexpected("Expected identifier in 'using' declaration");
      const isDestructuring = this.isPunct('[') || this.isPunct('{');
      this.parseBindingPattern(true, names);
      if (this.isPunct('!') && !this.tok.lineBefore) {
        this.blank(this.tok.start, this.tok.end);
        this.next();
        hasType = true;
      }
      if (this.isPunct(':')) {
        const cs = this.tok.start;
        this.next();
        this.parseType(false);
        this.blank(cs, this.prevEnd);
        hasType = true;
      }
      if (this.eatPunct('=')) {
        hasInit = true;
        this.parseAssignment(allowIn);
      } else if (requireInit || (isDestructuring && allowIn && this.ambient === 0)) {
        this.unexpected('Missing initializer in declaration');
      }
      if (!this.eatPunct(',')) break;
    }
    return { count, hasInit, hasType };
  }

  parseVarStatement(names?: string[]): void {
    let isUsing = false;
    let isConst = false;
    if (this.eatKw('await')) {
      this.expectKw('using');
      isUsing = true;
    } else if (this.eatKw('using')) {
      isUsing = true;
    } else if (this.isKw('const') || this.isKw('let') || this.isKw('var')) {
      isConst = this.tok.value === 'const';
      this.next();
    } else {
      this.unexpected();
    }
    this.parseVarDeclarators(true, names, isUsing, this.ambient === 0 && (isConst || isUsing));
    this.eatSemi();
  }

  parseFor(): void {
    this.expectKw('for');
    const isAwait = this.eatKw('await');
    this.expectPunct('(');
    if (this.eatPunct(';')) {
      if (isAwait) this.unexpected("Expected 'of' in for-await");
      this.parseForRest();
      return;
    }
    let isDecl = false;
    let isUsing = false;
    if (this.isKw('var') || this.isKw('const') || this.isLetStart()) {
      isDecl = true;
      this.next();
    } else if (this.isUsingStart(false, true)) {
      isDecl = true;
      isUsing = true;
      this.next();
    } else if (this.isUsingStart(true, true)) {
      isDecl = true;
      isUsing = true;
      this.next();
      this.next();
    }
    if (isDecl) {
      const info = this.parseVarDeclarators(false, undefined, isUsing);
      if (this.isKw('in') || this.isKw('of')) {
        const isOf = this.tok.value === 'of';
        if (info.count !== 1 || info.hasInit)
          this.unexpected(`Invalid left-hand side in for-${this.tok.value}`);
        if (info.hasType) {
          throw invalidSyntaxError(
            `The left-hand side of a 'for...${this.tok.value}' statement cannot use a type annotation`,
          );
        }
        this.next();
        if (isOf) this.parseAssignment(true);
        else this.parseExpression(true);
        this.expectPunct(')');
        this.parseStatement(false);
        return;
      }
      if (isAwait) this.unexpected("Expected 'of' in for-await");
      this.expectPunct(';');
      this.parseForRest();
      return;
    }
    this.parseExpression(false);
    if (this.isKw('in') || this.isKw('of')) {
      const isOf = this.tok.value === 'of';
      this.next();
      if (isOf) this.parseAssignment(true);
      else this.parseExpression(true);
      this.expectPunct(')');
      this.parseStatement(false);
      return;
    }
    if (isAwait) this.unexpected("Expected 'of' in for-await");
    this.expectPunct(';');
    this.parseForRest();
  }

  parseForRest(): void {
    if (!this.isPunct(';')) this.parseExpression(true);
    this.expectPunct(';');
    if (!this.isPunct(')')) this.parseExpression(true);
    this.expectPunct(')');
    this.parseStatement(false);
  }

  parseStatement(allowDecl: boolean): void {
    this.enter();
    try {
      if (this.eatPunct(';')) return;
      if (this.isPunct('{')) {
        const pt = this.atTopLevel;
        this.atTopLevel = false;
        try {
          this.parseBlock();
        } finally {
          this.atTopLevel = pt;
        }
        return;
      }
      if (this.isPunct('@')) {
        if (!allowDecl) this.unexpected('Declaration not allowed here');
        const decStart = this.tok.start;
        this.parseDecorators();
        if (this.isKw('export')) {
          this.parseExportDecl(decStart);
          return;
        }
        if (
          this.isKw('abstract') &&
          this.tokIsKw(this.peek(), 'class') &&
          !this.peek().lineBefore
        ) {
          this.blank(this.tok.start, this.tok.end);
          this.next();
        }
        this.parseClass(true);
        return;
      }
      if (this.tok.kind === 'ident' && !this.tok.hasEscape) {
        const v = this.tok.value;
        if (v === 'export') {
          if (!allowDecl) this.unexpected("'export' may only appear at the top level");
          this.parseExportDecl(-1);
          return;
        }
        if (v === 'import') {
          const nx = this.peek();
          if (!(nx.kind === 'punct' && (nx.value === '(' || nx.value === '.'))) {
            if (!allowDecl) this.unexpected("'import' may only appear at the top level");
            this.parseImportDecl();
            return;
          }
        }
        if (v === 'if') {
          this.next();
          this.expectPunct('(');
          this.parseExpression(true);
          this.expectPunct(')');
          const pt = this.atTopLevel;
          this.atTopLevel = false;
          try {
            this.parseStatement(false);
            if (this.eatKw('else')) this.parseStatement(false);
          } finally {
            this.atTopLevel = pt;
          }
          return;
        }
        if (v === 'while') {
          this.next();
          this.expectPunct('(');
          this.parseExpression(true);
          this.expectPunct(')');
          const pt = this.atTopLevel;
          this.atTopLevel = false;
          try {
            this.parseStatement(false);
          } finally {
            this.atTopLevel = pt;
          }
          return;
        }
        if (v === 'do') {
          this.next();
          const pt = this.atTopLevel;
          this.atTopLevel = false;
          try {
            this.parseStatement(false);
          } finally {
            this.atTopLevel = pt;
          }
          this.expectKw('while');
          this.expectPunct('(');
          this.parseExpression(true);
          this.expectPunct(')');
          this.eatPunct(';');
          return;
        }
        if (v === 'for') {
          const pt = this.atTopLevel;
          this.atTopLevel = false;
          try {
            this.parseFor();
          } finally {
            this.atTopLevel = pt;
          }
          return;
        }
        if (v === 'switch') {
          this.next();
          this.expectPunct('(');
          this.parseExpression(true);
          this.expectPunct(')');
          this.expectPunct('{');
          const pt = this.atTopLevel;
          this.atTopLevel = false;
          try {
            let sawClause = false;
            while (!this.isPunct('}') && !this.isKind('eof')) {
              if (this.eatKw('case')) {
                sawClause = true;
                this.parseExpression(true);
                this.expectPunct(':');
              } else if (this.eatKw('default')) {
                sawClause = true;
                this.expectPunct(':');
              } else if (sawClause) {
                this.parseStatement(true);
              } else {
                this.unexpected("Expected 'case' or 'default'");
              }
            }
          } finally {
            this.atTopLevel = pt;
          }
          this.expectPunct('}');
          return;
        }
        if (v === 'try') {
          this.next();
          const pt = this.atTopLevel;
          this.atTopLevel = false;
          try {
            this.parseBlock();
            let handled = false;
            if (this.eatKw('catch')) {
              handled = true;
              if (this.eatPunct('(')) {
                this.parseBindingPattern(true);
                if (this.isPunct(':')) {
                  const cs = this.tok.start;
                  this.next();
                  this.parseType(false);
                  this.blank(cs, this.prevEnd);
                }
                this.expectPunct(')');
              }
              this.parseBlock();
            }
            if (this.eatKw('finally')) {
              handled = true;
              this.parseBlock();
            }
            if (!handled) this.unexpected('Missing catch or finally after try');
          } finally {
            this.atTopLevel = pt;
          }
          return;
        }
        if (v === 'with') {
          throw invalidSyntaxError("The 'with' statement is not supported.");
        }
        if (v === 'return') {
          this.next();
          if (!this.eatPunct(';') && !this.canInsertSemi()) {
            this.parseExpression(true);
            this.eatSemi();
          }
          return;
        }
        if (v === 'throw') {
          this.next();
          if (this.tok.lineBefore || this.isKind('eof') || this.isPunct(';') || this.isPunct('}')) {
            this.unexpected('Illegal newline or missing expression after throw');
          }
          this.parseExpression(true);
          this.eatSemi();
          return;
        }
        if (v === 'break' || v === 'continue') {
          this.next();
          if (
            !this.tok.lineBefore &&
            this.tok.kind === 'ident' &&
            (this.tok.hasEscape || !RESERVED_EXPR_KEYWORDS.has(this.tok.value))
          ) {
            this.next();
          }
          this.eatSemi();
          return;
        }
        if (v === 'debugger') {
          this.next();
          this.eatSemi();
          return;
        }
        if (v === 'declare' && this.isDeclareStart()) {
          if (!allowDecl) this.unexpected('Declaration not allowed here');
          this.parseDeclare(this.tok.start);
          return;
        }
        if (v === 'interface' && this.isInterfaceStart()) {
          if (!allowDecl) this.unexpected('Declaration not allowed here');
          this.parseInterface(this.tok.start);
          return;
        }
        if (v === 'type' && this.isTypeAliasStart()) {
          if (!allowDecl) this.unexpected('Declaration not allowed here');
          this.parseTypeAlias(this.tok.start);
          return;
        }
        if ((v === 'enum' || v === 'const') && this.isEnumStart()) {
          if (!allowDecl) this.unexpected('Declaration not allowed here');
          this.parseEnum(this.tok.start, false);
          return;
        }
        if ((v === 'namespace' || v === 'module') && this.isNamespaceStart()) {
          if (!allowDecl) this.unexpected('Declaration not allowed here');
          this.parseNamespace(this.tok.start, false);
          return;
        }
        if (v === 'abstract') {
          const nx = this.peek();
          if (this.tokIsKw(nx, 'class') && !nx.lineBefore) {
            if (!allowDecl) this.unexpected('Declaration not allowed here');
            this.blank(this.tok.start, this.tok.end);
            this.next();
            this.parseClass(true);
            return;
          }
        }
        if (v === 'class') {
          if (!allowDecl) this.unexpected('Declaration not allowed here');
          this.parseClass(true);
          return;
        }
        if (v === 'function') {
          const info = this.parseFunctionDecl(this.tok.start, false, false);
          if (!allowDecl && info.overload) this.unexpected('Overload not allowed here');
          return;
        }
        if (v === 'async') {
          const nx = this.peek();
          if (this.tokIsKw(nx, 'function') && !nx.lineBefore) {
            if (!allowDecl) this.unexpected('Declaration not allowed here');
            const st = this.tok.start;
            this.next();
            this.parseFunctionDecl(st, true, false);
            return;
          }
        }
        if (v === 'var') {
          this.parseVarStatement();
          return;
        }
        if (v === 'const' || (v === 'let' && this.isLetStart())) {
          if (!allowDecl) this.unexpected('Lexical declaration not allowed here');
          this.parseVarStatement();
          return;
        }
        if (v === 'using' && this.isUsingStart(false, false)) {
          if (!allowDecl) this.unexpected('Declaration not allowed here');
          this.parseVarStatement();
          return;
        }
        if (v === 'await' && this.isUsingStart(true, false)) {
          if (!allowDecl) this.unexpected('Declaration not allowed here');
          this.parseVarStatement();
          return;
        }
        if (!RESERVED_EXPR_KEYWORDS.has(v) && !LITERAL_KEYWORDS.has(v)) {
          const nx = this.peek();
          if (nx.kind === 'punct' && nx.value === ':') {
            this.next();
            this.next();
            this.parseStatement(false);
            return;
          }
        }
      } else if (this.tok.kind === 'ident' && this.tok.hasEscape) {
        const nx = this.peek();
        if (nx.kind === 'punct' && nx.value === ':') {
          this.next();
          this.next();
          this.parseStatement(false);
          return;
        }
      }

      this.parseExpression(true);
      this.eatSemi();
    } finally {
      this.leave();
    }
  }

  parseProgram(): void {
    while (this.tok.kind !== 'eof') {
      this.parseStatement(true);
    }
  }
}

function decodeSimpleString(raw: string): string {
  const quote = raw[0];
  let out = '';
  let i = 1;
  const end = raw.length - 1;
  while (i < end) {
    const c = raw.charCodeAt(i);
    if (c !== 92) {
      out += raw[i];
      i += 1;
      continue;
    }
    const n = raw[i + 1];
    if (n === 'n') out += '\n';
    else if (n === 'r') out += '\r';
    else if (n === 't') out += '\t';
    else if (n === 'b') out += '\b';
    else if (n === 'f') out += '\f';
    else if (n === 'v') out += '\v';
    else if (n === '0' && !(raw.charCodeAt(i + 2) >= 48 && raw.charCodeAt(i + 2) <= 57))
      out += '\0';
    else if (n === '\n' || n === '\u2028' || n === '\u2029') {
      // line continuation
    } else if (n === '\r') {
      if (raw[i + 2] === '\n') i += 1;
    } else if (n === 'x') {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 4), 16));
      i += 2;
    } else if (n === 'u') {
      if (raw[i + 2] === '{') {
        const cb = raw.indexOf('}', i + 3);
        out += String.fromCodePoint(Number.parseInt(raw.slice(i + 3, cb), 16));
        i = cb - 1;
      } else {
        out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 6), 16));
        i += 4;
      }
    } else {
      out += n;
    }
    i += 2;
  }
  void quote;
  return out;
}

function tokenizeSimple(src: string): Token[] | null {
  try {
    const p = new Parser(src, 'transform');
    const out: Token[] = [];
    while (p.tok.kind !== 'eof') {
      out.push(p.tok);
      p.next();
    }
    return out;
  } catch {
    return null;
  }
}

function tryEvalEnumConst(
  src: string,
  enumName: string,
  known: ReadonlyMap<string, number | string>,
): number | string | undefined {
  const toks = tokenizeSimple(src);
  if (!toks || toks.length === 0) return undefined;
  let pos = 0;
  const peek = () => toks[pos];
  const isP = (v: string) => toks[pos]?.kind === 'punct' && toks[pos].value === v;

  const parseUnary = (): number | string | undefined => {
    const t = peek();
    if (!t) return undefined;
    if (isP('(')) {
      pos += 1;
      const v = parseOr();
      if (!isP(')')) return undefined;
      pos += 1;
      return v;
    }
    if (isP('+') || isP('-') || isP('~')) {
      const op = t.value;
      pos += 1;
      const v = parseUnary();
      if (typeof v !== 'number') return undefined;
      return op === '+' ? v : op === '-' ? -v : ~v;
    }
    if (t.kind === 'number') {
      if (t.value.endsWith('n')) return undefined;
      pos += 1;
      const n = Number(t.value.replaceAll('_', ''));
      return Number.isNaN(n) ? undefined : n;
    }
    if (t.kind === 'string') {
      pos += 1;
      return decodeSimpleString(t.value);
    }
    if (t.kind === 'template_no_sub') {
      pos += 1;
      return decodeSimpleString(t.value);
    }
    if (t.kind === 'ident') {
      if (t.value === enumName && toks[pos + 1]?.kind === 'punct' && toks[pos + 1].value === '.') {
        const prop = toks[pos + 2];
        if (prop?.kind === 'ident' && known.has(prop.value)) {
          pos += 3;
          return known.get(prop.value);
        }
        return undefined;
      }
      if (t.value === enumName && toks[pos + 1]?.kind === 'punct' && toks[pos + 1].value === '[') {
        const prop = toks[pos + 2];
        if (
          prop?.kind === 'string' &&
          toks[pos + 3]?.kind === 'punct' &&
          toks[pos + 3].value === ']'
        ) {
          const dk = decodeSimpleString(prop.value);
          if (known.has(dk)) {
            pos += 4;
            return known.get(dk);
          }
        }
        return undefined;
      }
      if (known.has(t.value)) {
        pos += 1;
        return known.get(t.value);
      }
    }
    return undefined;
  };

  const parseExp = (): number | string | undefined => {
    const left = parseUnary();
    if (left === undefined) return undefined;
    if (isP('**')) {
      pos += 1;
      const right = parseExp();
      if (typeof left !== 'number' || typeof right !== 'number') return undefined;
      return left ** right;
    }
    return left;
  };

  const parseMul = (): number | string | undefined => {
    let left = parseExp();
    while (left !== undefined && (isP('*') || isP('/') || isP('%'))) {
      const op = toks[pos].value;
      pos += 1;
      const right = parseExp();
      if (typeof left !== 'number' || typeof right !== 'number') return undefined;
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  };

  const parseAdd = (): number | string | undefined => {
    let left = parseMul();
    while (left !== undefined && (isP('+') || isP('-'))) {
      const op = toks[pos].value;
      pos += 1;
      const right = parseMul();
      if (right === undefined) return undefined;
      if (op === '+' && typeof left === 'string' && typeof right === 'string') {
        left = left + right;
      } else if (typeof left === 'number' && typeof right === 'number') {
        left = op === '+' ? left + right : left - right;
      } else {
        return undefined;
      }
    }
    return left;
  };

  const adj = (a: number, b: number) => toks[a].end === toks[b].start;

  const parseShift = (): number | string | undefined => {
    let left = parseAdd();
    while (left !== undefined && pos + 1 < toks.length) {
      if (
        isP('<') &&
        toks[pos + 1].kind === 'punct' &&
        toks[pos + 1].value === '<' &&
        adj(pos, pos + 1)
      ) {
        pos += 2;
        const right = parseAdd();
        if (typeof left !== 'number' || typeof right !== 'number') return undefined;
        left = left << right;
        continue;
      }
      if (
        isP('>') &&
        toks[pos + 1].kind === 'punct' &&
        toks[pos + 1].value === '>' &&
        adj(pos, pos + 1)
      ) {
        if (
          pos + 2 < toks.length &&
          toks[pos + 2].kind === 'punct' &&
          toks[pos + 2].value === '>' &&
          adj(pos + 1, pos + 2)
        ) {
          pos += 3;
          const right = parseAdd();
          if (typeof left !== 'number' || typeof right !== 'number') return undefined;
          left = left >>> right;
        } else {
          pos += 2;
          const right = parseAdd();
          if (typeof left !== 'number' || typeof right !== 'number') return undefined;
          left = left >> right;
        }
        continue;
      }
      break;
    }
    return left;
  };

  const parseBit =
    (op: string, sub: () => number | string | undefined): (() => number | string | undefined) =>
    () => {
      let left = sub();
      while (left !== undefined && isP(op)) {
        pos += 1;
        const right = sub();
        if (typeof left !== 'number' || typeof right !== 'number') return undefined;
        left = op === '&' ? left & right : op === '^' ? left ^ right : left | right;
      }
      return left;
    };

  const parseOr = parseBit('|', parseBit('^', parseBit('&', parseShift)));
  const result = parseOr();
  return pos === toks.length ? result : undefined;
}

function rewriteEnumBareRefs(src: string, enumName: string, keys: ReadonlySet<string>): string {
  if (keys.size === 0) return src;
  const toks = tokenizeSimple(src);
  if (!toks) return src;
  const parts: string[] = [];
  let cur = 0;
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.kind !== 'ident' || t.value === enumName || !keys.has(t.value)) continue;
    const prev = toks[i - 1];
    if (prev?.kind === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
    const nx = toks[i + 1];
    if (
      nx?.kind === 'punct' &&
      nx.value === ':' &&
      prev?.kind === 'punct' &&
      (prev.value === '{' || prev.value === ',')
    )
      continue;
    parts.push(src.slice(cur, t.start), `${enumName}[${JSON.stringify(t.value)}]`);
    cur = t.end;
  }
  if (cur === 0) return src;
  parts.push(src.slice(cur));
  return parts.join('');
}

// ---- Source map helpers ----

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += VLQ_CHARS[digit];
  } while (vlq > 0);
  return out;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLoc(starts: readonly number[], offset: number): [number, number] {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return [lo, offset - starts[lo]];
}

function buildSourceMapBase64(
  code: string,
  edits: readonly Replacement[],
  sourceUrl: string,
): string {
  const srcStarts = buildLineStarts(code);
  const norm = collectNormalizedEdits(edits, 0, code.length);
  const lines: string[][] = [[]];
  let genCol = 0;
  let prevGenCol = 0;
  let prevSrcLine = 0;
  let prevSrcCol = 0;

  const addSeg = (srcOffset: number): void => {
    const [sl, sc] = offsetToLoc(srcStarts, srcOffset);
    const curLine = lines[lines.length - 1];
    // Avoid zero-advance duplicate segments on same gen col.
    if (curLine.length > 0 && genCol === prevGenCol) return;
    curLine.push(
      encodeVlq(genCol - prevGenCol) +
        'A' +
        encodeVlq(sl - prevSrcLine) +
        encodeVlq(sc - prevSrcCol),
    );
    prevGenCol = genCol;
    prevSrcLine = sl;
    prevSrcCol = sc;
  };

  const advanceText = (text: string, srcBase: number, verbatim: boolean): void => {
    if (text.length === 0) return;
    addSeg(srcBase);
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) {
        lines.push([]);
        genCol = 0;
        prevGenCol = 0;
        if (i + 1 < text.length) addSeg(verbatim ? srcBase + i + 1 : srcBase);
      } else {
        genCol += 1;
      }
    }
  };

  let cur = 0;
  for (const e of norm) {
    if (e.start > cur) advanceText(code.slice(cur, e.start), cur, true);
    if (e.blank) advanceText(blankText(code.slice(e.start, e.end)), e.start, true);
    else advanceText(e.text, e.start, false);
    cur = e.end;
  }
  if (cur < code.length) advanceText(code.slice(cur), cur, true);

  const map = {
    version: 3,
    sources: [sourceUrl],
    names: [],
    mappings: lines.map((segs) => segs.join(',')).join(';'),
  };
  return Buffer.from(JSON.stringify(map)).toString('base64');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stripTypeScriptTypes(
  code: unknown,
  options?: unknown,
  emitExperimentalWarning?: () => void,
): string {
  emitExperimentalWarning?.();

  if (typeof code !== 'string') {
    throw invalidArgType('code', 'string', code);
  }

  let resolvedOptions: Record<string, unknown> = {};
  if (options !== undefined) {
    if (!isPlainObject(options)) {
      throw invalidArgType('options', 'object', options);
    }
    resolvedOptions = options;
  }

  const rawMode = resolvedOptions.mode === undefined ? 'strip' : resolvedOptions.mode;
  const rawSourceMap = resolvedOptions.sourceMap === undefined ? false : resolvedOptions.sourceMap;
  const rawSourceUrl = resolvedOptions.sourceUrl === undefined ? '' : resolvedOptions.sourceUrl;

  if (rawMode !== 'strip' && rawMode !== 'transform') {
    throw invalidArgValue('options.mode', rawMode, "must be one of: 'strip', 'transform'");
  }
  if (typeof rawSourceMap !== 'boolean') {
    throw invalidArgType('options.sourceMap', 'boolean', rawSourceMap);
  }
  if (typeof rawSourceUrl !== 'string') {
    throw invalidArgType('options.sourceUrl', 'string', rawSourceUrl);
  }
  if (rawMode === 'strip' && rawSourceMap !== false) {
    throw invalidArgValue('options.sourceMap', rawSourceMap, 'must be one of: false, undefined');
  }

  const source = code.charCodeAt(0) === 0xfeff ? code.slice(1) : code;
  const parser = new Parser(source, rawMode);
  parser.parseProgram();
  const output = renderEdits(source, parser.edits, 0, source.length);

  if (rawMode === 'transform' && rawSourceMap) {
    const b64 = buildSourceMapBase64(source, parser.edits, rawSourceUrl);
    return `${output}\n\n//# sourceMappingURL=data:application/json;base64,${b64}`;
  }

  if (rawSourceUrl) {
    return `${output}\n\n//# sourceURL=${rawSourceUrl}`;
  }

  return output;
}
