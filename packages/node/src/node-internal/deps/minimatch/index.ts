// Browser-safe `internal/deps/minimatch/index` bridge for `path.matchesGlob`.
// Reuses `braceExpand`, `compileSegment` and `GLOBSTAR` from `src/glob-match.ts`
// with platform-aware separator/UNC/drive-letter rules matching Node.js.
// Retained/adapted under the Node.js MIT license (vendor/node-v22.18.0/LICENSE).

import { GLOBSTAR, type Segment, braceExpand, compileSegment } from '../../../glob-match';

export interface MinimatchOptions {
  nocase?: boolean;
  windowsPathsNoEscape?: boolean;
  nonegate?: boolean;
  nocomment?: boolean;
  optimizationLevel?: number;
  platform?: 'win32' | 'posix';
  nocaseMagicOnly?: boolean;
}

const DRIVE_LETTER_RE = /^[a-zA-Z]:$/;
const UNC_PREFIX_RE = /^\/\/[^/]+\/[^/]+/;
const MAX_EXPANSIONS = 65536;
const MAX_EXPAND_CHARS = 1024 * 1024;

function slashSplit(text: string, convertBackslash: boolean, win32Unc: boolean): string[] {
  const norm = convertBackslash ? text.replaceAll('\\', '/') : text;
  if (norm === '') return [''];
  if (win32Unc && UNC_PREFIX_RE.test(norm)) {
    return ['', '', ...norm.replace(/^\/+/, '').split(/\/+/)];
  }
  return norm.split(/\/+/);
}

function optimizeParts(parts: string[][], isWin32: boolean, enforceCap = true): string[][] {
  let totalWeight = 0;
  for (const segments of parts) {
    for (const seg of segments) totalWeight += seg.length + 1;
    if (enforceCap && totalWeight > MAX_EXPAND_CHARS)
      throw new RangeError('glob pattern expansion exceeds limit');
  }
  let changed: boolean;
  let passes = 0;
  do {
    if (++passes > 1024 || parts.length > MAX_EXPANSIONS)
      throw new RangeError('glob pattern expansion exceeds limit');
    changed = false;
    for (const segments of parts) {
      const uncHead =
        isWin32 && segments.length >= 4 && segments[0] === '' && segments[1] === '' ? 4 : 0;
      let globstar = Math.max(-1, uncHead - 1);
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
        ) {
          continue;
        }
        if (parts.length >= MAX_EXPANSIONS)
          throw new RangeError('glob pattern expansion exceeds limit');
        for (const seg of segments) totalWeight += seg.length + 1;
        if (totalWeight > MAX_EXPAND_CHARS)
          throw new RangeError('glob pattern expansion exceeds limit');
        changed = true;
        segments.splice(globstar, 1);
        const other = segments.slice(0);
        other[globstar] = '**';
        parts.push(other);
        globstar--;
      }
      const startIdx = Math.max(1, uncHead);
      for (let index = startIdx; index < segments.length - 1; index++) {
        const segment = segments[index];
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
      let dots = Math.max(0, uncHead);
      while ((dots = segments.indexOf('..', dots + 1)) !== -1) {
        if (dots <= uncHead) continue;
        const before = segments[dots - 1];
        if (
          before &&
          before !== '.' &&
          before !== '..' &&
          before !== '**' &&
          !(isWin32 && dots === 1 && DRIVE_LETTER_RE.test(before))
        ) {
          changed = true;
          const needDot = dots === 1 && segments[dots + 1] === '**';
          segments.splice(dots - 1, 2, ...(needDot ? ['.'] : []));
          if (segments.length === 0) segments.push('');
          dots -= 2;
        }
      }
    }
  } while (changed);

  const seen = new Set<string>();
  return parts.filter((segments) => {
    const key = JSON.stringify(segments);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function matchOne(
  file: readonly string[],
  pattern: readonly Segment[],
  isWin32: boolean,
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
        for (; fileIndex < file.length; fileIndex++) {
          const item = file[fileIndex];
          if (item === '.' || item === '..' || item.startsWith('.')) return false;
        }
        return true;
      }
      while (swallow < file.length) {
        const key = swallow * stride + next;
        if (!failed.has(key)) {
          if (matchOne(file, pattern, isWin32, swallow, next, failed)) return true;
          failed.add(key);
        }
        const swallowed = file[swallow];
        if (swallowed === '.' || swallowed === '..' || swallowed.startsWith('.')) break;
        swallow++;
      }
      return false;
    }
    let hit: boolean;
    if (typeof segment === 'string') {
      if (
        fileIndex === 0 &&
        patternIndex === 0 &&
        isWin32 &&
        DRIVE_LETTER_RE.test(segment) &&
        DRIVE_LETTER_RE.test(name)
      ) {
        hit = segment.toLowerCase() === name.toLowerCase();
      } else {
        hit = name === segment;
      }
    } else {
      hit = segment.test(name);
    }
    if (!hit) return false;
  }
  if (fileIndex === file.length && patternIndex === pattern.length) return true;
  if (patternIndex === pattern.length) {
    return fileIndex === file.length - 1 && file[fileIndex] === '';
  }
  return false;
}

export function minimatch(file: string, pattern: string, options?: MinimatchOptions): boolean {
  if (typeof pattern !== 'string') throw new TypeError('invalid pattern');
  if (pattern.length > 1024 * 64) throw new TypeError('pattern is too long');
  if (pattern === '') return file === '';

  const isWin32 = options?.platform === 'win32';
  const windowsPathsNoEscape = options?.windowsPathsNoEscape !== false;
  const patternText = windowsPathsNoEscape ? pattern.replaceAll('\\', '/') : pattern;
  if (patternText === '') return false;

  const rawExpansions = [...new Set(braceExpand(patternText))].map((expansion) =>
    slashSplit(expansion, false, isWin32),
  );
  let compiledChars = 0;
  const compiledSets = optimizeParts(rawExpansions, isWin32).map((segments) =>
    segments.map((seg) => {
      const compiled = compileSegment(seg);
      if (compiled instanceof RegExp) {
        compiledChars += compiled.source.length;
        if (compiledChars > MAX_EXPAND_CHARS * 2)
          throw new RangeError('glob pattern is too complex');
      }
      return compiled;
    }),
  );

  const fileSegments = optimizeParts([slashSplit(file, isWin32, isWin32)], isWin32, false)[0] ?? [
    '',
  ];
  return compiledSets.some((set) => matchOne(fileSegments, set, isWin32, 0, 0, new Set<number>()));
}

export default { minimatch };
