import type { PackageCache } from './package-cache';
import {
  type AutoPackageCacheStoreOptions,
  type OpfsDirectoryLike,
  type OpfsFileLike,
  type OpfsPackageCacheStoreOptions,
  type OpfsStorageProvider,
  type OpfsWritableLike,
  type PackageCacheBackend,
  clearOpfsPackageCache,
  createAutoPackageCacheStore,
  createOpfsPackageCacheStore,
  isPackageCacheBackend,
  opfsTarballFilename,
  validatePackageCacheBackend,
} from './package-cache-opfs';
import { fault, record } from './protocol';
import { type ResourcePolicy, resourceLimits } from './resource-policy';

export {
  clearOpfsPackageCache,
  createAutoPackageCacheStore,
  createOpfsPackageCacheStore,
  isPackageCacheBackend,
  opfsTarballFilename,
  validatePackageCacheBackend,
};
export type {
  AutoPackageCacheStoreOptions,
  OpfsDirectoryLike,
  OpfsFileLike,
  OpfsPackageCacheStoreOptions,
  OpfsStorageProvider,
  OpfsWritableLike,
  PackageCacheBackend,
};

const DATABASE = 'inbrowser-node:package-cache:v1';
const DATABASE_VERSION = 3;
const STORE = 'packages';
const TARBALL_STORE = 'tarballs';
const TARBALL_META_STORE = 'tarball-meta';
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const keyEncoder = new TextEncoder();
let metaSeq = 0;
let scopedCacheLimits: ResourcePolicy | undefined;

/**
 * Resolve limits captured synchronously for a per-container cache operation.
 * Each async store method snapshots this before its first await so concurrent
 * containers sharing origin storage cannot swap bounds mid-operation.
 */
export function currentCacheLimits(): ResourcePolicy {
  return scopedCacheLimits ?? resourceLimits();
}

export function withCacheLimits<T>(limits: ResourcePolicy, fn: () => T): T {
  const prev = scopedCacheLimits;
  scopedCacheLimits = limits;
  try {
    return fn();
  } finally {
    scopedCacheLimits = prev;
  }
}

/** Internal symbol: install refreshes warm hits' LRU timestamps before cold writes evict. */
export const TARBALL_TOUCH: unique symbol = Symbol.for('inbrowser-node:tarball-touch');

/**
 * Minimal content-addressed binary store for downloaded package tarballs.
 *
 * Keys are canonical SRI digests (for example `sha512-...`). IndexedDB is the
 * default browser backend; alternative backends such as OPFS only need to
 * implement `get`, `put`, and `delete`, and may optionally expose batch and
 * `clear` hooks to coalesce storage transactions or drop persisted blobs.
 */
export interface PackageCacheStore {
  get(key: string, signal: AbortSignal): Promise<Uint8Array | undefined>;
  put(key: string, value: Uint8Array, signal: AbortSignal): Promise<void>;
  delete(key: string, signal: AbortSignal): Promise<void>;
  getMany?(keys: readonly string[], signal: AbortSignal): Promise<Map<string, Uint8Array>>;
  putMany?(
    entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
    signal: AbortSignal,
  ): Promise<void>;
  deleteMany?(keys: readonly string[], signal: AbortSignal): Promise<void>;
  clear?(signal: AbortSignal): Promise<void>;
}

/**
 * Aborted signals with `null`/`""`/`0`/false reasons propagate that reason; a
 * missing `undefined` reason falls back to a standard `ABORT_ERR` fault so
 * rejections are always observable as an abort.
 */
export function abortReason(signal: AbortSignal): unknown {
  return signal.reason === undefined
    ? fault('ABORT_ERR', 'Operation aborted', { kind: 'lifecycle' })
    : signal.reason;
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function packageCacheKey(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.includes('\0') ||
    hasLoneSurrogate(value) ||
    keyEncoder.encode(value).length > 256
  )
    throw fault('EINVAL', 'Package cache name must contain 1-256 UTF-8 bytes without NUL');
  return value;
}

/** Validate a custom `PackageCacheStore` structural object, throwing `EINVAL` otherwise. */
export function validatePackageCacheStore(value: unknown): PackageCacheStore {
  if (
    !record(value) ||
    Array.isArray(value) ||
    typeof value.get !== 'function' ||
    typeof value.put !== 'function' ||
    typeof value.delete !== 'function' ||
    (value.getMany !== undefined && typeof value.getMany !== 'function') ||
    (value.putMany !== undefined && typeof value.putMany !== 'function') ||
    (value.deleteMany !== undefined && typeof value.deleteMany !== 'function') ||
    (value.clear !== undefined && typeof value.clear !== 'function')
  ) {
    throw fault('EINVAL', 'Invalid package cache store');
  }
  return value as unknown as PackageCacheStore;
}

