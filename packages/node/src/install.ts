import path from 'path-browserify';
import { type StreamBudget, boundedBytes, packageFiles } from './package-archive';
import {
  type PackageCacheBackend,
  type PackageCacheStore,
  TARBALL_TOUCH,
  abortReason,
  bindCacheStoreLimits,
  resolvePackageCacheStore,
  throwIfAborted,
  validatePackageCacheBackend,
  validatePackageCacheStore,
} from './package-cache-store';
import { fault, record } from './protocol';
import { type ResourcePolicy, resourceLimits } from './resource-policy';

interface InstallFilesystem {
  readFile(path: string, encoding: 'utf8'): Promise<string | Uint8Array>;
  mount(files: Record<string, Uint8Array>): Promise<void>;
  link(target: string, filename: string): Promise<void>;
  chmod(filename: string, mode: number): Promise<void>;
  /** Optional force-recursive removal for pre-prune and rollback. */
  rm?(path: string): Promise<void>;
  /**
   * Optional single-RPC atomic prune + mount + bin symlink commit on `cwd`.
   * When present, used instead of rm/mount/chmod/link and `executableFiles`
   * are written with mode 0o755.
   */
  commit?(
    cwd: string,
    files: Record<string, Uint8Array>,
    executableFiles: readonly string[],
    links: ReadonlyArray<readonly [filename: string, target: string]>,
  ): Promise<void>;
}

export interface InstallOptions {
  /** Override the persistent tarball store, or pass `null` to disable caching. */
  cacheStore?: PackageCacheStore | null;
  /** Select a built-in persistent tarball cache backend when `cacheStore` is omitted. */
  cacheBackend?: PackageCacheBackend;
  concurrency?: number;
  /** Caller-bound policy so concurrent operations do not read swapped globals across awaits. */
  limits?: ResourcePolicy;
}

export type OmittedPackageReason =
  | 'omit-optional'
  | 'unsupported-platform'
  | 'install-script'
  | 'parent-omitted';

export interface OmittedPackage {
  path: string;
  reason: OmittedPackageReason;
}

export interface InstallResult {
  omitted: OmittedPackage[];
}

const DEFAULT_INSTALL_CONCURRENCY = 16;
const MAX_INSTALL_CONCURRENCY = 64;
const EXTRACT_CONCURRENCY = 2;
const CACHE_GET_BATCH = 16;
const CACHE_PUT_BATCH = 32;
const CACHE_PUT_BYTES = 8 * 1024 * 1024;
const MAX_STAGED_INODES = 1_000_000;
const INTEGRITY_RE = /^sha512-([A-Za-z0-9+/]{86}==)$/;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

interface ValidatedLockEntry {
  location: string;
  modulesPrefix: string;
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
  fileCount: number;
}

interface UniqueTarballTask {
  url: URL;
  integrity: string;
  expectedDigest: string;
  firstLocation: string;
  refCount: number;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return record(value) && !Array.isArray(value);
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function json(value: string | Uint8Array): Record<string, unknown> {
  if (typeof value !== 'string') throw fault('EINVAL', 'Expected a UTF-8 manifest');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw fault('EINVAL', 'Manifest or lockfile is not valid JSON');
  }
  if (!isObj(parsed)) throw fault('EINVAL', 'Expected a manifest object');
  return parsed;
}

const INSTALL_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall'] as const;
const ROOT_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'] as const;

// npm only runs `prepare` on the root package (and git deps, which are rejected
// here), never on published registry tarballs; many registry packages retain
// author-side `prepare` scripts (e.g. husky or build) in their packed manifest.
function noLifecycle(manifest: Record<string, unknown>, isRoot: boolean, location: string) {
  const scripts = own(manifest, 'scripts');
  const blocked = isRoot ? ROOT_LIFECYCLE_SCRIPTS : INSTALL_LIFECYCLE_SCRIPTS;
  if (isObj(scripts) && blocked.some((name) => Object.hasOwn(scripts, name)))
    throw fault('ENOSYS', `Installation lifecycle scripts are not supported: ${location}`);
}

function toDigestSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
}

async function verifySha512(bytes: Uint8Array, expectedBase64: string): Promise<boolean> {
  let digestBuf: ArrayBuffer;
  try {
    if (typeof crypto === 'undefined' || typeof crypto.subtle?.digest !== 'function')
      throw fault('ENOTSUP', 'Web Crypto SHA-512 is unavailable');
    digestBuf = await crypto.subtle.digest('SHA-512', toDigestSource(bytes));
  } catch (error) {
    if (record(error) && typeof error.code === 'string') throw error;
    throw fault(
      'EIO',
      record(error) && typeof error.message === 'string'
        ? `Integrity digest failed: ${error.message}`
        : 'Integrity digest failed',
    );
  }
  const digest = new Uint8Array(digestBuf);
  return btoa(String.fromCharCode(...digest)) === expectedBase64;
}

