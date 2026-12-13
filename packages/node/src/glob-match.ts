// The glob pattern engine behind fs.glob, fs.globSync and fs.promises.glob.
//
// Node delegates matching to minimatch (internal/deps/minimatch) with
// { nocase: false on Linux, windowsPathsNoEscape: true, nonegate: true,
//   nocomment: true, optimizationLevel: 2, nocaseMagicOnly: true } and consumes the
// parsed form: `set` (per brace expansion, one entry per path segment: a literal
// string, a RegExp for a segment with wildcards, or GLOBSTAR) and `globParts` (the
// matching source segments). minimatch is not a runtime dependency of this project
// and none was added, so this is an independent implementation of the subset of its
// behavior that Node's glob uses: brace expansion (lists, numeric and alphabetic
// sequences), `*`, `?`, `**`, bracket classes with POSIX names, extglobs
// (`?(`, `*(`, `+(`, `@(`, `!(`) and the path preprocessing of optimization level 2.
// Matching is case-sensitive, as on Linux. Dot files are not matched by a leading
// wildcard (`*`, `?`, `[...]`, `!(`), but explicit leading dots (including inside
// `@`/`?`/`*`/`+` alternatives or single-char `[.]`) do match. Backslash is a path
// separator, never an escape.
//
// Pure module: no filesystem, no globals.

/** The `**` segment. */
export const GLOBSTAR = Symbol('globstar **');

export type Segment = string | RegExp | typeof GLOBSTAR;

const MAX_EXPANSIONS = 65536;
const MAX_REGEX_SOURCE = 262144;

function tooComplex(message: string): never {
  throw new RangeError(message);
}

// ---- Brace expansion (bash rules, as brace-expansion implements them) -----------

interface Balanced {
  pre: string;
  body: string;
  post: string;
}

/** The first `{...}` pair with matching nesting; an unmatched `{` is skipped. */
function balanced(source: string): Balanced | undefined {
  for (let open = source.indexOf('{'); open >= 0; open = source.indexOf('{', open + 1)) {
    let depth = 0;
    for (let index = open; index < source.length; index++) {
      if (source[index] === '{') depth++;
      else if (source[index] === '}' && --depth === 0)
        return {
          pre: source.slice(0, open),
          body: source.slice(open + 1, index),
          post: source.slice(index + 1),
        };
    }
  }
  return undefined;
}

function commaParts(source: string): string[] {
  if (!source) return [''];
  const match = balanced(source);
  if (!match) return source.split(',');
  const parts = match.pre.split(',');
  parts[parts.length - 1] += '{' + match.body + '}';
  const rest = commaParts(match.post);
  if (match.post.length) {
    parts[parts.length - 1] += rest.shift();
    parts.push(...rest);
  }
  return parts;
}

const embrace = (text: string) => '{' + text + '}';
const numeric = (text: string) => {
  const value = Number.parseInt(text, 10);
  return Number(text) === value ? value : text.charCodeAt(0);
};
const padded = (text: string) => /^-?0\d/.test(text);

// Equivalent to /,(?!,).*\}/ without regex backtracking.
function hasOuterCommaClose(post: string): boolean {
  const lastClose = post.lastIndexOf('}');
  if (lastClose <= 0) return false;
  for (let i = 0; i < lastClose; i++) {
    if (post.charCodeAt(i) === 44 && post.charCodeAt(i + 1) !== 44) return true;
  }
  return false;
}

