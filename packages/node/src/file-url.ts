import { Buffer } from 'buffer';
import path from 'path-browserify';
import { invalidArgType, nodeError } from './node-errors';
import { fault } from './value-guards';

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

// The guest filesystem is POSIX, independent of the host operating system.
export function pathToFileURL(value: string, cwd = '/'): URL {
  if (typeof value !== 'string')
    throw Object.assign(new TypeError('Path must be a string'), { code: 'ERR_INVALID_ARG_TYPE' });
  const url = new URL('file:///');
  let filename = path.resolve(cwd, value);
  if (value.endsWith('/') && !filename.endsWith('/')) filename += '/';
  url.pathname = filename
    .replaceAll('%', '%25')
    .replaceAll('\\', '%5C')
    .replaceAll('\n', '%0A')
    .replaceAll('\r', '%0D')
    .replaceAll('\t', '%09');
  return url;
}

export function fileURLToPath(value: string | URL): string {
  if (typeof value !== 'string' && !(value instanceof URL))
    throw Object.assign(new TypeError('Expected a file URL'), { code: 'ERR_INVALID_ARG_TYPE' });
  const url = new URL(value);
  if (url.protocol !== 'file:')
    throw Object.assign(new TypeError('Expected file: URL'), { code: 'ERR_INVALID_URL_SCHEME' });
  // Node's WHATWG parser folds file://localhost/ to an empty host; Chromium keeps it.
  if (url.hostname && url.hostname !== 'localhost')
    throw Object.assign(new TypeError('File URL host must be empty or localhost'), {
      code: 'ERR_INVALID_FILE_URL_HOST',
    });
  if (/%2f/i.test(url.pathname))
    throw Object.assign(new TypeError('File URL must not include encoded slash'), {
      code: 'ERR_INVALID_FILE_URL_PATH',
    });
  return decodeURIComponent(url.pathname);
}

/**
 * Node v24 `url.fileURLToPathBuffer(path, options)`: percent-decodes raw bytes of
 * a POSIX `file:` URL pathname into a Buffer without rejecting `%2f` or non-UTF-8 bytes.
 */
export function fileURLToPathBuffer(
  value: string | URL,
  options: { windows?: boolean } | null = {},
): Buffer {
  if (options?.windows === true) {
    throw fault('ENOSYS', 'Windows file URL conversion is not supported on POSIX guest');
  }
  let url: URL;
  if (typeof value === 'string') {
    try {
      url = new URL(value);
    } catch {
      throw nodeError(TypeError, 'ERR_INVALID_URL', `Invalid URL: ${value}`);
    }
  } else if (value instanceof URL) {
    url = value;
  } else {
    throw invalidArgType('path', ['string', 'URL'], value);
  }
  if (url.protocol !== 'file:') {
    throw nodeError(TypeError, 'ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file');
  }
  if (url.hostname && url.hostname !== 'localhost') {
    throw nodeError(
      TypeError,
      'ERR_INVALID_FILE_URL_HOST',
      'File URL host must be "localhost" or empty on linux',
    );
  }
  const raw = Buffer.from(url.pathname, 'utf8');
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
