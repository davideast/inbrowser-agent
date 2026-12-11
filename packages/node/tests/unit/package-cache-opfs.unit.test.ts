import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserContainer,
  ChannelError,
  SandboxContainer,
  UnsupportedError,
  createAutoPackageCacheStore,
  createOpfsPackageCacheStore,
  resolvePackageCacheStore,
} from '../../src/index';
import { installLocked } from '../../src/install';
import {
  type OpfsDirectoryLike,
  type OpfsFileLike,
  type OpfsStorageProvider,
  type OpfsWritableLike,
  clearOpfsPackageCache,
  opfsTarballFilename,
} from '../../src/package-cache-opfs';
import {
  type PackageCacheStore,
  defaultPackageCacheStore,
  isPackageCacheBackend,
  validatePackageCacheBackend,
} from '../../src/package-cache-store';
import { VERSION } from '../../src/protocol';
import { installResourcePolicy, resolveResourcePolicy } from '../../src/resource-policy';
import { SANDBOX_PROTOCOL_VERSION, installSandboxHost } from '../../src/sandbox-host';

const enc = new TextEncoder();

function domError(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

interface MockFileNode {
  kind: 'file';
  bytes: Uint8Array;
  openWritables: number;
  sizeOverride?: number;
  arrayBufferCalls: number;
  readError?: Error;
}

interface MockDirNode {
  kind: 'dir';
  children: Map<string, MockFileNode | MockDirNode>;
}

interface MockOpfsHooks {
  withoutCreateWritable?: boolean;
  onGetDirectory?: () => Promise<void> | void;
  onGetDirectoryHandle?: (path: string, create: boolean) => Promise<void> | void;
  onGetFileHandle?: (path: string, create: boolean) => Promise<void> | void;
  onGetFile?: (path: string) => Promise<void> | void;
  onArrayBuffer?: (path: string) => Promise<void> | void;
  onCreateWritable?: (path: string) => Promise<void> | void;
  onWrite?: (path: string, data: Uint8Array, abortSignal: AbortSignal) => Promise<void> | void;
  onClose?: (path: string) => Promise<void> | void;
  onAbort?: (path: string, reason: unknown) => Promise<void> | void;
  onRemoveEntry?: (path: string, recursive: boolean) => Promise<void> | void;
}

function createMockOpfs(hooks: MockOpfsHooks = {}) {
  const rootNode: MockDirNode = { kind: 'dir', children: new Map() };
  const stats = {
    getDirectory: 0,
    getFileReads: 0,
    createWritable: 0,
    writes: 0,
    closes: 0,
    aborts: 0,
    removes: 0,
    activeOps: 0,
    peakActiveOps: 0,
  };

  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    stats.activeOps += 1;
    if (stats.activeOps > stats.peakActiveOps) stats.peakActiveOps = stats.activeOps;
    try {
      return await fn();
    } finally {
      stats.activeOps -= 1;
    }
  };

  const makeFileHandle = (node: MockFileNode, fullPath: string): OpfsFileLike => {
    const base: OpfsFileLike = {
      async getFile() {
        return await track(async () => {
          stats.getFileReads += 1;
          await hooks.onGetFile?.(fullPath);
          if (node.readError) throw node.readError;
          const snapshot = new Uint8Array(node.bytes);
          const reportedSize = node.sizeOverride ?? snapshot.byteLength;
          return {
            size: reportedSize,
            async arrayBuffer() {
              node.arrayBufferCalls += 1;
              await hooks.onArrayBuffer?.(fullPath);
              if (node.readError) throw node.readError;
              const copy = new Uint8Array(snapshot.byteLength);
              copy.set(snapshot);
              return copy.buffer;
            },
          };
        });
      },
    };
    if (!hooks.withoutCreateWritable) {
      base.createWritable = async (): Promise<OpfsWritableLike> => {
        return await track(async () => {
          stats.createWritable += 1;
          await hooks.onCreateWritable?.(fullPath);
          if (node.openWritables > 0) {
            throw domError('NoModificationAllowedError', `Locked file: ${fullPath}`);
          }
          node.openWritables += 1;
          let staged: Uint8Array = new Uint8Array(0);
          let closed = false;
          let aborted = false;
          const writeCancel = new AbortController();
          return {
            async write(data: Uint8Array<ArrayBuffer>) {
              if (closed || aborted) throw new TypeError('Writable stream is not open');
              await track(async () => {
                stats.writes += 1;
                await hooks.onWrite?.(fullPath, data, writeCancel.signal);
                staged = new Uint8Array(data);
              });
            },
            async close() {
              if (closed || aborted) throw new TypeError('Writable stream is already closed');
              await track(async () => {
                stats.closes += 1;
                await hooks.onClose?.(fullPath);
                closed = true;
                node.bytes = staged;
                node.sizeOverride = undefined;
                node.openWritables -= 1;
              });
            },
            async abort(reason?: unknown) {
              if (closed || aborted) throw new TypeError('Writable stream cannot be aborted');
              aborted = true;
              stats.aborts += 1;
              writeCancel.abort(reason);
              try {
                await hooks.onAbort?.(fullPath, reason);
              } finally {
                node.openWritables -= 1;
              }
            },
          };
        });
      };
    }
    return base;
  };

  const makeDirHandle = (dirNode: MockDirNode, prefix: string): OpfsDirectoryLike => ({
    async getDirectoryHandle(name: string, options?: { create?: boolean }) {
      const create = options?.create === true;
      const fullPath = prefix ? `${prefix}/${name}` : name;
      await hooks.onGetDirectoryHandle?.(fullPath, create);
      const existing = dirNode.children.get(name);
      if (existing) {
        if (existing.kind !== 'dir') throw domError('TypeMismatchError', `${fullPath} is a file`);
        return makeDirHandle(existing, fullPath);
      }
      if (!create) throw domError('NotFoundError', `Missing directory: ${fullPath}`);
      const created: MockDirNode = { kind: 'dir', children: new Map() };
      dirNode.children.set(name, created);
      return makeDirHandle(created, fullPath);
    },
    async getFileHandle(name: string, options?: { create?: boolean }) {
      const create = options?.create === true;
      const fullPath = prefix ? `${prefix}/${name}` : name;
      await hooks.onGetFileHandle?.(fullPath, create);
      const existing = dirNode.children.get(name);
      if (existing) {
        if (existing.kind !== 'file') throw domError('TypeMismatchError', `${fullPath} is a dir`);
        return makeFileHandle(existing, fullPath);
      }
      if (!create) throw domError('NotFoundError', `Missing file: ${fullPath}`);
      // Match Chromium OPFS: create: true materializes an empty 0-byte file entry immediately.
      const created: MockFileNode = {
        kind: 'file',
        bytes: new Uint8Array(0),
        openWritables: 0,
        arrayBufferCalls: 0,
      };
      dirNode.children.set(name, created);
      return makeFileHandle(created, fullPath);
    },
    async removeEntry(name: string, options?: { recursive?: boolean }) {
      const recursive = options?.recursive === true;
      const fullPath = prefix ? `${prefix}/${name}` : name;
      stats.removes += 1;
      await hooks.onRemoveEntry?.(fullPath, recursive);
      const existing = dirNode.children.get(name);
      if (!existing) throw domError('NotFoundError', `Missing entry: ${fullPath}`);
      if (existing.kind === 'file' && existing.openWritables > 0) {
        throw domError('NoModificationAllowedError', `Locked file: ${fullPath}`);
      }
      if (existing.kind === 'dir' && existing.children.size > 0 && !recursive) {
        throw domError('InvalidModificationError', `Non-empty directory: ${fullPath}`);
      }
      dirNode.children.delete(name);
    },
  });

  const provider: OpfsStorageProvider = {
    async getDirectory() {
      stats.getDirectory += 1;
      await hooks.onGetDirectory?.();
      return makeDirHandle(rootNode, '');
    },
  };

  const getNode = (relPath: string): MockFileNode | MockDirNode | undefined => {
    let cur: MockFileNode | MockDirNode = rootNode;
    for (const part of relPath.split('/').filter(Boolean)) {
      if (cur.kind !== 'dir') return undefined;
      const next = cur.children.get(part);
      if (!next) return undefined;
      cur = next;
    }
    return cur;
  };

  const listDir = (relPath: string): string[] => {
    const node = getNode(relPath);
    if (!node || node.kind !== 'dir') return [];
    return [...node.children.keys()].sort();
  };

  const seedRawFile = (
    relPath: string,
    bytes: Uint8Array,
    extra?: { sizeOverride?: number; readError?: Error },
  ): MockFileNode => {
    const parts = relPath.split('/').filter(Boolean);
    const filename = parts.pop()!;
    let cur = rootNode;
    for (const part of parts) {
      let next = cur.children.get(part);
      if (!next) {
        next = { kind: 'dir', children: new Map() };
        cur.children.set(part, next);
      }
      if (next.kind !== 'dir') throw new Error(`Expected dir at ${part}`);
      cur = next;
    }
    const file: MockFileNode = {
      kind: 'file',
      bytes: new Uint8Array(bytes),
      openWritables: 0,
      arrayBufferCalls: 0,
      ...(extra?.sizeOverride !== undefined ? { sizeOverride: extra.sizeOverride } : {}),
      ...(extra?.readError !== undefined ? { readError: extra.readError } : {}),
    };
    cur.children.set(filename, file);
    return file;
  };

  const seedDir = (relPath: string): MockDirNode => {
    let cur = rootNode;
    for (const part of relPath.split('/').filter(Boolean)) {
      let next = cur.children.get(part);
      if (!next) {
        next = { kind: 'dir', children: new Map() };
        cur.children.set(part, next);
      }
      if (next.kind !== 'dir') throw new Error(`Expected dir at ${part}`);
      cur = next;
    }
    return cur;
  };

  return { provider, stats, rootNode, getNode, listDir, seedRawFile, seedDir };
}