function expand(source: string, top: boolean, depth: number): string[] {
  if (depth > 256) tooComplex('brace expansion nesting exceeds limit');
  const match = balanced(source);
  if (!match || match.pre.endsWith('$')) return [source];
  const numericSequence = /^-?\d+\.\.-?\d+(?:\.\.-?\d+)?$/.test(match.body);
  const alphaSequence = /^[a-zA-Z]\.\.[a-zA-Z](?:\.\.-?\d+)?$/.test(match.body);
  const sequence = numericSequence || alphaSequence;
  const options = match.body.includes(',');
  if (!sequence && !options) {
    // {a},b}
    if (hasOuterCommaClose(match.post))
      return expand(match.pre + '{' + match.body + '\u0000' + match.post, false, depth + 1).map(
        (text) => text.replaceAll('\u0000', '}'),
      );
    return [source];
  }
  let parts: string[];
  if (sequence) parts = match.body.split('..');
  else {
    parts = commaParts(match.body);
    if (parts.length === 1) {
      // x{{a,b}}y ==> x{a}y x{b}y
      parts = expand(parts[0], false, depth + 1).map(embrace);
      if (parts.length === 1) {
        const post = match.post.length ? expand(match.post, false, depth + 1) : [''];
        return post.map((tail) => match.pre + parts[0] + tail);
      }
    }
  }
  const post = match.post.length ? expand(match.post, false, depth + 1) : [''];
  let items: string[];
  if (sequence) {
    const start = numericSequence ? Number.parseInt(parts[0], 10) : parts[0].charCodeAt(0);
    const end = numericSequence ? Number.parseInt(parts[1], 10) : parts[1].charCodeAt(0);
    const rawStep = parts.length === 3 ? Math.abs(numeric(parts[2])) : 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      !Number.isSafeInteger(rawStep)
    ) {
      tooComplex('brace expansion sequence out of range');
    }
    const width = Math.max(parts[0].length, parts[1].length);
    const absStep = rawStep || 1;
    const count = Math.floor(Math.abs(end - start) / absStep) + 1;
    if (count > MAX_EXPANSIONS || count * post.length > MAX_EXPANSIONS) {
      tooComplex('brace expansion exceeds limit');
    }
    const reverse = end < start;
    const step = reverse ? -absStep : absStep;
    const pad = parts.some(padded);
    items = [];
    for (let value = start; reverse ? value >= end : value <= end; value += step) {
      let text: string;
      if (alphaSequence) {
        text = String.fromCharCode(value);
        if (text === '\\') text = '';
      } else {
        text = String(value);
        if (pad) {
          const need = width - text.length;
          if (need > 0) {
            const zeros = '0'.repeat(need);
            text = value < 0 ? '-' + zeros + text.slice(1) : zeros + text;
          }
        }
      }
      items.push(text);
    }
  } else {
    items = [];
    for (const part of parts) {
      const sub = expand(part, false, depth + 1);
      if (items.length + sub.length > MAX_EXPANSIONS) tooComplex('brace expansion exceeds limit');
      for (const entry of sub) items.push(entry);
    }
    if (items.length * post.length > MAX_EXPANSIONS) tooComplex('brace expansion exceeds limit');
  }
  const expansions: string[] = [];
  for (const item of items)
    for (const tail of post) {
      const expansion = match.pre + item + tail;
      if (!top || sequence || expansion) expansions.push(expansion);
    }
  return expansions;
}

/** minimatch's braceExpand: a leading `{}` is kept literally, as bash does. */
export function braceExpand(pattern: string): string[] {
  if (!/\{[^{}]*\}/.test(pattern)) return [pattern];
  if (!pattern) return [];
  if (pattern.startsWith('{}'))
    return expand('\u0001' + pattern.slice(2), true, 0).map((text) =>
      text.replaceAll('\u0001', '{}'),
    );
  return expand(pattern, true, 0);
}

// ---- One path segment -------------------------------------------------------

const escapeRegExp = (text: string) => text.replace(/[-[\]{}()*+?.,\\^$|#\s/]/g, '\\$&');

const POSIX_CLASSES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    alnum: '0-9A-Za-z',
    alpha: 'A-Za-z',
    ascii: '\\x00-\\x7f',
    blank: ' \\t',
    cntrl: '\\x00-\\x1f\\x7f',
    digit: '0-9',
    graph: '\\x21-\\x7e',
    lower: 'a-z',
    print: '\\x20-\\x7e',
    punct: '!-/:-@\\[-`{-~',
    space: ' \\t\\r\\n\\v\\f',
    upper: 'A-Z',
    word: '\\w',
    xdigit: 'A-Fa-f0-9',
  }),
);

