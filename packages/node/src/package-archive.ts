import { fault, record } from './protocol';
import { type ResourcePolicy, resourceLimits } from './resource-policy';

const text = new TextDecoder('utf-8', { fatal: true });
const MAX_PACKAGE_FILES = 10000;
const MAX_TAR_HEADERS = 30000;
const MAX_EXTENDED_HEADER_BYTES = 256 * 1024;
const MAX_ERROR_PATH_CHARS = 256;
const DECOMPRESS_CHUNK_BYTES = 8 * 1024;

interface PaxMetadata {
  path?: string;
  size?: number;
}

export interface StreamBudget {
  grow(delta: number, signal: AbortSignal, pause?: () => void, resume?: () => void): Promise<void>;
  shrink(delta: number): void;
}

export interface BoundedBytesOptions {
  budget?: StreamBudget;
  /** Cap this read independently of `install.archiveBytes` (e.g. remaining bytes). */
  maxBytes?: number;
  label?: 'archive' | 'download' | 'decompressed archive';
  /** Caller-bound policy so concurrent operations do not read swapped globals. */
  limits?: ResourcePolicy;
}

export interface PackageFilesOptions {
  budget?: StreamBudget;
  /** Bytes from `compressed` already charged to `budget`; shrunk before any compaction or return. */
  releaseCompressed?: number;
  /** Hard ceiling on returned file count and payload bytes for this archive. */
  maxFiles?: number;
  maxFileBytes?: number;
  /** Caller-bound policy so concurrent operations do not read swapped globals. */
  limits?: ResourcePolicy;
  /** Optional package identifier (such as a lockfile location) included in refusal errors. */
  packageName?: string;
}

