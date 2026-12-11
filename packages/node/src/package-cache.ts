import type { FileStat } from './file-stat';
import { fault, record } from './protocol';
import { type ResourcePolicy, resourceLimits } from './resource-policy';

export interface PackageCache {
  version: 1;
  files: Record<string, Uint8Array>;
}
interface CacheFilesystem {
  readdir(path: string): Promise<string[]>;
  lstat(path: string): Promise<FileStat>;
  readFile(path: string): Promise<string | Uint8Array>;
}
const contentPattern = /^content-v2\/sha512\/([a-f0-9]{2})\/([a-f0-9]{2})\/([a-f0-9]{124})$/;
const indexPattern = /^index-v5\/([a-f0-9]{2})\/([a-f0-9]{2})\/([a-f0-9]{60})$/;
const integrityPattern = /^sha512-[A-Za-z0-9+/]{86}==$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const HEX: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);
const DIGEST_CONCURRENCY = 32;
const WALK_CONCURRENCY = 32;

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

function toHex(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < view.length; i++) out += HEX[view[i]];
  return out;
}

export function packageCachePath(options: unknown): string {
  if (
    !record(options) ||
    Object.keys(options).some((key) => key !== 'path') ||
    typeof options.path !== 'string' ||
    !options.path.startsWith('/') ||
    options.path.includes('\\') ||
    options.path.includes('\0') ||
    options.path
      .split('/')
      .slice(1)
      .some((part) => !part || part === '.' || part === '..')
  )
    throw fault('EINVAL', 'Package cache path must be an absolute canonical directory');
  return options.path + '/_cacache';
}

async function digest(algorithm: string, bytes: Uint8Array): Promise<string> {
  try {
    return toHex(await crypto.subtle.digest(algorithm, toArrayBufferView(bytes)));
  } catch (error) {
    throw fault(
      'EIO',
      record(error) && typeof error.message === 'string'
        ? `Package cache digest failed: ${error.message}`
        : 'Package cache digest failed',
    );
  }
}

function contentPath(integrity: unknown): string {
  if (typeof integrity !== 'string' || !integrityPattern.test(integrity))
    throw fault('ENOSYS', 'Package cache requires a single SHA-512 integrity value');
  let raw: string;
  try {
    raw = atob(integrity.slice(7));
  } catch {
    throw fault('EINVAL', 'Invalid package cache integrity encoding');
  }
  if (raw.length !== 64 || btoa(raw) !== integrity.slice(7))
    throw fault('EINVAL', 'Invalid package cache integrity encoding');
  let hash = '';
  for (let i = 0; i < raw.length; i++) hash += HEX[raw.charCodeAt(i)];
  return 'content-v2/sha512/' + hash.slice(0, 2) + '/' + hash.slice(2, 4) + '/' + hash.slice(4);
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  signal.throwIfAborted();
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  let nextIndex = 0;
  let firstError: unknown;
  let failed = false;
  const lanes = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (!failed && !lifetime.aborted) {
        const index = nextIndex++;
        if (index >= items.length) return;
        try {
          await worker(items[index], lifetime);
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
            controller.abort(error);
          }
          return;
        }
      }
    }),
  );
  if (failed) throw firstError;
  signal.throwIfAborted();
}

interface IndexRecord {
  expectedKeyHash: string;
  parsedLines: Array<Record<string, unknown> | undefined>;
  verifiedKeys: Map<string, Promise<boolean>>;
}

type ValidationTask =
  | { kind: 'content'; bytes: Uint8Array; expected: string }
  | {
      kind: 'index-line';
      record: IndexRecord;
      lineIndex: number;
      expectedSha1: string;
      json: string;
    };

