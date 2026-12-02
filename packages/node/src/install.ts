import path from 'path-browserify';
import { boundedBytes, packageFiles } from './package-archive';
import {
  type PackageCacheBackend,
  type PackageCacheStore,
  resolvePackageCacheStore,
  validatePackageCacheBackend,
  validatePackageCacheStore,
} from './package-cache-store';
import { fault, record } from './protocol';
import { resourceLimits } from './resource-policy';

interface InstallFilesystem {
  readFile(path: string, encoding: 'utf8'): Promise<string | Uint8Array>;
  mount(files: Record<string, Uint8Array>): Promise<void>;
  link(target: string, filename: string): Promise<void>;
  chmod(filename: string, mode: number): Promise<void>;
}

export interface InstallOptions {
  /** Override the persistent tarball store, or pass `null` to disable caching. */
  cacheStore?: PackageCacheStore | null;
  /** Select a built-in persistent tarball cache backend when `cacheStore` is omitted. */
  cacheBackend?: PackageCacheBackend;
  concurrency?: number;
}

const DEFAULT_INSTALL_CONCURRENCY = 16;
const utf8 = new TextDecoder();

interface ValidatedLockEntry {
  location: string;
  version: string;
  url: URL;
  integrity: string;
  expectedDigest: string;
  bin: unknown;
}

interface ExtractedPackage {
  files: Record<string, Uint8Array>;
  pkg: Record<string, unknown>;
  totalBytes: number;
}

interface UniqueTarballTask {
  url: URL;
  integrity: string;
  expectedDigest: string;
  firstLocation: string;
  refCount: number;
}

function json(value: string | Uint8Array): Record<string, unknown> {
  if (typeof value !== 'string') throw fault('EINVAL', 'Expected a UTF-8 manifest');
  const parsed: unknown = JSON.parse(value);
  if (!record(parsed) || Array.isArray(parsed)) throw fault('EINVAL', 'Expected a manifest object');
  return parsed;
}

function noLifecycle(manifest: Record<string, unknown>) {
  const scripts = manifest.scripts;
  if (
    record(scripts) &&
    ['preinstall', 'install', 'postinstall', 'prepare'].some((name) => Object.hasOwn(scripts, name))
  )
    throw fault('ENOSYS', 'Installation lifecycle scripts are not supported');
}

function toDigestSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
}

async function verifySha512(bytes: Uint8Array, expectedBase64: string): Promise<boolean> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', toDigestSource(bytes)));
  return btoa(String.fromCharCode(...digest)) === expectedBase64;
}

async function fetchTarball(url: URL, signal: AbortSignal): Promise<Uint8Array> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(fault('ETIMEDOUT', 'Package download timed out')),
    resourceLimits().timers.downloadMs,
  );
  try {
    const lifetime = AbortSignal.any([signal, controller.signal]);
    const response = await fetch(url, {
      credentials: 'omit',
      redirect: 'error',
      signal: lifetime,
    });
    if (!response.ok || !response.body) {
      if (response.body) void response.body.cancel().catch(() => {});
      throw fault('EIO', `Package download failed: ${response.status}`);
    }
    return await boundedBytes(response.body, lifetime);
  } finally {
    clearTimeout(timer);
  }
}

async function extractPackage(
  compressed: Uint8Array,
  signal: AbortSignal,
): Promise<ExtractedPackage> {
  const files = await packageFiles(compressed, signal);
  if (!files['package.json']) throw fault('EINVAL', 'Package archive has no manifest');
  const pkg = json(utf8.decode(files['package.json']));
  let totalBytes = 0;
  for (const bytes of Object.values(files)) totalBytes += bytes.length;
  return { files, pkg, totalBytes };
}

async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T, index: number, batchSignal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  if (signal.aborted) throw signal.reason;
  const batch = new AbortController();
  const onParentAbort = () => batch.abort(signal.reason);
  signal.addEventListener('abort', onParentAbort, { once: true });
  let nextIndex = 0;
  let firstError: unknown;
  let hasError = false;
  const limit = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: limit }, async () => {
    while (!batch.signal.aborted) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await worker(items[index]!, index, batch.signal);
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

function resolveConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_INSTALL_CONCURRENCY;
  if (!Number.isSafeInteger(value) || value < 1)
    throw fault('EINVAL', 'Install concurrency must be a positive safe integer');
  return value;
}

