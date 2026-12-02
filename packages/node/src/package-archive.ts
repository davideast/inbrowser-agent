import { fault } from './protocol';
import { resourceLimits } from './resource-policy';

const text = new TextDecoder('utf-8', { fatal: true });
const MAX_PACKAGE_FILES = 10000;
const MAX_EXTENDED_HEADER_BYTES = 256 * 1024;
const DECOMPRESS_CHUNK_BYTES = 256 * 1024;
const COMPACT_MIN_ARCHIVE_BYTES = 64 * 1024;

interface PaxMetadata {
  path?: string;
  size?: number;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);
}

function isOwnedTightBuffer(bytes: Uint8Array): boolean {
  return (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  );
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

function decodeUtf8Range(bytes: Uint8Array, start: number, end: number): string {
  if (start === end) return '';
  let ascii = true;
  for (let i = start; i < end; i++) {
    if (bytes[i] >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (!ascii) return text.decode(bytes.subarray(start, end));
  if (end - start <= 256) {
    let out = '';
    for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }
  return text.decode(bytes.subarray(start, end));
}

function decodeTarString(bytes: Uint8Array, offset: number, length: number): string {
  const limit = offset + length;
  let end = offset;
  while (end < limit && bytes[end] !== 0) end++;
  return decodeUtf8Range(bytes, offset, end);
}

function parseTarOctal(bytes: Uint8Array, offset: number, length: number): number {
  const limit = offset + length;
  let end = offset;
  while (end < limit && bytes[end] !== 0) end++;
  for (let i = offset; i < end; i++) {
    if (bytes[i] >= 0x80) {
      // Preserve fatal UTF-8 validation behavior on malformed non-ASCII bytes.
      text.decode(bytes.subarray(offset, end));
      throw fault('EINVAL', 'Invalid tar numeric field');
    }
  }
  let start = offset;
  while (start < end && isAsciiWhitespace(bytes[start])) start++;
  while (end > start && isAsciiWhitespace(bytes[end - 1])) end--;
  if (start === end) throw fault('EINVAL', 'Invalid tar numeric field');
  let number = 0;
  for (let i = start; i < end; i++) {
    const byte = bytes[i];
    if (byte < 0x30 || byte > 0x37) throw fault('EINVAL', 'Invalid tar numeric field');
    number = number * 8 + (byte - 0x30);
  }
  if (!Number.isSafeInteger(number)) throw fault('E2BIG', 'Tar numeric field exceeds range');
  return number;
}

function parsePaxRecords(
  bytes: Uint8Array,
  start: number,
  size: number,
  target: PaxMetadata,
  isGlobal: boolean,
): void {
  const end = start + size;
  let pos = start;
  while (pos < end) {
    let space = pos;
    let recordLen = 0;
    if (bytes[pos] === 0x30) throw fault('EINVAL', 'Invalid PAX extended header record');
    while (space < end && bytes[space] !== 0x20) {
      const digit = bytes[space];
      if (digit < 0x30 || digit > 0x39) throw fault('EINVAL', 'Invalid PAX extended header record');
      recordLen = recordLen * 10 + (digit - 0x30);
      if (!Number.isSafeInteger(recordLen))
        throw fault('EINVAL', 'Invalid PAX extended header record');
      space++;
    }
    const headerPrefixLen = space - pos;
    if (
      headerPrefixLen === 0 ||
      space >= end ||
      recordLen < headerPrefixLen + 4 ||
      recordLen > end - pos
    )
      throw fault('EINVAL', 'Invalid PAX extended header record');
    const recordEnd = pos + recordLen;
    if (bytes[recordEnd - 1] !== 0x0a) throw fault('EINVAL', 'Invalid PAX extended header record');

    let eq = space + 1;
    const contentEnd = recordEnd - 1;
    while (eq < contentEnd && bytes[eq] !== 0x3d) {
      if (bytes[eq] === 0) throw fault('EINVAL', 'Invalid PAX extended header record');
      eq++;
    }
    if (eq === space + 1 || eq >= contentEnd)
      throw fault('EINVAL', 'Invalid PAX extended header record');

    const keyword = decodeUtf8Range(bytes, space + 1, eq);
    const valueStart = eq + 1;
    if (keyword === 'path') {
      if (valueStart === contentEnd) {
        if (isGlobal) delete target.path;
        else throw fault('EINVAL', 'Invalid PAX path record');
      } else {
        for (let i = valueStart; i < contentEnd; i++) {
          if (bytes[i] === 0) throw fault('EINVAL', 'Invalid PAX path record');
        }
        target.path = decodeUtf8Range(bytes, valueStart, contentEnd);
      }
    } else if (keyword === 'size') {
      if (valueStart === contentEnd) {
        if (isGlobal) delete target.size;
        else throw fault('EINVAL', 'Invalid PAX size record');
      } else {
        if (contentEnd - valueStart > 1 && bytes[valueStart] === 0x30)
          throw fault('EINVAL', 'Invalid tar numeric field');
        let parsed = 0;
        for (let i = valueStart; i < contentEnd; i++) {
          const digit = bytes[i];
          if (digit < 0x30 || digit > 0x39) throw fault('EINVAL', 'Invalid tar numeric field');
          parsed = parsed * 10 + (digit - 0x30);
          if (!Number.isSafeInteger(parsed))
            throw fault('E2BIG', 'Tar numeric field exceeds range');
        }
        target.size = parsed;
      }
    }
    pos = recordEnd;
  }
}

function parseGnuLongName(bytes: Uint8Array, start: number, size: number): string {
  let end = start + size;
  while (end > start && bytes[end - 1] === 0) end--;
  if (end === start) throw fault('EINVAL', 'Invalid GNU long name header');
  for (let i = start; i < end; i++) {
    if (bytes[i] === 0) throw fault('EINVAL', 'Invalid GNU long name header');
  }
  return decodeUtf8Range(bytes, start, end);
}

function splitTarPath(
  name: string,
  root: string | undefined,
  type: number,
): { root: string; relative: string } {
  if (name.includes('\\') || name.includes('\0'))
    throw fault('EINVAL', 'Package archive path escapes its root');
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed) throw fault('EINVAL', 'Package archive path escapes its root');

  let first = '';
  let segStart = 0;
  let firstEnd = -1;
  for (let i = 0; i <= trimmed.length; i++) {
    if (i === trimmed.length || trimmed.charCodeAt(i) === 47) {
      const segLen = i - segStart;
      if (segLen === 0) throw fault('EINVAL', 'Package archive path escapes its root');
      if (segLen === 1 && trimmed.charCodeAt(segStart) === 46)
        throw fault('EINVAL', 'Package archive path escapes its root');
      if (
        segLen === 2 &&
        trimmed.charCodeAt(segStart) === 46 &&
        trimmed.charCodeAt(segStart + 1) === 46
      )
        throw fault('EINVAL', 'Package archive path escapes its root');
      if (firstEnd < 0) {
        first = trimmed.slice(0, i);
        firstEnd = i;
      }
      segStart = i + 1;
    }
  }
  const resolvedRoot = root ?? first;
  const relative = firstEnd === trimmed.length ? '' : trimmed.slice(firstEnd + 1);
  if (first !== resolvedRoot || (!relative && type !== 53))
    throw fault('EINVAL', 'Package archive path escapes its root');
  return { root: resolvedRoot, relative };
}

async function gunzipBounded(compressed: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted();
  const view = toArrayBufferView(compressed);
  const stream = new DecompressionStream('gzip');
  const writer = stream.writable.getWriter();
  let stopped = false;
  let writeError: unknown;
  let hasWriteError = false;
  const feed = (async () => {
    try {
      if (view.byteLength <= DECOMPRESS_CHUNK_BYTES) {
        if (view.byteLength > 0) await writer.write(view);
      } else {
        for (let pos = 0; pos < view.byteLength; pos += DECOMPRESS_CHUNK_BYTES) {
          if (stopped || signal.aborted) return;
          const end = Math.min(view.byteLength, pos + DECOMPRESS_CHUNK_BYTES);
          await writer.write(view.subarray(pos, end));
        }
      }
      if (!stopped && !signal.aborted) await writer.close();
    } catch (error) {
      if (!stopped && !signal.aborted) {
        writeError = error;
        hasWriteError = true;
      }
    } finally {
      try {
        writer.releaseLock();
      } catch {
        // Writer lock may already be released after abort/close.
      }
    }
  })();

  try {
    const bytes = await boundedBytes(stream.readable, signal);
    await feed;
    if (hasWriteError) throw writeError;
    return bytes;
  } catch (error) {
    stopped = true;
    void writer.abort(error).catch(() => {});
    await feed;
    throw error;
  }
}

export async function boundedBytes(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const controller = new AbortController();
  const maxBytes = resourceLimits().install.archiveBytes;
  const timer = setTimeout(
    () => controller.abort(fault('ETIMEDOUT', 'Package stream timed out')),
    resourceLimits().timers.downloadMs,
  );
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const cancel = () => {
    void reader.cancel(lifetime.reason).catch(() => {});
  };
  lifetime.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  let completed = false;
  try {
    for (;;) {
      lifetime.throwIfAborted();
      const next = await reader.read();
      lifetime.throwIfAborted();
      if (next.done) {
        completed = true;
        break;
      }
      size += next.value.length;
      if (size > maxBytes) throw fault('E2BIG', 'Package archive exceeds 64 MiB');
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener('abort', cancel);
    try {
      if (!completed) await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && isOwnedTightBuffer(chunks[0])) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Strip the registry archive's single leading directory. No archive links are followed. */
export async function packageFiles(
  compressed: Uint8Array,
  signal: AbortSignal,
): Promise<Record<string, Uint8Array>> {
  const bytes = await gunzipBounded(compressed, signal);
  // Archive filenames are data, including __proto__.
  const files: Record<string, Uint8Array> = Object.create(null);
  let offset = 0;
  let root: string | undefined;
  let fileCount = 0;
  let fileBytes = 0;
  let paxGlobal: PaxMetadata | undefined;
  let paxNext: PaxMetadata | undefined;
  let gnuLongName: string | undefined;

  while (offset + 512 <= bytes.length) {
    let allZero = true;
    const headerEnd = offset + 512;
    for (let i = offset; i < headerEnd; i++) {
      if (bytes[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      if (offset + 1024 > bytes.length) throw fault('EINVAL', 'Invalid tar end marker');
      for (let i = headerEnd; i < bytes.length; i++) {
        if (bytes[i] !== 0) throw fault('EINVAL', 'Invalid tar end marker');
      }
      if (paxNext !== undefined || gnuLongName !== undefined)
        throw fault('EINVAL', 'Dangling tar extended header');
      if (bytes.byteLength > COMPACT_MIN_ARCHIVE_BYTES && fileBytes * 2 < bytes.byteLength) {
        for (const key of Object.keys(files)) {
          files[key] = files[key].slice();
        }
      }
      return files;
    }

    let checksum = 256;
    const chksumStart = offset + 148;
    const chksumEnd = offset + 156;
    for (let i = offset; i < chksumStart; i++) checksum += bytes[i];
    for (let i = chksumEnd; i < headerEnd; i++) checksum += bytes[i];
    if (checksum !== parseTarOctal(bytes, chksumStart, 8))
      throw fault('EINVAL', 'Tar checksum mismatch');

    const type = bytes[offset + 156];
    const isMeta = type === 120 || type === 103 || type === 76;
    const size = isMeta
      ? parseTarOctal(bytes, offset + 124, 12)
      : (paxNext?.size ?? paxGlobal?.size ?? parseTarOctal(bytes, offset + 124, 12));
    const remaining = bytes.length - headerEnd;
    if (size < 0 || size > remaining) throw fault('EINVAL', 'Truncated package archive');
    const padded = Math.ceil(size / 512) * 512;
    if (padded > remaining) throw fault('EINVAL', 'Truncated package archive');
    const next = headerEnd + padded;

    if (type === 103) {
      if (paxNext !== undefined || gnuLongName !== undefined)
        throw fault('EINVAL', 'Dangling tar extended header');
      if (size > MAX_EXTENDED_HEADER_BYTES)
        throw fault('E2BIG', 'Tar extended header exceeds limit');
      paxGlobal ??= {};
      parsePaxRecords(bytes, headerEnd, size, paxGlobal, true);
      offset = next;
      continue;
    }
    if (type === 120) {
      if (paxNext !== undefined) throw fault('EINVAL', 'Duplicate PAX extended header');
      if (size > MAX_EXTENDED_HEADER_BYTES)
        throw fault('E2BIG', 'Tar extended header exceeds limit');
      paxNext = {};
      parsePaxRecords(bytes, headerEnd, size, paxNext, false);
      offset = next;
      continue;
    }
    if (type === 76) {
      if (gnuLongName !== undefined) throw fault('EINVAL', 'Duplicate GNU long name header');
      if (size > MAX_EXTENDED_HEADER_BYTES)
        throw fault('E2BIG', 'Tar extended header exceeds limit');
      gnuLongName = parseGnuLongName(bytes, headerEnd, size);
      offset = next;
      continue;
    }

    const paxPath = paxNext?.path ?? paxGlobal?.path;
    let name: string;
    if (paxPath !== undefined) {
      name = paxPath;
    } else if (gnuLongName !== undefined) {
      name = gnuLongName;
    } else {
      const prefix = decodeTarString(bytes, offset + 345, 155);
      const base = decodeTarString(bytes, offset, 100);
      name = prefix ? prefix + '/' + base : base;
    }
    paxNext = undefined;
    gnuLongName = undefined;

    const resolved = splitTarPath(name, root, type);
    root = resolved.root;
    const relative = resolved.relative;

    if (type === 0 || type === 48) {
      if (Object.hasOwn(files, relative)) throw fault('EINVAL', 'Duplicate package file');
      if (relative.endsWith('.node') || relative === 'binding.gyp')
        throw fault('ENOSYS', 'Native addons are not supported by the browser installer');
      if (++fileCount > MAX_PACKAGE_FILES) throw fault('E2BIG', 'Too many package files');
      fileBytes += size;
      files[relative] = bytes.subarray(headerEnd, headerEnd + size);
    } else if (type !== 53) throw fault('ENOSYS', 'Unsupported package archive entry type');
    offset = next;
  }
  throw fault('EINVAL', 'Package archive is missing its end marker');
}