type Token =
  | { kind: 'literal'; text: string }
  | { kind: 'star' }
  | { kind: 'any' }
  | { kind: 'class'; source: string }
  | { kind: 'never' }
  | { kind: 'ext'; type: string; alternatives: Token[][] };

type ParsedBracket =
  | { kind: 'literal'; text: string; end: number }
  | { kind: 'class'; source: string; end: number }
  | { kind: 'never'; end: number };

/** A bracket expression starting at `index`; undefined when it is not closed. */
function parseBracket(text: string, index: number): ParsedBracket | undefined {
  let position = index + 1;
  let negate = false;
  if (text[position] === '!' || text[position] === '^') {
    negate = true;
    position++;
  }
  let body = '';
  let first = true;
  let itemCount = 0;
  let singleChar: string | undefined;
  while (position < text.length) {
    const char = text[position];
    if (char === ']' && !first) {
      // Empty body comes from dropped reversed ranges; unsatisfiable even when negated.
      if (body === '') return { kind: 'never', end: position + 1 };
      if (!negate && itemCount === 1 && singleChar !== undefined)
        return { kind: 'literal', text: singleChar, end: position + 1 };
      return { kind: 'class', source: `[${negate ? '^' : ''}${body}]`, end: position + 1 };
    }
    first = false;
    if (char === '[' && text[position + 1] === ':') {
      const close = text.indexOf(':]', position + 2);
      const name = close > 0 ? text.slice(position + 2, close) : '';
      if (close > 0 && Object.hasOwn(POSIX_CLASSES, name)) {
        body += POSIX_CLASSES[name];
        itemCount += 2;
        singleChar = undefined;
        position = close + 2;
        continue;
      }
    }
    // A range a-z; a reversed range contributes nothing to the class.
    if (text[position + 1] === '-' && position + 2 < text.length && text[position + 2] !== ']') {
      const from = char;
      const to = text[position + 2];
      if (from <= to) {
        if (from === to) {
          body += escapeRegExp(from);
          itemCount += 1;
          singleChar = itemCount === 1 ? from : undefined;
        } else {
          body += `${escapeRegExp(from)}-${escapeRegExp(to)}`;
          itemCount += 2;
          singleChar = undefined;
        }
      }
      position += 3;
      continue;
    }
    body += escapeRegExp(char);
    itemCount += 1;
    singleChar = itemCount === 1 ? char : undefined;
    position++;
  }
  return undefined;
}

const isExtPrefix = (char: string) =>
  char === '?' || char === '*' || char === '+' || char === '@' || char === '!';

/** Bracket-aware scan for the `)` closing an extglob opened at `openParen`. Bare `(` is literal. */
function findExtClose(text: string, openParen: number): number {
  let depth = 1;
  for (let i = openParen + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[') {
      const parsed = parseBracket(text, i);
      if (parsed) {
        i = parsed.end - 1;
        continue;
      }
    }
    if (isExtPrefix(ch) && text[i + 1] === '(') {
      depth++;
      i++;
    } else if (ch === ')') {
      if (--depth === 0) return i;
    }
  }
  return -1;
}

