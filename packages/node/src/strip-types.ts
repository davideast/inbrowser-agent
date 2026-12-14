import { Buffer } from 'buffer';
import { invalidArgType, invalidArgValue } from './node-errors';

export interface StripTypeScriptTypesOptions {
  mode?: 'strip' | 'transform';
  sourceMap?: boolean;
  sourceUrl?: string;
}

type Mode = 'strip' | 'transform';

const K_EOF = 0;
const K_IDENT = 1;
const K_PRIVATE = 2;
const K_NUMBER = 3;
const K_STRING = 4;
const K_REGEX = 5;
const K_TPL_NOSUB = 6;
const K_TPL_HEAD = 7;
const K_TPL_MID = 8;
const K_TPL_TAIL = 9;
const K_PUNCT = 10;

const F_ASYNC = 1;
const F_GEN = 2;
const F_TOP = 4;

interface Token {
  k: number;
  v: string;
  s: number;
  e: number;
  lb: boolean;
  esc: boolean;
}

/** `t === null` blanks `[s, e)` to spaces while preserving line terminators. */
interface Replacement {
  s: number;
  e: number;
  t: string | null;
}

interface NsContext {
  name: string;
  inst: boolean;
}

interface EnumCtx {
  alias: string;
  self: string;
  bad: Set<string>;
  cur: Set<string>;
  prior: Set<string> | null;
  used: Set<string>;
  parent: EnumCtx | null;
}

type SavePoint = [
  number,
  Token,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

interface ArrowCache {
  pos: number;
  tok: Token;
  prevEnd: number;
  edits: Replacement[];
  ambig: number[];
  nsBase: number;
}

const MAX_DEPTH = 512;

// Prevent keepNames from attaching `__name` wrappers to internal helpers.
const anon = <T>(fn: T): T => fn;

const makeErr = anon(
  (msg: string, unsup: boolean): SyntaxError =>
    Object.assign(new SyntaxError(msg), {
      code: unsup ? 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' : 'ERR_INVALID_TYPESCRIPT_SYNTAX',
    }),
);

const throwInv = anon((msg: string): never => {
  throw makeErr(msg, false);
});

const throwUnsup = anon((msg: string): never => {
  throw makeErr(msg, true);
});

const throwUnsupStrip = anon((what: string): never =>
  throwUnsup(`TypeScript ${what} is not supported in strip-only mode`),
);

const IDENT_START_RE = /[\p{ID_Start}$_]/u;
const IDENT_CONT_RE = /[\p{ID_Continue}$\u200C\u200D]/u;
const SPACE_RE = /\s/;
const NL_RE = /[\n\r\u2028\u2029]/;
const NON_NL_RE = /[^\n\r\u2028\u2029]/g;
const HEX_RE = /^[0-9a-fA-F]+$/;

const isLt = anon((c: number): boolean => c === 10 || c === 13 || c === 0x2028 || c === 0x2029);
const isDec = anon((c: number): boolean => c >= 48 && c <= 57);
const isHex = anon(
  (c: number): boolean => isDec(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102),
);
const isOct = anon((c: number): boolean => c >= 48 && c <= 55);
const isBin = anon((c: number): boolean => c === 48 || c === 49);

const isIdentCp = anon((cp: number, start: boolean): boolean =>
  cp < 128
    ? (cp >= 65 && cp <= 90) ||
      (cp >= 97 && cp <= 122) ||
      (!start && isDec(cp)) ||
      cp === 36 ||
      cp === 95
    : (start ? IDENT_START_RE : IDENT_CONT_RE).test(String.fromCodePoint(cp)),
);

const mkSet = anon((s: string): Set<string> => new Set(s.split(' ')));

const PARAM_MODS = mkSet('public private protected readonly override');
const NO_NL_MODS = new Set([...PARAM_MODS, 'declare', 'async', 'accessor']);
const RESERVED_EXPR = mkSet(
  'break case catch class const continue debugger default delete do else enum export extends finally for function if import in instanceof new return super switch throw try typeof var void while with',
);
const RESERVED_TYPE = new Set([...RESERVED_EXPR, 'let']);
for (const k of ['import', 'typeof', 'void']) RESERVED_TYPE.delete(k);
const LITERAL_KWS = mkSet('this null true false');
const FORBIDDEN_BIND = new Set([
  ...RESERVED_EXPR,
  ...LITERAL_KWS,
  ...mkSet(
    'let yield await implements interface package private protected public static eval arguments',
  ),
]);
const DECLARE_STARTERS = mkSet(
  'global module namespace enum const let var using function class abstract interface type async',
);
const ASSIGN_PUNCTS = mkSet('= += -= *= **= /= %= &= |= ^= &&= ||= ??=');
const BINARY_PUNCTS = mkSet('|| ?? && | ^ & == != === !== + - * / % **');
const TYPE_ARG_FOLLOW_PUNCTS = new Set([
  ...ASSIGN_PUNCTS,
  ...BINARY_PUNCTS,
  ...mkSet('( . ?. ? : ; , ) ] }'),
]);
TYPE_ARG_FOLLOW_PUNCTS.delete('+');
TYPE_ARG_FOLLOW_PUNCTS.delete('-');
const TYPE_ARG_FOLLOW_KWS = mkSet('in instanceof as satisfies');
const UNARY_PUNCTS = mkSet('+ - ~ ! ++ --');
const UNARY_KWS = mkSet('delete void typeof');
const EXPR_START_PUNCTS = new Set([...UNARY_PUNCTS, ...mkSet('( [ { / /= < @')]);
const EXPR_START_KWS = new Set([...UNARY_KWS, ...mkSet('new super import function class')]);
const THREE_PUNCTS = mkSet('... === !== ??= &&= ||= **=');
const TWO_PUNCTS = mkSet('=> == != && || ?? ++ -- ** += -= *= /= %= &= |= ^=');
const RISKY_STMT_PUNCTS = mkSet('[ ( / /= + - *');
const RISKY_STMT_KWS = new Set([...TYPE_ARG_FOLLOW_KWS, 'of']);
const KEYWORD_FIELDS = mkSet('get set static async accessor');

const blankText = anon((src: string): string => src.replace(NON_NL_RE, ' '));

const makeTok = anon(
  (k: number, v: string, s: number, e: number, lb: boolean, esc = false): Token => ({
    k,
    v,
    s,
    e,
    lb,
    esc,
  }),
);

const tokIsPunct = anon((t: Token, v: string): boolean => t.k === K_PUNCT && t.v === v);
const tokIsKw = anon((t: Token, v: string): boolean => t.k === K_IDENT && !t.esc && t.v === v);
const tokIsKwNoLb = anon((t: Token, v: string): boolean => !t.lb && tokIsKw(t, v));

const normalizeEdits = anon(
  (edits: readonly Replacement[], baseStart: number, baseEnd: number): Replacement[] => {
    const within = edits
      .map((r, idx) => ({ r, idx }))
      .filter(({ r }) => r.s >= baseStart && r.e <= baseEnd && (r.e > r.s || r.t !== ''));
    within.sort((wa, wb) => {
      const a = wa.r;
      const b = wb.r;
      if (a.s !== b.s) return a.s - b.s;
      const az = a.s === a.e;
      const bz = b.s === b.e;
      if (az !== bz) return az ? -1 : 1;
      if (az) return wa.idx - wb.idx;
      if (a.e !== b.e) return b.e - a.e;
      const ab = a.t === null;
      const bb = b.t === null;
      if (ab !== bb) return ab ? 1 : -1;
      return wa.idx - wb.idx;
    });
    const out: Replacement[] = [];
    let cursor = baseStart;
    for (const { r } of within) {
      if (r.s < cursor) continue;
      out.push(r);
      if (r.e > cursor) cursor = r.e;
    }
    return out;
  },
);

const renderNorm = anon(
  (code: string, norm: readonly Replacement[], baseStart: number, baseEnd: number): string => {
    if (norm.length === 0) return code.slice(baseStart, baseEnd);
    const parts: string[] = [];
    let cur = baseStart;
    for (const r of norm) {
      if (r.s > cur) parts.push(code.slice(cur, r.s));
      parts.push(r.t === null ? blankText(code.slice(r.s, r.e)) : r.t);
      cur = r.e;
    }
    if (cur < baseEnd) parts.push(code.slice(cur, baseEnd));
    return parts.join('');
  },
);

const ESC_MAP: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
};

const decodeEnumKey = anon((raw: string): string | null => {
  let out = '';
  const end = raw.length - 1;
  for (let i = 1; i < end; i++) {
    if (raw.charCodeAt(i) !== 92) {
      out += raw[i];
      continue;
    }
    if (i + 1 >= end) return null;
    const n = raw[++i];
    if (Object.hasOwn(ESC_MAP, n)) out += ESC_MAP[n];
    else if (n === '0' && !isDec(raw.charCodeAt(i + 1))) out += '\0';
    else if (isLt(n.charCodeAt(0))) {
      if (n === '\r' && raw[i + 1] === '\n') i++;
    } else if (n === 'x' || n === 'u') {
      let hex: string;
      if (n === 'u' && raw[i + 1] === '{') {
        const cb = raw.indexOf('}', i + 2);
        if (cb < 0 || cb >= end) return null;
        hex = raw.slice(i + 2, cb);
        i = cb;
      } else {
        const w = n === 'x' ? 2 : 4;
        if (i + w >= end) return null;
        hex = raw.slice(i + 1, i + 1 + w);
        i += w;
      }
      if (!HEX_RE.test(hex)) return null;
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
    } else if (isDec(n.charCodeAt(0))) {
      return null;
    } else {
      out += n;
    }
  }
  return out;
});

const validateEscapes = anon((raw: string, startOff: number, endOff: number): void => {
  for (let i = startOff; i < endOff; i++) {
    if (raw.charCodeAt(i) !== 92) continue;
    const n = raw.charCodeAt(++i);
    if (n === 120) {
      if (i + 2 >= endOff || !isHex(raw.charCodeAt(i + 1)) || !isHex(raw.charCodeAt(i + 2))) {
        throwInv('Invalid escape sequence');
      }
      i += 2;
    } else if (n === 117) {
      if (raw.charCodeAt(i + 1) === 123) {
        const cb = raw.indexOf('}', i + 2);
        if (cb < 0 || cb >= endOff) throwInv('Invalid escape sequence');
        const hex = raw.slice(i + 2, cb);
        if (!HEX_RE.test(hex) || Number.parseInt(hex, 16) > 0x10ffff) {
          throwInv('Invalid escape sequence');
        }
        i = cb;
      } else {
        if (i + 4 >= endOff) throwInv('Invalid escape sequence');
        for (let k = 1; k <= 4; k++) {
          if (!isHex(raw.charCodeAt(i + k))) throwInv('Invalid escape sequence');
        }
        i += 4;
      }
    } else if (n === 13 && raw.charCodeAt(i + 1) === 10) i++;
  }
});

const checkTplTok = anon((t: Token): void =>
  validateEscapes(t.v, 1, t.v.length - (t.k === K_TPL_HEAD || t.k === K_TPL_MID ? 2 : 1)),
);

const isValidIdent = anon((s: string): boolean => {
  if (!s) return false;
  let first = true;
  for (const ch of s) {
    if (!isIdentCp(ch.codePointAt(0)!, first)) return false;
    first = false;
  }
  return true;
});