async function fetchTarball(
  url: URL,
  signal: AbortSignal,
  limits: ResourcePolicy,
  budget?: StreamBudget,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  // Defer starting non-front downloads when transient memory is saturated.
  if (budget) await budget.grow(0, signal);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(fault('ETIMEDOUT', 'Package download timed out')),
    limits.timers.downloadMs,
  );
  let response: Response;
  try {
    const headLifetime = AbortSignal.any([signal, controller.signal]);
    try {
      response = await fetch(url, {
        credentials: 'omit',
        redirect: 'error',
        signal: headLifetime,
      });
    } catch (error) {
      if (headLifetime.aborted) throw abortReason(headLifetime);
      if (record(error) && typeof error.code === 'string') throw error;
      const msg =
        record(error) && typeof error.message === 'string' ? error.message : String(error);
      throw fault('EIO', `Package download failed: ${msg}`);
    }
    throwIfAborted(headLifetime);
    if (!response.ok || !response.body) {
      if (response.body) void response.body.cancel().catch(() => {});
      throw fault('EIO', `Package download failed: ${response.status}`);
    }
  } finally {
    // boundedBytes runs its own pausable body timer so budget stalls do not time out.
    clearTimeout(timer);
  }
  return await boundedBytes(response.body!, signal, { budget, label: 'archive', limits });
}

function parsePackedManifest(files: Record<string, Uint8Array>): Record<string, unknown> {
  const raw = Object.hasOwn(files, 'package.json') ? files['package.json'] : undefined;
  if (!raw) throw fault('EINVAL', 'Package archive has no manifest');
  let decoded: string;
  try {
    decoded = utf8Fatal.decode(toDigestSource(raw));
  } catch {
    throw fault('EINVAL', 'Package manifest is not valid UTF-8');
  }
  return json(decoded);
}

async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T, index: number, batchSignal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  throwIfAborted(signal);
  const batch = new AbortController();
  const onParentAbort = () => batch.abort(abortReason(signal));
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
          firstError = signal.aborted ? abortReason(signal) : error;
          batch.abort(
            firstError === undefined
              ? fault('ABORT_ERR', 'Operation aborted', { kind: 'lifecycle' })
              : firstError,
          );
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
  throwIfAborted(signal);
  if (hasError) throw firstError;
}

function resolveConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_INSTALL_CONCURRENCY;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw fault('EINVAL', 'Install concurrency must be a positive safe integer');
  return Math.min(value, MAX_INSTALL_CONCURRENCY);
}

/**
 * Deadlock-free inflight byte gate for bounded pool fetches and gunzip: the
 * lowest-index active task may always grow past `cap`, so progress is guaranteed
 * and over-cap is bounded by one task plus uncharged microtask overshoot.
 */
class InflightBudget {
  total = 0;
  minActive = 0;
  activeExtracts = 0;
  private readonly done: Uint8Array;
  private readonly waiters = new Set<() => void>();
  constructor(
    readonly cap: number,
    taskCount: number,
  ) {
    this.done = new Uint8Array(taskCount);
  }
  private wake(): void {
    if (this.waiters.size === 0) return;
    const snap = [...this.waiters];
    this.waiters.clear();
    for (const w of snap) w();
  }
  finishTask(index: number): void {
    this.done[index] = 1;
    while (this.minActive < this.done.length && this.done[this.minActive] === 1) this.minActive++;
    this.wake();
  }
  shrink(delta: number): void {
    if (delta <= 0) return;
    this.total = Math.max(0, this.total - delta);
    this.wake();
  }
  forceAdd(delta: number): void {
    if (delta > 0) this.total += delta;
  }
  async growFor(
    index: number,
    delta: number,
    signal: AbortSignal,
    pause?: () => void,
    resume?: () => void,
  ): Promise<void> {
    throwIfAborted(signal);
    if (delta < 0) return;
    const blocked = () =>
      index !== this.minActive &&
      (delta === 0 ? this.total > this.cap : this.total + delta > this.cap);
    if (blocked()) {
      pause?.();
      try {
        while (blocked()) {
          throwIfAborted(signal);
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              this.waiters.delete(resolveAndUnlisten);
              resolve();
            };
            const resolveAndUnlisten = () => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            };
            this.waiters.add(resolveAndUnlisten);
            signal.addEventListener('abort', onAbort, { once: true });
          });
        }
      } finally {
        resume?.();
      }
      throwIfAborted(signal);
    }
    this.total += delta;
  }
  async enterExtract(index: number, limit: number, signal: AbortSignal): Promise<() => void> {
    throwIfAborted(signal);
    while (index !== this.minActive && this.activeExtracts >= limit) {
      throwIfAborted(signal);
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          this.waiters.delete(resolveAndUnlisten);
          resolve();
        };
        const resolveAndUnlisten = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        this.waiters.add(resolveAndUnlisten);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    throwIfAborted(signal);
    this.activeExtracts++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeExtracts--;
      this.wake();
    };
  }
  forTask(index: number, tracker: { held: number }): StreamBudget {
    return {
      grow: async (delta, signal, pause, resume) => {
        await this.growFor(index, delta, signal, pause, resume);
        if (delta > 0) tracker.held += delta;
      },
      shrink: (delta) => {
        if (delta <= 0) return;
        const actual = Math.min(delta, tracker.held);
        tracker.held -= actual;
        this.shrink(actual);
      },
    };
  }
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
      throwIfAborted(signal);
    }
  })();
  // Avoid unhandled rejections if an abort races between waiters.
  task.catch(() => {});
  pending.set(key, task);
  return task;
}