function splitExtAlternatives(text: string, start: number, end: number): string[] {
  const alternatives: string[] = [];
  let depth = 0;
  let from = start;
  for (let i = start; i < end; i++) {
    const ch = text[i];
    if (ch === '[') {
      const parsed = parseBracket(text, i);
      if (parsed && parsed.end <= end) {
        i = parsed.end - 1;
        continue;
      }
    }
    if (isExtPrefix(ch) && i + 1 < end && text[i + 1] === '(') {
      depth++;
      i++;
    } else if (ch === ')' && depth > 0) {
      depth--;
    } else if (ch === '|' && depth === 0) {
      alternatives.push(text.slice(from, i));
      from = i + 1;
    }
  }
  alternatives.push(text.slice(from, end));
  return alternatives;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const literal = (str: string) => {
    const last = tokens[tokens.length - 1];
    if (last?.kind === 'literal') last.text += str;
    else tokens.push({ kind: 'literal', text: str });
  };
  let noExt = false;
  for (let index = 0; index < text.length; ) {
    const char = text[index];
    if (!noExt && isExtPrefix(char) && text[index + 1] === '(') {
      const close = findExtClose(text, index + 1);
      if (close > 0) {
        const alts = splitExtAlternatives(text, index + 2, close);
        tokens.push({ kind: 'ext', type: char, alternatives: alts.map(tokenize) });
        index = close + 1;
        continue;
      }
      // Unclosed opener: minimatch unwraps this and any nested extglobs in the remainder.
      noExt = true;
    }
    if (char === '*') {
      while (text[index + 1] === '*' && (noExt || text[index + 2] !== '(')) index++;
      tokens.push({ kind: 'star' });
      index++;
    } else if (char === '?') {
      tokens.push({ kind: 'any' });
      index++;
    } else if (char === '[') {
      const parsed = parseBracket(text, index);
      if (parsed) {
        if (parsed.kind === 'literal') literal(parsed.text);
        else if (parsed.kind === 'never') tokens.push({ kind: 'never' });
        else tokens.push({ kind: 'class', source: parsed.source });
        index = parsed.end;
      } else {
        literal(char);
        index++;
      }
    } else {
      literal(char);
      index++;
    }
  }
  return tokens;
}

const DOT_GUARD = '(?!\\.)';
const DOTDOT_GUARD = '(?!\\.\\.?$)';

function hasDirectWildcard(tokens: readonly Token[]): boolean {
  return tokens.some(
    (token) =>
      token.kind === 'star' ||
      token.kind === 'any' ||
      token.kind === 'class' ||
      (token.kind === 'ext' && token.type === '!'),
  );
}

interface CompileBudget {
  calls: number;
}

