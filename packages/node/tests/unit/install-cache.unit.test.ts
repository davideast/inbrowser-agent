import { createHash } from 'crypto';
import { gzipSync } from 'zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installLocked } from '../../src/install';
import type { PackageCacheStore } from '../../src/package-cache-store';
import { installResourcePolicy, resolveResourcePolicy } from '../../src/resource-policy';

function buildTar(entries: Record<string, string | Uint8Array>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const [name, content] of Object.entries(entries)) {
    const data = typeof content === 'string' ? enc.encode(content) : content;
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

function makeTarball(
  pkgJson: Record<string, unknown>,
  extraFiles: Record<string, string> = {},
): { tgz: Uint8Array; integrity: string } {
  const entries: Record<string, string> = {
    'package/package.json': JSON.stringify(pkgJson),
    ...Object.fromEntries(Object.entries(extraFiles).map(([k, v]) => [`package/${k}`, v])),
  };
  const tgz = new Uint8Array(gzipSync(buildTar(entries)));
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  return { tgz, integrity };
}

function makeFs(manifest: Record<string, unknown>, lock: Record<string, unknown>) {
  const mounted: Array<Record<string, Uint8Array>> = [];
  const links: Array<{ target: string; filename: string }> = [];
  const chmods: Array<{ filename: string; mode: number }> = [];
  const fs = {
    async readFile(filePath: string) {
      if (filePath === '/app/package.json') return JSON.stringify(manifest);
      if (filePath === '/app/package-lock.json') return JSON.stringify(lock);
      throw new Error(`Unexpected readFile: ${filePath}`);
    },
    async mount(files: Record<string, Uint8Array>) {
      mounted.push(files);
    },
    async link(target: string, filename: string) {
      links.push({ target, filename });
    },
    async chmod(filename: string, mode: number) {
      chmods.push({ filename, mode });
    },
  };
  return { fs, mounted, links, chmods };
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

function createMemoryStore(withBatch = false) {
  const data = new Map<string, unknown>();
  const ops = { gets: 0, puts: 0, deletes: 0, getMany: 0, putMany: 0, deleteMany: 0 };
  const store: PackageCacheStore = {
    async get(key, signal) {
      signal.throwIfAborted();
      ops.gets++;
      return data.get(key) as Uint8Array | undefined;
    },
    async put(key, value, signal) {
      signal.throwIfAborted();
      ops.puts++;
      data.set(key, new Uint8Array(value));
    },
    async delete(key, signal) {
      signal.throwIfAborted();
      ops.deletes++;
      data.delete(key);
    },
    ...(withBatch
      ? {
          async getMany(keys: readonly string[], signal: AbortSignal) {
            signal.throwIfAborted();
            ops.getMany++;
            const out = new Map<string, Uint8Array>();
            for (const key of keys) {
              if (data.has(key)) out.set(key, data.get(key) as Uint8Array);
            }
            return out;
          },
          async putMany(
            entries: ReadonlyArray<readonly [key: string, value: Uint8Array]>,
            signal: AbortSignal,
          ) {
            signal.throwIfAborted();
            ops.putMany++;
            for (const [key, value] of entries) data.set(key, new Uint8Array(value));
          },
          async deleteMany(keys: readonly string[], signal: AbortSignal) {
            signal.throwIfAborted();
            ops.deleteMany++;
            for (const key of keys) data.delete(key);
          },
        }
      : {}),
  };
  return { data, ops, store };
}

async function expectErrorCode(run: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error(`Expected error code ${code}`);
}

afterEach(() => {
  vi.unstubAllGlobals();
  installResourcePolicy(resolveResourcePolicy());
});

describe('installLocked concurrency, dedup, and PackageCacheStore', () => {
  it('bounds concurrent downloads and enforces credentials: omit + redirect: error', async () => {
    const packages: Record<string, unknown> = {
      '': { name: 'app', version: '1.0.0', dependencies: {} as Record<string, string> },
    };
    const deps: Record<string, string> = {};
    const tarballs = new Map<string, Uint8Array>();
    for (let i = 0; i < 8; i++) {
      const name = `pkg-${i}`;
      const url = `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`;
      const { tgz, integrity } = makeTarball({ name, version: '1.0.0' }, { 'index.js': `v=${i}` });
      tarballs.set(url, tgz);
      deps[name] = '1.0.0';
      packages[`node_modules/${name}`] = { version: '1.0.0', resolved: url, integrity };
    }
    (packages[''] as { dependencies: Record<string, string> }).dependencies = deps;

    let inFlight = 0;
    let peakInFlight = 0;
    let totalFetches = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        expect(init?.credentials).toBe('omit');
        expect(init?.redirect).toBe('error');
        totalFetches++;
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight--;
        const bytes = tarballs.get(String(input));
        if (!bytes) return new Response('missing', { status: 404 });
        return makeResponse(bytes);
      }),
    );

    const { fs, mounted } = makeFs(
      { name: 'app', version: '1.0.0', dependencies: deps },
      { lockfileVersion: 3, packages },
    );
    await installLocked(fs, '/app', new AbortController().signal, false, {
      cacheStore: null,
      concurrency: 3,
    });
    expect(totalFetches).toBe(8);
    expect(peakInFlight).toBe(3);
    expect(mounted).toHaveLength(1);
    expect(Object.getPrototypeOf(mounted[0])).toBeNull();
    expect(Object.keys(mounted[0]!)).toHaveLength(16);
  });

  it('deduplicates identical (url, integrity) entries while keeping per-entry limits and checks', async () => {
    const payload = 'x'.repeat(200);
    const { tgz, integrity } = makeTarball(
      { name: 'shared', version: '1.0.0', bin: { scli: './cli.js' } },
      { 'index.js': payload, 'cli.js': '#!/usr/bin/env node\n' },
    );
    const url = 'https://registry.npmjs.org/shared/-/shared-1.0.0.tgz';
    let fetchCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetchCount++;
        return makeResponse(tgz);
      }),
    );

    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { shared: '1.0.0' } },
        'node_modules/shared': {
          version: '1.0.0',
          resolved: url,
          integrity,
          bin: { scli: 'cli.js' },
        },
        'node_modules/parent/node_modules/shared': {
          version: '1.0.0',
          resolved: url,
          integrity,
          bin: { scli: 'cli.js' },
        },
      },
    };
    const manifest = { name: 'app', version: '1.0.0', dependencies: { shared: '1.0.0' } };
    const { fs, mounted, links, chmods } = makeFs(manifest, lock);
    await installLocked(fs, '/app', new AbortController().signal, false, { cacheStore: null });
    expect(fetchCount).toBe(1);
    expect(new TextDecoder().decode(mounted[0]!['/app/node_modules/shared/index.js'])).toBe(
      payload,
    );
    expect(
      new TextDecoder().decode(
        mounted[0]!['/app/node_modules/parent/node_modules/shared/index.js'],
      ),
    ).toBe(payload);
    expect(links).toHaveLength(2);
    expect(chmods).toHaveLength(2);

    // Aggregate packageBytes must count every mounted duplicate copy.
    installResourcePolicy(resolveResourcePolicy({ install: { packageBytes: 350 } }));
    const overLimit = makeFs(manifest, lock);
    await expectErrorCode(
      () =>
        installLocked(overLimit.fs, '/app', new AbortController().signal, false, {
          cacheStore: null,
        }),
      'E2BIG',
    );
    expect(overLimit.mounted).toHaveLength(0);

    // Per-entry version mismatch on a duplicate entry must still fail.
    installResourcePolicy(resolveResourcePolicy());
    const badVersion = makeFs(manifest, {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { shared: '1.0.0' } },
        'node_modules/shared': {
          version: '1.0.0',
          resolved: url,
          integrity,
          bin: { scli: 'cli.js' },
        },
        'node_modules/parent/node_modules/shared': {
          version: '2.0.0',
          resolved: url,
          integrity,
          bin: { scli: 'cli.js' },
        },
      },
    });
    await expectErrorCode(
      () =>
        installLocked(badVersion.fs, '/app', new AbortController().signal, false, {
          cacheStore: null,
        }),
      'EINVAL',
    );
  });

  it('does not deduplicate distinct URLs on cold install or distinct integrities on same URL', async () => {
    const { tgz, integrity } = makeTarball({ name: 'a', version: '1.0.0' });
    const urlA = 'https://registry.npmjs.org/a/-/a-1.0.0.tgz';
    const urlMissing = 'https://registry.npmjs.org/b/-/b-1.0.0.tgz';
    const seenUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string) => {
        const href = String(input);
        seenUrls.push(href);
        if (href === urlA) return makeResponse(tgz);
        return new Response('missing', { status: 404 });
      }),
    );

    const manifest = { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } };
    const { fs } = makeFs(manifest, {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } },
        'node_modules/a': { version: '1.0.0', resolved: urlA, integrity },
        'node_modules/b': { version: '1.0.0', resolved: urlMissing, integrity },
      },
    });
    await expectErrorCode(
      () => installLocked(fs, '/app', new AbortController().signal, false, { cacheStore: null }),
      'EIO',
    );
    expect(seenUrls).toContain(urlMissing);

    const badIntegrity = `sha512-${'A'.repeat(86)}==`;
    const sameUrl = makeFs(manifest, {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } },
        'node_modules/a': { version: '1.0.0', resolved: urlA, integrity },
        'node_modules/b': { version: '1.0.0', resolved: urlA, integrity: badIntegrity },
      },
    });
    await expectErrorCode(
      () =>
        installLocked(sameUrl.fs, '/app', new AbortController().signal, false, {
          cacheStore: null,
        }),
      'EINTEGRITY',
    );
  });

  it('pre-validates lock entries before touching cache or network', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { store, ops } = createMemoryStore(true);
    const { integrity } = makeTarball({ name: 'a', version: '1.0.0' });
    const manifest = { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } };
    const { fs } = makeFs(manifest, {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } },
        'node_modules/a': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
          integrity,
        },
        'node_modules/b': {
          version: '1.0.0',
          resolved: 'https://evil.example/b/-/b-1.0.0.tgz',
          integrity,
        },
      },
    });
    await expectErrorCode(
      () => installLocked(fs, '/app', new AbortController().signal, false, { cacheStore: store }),
      'ENOSYS',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(ops.getMany).toBe(0);
    expect(ops.gets).toBe(0);
  });

  it.each([false, true])(
    'reuses verified cached tarballs across installs (withBatch=%s)',
    async (withBatch) => {
      const { tgz, integrity } = makeTarball(
        { name: 'cached', version: '1.2.3' },
        { 'index.js': 'module.exports = 42;\n' },
      );
      const url = 'https://registry.npmjs.org/cached/-/cached-1.2.3.tgz';
      let fetches = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          fetches++;
          return makeResponse(tgz);
        }),
      );
      const { store, ops } = createMemoryStore(withBatch);
      const manifest = { name: 'app', version: '1.0.0', dependencies: { cached: '1.2.3' } };
      const lock = {
        lockfileVersion: 3,
        packages: {
          '': { name: 'app', version: '1.0.0', dependencies: { cached: '1.2.3' } },
          'node_modules/cached': { version: '1.2.3', resolved: url, integrity },
        },
      };

      const cold = makeFs(manifest, lock);
      await installLocked(cold.fs, '/app', new AbortController().signal, false, {
        cacheStore: store,
      });
      expect(fetches).toBe(1);

      const warm = makeFs(manifest, lock);
      await installLocked(warm.fs, '/app', new AbortController().signal, false, {
        cacheStore: store,
      });
      expect(fetches).toBe(1);
      expect(new TextDecoder().decode(warm.mounted[0]!['/app/node_modules/cached/index.js'])).toBe(
        'module.exports = 42;\n',
      );
      if (withBatch) {
        expect(ops.getMany).toBe(2);
        expect(ops.putMany).toBe(1);
      } else {
        expect(ops.gets).toBe(2);
        expect(ops.puts).toBe(1);
      }
    },
  );

  it('evicts poisoned, non-Uint8Array, or oversized cache entries and verifies refetched bytes', async () => {
    const { tgz, integrity } = makeTarball(
      { name: 'safe', version: '1.0.0' },
      { 'index.js': 'authentic' },
    );
    const url = 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz';
    const manifest = { name: 'app', version: '1.0.0', dependencies: { safe: '1.0.0' } };
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { safe: '1.0.0' } },
        'node_modules/safe': { version: '1.0.0', resolved: url, integrity },
      },
    };

    const poisoned = new Uint8Array(tgz);
    poisoned[poisoned.length - 1] ^= 0xff;
    const { data, ops, store } = createMemoryStore(false);
    data.set(integrity, poisoned);

    // Offline with poisoned cache: must evict, fail, and never mount poisoned bytes.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 500 })),
    );
    const offline = makeFs(manifest, lock);
    await expectErrorCode(
      () =>
        installLocked(offline.fs, '/app', new AbortController().signal, false, {
          cacheStore: store,
        }),
      'EIO',
    );
    expect(offline.mounted).toHaveLength(0);
    expect(data.has(integrity)).toBe(false);
    expect(ops.deletes).toBe(1);

    // Online with poisoned bytes: must evict, refetch, repair cache, and mount authentic bytes.
    data.set(integrity, poisoned);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => makeResponse(tgz)),
    );
    const repaired = makeFs(manifest, lock);
    await installLocked(repaired.fs, '/app', new AbortController().signal, false, {
      cacheStore: store,
    });
    expect(new TextDecoder().decode(repaired.mounted[0]!['/app/node_modules/safe/index.js'])).toBe(
      'authentic',
    );
    expect(data.get(integrity)).toEqual(tgz);

    // Non-Uint8Array value from custom store must also be evicted and refetched.
    data.set(integrity, 'not-bytes');
    const typed = makeFs(manifest, lock);
    await installLocked(typed.fs, '/app', new AbortController().signal, false, {
      cacheStore: store,
    });
    expect(data.get(integrity)).toEqual(tgz);

    // Oversized cached blob (> archiveBytes) must be evicted without trusting it.
    const deletesBeforeOversized = ops.deletes;
    installResourcePolicy(resolveResourcePolicy({ install: { archiveBytes: 4096 } }));
    data.set(integrity, new Uint8Array(4097));
    const bounded = makeFs(manifest, lock);
    await installLocked(bounded.fs, '/app', new AbortController().signal, false, {
      cacheStore: store,
    });
    expect(ops.deletes).toBe(deletesBeforeOversized + 1);
    expect(data.get(integrity)).toEqual(tgz);
  });

  it('never caches packages rejected for lifecycle scripts', async () => {
    const { tgz, integrity } = makeTarball({
      name: 'scripted',
      version: '1.0.0',
      scripts: { postinstall: 'echo pwn' },
    });
    const url = 'https://registry.npmjs.org/scripted/-/scripted-1.0.0.tgz';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => makeResponse(tgz)),
    );
    const { data, store } = createMemoryStore(true);
    const { fs, mounted } = makeFs(
      { name: 'app', version: '1.0.0', dependencies: { scripted: '1.0.0' } },
      {
        lockfileVersion: 3,
        packages: {
          '': { name: 'app', version: '1.0.0', dependencies: { scripted: '1.0.0' } },
          'node_modules/scripted': { version: '1.0.0', resolved: url, integrity },
        },
      },
    );
    await expectErrorCode(
      () => installLocked(fs, '/app', new AbortController().signal, false, { cacheStore: store }),
      'ENOSYS',
    );
    expect(mounted).toHaveLength(0);
    expect(data.size).toBe(0);
  });

  it('allows packed dependency prepare scripts while rejecting root prepare and packed install hooks', async () => {
    const { tgz, integrity } = makeTarball({
      name: 'with-prepare',
      version: '1.0.0',
      scripts: { prepare: 'husky' },
    });
    const url = 'https://registry.npmjs.org/with-prepare/-/with-prepare-1.0.0.tgz';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => makeResponse(tgz)),
    );
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { 'with-prepare': '1.0.0' } },
        'node_modules/with-prepare': { version: '1.0.0', resolved: url, integrity },
      },
    };
    const { fs: okFs, mounted } = makeFs(
      { name: 'app', version: '1.0.0', dependencies: { 'with-prepare': '1.0.0' } },
      lock,
    );
    await installLocked(okFs, '/app', new AbortController().signal, false, { cacheStore: null });
    expect(mounted.length).toBeGreaterThan(0);

    const { fs: rootPrepFs } = makeFs(
      {
        name: 'app',
        version: '1.0.0',
        scripts: { prepare: 'npm run build' },
        dependencies: { 'with-prepare': '1.0.0' },
      },
      lock,
    );
    await expectErrorCode(
      () =>
        installLocked(rootPrepFs, '/app', new AbortController().signal, false, {
          cacheStore: null,
        }),
      'ENOSYS',
    );

    for (const hook of ['preinstall', 'install', 'postinstall'] as const) {
      const bad = makeTarball({
        name: 'bad-hook',
        version: '1.0.0',
        scripts: { [hook]: 'echo nope' },
      });
      const badUrl = `https://registry.npmjs.org/bad-hook/-/bad-hook-1.0.0.tgz`;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => makeResponse(bad.tgz)),
      );
      const { fs: badFs } = makeFs(
        { name: 'app', version: '1.0.0', dependencies: { 'bad-hook': '1.0.0' } },
        {
          lockfileVersion: 3,
          packages: {
            '': { name: 'app', version: '1.0.0', dependencies: { 'bad-hook': '1.0.0' } },
            'node_modules/bad-hook': {
              version: '1.0.0',
              resolved: badUrl,
              integrity: bad.integrity,
            },
          },
        },
      );
      await expectErrorCode(
        () =>
          installLocked(badFs, '/app', new AbortController().signal, false, { cacheStore: null }),
        'ENOSYS',
      );
    }
  });

  it('aborts all sibling in-flight fetches on caller abort or first failure', async () => {
    const a = makeTarball({ name: 'a', version: '1.0.0' });
    const b = makeTarball({ name: 'b', version: '1.0.0' });
    const urlA = 'https://registry.npmjs.org/a/-/a-1.0.0.tgz';
    const urlB = 'https://registry.npmjs.org/b/-/b-1.0.0.tgz';
    const manifest = { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } };
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } },
        'node_modules/a': { version: '1.0.0', resolved: urlA, integrity: a.integrity },
        'node_modules/b': { version: '1.0.0', resolved: urlB, integrity: b.integrity },
      },
    };

    // Case 1: first worker fails -> sibling fetch signal is aborted.
    let siblingAborted = false;
    let bothStarted!: () => void;
    let started = 0;
    const ready = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: URL | string, init?: RequestInit) => {
        started++;
        if (started === 2) bothStarted();
        if (String(input) === urlA) {
          return ready.then(() => new Response('boom', { status: 500 }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              siblingAborted = true;
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      }),
    );
    const failCase = makeFs(manifest, lock);
    await expectErrorCode(
      () =>
        installLocked(failCase.fs, '/app', new AbortController().signal, false, {
          cacheStore: null,
          concurrency: 2,
        }),
      'EIO',
    );
    expect(siblingAborted).toBe(true);
    expect(failCase.mounted).toHaveLength(0);

    // Case 2: caller AbortSignal aborts all workers and propagates reason.
    const abortedSignals: boolean[] = [];
    const caller = new AbortController();
    const reason = new Error('caller-cancelled');
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: URL | string, init?: RequestInit) => {
        if (abortedSignals.length === 1) queueMicrotask(() => caller.abort(reason));
        const slot = abortedSignals.push(false) - 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedSignals[slot] = true;
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      }),
    );
    const cancelCase = makeFs(manifest, lock);
    await expect(
      installLocked(cancelCase.fs, '/app', caller.signal, false, {
        cacheStore: null,
        concurrency: 2,
      }),
    ).rejects.toBe(reason);
    expect(abortedSignals).toEqual([true, true]);
    expect(cancelCase.mounted).toHaveLength(0);
  });

  it('degrades gracefully when storage throws or indexedDB is absent, and validates concurrency', async () => {
    const { tgz, integrity } = makeTarball({ name: 'ok', version: '1.0.0' });
    const url = 'https://registry.npmjs.org/ok/-/ok-1.0.0.tgz';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => makeResponse(tgz)),
    );
    const manifest = { name: 'app', version: '1.0.0', dependencies: { ok: '1.0.0' } };
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { ok: '1.0.0' } },
        'node_modules/ok': { version: '1.0.0', resolved: url, integrity },
      },
    };
    const brokenStore: PackageCacheStore = {
      async get() {
        throw new Error('QuotaExceededError');
      },
      async put() {
        throw new Error('QuotaExceededError');
      },
      async delete() {
        throw new Error('QuotaExceededError');
      },
    };
    const withBroken = makeFs(manifest, lock);
    await installLocked(withBroken.fs, '/app', new AbortController().signal, false, {
      cacheStore: brokenStore,
    });
    expect(withBroken.mounted).toHaveLength(1);

    // Default store in Node (indexedDB undefined) degrades to network-only.
    const withDefault = makeFs(manifest, lock);
    await installLocked(withDefault.fs, '/app', new AbortController().signal, false);
    expect(withDefault.mounted).toHaveLength(1);

    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expectErrorCode(
        () =>
          installLocked(withDefault.fs, '/app', new AbortController().signal, false, {
            cacheStore: null,
            concurrency: bad,
          }),
        'EINVAL',
      );
    }
  });

  it('aborts early with E2BIG inside the download pool before fetching remaining packages', async () => {
    const big = makeTarball({ name: 'p0', version: '1.0.0' }, { 'data.txt': 'a'.repeat(500) });
    const small = makeTarball({ name: 'p1', version: '1.0.0' }, { 'data.txt': 'b' });
    const packages: Record<string, unknown> = {
      '': { name: 'app', version: '1.0.0', dependencies: {} as Record<string, string> },
    };
    const deps: Record<string, string> = {};
    for (let i = 0; i < 6; i++) {
      const name = `p${i}`;
      deps[name] = '1.0.0';
      const entry = i === 0 ? big : small;
      packages[`node_modules/${name}`] = {
        version: '1.0.0',
        resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
        integrity: entry.integrity,
      };
    }
    (packages[''] as { dependencies: Record<string, string> }).dependencies = deps;

    installResourcePolicy(resolveResourcePolicy({ install: { packageBytes: 400 } }));
    const fetched: string[] = [];
    let siblingAborted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: URL | string, init?: RequestInit) => {
        const href = String(input);
        fetched.push(href);
        if (href.includes('/p0/')) return Promise.resolve(makeResponse(big.tgz));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              siblingAborted = true;
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      }),
    );

    const { fs, mounted } = makeFs(
      { name: 'app', version: '1.0.0', dependencies: deps },
      { lockfileVersion: 3, packages },
    );
    await expectErrorCode(
      () =>
        installLocked(fs, '/app', new AbortController().signal, false, {
          cacheStore: null,
          concurrency: 2,
        }),
      'E2BIG',
    );
    expect(fetched).toHaveLength(2);
    expect(siblingAborted).toBe(true);
    expect(mounted).toHaveLength(0);
  });

  it('enforces per-download ETIMEDOUT and cancels sibling fetches', async () => {
    const a = makeTarball({ name: 'a', version: '1.0.0' });
    const b = makeTarball({ name: 'b', version: '1.0.0' });
    installResourcePolicy(resolveResourcePolicy({ timers: { downloadMs: 30 } }));

    const aborted: boolean[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: URL | string, init?: RequestInit) => {
        const slot = aborted.push(false) - 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              aborted[slot] = true;
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      }),
    );

    const { fs, mounted } = makeFs(
      { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } },
      {
        lockfileVersion: 3,
        packages: {
          '': { name: 'app', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } },
          'node_modules/a': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
            integrity: a.integrity,
          },
          'node_modules/b': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/b/-/b-1.0.0.tgz',
            integrity: b.integrity,
          },
        },
      },
    );
    await expectErrorCode(
      () =>
        installLocked(fs, '/app', new AbortController().signal, false, {
          cacheStore: null,
          concurrency: 2,
        }),
      'ETIMEDOUT',
    );
    expect(aborted).toEqual([true, true]);
    expect(mounted).toHaveLength(0);
  });
});