async function readCachedTarballs(
  store: PackageCacheStore,
  keys: readonly string[],
  concurrency: number,
  signal: AbortSignal,
): Promise<Map<string, unknown>> {
  const hits = new Map<string, unknown>();
  if (keys.length === 0) return hits;
  try {
    if (store.getMany) {
      const batch = await store.getMany(keys, signal);
      for (const [key, value] of batch) hits.set(key, value);
      return hits;
    }
    await runBoundedPool(keys, concurrency, signal, async (key, _index, batchSignal) => {
      try {
        const value: unknown = await store.get(key, batchSignal);
        if (value !== undefined) hits.set(key, value);
      } catch {
        if (batchSignal.aborted) throw batchSignal.reason;
      }
    });
  } catch {
    if (signal.aborted) throw signal.reason;
    return new Map();
  }
  return hits;
}

function evictCachedTarball(
  store: PackageCacheStore,
  key: string,
  signal: AbortSignal,
  pending: Map<string, Promise<void>>,
): Promise<void> {
  const existing = pending.get(key);
  if (existing) return existing;
  const task = (async () => {
    try {
      await store.delete(key, signal);
    } catch {
      if (signal.aborted) throw signal.reason;
    }
  })();
  pending.set(key, task);
  return task;
}

async function writeCachedTarballs(
  store: PackageCacheStore,
  entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
  concurrency: number,
  signal: AbortSignal,
): Promise<void> {
  if (entries.length === 0 || signal.aborted) return;
  const maxCacheBytes = resourceLimits().snapshot.packageCacheBytes;
  const bounded: Array<readonly [string, Uint8Array]> = [];
  let totalBytes = 0;
  for (const [key, value] of entries) {
    if (totalBytes + value.byteLength > maxCacheBytes) continue;
    totalBytes += value.byteLength;
    bounded.push([key, value]);
  }
  if (bounded.length === 0) return;
  try {
    if (store.putMany) {
      await store.putMany(bounded, signal);
      return;
    }
    await runBoundedPool(
      bounded,
      concurrency,
      signal,
      async ([key, value], _index, batchSignal) => {
        try {
          await store.put(key, value, batchSignal);
        } catch {
          if (batchSignal.aborted) throw batchSignal.reason;
        }
      },
    );
  } catch {
    // Persistent tarball caching is best-effort; caller checks `signal.aborted`.
  }
}