/** Regular expression source for tokens; `tail` carries enclosing suffix for nested `!(...)`. */
function toSource(
  tokens: readonly Token[],
  atStart: boolean,
  atEnd: boolean,
  tail: readonly Token[],
  forcePlusStar: boolean,
  budget: CompileBudget,
): string {
  if (++budget.calls > 8192) tooComplex('glob pattern is too complex');
  const first = tokens[0];
  let out =
    atStart && first?.kind === 'literal' && first.text.startsWith('.') && hasDirectWildcard(tokens)
      ? DOTDOT_GUARD
      : '';
  for (let index = 0; index < tokens.length; index++) {
    let token = tokens[index];
    // Simplify !(!(x)) -> @(x) so inner explicit dots are not hidden by negated dot guards.
    if (
      token.kind === 'ext' &&
      token.type === '!' &&
      token.alternatives.length === 1 &&
      token.alternatives[0].length === 1
    ) {
      const inner = token.alternatives[0][0];
      if (inner.kind === 'ext' && inner.type === '!') {
        token = { kind: 'ext', type: '@', alternatives: inner.alternatives };
      }
    }
    const tokenAtStart = atStart && index === 0;
    const dotGuard = tokenAtStart ? DOT_GUARD : '';
    switch (token.kind) {
      case 'literal':
        out += escapeRegExp(token.text);
        break;
      case 'star': {
        const lone =
          tokens.length === 1 && (forcePlusStar || (atStart && atEnd && tail.length === 0));
        out += dotGuard + (lone ? '[^/]+?' : '[^/]*?');
        break;
      }
      case 'any':
        out += dotGuard + '[^/]';
        break;
      case 'class':
        out += dotGuard + token.source;
        break;
      case 'never':
        out += '(?!)';
        break;
      case 'ext': {
        const combinedTail =
          index + 1 < tokens.length ? [...tokens.slice(index + 1), ...tail] : tail;
        const extAtEnd = atEnd && combinedTail.length === 0;
        if (token.type === '!') {
          const tailSrc =
            combinedTail.length === 0
              ? ''
              : toSource(combinedTail, false, true, [], combinedTail.length === 1, budget);
          const negBody = token.alternatives
            .map(
              (alt) =>
                `${toSource(alt, tokenAtStart, combinedTail.length === 0, [], false, budget)}${tailSrc}$`,
            )
            .join('|');
          out += `(?:(?!(?:${negBody}))${dotGuard}[^/]*?)`;
        } else {
          const bodyStart = token.alternatives
            .map((alt) => toSource(alt, tokenAtStart, extAtEnd, combinedTail, false, budget))
            .join('|');
          if (token.type === '@') {
            out += `(?:${bodyStart})`;
          } else if (token.type === '?') {
            out += `(?:${bodyStart})?`;
          } else {
            const bodyRest = tokenAtStart
              ? token.alternatives
                  .map((alt) => toSource(alt, false, extAtEnd, combinedTail, false, budget))
                  .join('|')
              : bodyStart;
            if (bodyRest === bodyStart) {
              out += `(?:${bodyStart})${token.type}`;
            } else if (token.type === '+') {
              out += `(?:(?:${bodyStart})(?:${bodyRest})*?)`;
            } else {
              out += `(?:(?:${bodyStart})(?:${bodyRest})*?)?`;
            }
          }
        }
        break;
      }
    }
    if (out.length > MAX_REGEX_SOURCE) tooComplex('glob pattern is too complex');
  }
  return out;
}

/**
 * One segment: GLOBSTAR for `**`, a string when it has no wildcard (matched exactly),
 * or a RegExp.
 */
export function compileSegment(text: string): Segment {
  if (text === '**') return GLOBSTAR;
  if (text === '') return '';
  const tokens = tokenize(text);
  if (tokens.every((token) => token.kind === 'literal'))
    return tokens.map((token) => (token.kind === 'literal' ? token.text : '')).join('');
  if (tokens.some((token) => token.kind === 'never')) return /^$.$/;
  const expression = toSource(tokens, true, true, [], false, { calls: 0 });
  // Invariant: the source is built only from escaped literals and the fixed forms above.
  return new RegExp(`^${expression}$`);
}

// ---- Whole patterns ---------------------------------------------------------

