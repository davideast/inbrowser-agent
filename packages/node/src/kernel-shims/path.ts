// Minimal POSIX path shim scoped strictly to host/kernel code (memfs,
// kernel.ts, and install.ts). Guest processes use vendored Node v24.23.0 path.

function assertString(value: unknown): asserts value is string {
  if (typeof value !== 'string') {
    throw new TypeError(`Path must be a string. Received ${String(value)}`);
  }
}

function normalizeParts(input: string, allowAboveRoot: boolean): string {
  let out = '';
  let lastSegLen = 0;
  let lastSlash = -1;
  let dots = 0;
  for (let i = 0; i <= input.length; i++) {
    const code = i < input.length ? input.charCodeAt(i) : 47;
    if (code === 47 /* '/' */) {
      if (lastSlash === i - 1 || dots === 1) {
        // Skip redundant slash or single-dot segment.
      } else if (lastSlash !== i - 1 && dots === 2) {
        if (
          out.length < 2 ||
          lastSegLen !== 2 ||
          out.charCodeAt(out.length - 1) !== 46 ||
          out.charCodeAt(out.length - 2) !== 46
        ) {
          if (out.length > 2) {
            const sepIdx = out.lastIndexOf('/');
            if (sepIdx !== out.length - 1) {
              if (sepIdx === -1) {
                out = '';
                lastSegLen = 0;
              } else {
                out = out.slice(0, sepIdx);
                lastSegLen = out.length - 1 - out.lastIndexOf('/');
              }
              lastSlash = i;
              dots = 0;
              continue;
            }
          } else if (out.length === 2 || out.length === 1) {
            out = '';
            lastSegLen = 0;
            lastSlash = i;
            dots = 0;
            continue;
          }
        }
        if (allowAboveRoot) {
          out = out.length > 0 ? `${out}/..` : '..';
          lastSegLen = 2;
        }
      } else {
        const seg = input.slice(lastSlash + 1, i);
        out = out.length > 0 ? `${out}/${seg}` : seg;
        lastSegLen = i - lastSlash - 1;
      }
      lastSlash = i;
      dots = 0;
    } else if (code === 46 /* '.' */ && dots !== -1) {
      dots++;
    } else {
      dots = -1;
    }
  }
  return out;
}

export const sep = '/';
export const delimiter = ':';

export function isAbsolute(p: string): boolean {
  assertString(p);
  return p.length > 0 && p.charCodeAt(0) === 47;
}

export function normalize(p: string): string {
  assertString(p);
  if (p.length === 0) return '.';
  const abs = p.charCodeAt(0) === 47;
  const trailing = p.charCodeAt(p.length - 1) === 47;
  let value = normalizeParts(p, !abs);
  if (value.length === 0 && !abs) value = '.';
  if (value.length > 0 && trailing) value += '/';
  return abs ? `/${value}` : value;
}

export function join(...parts: string[]): string {
  if (parts.length === 0) return '.';
  let joined: string | undefined;
  for (const part of parts) {
    assertString(part);
    if (part.length > 0) {
      joined = joined === undefined ? part : `${joined}/${part}`;
    }
  }
  return joined === undefined ? '.' : normalize(joined);
}

export function resolve(...parts: string[]): string {
  let resolved = '';
  let resolvedAbs = false;
  for (let i = parts.length - 1; i >= -1 && !resolvedAbs; i--) {
    const part = i >= 0 ? parts[i] : '/';
    assertString(part);
    if (part.length === 0) continue;
    resolved = `${part}/${resolved}`;
    resolvedAbs = part.charCodeAt(0) === 47;
  }
  resolved = normalizeParts(resolved, !resolvedAbs);
  if (resolvedAbs) return resolved.length > 0 ? `/${resolved}` : '/';
  return resolved.length > 0 ? resolved : '.';
}

export function dirname(p: string): string {
  assertString(p);
  if (p.length === 0) return '.';
  const hasRoot = p.charCodeAt(0) === 47;
  let end = -1;
  let matchedSlash = true;
  for (let i = p.length - 1; i >= 1; i--) {
    if (p.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) return hasRoot ? '/' : '.';
  if (hasRoot && end === 1) return '//';
  return p.slice(0, end);
}

export function basename(p: string, ext?: string): string {
  if (ext !== undefined) assertString(ext);
  assertString(p);
  let start = 0;
  let end = -1;
  let matchedSlash = true;
  for (let i = p.length - 1; i >= 0; i--) {
    if (p.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        start = i + 1;
        break;
      }
    } else if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
  }
  if (end === -1) return '';
  const base = p.slice(start, end);
  if (ext && ext.length > 0 && ext.length < base.length && base.endsWith(ext)) {
    return base.slice(0, base.length - ext.length);
  }
  return base;
}

export function extname(p: string): string {
  assertString(p);
  let startDot = -1;
  let startPart = 0;
  let end = -1;
  let matchedSlash = true;
  let preDotState = 0;
  for (let i = p.length - 1; i >= 0; i--) {
    const code = p.charCodeAt(i);
    if (code === 47) {
      if (!matchedSlash) {
        startPart = i + 1;
        break;
      }
      continue;
    }
    if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
    if (code === 46) {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (
    startDot === -1 ||
    end === -1 ||
    preDotState === 0 ||
    (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)
  ) {
    return '';
  }
  return p.slice(startDot, end);
}

export function relative(from: string, to: string): string {
  assertString(from);
  assertString(to);
  if (from === to) return '';
  const f = resolve(from);
  const t = resolve(to);
  if (f === t) return '';
  const fParts = f === '/' ? [] : f.slice(1).split('/');
  const tParts = t === '/' ? [] : t.slice(1).split('/');
  const len = Math.min(fParts.length, tParts.length);
  let common = 0;
  while (common < len && fParts[common] === tParts[common]) common++;
  const up: string[] = [];
  for (let i = common; i < fParts.length; i++) up.push('..');
  for (let i = common; i < tParts.length; i++) {
    const seg = tParts[i];
    if (seg !== undefined) up.push(seg);
  }
  return up.join('/');
}

export interface PosixPathShim {
  sep: string;
  delimiter: string;
  isAbsolute: typeof isAbsolute;
  normalize: typeof normalize;
  join: typeof join;
  resolve: typeof resolve;
  dirname: typeof dirname;
  basename: typeof basename;
  extname: typeof extname;
  relative: typeof relative;
  posix: PosixPathShim;
}

const pathShim = {
  sep,
  delimiter,
  isAbsolute,
  normalize,
  join,
  resolve,
  dirname,
  basename,
  extname,
  relative,
} as PosixPathShim;
pathShim.posix = pathShim;

export const posix: PosixPathShim = pathShim;
export default pathShim;