async function writeCachedBatch(
  store: PackageCacheStore,
  entries: ReadonlyArray<readonly [string, Uint8Array]>,
  concurrency: number,
  signal: AbortSignal,
): Promise<void> {
  if (entries.length === 0 || signal.aborted) return;
  try {
    if (store.putMany) {
      await store.putMany(entries, signal);
      return;
    }
    await runBoundedPool(
      entries,
      concurrency,
      signal,
      async ([key, value], _index, batchSignal) => {
        try {
          await store.put(key, value, batchSignal);
        } catch {
          throwIfAborted(batchSignal);
        }
      },
    );
  } catch {
    // Persistent tarball caching is best-effort; caller propagates aborts.
  }
}

function validNamePart(segment: string): boolean {
  if (segment.length > 214 || !SAFE_SEGMENT_RE.test(segment)) return false;
  const low = segment.toLowerCase();
  return low !== 'node_modules' && low !== 'favicon.ico';
}

function parseLocation(
  location: string,
): { modulesPrefix: string; parent: string | undefined } | undefined {
  if (!location || location.includes('\0') || location.includes('\\')) return undefined;
  const parts = location.split('/');
  let p = 0;
  let lastNm = -1;
  let prevEnd = -1;
  let curEnd = -1;
  while (p < parts.length) {
    if (parts[p] !== 'node_modules') return undefined;
    lastNm = p;
    prevEnd = curEnd;
    p++;
    if (p >= parts.length) return undefined;
    const seg = parts[p]!;
    if (seg.startsWith('@')) {
      if (!validNamePart(seg.slice(1))) return undefined;
      p++;
      if (p >= parts.length || !validNamePart(parts[p]!)) return undefined;
      if (seg.length + 1 + parts[p]!.length > 214) return undefined;
      p++;
    } else {
      if (!validNamePart(seg)) return undefined;
      p++;
    }
    curEnd = p;
  }
  if (lastNm < 0) return undefined;
  return {
    modulesPrefix: parts.slice(0, lastNm + 1).join('/') + '/',
    parent: prevEnd > 0 ? parts.slice(0, prevEnd).join('/') : undefined,
  };
}

function packageBytesError(limit: number, actual: number): Error {
  return fault('E2BIG', `Installed package files exceed ${limit} bytes`, { limit, actual });
}

function isSupportedCpu(cpu: unknown): boolean {
  if (cpu === undefined) return true;
  return (
    Array.isArray(cpu) &&
    cpu.every((value): value is string => typeof value === 'string') &&
    cpu.includes('wasm32') &&
    !cpu.includes('!wasm32')
  );
}