const runParse = anon((code: string, mode: Mode): Replacement[] => {
  const len = code.length;
  const isTransform = mode === 'transform';
  let pos = 0;
  let prevEnd = 0;
  let tok: Token = makeTok(K_EOF, '', 0, 0, true);
  const edits: Replacement[] = [];
  let depth = 0;
  let flags = F_ASYNC | F_TOP;
  let ambient = 0;
  const ambigColons: number[] = [];
  const forbiddenArrowColons = new Set<number>();
  let condRetryDepth = 0;
  const superStack: Array<string | null> = [];
  const nsStack: Array<NsContext | null> = [];
  const scopeStack: Array<Map<string, Set<string> | null>> = [new Map()];
  let nsBase = 0;
  let nsUsed: Set<number> | null = null;
  let enumCtx: EnumCtx | null = null;
  let ops = 0;
  let specDepth = 0;
  const maxOps = Math.max(len * 64, 50000);
  let fatalErr: SyntaxError | null = null;
  const arrowFail = new Set<number>();
  const arrowOk = new Map<number, ArrowCache>();
  const fnTypeFail = new Set<number>();
  const taFail = new Set<number>();
  const instFail = new Set<number>();
  const clearMemos = anon((): void => {
    arrowFail.clear();
    arrowOk.clear();
    fnTypeFail.clear();
    taFail.clear();
    instFail.clear();
  });
  const chAt = anon((i: number): number => code.charCodeAt(i));

  const throwFatal = anon((msg: string): never => {
    fatalErr = makeErr(msg, false);
    throw fatalErr;
  });

  const nest = anon((fn: () => void): void => {
    if (depth >= MAX_DEPTH) throwFatal('Maximum nesting depth exceeded');
    depth++;
    fn();
    depth--;
  });

  const save = anon(
    (): SavePoint => [
      pos,
      tok,
      prevEnd,
      edits.length,
      ambigColons.length,
      depth,
      flags,
      ambient,
      superStack.length,
      nsStack.length,
      scopeStack.length,
      nsBase,
    ],
  );

  const restore = anon((sp: SavePoint): void => {
    pos = sp[0];
    tok = sp[1];
    prevEnd = sp[2];
    edits.length = sp[3];
    ambigColons.length = sp[4];
    depth = sp[5];
    flags = sp[6];
    ambient = sp[7];
    superStack.length = sp[8];
    nsStack.length = sp[9];
    scopeStack.length = sp[10];
    nsBase = sp[11];
  });

  const spec = anon((fn: () => boolean): boolean => {
    const sp = save();
    specDepth++;
    try {
      if (fn()) return true;
    } catch (err) {
      if (fatalErr && err === fatalErr) throw err;
    } finally {
      specDepth--;
    }
    restore(sp);
    return false;
  });

  const lookahead = anon((fn: () => boolean): boolean => {
    const sp = save();
    specDepth++;
    try {
      return fn();
    } catch (err) {
      if (fatalErr && err === fatalErr) throw err;
      return false;
    } finally {
      specDepth--;
      restore(sp);
    }
  });

  const addDecl = anon((nm: string): void => {
    if (isTransform && !ambient) {
      const sc = scopeStack[scopeStack.length - 1];
      if (!sc.has(nm)) sc.set(nm, null);
    }
  });
  const hasDecl = anon((nm: string): boolean => scopeStack[scopeStack.length - 1].has(nm));

  const blank = anon((s: number, e: number): void => {
    if (e > s) edits.push({ s, e, t: null });
  });

  const replace = anon((s: number, e: number, t: string): void => {
    edits.push({ s, e, t });
  });

  const pruneEdits = anon((start: number, end: number): void => {
    while (edits.length > 0) {
      const r = edits[edits.length - 1];
      if (r.e > r.s ? r.s >= start && r.e <= end : r.s > start && r.s < end) edits.pop();
      else break;
    }
  });

  const replaceSubtree = anon((start: number, end: number, text: string): void => {
    pruneEdits(start, end);
    replace(start, end, text);
  });

  const blankSubtree = anon((start: number, end: number, semi = false): void => {
    pruneEdits(start, end);
    if (end <= start) {
      if (semi) replace(start, start, ';');
    } else if (semi && !isLt(chAt(start))) {
      replace(start, start + 1, ';');
      blank(start + 1, end);
    } else {
      if (semi) replace(start, start, ';');
      blank(start, end);
    }
  });

  const hasNl = anon((s: number, e: number): boolean => NL_RE.test(code.slice(s, e)));

  const unexpected = anon((): never =>
    throwInv(tok.k === K_EOF ? 'Unexpected end of input' : `Unexpected token \`${tok.v}\``),
  );

  const readUEsc = anon((at: number): [number, number] => {
    let i = at + 2;
    let hex: string;
    if (chAt(i) === 123) {
      const cb = code.indexOf('}', i + 1);
      if (cb <= i + 1) throwInv('Invalid unicode escape');
      hex = code.slice(i + 1, cb);
      i = cb + 1;
    } else {
      hex = code.slice(i, i + 4);
      if (hex.length !== 4) throwInv('Invalid unicode escape');
      i += 4;
    }
    if (!HEX_RE.test(hex)) throwInv('Invalid unicode escape');
    const cp = Number.parseInt(hex, 16);
    if (cp > 0x10ffff) throwInv('Invalid unicode escape');
    return [cp, i];
  });

  const scanIdent = anon((start: number, k: number, lb: boolean): Token => {
    let esc = false;
    let value = k === K_PRIVATE ? '#' : '';
    let chunk = pos;
    let first = true;
    while (pos < len) {
      if (chAt(pos) === 92 && chAt(pos + 1) === 117) {
        const [cp, end] = readUEsc(pos);
        if (!isIdentCp(cp, first)) throwInv('Invalid unicode escape');
        value += code.slice(chunk, pos) + String.fromCodePoint(cp);
        pos = chunk = end;
        esc = true;
        first = false;
        continue;
      }
      const cp = code.codePointAt(pos)!;
      if (!isIdentCp(cp, first)) break;
      pos += cp > 0xffff ? 2 : 1;
      first = false;
    }
    if (first) throwInv(`Unexpected token \`${code[start] ?? ''}\``);
    return makeTok(k, value + code.slice(chunk, pos), start, pos, lb, esc);
  });

  const makeSimple = anon(
    (k: number, start: number, lb: boolean): Token =>
      makeTok(k, code.slice(start, pos), start, pos, lb),
  );

  const scanTpl = anon((start: number, isHead: boolean, lb: boolean): Token => {
    let i = start + 1;
    while (i < len) {
      const c = chAt(i);
      if (c === 92) {
        if (i + 1 >= len) break;
        i += chAt(i + 1) === 13 && chAt(i + 2) === 10 ? 3 : 2;
      } else if (c === 96) {
        pos = i + 1;
        return makeSimple(isHead ? K_TPL_NOSUB : K_TPL_TAIL, start, lb);
      } else if (c === 36 && chAt(i + 1) === 123) {
        pos = i + 2;
        return makeSimple(isHead ? K_TPL_HEAD : K_TPL_MID, start, lb);
      } else {
        i++;
      }
    }
    return throwInv('Unterminated template literal');
  });

  const scanDigits = anon((pred: (c: number) => boolean): boolean => {
    let saw = false;
    let under = false;
    while (pos < len) {
      const c = chAt(pos);
      if (pred(c)) {
        saw = true;
        under = false;
        pos++;
      } else if (c === 95) {
        if (!saw || under) throwInv('Invalid numeric literal');
        under = true;
        pos++;
      } else break;
    }
    if (under) throwInv('Invalid numeric literal');
    return saw;
  });

  const scanNumber = anon((start: number, lb: boolean): Token => {
    let isFloat = false;
    let isRadix = false;
    const c0 = chAt(pos);
    if (c0 === 46) {
      isFloat = true;
      pos++;
      scanDigits(isDec);
    } else if (c0 === 48) {
      const lc = chAt(pos + 1) | 32;
      const pred = lc === 120 ? isHex : lc === 111 ? isOct : lc === 98 ? isBin : null;
      if (pred) {
        isRadix = true;
        pos += 2;
        if (!scanDigits(pred)) throwInv('Invalid numeric literal');
      } else {
        scanDigits(isDec);
      }
    } else {
      scanDigits(isDec);
    }
    if (!isRadix) {
      if (!isFloat && chAt(pos) === 46) {
        isFloat = true;
        pos++;
        if (isDec(chAt(pos))) scanDigits(isDec);
      }
      if ((chAt(pos) | 32) === 101) {
        isFloat = true;
        pos++;
        const cs = chAt(pos);
        if (cs === 43 || cs === 45) pos++;
        if (!scanDigits(isDec)) throwInv('Invalid numeric literal');
      }
    }
    if (!isFloat && chAt(pos) === 110) pos++;
    if (pos < len) {
      const c = chAt(pos);
      if (isDec(c) || c === 92 || isIdentCp(code.codePointAt(pos)!, true)) {
        throwInv('Invalid numeric literal');
      }
    }
    return makeSimple(K_NUMBER, start, lb);
  });

  const scan = anon((lb = false): Token => {
    if (++ops > maxOps) throwFatal('Parser backtrack budget exceeded');
    while (pos < len) {
      const c = chAt(pos);
      if (isLt(c)) {
        lb = true;
        pos++;
        continue;
      }
      if (
        c === 32 ||
        c === 9 ||
        c === 11 ||
        c === 12 ||
        (c > 127 && (c === 0xfeff || SPACE_RE.test(code[pos])))
      ) {
        pos++;
        continue;
      }
      if (c === 47) {
        const c2 = chAt(pos + 1);
        if (c2 === 47) {
          pos += 2;
          while (pos < len && !isLt(chAt(pos))) pos++;
          continue;
        }
        if (c2 === 42) {
          pos += 2;
          let closed = false;
          while (pos < len) {
            const cc = chAt(pos);
            if (isLt(cc)) lb = true;
            if (cc === 42 && chAt(pos + 1) === 47) {
              pos += 2;
              closed = true;
              break;
            }
            pos++;
          }
          if (!closed) throwInv('Unterminated block comment');
          continue;
        }
      }
      break;
    }

    const start = pos;
    if (start >= len) return makeTok(K_EOF, '', start, start, lb);
    const c = chAt(start);

    if (c === 96) return scanTpl(start, true, lb);

    if (c === 39 || c === 34) {
      pos++;
      while (pos < len) {
        const cc = chAt(pos);
        if (cc === 92) {
          if (pos + 1 >= len) break;
          pos += chAt(pos + 1) === 13 && chAt(pos + 2) === 10 ? 3 : 2;
        } else if (cc === 10 || cc === 13) {
          break;
        } else if (cc === c) {
          pos++;
          validateEscapes(code, start + 1, pos - 1);
          return makeSimple(K_STRING, start, lb);
        } else {
          pos++;
        }
      }
      return throwInv('Unterminated string literal');
    }

    if (isDec(c) || (c === 46 && isDec(chAt(start + 1)))) return scanNumber(start, lb);

    if (isIdentCp(code.codePointAt(start)!, true) || (c === 92 && chAt(start + 1) === 117)) {
      return scanIdent(start, K_IDENT, lb);
    }
    if (c === 35) {
      pos++;
      return scanIdent(start, K_PRIVATE, lb);
    }

    if (THREE_PUNCTS.has(code.slice(start, start + 3))) {
      pos += 3;
      return makeSimple(K_PUNCT, start, lb);
    }
    const two = code.slice(start, start + 2);
    if (TWO_PUNCTS.has(two) || (two === '?.' && !isDec(chAt(start + 2)))) {
      pos += 2;
      return makeSimple(K_PUNCT, start, lb);
    }
    pos++;
    return makeSimple(K_PUNCT, start, lb);
  });

  const next = anon((): void => {
    prevEnd = tok.e;
    tok = scan();
  });

  const rescanRegex = anon((): void => {
    const start = tok.s;
    let i = start + 1;
    let inCls = false;
    while (i < len) {
      const c = chAt(i);
      if (isLt(c)) break;
      if (c === 92) {
        if (i + 1 >= len || isLt(chAt(i + 1))) break;
        i += 2;
        continue;
      }
      if (c === 91) inCls = true;
      else if (c === 93) inCls = false;
      else if (c === 47 && !inCls) {
        i++;
        const seen = new Set<number>();
        while (i < len) {
          const cp = code.codePointAt(i)!;
          if (!isIdentCp(cp, false)) break;
          if (cp > 127 || !'dgimsuvy'.includes(code[i]) || seen.has(cp)) {
            throwInv('Invalid regular expression flags');
          }
          seen.add(cp);
          i++;
        }
        if (i < len && chAt(i) === 92) throwInv('Invalid regular expression flags');
        pos = i;
        tok = makeSimple(K_REGEX, start, tok.lb);
        return;
      }
      i++;
    }
    throwInv('Unterminated regular expression');
  });

  const peek = anon((): Token => {
    const sp = pos;
    const t = scan();
    pos = sp;
    return t;
  });

  const peek2 = anon((): [Token, Token] => {
    const sp = pos;
    const t1 = scan();
    const t2 = scan();
    pos = sp;
    return [t1, t2];
  });

  const isReservedBinding = anon(
    (t: Token = tok): boolean => !t.esc && (RESERVED_EXPR.has(t.v) || LITERAL_KWS.has(t.v)),
  );
  const isPunct = anon((v: string): boolean => tokIsPunct(tok, v));
  const isKw = anon((v: string): boolean => tokIsKw(tok, v));
  const eatPunct = anon((v: string): boolean => {
    if (!isPunct(v)) return false;
    next();
    return true;
  });
  const eatKw = anon((v: string): boolean => {
    if (!isKw(v)) return false;
    next();
    return true;
  });
  const expectPunct = anon((v: string): void => {
    if (!eatPunct(v)) unexpected();
  });
  const expectKw = anon((v: string): void => {
    if (!eatKw(v)) unexpected();
  });
  const expectIdent = anon((): Token => {
    if (tok.k !== K_IDENT) unexpected();
    const t = tok;
    next();
    return t;
  });
  const blankTok = anon((): void => {
    blank(tok.s, tok.e);
    next();
  });
  const atEnd = anon((v: string): boolean => tok.k === K_EOF || isPunct(v));
  const canInsertSemi = anon((): boolean => tok.lb || atEnd('}'));
  const eatSemi = anon((): void => {
    if (!eatPunct(';') && !canInsertSemi()) unexpected();
  });
  const needsBlankSemi = anon(
    (): boolean =>
      (tok.k === K_PUNCT && RISKY_STMT_PUNCTS.has(tok.v)) ||
      tok.k === K_TPL_NOSUB ||
      tok.k === K_TPL_HEAD ||
      (tok.k === K_IDENT && !tok.esc && RISKY_STMT_KWS.has(tok.v)),
  );
  const blankStmt = anon((start: number): void => {
    if (!ambient) blankSubtree(start, prevEnd, needsBlankSemi());
  });
  const topNs = anon((): NsContext | null => nsStack[nsStack.length - 1] ?? null);
  const isAbstractClass = anon((): boolean => isKw('abstract') && tokIsKwNoLb(peek(), 'class'));
  const eatAbstractClass = anon((): boolean => {
    if (!isAbstractClass()) return false;
    blankTok();
    return true;
  });
  const isAsyncFn = anon((): boolean => isKw('async') && tokIsKwNoLb(peek(), 'function'));
  const eatDottedIdents = anon((): void => {
    while (isPunct('.') && peek().k === K_IDENT) {
      next();
      next();
    }
  });
  const parseIdentOrString = anon((): void => {
    if (tok.k !== K_IDENT && tok.k !== K_STRING) unexpected();
    next();
  });

  // ---- Types ----

  const parseTypeParams = anon((allowVar = true): void => {
    expectPunct('<');
    if (isPunct('>')) unexpected();
    while (!atEnd('>')) {
      while (tok.k === K_IDENT && !tok.esc) {
        const v = tok.v;
        if (v !== 'const' && v !== 'in' && v !== 'out') break;
        const nx = peek();
        if (nx.k !== K_IDENT || tokIsKw(nx, 'extends')) break;
        if (!allowVar && v !== 'const') {
          throwInv(
            `'${v}' modifier can only appear on a type parameter of a class, interface or type alias`,
          );
        }
        next();
      }
      expectIdent();
      if (eatKw('extends')) parseType(false);
      if (eatPunct('=')) parseType(false);
      if (!eatPunct(',')) break;
    }
    expectPunct('>');
  });

  const stripTypeParams = anon((allowVar: boolean): void => {
    if (isPunct('<')) {
      const s = tok.s;
      parseTypeParams(allowVar);
      blank(s, prevEnd);
    }
  });

  const parseTypeArgs = anon((): void => {
    expectPunct('<');
    if (isPunct('>')) unexpected();
    do {
      parseType(false);
    } while (eatPunct(',') && !isPunct('>'));
    expectPunct('>');
  });

  const tryParseTypeArgs = anon((): boolean => {
    const s = tok.s;
    if (taFail.has(s)) return false;
    if (
      spec(() => {
        parseTypeArgs();
        return true;
      })
    ) {
      return true;
    }
    taFail.add(s);
    return false;
  });

  const eatTypeRefTail = anon((): void => {
    eatDottedIdents();
    if (isPunct('<') && !tok.lb) tryParseTypeArgs();
  });

  const parseFnTypeParams = anon((): void => {
    expectPunct('(');
    if (eatKw('this')) {
      expectPunct(':');
      parseType(false);
      if (!eatPunct(',') && !isPunct(')')) unexpected();
    }
    while (!atEnd(')')) {
      eatPunct('...');
      parseBindingPattern(false);
      eatPunct('?');
      if (eatPunct(':')) parseType(false);
      if (!eatPunct(',')) break;
    }
    expectPunct(')');
  });

  const tryFnOrCtorType = anon((noCond: boolean): boolean => {
    if (isPunct('<') || isKw('new') || (isKw('abstract') && tokIsKw(peek(), 'new'))) {
      parseFnOrCtorType(noCond);
      return true;
    }
    if (!isPunct('(')) return false;
    const s = tok.s;
    if (fnTypeFail.has(s)) return false;
    const nx = peek();
    if (tokIsPunct(nx, ')') || tokIsPunct(nx, '...')) {
      parseFnOrCtorType(noCond);
      return true;
    }
    if (
      !spec(() => {
        parseFnTypeParams();
        return eatPunct('=>');
      })
    ) {
      fnTypeFail.add(s);
      return false;
    }
    parseTypeOrPredicate(true, noCond);
    return true;
  });

  const parseTypeOrPredicate = anon((allowPred: boolean, noCond = false): void => {
    if (allowPred && tok.k === K_IDENT && !tok.esc) {
      const v = tok.v;
      const nx = peek();
      if (!nx.lb) {
        if (v === 'asserts' && nx.k === K_IDENT) {
          next();
          next();
          if (isKw('is') && !tok.lb) {
            next();
            parseType(noCond);
          }
          return;
        }
        if (v !== 'true' && v !== 'false' && v !== 'null' && tokIsKw(nx, 'is')) {
          next();
          next();
          parseType(noCond);
          return;
        }
      }
    }
    parseType(noCond);
  });

  const stripTypeAnn = anon((pred: boolean): boolean => {
    if (!isPunct(':')) return false;
    const s = tok.s;
    next();
    parseTypeOrPredicate(pred);
    blank(s, prevEnd);
    return true;
  });

  const parseType = anon((noCond = false): void =>
    nest(() => {
      if (tryFnOrCtorType(noCond)) return;
      eatPunct('|');
      do {
        eatPunct('&');
        do {
          if (tryFnOrCtorType(noCond)) break;
          parseTypeOp(noCond);
        } while (eatPunct('&'));
      } while (eatPunct('|'));
      if (!noCond && !tok.lb && eatKw('extends')) {
        parseType(true);
        expectPunct('?');
        parseType(false);
        expectPunct(':');
        parseType(false);
      }
    }),
  );

  const parseFnOrCtorType = anon((noCond: boolean): void => {
    if (eatKw('abstract')) expectKw('new');
    else eatKw('new');
    if (isPunct('<')) parseTypeParams(false);
    parseFnTypeParams();
    expectPunct('=>');
    parseTypeOrPredicate(true, noCond);
  });

  const parseTypeOp = anon((noCond: boolean): void =>
    nest(() => {
      if (eatKw('keyof') || eatKw('readonly') || eatKw('unique')) {
        parseTypeOp(noCond);
        return;
      }
      if (eatKw('infer')) {
        expectIdent();
        if (!tok.lb && isKw('extends')) {
          spec(() => {
            next();
            parseType(true);
            return noCond || !isPunct('?');
          });
        }
        return;
      }
      parsePrimaryType();
      while (isPunct('[') && !tok.lb) {
        next();
        if (!isPunct(']')) parseType(false);
        expectPunct(']');
      }
    }),
  );

  const parseTplRest = anon((isType: boolean, checkEsc: boolean): void => {
    if (checkEsc) checkTplTok(tok);
    next();
    for (;;) {
      if (isType) parseType(false);
      else parseExpression(true);
      if (!isPunct('}')) unexpected();
      tok = scanTpl(tok.s, false, tok.lb);
      if (checkEsc) checkTplTok(tok);
      const done = tok.k === K_TPL_TAIL;
      next();
      if (done) break;
    }
  });

  const parsePrimaryType = anon((): void => {
    const k = tok.k;
    if (eatPunct('(')) {
      parseType(false);
      expectPunct(')');
    } else if (eatPunct('[')) {
      while (!atEnd(']')) {
        eatPunct('...');
        if (tok.k === K_IDENT) {
          const [n1, n2] = peek2();
          const req = tokIsPunct(n1, ':');
          if (req || (tokIsPunct(n1, '?') && tokIsPunct(n2, ':'))) {
            next();
            next();
            if (!req) next();
            parseType(false);
            if (!eatPunct(',')) break;
            continue;
          }
        }
        parseType(false);
        eatPunct('?');
        if (!eatPunct(',')) break;
      }
      expectPunct(']');
    } else if (isPunct('{')) {
      const isMapped = lookahead(() => {
        next();
        if (eatPunct('+') || eatPunct('-')) {
          if (!eatKw('readonly')) return false;
        } else eatKw('readonly');
        if (!eatPunct('[') || tok.k !== K_IDENT) return false;
        next();
        return isKw('in');
      });
      if (isMapped) {
        expectPunct('{');
        if (eatPunct('+') || eatPunct('-')) expectKw('readonly');
        else eatKw('readonly');
        expectPunct('[');
        expectIdent();
        expectKw('in');
        parseType(false);
        if (eatKw('as')) parseType(false);
        expectPunct(']');
        if (eatPunct('+') || eatPunct('-')) expectPunct('?');
        else eatPunct('?');
        if (eatPunct(':')) parseType(false);
        eatPunct(';');
        expectPunct('}');
      } else {
        parseTypeMembersBlock();
      }
    } else if (eatPunct('-') || eatPunct('+')) {
      if (tok.k !== K_NUMBER) unexpected();
      next();
    } else if (k === K_STRING || k === K_NUMBER || k === K_TPL_NOSUB) {
      next();
    } else if (k === K_TPL_HEAD) {
      parseTplRest(true, false);
    } else if (eatKw('typeof')) {
      if (isKw('import') && tokIsPunct(peek(), '(')) parseImportType();
      else {
        expectIdent();
        eatTypeRefTail();
      }
    } else if (isKw('import') && tokIsPunct(peek(), '(')) {
      parseImportType();
    } else if (k === K_IDENT && (tok.esc || !RESERVED_TYPE.has(tok.v))) {
      next();
      eatTypeRefTail();
    } else {
      unexpected();
    }
  });

  const parseImportType = anon((): void => {
    expectKw('import');
    expectPunct('(');
    parseType(false);
    if (eatPunct(',')) {
      if (!isPunct(')')) parseType(false);
      eatPunct(',');
    }
    expectPunct(')');
    eatTypeRefTail();
  });

  const isMemberPropStart = anon(
    (t: Token): boolean =>
      t.k === K_IDENT || t.k === K_STRING || t.k === K_NUMBER || tokIsPunct(t, '['),
  );

  const isIndexSig = anon((): boolean => {
    if (!isPunct('[')) return false;
    const [n1, n2] = peek2();
    return n1.k === K_IDENT && tokIsPunct(n2, ':');
  });

  const parseIndexSig = anon((): void => {
    next();
    next();
    next();
    parseType(false);
    expectPunct(']');
    expectPunct(':');
    parseType(false);
  });

  const parsePropKey = anon((allowPriv: boolean): void => {
    const k = tok.k;
    if (k === K_IDENT || k === K_STRING || k === K_NUMBER || (allowPriv && k === K_PRIVATE)) {
      next();
    } else if (eatPunct('[')) {
      parseAssignment(true);
      expectPunct(']');
    } else {
      unexpected();
    }
  });

  const parseCallSig = anon((): void => {
    if (isPunct('<')) parseTypeParams(false);
    parseFnTypeParams();
    if (eatPunct(':')) parseTypeOrPredicate(true);
  });

  const parseTypeMembersBlock = anon((): void => {
    expectPunct('{');
    while (!atEnd('}')) {
      if (eatPunct(';') || eatPunct(',')) continue;
      if (isKw('new') && (tokIsPunct(peek(), '<') || tokIsPunct(peek(), '('))) next();
      if (isPunct('<') || isPunct('(')) {
        parseCallSig();
      } else {
        if (isKw('readonly')) {
          const nx = peek();
          if (!nx.lb && isMemberPropStart(nx)) next();
        }
        if (isIndexSig()) {
          parseIndexSig();
        } else {
          let acc = false;
          if (isKw('get') || isKw('set')) {
            const nx = peek();
            if (!nx.lb && isMemberPropStart(nx)) {
              acc = true;
              next();
            }
          }
          parsePropKey(false);
          if (!acc) eatPunct('?');
          if (acc || isPunct('<') || isPunct('(')) parseCallSig();
          else if (eatPunct(':')) parseType(false);
        }
      }
      if (!eatPunct(';') && !eatPunct(',') && !isPunct('}') && !tok.lb) unexpected();
    }
    expectPunct('}');
  });

  // ---- Decorators / bindings / params ----

  const parseDecorators = anon((): void => {
    while (eatPunct('@')) {
      if (isPunct('(')) parseParenExpr();
      else expectIdent();
      while (eatPunct('.')) {
        if (tok.k !== K_IDENT && tok.k !== K_PRIVATE) unexpected();
        next();
      }
      if (isPunct('<')) {
        const s = tok.s;
        if (spec(() => tryParseTypeArgs() && isPunct('('))) blank(s, prevEnd);
      }
      if (isPunct('(')) parseArgs();
    }
  });

  const parseBindingPattern = anon((allowInit: boolean, names?: string[]): void =>
    nest(() => {
      if (tok.k === K_IDENT) {
        if (isReservedBinding()) unexpected();
        names?.push(tok.v);
        next();
      } else if (eatPunct('[')) {
        while (!atEnd(']')) {
          if (eatPunct(',')) continue;
          const rest = eatPunct('...');
          parseBindingPattern(allowInit, names);
          if (!rest && allowInit && eatPunct('=')) parseAssignment(true);
          if (!eatPunct(',')) break;
        }
        expectPunct(']');
      } else if (eatPunct('{')) {
        while (!atEnd('}')) {
          if (eatPunct('...')) {
            parseBindingPattern(allowInit, names);
            eatPunct(',');
            break;
          }
          if (tok.k !== K_IDENT || tokIsPunct(peek(), ':')) {
            parsePropKey(false);
            expectPunct(':');
          }
          parseBindingPattern(allowInit, names);
          if (allowInit && eatPunct('=')) parseAssignment(true);
          if (!eatPunct(',')) break;
        }
        expectPunct('}');
      } else {
        unexpected();
      }
    }),
  );

  const parseParamList = anon(
    (
      isCtor: boolean,
    ): { props: string[]; ambig: boolean; openStart: number; closeStart: number } => {
      const openStart = tok.s;
      expectPunct('(');
      const props: string[] = [];
      let unambig = false;
      let count = 0;

      if (isKw('this')) {
        const s = tok.s;
        next();
        expectPunct(':');
        parseType(false);
        if (!eatPunct(',') && !isPunct(')')) unexpected();
        blank(s, prevEnd);
        unambig = true;
      }

      while (!atEnd(')')) {
        count++;
        if (isPunct('@')) {
          unambig = true;
          parseDecorators();
        }
        let hadMod = false;
        while (tok.k === K_IDENT && !tok.esc && PARAM_MODS.has(tok.v)) {
          const nx = peek();
          if (nx.k !== K_IDENT && !tokIsPunct(nx, '@')) break;
          if (!isCtor) {
            throwInv('A parameter property is only allowed in a constructor implementation');
          }
          if (!isTransform && !ambient) throwUnsupStrip('parameter property');
          blankTok();
          hadMod = unambig = true;
          if (isPunct('@')) parseDecorators();
        }
        if (eatPunct('...')) {
          if (hadMod) unexpected();
          unambig = true;
        }
        if (hadMod) {
          if (tok.k !== K_IDENT) unexpected();
          props.push(tok.v);
        }
        parseBindingPattern(true);
        if (isPunct('?')) {
          blankTok();
          unambig = true;
        }
        if (stripTypeAnn(false)) unambig = true;
        if (eatPunct('=')) parseAssignment(true);
        if (!eatPunct(',')) break;
        if (isPunct(')')) unambig = true;
      }
      const closeStart = tok.s;
      expectPunct(')');
      return { props, ambig: count > 0 && !unambig, openStart, closeStart };
    },
  );

  const parseFnSig = anon((): void => {
    stripTypeParams(false);
    parseParamList(false);
    stripTypeAnn(true);
  });

  // ---- Expressions ----

  const parseArgs = anon((): void => {
    expectPunct('(');
    while (!atEnd(')')) {
      eatPunct('...');
      parseAssignment(true);
      if (!eatPunct(',')) break;
    }
    expectPunct(')');
  });

  const parseExpression = anon((allowIn: boolean): void => {
    do parseAssignment(allowIn);
    while (eatPunct(','));
  });

  const parseParenExpr = anon((): void => {
    expectPunct('(');
    parseExpression(true);
    expectPunct(')');
  });

  // Returns -1 on failure, 0 for sync, 1 for async.
  const tryArrowHead = anon((): number => {
    let isAsync = 0;
    const ok = spec(() => {
      if (isKw('async') && !tokIsPunct(peek(), '=>')) {
        next();
        if (tok.lb) return false;
        isAsync = 1;
      }
      if (tok.k === K_IDENT && !isReservedBinding()) {
        next();
        if (!isPunct('=>') || tok.lb) return false;
        next();
        return true;
      }
      let angS = -1;
      let angE = -1;
      if (isPunct('<')) {
        angS = tok.s;
        parseTypeParams(false);
        angE = prevEnd;
      }
      if (!isPunct('(')) return false;
      const pi = parseParamList(false);
      if (angS !== -1) {
        if (hasNl(angS, pi.openStart)) {
          replace(angS, angS + 1, '(');
          blank(angS + 1, pi.openStart + 1);
        } else {
          blank(angS, angE);
        }
      }
      let retS = -1;
      let retE = -1;
      if (isPunct(':')) {
        retS = tok.s;
        if (angS === -1 && pi.ambig && forbiddenArrowColons.has(retS)) return false;
        next();
        parseTypeOrPredicate(true);
        retE = prevEnd;
      }
      if (!isPunct('=>') || tok.lb) return false;
      if (retS !== -1) {
        if (hasNl(pi.closeStart, tok.s)) {
          const lc = chAt(retE - 1);
          const pad = lc >= 0xdc00 && lc <= 0xdfff ? 2 : 1;
          blank(pi.closeStart, retE - pad);
          replace(retE - pad, retE, pad === 2 ? ' )' : ')');
        } else {
          blank(retS, retE);
        }
        if (angS === -1 && pi.ambig) ambigColons.push(retS);
      }
      next();
      return true;
    });
    return ok ? isAsync : -1;
  });

  const isPotentialArrow = anon((): boolean => {
    if (isPunct('(') || isPunct('<')) return true;
    if (tok.k !== K_IDENT) return false;
    const nx = peek();
    if (nx.lb) return false;
    if (tokIsPunct(nx, '=>')) return true;
    if (!isKw('async')) return false;
    if (tokIsPunct(nx, '(') || tokIsPunct(nx, '<')) return true;
    if (nx.k === K_IDENT && !tokIsKw(nx, 'function')) {
      const n2 = peek2()[1];
      return !n2.lb && tokIsPunct(n2, '=>');
    }
    return false;
  });

  const parseAssignment = anon((allowIn: boolean): void =>
    nest(() => {
      if (flags & F_GEN && eatKw('yield')) {
        if (!tok.lb && (eatPunct('*') || canStartExpr())) parseAssignment(allowIn);
        return;
      }
      if (isPotentialArrow()) {
        const fKey = tok.s * 16 + flags + (ambient ? 8 : 0);
        if (!arrowFail.has(fKey)) {
          const canCache = !superStack[superStack.length - 1] && !enumCtx;
          const oKey = fKey * 2 + (allowIn ? 1 : 0);
          const hit = canCache ? arrowOk.get(oKey) : undefined;
          if (hit) {
            pos = hit.pos;
            tok = hit.tok;
            prevEnd = hit.prevEnd;
            for (const r of hit.edits) edits.push(r);
            for (const c of hit.ambig) ambigColons.push(c);
            nsBase = hit.nsBase;
            return;
          }
          const eBase = edits.length;
          const aBase = ambigColons.length;
          const ah = tryArrowHead();
          if (ah >= 0) {
            const pf = flags;
            flags = ah ? F_ASYNC : 0;
            nsStack.push(null);
            if (isPunct('{')) parseBlock();
            else parseAssignment(allowIn);
            nsStack.pop();
            flags = pf;
            if (canCache && specDepth > 0) {
              arrowOk.set(oKey, {
                pos,
                tok,
                prevEnd,
                edits: edits.slice(eBase),
                ambig: ambigColons.slice(aBase),
                nsBase,
              });
            }
            return;
          }
          arrowFail.add(fKey);
        }
      }
      parseBinary(allowIn);
      if (eatPunct('?')) {
        const sp = save();
        let ok = false;
        let firstErr: unknown;
        specDepth++;
        try {
          parseAssignment(true);
          ok = isPunct(':');
        } catch (err) {
          if (fatalErr && err === fatalErr) throw err;
          firstErr = err;
        } finally {
          specDepth--;
        }
        if (!ok) {
          const fresh =
            condRetryDepth < 6
              ? ambigColons.slice(sp[4]).filter((c) => !forbiddenArrowColons.has(c))
              : [];
          if (fresh.length > 0) {
            restore(sp);
            for (const c of fresh) forbiddenArrowColons.add(c);
            clearMemos();
            condRetryDepth++;
            try {
              parseAssignment(true);
            } finally {
              condRetryDepth--;
              for (const c of fresh) forbiddenArrowColons.delete(c);
              clearMemos();
            }
          } else if (firstErr) {
            throw firstErr;
          }
        }
        expectPunct(':');
        parseAssignment(allowIn);
      }
      const ac = assignOpCount();
      if (ac > 0) {
        for (let k = 0; k < ac; k++) next();
        parseAssignment(allowIn);
      }
    }),
  );

  const isLoneEq = anon(
    (idx: number): boolean => chAt(idx) === 61 && chAt(idx + 1) !== 61 && chAt(idx + 1) !== 62,
  );

  const angleRun = anon((s: number, isGt: boolean): number => {
    const ch = isGt ? 62 : 60;
    const max = isGt ? 3 : 2;
    let n = 1;
    while (n < max && chAt(s + n) === ch) n++;
    return n;
  });

  const assignOpCount = anon((): number => {
    if (tok.k !== K_PUNCT) return 0;
    if (ASSIGN_PUNCTS.has(tok.v)) return 1;
    if (tok.v === '<' || tok.v === '>') {
      const n = angleRun(tok.s, tok.v === '>');
      if (n > 1 && isLoneEq(tok.s + n)) return n + 1;
    }
    return 0;
  });

  const binOpCount = anon((allowIn: boolean): number => {
    if (tok.k === K_IDENT && !tok.esc) {
      return tok.v === 'instanceof' || (allowIn && tok.v === 'in') ? 1 : 0;
    }
    if (tok.k !== K_PUNCT) return 0;
    if (BINARY_PUNCTS.has(tok.v)) return 1;
    if (tok.v === '<' || tok.v === '>') {
      const n = angleRun(tok.s, tok.v === '>');
      if (chAt(tok.s + n) === 61) {
        return n === 1 && isLoneEq(tok.s + 1) ? 2 : 0;
      }
      return n;
    }
    return 0;
  });

  const parseBinary = anon((allowIn: boolean): void => {
    let un = parseUnary();
    for (;;) {
      if (!tok.lb && (isKw('as') || isKw('satisfies'))) {
        const isAs = tok.v === 'as';
        const s = tok.s;
        next();
        if (!(isAs && eatKw('const'))) parseType(false);
        if (
          !ambient &&
          tok.lb &&
          (isPunct('(') || isPunct('[') || tok.k === K_TPL_NOSUB || tok.k === K_TPL_HEAD)
        ) {
          replace(s, s + 1, ';');
          blank(s + 1, prevEnd);
        } else blank(s, prevEnd);
        un = false;
        continue;
      }
      if (un && isPunct('**')) throwInv("'**' cannot be applied to unary/await expression.");
      const n = binOpCount(allowIn);
      if (n === 0) break;
      for (let k = 0; k < n; k++) next();
      un = parseUnary();
    }
  });

  const canStartExpr = anon((): boolean => {
    const k = tok.k;
    if (k >= K_PRIVATE && k <= K_TPL_HEAD) return true;
    if (k === K_PUNCT) return EXPR_START_PUNCTS.has(tok.v);
    if (k === K_IDENT) return tok.esc || EXPR_START_KWS.has(tok.v) || !RESERVED_EXPR.has(tok.v);
    return false;
  });

  const parseUnary = anon((): boolean => {
    if (depth >= MAX_DEPTH) throwFatal('Maximum nesting depth exceeded');
    depth++;
    let un = false;
    if (
      (tok.k === K_PUNCT && UNARY_PUNCTS.has(tok.v)) ||
      (tok.k === K_IDENT && !tok.esc && UNARY_KWS.has(tok.v))
    ) {
      un = tok.v !== '++' && tok.v !== '--';
      next();
      parseUnary();
    } else {
      let done = false;
      if (flags & F_ASYNC && isKw('await')) {
        const sp = save();
        next();
        if (!(flags & F_TOP) || canStartExpr()) {
          un = done = true;
          parseUnary();
        } else restore(sp);
      }
      if (!done && isPunct('<')) {
        const s = tok.s;
        const ok = spec(() => {
          next();
          if (isKw('const') && tokIsPunct(peek(), '>')) next();
          else parseType(false);
          return eatPunct('>') && canStartExpr();
        });
        if (!ok) unexpected();
        if (!isTransform && !ambient) {
          throwUnsup(
            'The angle-bracket syntax for type assertions, `<T>expr`, is not supported in type strip mode',
          );
        }
        replace(s, tok.s, ' ');
        un = parseUnary();
        done = true;
      }
      if (!done) {
        parseMember(true, false);
        if (!tok.lb && (isPunct('++') || isPunct('--'))) next();
      }
    }
    depth--;
    return un;
  });

  const canFollowTypeArgs = anon((gtEnd: number, inExtends: boolean): boolean => {
    const nc = chAt(gtEnd);
    if (nc === 61 || nc === 62) return false;
    const k = tok.k;
    if (k === K_EOF || k === K_TPL_NOSUB || k === K_TPL_HEAD || isPunct('(')) return true;
    if (inExtends && (isPunct('{') || isKw('implements'))) return true;
    if (tok.lb) return !isPunct('+') && !isPunct('-');
    if (k === K_PUNCT) return TYPE_ARG_FOLLOW_PUNCTS.has(tok.v);
    return k === K_IDENT && !tok.esc && TYPE_ARG_FOLLOW_KWS.has(tok.v);
  });

  const parseMember = anon((allowCall: boolean, inExtends: boolean): void =>
    nest(() => {
      let superStart = -1;
      if (eatKw('new')) {
        if (isPunct('.') && tokIsKw(peek(), 'target')) {
          next();
          next();
        } else {
          parseMember(false, inExtends);
          if (isPunct('(')) parseArgs();
        }
      } else if (isKw('super')) {
        superStart = tok.s;
        next();
      } else if (eatKw('import')) {
        if (eatPunct('.')) {
          if (eatKw('meta')) {
            // import.meta
          } else if ((eatKw('source') || eatKw('defer')) && isPunct('(')) parseArgs();
          else unexpected();
        } else if (isPunct('(')) parseArgs();
        else unexpected();
      } else if (tok.k === K_PRIVATE) {
        next();
      } else {
        parsePrimary();
      }

      if (superStart !== -1) {
        if (allowCall && isPunct('(')) {
          parseArgs();
          const sAlias = superStack[superStack.length - 1];
          if (sAlias) {
            replace(superStart, superStart, `${sAlias}(`);
            replace(prevEnd, prevEnd, ')');
          }
        } else if (!isPunct('.') && !isPunct('[')) {
          unexpected();
        }
      }

      for (;;) {
        const opt = allowCall && eatPunct('?.');
        if (opt ? tok.k === K_IDENT || tok.k === K_PRIVATE : eatPunct('.')) {
          if (tok.k !== K_IDENT && tok.k !== K_PRIVATE) unexpected();
          next();
        } else if (eatPunct('[')) {
          parseExpression(true);
          expectPunct(']');
        } else if (opt && isPunct('<')) {
          const s = tok.s;
          parseTypeArgs();
          blank(s, prevEnd);
          parseArgs();
        } else if (allowCall && isPunct('(')) {
          parseArgs();
        } else if (opt) {
          unexpected();
        } else if (tok.k === K_TPL_NOSUB) {
          next();
        } else if (tok.k === K_TPL_HEAD) {
          parseTplRest(false, false);
        } else if (isPunct('!') && !tok.lb) {
          blankTok();
        } else if (isPunct('<')) {
          const nc = chAt(tok.s + 1);
          const s = tok.s;
          const iKey = s * 2 + (inExtends ? 1 : 0);
          if (
            nc !== 60 &&
            nc !== 61 &&
            !instFail.has(iKey) &&
            spec(() => tryParseTypeArgs() && canFollowTypeArgs(prevEnd, inExtends))
          ) {
            blank(s, prevEnd);
          } else {
            if (nc !== 60 && nc !== 61) instFail.add(iKey);
            break;
          }
        } else break;
      }
    }),
  );

  const resolveEnumRef = anon((v: string): string | null => {
    for (let ec = enumCtx; ec; ec = ec.parent) {
      const inPrior = ec.prior && v !== ec.self && ec.prior.has(v);
      if (ec.bad.has(v) || (inPrior && FORBIDDEN_BIND.has(v))) {
        return `${ec.alias}[${JSON.stringify(v)}]`;
      }
      if (ec.cur.has(v) || v === ec.self) break;
      if (inPrior) {
        ec.used.add(v);
        break;
      }
    }
    return null;
  });

  const parsePrimary = anon((): void => {
    if (isPunct('/') || isPunct('/=')) {
      rescanRegex();
      next();
      return;
    }
    const k = tok.k;
    if (k >= K_NUMBER && k <= K_TPL_NOSUB) {
      if (k === K_TPL_NOSUB) checkTplTok(tok);
      next();
    } else if (k === K_TPL_HEAD) {
      parseTplRest(false, true);
    } else if (isPunct('(')) {
      parseParenExpr();
    } else if (eatPunct('[')) {
      while (!atEnd(']')) {
        if (eatPunct(',')) continue;
        eatPunct('...');
        parseAssignment(true);
        if (!eatPunct(',')) break;
      }
      expectPunct(']');
    } else if (isPunct('{')) {
      parseObjectLiteral();
    } else if (isPunct('@') || isKw('class') || isAbstractClass()) {
      if (isPunct('@')) parseDecorators();
      eatAbstractClass();
      parseClass(false);
    } else if (isKw('function') || isAsyncFn()) {
      const isAsync = eatKw('async');
      expectKw('function');
      const isGen = eatPunct('*');
      if (tok.k === K_IDENT && (tok.esc || !RESERVED_EXPR.has(tok.v))) next();
      parseFnSig();
      parseFnBody(isAsync, isGen, null);
    } else if (k === K_IDENT && (tok.esc || !RESERVED_EXPR.has(tok.v))) {
      const rw = enumCtx ? resolveEnumRef(tok.v) : null;
      if (rw) replace(tok.s, tok.e, rw);
      next();
    } else {
      unexpected();
    }
  });

  const parseObjectLiteral = anon((): void => {
    expectPunct('{');
    while (!atEnd('}')) {
      if (eatPunct('...')) {
        parseAssignment(true);
        if (!eatPunct(',')) break;
        continue;
      }
      let isAsync = false;
      let acc = false;
      if (isKw('async')) {
        const nx = peek();
        if (!nx.lb && (tokIsPunct(nx, '*') || isMemberPropStart(nx))) {
          isAsync = true;
          next();
        }
      }
      const isGen = eatPunct('*');
      if (!isGen && !isAsync && (isKw('get') || isKw('set')) && isMemberPropStart(peek())) {
        acc = true;
        next();
      }
      const bareTok = tok.k === K_IDENT && !isReservedBinding() ? tok : null;
      parsePropKey(false);
      if (isAsync || isGen || acc || isPunct('<') || isPunct('(')) {
        parseFnSig();
        parseFnBody(isAsync, isGen, null);
      } else if (eatPunct(':')) {
        parseAssignment(true);
      } else if (bareTok) {
        if (eatPunct('=')) parseAssignment(true);
        else if (enumCtx) {
          const rw = resolveEnumRef(bareTok.v);
          if (rw) replace(bareTok.e, bareTok.e, `: ${rw}`);
        }
      } else {
        unexpected();
      }
      if (!eatPunct(',')) break;
    }
    expectPunct('}');
  });

  const parseFnBody = anon((isAsync: boolean, isGen: boolean, props: string | null): void => {
    const pf = flags;
    flags = (isAsync ? F_ASYNC : 0) | (isGen ? F_GEN : 0);
    superStack.push(props);
    nsStack.push(null);
    parseBlock();
    nsStack.pop();
    superStack.pop();
    flags = pf;
  });

  // ---- Classes ----

  const parseHeritageList = anon((): void => {
    do {
      expectIdent();
      eatDottedIdents();
      if (isPunct('<')) parseTypeArgs();
    } while (eatPunct(','));
  });

  const parseClass = anon((requireName: boolean): string | undefined => {
    expectKw('class');
    let name: string | undefined;
    if (
      tok.k === K_IDENT &&
      !isKw('extends') &&
      !isKw('implements') &&
      (tok.esc || !RESERVED_EXPR.has(tok.v))
    ) {
      name = tok.v;
      next();
    } else if (requireName) unexpected();
    stripTypeParams(true);
    const hasExtends = eatKw('extends');
    if (hasExtends) parseMember(true, true);
    if (isKw('implements')) {
      const s = tok.s;
      next();
      parseHeritageList();
      blank(s, prevEnd);
    }
    const openEnd = tok.e;
    expectPunct('{');
    const fieldEdit: Replacement | null =
      isTransform && !ambient ? { s: openEnd, e: openEnd, t: '' } : null;
    if (fieldEdit) edits.push(fieldEdit);
    const declProps: string[] = [];
    let prevTerm = true;
    superStack.push(null);
    while (!atEnd('}')) {
      if (eatPunct(';')) prevTerm = true;
      else prevTerm = parseClassMember(hasExtends, declProps, prevTerm);
    }
    superStack.pop();
    expectPunct('}');
    if (fieldEdit && declProps.length > 0) {
      fieldEdit.t = ` ${[...new Set(declProps)].map((p) => `${p};`).join(' ')}`;
    }
    return name;
  });

  const isClassMemberFollow = anon(
    (t: Token): boolean =>
      (t.k >= K_IDENT && t.k <= K_STRING) || tokIsPunct(t, '[') || tokIsPunct(t, '*'),
  );

  const putSemiAtBlankStart = anon((at: number): void => {
    for (let i = edits.length - 1; i >= 0; i--) {
      const r = edits[i];
      if (r.t === null && r.s === at && r.e > at) {
        if (r.e === at + 1) edits.splice(i, 1);
        else r.s = at + 1;
        replace(at, at + 1, ';');
        return;
      }
    }
  });

  const parseClassMember = anon(
    (hasExtends: boolean, declProps: string[], prevTerm: boolean): boolean => {
      const memStart = tok.s;
      if (isPunct('@')) parseDecorators();

      if (isKw('static') && tokIsPunct(peek(), '{')) {
        next();
        parseFnBody(false, false, null);
        return true;
      }

      let isDeclare = false;
      let isAbstract = false;
      let isAsync = false;
      let isStatic = false;
      let isAcc = false;
      let firstBlanked = -1;

      while (tok.k === K_IDENT && !tok.esc) {
        const v = tok.v;
        const noNl = NO_NL_MODS.has(v);
        if (noNl || v === 'static' || v === 'abstract') {
          const nx = peek();
          if ((!noNl || !nx.lb) && isClassMemberFollow(nx)) {
            if (v === 'async') isAsync = true;
            else if (v === 'static') isStatic = true;
            else if (v !== 'accessor') {
              if (v === 'declare') isDeclare = true;
              else if (v === 'abstract') isAbstract = true;
              if (firstBlanked === -1) firstBlanked = tok.s;
              blank(tok.s, tok.e);
            }
            next();
            continue;
          }
          break;
        }
        if (v === 'get' || v === 'set') {
          const nx = peek();
          if (isMemberPropStart(nx) || nx.k === K_PRIVATE) {
            isAcc = true;
            next();
          }
        }
        break;
      }

      const emitModSemi = anon((): void => {
        if (!prevTerm && firstBlanked === memStart && !ambient) putSemiAtBlankStart(firstBlanked);
      });
      const blankMem = anon((): boolean => {
        const semi = !prevTerm && !isPunct('}') && !atEnd(';');
        blankSubtree(memStart, prevEnd, semi);
        return prevTerm || semi;
      });

      if (isIndexSig()) {
        parseIndexSig();
        eatPunct(';');
        return blankMem();
      }

      const isGen = eatPunct('*');
      const idVal = tok.k === K_IDENT ? tok.v : '';
      const rawName = idVal || (tok.k === K_STRING ? (decodeEnumKey(tok.v) ?? '') : '');
      const isCtor = !isStatic && !isAsync && !isGen && !isAcc && rawName === 'constructor';
      const kwField = KEYWORD_FIELDS.has(idVal);
      parsePropKey(true);

      let firstStripped = -1;
      if ((isPunct('?') || isPunct('!')) && !tok.lb) {
        firstStripped = tok.s;
        blankTok();
      }

      const hasTp = isPunct('<') && !tok.lb;
      if (hasTp) stripTypeParams(false);

      if ((isPunct('(') && !tok.lb) || hasTp || isAcc || isGen || isAsync) {
        const pi = parseParamList(isCtor);
        stripTypeAnn(true);
        if (isPunct('{')) {
          if (isAbstract || isDeclare || ambient) unexpected();
          const bodyOpenEnd = tok.e;
          const needProps = pi.props.length > 0 && isTransform;
          const sAlias = needProps && hasExtends ? allocAlias() : null;
          if (needProps) {
            declProps.push(...pi.props);
            if (sAlias) {
              const tp = `_${sAlias}`;
              replace(
                bodyOpenEnd,
                bodyOpenEnd,
                ` const ${sAlias} = (${tp}) => (${pi.props.map((p) => `${tp}.${p} = ${p}`).join(', ')}, ${tp});`,
              );
            } else {
              replace(
                bodyOpenEnd,
                bodyOpenEnd,
                ` ${pi.props.map((p) => `this.${p} = ${p};`).join(' ')}`,
              );
            }
          }
          parseFnBody(isAsync, isGen, sAlias);
          emitModSemi();
          return true;
        }
        if (pi.props.length > 0 && !ambient) {
          throwInv('A parameter property is only allowed in a constructor implementation');
        }
        eatSemi();
        return blankMem();
      }

      if (isPunct(':')) {
        if (firstStripped === -1) firstStripped = tok.s;
        stripTypeAnn(false);
      }
      const hasInit = eatPunct('=');
      if (hasInit) {
        if (isAbstract || isDeclare) unexpected();
        const pf = flags;
        flags = 0;
        parseAssignment(true);
        flags = pf;
      }
      const hadSemi = isPunct(';');
      eatSemi();
      if (isDeclare || isAbstract) return blankMem();
      emitModSemi();
      if (kwField && !hasInit && !hadSemi && firstStripped !== -1 && !ambient) {
        putSemiAtBlankStart(firstStripped);
        return true;
      }
      return hadSemi;
    },
  );

  // ---- Statements and declarations ----

  const parseBlock = anon((): void => {
    expectPunct('{');
    scopeStack.push(new Map());
    while (!atEnd('}')) parseStatement(true);
    scopeStack.pop();
    expectPunct('}');
  });

  const parseImportAttrsOpt = anon((): void => {
    if (tok.lb || (!isKw('with') && !isKw('assert')) || !tokIsPunct(peek(), '{')) return;
    next();
    next();
    while (!atEnd('}')) {
      parseIdentOrString();
      expectPunct(':');
      if (tok.k !== K_STRING) unexpected();
      next();
      if (!eatPunct(',')) break;
    }
    expectPunct('}');
  });

  const parseFromClause = anon((): void => {
    expectKw('from');
    if (tok.k !== K_STRING) unexpected();
    next();
    parseImportAttrsOpt();
  });

  const parseNamedSpecifiers = anon((): void => {
    expectPunct('{');
    while (!atEnd('}')) {
      let typeStart = -1;
      if (isKw('type')) {
        const [n1, n2] = peek2();
        if (
          n1.k === K_IDENT &&
          (!tokIsKw(n1, 'as') ||
            tokIsPunct(n2, ',') ||
            tokIsPunct(n2, '}') ||
            (tokIsKw(n2, 'as') &&
              lookahead(() => {
                next();
                next();
                next();
                return !isPunct(',') && !isPunct('}');
              })))
        ) {
          typeStart = tok.s;
          next();
        }
      }
      parseIdentOrString();
      if (eatKw('as')) parseIdentOrString();
      const hadComma = eatPunct(',');
      if (typeStart !== -1) blank(typeStart, prevEnd);
      if (!hadComma) break;
    }
    expectPunct('}');
  });

  // Returns -1 if not import-equals, 0 normal, 1 type-only. Tok is after `import`.
  const isImportEquals = anon((): number => {
    if (tok.k !== K_IDENT) return -1;
    const [n1, n2] = peek2();
    if (tokIsPunct(n1, '=')) return 0;
    if (isKw('type') && n1.k === K_IDENT && tokIsPunct(n2, '=')) return 1;
    return -1;
  });

  const parseImportEquals = anon(
    (stmtStart: number, isExport: boolean, typeOnly: boolean): void => {
      if (typeOnly) expectKw('type');
      const nm = expectIdent().v;
      expectPunct('=');
      const rhsStart = tok.s;
      if (isKw('require') && tokIsPunct(peek(), '(')) {
        next();
        next();
        if (tok.k !== K_STRING) unexpected();
        next();
        expectPunct(')');
      } else {
        expectIdent();
        while (eatPunct('.')) expectIdent();
      }
      const rhs = code.slice(rhsStart, prevEnd);
      eatSemi();
      if (typeOnly || ambient) {
        blankSubtree(stmtStart, prevEnd, needsBlankSemi());
        return;
      }
      if (!isTransform) throwUnsupStrip('import equals declaration');
      const ns = topNs();
      if (ns) ns.inst = true;
      const prefix = !ns && isExport ? 'export ' : '';
      const tail = ns && isExport ? ` ${ns.name}.${nm} = ${nm};` : '';
      replaceSubtree(stmtStart, prevEnd, `${prefix}const ${nm} = ${rhs};${tail}`);
      addDecl(nm);
    },
  );

  const checkTopLevel = anon((): void => {
    if (!(flags & F_TOP) && !ambient && !topNs()) {
      throwInv("'import' and 'export' may only appear at the top level");
    }
  });

  const parseImportDecl = anon((): void => {
    checkTopLevel();
    const start = tok.s;
    expectKw('import');
    const ie = isImportEquals();
    if (ie >= 0) {
      parseImportEquals(start, false, ie === 1);
      return;
    }
    if (tok.k === K_STRING) {
      next();
      parseImportAttrsOpt();
      eatSemi();
      return;
    }
    let typeOnly = false;
    if (isKw('type') || isKw('source')) {
      const isType = tok.v === 'type';
      const [n1, n2] = peek2();
      if (
        (isType && (tokIsPunct(n1, '{') || tokIsPunct(n1, '*'))) ||
        (n1.k === K_IDENT && !(tokIsKw(n1, 'from') && n2.k === K_STRING))
      ) {
        typeOnly = isType;
        next();
      }
    } else if (isKw('defer') && tokIsPunct(peek(), '*')) {
      next();
    }

    let more = isPunct('*') || isPunct('{');
    if (!more) {
      expectIdent();
      more = eatPunct(',');
    }
    if (more) {
      if (eatPunct('*')) {
        expectKw('as');
        expectIdent();
      } else parseNamedSpecifiers();
    }
    parseFromClause();
    eatSemi();
    if (typeOnly) blankSubtree(start, prevEnd, needsBlankSemi());
  });

  const parseExportDecl = anon((decStart = -1): void => {
    checkTopLevel();
    const ns = topNs();
    const exportStart = tok.s;
    const exportEnd = tok.e;
    const stmtStart = decStart !== -1 ? decStart : exportStart;
    expectKw('export');

    if (decStart === -1) {
      if (eatPunct('=')) {
        if (!ambient) {
          if (!isTransform) throwUnsupStrip('export assignment');
          replace(exportStart, prevEnd, 'module.exports =');
        }
        parseAssignment(true);
        eatSemi();
        return;
      }
      if (isKw('as')) {
        const [n1, n2] = peek2();
        if (tokIsKw(n1, 'namespace') && n2.k === K_IDENT) {
          next();
          next();
          next();
          eatSemi();
          blankSubtree(stmtStart, prevEnd, needsBlankSemi());
          return;
        }
      }
      if (eatKw('import')) {
        const ie = isImportEquals();
        if (ie < 0) unexpected();
        parseImportEquals(stmtStart, true, ie === 1);
        return;
      }
      const isTypeRe = isKw('type') && (tokIsPunct(peek(), '{') || tokIsPunct(peek(), '*'));
      if (isTypeRe) next();
      if (isTypeRe || isPunct('{') || isPunct('*')) {
        if (isPunct('{')) {
          parseNamedSpecifiers();
          if (isKw('from')) parseFromClause();
        } else {
          next();
          if (eatKw('as')) parseIdentOrString();
          parseFromClause();
        }
        eatSemi();
        if (isTypeRe) blankSubtree(stmtStart, prevEnd, needsBlankSemi());
        else if (ns) ns.inst = true;
        return;
      }
    }

    if (eatKw('default')) {
      if (ns && !ambient) unexpected();
      const hd = decStart !== -1 || isPunct('@');
      if (isPunct('@')) parseDecorators();
      if (!hd && isInterfaceStart()) parseInterface(stmtStart);
      else if (hd || isAbstractClass() || isKw('class')) {
        eatAbstractClass();
        const nm = parseClass(false);
        if (nm) addDecl(nm);
      } else if (isKw('function') || isAsyncFn()) {
        const info = parseFnDecl(stmtStart, eatKw('async'), true);
        if (info.name && !info.overload) addDecl(info.name);
      } else {
        parseAssignment(true);
        eatSemi();
      }
      return;
    }

    const xf = ns && isTransform && !ambient;
    const hasDec = decStart !== -1 || isPunct('@');
    if (isPunct('@')) parseDecorators();
    if (hasDec || isAbstractClass() || isKw('class')) {
      if (xf) blank(exportStart, exportEnd);
      eatAbstractClass();
      const nm = parseClass(true);
      if (nm) addDecl(nm);
      if (ns && !ambient) {
        ns.inst = true;
        if (xf && nm) replace(prevEnd, prevEnd, ` ${ns.name}.${nm} = ${nm};`);
      }
      return;
    }
    if (isDeclareStart()) {
      if (ns && !ambient) ns.inst = true;
      parseDeclare(stmtStart);
    } else if (isInterfaceStart()) {
      parseInterface(stmtStart);
    } else if (isTypeAliasStart()) {
      parseTypeAlias(stmtStart);
    } else if (isEnumStart()) {
      if (ns && !ambient) ns.inst = true;
      parseEnum(stmtStart, true);
    } else if (isNamespaceStart()) {
      parseNamespace(stmtStart, true);
    } else if (isKw('function') || isAsyncFn()) {
      if (xf) blank(exportStart, exportEnd);
      const info = parseFnDecl(stmtStart, eatKw('async'), false);
      if (info.name && !info.overload) addDecl(info.name);
      if (ns && !ambient) {
        ns.inst = true;
        if (xf && info.name && !info.overload) {
          replace(prevEnd, prevEnd, ` ${ns.name}.${info.name} = ${info.name};`);
        }
      }
    } else if (isKw('const') || isKw('let') || isKw('var')) {
      const isConst = tok.v === 'const';
      if (xf) blank(exportStart, exportEnd);
      const names: string[] = [];
      parseVarStatement(names);
      for (const n of names) addDecl(n);
      if (ns && !ambient) {
        ns.inst = true;
        if (xf && names.length > 0) {
          const tail = [...new Set(names)]
            .map((n) => {
              if (isConst) return `${ns.name}.${n} = ${n};`;
              const p = n === '_' ? '_v' : '_';
              return `Object.defineProperty(${ns.name}, ${JSON.stringify(n)}, { get() { return ${n}; }, set(${p}) { ${n} = ${p}; }, enumerable: true, configurable: true });`;
            })
            .join(' ');
          replace(prevEnd, prevEnd, `${code[prevEnd - 1] === ';' ? '' : ';'} ${tail}`);
        }
      }
    } else {
      unexpected();
    }
  });

  const isDeclareStart = anon((): boolean => {
    if (!isKw('declare')) return false;
    const nx = peek();
    return !nx.lb && nx.k === K_IDENT && !nx.esc && DECLARE_STARTERS.has(nx.v);
  });

  const parseDeclare = anon((stmtStart: number): void => {
    expectKw('declare');
    ambient++;
    const pf = flags;
    flags |= F_TOP;
    if (isKw('global') && tokIsPunct(peek(), '{')) {
      next();
      parseBlock();
    } else if (isKw('module') && peek().k === K_STRING) {
      next();
      next();
      if (isPunct('{')) parseBlock();
      else eatSemi();
    } else {
      parseStatement(true);
    }
    flags = pf;
    ambient--;
    blankStmt(stmtStart);
  });

  const isInterfaceStart = anon((): boolean => {
    if (!isKw('interface')) return false;
    const nx = peek();
    return nx.k === K_IDENT && !nx.lb;
  });

  const parseInterface = anon((stmtStart: number): void => {
    expectKw('interface');
    expectIdent();
    if (isPunct('<')) parseTypeParams(true);
    if (eatKw('extends')) parseHeritageList();
    parseTypeMembersBlock();
    blankStmt(stmtStart);
  });

  const isTypeAliasStart = anon((): boolean => {
    if (!isKw('type')) return false;
    const [n1, n2] = peek2();
    return n1.k === K_IDENT && !n1.lb && (tokIsPunct(n2, '=') || tokIsPunct(n2, '<'));
  });

  const parseTypeAlias = anon((stmtStart: number): void => {
    expectKw('type');
    expectIdent();
    if (isPunct('<')) parseTypeParams(true);
    expectPunct('=');
    parseType(false);
    eatSemi();
    blankStmt(stmtStart);
  });

  const isEnumStart = anon(
    (): boolean => isKw('enum') || (isKw('const') && tokIsKwNoLb(peek(), 'enum')),
  );

  const allocAlias = anon((): string => {
    if (!nsUsed) {
      nsUsed = new Set();
      for (const m of code.matchAll(/__ns_(\d+)(?=_)/g)) {
        const n = Number(m[1]);
        if (Number.isSafeInteger(n)) nsUsed.add(n);
      }
    }
    while (nsUsed.has(nsBase)) nsBase++;
    return `__ns_${nsBase++}_`;
  });

  const wrapIife = anon(
    (
      prefix: string,
      nm: string,
      param: string,
      body: string,
      parent: string | null,
      merged: boolean,
    ): string => {
      const arg = parent
        ? merged
          ? `${parent}.${nm} || (${parent}.${nm} = ${nm})`
          : `${nm} = ${parent}.${nm} || (${parent}.${nm} = {})`
        : `${nm} || (${nm} = {})`;
      return `${merged ? ';' : `${prefix}var ${nm}; `}(function (${param}) {${body}\n})(${arg});`;
    },
  );

  const parseEnum = anon((stmtStart: number, isExport: boolean): void => {
    eatKw('const');
    expectKw('enum');
    const name = expectIdent().v;
    expectPunct('{');
    if (!isTransform && !ambient) throwUnsupStrip('enum');

    const base = ambient ? '' : allocAlias();
    const eVar = `${base}e`;
    const pVar = `${base}p`;
    const sVar = `${base}s`;
    const badBinds = new Set<string>();
    const curBinds = new Set<string>();
    const stmts: string[] = [];
    const priorBinds = ambient ? null : (scopeStack[scopeStack.length - 1].get(name) ?? null);
    const priorUsed = new Set<string>();

    while (!atEnd('}')) {
      let keyExpr: string;
      let bind: string | null = null;
      if (tok.k === K_IDENT) {
        bind = tok.v;
        keyExpr = JSON.stringify(bind);
      } else if (tok.k === K_STRING) {
        keyExpr = tok.v;
        const dec = decodeEnumKey(keyExpr);
        if (dec && isValidIdent(dec)) bind = dec;
      } else {
        unexpected();
        return;
      }
      next();
      let initStr: string | null = null;
      if (eatPunct('=')) {
        const iStart = tok.s;
        const eBase = edits.length;
        const pCtx = enumCtx;
        if (!ambient && (badBinds.size > 0 || (priorBinds && priorBinds.size > 0) || pCtx)) {
          enumCtx = {
            alias: eVar,
            self: name,
            bad: badBinds,
            cur: curBinds,
            prior: priorBinds,
            used: priorUsed,
            parent: pCtx,
          };
        }
        superStack.push(null);
        try {
          parseAssignment(true);
        } finally {
          enumCtx = pCtx;
        }
        superStack.pop();
        if (!ambient) {
          initStr = renderNorm(
            code,
            normalizeEdits(edits.slice(eBase), iStart, prevEnd),
            iStart,
            prevEnd,
          ).trim();
          edits.length = eBase;
        }
      }
      if (!ambient) {
        let lhs = '';
        if (bind && !RESERVED_EXPR.has(bind) && !LITERAL_KWS.has(bind)) {
          curBinds.add(bind);
          if (FORBIDDEN_BIND.has(bind)) badBinds.add(bind);
          else lhs = `var ${bind} = `;
        }
        stmts.push(
          initStr === null
            ? `${lhs}${sVar}(${keyExpr}, 0, 1);`
            : `${lhs}${sVar}(${keyExpr}, ${initStr});`,
        );
      }
      if (!eatPunct(',')) break;
    }
    expectPunct('}');
    if (ambient) return;

    const ns = topNs();
    const preamble = [...priorUsed]
      .map((pb) => `var ${pb} = ${eVar}[${JSON.stringify(pb)}]; `)
      .join('');
    const body = ` var ${name} = ${eVar}, ${pVar} = -1, ${sVar} = (k, v, a) => (${pVar} = a ? (typeof ${pVar} === "number" ? ${pVar} + 1 : void 0) : v, typeof ${pVar} === "number" ? (${eVar}[${eVar}[k] = ${pVar}] = k, ${pVar}) : (${eVar}[k] = ${pVar})); ${preamble}${stmts.join(' ')}`;
    replaceSubtree(
      stmtStart,
      prevEnd,
      wrapIife(
        !ns && isExport ? 'export ' : '',
        name,
        eVar,
        body,
        ns && isExport ? ns.name : null,
        hasDecl(name),
      ),
    );
    const sc = scopeStack[scopeStack.length - 1];
    const prevBinds = sc.get(name);
    if (prevBinds) for (const b of curBinds) prevBinds.add(b);
    else sc.set(name, curBinds);
  });

  const isNamespaceStart = anon((): boolean => {
    if (!isKw('namespace') && !isKw('module')) return false;
    const nx = peek();
    if (nx.k !== K_IDENT || nx.lb) return false;
    return lookahead(() => {
      next();
      next();
      eatDottedIdents();
      return isPunct('{');
    });
  });

  const parseNamespace = anon((stmtStart: number, isExport: boolean): void =>
    nest(() => {
      const isMod = isKw('module');
      next();
      const parts = [expectIdent().v];
      while (eatPunct('.')) parts.push(expectIdent().v);
      if (isMod) throwUnsup('`module` keyword is not supported. Use `namespace` instead.');
      const bodyOpenEnd = tok.e;
      expectPunct('{');
      const aliases = isTransform && !ambient ? parts.map(() => allocAlias()) : parts;
      const ctx: NsContext = { name: aliases[aliases.length - 1], inst: false };
      const pf = flags;
      flags = 0;
      const eBase = edits.length;
      nsStack.push(ctx);
      superStack.push(null);
      scopeStack.push(new Map());
      while (!atEnd('}')) {
        if (isKw('export')) parseExportDecl(-1);
        else if (isInterfaceStart()) parseInterface(tok.s);
        else if (isTypeAliasStart()) parseTypeAlias(tok.s);
        else if (isNamespaceStart()) parseNamespace(tok.s, false);
        else {
          ctx.inst = true;
          parseStatement(true);
        }
      }
      scopeStack.pop();
      superStack.pop();
      nsStack.pop();
      flags = pf;
      const bodyCloseStart = tok.s;
      expectPunct('}');
      if (ambient) return;

      const outer = topNs();
      if (!ctx.inst) {
        blankSubtree(stmtStart, prevEnd, needsBlankSemi());
        return;
      }
      if (outer) outer.inst = true;
      if (!isTransform) throwUnsupStrip('namespace declaration');

      let body = renderNorm(
        code,
        normalizeEdits(edits.slice(eBase), bodyOpenEnd, bodyCloseStart),
        bodyOpenEnd,
        bodyCloseStart,
      );
      edits.length = eBase;
      for (let i = parts.length - 1; i >= 0; i--) {
        const parent = i > 0 ? aliases[i - 1] : outer && isExport ? outer.name : null;
        const prefix = i === 0 && !outer && isExport ? 'export ' : '';
        const wrapped = wrapIife(
          prefix,
          parts[i],
          aliases[i],
          body,
          parent,
          i === 0 && hasDecl(parts[0]),
        );
        body = i > 0 ? ` ${wrapped} ` : wrapped;
      }
      replaceSubtree(stmtStart, prevEnd, body);
      addDecl(parts[0]);
    }),
  );

  const parseFnDecl = anon(
    (
      stmtStart: number,
      isAsync: boolean,
      isDefault: boolean,
    ): { name: string | undefined; overload: boolean } => {
      expectKw('function');
      const isGen = eatPunct('*');
      let name: string | undefined;
      if (tok.k === K_IDENT) {
        name = tok.v;
        next();
      } else if (!isDefault) unexpected();
      parseFnSig();
      if (isPunct('{')) {
        if (ambient) unexpected();
        parseFnBody(isAsync, isGen, null);
        return { name, overload: false };
      }
      eatSemi();
      blankStmt(stmtStart);
      return { name, overload: true };
    },
  );

  const isLetStart = anon((): boolean => {
    if (!isKw('let')) return false;
    const nx = peek();
    return (
      tokIsPunct(nx, '[') ||
      tokIsPunct(nx, '{') ||
      (nx.k === K_IDENT && (nx.esc || !RESERVED_EXPR.has(nx.v)))
    );
  });

  const isUsingStart = anon((afterAwait: boolean, inFor: boolean): boolean =>
    lookahead(() => {
      if (afterAwait && (!eatKw('await') || tok.lb)) return false;
      if (!eatKw('using') || tok.lb || tok.k !== K_IDENT) return false;
      if (!tok.esc && RESERVED_EXPR.has(tok.v)) return false;
      if (inFor && isKw('of')) {
        const nx = peek();
        if (!tokIsKw(nx, 'of') && !tokIsPunct(nx, ':') && !tokIsPunct(nx, '=')) return false;
      }
      next();
      return isPunct(':') || isPunct('=') || (inFor && isKw('of'));
    }),
  );

  const parseVarDecls = anon(
    (
      allowIn: boolean,
      names?: string[],
      isUsing = false,
      reqInit = false,
    ): { count: number; hasInit: boolean; hasType: boolean } => {
      let count = 0;
      let hasInit = false;
      let hasType = false;
      do {
        count++;
        if (isUsing && tok.k !== K_IDENT) unexpected();
        const destruct = isPunct('[') || isPunct('{');
        parseBindingPattern(true, names);
        if (isPunct('!') && !tok.lb) {
          blankTok();
          hasType = true;
        }
        if (stripTypeAnn(false)) hasType = true;
        if (eatPunct('=')) {
          hasInit = true;
          parseAssignment(allowIn);
        } else if (reqInit || (destruct && allowIn && !ambient)) {
          unexpected();
        }
      } while (eatPunct(','));
      return { count, hasInit, hasType };
    },
  );

  const parseVarStatement = anon((names?: string[]): void => {
    let isUsing = false;
    let isConst = false;
    if (eatKw('await')) {
      expectKw('using');
      isUsing = true;
    } else if (eatKw('using')) {
      isUsing = true;
    } else if (isKw('const') || isKw('let') || isKw('var')) {
      isConst = tok.v === 'const';
      next();
    } else unexpected();
    parseVarDecls(true, names, isUsing, !ambient && (isConst || isUsing));
    eatSemi();
  });

  const parseFor = anon((): void => {
    expectKw('for');
    const isAwait = eatKw('await');
    expectPunct('(');
    if (!eatPunct(';')) {
      let isDecl = false;
      let isUsing = false;
      if (isKw('var') || isKw('const') || isLetStart()) {
        isDecl = true;
        next();
      } else if (isUsingStart(false, true)) {
        isDecl = isUsing = true;
        next();
      } else if (isUsingStart(true, true)) {
        isDecl = isUsing = true;
        next();
        next();
      }
      let info: { count: number; hasInit: boolean; hasType: boolean } | null = null;
      if (isDecl) info = parseVarDecls(false, undefined, isUsing);
      else parseExpression(false);
      if (isKw('in') || isKw('of')) {
        const kw = tok.v;
        if (isAwait && kw !== 'of') unexpected();
        if (info) {
          if (info.count !== 1 || info.hasInit) unexpected();
          if (info.hasType) {
            throwInv(
              `The left-hand side of a 'for...${kw}' statement cannot use a type annotation`,
            );
          }
        }
        next();
        if (kw === 'of') parseAssignment(true);
        else parseExpression(true);
        expectPunct(')');
        parseStatement(false);
        return;
      }
      expectPunct(';');
    }
    if (isAwait) unexpected();
    if (!isPunct(';')) parseExpression(true);
    expectPunct(';');
    if (!isPunct(')')) parseExpression(true);
    expectPunct(')');
    parseStatement(false);
  });

  const parseSubStmt = anon((): void => {
    const pf = flags;
    flags &= ~F_TOP;
    parseStatement(false);
    flags = pf;
  });

  const parseStatement = anon((allowDecl: boolean): void =>
    nest(() => {
      const needDecl = anon((): void => {
        if (!allowDecl) unexpected();
      });
      if (eatPunct(';')) return;
      if (isPunct('{')) {
        const pf = flags;
        flags &= ~F_TOP;
        parseBlock();
        flags = pf;
        return;
      }
      if (isPunct('@')) {
        needDecl();
        const ds = tok.s;
        parseDecorators();
        if (isKw('export')) parseExportDecl(ds);
        else {
          eatAbstractClass();
          const nm = parseClass(true);
          if (nm) addDecl(nm);
        }
        return;
      }
      if (tok.k === K_IDENT && !tok.esc) {
        const v = tok.v;
        const st = tok.s;
        if (v === 'export') {
          needDecl();
          parseExportDecl(-1);
          return;
        }
        if (v === 'import') {
          const nx = peek();
          if (!tokIsPunct(nx, '(') && !tokIsPunct(nx, '.')) {
            needDecl();
            parseImportDecl();
            return;
          }
        } else if (v === 'if' || v === 'while') {
          next();
          parseParenExpr();
          parseSubStmt();
          if (v === 'if' && eatKw('else')) parseSubStmt();
          return;
        } else if (v === 'do') {
          next();
          parseSubStmt();
          expectKw('while');
          parseParenExpr();
          eatPunct(';');
          return;
        } else if (v === 'for') {
          const pf = flags;
          flags &= ~F_TOP;
          parseFor();
          flags = pf;
          return;
        } else if (v === 'switch') {
          next();
          parseParenExpr();
          expectPunct('{');
          const pf = flags;
          flags &= ~F_TOP;
          let sawClause = false;
          scopeStack.push(new Map());
          while (!atEnd('}')) {
            if (eatKw('case')) {
              sawClause = true;
              parseExpression(true);
              expectPunct(':');
            } else if (eatKw('default')) {
              sawClause = true;
              expectPunct(':');
            } else if (sawClause) parseStatement(true);
            else unexpected();
          }
          scopeStack.pop();
          flags = pf;
          expectPunct('}');
          return;
        } else if (v === 'try') {
          next();
          const pf = flags;
          flags &= ~F_TOP;
          parseBlock();
          let handled = false;
          if (eatKw('catch')) {
            handled = true;
            if (eatPunct('(')) {
              parseBindingPattern(true);
              stripTypeAnn(false);
              expectPunct(')');
            }
            parseBlock();
          }
          if (eatKw('finally')) {
            handled = true;
            parseBlock();
          }
          if (!handled) unexpected();
          flags = pf;
          return;
        } else if (v === 'with') {
          throwInv("The 'with' statement is not supported.");
        } else if (v === 'return' || v === 'throw') {
          next();
          if (v === 'throw' && (canInsertSemi() || isPunct(';'))) unexpected();
          if (!eatPunct(';') && !canInsertSemi()) {
            parseExpression(true);
            eatSemi();
          }
          return;
        } else if (v === 'break' || v === 'continue') {
          next();
          if (!tok.lb && tok.k === K_IDENT && (tok.esc || !RESERVED_EXPR.has(tok.v))) next();
          eatSemi();
          return;
        } else if (v === 'debugger') {
          next();
          eatSemi();
          return;
        } else if (v === 'declare' && isDeclareStart()) {
          needDecl();
          parseDeclare(st);
          return;
        } else if (v === 'interface' && isInterfaceStart()) {
          needDecl();
          parseInterface(st);
          return;
        } else if (v === 'type' && isTypeAliasStart()) {
          needDecl();
          parseTypeAlias(st);
          return;
        } else if ((v === 'enum' || v === 'const') && isEnumStart()) {
          needDecl();
          parseEnum(st, false);
          return;
        } else if ((v === 'namespace' || v === 'module') && isNamespaceStart()) {
          needDecl();
          parseNamespace(st, false);
          return;
        } else if (v === 'class' || (v === 'abstract' && isAbstractClass())) {
          needDecl();
          eatAbstractClass();
          const nm = parseClass(true);
          if (nm) addDecl(nm);
          return;
        } else if (v === 'function') {
          const info = parseFnDecl(st, false, false);
          if (info.overload) needDecl();
          else if (info.name) addDecl(info.name);
          return;
        } else if (v === 'async' && isAsyncFn()) {
          needDecl();
          next();
          const info = parseFnDecl(st, true, false);
          if (info.name && !info.overload) addDecl(info.name);
          return;
        } else if (
          v === 'var' ||
          v === 'const' ||
          (v === 'let' && isLetStart()) ||
          (v === 'using' && isUsingStart(false, false)) ||
          (v === 'await' && isUsingStart(true, false))
        ) {
          if (v !== 'var') needDecl();
          const names = isTransform && !ambient ? ([] as string[]) : undefined;
          parseVarStatement(names);
          if (names) for (const n of names) addDecl(n);
          return;
        }
      }
      if (tok.k === K_IDENT && !isReservedBinding() && tokIsPunct(peek(), ':')) {
        next();
        next();
        parseStatement(false);
        return;
      }
      parseExpression(true);
      eatSemi();
    }),
  );

  if (code.startsWith('#!')) {
    while (pos < len && !isLt(chAt(pos))) pos++;
  }
  tok = scan(true);
  while (tok.k !== K_EOF) parseStatement(true);
  return edits;
});

