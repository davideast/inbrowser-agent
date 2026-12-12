import {
  type PackageCacheStore,
  currentCacheLimits,
  defaultPackageCacheStore,
  packageCacheKey,
  validatePackageCacheStore,
  withCacheLimits,
} from './package-cache-store';
import { fault, record } from './protocol';
import type { ResourcePolicy } from './resource-policy';

const OPFS_NAMESPACE_SEGMENTS = ['inbrowser-node', 'package-cache', 'v1'] as const;
const OPFS_TARBALLS_DIR = 'tarballs';
const DEFAULT_OPFS_CONCURRENCY = 16;
const CLEANUP_GRACE_MS = 250;
const MAX_TIMEOUT_MS = 0x7fffffff;
const keyEncoder = new TextEncoder();
const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength',
)?.get;
const arrayBufferDetachedGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'detached',
)?.get;

const UNAVAILABLE_ERROR_NAMES = new Set([
  'SecurityError',
  'NotAllowedError',
  'NotSupportedError',
  'TypeError',
]);

let fallbackProbeSeq = 0;

/** Thin structural subset of a writable OPFS file stream (avoids DOM lib leakage in `.d.ts`). */
export interface OpfsWritableLike {
  write(data: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

/** Thin structural subset of an OPFS file handle. */
export interface OpfsFileLike {
  getFile(): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  createWritable?: () => Promise<OpfsWritableLike>;
}

/** Thin structural subset of an OPFS directory handle. */
export interface OpfsDirectoryLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

/** Thin structural subset of `navigator.storage`. */
export interface OpfsStorageProvider {
  getDirectory(): Promise<OpfsDirectoryLike>;
}

/** Supported built-in persistent tarball cache backends. */
export type PackageCacheBackend = 'indexeddb' | 'opfs' | 'auto';

export interface OpfsPackageCacheStoreOptions {
  /** Override the OPFS root provider (defaults to `navigator.storage`). */
  provider?: OpfsStorageProvider;
  /** Maximum concurrent OPFS operations inside batch hooks (default `16`). */
  concurrency?: number;
}

export interface AutoPackageCacheStoreOptions extends OpfsPackageCacheStoreOptions {
  /** Fallback store used when OPFS is unavailable or restricted (defaults to IndexedDB v2). */
  fallback?: PackageCacheStore;
}

/** Return true when `value` is one of the allowed `PackageCacheBackend` literals. */
export function isPackageCacheBackend(value: unknown): value is PackageCacheBackend {
  return value === 'indexeddb' || value === 'opfs' || value === 'auto';
}

/** Validate a `PackageCacheBackend` literal, throwing `EINVAL` otherwise. */
export function validatePackageCacheBackend(value: unknown): PackageCacheBackend {
  if (!isPackageCacheBackend(value)) {
    throw fault('EINVAL', "Package cache backend must be 'indexeddb', 'opfs', or 'auto'");
  }
  return value;
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const name: unknown = Reflect.get(error, 'name');
  return typeof name === 'string' ? name : undefined;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

function isNotFoundError(error: unknown): boolean {
  return errorName(error) === 'NotFoundError';
}

function isCorruptFileError(error: unknown): boolean {
  const name = errorName(error);
  return name === 'NotReadableError' || name === 'TypeMismatchError' || name === 'EncodingError';
}

function isInvalidModificationError(error: unknown): boolean {
  const name = errorName(error);
  return name === 'InvalidModificationError' || name === 'TypeMismatchError';
}

function isNoModificationAllowedError(error: unknown): boolean {
  return errorName(error) === 'NoModificationAllowedError';
}

function isArrayBufferDetached(buffer: ArrayBufferLike): boolean {
  if (!arrayBufferDetachedGetter) return false;
  try {
    return arrayBufferDetachedGetter.call(buffer) === true;
  } catch {
    // SharedArrayBuffer rejects ArrayBuffer.prototype.detached.
    return false;
  }
}

function readPlainArrayBufferByteLength(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (arrayBufferByteLengthGetter) {
    try {
      if (arrayBufferDetachedGetter && arrayBufferDetachedGetter.call(value) === true) {
        return undefined;
      }
      return arrayBufferByteLengthGetter.call(value) as number;
    } catch {
      return undefined;
    }
  }
  return value instanceof ArrayBuffer ? value.byteLength : undefined;
}

function isOpfsUnavailableError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if (errorCode(current) === 'ENOTSUP') return true;
    const name = errorName(current);
    if (name !== undefined && UNAVAILABLE_ERROR_NAMES.has(name)) return true;
    current = Reflect.get(current, 'cause');
  }
  return false;
}

function wrapOpfsError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason;
  const code = errorCode(error);
  if (
    code === 'ETIMEDOUT' ||
    code === 'EINVAL' ||
    code === 'ENOTSUP' ||
    code === 'EIO' ||
    code === 'E2BIG' ||
    code === 'ENOSPC' ||
    code === 'ABORT_ERR'
  ) {
    return error;
  }
  const name = errorName(error);
  if (name === 'NotSupportedError') {
    return Object.assign(fault('ENOTSUP', 'OPFS package cache is not supported'), { cause: error });
  }
  return Object.assign(fault('EIO', 'OPFS package cache operation failed: ' + (name ?? 'Error')), {
    cause: error,
  });
}

function computeDeadlineAt(limits: ResourcePolicy): number {
  const timeoutMs = limits.timers.storeMs;
  return Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
}

function cleanupGraceMs(limits: ResourcePolicy): number {
  const timeoutMs = limits.timers.storeMs;
  if (!Number.isFinite(timeoutMs)) return CLEANUP_GRACE_MS;
  return Math.min(CLEANUP_GRACE_MS, Math.max(10, timeoutMs));
}

function waitForCleanup(task: Promise<void>, limits: ResourcePolicy): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve();
    }, cleanupGraceMs(limits));
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    task.then(finish, finish);
  });
}