/** Install an existing registry lock; resolution and script execution belong to later gates. */
export async function installLocked(
  fs: InstallFilesystem,
  cwd: string,
  signal: AbortSignal,
  omitOptional = false,
  options?: InstallOptions,
): Promise<InstallResult> {
  throwIfAborted(signal);
  const limits = options?.limits ?? resourceLimits();
  const concurrency = resolveConcurrency(options?.concurrency);
  const cacheBackend =
    options?.cacheBackend === undefined
      ? undefined
      : validatePackageCacheBackend(options.cacheBackend);
  const rawCacheStore =
    options?.cacheStore === undefined
      ? resolvePackageCacheStore(cacheBackend)
      : options.cacheStore === null
        ? null
        : validatePackageCacheStore(options.cacheStore);
  const cacheStore = rawCacheStore === null ? null : bindCacheStoreLimits(rawCacheStore, limits);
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
  throwIfAborted(signal);
  const manifest = json(rawManifest);
  const lock = json(rawLock);
  const lockPackages = own(lock, 'packages');
  const lockRoot = isObj(lockPackages) ? own(lockPackages, '') : undefined;
  if (own(lock, 'lockfileVersion') !== 3 || !isObj(lockPackages) || !isObj(lockRoot))
    throw fault('ENOSYS', 'Installation requires a version 3 package lock');
  noLifecycle(manifest, true, 'package.json');
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const requested = own(manifest, field) ?? {};
    const locked = own(lockRoot, field) ?? {};
    if (
      !isObj(requested) ||
      !isObj(locked) ||
      Object.keys(requested).length !== Object.keys(locked).length ||
      Object.entries(requested).some(
        ([name, value]) =>
          typeof value !== 'string' || !Object.hasOwn(locked, name) || locked[name] !== value,
      )
    )
      throw fault('EINVAL', 'Package manifest and lockfile are out of sync');
  }
  const entries = Object.entries(lockPackages)
    .filter(([name]) => name !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length > limits.install.lockedPackages)
    throw fault('E2BIG', `Too many locked packages (limit ${limits.install.lockedPackages})`, {
      limit: limits.install.lockedPackages,
      actual: entries.length,
    });
  const omittedLocations = new Set<string>();
  const omitted: OmittedPackage[] = [];
  const validated: ValidatedLockEntry[] = [];
  for (const [location, entry] of entries) {
    throwIfAborted(signal);
    const parsedLoc = parseLocation(location);
    if (!parsedLoc) throw fault('EINVAL', 'Invalid locked package path');
    let ancestorOmitted = false;
    let anc: string | undefined = parsedLoc.parent;
    while (anc !== undefined) {
      if (omittedLocations.has(anc)) {
        ancestorOmitted = true;
        break;
      }
      anc = parseLocation(anc)?.parent;
    }
    if (ancestorOmitted) {
      omittedLocations.add(location);
      omitted.push({ path: location, reason: 'parent-omitted' });
      continue;
    }
    if (!isObj(entry)) throw fault('EINVAL', 'Invalid locked package entry');
    const isOptional = own(entry, 'optional') === true;
    const isDevOptional = own(entry, 'devOptional') === true;
    if (omitOptional && isOptional) {
      omittedLocations.add(location);
      omitted.push({ path: location, reason: 'omit-optional' });
      continue;
    }
    if (own(entry, 'inBundle'))
      throw fault('ENOSYS', `Bundled dependencies are not supported: ${location}`);
    if (own(entry, 'link'))
      throw fault(
        'ENOSYS',
        `Unsupported linked, platform-specific or scripted package: ${location}`,
      );
    const hasUnsupportedPlatform =
      own(entry, 'os') !== undefined || !isSupportedCpu(own(entry, 'cpu'));
    const hasInstallScript = Boolean(own(entry, 'hasInstallScript'));
    if (hasUnsupportedPlatform || hasInstallScript) {
      if (isOptional || isDevOptional) {
        omittedLocations.add(location);
        omitted.push({
          path: location,
          reason: hasUnsupportedPlatform ? 'unsupported-platform' : 'install-script',
        });
        continue;
      }
      throw fault(
        'ENOSYS',
        `Unsupported linked, platform-specific or scripted package: ${location}`,
      );
    }
    const version = own(entry, 'version');
    const resolved = own(entry, 'resolved');
    const integrityRaw = own(entry, 'integrity');
    if (
      typeof version !== 'string' ||
      typeof resolved !== 'string' ||
      typeof integrityRaw !== 'string'
    )
      throw fault('EINVAL', 'Locked package requires version, registry URL and integrity');
    let url: URL;
    try {
      url = new URL(resolved);
    } catch {
      throw fault('EINVAL', 'Locked package resolved field is not a valid URL');
    }
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'registry.npmjs.org' ||
      url.port ||
      url.username ||
      url.password ||
      url.hash
    )
      throw fault(
        'ENOSYS',
        `Only public npm registry tarballs are currently supported: ${location}`,
      );
    const integrity = integrityRaw.length === 95 ? INTEGRITY_RE.exec(integrityRaw) : null;
    if (!integrity)
      throw fault('ENOSYS', `A SHA-512 registry integrity value is required: ${location}`);
    let canonical = false;
    try {
      const raw = atob(integrity[1]!);
      canonical = raw.length === 64 && btoa(raw) === integrity[1];
    } catch {
      canonical = false;
    }
    if (!canonical) throw fault('EINVAL', 'Invalid SHA-512 integrity encoding');
    validated.push({
      location,
      modulesPrefix: parsedLoc.modulesPrefix,
      version,
      url,
      integrity: integrityRaw,
      expectedDigest: integrity[1]!,
      bin: own(entry, 'bin'),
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

  const archiveLimit = limits.install.archiveBytes;
  const maxPackageBytes = limits.install.packageBytes;
  const maxCacheBytes = limits.snapshot.packageCacheBytes;
  const maxInodes = Math.min(limits.filesystem.maxInodes, MAX_STAGED_INODES);
  // Transient compressed + decompressing bytes across the pool. Extracted file
  // bytes leave this budget once retained in `extracted` under maxPackageBytes.
  const inflight = new InflightBudget(
    Math.min(
      Math.max(archiveLimit * 2, 16 * 1024 * 1024) + Math.min(maxCacheBytes, 128 * 1024 * 1024),
      256 * 1024 * 1024,
    ),
    uniqueTasks.length,
  );
  const extractLimit = Math.min(EXTRACT_CONCURRENCY, concurrency);
  const evictions = new Map<string, Promise<void>>();

  // Chunked lazy getMany ordered with pool dispatch: avoids loading thousands of
  // warm blobs up front while still batching IndexedDB/OPFS operations for hit
  // latency. Hits are charged to inflight and handed off to their task exactly once.
  const batchByStart = new Map<number, Promise<Map<number, Uint8Array>>>();
  const badIndices = new Set<number>();
  const deferredIndices = new Set<number>();
  const singleGet = async (
    task: UniqueTarballTask,
    batchSignal: AbortSignal,
    tracker: { held: number },
  ): Promise<Uint8Array | 'corrupt' | undefined> => {
    let value: unknown;
    try {
      value = await cacheStore!.get(task.integrity, batchSignal);
    } catch {
      throwIfAborted(batchSignal);
      return undefined;
    }
    throwIfAborted(batchSignal);
    if (value === undefined) return undefined;
    if (!(value instanceof Uint8Array) || value.byteLength > archiveLimit) return 'corrupt';
    inflight.forceAdd(value.byteLength);
    tracker.held += value.byteLength;
    return value;
  };
  const getCachedForTask = async (
    index: number,
    task: UniqueTarballTask,
    batchSignal: AbortSignal,
    tracker: { held: number },
  ): Promise<Uint8Array | 'corrupt' | undefined> => {
    if (cacheStore === null) return undefined;
    await inflight.growFor(index, 0, batchSignal);
    if (!cacheStore.getMany) return await singleGet(task, batchSignal, tracker);
    const batchStart = index - (index % CACHE_GET_BATCH);
    let batchPromise = batchByStart.get(batchStart);
    if (!batchPromise) {
      const batchEnd = Math.min(uniqueTasks.length, batchStart + CACHE_GET_BATCH);
      const keys = [...new Set(uniqueTasks.slice(batchStart, batchEnd).map((t) => t.integrity))];
      batchPromise = (async () => {
        const out = new Map<number, Uint8Array>();
        let raw: unknown;
        try {
          raw = await cacheStore.getMany!(keys, batchSignal);
        } catch {
          return out;
        }
        if (batchSignal.aborted || !(raw instanceof Map)) return out;
        let accepted = 0;
        let rawBytes = 0;
        for (const rv of raw.values()) {
          if (rv instanceof Uint8Array) rawBytes += rv.byteLength;
        }
        const readCap = Math.max(maxPackageBytes, maxCacheBytes, archiveLimit);
        const maybeTruncated = rawBytes > 0 && rawBytes + archiveLimit > readCap;
        const cap = Math.max(archiveLimit, 16 * 1024 * 1024);
        for (let bi = batchStart; bi < batchEnd; bi++) {
          const k = uniqueTasks[bi]!.integrity;
          if (!raw.has(k)) {
            if (maybeTruncated) deferredIndices.add(bi);
            continue;
          }
          const v: unknown = raw.get(k);
          if (!(v instanceof Uint8Array) || v.byteLength > archiveLimit) {
            badIndices.add(bi);
            continue;
          }
          if (accepted > 0 && accepted + v.byteLength > cap) {
            deferredIndices.add(bi);
            continue;
          }
          accepted += v.byteLength;
          inflight.forceAdd(v.byteLength);
          out.set(bi, v);
        }
        return out;
      })();
      batchPromise.catch(() => {});
      batchByStart.set(batchStart, batchPromise);
    }
    const resolved = await batchPromise;
    if (batchSignal.aborted) {
      const stale = resolved.get(index);
      if (stale) {
        resolved.delete(index);
        inflight.shrink(stale.byteLength);
      }
      throw abortReason(batchSignal);
    }
    const hit = resolved.get(index);
    if (hit) {
      resolved.delete(index);
      tracker.held += hit.byteLength;
      return hit;
    }
    if (badIndices.has(index)) return 'corrupt';
    if (deferredIndices.has(index)) {
      await inflight.growFor(index, 0, batchSignal);
      return await singleGet(task, batchSignal, tracker);
    }
    return undefined;
  };

  const persistedIntegrities = new Set<string>();
  const hitIntegrities = new Set<string>();
  let totalPersistBytes = 0;
  const pendingPersist: Array<readonly [string, Uint8Array]> = [];

  let runningBytes = 0;
  let runningFiles = 0;
  const extracted = new Array<ExtractedPackage>(uniqueTasks.length);
  try {
    await runBoundedPool(uniqueTasks, concurrency, signal, async (task, index, batchSignal) => {
      const tracker = { held: 0 };
      const taskBudget = inflight.forTask(index, tracker);
      let compressed: Uint8Array | undefined;
      try {
        let fromCache = false;
        const cached = await getCachedForTask(index, task, batchSignal, tracker);
        if (cached instanceof Uint8Array) {
          const ok = await verifySha512(cached, task.expectedDigest);
          throwIfAborted(batchSignal);
          if (ok) {
            compressed = cached;
            fromCache = true;
            hitIntegrities.add(task.integrity);
          } else {
            taskBudget.shrink(cached.byteLength);
            if (cacheStore !== null)
              await evictCachedTarball(cacheStore, task.integrity, batchSignal, evictions);
          }
        } else if (cached === 'corrupt' && cacheStore !== null) {
          await evictCachedTarball(cacheStore, task.integrity, batchSignal, evictions);
        }

        if (compressed === undefined) {
          compressed = await fetchTarball(task.url, batchSignal, limits, taskBudget);
          throwIfAborted(batchSignal);
          if (!(await verifySha512(compressed, task.expectedDigest)))
            throw fault('EINTEGRITY', `Package integrity mismatch: ${task.firstLocation}`);
          throwIfAborted(batchSignal);
        }

        // Do not suppress on hitIntegrities: a deferred or later-batch cross-URL
        // duplicate may miss after concurrent peer eviction and should repopulate.
        const willPersist =
          !fromCache &&
          cacheStore !== null &&
          !persistedIntegrities.has(task.integrity) &&
          totalPersistBytes + compressed.byteLength <= maxCacheBytes;
        if (willPersist) {
          persistedIntegrities.add(task.integrity);
          totalPersistBytes += compressed.byteLength;
        }

        const releaseExtract = await inflight.enterExtract(index, extractLimit, batchSignal);
        let files: Record<string, Uint8Array>;
        try {
          if (runningBytes > maxPackageBytes)
            throw packageBytesError(maxPackageBytes, runningBytes);
          if (runningFiles > maxInodes)
            throw fault('E2BIG', `Installed package inodes exceed ${maxInodes} limit`, {
              limit: maxInodes,
              actual: runningFiles,
            });
          const remBytes = Math.floor((maxPackageBytes - runningBytes) / task.refCount);
          const remFiles = Math.floor((maxInodes - runningFiles) / task.refCount);
          try {
            files = await packageFiles(compressed, batchSignal, {
              budget: taskBudget,
              releaseCompressed: willPersist ? 0 : compressed.byteLength,
              maxFileBytes: remBytes,
              maxFiles: remFiles,
              limits,
              packageName: task.firstLocation,
            });
          } catch (error) {
            if (
              !batchSignal.aborted &&
              record(error) &&
              error.code === 'E2BIG' &&
              typeof error.message === 'string'
            ) {
              if (error.message.startsWith('Installed package files exceed'))
                throw packageBytesError(maxPackageBytes, maxPackageBytes + 1);
              if (error.message === 'Too many package files' && remFiles < 10000)
                throw fault('E2BIG', `Installed package inodes exceed ${maxInodes} limit`, {
                  limit: maxInodes,
                  actual: maxInodes + 1,
                });
            }
            throw error;
          }
        } finally {
          releaseExtract();
        }
        const toSave = willPersist ? compressed : undefined;
        compressed = undefined;
        const pkg = parsePackedManifest(files);
        if (typeof own(pkg, 'version') !== 'string')
          throw fault('EINVAL', 'Archive version disagrees with lockfile');
        noLifecycle(pkg, false, task.firstLocation);
        let totalBytes = 0;
        let fileCount = 0;
        for (const bytes of Object.values(files)) {
          totalBytes += bytes.byteLength;
          fileCount++;
        }
        runningBytes += totalBytes * task.refCount;
        if (runningBytes > maxPackageBytes) throw packageBytesError(maxPackageBytes, runningBytes);
        runningFiles += fileCount * task.refCount;
        if (runningFiles > maxInodes)
          throw fault('E2BIG', `Installed package inodes exceed ${maxInodes} limit`, {
            limit: maxInodes,
            actual: runningFiles,
          });
        // Retained extracted bytes are now bounded by runningBytes/maxPackageBytes.
        taskBudget.shrink(totalBytes);
        extracted[index] = { files, pkg, totalBytes, fileCount };

        if (toSave !== undefined) {
          // Transfer compressed charge from task tracker to end-of-install writes.
          tracker.held -= Math.min(tracker.held, toSave.byteLength);
          pendingPersist.push([task.integrity, toSave]);
        }
      } finally {
        if (tracker.held > 0) taskBudget.shrink(tracker.held);
        inflight.finishTask(index);
      }
    });
    await Promise.allSettled([...evictions.values()]);
  } catch (error) {
    // Discard references; batch abort settles any in-flight evict best-effort.
    pendingPersist.length = 0;
    extracted.length = 0;
    await Promise.allSettled([...evictions.values(), ...batchByStart.values()]);
    throwIfAborted(signal);
    throw error;
  }
  batchByStart.clear();

  const staged: Record<string, Uint8Array> = Object.create(null);
  const stagedDirs = new Set<string>();
  const links = new Map<string, string>();
  const executables = new Set<string>();
  const claimLeaf = (absPath: string) => {
    if (Object.hasOwn(staged, absPath) || links.has(absPath) || stagedDirs.has(absPath))
      throw fault('EINVAL', 'Conflicting staged install paths');
    let cur = absPath;
    for (;;) {
      const slash = cur.lastIndexOf('/');
      if (slash <= base.length) break;
      cur = cur.slice(0, slash);
      if (Object.hasOwn(staged, cur) || links.has(cur))
        throw fault('EINVAL', 'Conflicting staged install paths');
      if (stagedDirs.has(cur)) break;
      stagedDirs.add(cur);
    }
  };
  let total = 0;
  let totalInodes = 0;
  const checkInodes = () => {
    const actual = totalInodes + stagedDirs.size;
    if (actual > maxInodes)
      throw fault('E2BIG', `Installed package inodes exceed ${maxInodes} limit`, {
        limit: maxInodes,
        actual,
      });
  };
  for (let i = 0; i < validated.length; i++) {
    throwIfAborted(signal);
    const item = validated[i]!;
    const { files, pkg } = extracted[entryTaskIndex[i]!]!;
    if (own(pkg, 'version') !== item.version)
      throw fault('EINVAL', 'Archive version disagrees with lockfile');
    noLifecycle(pkg, false, item.location);
    const pkgBin = own(pkg, 'bin');
    const pkgName = own(pkg, 'name');
    const bins =
      typeof pkgBin === 'string' && typeof pkgName === 'string'
        ? { [pkgName.split('/').at(-1) ?? '']: pkgBin }
        : // Lock metadata can supply bins absent from the packed manifest (for
          // example, an npm alias override). Targets must still be published files.
          (pkgBin ?? item.bin ?? {});
    if (!isObj(bins)) throw fault('EINVAL', 'Invalid package bin map');
    const lockedBins = item.bin ?? {};
    if (!isObj(lockedBins) || Object.keys(bins).length !== Object.keys(lockedBins).length)
      throw fault('EINVAL', 'Package bins disagree with lockfile');
    for (const [name, target] of Object.entries(bins)) {
      if (
        name.length > 214 ||
        !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name) ||
        typeof target !== 'string' ||
        target.length === 0 ||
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
        relative === '.' ||
        target.includes('\\') ||
        target.includes('\0') ||
        !Object.hasOwn(files, relative)
      )
        throw fault('EINVAL', 'Package bin target must be a published file');
      const filename = base + '/' + item.modulesPrefix + '.bin/' + name;
      if (links.has(filename))
        throw fault(
          'ENOSYS',
          `Conflicting package bin names are not yet supported: ${item.location} (${name})`,
        );
      const absTarget = base + '/' + item.location + '/' + relative;
      claimLeaf(filename);
      links.set(filename, path.relative(path.dirname(filename), absTarget));
      executables.add(absTarget);
      totalInodes++;
      checkInodes();
    }
    for (const [name, bytes] of Object.entries(files)) {
      total += bytes.byteLength;
      if (total > maxPackageBytes) throw packageBytesError(maxPackageBytes, total);
      const abs = base + '/' + item.location + '/' + name;
      claimLeaf(abs);
      staged[abs] = bytes;
      totalInodes++;
      checkInodes();
    }
  }
  extracted.length = 0;
  stagedDirs.clear();
  throwIfAborted(signal);

  const linkEntries = [...links.entries()] as Array<readonly [string, string]>;
  const nodeModulesPath = base + '/node_modules';
  const rollback = async () => {
    if (!fs.rm) return;
    try {
      await fs.rm(nodeModulesPath);
    } catch {
      /* Rollback is best-effort (e.g. closed container or unlinked races). */
    }
  };

  const writeController = new AbortController();
  const onParentAbort = () => writeController.abort(abortReason(signal));
  signal.addEventListener('abort', onParentAbort, { once: true });
  const largePersist = totalPersistBytes >= CACHE_PUT_BYTES;
  const flushChain = (async () => {
    if (cacheStore === null || (pendingPersist.length === 0 && hitIntegrities.size === 0)) return;
    const ws = writeController.signal;
    if (hitIntegrities.size > 0 && !ws.aborted) {
      const toTouch =
        persistedIntegrities.size === 0
          ? [...hitIntegrities]
          : [...hitIntegrities].filter((key) => !persistedIntegrities.has(key));
      const touch: unknown =
        toTouch.length > 0 ? Reflect.get(cacheStore, TARBALL_TOUCH) : undefined;
      if (typeof touch === 'function') {
        try {
          await Reflect.apply(touch, cacheStore, [toTouch, ws]);
        } catch {
          /* Best-effort LRU refresh for warm hits and before eviction-triggering writes. */
        }
      }
    }
    let pos = 0;
    while (pos < pendingPersist.length && !ws.aborted) {
      const chunk: Array<readonly [string, Uint8Array]> = [];
      let bytes = 0;
      while (pos < pendingPersist.length && chunk.length < CACHE_PUT_BATCH) {
        const entry = pendingPersist[pos]!;
        if (chunk.length > 0 && bytes + entry[1].byteLength > CACHE_PUT_BYTES) break;
        chunk.push(entry);
        bytes += entry[1].byteLength;
        // Release completed/submitted prefix entries as we stream writes.
        pendingPersist[pos] = ['', new Uint8Array(0)];
        pos++;
      }
      await writeCachedBatch(cacheStore, chunk, concurrency, ws);
      chunk.length = 0;
    }
    pendingPersist.length = 0;
  })();
  flushChain.catch(() => {});
  let mutated = false;
  let abortedWrite = false;
  try {
    // Large persists finish before mount/commit structured cloning; small batches
    // overlap with FS commit as before to hide cold-path storage latency.
    if (largePersist) {
      await flushChain;
      throwIfAborted(signal);
    }
    if (fs.commit) {
      try {
        await fs.commit(cwd, staged, [...executables], linkEntries);
      } catch (error) {
        // Kernel commit is atomic on success/normal reject, but ETIMEDOUT or abort
        // during RPC can leave a late-completing tree; clear stale partial state.
        if (signal.aborted || (record(error) && error.code === 'ETIMEDOUT')) mutated = true;
        throw error;
      }
      mutated = true;
    } else {
      if (fs.rm) {
        mutated = true;
        await fs.rm(nodeModulesPath);
        throwIfAborted(signal);
      }
      if (Object.keys(staged).length > 0 || !fs.rm) {
        mutated = true;
        await fs.mount(staged);
      }
      await runBoundedPool(
        linkEntries,
        concurrency,
        signal,
        async ([filename, target], _index, batchSignal) => {
          throwIfAborted(batchSignal);
          // npm makes every bin target executable (bin-links), and the shell now honors
          // the owner execute bit, so a linked bin must carry it.
          await Promise.all([
            fs.chmod(path.resolve(path.dirname(filename), target), 0o755),
            fs.link(target, filename),
          ]);
        },
      );
    }
    await flushChain;
    throwIfAborted(signal);
    return { omitted };
  } catch (error) {
    abortedWrite = true;
    writeController.abort(
      error === undefined ? fault('ABORT_ERR', 'Operation aborted', { kind: 'lifecycle' }) : error,
    );
    await flushChain.catch(() => {});
    if (mutated) await rollback();
    throwIfAborted(signal);
    throw error;
  } finally {
    signal.removeEventListener('abort', onParentAbort);
    if (!abortedWrite) await flushChain.catch(() => {});
  }
}