function validateKeys(keys: readonly string[]): string[] {
  if (!Array.isArray(keys)) throw fault('EINVAL', 'Package cache keys must be an array');
  const unique = new Set<string>();
  for (const key of keys) unique.add(packageCacheKey(key));
  return [...unique];
}

function ownTightBytes(bytes: unknown, archiveLimit: number): Uint8Array<ArrayBuffer> {
  if (!(bytes instanceof Uint8Array))
    throw fault('EINVAL', 'Package cache value must be a Uint8Array');
  const detached = record(bytes.buffer) ? Reflect.get(bytes.buffer, 'detached') : undefined;
  if (detached === true) throw fault('EINVAL', 'Package cache value buffer is detached');
  if (bytes.byteLength > archiveLimit)
    throw fault('E2BIG', `Package archive exceeds ${archiveLimit} bytes`, {
      limit: archiveLimit,
      actual: bytes.byteLength,
    });
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.constructor === Uint8Array
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes.buffer, 0, bytes.byteLength);
  }
  try {
    return new Uint8Array(bytes);
  } catch {
    throw fault('EINVAL', 'Package cache value must be a readable Uint8Array');
  }
}

function wrapIdbError(error: unknown, fallback: string): unknown {
  if (record(error) && typeof error.code === 'string') return error;
  const name = record(error) && typeof error.name === 'string' ? error.name : undefined;
  return fault('EIO', name ? `${fallback}: ${name}` : fallback);
}

interface OpenedDatabase {
  db: IDBDatabase;
  createdTarballStore: boolean;
}

function openDatabase(signal: AbortSignal, timeoutMs: number): Promise<OpenedDatabase> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  if (typeof indexedDB === 'undefined')
    return Promise.reject(fault('ENOTSUP', 'IndexedDB is unavailable'));
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DATABASE, DATABASE_VERSION);
    } catch (error) {
      reject(wrapIdbError(error, 'Package cache database open failed'));
      return;
    }
    let settled = false;
    let createdTarballStore = false;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      cleanup();
      reject(error);
    };
    const succeed = (db: IDBDatabase) => {
      if (settled) {
        try {
          db.close();
        } catch {
          /* Ignore secondary close errors after abort/timeout. */
        }
        return;
      }
      cleanup();
      resolve({ db, createdTarballStore });
    };
    const abort = () => fail(abortReason(signal));
    const timer = setTimeout(
      () => fail(fault('ETIMEDOUT', 'Package cache database open timed out')),
      timeoutMs,
    );
    signal.addEventListener('abort', abort, { once: true });
    request.onblocked = () => fail(fault('EBUSY', 'Package cache database upgrade is blocked'));
    request.onerror = () => fail(wrapIdbError(request.error, 'Package cache database open failed'));
    request.onupgradeneeded = () => {
      if (settled) {
        try {
          request.transaction?.abort();
        } catch {
          /* Transaction may already be aborting. */
        }
        return;
      }
      try {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        if (!db.objectStoreNames.contains(TARBALL_STORE)) {
          db.createObjectStore(TARBALL_STORE);
          createdTarballStore = true;
        } else if (!db.objectStoreNames.contains(TARBALL_META_STORE)) {
          // v2 tarballs lack size/recency metadata; clear the pure-cache blobs so
          // post-upgrade accounting and eviction start consistent. Named `packages`
          // user data is untouched.
          request.transaction!.objectStore(TARBALL_STORE).clear();
          createdTarballStore = true;
        }
        if (!db.objectStoreNames.contains(TARBALL_META_STORE))
          db.createObjectStore(TARBALL_META_STORE);
      } catch (error) {
        try {
          request.transaction?.abort();
        } catch {
          /* Aborted or inactive. */
        }
        fail(wrapIdbError(error, 'Package cache database upgrade failed'));
      }
    };
    request.onsuccess = () => {
      try {
        request.result.onversionchange = () => request.result.close();
      } catch {
        /* Proceed even if onversionchange assignment fails. */
      }
      succeed(request.result);
    };
  });
}