function raceWithDeadline<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
  deadlineAt: number,
  timeoutMessage: string,
  onLateResolve?: (value: T, reason: unknown) => void,
  onCancel?: (reason: unknown) => void,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const initialRemaining = Number.isFinite(deadlineAt)
    ? deadlineAt - Date.now()
    : Number.POSITIVE_INFINITY;
  if (initialRemaining <= 0) {
    return Promise.reject(fault('ETIMEDOUT', timeoutMessage));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let cancelReason: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const cleanup = () => {
      clearTimer();
      signal.removeEventListener('abort', onAbort);
    };
    const cancel = (reason: unknown) => {
      if (settled) return;
      settled = true;
      cancelReason = reason;
      cleanup();
      if (onCancel) {
        try {
          onCancel(reason);
        } catch {
          // Ignore secondary cancellation cleanup errors.
        }
      }
      reject(reason);
    };
    const scheduleTimer = (remaining: number) => {
      if (!Number.isFinite(remaining)) return;
      const delay = Math.min(remaining, MAX_TIMEOUT_MS);
      timer = setTimeout(() => {
        timer = undefined;
        if (settled) return;
        const left = deadlineAt - Date.now();
        if (left > 0) {
          scheduleTimer(left);
          return;
        }
        cancel(fault('ETIMEDOUT', timeoutMessage));
      }, delay);
    };
    const onAbort = () => cancel(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    scheduleTimer(initialRemaining);

    let pending: Promise<T>;
    try {
      pending = start();
    } catch (error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
      return;
    }
    Promise.resolve(pending).then(
      (value) => {
        if (settled) {
          if (onLateResolve) {
            try {
              onLateResolve(value, cancelReason);
            } catch {
              // Ignore secondary late-resolution cleanup errors.
            }
          }
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function resolveConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_OPFS_CONCURRENCY;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw fault('EINVAL', 'OPFS package cache concurrency must be a positive safe integer');
  }
  return value;
}

function validateProvider(providerRaw: unknown): OpfsStorageProvider {
  if (
    !record(providerRaw) ||
    Array.isArray(providerRaw) ||
    typeof providerRaw.getDirectory !== 'function'
  ) {
    throw fault('EINVAL', 'OPFS storage provider must expose getDirectory()');
  }
  return providerRaw as unknown as OpfsStorageProvider;
}

function validateOpfsOptions(
  options: OpfsPackageCacheStoreOptions | undefined,
  allowFallback: boolean,
): {
  provider: OpfsStorageProvider | undefined;
  concurrency: number;
  fallback: PackageCacheStore | undefined;
} {
  if (options === undefined) {
    return { provider: undefined, concurrency: DEFAULT_OPFS_CONCURRENCY, fallback: undefined };
  }
  if (!record(options) || Array.isArray(options)) {
    throw fault('EINVAL', 'Invalid OPFS package cache options');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'provider' && key !== 'concurrency' && !(allowFallback && key === 'fallback')) {
      throw fault('EINVAL', 'Invalid OPFS package cache options');
    }
  }
  const providerRaw: unknown = options.provider;
  const provider = providerRaw !== undefined ? validateProvider(providerRaw) : undefined;
  const fallbackRaw: unknown = allowFallback ? options.fallback : undefined;
  const fallback = fallbackRaw !== undefined ? validatePackageCacheStore(fallbackRaw) : undefined;
  return {
    provider,
    concurrency: resolveConcurrency(options.concurrency as number | undefined),
    fallback,
  };
}

function isDirectoryLike(value: unknown): value is OpfsDirectoryLike {
  return (
    record(value) &&
    typeof value.getDirectoryHandle === 'function' &&
    typeof value.getFileHandle === 'function' &&
    typeof value.removeEntry === 'function'
  );
}

function defaultBrowserOpfsProvider(): OpfsStorageProvider | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const storage: unknown = Reflect.get(navigator, 'storage');
  if (!record(storage)) return undefined;
  const getDirectory: unknown = Reflect.get(storage, 'getDirectory');
  if (typeof getDirectory !== 'function') return undefined;
  return {
    getDirectory: () =>
      Promise.resolve(Reflect.apply(getDirectory, storage, []) as OpfsDirectoryLike),
  };
}

function globalFileHandleCreateWritableStatus(): 'supported' | 'unsupported' | 'unknown' {
  const ctor: unknown = Reflect.get(globalThis, 'FileSystemFileHandle');
  if (typeof ctor !== 'function') return 'unknown';
  const proto: unknown = Reflect.get(ctor, 'prototype');
  if (!record(proto)) return 'unsupported';
  return typeof Reflect.get(proto, 'createWritable') === 'function' ? 'supported' : 'unsupported';
}

function nextProbeFilename(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `.opfs-probe-${crypto.randomUUID()}`;
  }
  fallbackProbeSeq += 1;
  return `.opfs-probe-${Date.now().toString(36)}-${fallbackProbeSeq.toString(36)}`;
}

function copyTightBytes(value: unknown, limits: ResourcePolicy): Uint8Array<ArrayBuffer> {
  if (!(value instanceof Uint8Array)) {
    throw fault('EINVAL', 'Package cache value must be a Uint8Array');
  }
  if (isArrayBufferDetached(value.buffer)) {
    throw fault('EINVAL', 'Package cache value buffer is detached');
  }
  const archiveLimit = limits.install.archiveBytes;
  if (value.byteLength > archiveLimit) {
    throw fault('E2BIG', `Package archive exceeds ${archiveLimit} bytes`, {
      limit: archiveLimit,
      actual: value.byteLength,
    });
  }
  // Snapshot into a tight ArrayBuffer-backed copy so caller mutations and
  // SharedArrayBuffer views cannot corrupt or break OPFS writable.write().
  try {
    const out = new Uint8Array(value.byteLength);
    out.set(value);
    return out;
  } catch {
    throw fault('EINVAL', 'Package cache value must be a readable Uint8Array');
  }
}

function validateAndDeduplicateKeys(keys: readonly string[]): string[] {
  if (!Array.isArray(keys)) {
    throw fault('EINVAL', 'Package cache keys must be an array');
  }
  const unique = new Set<string>();
  for (const key of keys) {
    unique.add(packageCacheKey(key));
  }
  return [...unique];
}