// ---- Source map helpers ----

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const encodeVlq = anon((value: number): string => {
  let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    let d = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) d |= 32;
    out += VLQ_CHARS[d];
  } while (vlq > 0);
  return out;
});

const buildSourceMapBase64 = anon(
  (code: string, norm: readonly Replacement[], sourceUrl: string): string => {
    const lines: string[][] = [[]];
    let genCol = 0;
    let pgc = 0;
    let psl = 0;
    let psc = 0;
    let sp = 0;
    let sl = 0;
    let sc = 0;

    const addSeg = anon((off: number): void => {
      while (sp < off) {
        if (code.charCodeAt(sp++) === 10) {
          sl++;
          sc = 0;
        } else sc++;
      }
      const cl = lines[lines.length - 1];
      if (cl.length > 0 && genCol === pgc) return;
      cl.push(`${encodeVlq(genCol - pgc)}A${encodeVlq(sl - psl)}${encodeVlq(sc - psc)}`);
      pgc = genCol;
      psl = sl;
      psc = sc;
    });

    const advance = anon((text: string, base: number, verbatim: boolean): void => {
      if (!text) return;
      addSeg(base);
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) {
          lines.push([]);
          genCol = pgc = 0;
          if (i + 1 < text.length) addSeg(verbatim ? base + i + 1 : base);
        } else genCol++;
      }
    });

    let cur = 0;
    for (const r of norm) {
      if (r.s > cur) advance(code.slice(cur, r.s), cur, true);
      if (r.t === null) advance(code.slice(r.s, r.e), r.s, true);
      else advance(r.t, r.s, false);
      cur = r.e;
    }
    if (cur < code.length) advance(code.slice(cur), cur, true);

    return Buffer.from(
      JSON.stringify({
        version: 3,
        sources: [sourceUrl],
        names: [],
        mappings: lines.map((segs) => segs.join(',')).join(';'),
      }),
    ).toString('base64');
  },
);