function formatEntryPath(value: string): string {
  const clean = value.replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
  if (clean.length <= MAX_ERROR_PATH_CHARS) return clean;
  const last = clean.charCodeAt(MAX_ERROR_PATH_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_ERROR_PATH_CHARS - 1 : MAX_ERROR_PATH_CHARS;
  return `${clean.slice(0, end)}...`;
}

function refusalSuffix(packageName?: string, relative?: string): string {
  const entry = relative === undefined ? undefined : formatEntryPath(relative);
  if (packageName && entry !== undefined) return `: ${packageName} (${entry})`;
  if (packageName) return `: ${packageName}`;
  if (entry !== undefined) return `: ${entry}`;
  return '';
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason === undefined
    ? fault('ABORT_ERR', 'Operation aborted', { kind: 'lifecycle' })
    : signal.reason;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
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

function decodeUtf8Range(bytes: Uint8Array, start: number, end: number): string {
  if (start === end) return '';
  let ascii = true;
  for (let i = start; i < end; i++) {
    if (bytes[i]! >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii && end - start <= 256) {
    let out = '';
    for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]!);
    return out;
  }
  try {
    return text.decode(bytes.subarray(start, end));
  } catch {
    throw fault('EINVAL', 'Tar field or extended header is not valid UTF-8');
  }
}

function decodeTarString(bytes: Uint8Array, offset: number, length: number): string {
  const limit = offset + length;
  let end = offset;
  while (end < limit && bytes[end] !== 0) end++;
  for (let i = end; i < limit; i++) {
    if (bytes[i] !== 0) throw fault('EINVAL', 'Invalid tar string field padding');
  }
  return decodeUtf8Range(bytes, offset, end);
}

function parseTarOctal(bytes: Uint8Array, offset: number, length: number): number {
  // Accept only standard space padding and space/NUL terminators; permissive
  // tab/newline or post-NUL garbage handling creates parser differentials.
  const limit = offset + length;
  let pos = offset;
  while (pos < limit && bytes[pos] === 0x20) pos++;
  const digitStart = pos;
  let number = 0;
  while (pos < limit) {
    const byte = bytes[pos]!;
    if (byte < 0x30 || byte > 0x37) break;
    number = number * 8 + (byte - 0x30);
    pos++;
  }
  if (pos === digitStart) throw fault('EINVAL', 'Invalid tar numeric field');
  while (pos < limit) {
    const byte = bytes[pos]!;
    if (byte !== 0 && byte !== 0x20) throw fault('EINVAL', 'Invalid tar numeric field');
    pos++;
  }
  if (!Number.isSafeInteger(number)) throw fault('E2BIG', 'Tar numeric field exceeds range');
  return number;
}

function isZeroOrOctalTime(bytes: Uint8Array, offset: number): boolean {
  let any = false;
  for (let i = offset; i < offset + 12; i++) {
    if (bytes[i] !== 0) {
      any = true;
      break;
    }
  }
  if (!any) return true;
  const last = bytes[offset + 11];
  if (last !== 0 && last !== 0x20) return false;
  try {
    parseTarOctal(bytes, offset, 12);
    return true;
  } catch {
    return false;
  }
}

function decodePosixPrefix(bytes: Uint8Array, offset: number): string {
  // node-tar (when not portable, as in some published @types/* tarballs) places
  // atime/ctime at +476/+488 inside ustar\000 when +475 is NUL and the prefix
  // occupies at most 130 bytes. Standard readers stop the prefix at the first
  // NUL, so decoded paths agree across implementations.
  if (
    bytes[offset + 475] === 0 &&
    isZeroOrOctalTime(bytes, offset + 476) &&
    isZeroOrOctalTime(bytes, offset + 488)
  ) {
    return decodeTarString(bytes, offset + 345, 131);
  }
  return decodeTarString(bytes, offset + 345, 155);
}

function parsePaxRecords(
  bytes: Uint8Array,
  start: number,
  size: number,
  target: PaxMetadata,
  isGlobal: boolean,
  packageName?: string,
): void {
  const end = start + size;
  let pos = start;
  while (pos < end) {
    let space = pos;
    let recordLen = 0;
    if (bytes[pos] === 0x30) throw fault('EINVAL', 'Invalid PAX extended header record');
    while (space < end && bytes[space] !== 0x20) {
      const digit = bytes[space]!;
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
    const lowerKeyword = keyword.toLowerCase();
    if (
      lowerKeyword.includes('sparse') ||
      lowerKeyword === 'schily.realsize' ||
      lowerKeyword === 'hdrcharset'
    )
      throw fault(
        'ENOSYS',
        `Unsupported PAX extended attribute${refusalSuffix(packageName, keyword)}`,
      );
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
          const digit = bytes[i]!;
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
  packageName?: string,
): { root: string; relative: string } {
  if (name.includes('\\') || name.includes('\0'))
    throw fault('EINVAL', 'Package archive path escapes its root');
  const hasTrailingSlash = name.endsWith('/');
  if (hasTrailingSlash && type !== 53)
    throw fault('EINVAL', 'Non-directory tar entry must not end with /');
  const trimmed = hasTrailingSlash ? name.slice(0, -1) : name;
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
      } else if (
        segStart === firstEnd + 1 &&
        segLen === 12 &&
        trimmed.slice(segStart, i) === 'node_modules'
      ) {
        // Reject top-of-package bundled trees that could overlap install-managed
        // nested lockfile locations or .bin dirs; deeper node_modules segments are
        // inert package contents (for example resolver test fixtures).
        throw fault(
          'ENOSYS',
          `Bundled node_modules trees are not supported${refusalSuffix(packageName, trimmed.slice(firstEnd + 1))}`,
        );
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

interface PausableTimer {
  signal: AbortSignal;
  pause(): void;
  resume(): void;
  dispose(): void;
}

function makePausableTimeout(ms: number, message: string): PausableTimer {
  const controller = new AbortController();
  let elapsed = 0;
  let startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let paused = 0;
  const fire = () => {
    timer = undefined;
    if (!disposed && !controller.signal.aborted) controller.abort(fault('ETIMEDOUT', message));
  };
  const arm = () => {
    const remaining = ms - elapsed;
    if (remaining <= 0) {
      fire();
      return;
    }
    startedAt = Date.now();
    timer = setTimeout(fire, remaining);
  };
  arm();
  return {
    signal: controller.signal,
    pause() {
      if (disposed || controller.signal.aborted) return;
      if (paused++ === 0) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        elapsed += Math.max(0, Date.now() - startedAt);
      }
    },
    resume() {
      if (disposed || controller.signal.aborted) return;
      if (paused > 0 && --paused === 0) arm();
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

function wrapStreamError(
  error: unknown,
  signal: AbortSignal,
  code: 'EINVAL' | 'EIO',
  fallback: string,
  allowedCodes: ReadonlySet<string>,
): unknown {
  if (signal.aborted) return abortReason(signal);
  if (record(error) && typeof error.code === 'string' && allowedCodes.has(error.code)) return error;
  const msg = record(error) && typeof error.message === 'string' ? error.message : String(error);
  return fault(code, `${fallback}: ${msg}`);
}

const GUNZIP_PASSTHROUGH = new Set(['E2BIG', 'ETIMEDOUT', 'EINVAL', 'ABORT_ERR']);
const STREAM_PASSTHROUGH = new Set(['E2BIG', 'ETIMEDOUT', 'EIO', 'EPROTO', 'ABORT_ERR', 'EPIPE']);

function concatChunks(chunks: Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && isOwnedTightBuffer(chunks[0]!)) return chunks[0]!;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    bytes.set(chunk, offset);
    offset += chunk.length;
    // Allow GC of unconsumed head chunks during assembly in runtimes that scavenge.
    chunks[i] = new Uint8Array(0);
  }
  chunks.length = 0;
  return bytes;
}

async function gunzipBounded(
  compressed: Uint8Array,
  signal: AbortSignal,
  budget?: StreamBudget,
  limits?: ResourcePolicy,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  if (!(compressed instanceof Uint8Array))
    throw fault('EINVAL', 'Malformed gzip archive: expected bytes');
  if (compressed.byteLength === 0) throw fault('EINVAL', 'Malformed gzip archive: empty input');
  const resolvedLimits = limits ?? resourceLimits();
  const maxBytes = resolvedLimits.install.archiveBytes;
  if (compressed.byteLength > maxBytes)
    throw fault('E2BIG', `Package archive exceeds ${maxBytes} bytes`, {
      limit: maxBytes,
      actual: compressed.byteLength,
    });
  const view = toArrayBufferView(compressed);
  const deadline = makePausableTimeout(
    resolvedLimits.timers.downloadMs,
    'Package decompression timed out',
  );
  const lifetime = AbortSignal.any([signal, deadline.signal]);
  let stream: DecompressionStream;
  let writer: WritableStreamDefaultWriter<BufferSource>;
  let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;
  try {
    stream = new DecompressionStream('gzip');
    writer = stream.writable.getWriter();
    reader = stream.readable.getReader();
  } catch (error) {
    deadline.dispose();
    throw wrapStreamError(error, lifetime, 'EINVAL', 'Malformed gzip archive', GUNZIP_PASSTHROUGH);
  }
  let stopped = false;
  let firstError: unknown;
  let hasError = false;
  const fail = (error: unknown) => {
    if (hasError) return;
    hasError = true;
    firstError = lifetime.aborted ? abortReason(lifetime) : error;
    stopped = true;
    void writer.abort(firstError).catch(() => {});
    void reader.cancel(firstError).catch(() => {});
  };
  const onAbort = () => fail(abortReason(lifetime));
  lifetime.addEventListener('abort', onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let size = 0;
  let charged = 0;
  let readCount = 0;
  let completed = false;

  const readDone = (async () => {
    try {
      while (!stopped) {
        const next = await reader.read();
        readCount++;
        if (stopped || lifetime.aborted) return;
        if (next.done) return;
        const len = next.value.byteLength;
        if (len === 0) continue;
        size += len;
        if (size > maxBytes) {
          chunks.length = 0;
          fail(
            fault('E2BIG', `Package decompressed archive exceeds ${maxBytes} bytes`, {
              limit: maxBytes,
              actual: size,
            }),
          );
          return;
        }
        chunks.push(next.value);
      }
    } catch (error) {
      fail(error);
    }
  })();

  const feed = (async () => {
    try {
      for (let pos = 0; pos < view.byteLength && !stopped; pos += DECOMPRESS_CHUNK_BYTES) {
        if (budget) {
          const pending = size - charged;
          await budget.grow(pending, lifetime, deadline.pause, deadline.resume);
          charged += pending;
          if (stopped || lifetime.aborted) return;
        }
        const end = Math.min(view.byteLength, pos + DECOMPRESS_CHUNK_BYTES);
        // `slice` avoids write() detaching the caller/cache compressed backing.
        await writer.write(view.slice(pos, end));
        if (stopped || lifetime.aborted) return;
        // Drain inflate output of this bounded slice before feeding more or closing,
        // so a bomb trips `size > maxBytes` with overshoot limited to one input slice.
        let last = -1;
        while (last !== readCount && !stopped) {
          last = readCount;
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        }
      }
      if (!stopped && !lifetime.aborted) await writer.close();
    } catch (error) {
      fail(error);
    }
  })();

  try {
    await Promise.all([feed, readDone]);
    throwIfAborted(lifetime);
    if (hasError) throw firstError;
    if (budget && size > charged) {
      await budget.grow(size - charged, lifetime, deadline.pause, deadline.resume);
      charged = size;
      throwIfAborted(lifetime);
    }
    const out = concatChunks(chunks, size);
    completed = true;
    return out;
  } catch (error) {
    fail(error);
    await Promise.allSettled([feed, readDone]);
    throw wrapStreamError(
      hasError ? firstError : error,
      lifetime,
      'EINVAL',
      'Malformed gzip archive',
      GUNZIP_PASSTHROUGH,
    );
  } finally {
    lifetime.removeEventListener('abort', onAbort);
    deadline.dispose();
    if (!completed) {
      chunks.length = 0;
      if (budget && charged > 0) budget.shrink(charged);
    }
    try {
      writer.releaseLock();
    } catch {
      /* Already released or detached after abort. */
    }
    try {
      reader.releaseLock();
    } catch {
      /* Already released or detached after cancel. */
    }
  }
}

export async function boundedBytes(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  options?: BoundedBytesOptions,
): Promise<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch (error) {
    throw wrapStreamError(error, signal, 'EIO', 'Package stream read failed', STREAM_PASSTHROUGH);
  }
  const resolvedLimits = options?.limits ?? resourceLimits();
  const archiveMax = resolvedLimits.install.archiveBytes;
  const maxBytes =
    options?.maxBytes !== undefined ? Math.min(archiveMax, options.maxBytes) : archiveMax;
  const label = options?.label ?? 'archive';
  const budget = options?.budget;
  const deadline = makePausableTimeout(
    resolvedLimits.timers.downloadMs,
    'Package stream timed out',
  );
  const lifetime = AbortSignal.any([signal, deadline.signal]);
  const cancel = () => {
    void reader.cancel(abortReason(lifetime)).catch(() => {});
  };
  lifetime.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  let charged = 0;
  let completed = false;
  try {
    for (;;) {
      throwIfAborted(lifetime);
      const next = await reader.read();
      throwIfAborted(lifetime);
      if (next.done) break;
      const chunk = next.value;
      if (!(chunk instanceof Uint8Array)) throw fault('EPROTO', 'Invalid package stream chunk');
      if (chunk.byteLength === 0) continue;
      size += chunk.byteLength;
      if (size > maxBytes) {
        chunks.length = 0;
        throw fault('E2BIG', `Package ${label} exceeds ${maxBytes} bytes`, {
          limit: maxBytes,
          actual: size,
        });
      }
      chunks.push(chunk);
      if (budget) {
        await budget.grow(chunk.byteLength, lifetime, deadline.pause, deadline.resume);
        charged += chunk.byteLength;
      }
    }
    const out = concatChunks(chunks, size);
    completed = true;
    return out;
  } catch (error) {
    throw wrapStreamError(error, lifetime, 'EIO', 'Package stream read failed', STREAM_PASSTHROUGH);
  } finally {
    deadline.dispose();
    lifetime.removeEventListener('abort', cancel);
    if (!completed) {
      chunks.length = 0;
      if (budget && charged > 0) budget.shrink(charged);
    }
    try {
      if (!completed) await reader.cancel().catch(() => {});
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* Released after abort/cancel. */
      }
    }
  }
}

function headerKind(bytes: Uint8Array, offset: number): 'posix' | 'gnu' | 'v7' {
  const m = offset + 257;
  const isUstar =
    bytes[m] === 0x75 &&
    bytes[m + 1] === 0x73 &&
    bytes[m + 2] === 0x74 &&
    bytes[m + 3] === 0x61 &&
    bytes[m + 4] === 0x72;
  if (isUstar && bytes[m + 5] === 0 && bytes[m + 6] === 0x30 && bytes[m + 7] === 0x30) {
    for (let i = offset + 500; i < offset + 512; i++) {
      if (bytes[i] !== 0) throw fault('EINVAL', 'Invalid ustar header padding');
    }
    return 'posix';
  }
  if (isUstar && bytes[m + 5] === 0x20 && bytes[m + 6] === 0x20 && bytes[m + 7] === 0) {
    // Reject incremental/sparse/prefix overlap so non-ustar prefix behavior agrees
    // across parsers that do or do not distinguish oldgnu from POSIX.
    for (let i = offset + 345; i < offset + 512; i++) {
      if (bytes[i] !== 0) throw fault('EINVAL', 'Unsupported oldgnu/incremental tar header fields');
    }
    return 'gnu';
  }
  for (let i = m; i < offset + 512; i++) {
    if (bytes[i] !== 0) throw fault('EINVAL', 'Invalid or unsupported tar magic');
  }
  return 'v7';
}

/** Strip the registry archive's single leading directory. No archive links are followed. */
export async function packageFiles(
  compressed: Uint8Array,
  signal: AbortSignal,
  options?: PackageFilesOptions,
): Promise<Record<string, Uint8Array>> {
  const budget = options?.budget;
  let releasedCompressed = false;
  let bytes: Uint8Array;
  try {
    bytes = await gunzipBounded(compressed, signal, budget, options?.limits);
  } catch (error) {
    if (budget && options!.releaseCompressed) {
      budget.shrink(options!.releaseCompressed);
    }
    throw error;
  }
  let charged = budget ? bytes.byteLength : 0;
  if (budget && options!.releaseCompressed) {
    budget.shrink(options!.releaseCompressed);
    releasedCompressed = true;
  }
  void releasedCompressed;
  const maxFiles = Math.min(MAX_PACKAGE_FILES, options?.maxFiles ?? MAX_PACKAGE_FILES);
  const maxFileBytes = options?.maxFileBytes;
  const packageName = options?.packageName;
  let succeeded = false;
  try {
    // Archive filenames are data, including __proto__.
    const files: Record<string, Uint8Array> = Object.create(null);
    let offset = 0;
    let root: string | undefined;
    let fileCount = 0;
    let headerCount = 0;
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
        // Always tighten so tar headers, skipped pax/dir bytes and mount structured
        // clones do not retain or transmit the full decompressed backing per file.
        for (const key of Object.keys(files)) {
          const cur = files[key]!;
          files[key] = cur.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(cur);
        }
        if (budget && charged > fileBytes) {
          budget.shrink(charged - fileBytes);
          charged = fileBytes;
        }
        succeeded = true;
        return files;
      }

      if (++headerCount > MAX_TAR_HEADERS) throw fault('E2BIG', 'Too many tar headers');

      let checksum = 256;
      const chksumStart = offset + 148;
      const chksumEnd = offset + 156;
      for (let i = offset; i < chksumStart; i++) checksum += bytes[i]!;
      for (let i = chksumEnd; i < headerEnd; i++) checksum += bytes[i]!;
      if (checksum !== parseTarOctal(bytes, chksumStart, 8))
        throw fault('EINVAL', 'Tar checksum mismatch');

      const kind = headerKind(bytes, offset);
      const type = bytes[offset + 156]!;
      const isMeta = type === 120 || type === 103 || type === 76;
      const headerSize = parseTarOctal(bytes, offset + 124, 12);
      const paxSize = paxNext?.size ?? paxGlobal?.size;
      if (isMeta && paxSize !== undefined && paxSize !== headerSize)
        throw fault('EINVAL', 'Conflicting extended-header size on meta tar entry');
      if (!isMeta && paxSize !== undefined && headerSize !== 0 && headerSize !== paxSize)
        throw fault('EINVAL', 'Conflicting PAX and header sizes on tar entry');
      const size = isMeta ? headerSize : (paxSize ?? headerSize);
      // POSIX directories carry no body; node-tar and GNU tar do not advance past a
      // non-zero dir size, so rejecting both effective and raw header size prevents
      // benign-vs-evil framing confusion under a fixed tgz integrity digest.
      if (type === 53 && (size !== 0 || headerSize !== 0))
        throw fault('EINVAL', 'Directory tar entry must have zero size');
      const remaining = bytes.length - headerEnd;
      if (size < 0 || size > remaining) throw fault('EINVAL', 'Truncated package archive');
      const padded = Math.ceil(size / 512) * 512;
      if (padded > remaining) throw fault('EINVAL', 'Truncated package archive');
      const next = headerEnd + padded;
      for (let i = headerEnd + size; i < next; i++) {
        if (bytes[i] !== 0) throw fault('EINVAL', 'Invalid non-zero tar padding');
      }

      if (type === 103) {
        if (paxNext !== undefined || gnuLongName !== undefined)
          throw fault('EINVAL', 'Dangling tar extended header');
        if (size > MAX_EXTENDED_HEADER_BYTES)
          throw fault('E2BIG', 'Tar extended header exceeds limit');
        paxGlobal ??= {};
        parsePaxRecords(bytes, headerEnd, size, paxGlobal, true, packageName);
        offset = next;
        continue;
      }
      if (type === 120) {
        if (paxNext !== undefined) throw fault('EINVAL', 'Duplicate PAX extended header');
        if (size > MAX_EXTENDED_HEADER_BYTES)
          throw fault('E2BIG', 'Tar extended header exceeds limit');
        paxNext = {};
        parsePaxRecords(bytes, headerEnd, size, paxNext, false, packageName);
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
        const prefix = kind === 'posix' ? decodePosixPrefix(bytes, offset) : '';
        const base = decodeTarString(bytes, offset, 100);
        if (!base) throw fault('EINVAL', 'Invalid empty tar name field');
        name = prefix ? prefix + '/' + base : base;
      }
      paxNext = undefined;
      gnuLongName = undefined;

      const resolved = splitTarPath(name, root, type, packageName);
      root = resolved.root;
      const relative = resolved.relative;

      if (type === 0 || type === 48) {
        if (Object.hasOwn(files, relative)) throw fault('EINVAL', 'Duplicate package file');
        // npm only synthesizes an implicit `node-gyp rebuild` install script for
        // a package-root binding.gyp; nested binding.gyp files (for example
        // sharp's src/binding.gyp or test fixtures) are inert unless invoked by
        // an explicit lifecycle script, which install.ts rejects separately.
        if (relative.endsWith('.node') || relative === 'binding.gyp')
          throw fault(
            'ENOSYS',
            `Native addons are not supported by the browser installer${refusalSuffix(packageName, relative)}`,
          );
        if (++fileCount > maxFiles)
          throw fault('E2BIG', 'Too many package files', { limit: maxFiles, actual: fileCount });
        fileBytes += size;
        if (maxFileBytes !== undefined && fileBytes > maxFileBytes)
          throw fault('E2BIG', `Installed package files exceed ${maxFileBytes} bytes`, {
            limit: maxFileBytes,
            actual: fileBytes,
          });
        files[relative] = bytes.subarray(headerEnd, headerEnd + size);
      } else if (type !== 53)
        throw fault(
          'ENOSYS',
          `Unsupported package archive entry type${refusalSuffix(packageName, relative)}`,
        );
      offset = next;
    }
    throw fault('EINVAL', 'Package archive is missing its end marker');
  } finally {
    if (!succeeded && budget && charged > 0) budget.shrink(charged);
  }
}