async function runTransaction<T>(
  storeNames: string | readonly string[],
  mode: IDBTransactionMode,
  signal: AbortSignal,
  execute: (tx: IDBTransaction, failTx: (error: unknown) => void) => void,
  readResult: () => T,
  timeoutMs: number,
  skipIfFreshTarballStore = false,
): Promise<T> {
  const { db, createdTarballStore } = await openDatabase(signal, timeoutMs);
  try {
    throwIfAborted(signal);
    if (skipIfFreshTarballStore && createdTarballStore) return readResult();
    return await new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(typeof storeNames === 'string' ? storeNames : [...storeNames], mode);
      } catch (error) {
        reject(wrapIdbError(error, 'Package cache storage transaction failed'));
        return;
      }
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      const cancel = (error: unknown) => {
        if (settled) return;
        cleanup();
        reject(error);
        try {
          tx.abort();
        } catch {
          /* A terminal transaction has no remaining work. */
        }
      };
      const abort = () => cancel(abortReason(signal));
      const timer = setTimeout(
        () => cancel(fault('ETIMEDOUT', 'Package cache storage transaction timed out')),
        timeoutMs,
      );
      signal.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => {
        if (settled) return;
        cleanup();
        try {
          resolve(readResult());
        } catch (error) {
          reject(wrapIdbError(error, 'Package cache storage transaction failed'));
        }
      };
      tx.onerror = tx.onabort = () => {
        if (settled) return;
        cleanup();
        reject(wrapIdbError(tx.error, 'Package cache storage transaction failed'));
      };
      try {
        execute(tx, cancel);
      } catch (error) {
        cancel(wrapIdbError(error, 'Package cache storage transaction failed'));
      }
    });
  } finally {
    try {
      db.close();
    } catch {
      /* Ignore secondary close errors. */
    }
  }
}

async function runStoreTransaction<T>(
  storeName: string,
  mode: IDBTransactionMode,
  signal: AbortSignal,
  timeoutMs: number,
  execute: (store: IDBObjectStore) => void,
  readResult: () => T,
): Promise<T> {
  return await runTransaction(
    storeName,
    mode,
    signal,
    (tx) => execute(tx.objectStore(storeName)),
    readResult,
    timeoutMs,
  );
}

async function transaction(
  key: string,
  signal: AbortSignal,
  operation: { type: 'read' } | { type: 'write'; cache: PackageCache } | { type: 'remove' },
  policy?: ResourcePolicy,
): Promise<unknown> {
  const timeoutMs = (policy ?? currentCacheLimits()).timers.storeMs;
  let value: unknown;
  return await runStoreTransaction(
    STORE,
    operation.type === 'read' ? 'readonly' : 'readwrite',
    signal,
    timeoutMs,
    (store) => {
      const request =
        operation.type === 'read'
          ? store.get(key)
          : operation.type === 'remove'
            ? store.delete(key)
            : store.put(operation.cache, key);
      request.onsuccess = () => {
        value = request.result;
      };
    },
    () => value,
  );
}

function tarballTotalCap(limits: ResourcePolicy): number {
  return Math.max(limits.snapshot.packageCacheBytes, limits.install.archiveBytes);
}

function tarballReadCap(limits: ResourcePolicy): number {
  return Math.max(
    limits.install.packageBytes,
    limits.snapshot.packageCacheBytes,
    limits.install.archiveBytes,
  );
}