// Optimization level 2 (minimatch firstPhasePreProcess): fold repeated globstars, drop
// `.` and empty middle segments, and resolve `<segment>/..` away.
function optimize(parts: string[][]): string[][] {
  let changed: boolean;
  let passes = 0;
  do {
    if (++passes > 1024 || parts.length > MAX_EXPANSIONS)
      tooComplex('glob pattern expansion exceeds limit');
    changed = false;
    for (const segments of parts) {
      let globstar = -1;
      while ((globstar = segments.indexOf('**', globstar + 1)) !== -1) {
        let last = globstar;
        while (segments[last + 1] === '**') last++;
        if (last > globstar) segments.splice(globstar + 1, last - globstar);
        const next = segments[globstar + 1];
        const first = segments[globstar + 2];
        const second = segments[globstar + 3];
        if (next !== '..') continue;
        if (
          !first ||
          first === '.' ||
          first === '..' ||
          !second ||
          second === '.' ||
          second === '..'
        )
          continue;
        if (parts.length >= MAX_EXPANSIONS) tooComplex('glob pattern expansion exceeds limit');
        changed = true;
        segments.splice(globstar, 1);
        const other = segments.slice(0);
        other[globstar] = '**';
        parts.push(other);
        globstar--;
      }
      for (let index = 1; index < segments.length - 1; index++) {
        const segment = segments[index];
        // A leading `//` is kept.
        if (index === 1 && segment === '' && segments[0] === '') continue;
        if (segment === '.' || segment === '') {
          changed = true;
          segments.splice(index, 1);
          index--;
        }
      }
      if (
        segments[0] === '.' &&
        segments.length === 2 &&
        (segments[1] === '.' || segments[1] === '')
      ) {
        changed = true;
        segments.pop();
      }
      let dots = 0;
      while ((dots = segments.indexOf('..', dots + 1)) !== -1) {
        const before = segments[dots - 1];
        if (before && before !== '.' && before !== '..' && before !== '**') {
          changed = true;
          const needDot = dots === 1 && segments[dots + 1] === '**';
          segments.splice(dots - 1, 2, ...(needDot ? ['.'] : []));
          if (segments.length === 0) segments.push('');
          dots -= 2;
        }
      }
    }
  } while (changed);
  // Identical alternatives collapse.
  const seen = new Set<string>();
  return parts.filter((segments) => {
    const key = JSON.stringify(segments);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export class Matcher {
  /** The parsed segments of every brace expansion. */
  readonly set: Segment[][];
  /** The source segments of the same expansions, for cache keys. */
  readonly globParts: string[][];

  constructor(pattern: string) {
    if (typeof pattern !== 'string') throw new TypeError('invalid pattern');
    if (pattern.length > 1024 * 64) throw new TypeError('pattern is too long');
    // windowsPathsNoEscape: a backslash is a path separator on every platform.
    const text = pattern.replace(/\\/g, '/');
    // Empty patterns match nothing.
    if (!text) {
      this.set = [];
      this.globParts = [];
      return;
    }
    const split = [...new Set(braceExpand(text))].map((expansion) => expansion.split(/\/+/));
    this.globParts = optimize(split);
    this.set = this.globParts.map((segments) => segments.map(compileSegment));
  }

  /** Whether `file` (a slash-separated path) matches any expansion. */
  match(file: string): boolean {
    if (file === '/') return false;
    const names = file.split(/\/+/);
    return this.set.some((pattern) => matchOne(names, pattern, 0, 0, new Set<number>()));
  }
}

function matchOne(
  file: readonly string[],
  pattern: readonly Segment[],
  fi: number,
  pi: number,
  failed: Set<number>,
): boolean {
  let fileIndex = fi;
  let patternIndex = pi;
  const stride = pattern.length + 1;
  for (; fileIndex < file.length && patternIndex < pattern.length; fileIndex++, patternIndex++) {
    const segment = pattern[patternIndex];
    const name = file[fileIndex];
    if (segment === GLOBSTAR) {
      let swallow = fileIndex;
      const next = patternIndex + 1;
      if (next === pattern.length) {
        // A trailing ** swallows everything that is not a dot file.
        for (; fileIndex < file.length; fileIndex++)
          if (
            file[fileIndex] === '.' ||
            file[fileIndex] === '..' ||
            file[fileIndex].startsWith('.')
          )
            return false;
        return true;
      }
      while (swallow < file.length) {
        const key = swallow * stride + next;
        if (!failed.has(key)) {
          if (matchOne(file, pattern, swallow, next, failed)) return true;
          failed.add(key);
        }
        const swallowed = file[swallow];
        // Neither . nor .. nor a dot file can be swallowed by **.
        if (swallowed === '.' || swallowed === '..' || swallowed.startsWith('.')) break;
        swallow++;
      }
      return false;
    }
    const hit = typeof segment === 'string' ? name === segment : segment.test(name);
    if (!hit) return false;
  }
  if (fileIndex === file.length && patternIndex === pattern.length) return true;
  // The pattern ran out first: only a trailing empty name (a trailing slash) is left.
  if (patternIndex === pattern.length)
    return fileIndex === file.length - 1 && file[fileIndex] === '';
  return false;
}
