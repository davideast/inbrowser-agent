import { Buffer } from 'buffer';
import path from 'path-browserify';
import { invalidArgType, invalidArgValue, nodeError } from './node-errors';
import { domainToASCII, domainToUnicode } from './url-domain';

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

function invalidUrl(input: string, base?: string): TypeError {
  const err = nodeError(TypeError, 'ERR_INVALID_URL', 'Invalid URL');
  Object.assign(err, base === undefined ? { input } : { input, base });
  return err;
}

// RFC 1738 unsafe-char table applied by Node's binding pathToFileURL before
// WHATWG parsing (which then percent-encodes remaining controls/non-ASCII/`<>`/{}).
const ENCODE_MAP: Record<number, string> = {
  0: '%00',
  9: '%09',
  10: '%0A',
  13: '%0D',
  32: '%20',
  34: '%22',
  35: '%23',
  37: '%25',
  63: '%3F',
  91: '%5B',
  92: '%5C',
  93: '%5D',
  94: '%5E',
  124: '%7C',
  126: '%7E',
};

function encodePathChars(input: string, windows: boolean): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code > 0x7e) {
      out += input[i];
    } else if (windows && code === 0x5c) {
      out += '/';
    } else {
      out += ENCODE_MAP[code] ?? input[i];
    }
  }
  return out;
}

// `path-browserify` is aliased to `internal/nodelib/path` in process.js (which
// has `.win32`), but not in non-bundled unit tests; fall back to minimal win32 logic.
function win32Resolve(cwd: string, filepath: string): string {
  const win32: unknown = Reflect.get(path, 'win32');
  if (win32 && typeof win32 === 'object') {
    const res: unknown = Reflect.get(win32, 'resolve');
    if (typeof res === 'function') return Reflect.apply(res, win32, [cwd, filepath]) as string;
  }
  const hasDrive = /^[a-zA-Z]:/.test(filepath);
  const abs = hasDrive ? /^[a-zA-Z]:[\\/]/.test(filepath) : /^[\\/]/.test(filepath);
  const drive = hasDrive ? filepath.slice(0, 2) : '';
  const body = hasDrive ? filepath.slice(2) : filepath;
  const base = abs ? body : `${cwd}/${body}`;
  const resolved = path.resolve('/', base.replaceAll('\\', '/'));
  return `${drive}${resolved.replaceAll('/', '\\')}`;
}

interface FileUrlOptions {
  windows?: boolean;
}

function getWindowsOpt(options: unknown): boolean | undefined {
  if (options == null || typeof options !== 'object') return undefined;
  const w: unknown = Reflect.get(options, 'windows');
  return w === undefined || w === null ? undefined : Boolean(w);
}

// The guest filesystem is POSIX, so the default is `windows: false` regardless of host.
export function pathToFileURL(value: string, cwd = '/', options?: FileUrlOptions | null): URL {
  if (typeof value !== 'string') throw invalidArgType('path', 'string', value);
  const windows = getWindowsOpt(options) ?? false;
  const isUNC = windows && value.startsWith('\\\\');
  let resolved = isUNC ? value : windows ? win32Resolve(cwd, value) : path.resolve(cwd, value);
  let hostname: string | undefined;
  let uncInput: string | undefined;
  if (isUNC || (windows && resolved.startsWith('\\\\'))) {
    const prefixLen = resolved.startsWith('\\\\?\\UNC\\') ? 8 : 2;
    const endIdx = resolved.indexOf('\\', prefixLen);
    if (endIdx === -1) throw invalidArgValue('path', resolved, 'Missing UNC resource path');
    if (endIdx === 2) throw invalidArgValue('path', resolved, 'Empty UNC servername');
    hostname = resolved.slice(prefixLen, endIdx);
    resolved = resolved.slice(endIdx);
    uncInput = resolved;
  } else {
    const last = value.length > 0 ? value.charCodeAt(value.length - 1) : -1;
    // Note Node's unconditional `path.sep` (POSIX `/` on non-Windows processes) in this check.
    if ((last === 0x2f || (windows && last === 0x5c)) && resolved[resolved.length - 1] !== '/') {
      resolved += '/';
    }
  }

  let encoded = encodePathChars(resolved, windows);
  // Node parses `file://` + encoded via ada: a non-UNC windows drive `C:/foo` or
  // UNC `/share/f` yields an empty-host file URL. Chromium's linux parser rejects
  // `file://C:/foo`, so always construct with an absolute leading slash.
  if (!encoded.startsWith('/')) encoded = `/${encoded}`;
  let url: URL;
  try {
    url = new URL(`file://${encoded}`);
  } catch {
    throw invalidUrl(uncInput ?? resolved);
  }
  // `file:////x` on ada with empty start is parsed with `x` as hostname. For
  // pathToFileURL this means multiple leading slashes collapsed; realign if so.
  if (hostname !== undefined) {
    // Strip WHATWG-ignored tabs/newlines and apply hostname-state terminators
    // to detect empty-after-termination (which ada's file set_hostname accepts).
    const stripped = hostname.replace(/[\t\n\r]/g, '');
    const termMatch = /[/?#\\]/.exec(stripped);
    const term = termMatch ? stripped.slice(0, termMatch.index) : stripped;
    if (term === '') {
      // Setting empty host clears any slash-derived host or localhost.
      if (url.hostname !== '')
        url = new URL(`file:///${url.pathname.replace(/^\/+/, '')}${url.search}${url.hash}`);
    } else {
      const ascii = domainToASCII(hostname);
      if (ascii === '') throw invalidUrl(uncInput ?? resolved, hostname);
      if (ascii === 'localhost') {
        if (url.hostname !== '') url = new URL(`file:///${url.pathname.replace(/^\/+/, '')}`);
      } else {
        url.hostname = ascii;
        if (url.hostname !== ascii) throw invalidUrl(uncInput ?? resolved, hostname);
      }
    }
  }
  return url;
}

interface UrlLike {
  href: string;
  protocol: string;
  hostname: string;
  pathname: string;
}

function coerceFileUrl(value: unknown, windows: boolean): UrlLike {
  let url: UrlLike;
  if (typeof value === 'string') {
    try {
      url = new URL(value);
    } catch {
      throw invalidUrl(value);
    }
  } else if (value instanceof URL) {
    url = value;
  } else if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Record<string, unknown>).href === 'string' &&
    (value as Record<string, unknown>).href !== '' &&
    typeof (value as Record<string, unknown>).protocol === 'string' &&
    (value as Record<string, unknown>).protocol !== '' &&
    typeof (value as Record<string, unknown>).hostname === 'string' &&
    typeof (value as Record<string, unknown>).pathname === 'string' &&
    (value as Record<string, unknown>).auth === undefined &&
    (value as Record<string, unknown>).path === undefined
  ) {
    url = value as UrlLike;
  } else {
    throw invalidArgType('path', ['string', 'URL'], value);
  }
  if (url.protocol !== 'file:') {
    throw nodeError(TypeError, 'ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file');
  }
  // Node's WHATWG parser folds file://localhost/ to an empty host; Chromium keeps it.
  if (!windows && url.hostname && url.hostname !== 'localhost') {
    throw nodeError(
      TypeError,
      'ERR_INVALID_FILE_URL_HOST',
      'File URL host must be "localhost" or empty on linux',
    );
  }
  return url;
}