function createMemoryFallback(withBatch: boolean) {
  const map = new Map<string, Uint8Array>();
  const calls = { get: 0, put: 0, delete: 0, getMany: 0, putMany: 0, deleteMany: 0 };
  const store: PackageCacheStore = {
    async get(key, signal) {
      signal.throwIfAborted();
      calls.get += 1;
      const value = map.get(key);
      return value ? new Uint8Array(value) : undefined;
    },
    async put(key, value, signal) {
      signal.throwIfAborted();
      calls.put += 1;
      map.set(key, new Uint8Array(value));
    },
    async delete(key, signal) {
      signal.throwIfAborted();
      calls.delete += 1;
      map.delete(key);
    },
    ...(withBatch
      ? {
          async getMany(keys: readonly string[], signal: AbortSignal) {
            signal.throwIfAborted();
            calls.getMany += 1;
            const out = new Map<string, Uint8Array>();
            for (const key of keys) {
              const value = map.get(key);
              if (value) out.set(key, new Uint8Array(value));
            }
            return out;
          },
          async putMany(
            entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
            signal: AbortSignal,
          ) {
            signal.throwIfAborted();
            calls.putMany += 1;
            for (const [key, value] of entries) map.set(key, new Uint8Array(value));
          },
          async deleteMany(keys: readonly string[], signal: AbortSignal) {
            signal.throwIfAborted();
            calls.deleteMany += 1;
            for (const key of keys) map.delete(key);
          },
        }
      : {}),
  };
  return { map, calls, store };
}

async function expectErrorCode(run: () => Promise<unknown>, code: string): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    return error;
  }
  throw new Error(`Expected rejection with code ${code}`);
}