export function stripTypeScriptTypes(
  code: unknown,
  options?: unknown,
  emitExperimentalWarning?: () => void,
): string {
  emitExperimentalWarning?.();

  if (typeof code !== 'string') throw invalidArgType('code', 'string', code);

  let opts: Record<string, unknown> = {};
  if (options !== undefined) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw invalidArgType('options', 'object', options);
    }
    opts = options as Record<string, unknown>;
  }

  const mode = opts.mode === undefined ? 'strip' : opts.mode;
  const sourceMap = opts.sourceMap === undefined ? false : opts.sourceMap;
  const sourceUrl = opts.sourceUrl === undefined ? '' : opts.sourceUrl;

  if (mode !== 'strip' && mode !== 'transform') {
    throw invalidArgValue('options.mode', mode, "must be one of: 'strip', 'transform'");
  }
  if (typeof sourceMap !== 'boolean')
    throw invalidArgType('options.sourceMap', 'boolean', sourceMap);
  if (typeof sourceUrl !== 'string') throw invalidArgType('options.sourceUrl', 'string', sourceUrl);
  if (mode === 'strip' && sourceMap) {
    throw invalidArgValue('options.sourceMap', sourceMap, 'must be one of: false, undefined');
  }

  const src = code.charCodeAt(0) === 0xfeff ? code.slice(1) : code;
  let rawEdits: Replacement[];
  try {
    rawEdits = runParse(src, mode);
  } catch (err) {
    if (err instanceof RangeError && /stack/i.test(err.message)) {
      throwInv('Maximum nesting depth exceeded');
    }
    throw err;
  }
  const norm = normalizeEdits(rawEdits, 0, src.length);
  const out = renderNorm(src, norm, 0, src.length);

  if (mode === 'transform' && sourceMap) {
    return `${out}\n\n//# sourceMappingURL=data:application/json;base64,${buildSourceMapBase64(src, norm, sourceUrl)}`;
  }
  return sourceUrl ? `${out}\n\n//# sourceURL=${sourceUrl}` : out;
}