function invalidFilePath(reason: string, input: UrlLike): TypeError {
  const err = nodeError(TypeError, 'ERR_INVALID_FILE_URL_PATH', `File URL path ${reason}`);
  Object.assign(err, { input });
  return err;
}

export function fileURLToPath(value: string | URL, options: FileUrlOptions | null = {}): string {
  const windows = getWindowsOpt(options) ?? false;
  const url = coerceFileUrl(value, windows);
  const pathname = url.pathname;
  if (windows) {
    if (/%2f|%5c/i.test(pathname)) {
      throw invalidFilePath('must not include encoded \\ or / characters', url);
    }
    let decoded = pathname.replaceAll('/', '\\');
    if (decoded.includes('%')) decoded = decodeURIComponent(decoded);
    const host = url.hostname === 'localhost' ? '' : url.hostname;
    if (host !== '') return `\\\\${domainToUnicode(host)}${decoded}`;
    if (!/^\\[a-zA-Z]:/.test(decoded)) throw invalidFilePath('must be absolute', url);
    return decoded.slice(1);
  }
  if (/%2f/i.test(pathname)) {
    throw invalidFilePath('must not include encoded / characters', url);
  }
  return pathname.includes('%') ? decodeURIComponent(pathname) : pathname;
}

function percentDecodeBytes(pathname: string): Buffer {
  const raw = Buffer.from(pathname, 'utf8');
  const out: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i];
    if (byte === 0x25 && i + 2 < raw.length) {
      const hi = hexNibble(raw[i + 1]);
      const lo = hexNibble(raw[i + 2]);
      if (hi >= 0 && lo >= 0) {
        out.push((hi << 4) | lo);
        i += 2;
        continue;
      }
    }
    out.push(byte);
  }
  return Buffer.from(out);
}

/**
 * Node v24 `url.fileURLToPathBuffer(path, options)`: percent-decodes raw bytes of
 * a `file:` URL pathname into a Buffer without rejecting encoded slashes or non-UTF-8 bytes.
 */
export function fileURLToPathBuffer(
  value: string | URL,
  options: FileUrlOptions | null = {},
): Buffer {
  const windows = getWindowsOpt(options) ?? false;
  const url = coerceFileUrl(value, windows);
  if (windows) {
    const decoded = percentDecodeBytes(url.pathname.replaceAll('/', '\\'));
    const host = url.hostname === 'localhost' ? '' : url.hostname;
    if (host !== '') {
      return Buffer.concat([
        Buffer.from('\\\\', 'ascii'),
        Buffer.from(domainToUnicode(host), 'utf8'),
        decoded,
      ]);
    }
    const letter = (decoded[1] ?? 0) | 0x20;
    if (decoded[0] !== 0x5c || letter < 0x61 || letter > 0x7a || decoded[2] !== 0x3a) {
      throw invalidFilePath('must be absolute', url);
    }
    return decoded.subarray(1);
  }
  return percentDecodeBytes(url.pathname);
}