function buildTar(entries: Record<string, string>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = enc.encode(content);
    const header = new Uint8Array(512);
    header.set(enc.encode(name), 0);
    header.set(enc.encode('0000644\0'), 100);
    header.set(enc.encode('0000000\0'), 108);
    header.set(enc.encode('0000000\0'), 116);
    header.set(enc.encode(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
    header.set(enc.encode(`${(1700000000).toString(8).padStart(11, '0')}\0`), 136);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.set(enc.encode('ustar\0'), 257);
    header.set(enc.encode('00'), 263);
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    header.set(enc.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
    blocks.push(header);
    const padded = Math.ceil(data.length / 512) * 512;
    const body = new Uint8Array(padded);
    body.set(data, 0);
    blocks.push(body);
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((acc, b) => acc + b.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.length;
  }
  return out;
}

function makeTarball(pkgJson: Record<string, unknown>, indexJs: string) {
  const tgz = new Uint8Array(
    gzipSync(
      buildTar({
        'package/package.json': JSON.stringify(pkgJson),
        'package/index.js': indexJs,
      }),
    ),
  );
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  return { tgz, integrity };
}

function makeResponse(bytes: Uint8Array, status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
  return new Response(body, { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
  installResourcePolicy(resolveResourcePolicy());
});

describe('opfsTarballFilename', () => {
  it('derives deterministic SHA-256 hex names immune to slashes, pluses, and traversal', async () => {
    const sri = 'sha512-abc/def+ghi/jkl==';
    const expected = `t-${createHash('sha256').update(sri, 'utf8').digest('hex')}.bin`;
    const first = await opfsTarballFilename(sri);
    const second = await opfsTarballFilename(sri);
    expect(first).toBe(expected);
    expect(second).toBe(expected);
    expect(first).toMatch(/^t-[0-9a-f]{64}\.bin$/);

    const traversal = await opfsTarballFilename('../../etc/passwd');
    expect(traversal).toMatch(/^t-[0-9a-f]{64}\.bin$/);
    expect(traversal).not.toBe(first);

    // Exact 256 UTF-8 byte boundary passes; 257 UTF-8 bytes fails.
    const exact256 = 'a'.repeat(256);
    expect(await opfsTarballFilename(exact256)).toMatch(/^t-[0-9a-f]{64}\.bin$/);
    // Valid surrogate pair (4 UTF-8 bytes * 64 = 256 bytes) passes.
    const emoji256 = '\uD83D\uDE00'.repeat(64);
    expect(await opfsTarballFilename(emoji256)).toMatch(/^t-[0-9a-f]{64}\.bin$/);
  });

  it('rejects empty, NUL, oversized, non-string, and lone-surrogate keys with EINVAL', async () => {
    const badKeys: unknown[] = [
      '',
      'bad\0key',
      'a'.repeat(257),
      '\u00e9'.repeat(129), // 258 UTF-8 bytes
      '\uD800',
      '\uD801',
      '\uDC00',
      'prefix-\uD800-suffix',
      null,
      undefined,
      123,
      {},
    ];
    for (const bad of badKeys) {
      await expectErrorCode(() => opfsTarballFilename(bad as string), 'EINVAL');
    }
  });
});

describe('createOpfsPackageCacheStore', () => {
  it('round-trips single and batched ops under inbrowser-node/package-cache/v1/tarballs/', async () => {
    const mock = createMockOpfs();
    const store = createOpfsPackageCacheStore({ provider: mock.provider });
    const signal = new AbortController().signal;

    // Missing namespace: get/getMany/delete/deleteMany must not create directories.
    expect(await store.get('sha512-missing==', signal)).toBeUndefined();
    expect((await store.getMany!(['sha512-missing=='], signal)).size).toBe(0);
    await store.delete('sha512-missing==', signal);
    await store.deleteMany!(['sha512-missing=='], signal);
    expect(mock.listDir('')).toEqual([]);

    // Empty batch calls are pure no-ops.
    expect((await store.getMany!([], signal)).size).toBe(0);
    await store.putMany!([], signal);
    await store.deleteMany!([], signal);

    const k1 = 'sha512-alpha/beta+1==';
    const k2 = 'sha512-empty==';
    const k3 = 'sha512-subarray==';
    const k4 = 'sha512-sab==';
    const v1 = enc.encode('tarball-alpha');
    const mutableV1 = new Uint8Array(v1);
    const putPromise = store.put(k1, mutableV1, signal);
    // Caller mutates source buffer synchronously after invoking put().
    mutableV1[0] ^= 0xff;
    await putPromise;

    const padded = new Uint8Array([9, 9, 1, 2, 3, 4, 9]);
    const sab = new SharedArrayBuffer(6);
    const sabView = new Uint8Array(sab, 1, 4);
    sabView.set([5, 6, 7, 8]);
    await store.putMany!(
      [
        [k2, new Uint8Array(0)],
        [k3, padded.subarray(2, 6)],
        [k4, sabView],
      ],
      signal,
    );

    const files = mock.listDir('inbrowser-node/package-cache/v1/tarballs');
    expect(files).toHaveLength(4);
    expect(files).toContain(await opfsTarballFilename(k1));
    expect(await store.get(k1, signal)).toEqual(v1);

    const hits = await store.getMany!([k1, k2, k3, k4, 'sha512-absent=='], signal);
    expect(hits.size).toBe(4);
    expect(hits.get(k1)).toEqual(v1);
    expect(hits.get(k2)).toEqual(new Uint8Array(0));
    expect(hits.get(k3)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(hits.get(k4)).toEqual(new Uint8Array([5, 6, 7, 8]));

    await store.delete(k1, signal);
    expect(await store.get(k1, signal)).toBeUndefined();
    await store.deleteMany!([k2, k3, 'sha512-absent=='], signal);
    expect(mock.listDir('inbrowser-node/package-cache/v1/tarballs')).toEqual([
      await opfsTarballFilename(k4),
    ]);

    // clearOpfsPackageCache wipes tarballs and does not leave a stale cached directory handle.
    await clearOpfsPackageCache(signal, mock.provider);
    expect(await store.get(k4, signal)).toBeUndefined();
    await clearOpfsPackageCache(signal, mock.provider); // Idempotent when absent.
    await store.put(k1, v1, signal);
    expect(await store.get(k1, signal)).toEqual(v1);
  });

  it('deduplicates keys in batch calls, serializes concurrent same-key ops, and bounds concurrency', async () => {
    const mock = createMockOpfs({
      async onWrite() {
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
      async onGetFile() {
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    });
    const store = createOpfsPackageCacheStore({ provider: mock.provider, concurrency: 3 });
    const signal = new AbortController().signal;

    // Duplicate key in putMany: last write wins, written only once.
    await store.putMany!(
      [
        ['sha512-dup==', enc.encode('first')],
        ['sha512-other==', enc.encode('other')],
        ['sha512-dup==', enc.encode('second')],
      ],
      signal,
    );
    expect(mock.stats.createWritable).toBe(2);
    expect(await store.get('sha512-dup==', signal)).toEqual(enc.encode('second'));

    // Invalid key later in batch still throws EINVAL even when earlier key is duplicated.
    await expectErrorCode(
      () =>
        store.putMany!(
          [
            ['sha512-dup==', enc.encode('x')],
            ['', enc.encode('y')],
          ],
          signal,
        ),
      'EINVAL',
    );
    await expectErrorCode(
      () => store.put('sha512-dup==', 'not-bytes' as unknown as Uint8Array, signal),
      'EINVAL',
    );

    // Duplicate keys in getMany and deleteMany execute once per unique key.
    mock.stats.getFileReads = 0;
    const got = await store.getMany!(['sha512-dup==', 'sha512-dup==', 'sha512-other=='], signal);
    expect(got.size).toBe(2);
    expect(mock.stats.getFileReads).toBe(2);

    mock.stats.removes = 0;
    await store.deleteMany!(['sha512-dup==', 'sha512-dup==', 'sha512-other=='], signal);
    expect(mock.stats.removes).toBe(2);

    // Overlapping concurrent puts/gets/deletes on the exact same key never hit NoModificationAllowedError.
    const sameKey = 'sha512-race==';
    const finalPayload = enc.encode('payload-4');
    await Promise.all([
      store.put(sameKey, enc.encode('payload-1'), signal),
      store.put(sameKey, enc.encode('payload-2'), signal),
      store.get(sameKey, signal),
      store.put(sameKey, enc.encode('payload-3'), signal),
      store.put(sameKey, finalPayload, signal),
    ]);
    const settled = await store.get(sameKey, signal);
    expect(settled).toBeDefined();
    expect(new TextDecoder().decode(settled)).toMatch(/^payload-[1-4]$/);

    // Concurrency cap is honored across 9 unique entries.
    mock.stats.peakActiveOps = 0;
    const batch = Array.from(
      { length: 9 },
      (_, i) => [`sha512-k${i}==`, enc.encode(`val-${i}`)] as const,
    );
    await store.putMany!(batch, signal);
    expect(mock.stats.peakActiveOps).toBeLessThanOrEqual(3);
  });

  it('aborts mid-write cleanly, removes 0-byte placeholders, and preserves prior committed entries', async () => {
    let writeStarted!: () => void;
    let releaseWrite!: () => void;
    const abortReasons: unknown[] = [];
    const mock = createMockOpfs({
      onWrite(_path, _data, abortSignal) {
        writeStarted();
        return new Promise<void>((resolve, reject) => {
          releaseWrite = resolve;
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        });
      },
      onAbort(_path, reason) {
        abortReasons.push(reason);
      },
    });
    const store = createOpfsPackageCacheStore({ provider: mock.provider });
    const fresh = new AbortController().signal;

    // Pre-aborted signals including falsy reasons reject immediately without calling OPFS.
    for (const falsyReason of [0, '', false, null]) {
      const pre = new AbortController();
      pre.abort(falsyReason);
      await expect(store.get('sha512-pre==', pre.signal)).rejects.toBe(falsyReason);
      await expect(store.put('sha512-pre==', enc.encode('x'), pre.signal)).rejects.toBe(
        falsyReason,
      );
      await expect(store.delete('sha512-pre==', pre.signal)).rejects.toBe(falsyReason);
    }
    expect(mock.stats.getDirectory).toBe(0);

    // Abort mid-write on a brand-new key: abort() called once, close() never called, 0-byte file removed.
    const started1 = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const ac1 = new AbortController();
    const cancelReason = new Error('user-cancel');
    const pending1 = store.put('sha512-new==', enc.encode('partial-data'), ac1.signal);
    await started1;
    ac1.abort(cancelReason);
    await expect(pending1).rejects.toBe(cancelReason);
    expect(mock.stats.aborts).toBe(1);
    expect(mock.stats.closes).toBe(0);
    expect(abortReasons).toEqual([cancelReason]);
    expect(await store.get('sha512-new==', fresh)).toBeUndefined();
    expect(mock.listDir('inbrowser-node/package-cache/v1/tarballs')).toEqual([]);

    // Seed an existing committed entry, then abort an overwrite mid-write: prior bytes stay intact.
    const existingKey = 'sha512-existing==';
    const existingBytes = enc.encode('original-committed');
    const startedSeed = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const seedPromise = store.put(existingKey, existingBytes, fresh);
    await startedSeed;
    releaseWrite();
    await seedPromise;

    const started2 = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const ac2 = new AbortController();
    const pending2 = store.put(existingKey, enc.encode('replacement'), ac2.signal);
    await started2;
    ac2.abort(new Error('overwrite-cancelled'));
    await expect(pending2).rejects.toThrow('overwrite-cancelled');
    expect(mock.stats.aborts).toBe(2);
    expect(await store.get(existingKey, fresh)).toEqual(existingBytes);
  });

  it('aborts late-resolving createWritable handles and swallows secondary abort() errors', async () => {
    let releaseCreateWritable!: () => void;
    let createWritableEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      createWritableEntered = resolve;
    });
    const mock = createMockOpfs({
      onCreateWritable() {
        createWritableEntered();
        return new Promise<void>((resolve) => {
          releaseCreateWritable = resolve;
        });
      },
      onAbort() {
        throw new Error('secondary-abort-failure');
      },
    });
    const store = createOpfsPackageCacheStore({ provider: mock.provider });
    const ac = new AbortController();
    const reason = new Error('cancelled-during-open');
    const pending = store.put('sha512-late==', enc.encode('bytes'), ac.signal);
    await entered;
    ac.abort(reason);
    await expect(pending).rejects.toBe(reason);

    // Late resolution of createWritable must still abort the writable so the lock is released.
    releaseCreateWritable();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mock.stats.aborts).toBe(1);
    expect(mock.listDir('inbrowser-node/package-cache/v1/tarballs')).toEqual([]);
  });

  it('aborts sibling in-flight putMany writes on failure and guards hanging abort cleanup against newer writes', async () => {
    let started = 0;
    let bothInWrite!: () => void;
    const ready = new Promise<void>((resolve) => {
      bothInWrite = resolve;
    });
    const failFile = await opfsTarballFilename('sha512-fail==');
    const mock = createMockOpfs({
      onWrite(fullPath, _data, abortSignal) {
        started += 1;
        if (started === 2) bothInWrite();
        if (fullPath.endsWith(failFile)) {
          return ready.then(() => {
            throw domError('QuotaExceededError', 'disk full');
          });
        }
        return new Promise<void>((_resolve, reject) => {
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        });
      },
    });
    const store = createOpfsPackageCacheStore({ provider: mock.provider, concurrency: 2 });
    const fresh = new AbortController().signal;
    await expectErrorCode(
      () =>
        store.putMany!(
          [
            ['sha512-fail==', enc.encode('a')],
            ['sha512-sibling==', enc.encode('b')],
          ],
          fresh,
        ),
      'EIO',
    );
    expect(mock.stats.aborts).toBe(2);
    expect(mock.listDir('inbrowser-node/package-cache/v1/tarballs')).toEqual([]);

    // Hanging writable.abort(): put rejects after grace timeout, and when abort eventually resolves
    // after a fresh write succeeded, the late cleanup MUST NOT delete the newer write.
    installResourcePolicy(resolveResourcePolicy({ timers: { storeMs: 30 } }));
    let releaseStuckAbort!: () => void;
    let stallFirstWrite = true;
    let firstWriteEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      firstWriteEntered = resolve;
    });
    const stuckMock = createMockOpfs({
      onWrite() {
        if (!stallFirstWrite) return;
        stallFirstWrite = false;
        firstWriteEntered();
        return new Promise<void>(() => {});
      },
      onAbort() {
        return new Promise<void>((resolve) => {
          releaseStuckAbort = resolve;
        });
      },
    });
    const stuckStore = createOpfsPackageCacheStore({ provider: stuckMock.provider });
    const ac = new AbortController();
    const abortedPut = stuckStore.put('sha512-gen==', enc.encode('old'), ac.signal);
    await entered;
    ac.abort(new Error('abort-stuck'));
    await expect(abortedPut).rejects.toThrow('abort-stuck');

    // Release the lock by clearing openWritables only after abort finishes; simulate a newer write
    // by allowing the replacement write to proceed on a clean node after release.
    const filename = await opfsTarballFilename('sha512-gen==');
    const node = stuckMock.getNode(`inbrowser-node/package-cache/v1/tarballs/${filename}`);
    if (node && node.kind === 'file') node.openWritables = 0;
    installResourcePolicy(resolveResourcePolicy({ timers: { storeMs: 2000 } }));
    const newerBytes = enc.encode('newer-valid');
    await stuckStore.put('sha512-gen==', newerBytes, fresh);
    releaseStuckAbort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await stuckStore.get('sha512-gen==', fresh)).toEqual(newerBytes);
  });

  it('enforces resourceLimits().timers.storeMs with ETIMEDOUT and clamps >32-bit delays safely', async () => {
    const hang = () => new Promise<void>(() => {});
    const stages: Array<{
      name: string;
      hooks: MockOpfsHooks;
      op: (s: PackageCacheStore) => Promise<unknown>;
    }> = [
      {
        name: 'getDirectory',
        hooks: { onGetDirectory: hang },
        op: (s) => s.get('sha512-t==', new AbortController().signal),
      },
      {
        name: 'getFileHandle',
        hooks: { onGetFileHandle: hang },
        op: (s) => s.put('sha512-t==', enc.encode('x'), new AbortController().signal),
      },
      {
        name: 'createWritable',
        hooks: { onCreateWritable: hang },
        op: (s) => s.put('sha512-t==', enc.encode('x'), new AbortController().signal),
      },
      {
        name: 'write',
        hooks: { onWrite: hang },
        op: (s) => s.put('sha512-t==', enc.encode('x'), new AbortController().signal),
      },
      {
        name: 'close',
        hooks: { onClose: hang },
        op: (s) => s.put('sha512-t==', enc.encode('x'), new AbortController().signal),
      },
      {
        name: 'getFile',
        hooks: { onGetFile: hang },
        op: (s) => s.get('sha512-t==', new AbortController().signal),
      },
      {
        name: 'arrayBuffer',
        hooks: { onArrayBuffer: hang },
        op: (s) => s.get('sha512-t==', new AbortController().signal),
      },
      {
        name: 'removeEntry',
        hooks: { onRemoveEntry: hang },
        op: (s) => s.delete('sha512-t==', new AbortController().signal),
      },
    ];

    installResourcePolicy(resolveResourcePolicy({ timers: { storeMs: 25 } }));
    const filename = await opfsTarballFilename('sha512-t==');
    for (const stage of stages) {
      const mock = createMockOpfs(stage.hooks);
      if (
        stage.name === 'getFile' ||
        stage.name === 'arrayBuffer' ||
        stage.name === 'removeEntry'
      ) {
        mock.seedRawFile(`inbrowser-node/package-cache/v1/tarballs/${filename}`, enc.encode('ok'));
      }
      const store = createOpfsPackageCacheStore({ provider: mock.provider });
      const err = await expectErrorCode(() => stage.op(store), 'ETIMEDOUT');
      expect(err).toBeInstanceOf(ChannelError);
    }

    // Cumulative deadline: 4 directory hops * 20ms > storeMs (45ms) must throw ETIMEDOUT.
    installResourcePolicy(resolveResourcePolicy({ timers: { storeMs: 45 } }));
    const multiStepMock = createMockOpfs({
      async onGetDirectoryHandle() {
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
    });
    const multiStepStore = createOpfsPackageCacheStore({ provider: multiStepMock.provider });
    await expectErrorCode(
      () => multiStepStore.put('sha512-cum==', enc.encode('ok'), new AbortController().signal),
      'ETIMEDOUT',
    );

    // Policy rejects > 0x7fffffff now; the clamp still protects against bad in-memory values.
    expect(() => resolveResourcePolicy({ timers: { storeMs: 0x7fffffff + 10_000 } })).toThrow(
      /out of range/,
    );
    const bigPolicy = resolveResourcePolicy({ timers: { storeMs: 0x7fffffff } });
    bigPolicy.timers.storeMs = 0x7fffffff + 10_000;
    installResourcePolicy(bigPolicy);
    const slowMock = createMockOpfs({
      async onWrite() {
        await new Promise((resolve) => setTimeout(resolve, 15));
      },
    });
    const slowStore = createOpfsPackageCacheStore({ provider: slowMock.provider });
    const sig = new AbortController().signal;
    await slowStore.put('sha512-large-timeout==', enc.encode('ok'), sig);
    expect(await slowStore.get('sha512-large-timeout==', sig)).toEqual(enc.encode('ok'));
  });

  it('evicts oversized, dishonest-size, directory-replaced, and unreadable OPFS entries on read without deleting newer writes', async () => {
    const mock = createMockOpfs();
    const store = createOpfsPackageCacheStore({ provider: mock.provider });
    const signal = new AbortController().signal;
    installResourcePolicy(resolveResourcePolicy({ install: { archiveBytes: 16 } }));

    // 1. Pre-read oversized check skips arrayBuffer() allocation completely.
    const bigKey = 'sha512-big==';
    const bigName = await opfsTarballFilename(bigKey);
    const bigNode = mock.seedRawFile(
      `inbrowser-node/package-cache/v1/tarballs/${bigName}`,
      new Uint8Array(17),
    );
    expect(await store.get(bigKey, signal)).toBeUndefined();
    expect(bigNode.arrayBufferCalls).toBe(0);
    expect(mock.getNode(`inbrowser-node/package-cache/v1/tarballs/${bigName}`)).toBeUndefined();

    // 2. Dishonest file.size (reports 4, actual ArrayBuffer is 20) still evicted post-read.
    const lieKey = 'sha512-lie==';
    const lieName = await opfsTarballFilename(lieKey);
    const lieNode = mock.seedRawFile(
      `inbrowser-node/package-cache/v1/tarballs/${lieName}`,
      new Uint8Array(20),
      { sizeOverride: 4 },
    );
    expect(await store.get(lieKey, signal)).toBeUndefined();
    expect(lieNode.arrayBufferCalls).toBe(1);
    expect(mock.getNode(`inbrowser-node/package-cache/v1/tarballs/${lieName}`)).toBeUndefined();

    // 3. Directory replacing tarball filename (TypeMismatchError) is removed recursively.
    const dirKey = 'sha512-dir==';
    const dirName = await opfsTarballFilename(dirKey);
    mock.seedRawFile(`inbrowser-node/package-cache/v1/tarballs/${dirName}/nested`, enc.encode('x'));
    expect(await store.get(dirKey, signal)).toBeUndefined();
    expect(mock.getNode(`inbrowser-node/package-cache/v1/tarballs/${dirName}`)).toBeUndefined();

    // 4. Unreadable file (NotReadableError) is evicted and treated as a miss.
    const unreadKey = 'sha512-unread==';
    const unreadName = await opfsTarballFilename(unreadKey);
    mock.seedRawFile(
      `inbrowser-node/package-cache/v1/tarballs/${unreadName}`,
      enc.encode('corrupt'),
      { readError: domError('NotReadableError', 'io corruption') },
    );
    expect(await store.get(unreadKey, signal)).toBeUndefined();
    expect(mock.getNode(`inbrowser-node/package-cache/v1/tarballs/${unreadName}`)).toBeUndefined();

    // 5. Concurrent writer replaces a dishonest-size oversized file AFTER reader started
    //    arrayBuffer() (so reader actually enters evictBestEffort with stale oversized buffer):
    //    the stale reader MUST NOT evict the writer's fresh valid file.
    let readerPaused!: () => void;
    let resumeReader!: () => void;
    const paused = new Promise<void>((resolve) => {
      readerPaused = resolve;
    });
    let pauseOnce = true;
    const raceMock = createMockOpfs({
      onArrayBuffer() {
        if (!pauseOnce) return;
        pauseOnce = false;
        readerPaused();
        return new Promise<void>((resolve) => {
          resumeReader = resolve;
        });
      },
    });
    const raceKey = 'sha512-racy==';
    const raceName = await opfsTarballFilename(raceKey);
    raceMock.seedRawFile(
      `inbrowser-node/package-cache/v1/tarballs/${raceName}`,
      new Uint8Array(32),
      { sizeOverride: 4 },
    );
    const raceStore = createOpfsPackageCacheStore({ provider: raceMock.provider });
    const readerPromise = raceStore.get(raceKey, signal);
    await paused;
    const freshBytes = enc.encode('fresh-ok');
    await raceStore.put(raceKey, freshBytes, signal);
    const removesBeforeResume = raceMock.stats.removes;
    resumeReader();
    expect(await readerPromise).toBeUndefined();
    expect(raceMock.stats.removes).toBe(removesBeforeResume);
    expect(await raceStore.get(raceKey, signal)).toEqual(freshBytes);

    // 6. Two overlapping readers share a marker: Reader A finishes first (dropping its ref),
    //    then Writer C writes fresh bytes while Reader B is still paused in arrayBuffer():
    //    Reader B's stale eviction MUST still see superseded === true and preserve Writer C's file.
    let readerBPaused!: () => void;
    let resumeReaderB!: () => void;
    const pausedB = new Promise<void>((resolve) => {
      readerBPaused = resolve;
    });
    const twoKey = 'sha512-two-readers==';
    const twoName = await opfsTarballFilename(twoKey);
    const twoPath = `inbrowser-node/package-cache/v1/tarballs/${twoName}`;
    let getFileCalls = 0;
    let abCalls = 0;
    const twoReaderMock = createMockOpfs({
      onGetFile() {
        getFileCalls += 1;
        if (getFileCalls === 2) {
          // Reader A already read 'small'; flip to dishonest oversized bytes for Reader B.
          const node = twoReaderMock.getNode(twoPath);
          if (node && node.kind === 'file') {
            node.bytes = new Uint8Array(32);
            node.sizeOverride = 4;
          }
        }
      },
      onArrayBuffer() {
        abCalls += 1;
        if (abCalls === 2) {
          readerBPaused();
          return new Promise<void>((resolve) => {
            resumeReaderB = resolve;
          });
        }
      },
    });
    twoReaderMock.seedRawFile(twoPath, enc.encode('small'));
    const twoStore = createOpfsPackageCacheStore({ provider: twoReaderMock.provider });
    const rA = twoStore.get(twoKey, signal);
    const rB = twoStore.get(twoKey, signal);
    await pausedB;
    expect(await rA).toEqual(enc.encode('small'));
    const writerBytes = enc.encode('writer-c');
    await twoStore.put(twoKey, writerBytes, signal);
    const removesBeforeB = twoReaderMock.stats.removes;
    resumeReaderB();
    expect(await rB).toBeUndefined();
    expect(twoReaderMock.stats.removes).toBe(removesBeforeB);
    expect(await twoStore.get(twoKey, signal)).toEqual(writerBytes);
  });

  it('integrates with installLocked for cold write, warm hit, tampered eviction, and oversized eviction', async () => {
    const { tgz, integrity } = makeTarball(
      { name: 'opfs-pkg', version: '1.0.0' },
      'module.exports = "from-opfs";\n',
    );
    const url = 'https://registry.npmjs.org/opfs-pkg/-/opfs-pkg-1.0.0.tgz';
    const manifest = { name: 'app', version: '1.0.0', dependencies: { 'opfs-pkg': '1.0.0' } };
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { 'opfs-pkg': '1.0.0' } },
        'node_modules/opfs-pkg': { version: '1.0.0', resolved: url, integrity },
      },
    };
    const makeFs = () => {
      const mounted: Array<Record<string, Uint8Array>> = [];
      return {
        mounted,
        fs: {
          async readFile(filePath: string) {
            if (filePath === '/app/package.json') return JSON.stringify(manifest);
            if (filePath === '/app/package-lock.json') return JSON.stringify(lock);
            throw new Error(`Unexpected readFile: ${filePath}`);
          },
          async mount(files: Record<string, Uint8Array>) {
            mounted.push(files);
          },
          async link() {},
          async chmod() {},
        },
      };
    };

    let fetches = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetches += 1;
        return makeResponse(tgz);
      }),
    );

    const mock = createMockOpfs();
    const store = createOpfsPackageCacheStore({ provider: mock.provider });
    const signal = new AbortController().signal;
    const filename = await opfsTarballFilename(integrity);
    const fullPath = `inbrowser-node/package-cache/v1/tarballs/${filename}`;

    // Cold install -> 1 fetch, written to OPFS.
    const cold = makeFs();
    await installLocked(cold.fs, '/app', signal, false, { cacheStore: store });
    expect(fetches).toBe(1);
    expect(mock.getNode(fullPath)).toBeDefined();

    // Warm install -> 0 fetches.
    const warm = makeFs();
    await installLocked(warm.fs, '/app', signal, false, { cacheStore: store });
    expect(fetches).toBe(1);
    expect(new TextDecoder().decode(warm.mounted[0]!['/app/node_modules/opfs-pkg/index.js'])).toBe(
      'module.exports = "from-opfs";\n',
    );

    // Tamper OPFS file -> SHA-512 mismatch evicts, refetches, and repairs.
    const tampered = new Uint8Array(tgz);
    tampered[tampered.length - 1] ^= 0xff;
    mock.seedRawFile(fullPath, tampered);
    const repaired = makeFs();
    await installLocked(repaired.fs, '/app', signal, false, { cacheStore: store });
    expect(fetches).toBe(2);
    expect(await store.get(integrity, signal)).toEqual(tgz);

    // Oversized OPFS file (> archiveBytes) -> evicted pre-read, refetched, and repaired.
    installResourcePolicy(resolveResourcePolicy({ install: { archiveBytes: 4096 } }));
    const oversizedNode = mock.seedRawFile(fullPath, new Uint8Array(4097));
    const bounded = makeFs();
    await installLocked(bounded.fs, '/app', signal, false, { cacheStore: store });
    expect(fetches).toBe(3);
    expect(oversizedNode.arrayBufferCalls).toBe(0);
    expect(await store.get(integrity, signal)).toEqual(tgz);

    // Caller abort AFTER fs.mount() completes while OPFS writePromise is still in flight
    // must abort writable.abort() promptly instead of waiting for timers.storeMs.
    let writeEntered!: () => void;
    const enteredWrite = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    const slowWriteMock = createMockOpfs({
      onWrite(_path, _data, abortSignal) {
        writeEntered();
        return new Promise<void>((_resolve, reject) => {
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        });
      },
    });
    const slowWriteStore = createOpfsPackageCacheStore({ provider: slowWriteMock.provider });
    const ac = new AbortController();
    const cancelReason = new Error('teardown-after-mount');
    const mountDone = makeFs();
    const pendingInstall = installLocked(mountDone.fs, '/app', ac.signal, false, {
      cacheStore: slowWriteStore,
    });
    await enteredWrite;
    // Yield so synchronous mount() promise has definitely finished before aborting.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mountDone.mounted).toHaveLength(1);
    const t0 = Date.now();
    ac.abort(cancelReason);
    await expect(pendingInstall).rejects.toBe(cancelReason);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(slowWriteMock.stats.aborts).toBe(1);
    expect(slowWriteMock.listDir('inbrowser-node/package-cache/v1/tarballs')).toEqual([]);
  });

  it('throws ENOTSUP when navigator.storage.getDirectory or createWritable is missing', async () => {
    vi.stubGlobal('navigator', {});
    const noNav = createOpfsPackageCacheStore();
    const err1 = await expectErrorCode(
      () => noNav.get('sha512-x==', new AbortController().signal),
      'ENOTSUP',
    );
    expect(err1).toBeInstanceOf(UnsupportedError);

    const safariMock = createMockOpfs({ withoutCreateWritable: true });
    const safariStore = createOpfsPackageCacheStore({ provider: safariMock.provider });
    const err2 = await expectErrorCode(
      () => safariStore.put('sha512-x==', enc.encode('hi'), new AbortController().signal),
      'ENOTSUP',
    );
    expect(err2).toBeInstanceOf(UnsupportedError);
    // Must clean up the 0-byte placeholder created by getFileHandle(..., { create: true }).
    expect(safariMock.listDir('inbrowser-node/package-cache/v1/tarballs')).toEqual([]);
  });
});