function validateAndDeduplicateEntries(
  entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
  limits: ResourcePolicy,
): Array<readonly [string, Uint8Array<ArrayBuffer>]> {
  if (!Array.isArray(entries)) {
    throw fault('EINVAL', 'Package cache entries must be an array');
  }
  const totalCap = Math.max(limits.snapshot.packageCacheBytes, limits.install.archiveBytes);
  let total = 0;
  const deduped = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const pair of entries) {
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw fault('EINVAL', 'Package cache entry must be a [key, value] tuple');
    }
    const validKey = packageCacheKey(pair[0]);
    const prev = deduped.get(validKey);
    if (prev) {
      total -= prev.byteLength;
      deduped.delete(validKey);
    }
    const incomingLen = pair[1] instanceof Uint8Array ? pair[1].byteLength : 0;
    if (total + incomingLen > totalCap && incomingLen <= limits.install.archiveBytes) {
      throw fault('E2BIG', `Package tarball cache write exceeds ${totalCap} bytes`, {
        limit: totalCap,
        actual: total + incomingLen,
      });
    }
    const copy = copyTightBytes(pair[1], limits);
    total += copy.byteLength;
    deduped.set(validKey, copy);
  }
  return [...deduped.entries()];
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T, batchSignal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  signal.throwIfAborted();
  const batch = new AbortController();
  const onParentAbort = () => batch.abort(signal.reason);
  signal.addEventListener('abort', onParentAbort, { once: true });
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;
  const limit = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: limit }, async () => {
    while (!batch.signal.aborted) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await worker(items[index]!, batch.signal);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = signal.aborted ? signal.reason : error;
          batch.abort(firstError);
        }
        return;
      }
    }
  });
  try {
    await Promise.allSettled(runners);
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }
  if (signal.aborted) throw signal.reason;
  if (hasError) throw firstError;
}

/**
 * Derive a deterministic ASCII filename (`t-<64-hex>.bin`) from a validated
 * `packageCacheKey(key)` using Web Crypto SHA-256 over its UTF-8 encoding.
 */