/** Create a stateless IndexedDB-backed tarball store inside the shared package-cache database. */
export function createIndexedDbPackageCacheStore(): PackageCacheStore {
  const deleteValidated = async (
    unique: readonly string[],
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<void> => {
    if (unique.length === 0) return;
    await runTransaction(
      [TARBALL_STORE, TARBALL_META_STORE],
      'readwrite',
      signal,
      (tx) => {
        const blobs = tx.objectStore(TARBALL_STORE);
        const meta = tx.objectStore(TARBALL_META_STORE);
        for (const key of unique) {
          blobs.delete(key);
          meta.delete(key);
        }
      },
      () => undefined,
      timeoutMs,
    );
  };

  const deleteMany = async (keys: readonly string[], signal: AbortSignal): Promise<void> => {
    const timeoutMs = currentCacheLimits().timers.storeMs;
    throwIfAborted(signal);
    await deleteValidated(validateKeys(keys), signal, timeoutMs);
  };

  const getMany = async (
    keys: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, Uint8Array>> => {
    const limits = currentCacheLimits();
    throwIfAborted(signal);
    const unique = validateKeys(keys);
    const hits = new Map<string, Uint8Array>();
    if (unique.length === 0) return hits;
    const archiveLimit = limits.install.archiveBytes;
    const totalLimit = tarballReadCap(limits);
    const timeoutMs = limits.timers.storeMs;
    const corrupt: string[] = [];
    let totalBytes = 0;
    let index = 0;
    // Issue gets sequentially (or with bounded lookahead) within the transaction
    // so an over-budget batch stops deserializing further large blobs into memory.
    const inflightLimit = 4;
    let inflight = 0;
    let truncated = false;
    await runTransaction(
      TARBALL_STORE,
      'readonly',
      signal,
      (tx, failTx) => {
        const store = tx.objectStore(TARBALL_STORE);
        const pump = () => {
          try {
            while (!truncated && inflight < inflightLimit && index < unique.length) {
              const key = unique[index++]!;
              inflight++;
              const request = store.get(key);
              request.onsuccess = () => {
                inflight--;
                if (truncated) return;
                const raw: unknown = request.result;
                if (raw !== undefined) {
                  if (raw instanceof Uint8Array && raw.byteLength <= archiveLimit) {
                    if (totalBytes + raw.byteLength <= totalLimit) {
                      totalBytes += raw.byteLength;
                      hits.set(key, raw);
                    } else {
                      truncated = true;
                    }
                  } else {
                    corrupt.push(key);
                  }
                }
                pump();
              };
            }
          } catch (error) {
            truncated = true;
            failTx(wrapIdbError(error, 'Package cache storage transaction failed'));
          }
        };
        pump();
      },
      () => undefined,
      timeoutMs,
      true,
    );
    if (corrupt.length > 0) {
      try {
        await deleteValidated(corrupt, signal, timeoutMs);
      } catch {
        throwIfAborted(signal);
      }
    }
    return hits;
  };

  const putMany = async (
    entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
    signal: AbortSignal,
  ): Promise<void> => {
    const limits = currentCacheLimits();
    throwIfAborted(signal);
    if (!Array.isArray(entries)) throw fault('EINVAL', 'Package cache entries must be an array');
    if (entries.length === 0) return;
    const archiveLimit = limits.install.archiveBytes;
    const totalCap = tarballTotalCap(limits);
    const timeoutMs = limits.timers.storeMs;
    const deduped = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const pair of entries) {
      if (!Array.isArray(pair) || pair.length !== 2)
        throw fault('EINVAL', 'Package cache entry must be a [key, value] tuple');
      deduped.set(packageCacheKey(pair[0]), ownTightBytes(pair[1], archiveLimit));
    }
    let batchBytes = 0;
    for (const value of deduped.values()) batchBytes += value.byteLength;
    if (batchBytes > totalCap)
      throw fault('E2BIG', `Package tarball cache write exceeds ${totalCap} bytes`, {
        limit: totalCap,
        actual: batchBytes,
      });
    const normalized = [...deduped.entries()];
    const maxEntries = Math.max(limits.install.lockedPackages * 4, normalized.length);
    await runTransaction(
      [TARBALL_STORE, TARBALL_META_STORE],
      'readwrite',
      signal,
      (tx, failTx) => {
        const blobs = tx.objectStore(TARBALL_STORE);
        const meta = tx.objectStore(TARBALL_META_STORE);
        const blobKeysReq = blobs.getAllKeys();
        const metaKeysReq = meta.getAllKeys();
        const metaValsReq = meta.getAll();
        let remaining = 3;
        const step = () => {
          if (--remaining !== 0) return;
          try {
            const blobKeys = new Set<string>();
            for (const raw of blobKeysReq.result as unknown[]) {
              if (typeof raw === 'string') blobKeys.add(raw);
              else blobs.delete(raw as IDBValidKey);
            }
            const mKeys = metaKeysReq.result as unknown[];
            const mVals = metaValsReq.result as unknown[];
            const existing: Array<{ key: string; size: number; at: number; seq: number }> = [];
            const seenMeta = new Set<string>();
            let existingBytes = 0;
            for (let i = 0; i < mKeys.length; i++) {
              const mk = mKeys[i];
              if (typeof mk !== 'string') {
                meta.delete(mk as IDBValidKey);
                continue;
              }
              if (!blobKeys.has(mk)) {
                meta.delete(mk);
                continue;
              }
              seenMeta.add(mk);
              if (deduped.has(mk)) continue;
              const mv = mVals[i];
              const size =
                record(mv) &&
                typeof mv.size === 'number' &&
                Number.isSafeInteger(mv.size) &&
                mv.size >= 0 &&
                // Origin storage is shared; do not treat disjoint blobs from a
                // looser-archiveBytes container as corrupt when they fit totalCap.
                mv.size <= MAX_ARCHIVE_BYTES
                  ? mv.size
                  : -1;
              if (size < 0) {
                blobs.delete(mk);
                meta.delete(mk);
                continue;
              }
              const at =
                record(mv) && typeof mv.at === 'number' && Number.isFinite(mv.at) ? mv.at : 0;
              const seq =
                record(mv) && typeof mv.seq === 'number' && Number.isFinite(mv.seq) ? mv.seq : 0;
              existingBytes += size;
              existing.push({ key: mk, size, at, seq });
            }
            for (const bk of blobKeys) {
              if (!seenMeta.has(bk) && !deduped.has(bk)) blobs.delete(bk);
            }
            let remainingCount = existing.length;
            if (
              existingBytes + batchBytes > totalCap ||
              remainingCount + normalized.length > maxEntries
            ) {
              existing.sort(
                (a, b) =>
                  a.at - b.at || a.seq - b.seq || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
              );
              for (const evict of existing) {
                if (
                  existingBytes + batchBytes <= totalCap &&
                  remainingCount + normalized.length <= maxEntries
                )
                  break;
                blobs.delete(evict.key);
                meta.delete(evict.key);
                existingBytes -= evict.size;
                remainingCount--;
              }
            }
            const now = Date.now();
            for (const [key, value] of normalized) {
              blobs.put(value, key);
              meta.put({ size: value.byteLength, at: now, seq: ++metaSeq }, key);
            }
          } catch (error) {
            failTx(wrapIdbError(error, 'Package cache storage transaction failed'));
          }
        };
        blobKeysReq.onsuccess = step;
        metaKeysReq.onsuccess = step;
        metaValsReq.onsuccess = step;
      },
      () => undefined,
      timeoutMs,
    );
  };

  const clear = async (signal: AbortSignal): Promise<void> => {
    const timeoutMs = currentCacheLimits().timers.storeMs;
    throwIfAborted(signal);
    await runTransaction(
      [TARBALL_STORE, TARBALL_META_STORE],
      'readwrite',
      signal,
      (tx) => {
        tx.objectStore(TARBALL_STORE).clear();
        tx.objectStore(TARBALL_META_STORE).clear();
      },
      () => undefined,
      timeoutMs,
      true,
    );
  };

  const touchMany = async (keys: readonly string[], signal: AbortSignal): Promise<void> => {
    const timeoutMs = currentCacheLimits().timers.storeMs;
    throwIfAborted(signal);
    const unique = validateKeys(keys);
    if (unique.length === 0) return;
    await runTransaction(
      TARBALL_META_STORE,
      'readwrite',
      signal,
      (tx, failTx) => {
        const meta = tx.objectStore(TARBALL_META_STORE);
        const now = Date.now();
        for (const key of unique) {
          const req = meta.get(key);
          req.onsuccess = () => {
            try {
              const mv: unknown = req.result;
              if (
                record(mv) &&
                typeof mv.size === 'number' &&
                Number.isSafeInteger(mv.size) &&
                mv.size >= 0
              ) {
                meta.put({ size: mv.size, at: now, seq: ++metaSeq }, key);
              }
            } catch (error) {
              failTx(wrapIdbError(error, 'Package cache storage transaction failed'));
            }
          };
        }
      },
      () => undefined,
      timeoutMs,
      true,
    );
  };

  const store: PackageCacheStore & { [TARBALL_TOUCH]: typeof touchMany } = {
    async get(key: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
      throwIfAborted(signal);
      const validKey = packageCacheKey(key);
      const hits = await getMany([validKey], signal);
      return hits.get(validKey);
    },
    async put(key: string, value: Uint8Array, signal: AbortSignal): Promise<void> {
      await putMany([[key, value]], signal);
    },
    async delete(key: string, signal: AbortSignal): Promise<void> {
      await deleteMany([key], signal);
    },
    getMany,
    putMany,
    deleteMany,
    clear,
    [TARBALL_TOUCH]: touchMany,
  };
  return store;
}

export const defaultPackageCacheStore: PackageCacheStore = createIndexedDbPackageCacheStore();

let opfsSingleton: PackageCacheStore | undefined;
let autoSingleton: PackageCacheStore | undefined;

/**
 * Resolve a built-in backend literal, custom `PackageCacheStore`, `null`
 * (disable caching), or `undefined` (default `'indexeddb'`) into a store.
 */
export function resolvePackageCacheStore(
  backend?: PackageCacheBackend | PackageCacheStore | null,
): PackageCacheStore | null {
  if (backend === null) return null;
  if (backend === undefined || backend === 'indexeddb') return defaultPackageCacheStore;
  if (backend === 'opfs') {
    opfsSingleton ??= createOpfsPackageCacheStore();
    return opfsSingleton;
  }
  if (backend === 'auto') {
    autoSingleton ??= createAutoPackageCacheStore();
    return autoSingleton;
  }
  if (typeof backend === 'string') {
    throw fault('EINVAL', "Package cache backend must be 'indexeddb', 'opfs', or 'auto'");
  }
  return validatePackageCacheStore(backend);
}

export function bindCacheStoreLimits(
  store: PackageCacheStore,
  limits: ResourcePolicy,
): PackageCacheStore {
  const bound: PackageCacheStore = {
    get: (key, signal) => withCacheLimits(limits, () => store.get(key, signal)),
    put: (key, value, signal) => withCacheLimits(limits, () => store.put(key, value, signal)),
    delete: (key, signal) => withCacheLimits(limits, () => store.delete(key, signal)),
  };
  if (store.getMany)
    bound.getMany = (keys, signal) => withCacheLimits(limits, () => store.getMany!(keys, signal));
  if (store.putMany)
    bound.putMany = (entries, signal) =>
      withCacheLimits(limits, () => store.putMany!(entries, signal));
  if (store.deleteMany)
    bound.deleteMany = (keys, signal) =>
      withCacheLimits(limits, () => store.deleteMany!(keys, signal));
  if (store.clear) bound.clear = (signal) => withCacheLimits(limits, () => store.clear!(signal));
  const touch: unknown = Reflect.get(store, TARBALL_TOUCH);
  if (typeof touch === 'function') {
    Reflect.set(bound, TARBALL_TOUCH, (keys: readonly string[], signal: AbortSignal) =>
      withCacheLimits(limits, () => Reflect.apply(touch, store, [keys, signal])),
    );
  }
  return bound;
}

/**
 * Clear the persistent tarball cache for `backend`. An omitted backend or
 * `'auto'` clears both IndexedDB and OPFS tarball stores (ignoring unavailable
 * storage APIs) to reclaim disk usage regardless of prior backend choice.
 * Named caches created by `savePackageCache` are unaffected.
 */
export async function clearPackageCache(
  backend?: PackageCacheBackend,
  signal?: AbortSignal,
): Promise<void> {
  const limits = currentCacheLimits();
  const effective = backend === undefined ? 'auto' : validatePackageCacheBackend(backend);
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw fault('EINVAL', 'Invalid AbortSignal');
  const sig = signal ?? new AbortController().signal;
  throwIfAborted(sig);
  if (effective === 'indexeddb' || effective === 'auto') {
    if (typeof indexedDB !== 'undefined' || effective === 'indexeddb') {
      await withCacheLimits(limits, () => defaultPackageCacheStore.clear!(sig));
    }
  }
  if (effective === 'opfs' || effective === 'auto') {
    await withCacheLimits(limits, () => clearOpfsPackageCache(sig));
  }
}

export async function writePackageCache(
  name: string,
  cache: PackageCache,
  signal: AbortSignal,
  policy?: ResourcePolicy,
): Promise<void> {
  await transaction(packageCacheKey(name), signal, { type: 'write', cache }, policy);
}
export async function readPackageCache(
  name: string,
  signal: AbortSignal,
  policy?: ResourcePolicy,
): Promise<unknown> {
  const value = await transaction(packageCacheKey(name), signal, { type: 'read' }, policy);
  if (value === undefined) throw fault('ENOENT', 'Saved cache does not exist');
  return value;
}

export async function removePackageCache(
  name: string,
  signal: AbortSignal,
  policy?: ResourcePolicy,
): Promise<void> {
  await transaction(packageCacheKey(name), signal, { type: 'remove' }, policy);
}
