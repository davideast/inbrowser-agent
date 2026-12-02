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
import { resourceLimits } from './resource-policy';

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
const DATABASE_VERSION = 2;
const STORE = 'packages';
const TARBALL_STORE = 'tarballs';
const TIMEOUT = () => resourceLimits().timers.storeMs;
const keyEncoder = new TextEncoder();

/**
 * Minimal content-addressed binary store for downloaded package tarballs.
 *
 * Keys are canonical SRI digests (for example `sha512-...`). IndexedDB is the
 * default browser backend; alternative backends such as OPFS only need to
 * implement `get`, `put`, and `delete`, and may optionally expose batch hooks
 * to coalesce storage transactions.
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
    (value.deleteMany !== undefined && typeof value.deleteMany !== 'function')
  ) {
    throw fault('EINVAL', 'Invalid package cache store');
  }
  return value as unknown as PackageCacheStore;
}

function ownTightBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
}

interface OpenedDatabase {
  db: IDBDatabase;
  createdTarballStore: boolean;
}

function openDatabase(signal: AbortSignal): Promise<OpenedDatabase> {
  if (signal.aborted) return Promise.reject(signal.reason);
  if (typeof indexedDB === 'undefined')
    return Promise.reject(fault('ENOTSUP', 'IndexedDB is unavailable'));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, DATABASE_VERSION);
    let settled = false;
    let createdTarballStore = false;
    const finish = (error?: unknown, db?: IDBDatabase) => {
      if (settled) {
        db?.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else if (db) resolve({ db, createdTarballStore });
    };
    const abort = () => finish(signal.reason);
    const timer = setTimeout(
      () => finish(fault('ETIMEDOUT', 'Package cache database open timed out')),
      TIMEOUT(),
    );
    signal.addEventListener('abort', abort, { once: true });
    request.onblocked = () => finish(fault('EBUSY', 'Package cache database upgrade is blocked'));
    request.onerror = () =>
      finish(fault('EIO', 'Package cache database open failed: ' + request.error?.name));
    request.onupgradeneeded = () => {
      if (settled) {
        request.transaction?.abort();
        return;
      }
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
      if (!request.result.objectStoreNames.contains(TARBALL_STORE)) {
        request.result.createObjectStore(TARBALL_STORE);
        createdTarballStore = true;
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      finish(undefined, request.result);
    };
  });
}

async function runStoreTransaction<T>(
  storeName: string,
  mode: IDBTransactionMode,
  signal: AbortSignal,
  execute: (store: IDBObjectStore) => void,
  readResult: () => T,
  skipIfFreshTarballStore = false,
): Promise<T> {
  const { db, createdTarballStore } = await openDatabase(signal);
  try {
    if (signal.aborted) throw signal.reason;
    if (skipIfFreshTarballStore && createdTarballStore) return readResult();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(readResult());
      };
      const cancel = (error: unknown) => {
        try {
          tx.abort();
        } catch {
          /* A terminal transaction has no remaining work. */
        }
        finish(error);
      };
      const abort = () => cancel(signal.reason);
      const timer = setTimeout(
        () => cancel(fault('ETIMEDOUT', 'Package cache storage transaction timed out')),
        TIMEOUT(),
      );
      signal.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => finish();
      tx.onerror = tx.onabort = () =>
        finish(fault('EIO', 'Package cache storage transaction failed: ' + tx.error?.name));
      try {
        execute(store);
      } catch (error) {
        cancel(error);
      }
    });
  } finally {
    db.close();
  }
}

async function transaction(
  key: string,
  signal: AbortSignal,
  operation: { type: 'read' } | { type: 'write'; cache: PackageCache } | { type: 'remove' },
): Promise<unknown> {
  let value: unknown;
  return await runStoreTransaction(
    STORE,
    operation.type === 'read' ? 'readonly' : 'readwrite',
    signal,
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

/** Create a stateless IndexedDB-backed tarball store inside the shared package-cache database. */
export function createIndexedDbPackageCacheStore(): PackageCacheStore {
  const deleteMany = async (keys: readonly string[], signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    const unique = [...new Set(keys)].map((key) => packageCacheKey(key));
    if (unique.length === 0) return;
    await runStoreTransaction(
      TARBALL_STORE,
      'readwrite',
      signal,
      (store) => {
        for (const key of unique) store.delete(key);
      },
      () => undefined,
    );
  };

  const getMany = async (
    keys: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, Uint8Array>> => {
    signal.throwIfAborted();
    const unique = [...new Set(keys)].map((key) => packageCacheKey(key));
    const hits = new Map<string, Uint8Array>();
    if (unique.length === 0) return hits;
    const corrupt: string[] = [];
    await runStoreTransaction(
      TARBALL_STORE,
      'readonly',
      signal,
      (store) => {
        for (const key of unique) {
          const request = store.get(key);
          request.onsuccess = () => {
            const raw: unknown = request.result;
            if (raw === undefined) return;
            if (raw instanceof Uint8Array) {
              hits.set(key, raw);
            } else {
              corrupt.push(key);
            }
          };
        }
      },
      () => undefined,
      true,
    );
    if (corrupt.length > 0) {
      try {
        await deleteMany(corrupt, signal);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        void error;
      }
    }
    return hits;
  };

  const putMany = async (
    entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
    signal: AbortSignal,
  ): Promise<void> => {
    signal.throwIfAborted();
    if (entries.length === 0) return;
    const normalized = entries.map(
      ([key, value]) => [packageCacheKey(key), ownTightBytes(value)] as const,
    );
    await runStoreTransaction(
      TARBALL_STORE,
      'readwrite',
      signal,
      (store) => {
        for (const [key, value] of normalized) store.put(value, key);
      },
      () => undefined,
    );
  };

  return {
    async get(key: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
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
  };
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

export async function writePackageCache(
  name: string,
  cache: PackageCache,
  signal: AbortSignal,
): Promise<void> {
  await transaction(packageCacheKey(name), signal, { type: 'write', cache });
}
export async function readPackageCache(name: string, signal: AbortSignal): Promise<unknown> {
  const value = await transaction(packageCacheKey(name), signal, { type: 'read' });
  if (value === undefined) throw fault('ENOENT', 'Saved cache does not exist');
  return value;
}

export async function removePackageCache(name: string, signal: AbortSignal): Promise<void> {
  await transaction(packageCacheKey(name), signal, { type: 'remove' });
}