async function validatePackageCacheInternal(
  value: unknown,
  signal: AbortSignal,
  owned: boolean,
  policy: ResourcePolicy,
): Promise<PackageCache> {
  if (!record(value) || value.version !== 1 || !record(value.files) || Array.isArray(value.files))
    throw fault('EINVAL', 'Invalid package cache record');
  const limits = policy.snapshot;
  const files: Record<string, Uint8Array> = Object.create(null);
  const entries = Object.entries(value.files);
  if (entries.length > limits.packageCacheFiles)
    throw fault('E2BIG', 'Package cache has too many files');

  const tasks: ValidationTask[] = [];
  const rawIndices: Array<{ bytes: Uint8Array; expectedKeyHash: string }> = [];
  let total = 0;
  for (const [filename, bytes] of entries) {
    signal.throwIfAborted();
    const content = contentPattern.exec(filename);
    const index = content ? null : indexPattern.exec(filename);
    if (!(bytes instanceof Uint8Array) || (!content && !index))
      throw fault('EINVAL', 'Unsupported package cache file');
    total += bytes.byteLength;
    if (total > limits.packageCacheBytes)
      throw fault('E2BIG', `Package cache exceeds ${limits.packageCacheBytes} bytes`, {
        limit: limits.packageCacheBytes,
        actual: total,
      });
    // Snapshot external caller bytes before hashing to prevent TOCTOU mutation
    // and avoid retaining oversized backing buffers.
    const stored = owned && isOwnedTightBuffer(bytes) ? bytes : new Uint8Array(bytes);
    files[filename] = stored;
    if (content) {
      tasks.push({
        kind: 'content',
        bytes: stored,
        expected: content[1] + content[2] + content[3],
      });
    } else if (index) {
      rawIndices.push({
        bytes: stored,
        expectedKeyHash: index[1] + index[2] + index[3],
      });
    }
  }

  const indexRecords: IndexRecord[] = [];
  for (const raw of rawIndices) {
    signal.throwIfAborted();
    let lines: string[];
    try {
      lines = utf8Decoder.decode(toArrayBufferView(raw.bytes)).split('\n');
    } catch {
      throw fault('EINVAL', 'Package cache index is not valid UTF-8');
    }
    const parsedLines: Array<Record<string, unknown> | undefined> = [];
    const indexRecord: IndexRecord = {
      expectedKeyHash: raw.expectedKeyHash,
      parsedLines,
      verifiedKeys: new Map(),
    };
    let lineIndex = 0;
    for (const line of lines) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab !== 40) throw fault('EINTEGRITY', 'Package cache index checksum mismatch');
      parsedLines.push(undefined);
      tasks.push({
        kind: 'index-line',
        record: indexRecord,
        lineIndex: lineIndex++,
        expectedSha1: line.slice(0, tab),
        json: line.slice(tab + 1),
      });
    }
    indexRecords.push(indexRecord);
  }

  await runBounded(tasks, DIGEST_CONCURRENCY, signal, async (task, lifetime) => {
    lifetime.throwIfAborted();
    if (task.kind === 'content') {
      if ((await digest('SHA-512', task.bytes)) !== task.expected)
        throw fault('EINTEGRITY', 'Package cache content digest mismatch');
      return;
    }
    if ((await digest('SHA-1', utf8Encoder.encode(task.json))) !== task.expectedSha1)
      throw fault('EINTEGRITY', 'Package cache index checksum mismatch');
    lifetime.throwIfAborted();
    let entry: unknown;
    try {
      entry = JSON.parse(task.json);
    } catch {
      throw fault('EINVAL', 'Package cache index entry is not valid JSON');
    }
    if (!record(entry) || Array.isArray(entry) || typeof entry.key !== 'string')
      throw fault('EINTEGRITY', 'Package cache index key mismatch');
    const key = entry.key;
    let keyCheck = task.record.verifiedKeys.get(key);
    if (!keyCheck) {
      keyCheck = digest('SHA-256', utf8Encoder.encode(key)).then(
        (actual) => actual === task.record.expectedKeyHash,
      );
      task.record.verifiedKeys.set(key, keyCheck);
    }
    if (!(await keyCheck)) throw fault('EINTEGRITY', 'Package cache index key mismatch');
    task.record.parsedLines[task.lineIndex] = entry;
  });

  // Apply parsed entries in original line order so newer records and null tombstones win.
  for (const indexRecord of indexRecords) {
    const latest = new Map<string, Record<string, unknown>>();
    for (const entry of indexRecord.parsedLines) {
      if (!entry) continue;
      latest.set(entry.key as string, entry);
    }
    for (const entry of latest.values()) {
      if (entry.integrity === null) continue;
      const targetPath = contentPath(entry.integrity);
      const contentBytes = Object.hasOwn(files, targetPath) ? files[targetPath] : undefined;
      if (!contentBytes || typeof entry.size !== 'number' || entry.size !== contentBytes.byteLength)
        throw fault(
          'EINTEGRITY',
          'Package cache index references missing or incomplete content: expected ' +
            String(entry.size) +
            ' bytes, found ' +
            String(contentBytes?.byteLength) +
            ' at ' +
            targetPath,
        );
    }
  }
  signal.throwIfAborted();
  return { version: 1, files };
}