export async function opfsTarballFilename(
  key: string,
  signal?: AbortSignal,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<string> {
  const validKey = packageCacheKey(key);
  if (signal?.aborted) throw signal.reason;
  if (typeof crypto === 'undefined' || typeof crypto.subtle?.digest !== 'function') {
    throw fault('ENOTSUP', 'Web Crypto SHA-256 is unavailable');
  }
  const encoded = keyEncoder.encode(validKey);
  const runDigest = () => crypto.subtle.digest('SHA-256', encoded);
  const digest =
    signal !== undefined || Number.isFinite(deadlineAt)
      ? await raceWithDeadline(
          runDigest,
          signal ?? new AbortController().signal,
          deadlineAt,
          'OPFS package cache key digest timed out',
        )
      : await runDigest();
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `t-${hex}.bin`;
}

async function openRootDirectory(
  provider: OpfsStorageProvider,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<OpfsDirectoryLike> {
  const root = await raceWithDeadline(
    () => provider.getDirectory(),
    signal,
    deadlineAt,
    'OPFS package cache root open timed out',
  );
  if (!isDirectoryLike(root)) {
    throw fault('ENOTSUP', 'OPFS root directory handle is invalid');
  }
  return root;
}

async function openNamespaceDirectory(
  provider: OpfsStorageProvider,
  create: boolean,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<OpfsDirectoryLike | undefined> {
  let dir = await openRootDirectory(provider, signal, deadlineAt);
  for (const segment of OPFS_NAMESPACE_SEGMENTS) {
    try {
      dir = await raceWithDeadline(
        () => dir.getDirectoryHandle(segment, create ? { create: true } : { create: false }),
        signal,
        deadlineAt,
        'OPFS package cache directory open timed out',
      );
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (!create && isNotFoundError(error)) return undefined;
      throw error;
    }
    if (!isDirectoryLike(dir)) {
      throw fault('ENOTSUP', 'OPFS directory handle is invalid');
    }
  }
  return dir;
}

async function openTarballsDirectory(
  provider: OpfsStorageProvider,
  create: boolean,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<OpfsDirectoryLike | undefined> {
  const namespaceDir = await openNamespaceDirectory(provider, create, signal, deadlineAt);
  if (!namespaceDir) return undefined;
  try {
    const tarballsDir = await raceWithDeadline(
      () =>
        namespaceDir.getDirectoryHandle(
          OPFS_TARBALLS_DIR,
          create ? { create: true } : { create: false },
        ),
      signal,
      deadlineAt,
      'OPFS package cache directory open timed out',
    );
    if (!isDirectoryLike(tarballsDir)) {
      throw fault('ENOTSUP', 'OPFS directory handle is invalid');
    }
    return tarballsDir;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (!create && isNotFoundError(error)) return undefined;
    throw error;
  }
}

interface FileLockToken {
  superseded: boolean;
  readers: number;
  pendingLate: number;
  holdUntil?: Promise<void>;
}

interface LockRegistry {
  fileLocks: Map<string, Promise<void>>;
  latestOp: Map<string, FileLockToken>;
  zeroByteFiles: Set<string>;
}

const defaultBrowserLockRegistry: LockRegistry = {
  fileLocks: new Map(),
  latestOp: new Map(),
  zeroByteFiles: new Set(),
};
const providerLockRegistries = new WeakMap<OpfsStorageProvider, LockRegistry>();

function lockRegistryFor(provider: OpfsStorageProvider | undefined): LockRegistry {
  if (!provider) return defaultBrowserLockRegistry;
  let registry = providerLockRegistries.get(provider);
  if (!registry) {
    registry = {
      fileLocks: new Map(),
      latestOp: new Map(),
      zeroByteFiles: new Set(),
    };
    providerLockRegistries.set(provider, registry);
  }
  return registry;
}

function maybeDropToken(registry: LockRegistry, filename: string, token: FileLockToken): void {
  if (
    token.readers === 0 &&
    token.pendingLate === 0 &&
    token.holdUntil === undefined &&
    !registry.fileLocks.has(filename) &&
    registry.latestOp.get(filename) === token
  ) {
    registry.latestOp.delete(filename);
  }
}

interface InternalOpfsStore {
  store: PackageCacheStore;
  getUnique(
    unique: readonly string[],
    signal: AbortSignal,
    deadlineAt: number,
    limits: ResourcePolicy,
  ): Promise<Map<string, Uint8Array>>;
  putNormalized(
    normalized: ReadonlyArray<readonly [string, Uint8Array<ArrayBuffer>]>,
    signal: AbortSignal,
    deadlineAt: number,
    limits: ResourcePolicy,
  ): Promise<void>;
  deleteUnique(unique: readonly string[], signal: AbortSignal, deadlineAt: number): Promise<void>;
}

function createOpfsStoreInternal(
  explicitProvider: OpfsStorageProvider | undefined,
  concurrency: number,
): InternalOpfsStore {
  const registry = lockRegistryFor(explicitProvider);
  const { fileLocks, latestOp, zeroByteFiles } = registry;
  const abortedStreams = new WeakSet<OpfsWritableLike>();

  const requireProvider = (signal: AbortSignal): OpfsStorageProvider => {
    if (explicitProvider) return explicitProvider;
    let resolved: OpfsStorageProvider | undefined;
    try {
      resolved = defaultBrowserOpfsProvider();
    } catch (error) {
      throw wrapOpfsError(error, signal);
    }
    if (!resolved) {
      throw fault('ENOTSUP', 'OPFS is unavailable');
    }
    return resolved;
  };

  const waitForActiveWriter = async (
    filename: string,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<void> => {
    while (true) {
      const pending = fileLocks.get(filename);
      if (!pending) return;
      await raceWithDeadline(
        () => pending,
        signal,
        deadlineAt,
        'OPFS package cache operation timed out',
      );
      signal.throwIfAborted();
      if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
        throw fault('ETIMEDOUT', 'OPFS package cache operation timed out');
      }
    }
  };

  const withFileLock = async <T>(
    filename: string,
    signal: AbortSignal,
    deadlineAt: number,
    fn: (op: FileLockToken) => Promise<T>,
    guard?: FileLockToken,
  ): Promise<T | undefined> => {
    while (true) {
      const pending = fileLocks.get(filename);
      if (!pending) break;
      await raceWithDeadline(
        () => pending,
        signal,
        deadlineAt,
        'OPFS package cache operation timed out',
      );
      signal.throwIfAborted();
      if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
        throw fault('ETIMEDOUT', 'OPFS package cache operation timed out');
      }
    }
    if (guard !== undefined && guard.superseded) return undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fileLocks.set(filename, gate);
    const previousOp = latestOp.get(filename);
    if (previousOp) previousOp.superseded = true;
    const op: FileLockToken = { superseded: false, readers: 0, pendingLate: 0 };
    latestOp.set(filename, op);
    try {
      return await fn(op);
    } finally {
      if (fileLocks.get(filename) === gate) {
        fileLocks.delete(filename);
      }
      if (op.holdUntil) {
        const dropOp = () => {
          op.holdUntil = undefined;
          maybeDropToken(registry, filename, op);
        };
        op.holdUntil.then(dropOp, dropOp);
      } else {
        maybeDropToken(registry, filename, op);
      }
      release();
    }
  };

  const removeFileEntry = async (
    dir: OpfsDirectoryLike,
    filename: string,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<void> => {
    try {
      await raceWithDeadline(
        () => dir.removeEntry(filename),
        signal,
        deadlineAt,
        'OPFS package cache delete timed out',
      );
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (isNotFoundError(error)) return;
      if (isInvalidModificationError(error)) {
        try {
          await raceWithDeadline(
            () => dir.removeEntry(filename, { recursive: true }),
            signal,
            deadlineAt,
            'OPFS package cache delete timed out',
          );
          return;
        } catch (retryError) {
          if (signal.aborted) throw signal.reason;
          if (isNotFoundError(retryError)) return;
          throw retryError;
        }
      }
      throw error;
    }
  };

  const evictBestEffort = async (
    dir: OpfsDirectoryLike,
    filename: string,
    observedOp: FileLockToken,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<void> => {
    try {
      await withFileLock(
        filename,
        signal,
        deadlineAt,
        async () => {
          await removeFileEntry(dir, filename, signal, deadlineAt);
          zeroByteFiles.delete(filename);
        },
        observedOp,
      );
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      void error;
    }
  };

  const readOne = async (
    dir: OpfsDirectoryLike,
    key: string,
    signal: AbortSignal,
    deadlineAt: number,
    archiveLimit: number,
    budget?: { remaining: number; truncated: boolean },
  ): Promise<Uint8Array | undefined> => {
    if (budget?.truncated) return undefined;
    const filename = await opfsTarballFilename(key, signal, deadlineAt);
    while (true) {
      const pending = fileLocks.get(filename);
      if (!pending) break;
      await waitForActiveWriter(filename, signal, deadlineAt);
    }
    let marker = latestOp.get(filename);
    if (!marker) {
      marker = { superseded: false, readers: 0, pendingLate: 0 };
      latestOp.set(filename, marker);
    }
    marker.readers += 1;
    let reserved = 0;
    let kept = false;
    try {
      let fileHandle: OpfsFileLike;
      try {
        fileHandle = await raceWithDeadline(
          () => dir.getFileHandle(filename),
          signal,
          deadlineAt,
          'OPFS package cache file open timed out',
        );
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (isNotFoundError(error)) return undefined;
        if (isCorruptFileError(error)) {
          await evictBestEffort(dir, filename, marker, signal, deadlineAt);
          return undefined;
        }
        throw wrapOpfsError(error, signal);
      }
      if (!record(fileHandle) || typeof fileHandle.getFile !== 'function') {
        throw fault('ENOTSUP', 'OPFS file handle is invalid');
      }
      let file: { size: number; arrayBuffer(): Promise<ArrayBuffer> };
      let reportedSize: unknown;
      try {
        file = await raceWithDeadline(
          () => fileHandle.getFile(),
          signal,
          deadlineAt,
          'OPFS package cache stat timed out',
        );
        reportedSize = record(file) ? file.size : undefined;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (isNotFoundError(error)) return undefined;
        if (isCorruptFileError(error)) {
          await evictBestEffort(dir, filename, marker, signal, deadlineAt);
          return undefined;
        }
        throw wrapOpfsError(error, signal);
      }
      if (
        !record(file) ||
        typeof reportedSize !== 'number' ||
        !Number.isFinite(reportedSize) ||
        reportedSize < 0 ||
        reportedSize > archiveLimit
      ) {
        await evictBestEffort(dir, filename, marker, signal, deadlineAt);
        return undefined;
      }
      if (typeof file.arrayBuffer !== 'function') {
        throw fault('ENOTSUP', 'OPFS file object does not expose arrayBuffer()');
      }
      if (budget) {
        if (reportedSize > budget.remaining) {
          budget.truncated = true;
          return undefined;
        }
        reserved = Math.ceil(reportedSize);
        budget.remaining -= reserved;
      }
      let buffer: ArrayBuffer;
      try {
        buffer = await raceWithDeadline(
          () => file.arrayBuffer(),
          signal,
          deadlineAt,
          'OPFS package cache read timed out',
        );
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (isNotFoundError(error)) return undefined;
        if (isCorruptFileError(error)) {
          await evictBestEffort(dir, filename, marker, signal, deadlineAt);
          return undefined;
        }
        throw wrapOpfsError(error, signal);
      }
      const byteLength = readPlainArrayBufferByteLength(buffer);
      if (byteLength === undefined || byteLength > archiveLimit) {
        await evictBestEffort(dir, filename, marker, signal, deadlineAt);
        return undefined;
      }
      if (budget) {
        // Peer overflow may flip budget.truncated while arrayBuffer() awaits, but
        // this read's reservation already guarantees it fits inside totalLimit.
        if (byteLength > budget.remaining + reserved) {
          budget.truncated = true;
          return undefined;
        }
        budget.remaining += reserved - byteLength;
        reserved = byteLength;
        kept = true;
      }
      if (byteLength === 0 && !marker.superseded && !fileLocks.has(filename)) {
        zeroByteFiles.add(filename);
      }
      return new Uint8Array(buffer);
    } finally {
      if (budget && reserved > 0 && !kept) budget.remaining += reserved;
      marker.readers -= 1;
      maybeDropToken(registry, filename, marker);
    }
  };

  const writeOne = async (
    dir: OpfsDirectoryLike,
    key: string,
    bytes: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
    deadlineAt: number,
    limits: ResourcePolicy,
  ): Promise<void> => {
    const filename = await opfsTarballFilename(key, signal, deadlineAt);
    await withFileLock(filename, signal, deadlineAt, async (op) => {
      let hadCommittedZero = zeroByteFiles.has(filename);
      let fileHandle: OpfsFileLike | undefined;
      let writable: OpfsWritableLike | undefined;
      let committed = false;
      let lastCleanup: Promise<void> | undefined;

      const startCleanup = (
        reason: unknown,
        targetWritable?: OpfsWritableLike,
        forceHandleCheck = false,
      ): Promise<void> => {
        const stream = targetWritable ?? writable;
        const shouldAbortStream =
          stream !== undefined &&
          !committed &&
          typeof stream.abort === 'function' &&
          !abortedStreams.has(stream);
        if (!shouldAbortStream && !forceHandleCheck && lastCleanup && !targetWritable) {
          return lastCleanup;
        }
        if (shouldAbortStream && stream) {
          abortedStreams.add(stream);
        }
        const lockContention = stream === undefined && isNoModificationAllowedError(reason);
        const task = (async () => {
          if (shouldAbortStream && stream && typeof stream.abort === 'function') {
            try {
              // Runs synchronously up to the first await so abort() is invoked immediately.
              await stream.abort(reason);
            } catch {
              // Ignore secondary abort errors (stream already closing or aborted).
            }
          }
          if (!committed && !op.superseded && !hadCommittedZero && !lockContention && fileHandle) {
            try {
              const existing = await fileHandle.getFile();
              if (!op.superseded && existing.size === 0) {
                await dir.removeEntry(filename);
              }
            } catch {
              // Best-effort cleanup of newly created 0-byte placeholder file.
            }
          }
        })();
        lastCleanup = task;
        return task;
      };

      const trackLateStep = async <T>(
        start: () => Promise<T>,
        timeoutMessage: string,
        onLateResolve: (value: T, reason: unknown) => Promise<void>,
      ): Promise<T> => {
        op.pendingLate += 1;
        let released = false;
        let lateHandled = false;
        let rawPromise: Promise<T> | undefined;
        const releaseLate = () => {
          if (released) return;
          released = true;
          op.pendingLate -= 1;
          maybeDropToken(registry, filename, op);
        };
        try {
          const result = await raceWithDeadline(
            () => {
              rawPromise = Promise.resolve(start());
              return rawPromise;
            },
            signal,
            deadlineAt,
            timeoutMessage,
            (value, reason) => {
              lateHandled = true;
              onLateResolve(value, reason).then(releaseLate, releaseLate);
            },
          );
          releaseLate();
          return result;
        } catch (error) {
          if (!lateHandled) {
            if (rawPromise) {
              rawPromise.then(
                () => {
                  if (!lateHandled) releaseLate();
                },
                () => {
                  if (!lateHandled) releaseLate();
                },
              );
            } else {
              releaseLate();
            }
          }
          throw error;
        }
      };

      const openFileHandleForWrite = () =>
        trackLateStep(
          () => dir.getFileHandle(filename, { create: true }),
          'OPFS package cache file open timed out',
          (lateHandle, reason) => {
            fileHandle = lateHandle;
            return startCleanup(reason, undefined, true);
          },
        );

      try {
        try {
          fileHandle = await openFileHandleForWrite();
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          if (errorName(error) !== 'TypeMismatchError') throw error;
          await removeFileEntry(dir, filename, signal, deadlineAt);
          zeroByteFiles.delete(filename);
          hadCommittedZero = false;
          fileHandle = await openFileHandleForWrite();
        }
        if (!record(fileHandle) || typeof fileHandle.createWritable !== 'function') {
          throw fault('ENOTSUP', 'OPFS createWritable is unavailable');
        }
        const openWritable = fileHandle.createWritable.bind(fileHandle);
        writable = await trackLateStep(
          () => openWritable(),
          'OPFS package cache writable open timed out',
          (lateWritable, reason) => startCleanup(reason, lateWritable),
        );
        if (
          !record(writable) ||
          typeof writable.write !== 'function' ||
          typeof writable.close !== 'function'
        ) {
          throw fault('ENOTSUP', 'OPFS writable stream is invalid');
        }
        const activeWritable = writable;
        await raceWithDeadline(
          () => activeWritable.write(bytes),
          signal,
          deadlineAt,
          'OPFS package cache write timed out',
          undefined,
          (reason) => {
            void startCleanup(reason, activeWritable);
          },
        );
        await raceWithDeadline(
          () => activeWritable.close(),
          signal,
          deadlineAt,
          'OPFS package cache close timed out',
          undefined,
          (reason) => {
            void startCleanup(reason, activeWritable);
          },
        );
        committed = true;
        if (bytes.byteLength === 0) {
          zeroByteFiles.add(filename);
        } else {
          zeroByteFiles.delete(filename);
        }
      } catch (error) {
        const cleanupTask = startCleanup(error);
        op.holdUntil = cleanupTask;
        await waitForCleanup(cleanupTask, limits);
        throw wrapOpfsError(error, signal);
      }
    });
  };

  const deleteOne = async (
    dir: OpfsDirectoryLike,
    key: string,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<void> => {
    const filename = await opfsTarballFilename(key, signal, deadlineAt);
    await withFileLock(filename, signal, deadlineAt, async () => {
      try {
        await removeFileEntry(dir, filename, signal, deadlineAt);
        zeroByteFiles.delete(filename);
      } catch (error) {
        throw wrapOpfsError(error, signal);
      }
    });
  };

  const getUnique = async (
    unique: readonly string[],
    signal: AbortSignal,
    deadlineAt: number,
    limits: ResourcePolicy,
  ): Promise<Map<string, Uint8Array>> => {
    const hits = new Map<string, Uint8Array>();
    if (unique.length === 0) return hits;
    const provider = requireProvider(signal);
    let dir: OpfsDirectoryLike | undefined;
    try {
      dir = await openTarballsDirectory(provider, false, signal, deadlineAt);
    } catch (error) {
      throw wrapOpfsError(error, signal);
    }
    if (!dir) return hits;
    const tarballsDir = dir;
    const archiveLimit = limits.install.archiveBytes;
    const totalLimit = Math.max(
      limits.install.packageBytes,
      limits.snapshot.packageCacheBytes,
      archiveLimit,
    );
    const budget = { remaining: totalLimit, truncated: false };
    await runBounded(unique, concurrency, signal, async (key, batchSignal) => {
      if (budget.truncated) return;
      const value = await readOne(tarballsDir, key, batchSignal, deadlineAt, archiveLimit, budget);
      if (value !== undefined) hits.set(key, value);
    });
    return hits;
  };

  const putNormalized = async (
    normalized: ReadonlyArray<readonly [string, Uint8Array<ArrayBuffer>]>,
    signal: AbortSignal,
    deadlineAt: number,
    limits: ResourcePolicy,
  ): Promise<void> => {
    if (normalized.length === 0) return;
    const provider = requireProvider(signal);
    let dir: OpfsDirectoryLike | undefined;
    try {
      dir = await openTarballsDirectory(provider, true, signal, deadlineAt);
    } catch (error) {
      throw wrapOpfsError(error, signal);
    }
    if (!dir) throw fault('EIO', 'OPFS package cache directory open failed');
    const tarballsDir = dir;
    await runBounded(normalized, concurrency, signal, async ([key, bytes], batchSignal) => {
      await writeOne(tarballsDir, key, bytes, batchSignal, deadlineAt, limits);
    });
  };

  const deleteUnique = async (
    unique: readonly string[],
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<void> => {
    if (unique.length === 0) return;
    const provider = requireProvider(signal);
    let dir: OpfsDirectoryLike | undefined;
    try {
      dir = await openTarballsDirectory(provider, false, signal, deadlineAt);
    } catch (error) {
      throw wrapOpfsError(error, signal);
    }
    if (!dir) return;
    const tarballsDir = dir;
    await runBounded(unique, concurrency, signal, async (key, batchSignal) => {
      await deleteOne(tarballsDir, key, batchSignal, deadlineAt);
    });
  };

  const getMany = async (
    keys: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, Uint8Array>> => {
    const limits = currentCacheLimits();
    signal.throwIfAborted();
    const unique = validateAndDeduplicateKeys(keys);
    if (unique.length === 0) return new Map();
    return await getUnique(unique, signal, computeDeadlineAt(limits), limits);
  };

  const putMany = async (
    entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
    signal: AbortSignal,
  ): Promise<void> => {
    const limits = currentCacheLimits();
    signal.throwIfAborted();
    const normalized = validateAndDeduplicateEntries(entries, limits);
    if (normalized.length === 0) return;
    await putNormalized(normalized, signal, computeDeadlineAt(limits), limits);
  };

  const deleteMany = async (keys: readonly string[], signal: AbortSignal): Promise<void> => {
    const limits = currentCacheLimits();
    signal.throwIfAborted();
    const unique = validateAndDeduplicateKeys(keys);
    if (unique.length === 0) return;
    await deleteUnique(unique, signal, computeDeadlineAt(limits));
  };

  return {
    getUnique,
    putNormalized,
    deleteUnique,
    store: {
      async get(key: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
        const limits = currentCacheLimits();
        signal.throwIfAborted();
        const validKey = packageCacheKey(key);
        const hits = await getUnique([validKey], signal, computeDeadlineAt(limits), limits);
        return hits.get(validKey);
      },
      async put(key: string, value: Uint8Array, signal: AbortSignal): Promise<void> {
        const limits = currentCacheLimits();
        signal.throwIfAborted();
        const validKey = packageCacheKey(key);
        const copy = copyTightBytes(value, limits);
        await putNormalized([[validKey, copy]], signal, computeDeadlineAt(limits), limits);
      },
      async delete(key: string, signal: AbortSignal): Promise<void> {
        const limits = currentCacheLimits();
        signal.throwIfAborted();
        const validKey = packageCacheKey(key);
        await deleteUnique([validKey], signal, computeDeadlineAt(limits));
      },
      getMany,
      putMany,
      deleteMany,
      async clear(signal: AbortSignal): Promise<void> {
        const limits = currentCacheLimits();
        signal.throwIfAborted();
        await withCacheLimits(limits, () => clearOpfsPackageCache(signal, explicitProvider));
      },
    },
  };
}

/**
 * Create a host-thread async OPFS-backed tarball store storing content-addressed
 * binaries under `inbrowser-node/package-cache/v1/tarballs/t-<sha256>.bin`.
 * Unlike IndexedDB v3, cross-write LRU eviction is not performed because
 * `OpfsDirectoryLike` is iteration-free; per-write caps and `clear()` bound use.
 */
export function createOpfsPackageCacheStore(
  options?: OpfsPackageCacheStoreOptions,
): PackageCacheStore {
  const { provider, concurrency } = validateOpfsOptions(options, false);
  return createOpfsStoreInternal(provider, concurrency).store;
}

interface PendingProbe {
  promise: Promise<'opfs' | 'fallback'>;
  controller: AbortController;
  waiters: number;
}

/**
 * Create an automatic `PackageCacheStore` that probes OPFS once lazily and
 * latches cleanly onto IndexedDB v2 (or a supplied fallback store) when OPFS
 * is unavailable, lacks `createWritable` (for example Safari), or rejects with
 * a permission/environment error (`SecurityError`, `NotAllowedError`,
 * `NotSupportedError`, `TypeError`).
 */
export function createAutoPackageCacheStore(
  options?: AutoPackageCacheStoreOptions,
): PackageCacheStore {
  const {
    provider: explicitProvider,
    concurrency,
    fallback: explicitFallback,
  } = validateOpfsOptions(options, true);
  const opfs = createOpfsStoreInternal(explicitProvider, concurrency);
  const resolveFallback = (): PackageCacheStore => explicitFallback ?? defaultPackageCacheStore;

  let latched: 'opfs' | 'fallback' | undefined;
  let activeProbe: PendingProbe | undefined;

  const runProbe = async (
    probeSignal: AbortSignal,
    limits: ResourcePolicy,
  ): Promise<'opfs' | 'fallback'> => {
    try {
      const status = globalFileHandleCreateWritableStatus();
      if (status === 'unsupported') return 'fallback';
      const provider = explicitProvider ?? defaultBrowserOpfsProvider();
      if (!provider) return 'fallback';
      if (typeof crypto === 'undefined' || typeof crypto.subtle?.digest !== 'function') {
        return 'fallback';
      }
      const needHandleProbe = explicitProvider !== undefined || status === 'unknown';
      if (!needHandleProbe) {
        await openRootDirectory(provider, probeSignal, Number.POSITIVE_INFINITY);
        return 'opfs';
      }
      const namespaceDir = await openNamespaceDirectory(
        provider,
        true,
        probeSignal,
        Number.POSITIVE_INFINITY,
      );
      if (!namespaceDir) return 'fallback';
      const probeName = nextProbeFilename();
      const removeProbe = async () => {
        try {
          await namespaceDir.removeEntry(probeName);
        } catch {
          // Best-effort probe cleanup.
        }
      };
      let created = false;
      try {
        const handle = await raceWithDeadline(
          () => namespaceDir.getFileHandle(probeName, { create: true }),
          probeSignal,
          Number.POSITIVE_INFINITY,
          'OPFS capability probe timed out',
          () => {
            void removeProbe();
          },
        );
        created = true;
        return record(handle) && typeof handle.createWritable === 'function' ? 'opfs' : 'fallback';
      } finally {
        if (created) {
          await waitForCleanup(removeProbe(), limits);
        }
      }
    } catch (error) {
      if (probeSignal.aborted) throw probeSignal.reason;
      if (isOpfsUnavailableError(error)) return 'fallback';
      throw wrapOpfsError(error, probeSignal);
    }
  };

  const ensureMode = async (
    signal: AbortSignal,
    deadlineAt: number,
    limits: ResourcePolicy,
  ): Promise<'opfs' | 'fallback'> => {
    signal.throwIfAborted();
    if (latched !== undefined) return latched;
    let probe = activeProbe;
    if (!probe) {
      const controller = new AbortController();
      const created: PendingProbe = {
        controller,
        waiters: 0,
        promise: runProbe(controller.signal, limits).then(
          (mode) => {
            if (activeProbe === created) activeProbe = undefined;
            if (latched === undefined) latched = mode;
            return latched;
          },
          (error) => {
            if (activeProbe === created) activeProbe = undefined;
            throw error;
          },
        ),
      };
      // Prevent unhandled rejections if all waiters cancel before the probe rejects.
      created.promise.catch(() => {});
      activeProbe = created;
      probe = created;
    }
    probe.waiters += 1;
    let released = false;
    const releaseWaiter = (abortReason?: unknown, shouldAbort = false) => {
      if (released) return;
      released = true;
      probe.waiters -= 1;
      if (shouldAbort && probe.waiters === 0) {
        if (activeProbe === probe) activeProbe = undefined;
        probe.controller.abort(abortReason);
      }
    };
    try {
      return await raceWithDeadline(
        () => probe.promise,
        signal,
        deadlineAt,
        'OPFS capability probe timed out',
        undefined,
        (reason) => {
          releaseWaiter(reason, true);
        },
      );
    } finally {
      releaseWaiter();
    }
  };

  const runWithFallback = async <T>(
    signal: AbortSignal,
    limits: ResourcePolicy,
    runOpfs: (deadlineAt: number) => Promise<T>,
    runFallback: (store: PackageCacheStore) => Promise<T>,
  ): Promise<T> => {
    const deadlineAt = computeDeadlineAt(limits);
    const mode = await ensureMode(signal, deadlineAt, limits);
    if (mode === 'fallback') {
      return await withCacheLimits(limits, () => runFallback(resolveFallback()));
    }
    try {
      return await runOpfs(deadlineAt);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (isOpfsUnavailableError(error)) {
        latched = 'fallback';
        return await withCacheLimits(limits, () => runFallback(resolveFallback()));
      }
      throw error;
    }
  };

  const fallbackGetMany = async (
    store: PackageCacheStore,
    uniqueKeys: readonly string[],
    signal: AbortSignal,
    limits: ResourcePolicy,
  ): Promise<Map<string, Uint8Array>> => {
    if (store.getMany)
      return await withCacheLimits(limits, () => store.getMany!(uniqueKeys, signal));
    const hits = new Map<string, Uint8Array>();
    await runBounded(uniqueKeys, concurrency, signal, async (key, batchSignal) => {
      const value = await withCacheLimits(limits, () => store.get(key, batchSignal));
      if (value !== undefined) hits.set(key, value);
    });
    return hits;
  };

  const fallbackPutMany = async (
    store: PackageCacheStore,
    entries: ReadonlyArray<readonly [string, Uint8Array<ArrayBuffer>]>,
    signal: AbortSignal,
    limits: ResourcePolicy,
  ): Promise<void> => {
    if (store.putMany) {
      await withCacheLimits(limits, () => store.putMany!(entries, signal));
      return;
    }
    await runBounded(entries, concurrency, signal, async ([key, value], batchSignal) => {
      await withCacheLimits(limits, () => store.put(key, value, batchSignal));
    });
  };

  const fallbackDeleteMany = async (
    store: PackageCacheStore,
    uniqueKeys: readonly string[],
    signal: AbortSignal,
    limits: ResourcePolicy,
  ): Promise<void> => {
    if (store.deleteMany) {
      await withCacheLimits(limits, () => store.deleteMany!(uniqueKeys, signal));
      return;
    }
    await runBounded(uniqueKeys, concurrency, signal, async (key, batchSignal) => {
      await withCacheLimits(limits, () => store.delete(key, batchSignal));
    });
  };

  return {
    async get(key: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
      const limits = currentCacheLimits();
      signal.throwIfAborted();
      const validKey = packageCacheKey(key);
      return await runWithFallback(
        signal,
        limits,
        async (deadlineAt) =>
          (await opfs.getUnique([validKey], signal, deadlineAt, limits)).get(validKey),
        (fallback) => fallback.get(validKey, signal),
      );
    },
    async put(key: string, value: Uint8Array, signal: AbortSignal): Promise<void> {
      const limits = currentCacheLimits();
      signal.throwIfAborted();
      const validKey = packageCacheKey(key);
      const copy = copyTightBytes(value, limits);
      await runWithFallback(
        signal,
        limits,
        (deadlineAt) => opfs.putNormalized([[validKey, copy]], signal, deadlineAt, limits),
        (fallback) => fallback.put(validKey, copy, signal),
      );
    },
    async delete(key: string, signal: AbortSignal): Promise<void> {
      const limits = currentCacheLimits();
      signal.throwIfAborted();
      const validKey = packageCacheKey(key);
      await runWithFallback(
        signal,
        limits,
        (deadlineAt) => opfs.deleteUnique([validKey], signal, deadlineAt),
        (fallback) => fallback.delete(validKey, signal),
      );
    },
    async getMany(keys: readonly string[], signal: AbortSignal): Promise<Map<string, Uint8Array>> {
      const limits = currentCacheLimits();
      signal.throwIfAborted();
      const unique = validateAndDeduplicateKeys(keys);
      if (unique.length === 0) return new Map();
      return await runWithFallback(
        signal,
        limits,
        (deadlineAt) => opfs.getUnique(unique, signal, deadlineAt, limits),
        (fallback) => fallbackGetMany(fallback, unique, signal, limits),
      );
    },
    async putMany(
      entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
      signal: AbortSignal,
    ): Promise<void> {
      const limits = currentCacheLimits();
      signal.throwIfAborted();
      const normalized = validateAndDeduplicateEntries(entries, limits);
      if (normalized.length === 0) return;
      await runWithFallback(
        signal,
        limits,
        (deadlineAt) => opfs.putNormalized(normalized, signal, deadlineAt, limits),
        (fallback) => fallbackPutMany(fallback, normalized, signal, limits),
      );
    },
    async deleteMany(keys: readonly string[], signal: AbortSignal): Promise<void> {
      const limits = currentCacheLimits();
      signal.throwIfAborted();
      const unique = validateAndDeduplicateKeys(keys);
      if (unique.length === 0) return;
      await runWithFallback(
        signal,
        limits,
        (deadlineAt) => opfs.deleteUnique(unique, signal, deadlineAt),
        (fallback) => fallbackDeleteMany(fallback, unique, signal, limits),
      );
    },
    async clear(signal: AbortSignal): Promise<void> {
      const limits = currentCacheLimits();
      signal.throwIfAborted();
      if (latched !== 'fallback') {
        await withCacheLimits(limits, () => clearOpfsPackageCache(signal, explicitProvider));
      }
      const fb = resolveFallback();
      if (
        typeof fb.clear === 'function' &&
        (latched !== 'opfs' || explicitFallback === undefined)
      ) {
        if (explicitFallback !== undefined || typeof indexedDB !== 'undefined') {
          await withCacheLimits(limits, () => fb.clear!(signal));
        }
      }
    },
    [Symbol.for('inbrowser-node:tarball-touch')]: async (
      keys: readonly string[],
      signal: AbortSignal,
    ): Promise<void> => {
      if (latched !== 'fallback') return;
      const limits = currentCacheLimits();
      const fb = resolveFallback();
      const touch: unknown = Reflect.get(fb, Symbol.for('inbrowser-node:tarball-touch'));
      if (typeof touch === 'function')
        await withCacheLimits(limits, () => Reflect.apply(touch, fb, [keys, signal]));
    },
  };
}

/**
 * Remove the `inbrowser-node/package-cache/v1/tarballs` OPFS directory for
 * deterministic cold-cache resets in tests and benchmarks.
 */
export async function clearOpfsPackageCache(
  signal?: AbortSignal,
  provider?: OpfsStorageProvider,
): Promise<void> {
  const limits = currentCacheLimits();
  const effectiveSignal = signal ?? new AbortController().signal;
  effectiveSignal.throwIfAborted();
  const explicitProvider = provider !== undefined ? validateProvider(provider) : undefined;
  const deadlineAt = computeDeadlineAt(limits);
  let resolvedProvider: OpfsStorageProvider | undefined;
  try {
    resolvedProvider = explicitProvider ?? defaultBrowserOpfsProvider();
  } catch (error) {
    if (effectiveSignal.aborted) throw effectiveSignal.reason;
    if (isOpfsUnavailableError(error)) return;
    throw wrapOpfsError(error, effectiveSignal);
  }
  if (!resolvedProvider) return;
  const registry = lockRegistryFor(explicitProvider);
  try {
    const namespaceDir = await openNamespaceDirectory(
      resolvedProvider,
      false,
      effectiveSignal,
      deadlineAt,
    );
    if (!namespaceDir) return;
    const preClearTokens = [...registry.latestOp.values()];
    const preClearZeroFiles = [...registry.zeroByteFiles];
    for (const token of preClearTokens) {
      token.superseded = true;
    }
    for (const name of preClearZeroFiles) {
      registry.zeroByteFiles.delete(name);
    }
    await raceWithDeadline(
      () => namespaceDir.removeEntry(OPFS_TARBALLS_DIR, { recursive: true }),
      effectiveSignal,
      deadlineAt,
      'OPFS package cache clear timed out',
    );
  } catch (error) {
    if (effectiveSignal.aborted) throw effectiveSignal.reason;
    if (isNotFoundError(error) || isOpfsUnavailableError(error)) return;
    throw wrapOpfsError(error, effectiveSignal);
  }
}