describe('createAutoPackageCacheStore', () => {
  it('uses OPFS when available and removes probe files cleanly', async () => {
    const mock = createMockOpfs();
    const fb = createMemoryFallback(true);
    const store = createAutoPackageCacheStore({ provider: mock.provider, fallback: fb.store });
    const signal = new AbortController().signal;

    await store.put('sha512-auto==', enc.encode('hello-opfs'), signal);
    expect(await store.get('sha512-auto==', signal)).toEqual(enc.encode('hello-opfs'));
    expect(fb.map.size).toBe(0);
    expect(mock.listDir('inbrowser-node/package-cache/v1')).toEqual(['tarballs']);
  });

  it('latches to fallback when navigator.storage.getDirectory is absent', async () => {
    vi.stubGlobal('navigator', {});
    const fb = createMemoryFallback(true);
    const store = createAutoPackageCacheStore({ fallback: fb.store });
    const signal = new AbortController().signal;

    await store.put('sha512-no-opfs==', enc.encode('idb-data'), signal);
    expect(await store.get('sha512-no-opfs==', signal)).toEqual(enc.encode('idb-data'));
    expect(fb.calls.put).toBe(1);
    expect(fb.calls.get).toBe(1);
  });

  it('latches to fallback on Safari (missing FileSystemFileHandle.prototype.createWritable or handle createWritable)', async () => {
    // 1. Global FileSystemFileHandle without createWritable -> zero OPFS I/O.
    class SafariFileHandle {}
    vi.stubGlobal('FileSystemFileHandle', SafariFileHandle);
    const mock1 = createMockOpfs();
    const fb1 = createMemoryFallback(true);
    fb1.map.set('sha512-warm==', enc.encode('from-idb'));
    const store1 = createAutoPackageCacheStore({ provider: mock1.provider, fallback: fb1.store });
    const signal = new AbortController().signal;
    expect(await store1.get('sha512-warm==', signal)).toEqual(enc.encode('from-idb'));
    expect(mock1.stats.getDirectory).toBe(0);

    // 2. Without global FileSystemFileHandle: mock handle lacks createWritable -> detected on first get().
    vi.unstubAllGlobals();
    const mock2 = createMockOpfs({ withoutCreateWritable: true });
    const fb2 = createMemoryFallback(false); // Also test minimal fallback without batch hooks!
    fb2.map.set('sha512-warm==', enc.encode('from-minimal-idb'));
    const store2 = createAutoPackageCacheStore({ provider: mock2.provider, fallback: fb2.store });
    const hits = await store2.getMany!(['sha512-warm==', 'sha512-warm=='], signal);
    expect(hits.get('sha512-warm==')).toEqual(enc.encode('from-minimal-idb'));
    expect(mock2.listDir('inbrowser-node/package-cache/v1')).toEqual([]);
    const probeDirs = mock2.stats.getDirectory;
    await store2.putMany!([['sha512-two==', enc.encode('2')]], signal);
    await store2.deleteMany!(['sha512-warm=='], signal);
    // Latched permanently: no further OPFS getDirectory calls.
    expect(mock2.stats.getDirectory).toBe(probeDirs);
    expect(fb2.map.get('sha512-two==')).toEqual(enc.encode('2'));
    expect(fb2.map.has('sha512-warm==')).toBe(false);
  });

  it.each(['SecurityError', 'NotAllowedError', 'NotSupportedError', 'TypeError'])(
    'latches permanently to fallback when OPFS throws %s during probe or mid-operation',
    async (errName) => {
      const signal = new AbortController().signal;

      // During probe:
      const probeMock = createMockOpfs({
        onGetDirectory() {
          throw errName === 'TypeError' ? new TypeError('blocked') : domError(errName);
        },
      });
      const fb1 = createMemoryFallback(true);
      const store1 = createAutoPackageCacheStore({
        provider: probeMock.provider,
        fallback: fb1.store,
      });
      await store1.put('sha512-k==', enc.encode('v'), signal);
      expect(await store1.get('sha512-k==', signal)).toEqual(enc.encode('v'));
      expect(probeMock.stats.getDirectory).toBe(1);

      // Mid-operation after probe already succeeded:
      const midMock = createMockOpfs({
        onCreateWritable() {
          throw errName === 'TypeError' ? new TypeError('blocked') : domError(errName);
        },
      });
      const fb2 = createMemoryFallback(true);
      const store2 = createAutoPackageCacheStore({
        provider: midMock.provider,
        fallback: fb2.store,
      });
      // Probe succeeds on first get.
      expect(await store2.get('sha512-k==', signal)).toBeUndefined();
      // Subsequent put fails with permission/support error -> latches and retries on fallback.
      await store2.put('sha512-k==', enc.encode('v2'), signal);
      const callsAtLatch = midMock.stats.getDirectory;
      expect(await store2.get('sha512-k==', signal)).toEqual(enc.encode('v2'));
      expect(midMock.stats.getDirectory).toBe(callsAtLatch);
    },
  );

  it('isolates concurrent probe waiters on abort and does not falsely latch on abort or transient ETIMEDOUT', async () => {
    let releaseDir!: () => void;
    let enteredDir!: () => void;
    let blockDir = true;
    const entered = new Promise<void>((resolve) => {
      enteredDir = resolve;
    });
    const mock = createMockOpfs({
      onGetDirectory() {
        if (!blockDir) return;
        enteredDir();
        return new Promise<void>((resolve) => {
          releaseDir = resolve;
        });
      },
    });
    const fb = createMemoryFallback(true);
    const store = createAutoPackageCacheStore({ provider: mock.provider, fallback: fb.store });

    // Caller A aborts with a SecurityError reason while Caller B is also awaiting the same probe.
    const acA = new AbortController();
    const acB = new AbortController();
    const fakeSecReason = domError('SecurityError', 'caller-cancelled');
    const callA = store.put('sha512-a==', enc.encode('a'), acA.signal);
    const callB = store.put('sha512-b==', enc.encode('b'), acB.signal);
    await entered;
    acA.abort(fakeSecReason);
    await expect(callA).rejects.toBe(fakeSecReason);

    blockDir = false;
    releaseDir();
    await callB;
    // Caller B still wrote to OPFS and auto did NOT latch to fallback.
    expect(fb.map.size).toBe(0);
    expect(await store.get('sha512-b==', new AbortController().signal)).toEqual(enc.encode('b'));

    // Transient ETIMEDOUT during probe does not permanently latch to fallback.
    let stallOnce = true;
    const timeoutMock = createMockOpfs({
      onGetDirectory() {
        if (!stallOnce) return;
        stallOnce = false;
        return new Promise<void>(() => {});
      },
    });
    const fb2 = createMemoryFallback(true);
    const store2 = createAutoPackageCacheStore({
      provider: timeoutMock.provider,
      fallback: fb2.store,
    });
    installResourcePolicy(resolveResourcePolicy({ timers: { storeMs: 25 } }));
    await expectErrorCode(
      () => store2.get('sha512-retry==', new AbortController().signal),
      'ETIMEDOUT',
    );
    installResourcePolicy(resolveResourcePolicy({ timers: { storeMs: 2000 } }));
    await store2.put('sha512-retry==', enc.encode('recovered'), new AbortController().signal);
    expect(fb2.map.size).toBe(0);
    expect(await store2.get('sha512-retry==', new AbortController().signal)).toEqual(
      enc.encode('recovered'),
    );
  });

  it('rejects invalid keys with EINVAL before probing OPFS or touching fallback', async () => {
    const mock = createMockOpfs();
    const fb = createMemoryFallback(true);
    const store = createAutoPackageCacheStore({ provider: mock.provider, fallback: fb.store });
    const signal = new AbortController().signal;
    await expectErrorCode(() => store.get('', signal), 'EINVAL');
    await expectErrorCode(() => store.put('bad\0key', enc.encode('x'), signal), 'EINVAL');
    await expectErrorCode(() => store.delete('\uD800', signal), 'EINVAL');
    expect(mock.stats.getDirectory).toBe(0);
    expect(fb.calls.get + fb.calls.put + fb.calls.delete).toBe(0);
  });
});