/** Validate immutable npm cacache content-v2/index-v5 before storage or publication. */
export async function validatePackageCache(
  value: unknown,
  signal: AbortSignal,
  policy: ResourcePolicy = resourceLimits(),
): Promise<PackageCache> {
  return validatePackageCacheInternal(value, signal, false, policy);
}

export async function capturePackageCache(
  fs: CacheFilesystem,
  root: string,
  signal: AbortSignal,
  policy: ResourcePolicy = resourceLimits(),
): Promise<PackageCache> {
  signal.throwIfAborted();
  const limits = policy.snapshot;
  const files: Record<string, Uint8Array> = Object.create(null);
  let statTotal = 0;
  let actualTotal = 0;
  let count = 0;

  // Only committed content and its index are persisted. npm tmp files and logs are excluded.
  const names = await fs.readdir(root);
  signal.throwIfAborted();
  const queue: string[] = [];
  for (const directory of ['index-v5', 'content-v2']) {
    if (names.includes(directory)) queue.push(directory);
  }

  let active = 0;
  let failed = false;
  let firstError: unknown;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const fail = (error: unknown) => {
    if (!failed) {
      failed = true;
      firstError = error;
    }
  };

  async function visit(relative: string): Promise<void> {
    signal.throwIfAborted();
    if (failed) return;
    if (++count > limits.packageCacheFiles)
      throw fault('E2BIG', 'Package cache has too many entries');
    const filename = root + '/' + relative;
    const stat = await fs.lstat(filename);
    signal.throwIfAborted();
    if (failed) return;
    if (stat.type === 'directory') {
      const children = await fs.readdir(filename);
      signal.throwIfAborted();
      if (failed) return;
      if (count + queue.length + children.length > limits.packageCacheFiles)
        throw fault('E2BIG', 'Package cache has too many entries');
      for (const name of children) {
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0'))
          throw fault('EPROTO', 'Invalid package cache directory listing');
        queue.push(relative + '/' + name);
      }
    } else if (stat.type === 'file') {
      if (!Number.isFinite(stat.size) || stat.size < 0)
        throw fault('EPROTO', 'Invalid package cache file size');
      statTotal += stat.size;
      if (statTotal > limits.packageCacheBytes)
        throw fault('E2BIG', `Package cache exceeds ${limits.packageCacheBytes} bytes`, {
          limit: limits.packageCacheBytes,
          actual: statTotal,
        });
      const bytes = await fs.readFile(filename);
      signal.throwIfAborted();
      if (failed) return;
      if (typeof bytes === 'string') throw fault('EPROTO', 'Package cache read must be binary');
      actualTotal += bytes.byteLength;
      if (actualTotal > limits.packageCacheBytes)
        throw fault('E2BIG', `Package cache exceeds ${limits.packageCacheBytes} bytes`, {
          limit: limits.packageCacheBytes,
          actual: actualTotal,
        });
      files[relative] = bytes;
    } else {
      throw fault('ENOSYS', 'Package cache cannot contain symbolic links');
    }
  }

  const onAbort = () => {
    fail(signal.reason);
    resolveDone();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const pump = () => {
    while (!failed && !signal.aborted && active < WALK_CONCURRENCY && queue.length > 0) {
      const relative = queue.pop()!;
      active++;
      void visit(relative).then(
        () => {
          active--;
          if (failed || signal.aborted) {
            if (active === 0) resolveDone();
            return;
          }
          pump();
          if (active === 0 && queue.length === 0) resolveDone();
        },
        (error: unknown) => {
          fail(error);
          active--;
          if (active === 0) resolveDone();
        },
      );
    }
    if (active === 0 && (failed || signal.aborted || queue.length === 0)) resolveDone();
  };

  try {
    pump();
    await done;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  if (failed) throw firstError;
  signal.throwIfAborted();
  return validatePackageCacheInternal({ version: 1, files }, signal, true, policy);
}