/** Install an existing registry lock; resolution and script execution belong to later gates. */
export async function installLocked(
  fs: InstallFilesystem,
  cwd: string,
  signal: AbortSignal,
  omitOptional = false,
  options?: InstallOptions,
): Promise<void> {
  signal.throwIfAborted();
  const concurrency = resolveConcurrency(options?.concurrency);
  const cacheBackend =
    options?.cacheBackend === undefined
      ? undefined
      : validatePackageCacheBackend(options.cacheBackend);
  const cacheStore =
    options?.cacheStore === undefined
      ? resolvePackageCacheStore(cacheBackend)
      : options.cacheStore === null
        ? null
        : validatePackageCacheStore(options.cacheStore);
  if (
    typeof cwd !== 'string' ||
    !cwd.startsWith('/') ||
    cwd.includes('\\') ||
    cwd.includes('\0') ||
    (cwd !== '/' &&
      cwd
        .split('/')
        .slice(1)
        .some((part) => !part || part === '.' || part === '..'))
  )
    throw fault('EINVAL', 'Install cwd must be an absolute canonical directory');
  const base = cwd === '/' ? '' : cwd;
  const [rawManifest, rawLock] = await Promise.all([
    fs.readFile(base + '/package.json', 'utf8'),
    fs.readFile(base + '/package-lock.json', 'utf8'),
  ]);
  const manifest = json(rawManifest);
  const lock = json(rawLock);
  if (lock.lockfileVersion !== 3 || !record(lock.packages) || !record(lock.packages['']))
    throw fault('ENOSYS', 'Installation requires a version 3 package lock');
  noLifecycle(manifest);
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const requested = manifest[field] ?? {};
    const locked = lock.packages[''][field] ?? {};
    if (
      !record(requested) ||
      !record(locked) ||
      Object.keys(requested).length !== Object.keys(locked).length ||
      Object.entries(requested).some(
        ([name, value]) =>
          typeof value !== 'string' || !Object.hasOwn(locked, name) || locked[name] !== value,
      )
    )
      throw fault('EINVAL', 'Package manifest and lockfile are out of sync');
  }
  const entries = Object.entries(lock.packages)
    .filter(([name]) => name !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > resourceLimits().install.lockedPackages)
    throw fault('E2BIG', 'Too many locked packages');
  const validated: ValidatedLockEntry[] = [];
  for (const [location, entry] of entries) {
    signal.throwIfAborted();
    if (
      !/^(?:node_modules\/(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+)(?:\/node_modules\/(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+)*$/.test(
        location,
      ) ||
      location.split('/').some((part) => part === '.' || part === '..')
    )
      throw fault('EINVAL', 'Invalid locked package path');
    if (
      !record(entry) ||
      typeof entry.version !== 'string' ||
      typeof entry.resolved !== 'string' ||
      typeof entry.integrity !== 'string'
    )
      throw fault('EINVAL', 'Locked package requires version, registry URL and integrity');
    if (omitOptional && entry.optional === true) continue;
    if (entry.link || entry.hasInstallScript || entry.os || entry.cpu)
      throw fault('ENOSYS', 'Unsupported linked, platform-specific or scripted package');
    const url = new URL(entry.resolved);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'registry.npmjs.org' ||
      url.port ||
      url.username ||
      url.password
    )
      throw fault('ENOSYS', 'Only public npm registry tarballs are currently supported');
    const integrity = entry.integrity.match(/^sha512-([A-Za-z0-9+/]+={0,2})$/);
    if (!integrity) throw fault('ENOSYS', 'A SHA-512 registry integrity value is required');
    validated.push({
      location,
      version: entry.version,
      url,
      integrity: entry.integrity,
      expectedDigest: integrity[1]!,
      bin: entry.bin,
    });
  }

  const taskByKey = new Map<string, number>();
  const uniqueTasks: UniqueTarballTask[] = [];
  const entryTaskIndex = new Array<number>(validated.length);
  for (let i = 0; i < validated.length; i++) {
    const item = validated[i]!;
    const key = item.url.href + '\0' + item.integrity;
    let taskIndex = taskByKey.get(key);
    if (taskIndex === undefined) {
      taskIndex = uniqueTasks.length;
      taskByKey.set(key, taskIndex);
      uniqueTasks.push({
        url: item.url,
        integrity: item.integrity,
        expectedDigest: item.expectedDigest,
        firstLocation: item.location,
        refCount: 1,
      });
    } else {
      uniqueTasks[taskIndex]!.refCount++;
    }
    entryTaskIndex[i] = taskIndex;
  }

  const uniqueIntegrities =
    cacheStore !== null && uniqueTasks.length > 0
      ? [...new Set(uniqueTasks.map((task) => task.integrity))]
      : [];
  const cachedByIntegrity =
    cacheStore !== null && uniqueIntegrities.length > 0
      ? await readCachedTarballs(cacheStore, uniqueIntegrities, concurrency, signal)
      : new Map<string, unknown>();

  const archiveLimit = resourceLimits().install.archiveBytes;
  const maxPackageBytes = resourceLimits().install.packageBytes;
  const maxCacheBytes = resourceLimits().snapshot.packageCacheBytes;
  const evictions = new Map<string, Promise<void>>();
  const toPersistMap = new Map<string, Uint8Array>();
  let queuedPersistBytes = 0;
  let runningBytes = 0;
  const extracted = new Array<ExtractedPackage>(uniqueTasks.length);
  await runBoundedPool(uniqueTasks, concurrency, signal, async (task, index, batchSignal) => {
    let compressed: Uint8Array | undefined;
    let fromCache = false;
    if (cachedByIntegrity.has(task.integrity)) {
      const candidate = cachedByIntegrity.get(task.integrity);
      if (
        candidate instanceof Uint8Array &&
        candidate.byteLength <= archiveLimit &&
        (await verifySha512(candidate, task.expectedDigest))
      ) {
        batchSignal.throwIfAborted();
        compressed = candidate;
        fromCache = true;
      } else {
        batchSignal.throwIfAborted();
        if (cacheStore !== null) {
          await evictCachedTarball(cacheStore, task.integrity, batchSignal, evictions);
        }
      }
    }
    if (compressed === undefined) {
      compressed = await fetchTarball(task.url, batchSignal);
      batchSignal.throwIfAborted();
      if (!(await verifySha512(compressed, task.expectedDigest)))
        throw fault('EINTEGRITY', `Package integrity mismatch: ${task.firstLocation}`);
    }
    const pkgData = await extractPackage(compressed, batchSignal);
    runningBytes += pkgData.totalBytes * task.refCount;
    if (runningBytes > maxPackageBytes)
      throw fault('E2BIG', 'Installed package files exceed 256 MiB');
    extracted[index] = pkgData;
    if (
      !fromCache &&
      cacheStore !== null &&
      !toPersistMap.has(task.integrity) &&
      queuedPersistBytes + compressed.byteLength <= maxCacheBytes
    ) {
      queuedPersistBytes += compressed.byteLength;
      toPersistMap.set(task.integrity, compressed);
    }
  });
  cachedByIntegrity.clear();

  const staged: Record<string, Uint8Array> = Object.create(null);
  const links = new Map<string, string>();
  let total = 0;
  for (let i = 0; i < validated.length; i++) {
    signal.throwIfAborted();
    const item = validated[i]!;
    const { files, pkg } = extracted[entryTaskIndex[i]!]!;
    if (pkg.version !== item.version)
      throw fault('EINVAL', 'Archive version disagrees with lockfile');
    noLifecycle(pkg);
    const bins =
      typeof pkg.bin === 'string' && typeof pkg.name === 'string'
        ? { [pkg.name.split('/').at(-1) ?? '']: pkg.bin }
        : // Lock metadata can supply bins absent from the packed manifest (for
          // example, an npm alias override). Targets must still be published files.
          (pkg.bin ?? item.bin ?? {});
    if (!record(bins)) throw fault('EINVAL', 'Invalid package bin map');
    const lockedBins = item.bin ?? {};
    if (!record(lockedBins) || Object.keys(bins).length !== Object.keys(lockedBins).length)
      throw fault('EINVAL', 'Package bins disagree with lockfile');
    for (const [name, target] of Object.entries(bins)) {
      if (
        !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name) ||
        typeof target !== 'string' ||
        !Object.hasOwn(lockedBins, name) ||
        typeof lockedBins[name] !== 'string' ||
        path.normalize(lockedBins[name]) !== path.normalize(target)
      )
        throw fault('EINVAL', 'Invalid locked package bin');
      const relative = path.normalize(target);
      if (
        path.isAbsolute(relative) ||
        relative.startsWith('../') ||
        relative === '..' ||
        target.includes('\\') ||
        target.includes('\0') ||
        !Object.hasOwn(files, relative)
      )
        throw fault('EINVAL', 'Package bin target must be a published file');
      const modules = item.location.slice(
        0,
        item.location.lastIndexOf('node_modules/') + 'node_modules/'.length,
      );
      const filename = base + '/' + modules + '.bin/' + name;
      if (links.has(filename))
        throw fault('ENOSYS', 'Conflicting package bin names are not yet supported');
      links.set(
        filename,
        path.relative(path.dirname(filename), base + '/' + item.location + '/' + relative),
      );
    }
    for (const [name, bytes] of Object.entries(files)) {
      total += bytes.length;
      if (total > maxPackageBytes) throw fault('E2BIG', 'Installed package files exceed 256 MiB');
      staged[base + '/' + item.location + '/' + name] = bytes;
    }
  }
  signal.throwIfAborted();
  const toPersist = [...toPersistMap.entries()];
  toPersistMap.clear();
  const writeController = new AbortController();
  const onParentAbort = () => writeController.abort(signal.reason);
  signal.addEventListener('abort', onParentAbort, { once: true });
  const writePromise =
    cacheStore !== null && toPersist.length > 0
      ? writeCachedTarballs(cacheStore, toPersist, concurrency, writeController.signal)
      : Promise.resolve();
  try {
    await fs.mount(staged);
    const linkEntries = [...links.entries()];
    await runBoundedPool(
      linkEntries,
      concurrency,
      signal,
      async ([filename, target], _index, batchSignal) => {
        batchSignal.throwIfAborted();
        // npm makes every bin target executable (bin-links), and the shell now honors
        // the owner execute bit, so a linked bin must carry it.
        await Promise.all([
          fs.chmod(path.resolve(path.dirname(filename), target), 0o755),
          fs.link(target, filename),
        ]);
      },
    );
    await writePromise;
  } catch (error) {
    writeController.abort(error);
    await writePromise;
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }
  signal.throwIfAborted();
}