describe('backend resolution and option allowlists', () => {
  it('resolves built-in singletons, null, and custom stores while rejecting invalid inputs', () => {
    expect(isPackageCacheBackend('indexeddb')).toBe(true);
    expect(isPackageCacheBackend('opfs')).toBe(true);
    expect(isPackageCacheBackend('auto')).toBe(true);
    expect(isPackageCacheBackend('OPFS')).toBe(false);
    expect(isPackageCacheBackend('memory')).toBe(false);
    expect(validatePackageCacheBackend('opfs')).toBe('opfs');

    expect(resolvePackageCacheStore(null)).toBeNull();
    expect(resolvePackageCacheStore(undefined)).toBe(defaultPackageCacheStore);
    expect(resolvePackageCacheStore('indexeddb')).toBe(defaultPackageCacheStore);
    const opfs1 = resolvePackageCacheStore('opfs');
    const opfs2 = resolvePackageCacheStore('opfs');
    expect(opfs1).not.toBeNull();
    expect(opfs1).toBe(opfs2);
    const auto1 = resolvePackageCacheStore('auto');
    const auto2 = resolvePackageCacheStore('auto');
    expect(auto1).not.toBeNull();
    expect(auto1).toBe(auto2);
    expect(opfs1).not.toBe(auto1);

    const custom = createMemoryFallback(false).store;
    expect(resolvePackageCacheStore(custom)).toBe(custom);

    for (const bad of [
      '',
      'memory',
      'OPFS',
      42,
      true,
      [],
      {},
      { get() {}, put() {} },
      { get() {}, put() {}, delete() {}, getMany: 'not-fn' },
      { get() {}, put() {}, delete() {}, putMany: 123 },
      { get() {}, put() {}, delete() {}, deleteMany: {} },
    ]) {
      expect(() => resolvePackageCacheStore(bad as never)).toThrow();
      try {
        resolvePackageCacheStore(bad as never);
      } catch (err) {
        expect((err as { code?: string }).code).toBe('EINVAL');
      }
    }

    for (const badOpts of [
      null,
      [],
      { extra: true },
      { concurrency: 0 },
      { concurrency: 1.5 },
      { provider: {} },
      { fallback: {} },
    ]) {
      expect(() => createOpfsPackageCacheStore(badOpts as never)).toThrow();
    }
    expect(() => createAutoPackageCacheStore({ fallback: {} as never })).toThrow();
  });

  it('validates cacheBackend/cacheStore on installLocked, BrowserContainer.boot, and SandboxContainer.boot', async () => {
    const dummyFs = {
      async readFile() {
        return '{}';
      },
      async mount() {},
      async link() {},
      async chmod() {},
    };
    const signal = new AbortController().signal;
    const custom = createMemoryFallback(false).store;

    await expectErrorCode(
      () =>
        installLocked(dummyFs, '/app', signal, false, {
          cacheBackend: 'invalid' as never,
          cacheStore: custom,
        }),
      'EINVAL',
    );
    await expectErrorCode(
      () =>
        installLocked(dummyFs, '/app', signal, false, {
          cacheStore: 'opfs' as unknown as PackageCacheStore,
        }),
      'EINVAL',
    );
    await expectErrorCode(
      () =>
        BrowserContainer.boot({
          packageCacheBackend: 'invalid' as never,
        }),
      'EINVAL',
    );
    await expectErrorCode(
      () =>
        SandboxContainer.boot('https://sandbox.example/sandbox.html', {
          bootOptions: { packageCacheBackend: 'invalid' as never },
        }),
      'EINVAL',
    );
    await expectErrorCode(
      () => SandboxContainer.boot('https://sandbox.example/sandbox.html', [] as never),
      'EINVAL',
    );
    await expectErrorCode(
      () =>
        SandboxContainer.boot('https://sandbox.example/sandbox.html', {
          bootOptions: null as never,
        }),
      'EINVAL',
    );
    await expectErrorCode(
      () =>
        SandboxContainer.boot('https://sandbox.example/sandbox.html', {
          bootOptions: [] as never,
        }),
      'EINVAL',
    );
    await expectErrorCode(() => clearOpfsPackageCache(signal, {} as never), 'EINVAL');
    await expectErrorCode(
      () => opfsTarballFilename('sha512-expired==', undefined, Date.now() - 10),
      'ETIMEDOUT',
    );
  });

  it('cleans up late-resolving getFileHandle without letting late opens wipe newer writes', async () => {
    const fresh = new AbortController().signal;

    // 1. Late getFileHandle with no subsequent writer must remove the leaked 0-byte placeholder.
    let releaseSoloHandle!: () => void;
    let soloEntered!: () => void;
    const waitSolo = new Promise<void>((resolve) => {
      soloEntered = resolve;
    });
    const soloMock = createMockOpfs({
      onGetFileHandle(_path, create) {
        if (!create) return;
        soloEntered();
        return new Promise<void>((resolve) => {
          releaseSoloHandle = resolve;
        });
      },
    });
    const soloStore = createOpfsPackageCacheStore({ provider: soloMock.provider });
    const acSolo = new AbortController();
    const pSolo = soloStore.put('sha512-late-handle==', enc.encode('v1'), acSolo.signal);
    await waitSolo;
    acSolo.abort(new Error('cancel-solo'));
    await expect(pSolo).rejects.toThrow('cancel-solo');
    releaseSoloHandle();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(soloMock.listDir('inbrowser-node/package-cache/v1/tarballs')).toEqual([]);
    expect(soloMock.stats.removes).toBe(1);

    // 2. Late createWritable after op1 finished cleanup MUST NOT wipe op2's in-flight file.
    let cwCalls = 0;
    let cw1Entered!: () => void;
    let releaseCw1!: () => void;
    let cw2Entered!: () => void;
    let releaseCw2!: () => void;
    const waitCw1 = new Promise<void>((resolve) => {
      cw1Entered = resolve;
    });
    const waitCw2 = new Promise<void>((resolve) => {
      cw2Entered = resolve;
    });
    const raceMock = createMockOpfs({
      onCreateWritable() {
        cwCalls += 1;
        if (cwCalls === 1) {
          cw1Entered();
          return new Promise<void>((resolve) => {
            releaseCw1 = resolve;
          });
        }
        if (cwCalls === 2) {
          cw2Entered();
          return new Promise<void>((resolve) => {
            releaseCw2 = resolve;
          });
        }
      },
    });
    const raceStore = createOpfsPackageCacheStore({ provider: raceMock.provider });
    const ac1 = new AbortController();
    const p1 = raceStore.put('sha512-late-cw-race==', enc.encode('v1'), ac1.signal);
    await waitCw1;
    ac1.abort(new Error('cancel-1'));
    await expect(p1).rejects.toThrow('cancel-1');

    const p2 = raceStore.put('sha512-late-cw-race==', enc.encode('v2'), fresh);
    await waitCw2;
    const removesBeforeLate = raceMock.stats.removes;
    releaseCw1();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(raceMock.stats.aborts).toBe(1);
    expect(raceMock.stats.removes).toBe(removesBeforeLate);
    releaseCw2();
    await p2;
    expect(await raceStore.get('sha512-late-cw-race==', fresh)).toEqual(enc.encode('v2'));
  });

  it('serializes separate store instances sharing a provider and skips unlink on lock contention', async () => {
    const fresh = new AbortController().signal;
    const sharedMock = createMockOpfs({
      async onWrite() {
        await new Promise((resolve) => setTimeout(resolve, 15));
      },
    });
    const s1 = createOpfsPackageCacheStore({ provider: sharedMock.provider });
    const s2 = createOpfsPackageCacheStore({ provider: sharedMock.provider });
    await Promise.all([
      s1.put('sha512-shared==', enc.encode('one'), fresh),
      s2.put('sha512-shared==', enc.encode('two'), fresh),
    ]);
    const got = await s1.get('sha512-shared==', fresh);
    expect(got).toBeDefined();
    expect(['one', 'two']).toContain(new TextDecoder().decode(got));

    // Separate provider wrappers simulating two tabs racing the same key:
    // the loser hitting NoModificationAllowedError must not attempt removeEntry on the winner.
    let tab1WriteStarted!: () => void;
    const waitTab1Write = new Promise<void>((resolve) => {
      tab1WriteStarted = resolve;
    });
    let releaseTab1Write!: () => void;
    const tab1WriteGate = new Promise<void>((resolve) => {
      releaseTab1Write = resolve;
    });
    const tabMock = createMockOpfs({
      async onWrite() {
        tab1WriteStarted();
        await tab1WriteGate;
      },
    });
    const tab1 = createOpfsPackageCacheStore({
      provider: { getDirectory: () => tabMock.provider.getDirectory() },
    });
    const tab2 = createOpfsPackageCacheStore({
      provider: { getDirectory: () => tabMock.provider.getDirectory() },
    });
    const tab1Put = tab1.put('sha512-tabs==', enc.encode('from-tab-1'), fresh);
    await waitTab1Write;
    await expect(tab2.put('sha512-tabs==', enc.encode('from-tab-2'), fresh)).rejects.toMatchObject({
      code: 'EIO',
      cause: { name: 'NoModificationAllowedError' },
    });
    expect(tabMock.stats.removes).toBe(0);
    releaseTab1Write();
    await tab1Put;
    expect(tabMock.stats.removes).toBe(0);
    expect(await tab1.get('sha512-tabs==', fresh)).toEqual(enc.encode('from-tab-1'));
  });

  it('rejects detached buffers with EINVAL, preserves committed 0-byte entries on aborted overwrite, repairs directory collisions on put, and accepts cross-realm ArrayBuffers', async () => {
    const fresh = new AbortController().signal;
    let stallWrite = false;
    let writeEntered!: () => void;
    const mock = createMockOpfs({
      onWrite(_path, _data, abortSignal) {
        if (!stallWrite) return;
        writeEntered();
        return new Promise<void>((_resolve, reject) => {
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        });
      },
    });
    const store = createOpfsPackageCacheStore({ provider: mock.provider });
    const fb = createMemoryFallback(true);
    const autoStore = createAutoPackageCacheStore({ provider: mock.provider, fallback: fb.store });

    // Detached ArrayBuffer throws EINVAL without latching autoStore to fallback.
    const ab = new ArrayBuffer(8);
    const detachedView = new Uint8Array(ab);
    detachedView.fill(7);
    structuredClone(ab, { transfer: [ab] });
    await expectErrorCode(() => store.put('sha512-det==', detachedView, fresh), 'EINVAL');
    await expectErrorCode(() => autoStore.put('sha512-det==', detachedView, fresh), 'EINVAL');
    expect(fb.calls.put).toBe(0);

    // Aborted overwrite of previously committed 0-byte entry preserves it.
    await store.put('sha512-zero-keep==', new Uint8Array(0), fresh);
    stallWrite = true;
    const entered = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    const ac = new AbortController();
    const overwrite = store.put('sha512-zero-keep==', enc.encode('new'), ac.signal);
    await entered;
    ac.abort(new Error('abort-zero-overwrite'));
    await expect(overwrite).rejects.toThrow('abort-zero-overwrite');
    stallWrite = false;
    expect(await store.get('sha512-zero-keep==', fresh)).toEqual(new Uint8Array(0));

    // put() over a directory occupying the tarball filename removes it recursively and repairs.
    const dirKey = 'sha512-put-over-dir==';
    const dirName = await opfsTarballFilename(dirKey);
    mock.seedRawFile(
      `inbrowser-node/package-cache/v1/tarballs/${dirName}/nested`,
      enc.encode('dir-poison'),
    );
    await store.put(dirKey, enc.encode('repaired'), fresh);
    expect(await store.get(dirKey, fresh)).toEqual(enc.encode('repaired'));

    // Cross-realm ArrayBuffer is accepted without false eviction; spoofed/detached buffers are evicted.
    let mode: 'xrealm' | 'spoof' | 'detached' = 'xrealm';
    let removeCount = 0;
    const xrealmProvider: OpfsStorageProvider = {
      async getDirectory() {
        const dir: OpfsDirectoryLike = {
          async getDirectoryHandle() {
            return dir;
          },
          async getFileHandle() {
            return {
              async getFile() {
                return {
                  size: 3,
                  async arrayBuffer() {
                    if (mode === 'xrealm') {
                      return vm.runInNewContext(
                        'new Uint8Array([10, 20, 30]).buffer',
                      ) as ArrayBuffer;
                    }
                    if (mode === 'spoof') {
                      return {
                        [Symbol.toStringTag]: 'ArrayBuffer',
                        byteLength: 3,
                      } as unknown as ArrayBuffer;
                    }
                    const buf = new ArrayBuffer(3);
                    structuredClone(buf, { transfer: [buf] });
                    return buf;
                  },
                };
              },
            };
          },
          async removeEntry() {
            removeCount += 1;
          },
        };
        return dir;
      },
    };
    const xrealmStore = createOpfsPackageCacheStore({ provider: xrealmProvider });
    expect(await xrealmStore.get('sha512-xr==', fresh)).toEqual(new Uint8Array([10, 20, 30]));
    expect(removeCount).toBe(0);
    mode = 'spoof';
    expect(await xrealmStore.get('sha512-xr==', fresh)).toBeUndefined();
    expect(removeCount).toBe(1);
    mode = 'detached';
    expect(await xrealmStore.get('sha512-xr==', fresh)).toBeUndefined();
    expect(removeCount).toBe(2);
  });

  it('enforces single cumulative storeMs deadline in auto mode, handles throwing globals, partial putMany fallback, and mid-close abort', async () => {
    const fresh = new AbortController().signal;

    // 1. Cumulative storeMs across cold probe + OPFS write (55ms + 55ms > 80ms -> ETIMEDOUT).
    installResourcePolicy(resolveResourcePolicy({ timers: { storeMs: 80 } }));
    let dirCalls = 0;
    const slowMock = createMockOpfs({
      async onGetDirectory() {
        dirCalls += 1;
        if (dirCalls === 1) await new Promise((resolve) => setTimeout(resolve, 55));
      },
      async onWrite() {
        await new Promise((resolve) => setTimeout(resolve, 55));
      },
    });
    const slowAuto = createAutoPackageCacheStore({ provider: slowMock.provider });
    await expectErrorCode(
      () => slowAuto.put('sha512-cum-auto==', enc.encode('x'), fresh),
      'ETIMEDOUT',
    );
    installResourcePolicy(resolveResourcePolicy());

    // 2. Throwing FileSystemFileHandle getter latches cleanly to fallback instead of leaking SecurityError.
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'FileSystemFileHandle');
    Object.defineProperty(globalThis, 'FileSystemFileHandle', {
      get() {
        throw domError('SecurityError', 'restricted global');
      },
      configurable: true,
    });
    try {
      const fb = createMemoryFallback(true);
      const mock = createMockOpfs();
      const auto = createAutoPackageCacheStore({ provider: mock.provider, fallback: fb.store });
      await auto.put('sha512-getter==', enc.encode('fb-ok'), fresh);
      expect(fb.map.get('sha512-getter==')).toEqual(enc.encode('fb-ok'));
      expect(mock.stats.getDirectory).toBe(0);
    } finally {
      if (origDesc) Object.defineProperty(globalThis, 'FileSystemFileHandle', origDesc);
      else Reflect.deleteProperty(globalThis, 'FileSystemFileHandle');
    }

    // 3. Partial putMany SecurityError mid-batch aborts sibling OPFS write and persists all 3 entries in fallback.
    const k1 = 'sha512-p1==';
    const k2 = 'sha512-p2==';
    const k3 = 'sha512-p3==';
    const k2File = await opfsTarballFilename(k2);
    const k3File = await opfsTarballFilename(k3);
    let k3Entered!: () => void;
    const waitK3 = new Promise<void>((resolve) => {
      k3Entered = resolve;
    });
    const partialMock = createMockOpfs({
      onWrite(fullPath, _data, abortSignal) {
        if (fullPath.endsWith(k3File)) {
          k3Entered();
          return new Promise<void>((_resolve, reject) => {
            abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
          });
        }
        if (fullPath.endsWith(k2File)) {
          return waitK3.then(() => {
            throw domError('SecurityError', 'denied-mid-batch');
          });
        }
      },
    });
    const partialFb = createMemoryFallback(true);
    const partialAuto = createAutoPackageCacheStore({
      provider: partialMock.provider,
      fallback: partialFb.store,
      concurrency: 3,
    });
    await partialAuto.putMany!(
      [
        [k1, enc.encode('one')],
        [k2, enc.encode('two')],
        [k3, enc.encode('three')],
      ],
      fresh,
    );
    expect(partialMock.stats.aborts).toBeGreaterThanOrEqual(2);
    expect(partialFb.map.get(k1)).toEqual(enc.encode('one'));
    expect(partialFb.map.get(k2)).toEqual(enc.encode('two'));
    expect(partialFb.map.get(k3)).toEqual(enc.encode('three'));

    // 4. Mid-close abort where writable.abort() throws TypeError does NOT falsely latch auto to fallback.
    let closeEntered!: () => void;
    const waitClose = new Promise<void>((resolve) => {
      closeEntered = resolve;
    });
    let stallClose = true;
    const closeMock = createMockOpfs({
      onClose() {
        if (!stallClose) return;
        stallClose = false;
        closeEntered();
        return new Promise<void>(() => {});
      },
      onAbort() {
        throw new TypeError('Cannot abort a closing writable stream');
      },
    });
    const closeFb = createMemoryFallback(true);
    const closeAuto = createAutoPackageCacheStore({
      provider: closeMock.provider,
      fallback: closeFb.store,
    });
    const acClose = new AbortController();
    const reason = new Error('abort-during-close');
    const pendingClose = closeAuto.put('sha512-mid-close==', enc.encode('payload'), acClose.signal);
    await waitClose;
    acClose.abort(reason);
    await expect(pendingClose).rejects.toBe(reason);
    expect(closeFb.map.size).toBe(0);
    // Subsequent write must still use OPFS, not fallback.
    await closeAuto.put('sha512-after-close==', enc.encode('still-opfs'), fresh);
    expect(closeFb.map.size).toBe(0);
    expect(await closeAuto.get('sha512-after-close==', fresh)).toEqual(enc.encode('still-opfs'));
  });

  it('enforces host-pinned bootOptions.packageCacheBackend in installSandboxHost over per-install cacheBackend', async () => {
    const installCalls: Array<Record<string, unknown>> = [];
    const bootSpy = vi.spyOn(BrowserContainer, 'boot').mockResolvedValue({
      id: 'sandbox-test-id',
      install: async (opts: Record<string, unknown>) => {
        installCalls.push(opts);
      },
      teardown: async () => {},
      onPreviewClient: () => () => {},
    } as unknown as BrowserContainer);

    const listeners: Array<(event: MessageEvent) => void> = [];
    const fakeWindow = {
      parent: {},
      addEventListener(type: string, fn: (event: MessageEvent) => void) {
        if (type === 'message') listeners.push(fn);
      },
      removeEventListener(type: string, fn: (event: MessageEvent) => void) {
        if (type === 'message') {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        }
      },
    };
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('location', { origin: 'https://sandbox.example' });

    const handle = installSandboxHost({
      allowedParentOrigins: ['https://embedder.example'],
      bootOptions: { packageCacheBackend: 'indexeddb' },
    });
    const channel = new MessageChannel();
    const rpc = (msg: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.id === msg.id) {
            channel.port1.removeEventListener('message', onMsg);
            resolve(ev.data as Record<string, unknown>);
          }
        };
        channel.port1.addEventListener('message', onMsg);
        channel.port1.postMessage({
          sandbox: SANDBOX_PROTOCOL_VERSION,
          version: VERSION,
          ...msg,
        });
      });

    try {
      channel.port1.start();
      const connected = new Promise<Record<string, unknown>>((resolve) => {
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.id === 0) {
            channel.port1.removeEventListener('message', onMsg);
            resolve(ev.data as Record<string, unknown>);
          }
        };
        channel.port1.addEventListener('message', onMsg);
      });
      for (const listener of listeners) {
        listener({
          origin: 'https://embedder.example',
          source: fakeWindow.parent,
          ports: [channel.port2],
          data: {
            sandbox: SANDBOX_PROTOCOL_VERSION,
            version: VERSION,
            type: 'sandbox-connect',
            bootOptions: { packageCacheBackend: 'opfs' },
          },
        } as unknown as MessageEvent);
      }
      const ready = await connected;
      expect(ready.ok).toBe(true);
      expect(bootSpy).toHaveBeenCalledWith(
        expect.objectContaining({ packageCacheBackend: 'indexeddb' }),
      );

      const okReply = await rpc({
        id: 1,
        op: 'install',
        options: { cwd: '/app', cacheBackend: 'opfs' },
      });
      expect(okReply.ok).toBe(true);
      expect(installCalls).toEqual([{ cwd: '/app', cacheBackend: 'indexeddb' }]);

      const badReply = await rpc({
        id: 2,
        op: 'install',
        options: { cwd: '/app', cacheBackend: 'invalid' },
      });
      expect(badReply.ok).toBe(false);
      expect((badReply.error as { code?: string }).code).toBe('EINVAL');
    } finally {
      channel.port1.close();
      await handle.dispose();
      bootSpy.mockRestore();
    }
  });

  it('keeps fitting in-flight getMany reads when a concurrent peer truncates the budget', async () => {
    installResourcePolicy(
      resolveResourcePolicy({
        install: { archiveBytes: 16, packageBytes: 16 },
        snapshot: { packageCacheBytes: 16 },
      }),
    );
    const mock = createMockOpfs({
      async onArrayBuffer() {
        await new Promise((r) => setTimeout(r, 10));
      },
    });
    const store = createOpfsPackageCacheStore({ provider: mock.provider, concurrency: 4 });
    const sig = new AbortController().signal;
    const blob = new Uint8Array(10).fill(7);
    await store.put('sha512-trunc-a==', blob, sig);
    await store.put('sha512-trunc-b==', blob, sig);
    const hits = await store.getMany!(['sha512-trunc-a==', 'sha512-trunc-b=='], sig);
    expect(hits.size).toBe(1);
    expect([...hits.values()][0]).toEqual(blob);
  });
});
