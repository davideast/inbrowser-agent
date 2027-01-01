import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

function buildTar(entries: Record<string, string>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const enc = new TextEncoder();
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

function makeFixture() {
  const sharedEntries = {
    'package/package.json': JSON.stringify({
      name: 'shared-pkg',
      version: '1.0.0',
      bin: { 'shared-cli': './bin/cli.js' },
    }),
    'package/index.js': 'module.exports = "shared-authentic";\n',
    'package/bin/cli.js': '#!/usr/bin/env node\nconsole.log("hi");\n',
  };
  const parentEntries = {
    'package/package.json': JSON.stringify({ name: 'parent-pkg', version: '1.0.0' }),
    'package/index.js': 'module.exports = "parent-authentic";\n',
  };
  const sharedTgz = gzipSync(buildTar(sharedEntries));
  const parentTgz = gzipSync(buildTar(parentEntries));
  const sharedIntegrity = `sha512-${createHash('sha512').update(sharedTgz).digest('base64')}`;
  const parentIntegrity = `sha512-${createHash('sha512').update(parentTgz).digest('base64')}`;
  const sharedUrl = 'https://registry.npmjs.org/shared-pkg/-/shared-pkg-1.0.0.tgz';
  const parentUrl = 'https://registry.npmjs.org/parent-pkg/-/parent-pkg-1.0.0.tgz';

  const manifestText = JSON.stringify({
    name: 'e2e-app',
    version: '1.0.0',
    dependencies: { 'parent-pkg': '1.0.0', 'shared-pkg': '1.0.0' },
  });
  const lockText = JSON.stringify({
    name: 'e2e-app',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'e2e-app',
        version: '1.0.0',
        dependencies: { 'parent-pkg': '1.0.0', 'shared-pkg': '1.0.0' },
      },
      'node_modules/parent-pkg': {
        version: '1.0.0',
        resolved: parentUrl,
        integrity: parentIntegrity,
      },
      'node_modules/shared-pkg': {
        version: '1.0.0',
        resolved: sharedUrl,
        integrity: sharedIntegrity,
        bin: { 'shared-cli': 'bin/cli.js' },
      },
      'node_modules/parent-pkg/node_modules/shared-pkg': {
        version: '1.0.0',
        resolved: sharedUrl,
        integrity: sharedIntegrity,
        bin: { 'shared-cli': 'bin/cli.js' },
      },
    },
  });
  return {
    tarballs: new Map<string, Buffer>([
      [sharedUrl, sharedTgz],
      [parentUrl, parentTgz],
    ]),
    sharedIntegrity,
    parentIntegrity,
    manifestText,
    lockText,
  };
}

test('installs with dedup, persists across page reload, upgrades v1->v2 safely, evicts poisoned IDB records, and never blocks deleteDatabase', async ({
  page,
}) => {
  const fixture = makeFixture();
  let requests = 0;
  await page.route('https://registry.npmjs.org/**', async (route) => {
    const body = fixture.tarballs.get(route.request().url());
    if (!body) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    requests++;
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body });
  });

  await page.goto('/');

  // Seed a legacy v1 database containing a `packages` entry colliding with sharedIntegrity.
  await page.evaluate(async (collidingKey) => {
    await new Promise<void>((resolve, reject) => {
      const del = indexedDB.deleteDatabase('inbrowser-node:package-cache:v1');
      del.onsuccess = () => resolve();
      del.onerror = () => reject(del.error);
      del.onblocked = () => reject(new Error('initial delete blocked'));
    });
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('inbrowser-node:package-cache:v1', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('packages');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('packages', 'readwrite');
      tx.objectStore('packages').put({ version: 1, files: {} }, collidingKey);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, fixture.sharedIntegrity);

  const installAndVerify = async () =>
    page.evaluate(
      async ({ manifestText, lockText }) => {
        const runtimeUrl = '/runtime.js';
        const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
        const container = await BrowserContainer.boot();
        try {
          await container.mount({
            '/app/package.json': manifestText,
            '/app/package-lock.json': lockText,
          });
          await container.install({ cwd: '/app' });
          const rootShared = await container.fs.readFile(
            '/app/node_modules/shared-pkg/index.js',
            'utf8',
          );
          const nestedShared = await container.fs.readFile(
            '/app/node_modules/parent-pkg/node_modules/shared-pkg/index.js',
            'utf8',
          );
          // Mutating one mounted copy must not affect the deduplicated sibling copy.
          await container.fs.writeFile('/app/node_modules/shared-pkg/index.js', 'mutated');
          const nestedAfterWrite = await container.fs.readFile(
            '/app/node_modules/parent-pkg/node_modules/shared-pkg/index.js',
            'utf8',
          );
          const binStat = await container.fs.stat('/app/node_modules/.bin/shared-cli');
          const nestedBinStat = await container.fs.stat(
            '/app/node_modules/parent-pkg/node_modules/.bin/shared-cli',
          );
          return {
            rootShared,
            nestedShared,
            nestedAfterWrite,
            binExec: (binStat.mode & 0o100) !== 0,
            nestedBinExec: (nestedBinStat.mode & 0o100) !== 0,
          };
        } finally {
          await container.teardown().catch(() => {});
        }
      },
      { manifestText: fixture.manifestText, lockText: fixture.lockText },
    );

  // Cold install: 3 locked entries, 2 unique tarballs -> 2 HTTP requests.
  const coldResult = await installAndVerify();
  expect(requests).toBe(2);
  expect(coldResult).toEqual({
    rootShared: 'module.exports = "shared-authentic";\n',
    nestedShared: 'module.exports = "shared-authentic";\n',
    nestedAfterWrite: 'module.exports = "shared-authentic";\n',
    binExec: true,
    nestedBinExec: true,
  });

  // Legacy `packages` record survived v1 -> v2 upgrade; removePackageCache does not wipe `tarballs`.
  const preservedLegacy = await page.evaluate(async (collidingKey) => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.restorePackageCache(collidingKey, { path: '/legacy' });
      await container.removePackageCache(collidingKey);
      return true;
    } finally {
      await container.teardown().catch(() => {});
    }
  }, fixture.sharedIntegrity);
  expect(preservedLegacy).toBe(true);

  // Warm install AFTER full page reload -> 0 HTTP requests (true persistent IDB reuse).
  await page.reload();
  const warmResult = await installAndVerify();
  expect(requests).toBe(2);
  expect(warmResult.rootShared).toBe('module.exports = "shared-authentic";\n');

  // Poison `tarballs` store: one tampered Uint8Array and one non-Uint8Array value.
  await page.evaluate(
    async ({ sharedKey, parentKey }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('inbrowser-node:package-cache:v1');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('tarballs', 'readwrite');
        const store = tx.objectStore('tarballs');
        store.put(new Uint8Array([1, 2, 3, 4]), sharedKey);
        store.put('corrupt-string', parentKey);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
      db.close();
    },
    { sharedKey: fixture.sharedIntegrity, parentKey: fixture.parentIntegrity },
  );

  // Must evict both poisoned entries, refetch both, and mount authentic contents.
  const repairedResult = await installAndVerify();
  expect(requests).toBe(4);
  expect(repairedResult.rootShared).toBe('module.exports = "shared-authentic";\n');

  // Subsequent warm install hits the repaired entries with 0 HTTP requests.
  await installAndVerify();
  expect(requests).toBe(4);

  // Deleting IndexedDB in the same page must succeed without hitting onblocked.
  const deleteOutcome = await page.evaluate(async () => {
    return await new Promise<string>((resolve) => {
      const req = indexedDB.deleteDatabase('inbrowser-node:package-cache:v1');
      req.onsuccess = () => resolve('success');
      req.onerror = () => resolve('error');
      req.onblocked = () => resolve('blocked');
    });
  });
  expect(deleteOutcome).toBe('success');

  // Fresh cold install after deleteDatabase must genuinely refetch both unique tarballs.
  await installAndVerify();
  expect(requests).toBe(6);
});

test('teardown aborts an in-flight install cleanly', async ({ page }) => {
  const fixture = makeFixture();
  let releaseRoute!: () => void;
  const hold = new Promise<void>((resolve) => {
    releaseRoute = resolve;
  });
  await page.route('https://registry.npmjs.org/**', async (route) => {
    await hold;
    await route.abort();
  });

  await page.goto('/');
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('inbrowser-node:package-cache:v1');
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  });

  const outcome = await page.evaluate(
    async ({ manifestText, lockText }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
      const container = await BrowserContainer.boot();
      await container.mount({
        '/app/package.json': manifestText,
        '/app/package-lock.json': lockText,
      });
      const pending = container.install({ cwd: '/app' }).then(
        () => 'resolved',
        () => 'rejected',
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      await container.teardown();
      return await pending;
    },
    { manifestText: fixture.manifestText, lockText: fixture.lockText },
  );
  releaseRoute();
  expect(outcome).toBe('rejected');
});

function expectedOpfsFilename(key: string): string {
  return `t-${createHash('sha256').update(key, 'utf8').digest('hex')}.bin`;
}

test('caches tarballs in OPFS across reload, supports auto backend, and evicts tampered or oversized OPFS files', async ({
  page,
}) => {
  const fixture = makeFixture();
  const sharedFile = expectedOpfsFilename(fixture.sharedIntegrity);
  const parentFile = expectedOpfsFilename(fixture.parentIntegrity);
  let requests = 0;
  await page.route('https://registry.npmjs.org/**', async (route) => {
    const body = fixture.tarballs.get(route.request().url());
    if (!body) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    requests++;
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body });
  });

  await page.goto('/');

  // Clear both IndexedDB and OPFS tarballs before starting.
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('inbrowser-node:package-cache:v1');
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
    try {
      let dir = await navigator.storage.getDirectory();
      for (const segment of ['inbrowser-node', 'package-cache', 'v1']) {
        dir = await dir.getDirectoryHandle(segment, { create: false });
      }
      await dir.removeEntry('tarballs', { recursive: true });
    } catch {
      // Ignore missing directory on initial clean run.
    }
  });

  const runInstall = async (options: {
    bootBackend?: 'indexeddb' | 'opfs' | 'auto';
    installBackend?: 'indexeddb' | 'opfs' | 'auto';
    archiveBytes?: number;
  }) =>
    page.evaluate(
      async ({ manifestText, lockText, bootBackend, installBackend, archiveBytes }) => {
        const runtimeUrl = '/runtime.js';
        const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
        const container = await BrowserContainer.boot({
          ...(bootBackend !== undefined ? { packageCacheBackend: bootBackend } : {}),
          ...(archiveBytes !== undefined ? { resources: { install: { archiveBytes } } } : {}),
        });
        try {
          await container.mount({
            '/app/package.json': manifestText,
            '/app/package-lock.json': lockText,
          });
          await container.install({
            cwd: '/app',
            ...(installBackend !== undefined ? { cacheBackend: installBackend } : {}),
          });
          const rootShared = await container.fs.readFile(
            '/app/node_modules/shared-pkg/index.js',
            'utf8',
          );
          const parentContent = await container.fs.readFile(
            '/app/node_modules/parent-pkg/index.js',
            'utf8',
          );
          return { rootShared, parentContent };
        } finally {
          await container.teardown().catch(() => {});
        }
      },
      {
        manifestText: fixture.manifestText,
        lockText: fixture.lockText,
        ...options,
      },
    );

  // Cold install with cacheBackend: 'opfs' -> 2 HTTP requests, real OPFS files written.
  const cold = await runInstall({ installBackend: 'opfs' });
  expect(requests).toBe(2);
  expect(cold).toEqual({
    rootShared: 'module.exports = "shared-authentic";\n',
    parentContent: 'module.exports = "parent-authentic";\n',
  });

  const opfsEntries = await page.evaluate(async () => {
    let dir = await navigator.storage.getDirectory();
    for (const segment of ['inbrowser-node', 'package-cache', 'v1', 'tarballs']) {
      dir = await dir.getDirectoryHandle(segment, { create: false });
    }
    const names: string[] = [];
    for await (const [name] of (
      dir as unknown as { entries(): AsyncIterable<[string, unknown]> }
    ).entries()) {
      names.push(name);
    }
    const dbs = indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name) : [];
    return { names: names.sort(), dbs };
  });
  expect(opfsEntries.names).toEqual([parentFile, sharedFile].sort());
  expect(opfsEntries.dbs).not.toContain('inbrowser-node:package-cache:v1');

  // Full page reload -> warm OPFS install achieves 0 HTTP requests.
  await page.reload();
  const warmOpfs = await runInstall({ installBackend: 'opfs' });
  expect(requests).toBe(2);
  expect(warmOpfs.rootShared).toBe('module.exports = "shared-authentic";\n');

  // BootOptions.packageCacheBackend: 'auto' also reuses OPFS with 0 HTTP requests.
  const warmAuto = await runInstall({ bootBackend: 'auto' });
  expect(requests).toBe(2);
  expect(warmAuto.parentContent).toBe('module.exports = "parent-authentic";\n');

  // Tamper with one OPFS file -> SHA-512 mismatch triggers eviction, refetch of only that file, and repair.
  await page.evaluate(async (targetFile) => {
    let dir = await navigator.storage.getDirectory();
    for (const segment of ['inbrowser-node', 'package-cache', 'v1', 'tarballs']) {
      dir = await dir.getDirectoryHandle(segment, { create: false });
    }
    const handle = await dir.getFileHandle(targetFile, { create: false });
    const writable = await (
      handle as unknown as {
        createWritable(): Promise<{ write(d: Uint8Array): Promise<void>; close(): Promise<void> }>;
      }
    ).createWritable();
    await writable.write(new Uint8Array([1, 2, 3, 4, 5]));
    await writable.close();
  }, sharedFile);

  const repairedTamper = await runInstall({ installBackend: 'opfs' });
  expect(requests).toBe(3);
  expect(repairedTamper.rootShared).toBe('module.exports = "shared-authentic";\n');

  // Next warm install hits repaired OPFS entry with 0 HTTP requests.
  await runInstall({ installBackend: 'opfs' });
  expect(requests).toBe(3);

  // Oversized OPFS file (> archiveBytes) is evicted pre-read, refetched, and repaired.
  const maxArchive = 8192;
  await page.evaluate(
    async ({ targetFile, oversizeBytes }) => {
      let dir = await navigator.storage.getDirectory();
      for (const segment of ['inbrowser-node', 'package-cache', 'v1', 'tarballs']) {
        dir = await dir.getDirectoryHandle(segment, { create: false });
      }
      const handle = await dir.getFileHandle(targetFile, { create: false });
      const writable = await (
        handle as unknown as {
          createWritable(): Promise<{
            write(d: Uint8Array): Promise<void>;
            close(): Promise<void>;
          }>;
        }
      ).createWritable();
      await writable.write(new Uint8Array(oversizeBytes));
      await writable.close();
    },
    { targetFile: parentFile, oversizeBytes: maxArchive + 128 },
  );

  const repairedOversize = await runInstall({ installBackend: 'opfs', archiveBytes: maxArchive });
  expect(requests).toBe(4);
  expect(repairedOversize.parentContent).toBe('module.exports = "parent-authentic";\n');

  // Next warm install hits repaired entry with 0 HTTP requests.
  await runInstall({ installBackend: 'opfs', archiveBytes: maxArchive });
  expect(requests).toBe(4);

  // Invalid cacheBackend rejected with EINVAL on BrowserContainer.install.
  const invalidCode = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.install({
        cwd: '/app',
        cacheBackend: 'invalid' as 'opfs',
      });
      return 'resolved';
    } catch (err) {
      return (err as { code?: string }).code ?? 'unknown';
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(invalidCode).toBe('EINVAL');
});

test('teardown during an in-flight OPFS write aborts cleanly without leaving corrupt cached entries', async ({
  page,
}) => {
  const fixture = makeFixture();
  let requests = 0;
  await page.route('https://registry.npmjs.org/**', async (route) => {
    const body = fixture.tarballs.get(route.request().url());
    if (!body) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    requests++;
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body });
  });

  await page.goto('/');
  await page.evaluate(async () => {
    try {
      let dir = await navigator.storage.getDirectory();
      for (const segment of ['inbrowser-node', 'package-cache', 'v1']) {
        dir = await dir.getDirectoryHandle(segment, { create: false });
      }
      await dir.removeEntry('tarballs', { recursive: true });
    } catch {
      // Ignore missing directory.
    }
  });

  const outcome = await page.evaluate(
    async ({ manifestText, lockText }) => {
      const proto = FileSystemFileHandle.prototype as unknown as {
        createWritable: () => Promise<{
          write(data: Uint8Array): Promise<void>;
          close(): Promise<void>;
          abort(reason?: unknown): Promise<void>;
        }>;
      };
      const originalCreateWritable = proto.createWritable;
      let writeStartedResolve!: () => void;
      const writeStarted = new Promise<void>((resolve) => {
        writeStartedResolve = resolve;
      });
      let abortCalls = 0;
      proto.createWritable = async function patchedCreateWritable() {
        const real = await originalCreateWritable.call(this);
        return {
          async write(data: Uint8Array) {
            await real.write(data.subarray(0, Math.min(10, data.byteLength)));
            writeStartedResolve();
            return await new Promise<void>(() => {});
          },
          close() {
            return real.close();
          },
          abort(reason?: unknown) {
            abortCalls += 1;
            return real.abort(reason);
          },
        };
      };

      try {
        const runtimeUrl = '/runtime.js';
        const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
        const container = await BrowserContainer.boot({ packageCacheBackend: 'opfs' });
        await container.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        const pending = container.install({ cwd: '/app' }).then(
          () => 'resolved',
          () => 'rejected',
        );
        await writeStarted;
        const teardownStart = performance.now();
        await container.teardown();
        const result = await pending;
        const abortLatencyMs = performance.now() - teardownStart;
        // Inspect OPFS tarballs directory after teardown: zero leftover partial/0-byte entries.
        const leftover: Array<{ name: string; size: number }> = [];
        try {
          let dir = await navigator.storage.getDirectory();
          for (const segment of ['inbrowser-node', 'package-cache', 'v1', 'tarballs']) {
            dir = await dir.getDirectoryHandle(segment, { create: false });
          }
          for await (const [name, handle] of (
            dir as unknown as {
              entries(): AsyncIterable<[string, FileSystemFileHandle]>;
            }
          ).entries()) {
            const file = await handle.getFile();
            leftover.push({ name, size: file.size });
          }
        } catch {
          // Directory absent is also clean.
        }
        return { result, abortCalls, abortLatencyMs, leftover };
      } finally {
        proto.createWritable = originalCreateWritable;
      }
    },
    { manifestText: fixture.manifestText, lockText: fixture.lockText },
  );

  expect(outcome.result).toBe('rejected');
  expect(outcome.abortCalls).toBeGreaterThanOrEqual(1);
  // Must abort promptly rather than waiting for the 7s timers.storeMs deadline.
  expect(outcome.abortLatencyMs).toBeLessThan(2000);
  expect(outcome.leftover).toEqual([]);

  // Clean follow-up install populates authentic OPFS entries and subsequent warm install hits 0 requests.
  const requestsAfterAbort = requests;
  const freshInstall = await page.evaluate(
    async ({ manifestText, lockText }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
      const container = await BrowserContainer.boot({ packageCacheBackend: 'opfs' });
      try {
        await container.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        await container.install({ cwd: '/app' });
        return await container.fs.readFile('/app/node_modules/shared-pkg/index.js', 'utf8');
      } finally {
        await container.teardown().catch(() => {});
      }
    },
    { manifestText: fixture.manifestText, lockText: fixture.lockText },
  );
  expect(freshInstall).toBe('module.exports = "shared-authentic";\n');
  expect(requests).toBe(requestsAfterAbort + 2);

  // Mid-close teardown abort under 'auto' backend where Chromium rejects abort() on a closing
  // stream with TypeError must stay latched to OPFS (never creating IndexedDB) and leave zero
  // partial/corrupt entries.
  const midCloseOutcome = await page.evaluate(
    async ({ manifestText, lockText }) => {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase('inbrowser-node:package-cache:v1');
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      });
      try {
        let dir = await navigator.storage.getDirectory();
        for (const segment of ['inbrowser-node', 'package-cache', 'v1']) {
          dir = await dir.getDirectoryHandle(segment, { create: false });
        }
        await dir.removeEntry('tarballs', { recursive: true });
      } catch {
        // Ignore missing directory.
      }

      const proto = FileSystemFileHandle.prototype as unknown as {
        createWritable: () => Promise<{
          write(data: Uint8Array): Promise<void>;
          close(): Promise<void>;
          abort(reason?: unknown): Promise<void>;
        }>;
      };
      const originalCreateWritable = proto.createWritable;
      let closeStartedResolve!: () => void;
      const closeStarted = new Promise<void>((resolve) => {
        closeStartedResolve = resolve;
      });
      let abortCalls = 0;
      const realCloses: Array<Promise<void>> = [];
      proto.createWritable = async function patchedMidCloseWritable() {
        const real = await originalCreateWritable.call(this);
        return {
          write(data: Uint8Array) {
            return real.write(data);
          },
          close() {
            const p = real.close();
            realCloses.push(p.catch(() => {}));
            closeStartedResolve();
            return new Promise<void>(() => {});
          },
          async abort(reason?: unknown) {
            abortCalls += 1;
            return await real.abort(reason);
          },
        };
      };

      try {
        const runtimeUrl = '/runtime.js';
        const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
        const c1 = await BrowserContainer.boot({ packageCacheBackend: 'auto' });
        await c1.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        const pending = c1.install({ cwd: '/app' }).then(
          () => 'resolved',
          () => 'rejected',
        );
        await closeStarted;
        await c1.teardown();
        const result = await pending;
        await Promise.allSettled(realCloses);
        proto.createWritable = originalCreateWritable;

        // Every surviving OPFS file after mid-close abort must be complete (never 0-byte or partial).
        const survivingSizes: number[] = [];
        try {
          let dir = await navigator.storage.getDirectory();
          for (const segment of ['inbrowser-node', 'package-cache', 'v1', 'tarballs']) {
            dir = await dir.getDirectoryHandle(segment, { create: false });
          }
          for await (const [, handle] of (
            dir as unknown as {
              entries(): AsyncIterable<[string, FileSystemFileHandle]>;
            }
          ).entries()) {
            survivingSizes.push((await handle.getFile()).size);
          }
        } catch {
          // Directory absent is also clean.
        }

        // Follow-up install with 'auto' must succeed cleanly using OPFS, without creating IndexedDB.
        const c2 = await BrowserContainer.boot({ packageCacheBackend: 'auto' });
        try {
          await c2.mount({
            '/app/package.json': manifestText,
            '/app/package-lock.json': lockText,
          });
          await c2.install({ cwd: '/app' });
          const content = await c2.fs.readFile('/app/node_modules/shared-pkg/index.js', 'utf8');
          const dbs = indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name) : [];
          return { result, abortCalls, survivingSizes, content, dbs };
        } finally {
          await c2.teardown().catch(() => {});
        }
      } finally {
        proto.createWritable = originalCreateWritable;
      }
    },
    { manifestText: fixture.manifestText, lockText: fixture.lockText },
  );
  const validSizes = new Set([...fixture.tarballs.values()].map((buf) => buf.byteLength));
  expect(midCloseOutcome.result).toBe('rejected');
  expect(midCloseOutcome.abortCalls).toBeGreaterThanOrEqual(1);
  for (const size of midCloseOutcome.survivingSizes) {
    expect(validSizes.has(size)).toBe(true);
  }
  expect(midCloseOutcome.content).toBe('module.exports = "shared-authentic";\n');
  expect(midCloseOutcome.dbs).not.toContain('inbrowser-node:package-cache:v1');
});

test('SandboxContainer isolates OPFS package cache on the sandbox host origin and enforces cacheBackend allowlist', async ({
  page,
}) => {
  const fixture = makeFixture();
  const hostPort = Number(process.env.PORT || '4173');
  const sandboxPort = Number(process.env.SANDBOX_PORT || String(hostPort + 2));
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;

  let requests = 0;
  await page.route('https://registry.npmjs.org/**', async (route) => {
    const body = fixture.tarballs.get(route.request().url());
    if (!body) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    requests++;
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body });
  });

  await page.goto('/');
  // Clear parent origin OPFS so we can prove sandbox installs never write to parent OPFS.
  await page.evaluate(async () => {
    try {
      let dir = await navigator.storage.getDirectory();
      for (const segment of ['inbrowser-node', 'package-cache', 'v1']) {
        dir = await dir.getDirectoryHandle(segment, { create: false });
      }
      await dir.removeEntry('tarballs', { recursive: true });
    } catch {
      // Ignore missing directory.
    }
  });

  const runSandboxInstall = async (cacheBackend: 'opfs' | 'auto') =>
    page.evaluate(
      async ({ sbOrigin, manifestText, lockText, cacheBackend }) => {
        const runtimeUrl = '/runtime.js';
        const { SandboxContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
        const sandbox = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
        try {
          await sandbox.mount({
            '/app/package.json': manifestText,
            '/app/package-lock.json': lockText,
          });
          await sandbox.install({ cwd: '/app', cacheBackend });
          return await sandbox.fs.readFile('/app/node_modules/shared-pkg/index.js', 'utf8');
        } finally {
          await sandbox.dispose().catch(() => {});
        }
      },
      {
        sbOrigin,
        manifestText: fixture.manifestText,
        lockText: fixture.lockText,
        cacheBackend,
      },
    );

  const first = await runSandboxInstall('opfs');
  expect(first).toBe('module.exports = "shared-authentic";\n');
  expect(requests).toBe(2);

  // Second sandbox session reuses sandbox host origin OPFS with 0 HTTP requests.
  const second = await runSandboxInstall('auto');
  expect(second).toBe('module.exports = "shared-authentic";\n');
  expect(requests).toBe(2);

  // Third sandbox session selects OPFS via bootOptions.packageCacheBackend with 0 HTTP requests.
  const third = await page.evaluate(
    async ({ sbOrigin, manifestText, lockText }) => {
      const runtimeUrl = '/runtime.js';
      const { SandboxContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
      const sandbox = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`, {
        bootOptions: { packageCacheBackend: 'opfs' },
      });
      try {
        await sandbox.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        await sandbox.install({ cwd: '/app' });
        const content = await sandbox.fs.readFile('/app/node_modules/shared-pkg/index.js', 'utf8');
        await sandbox.clearPackageCache('opfs');
        return content;
      } finally {
        await sandbox.dispose().catch(() => {});
      }
    },
    { sbOrigin, manifestText: fixture.manifestText, lockText: fixture.lockText },
  );
  expect(third).toBe('module.exports = "shared-authentic";\n');
  expect(requests).toBe(2);

  // clearPackageCache RPC evicted sandbox-origin OPFS tarballs: next install re-fetches.
  expect(await runSandboxInstall('opfs')).toBe('module.exports = "shared-authentic";\n');
  expect(requests).toBe(4);

  // Parent embedder origin OPFS must remain completely empty.
  const parentEntries = await page.evaluate(async () => {
    try {
      let dir = await navigator.storage.getDirectory();
      for (const segment of ['inbrowser-node', 'package-cache', 'v1', 'tarballs']) {
        dir = await dir.getDirectoryHandle(segment, { create: false });
      }
      const names: string[] = [];
      for await (const [name] of (
        dir as unknown as { entries(): AsyncIterable<[string, unknown]> }
      ).entries()) {
        names.push(name);
      }
      return names;
    } catch {
      return [];
    }
  });
  expect(parentEntries).toEqual([]);

  // Invalid cacheBackend on SandboxContainer.install rejects with EINVAL.
  const badCode = await page.evaluate(async (sbOrigin) => {
    const runtimeUrl = '/runtime.js';
    const { SandboxContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const sandbox = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
    try {
      await sandbox.install({ cwd: '/app', cacheBackend: 'bad' as 'opfs' });
      return 'resolved';
    } catch (err) {
      return (err as { code?: string }).code ?? 'unknown';
    } finally {
      await sandbox.dispose().catch(() => {});
    }
  }, sbOrigin);
  expect(badCode).toBe('EINVAL');
});

test('reinstall prunes stale packages/bins atomically, rejects symlink ancestors, and aborted sandbox install cleans up for recovery', async ({
  page,
}) => {
  const fixture = makeFixture();
  const hostPort = Number(process.env.PORT || '4173');
  const sandboxPort = Number(process.env.SANDBOX_PORT || String(hostPort + 2));
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;

  let hold = false;
  let heldCount = 0;
  let releaseHeld: (() => void) | undefined;
  let requests = 0;
  await page.route('https://registry.npmjs.org/**', async (route) => {
    const body = fixture.tarballs.get(route.request().url());
    if (!body) return await route.fulfill({ status: 404, body: 'not found' });
    if (hold) {
      heldCount++;
      await new Promise<void>((resolve) => {
        const prev = releaseHeld;
        releaseHeld = () => {
          prev?.();
          resolve();
        };
      });
    }
    requests++;
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body });
  });

  await page.goto('/');
  const pruneResult = await page.evaluate(
    async ({ manifestText, lockText }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer, clearPackageCache } = (await import(
        runtimeUrl
      )) as typeof RuntimeModule;
      await clearPackageCache();
      const container = await BrowserContainer.boot();
      try {
        await container.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
          '/app/node_modules/stale/index.js': 'old',
          '/app/node_modules/shared-pkg/dropped.js': 'old',
        });
        await container.install({ cwd: '/app' });
        // Re-install with .bin symlinks already present must not EEXIST.
        await container.install({ cwd: '/app' });
        const top = (await container.fs.readdir('/app/node_modules')).sort();
        let droppedGone = false;
        try {
          await container.fs.stat('/app/node_modules/shared-pkg/dropped.js');
        } catch (err) {
          droppedGone = (err as { code?: string }).code === 'ENOENT';
        }
        // Guest-created symlink at /link pointing to /app must be rejected at commit.
        await container.fs.writeFile(
          '/mk.cjs',
          "require('node:fs').symlinkSync('/app', '/link');\n",
        );
        const proc = await container.spawn('node', ['/mk.cjs']);
        const exitCode = await proc.exit;
        let symCode = 'none';
        try {
          await container.install({ cwd: '/link' });
        } catch (err) {
          symCode = (err as { code?: string }).code ?? 'unknown';
        }
        // Failed install via symlink did not clobber real tree.
        const stillThere = await container.fs.readFile(
          '/app/node_modules/shared-pkg/index.js',
          'utf8',
        );
        await clearPackageCache('indexeddb');
        return { top, droppedGone, exitCode, symCode, stillThere };
      } finally {
        await container.teardown().catch(() => {});
      }
    },
    { manifestText: fixture.manifestText, lockText: fixture.lockText },
  );
  expect(pruneResult).toEqual({
    top: ['.bin', 'parent-pkg', 'shared-pkg'],
    droppedGone: true,
    exitCode: 0,
    symCode: 'ELOOP',
    stillThere: 'module.exports = "shared-authentic";\n',
  });
  expect(requests).toBe(2);

  // Sandbox: low installTimeoutMs triggers rpc timeout + install.abort unblocking retry and no late stale writes.
  hold = true;
  const evalPromise = page.evaluate(
    async ({ sbOrigin, manifestText, lockText }) => {
      const runtimeUrl = '/runtime.js';
      const { SandboxContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
      const sandbox = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`, {
        installTimeoutMs: 250,
      });
      try {
        await sandbox.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        let timeoutCode = 'none';
        try {
          await sandbox.install({ cwd: '/app' });
        } catch (err) {
          timeoutCode = (err as { code?: string }).code ?? 'unknown';
        }
        // Recovery must not EBUSY-wedge on stale installing nor have leftover node_modules.
        await sandbox.fs.writeFile('/app/marker.txt', 'ok');
        let nmGone = false;
        try {
          await sandbox.fs.stat('/app/node_modules');
        } catch (err) {
          nmGone = (err as { code?: string }).code === 'ENOENT';
        }
        // Retry with signal abort.
        const ac = new AbortController();
        const retry = sandbox.install({ cwd: '/app', signal: ac.signal }).then(
          () => 'ok',
          (err: unknown) => (err as { code?: string }).code ?? 'unknown',
        );
        await new Promise((r) => setTimeout(r, 30));
        ac.abort();
        const abortCode = await retry;
        return { timeoutCode, nmGone, abortCode };
      } finally {
        await sandbox.dispose().catch(() => {});
      }
    },
    { sbOrigin, manifestText: fixture.manifestText, lockText: fixture.lockText },
  );
  const sandboxResult = await evalPromise;
  hold = false;
  releaseHeld?.();
  expect(heldCount).toBeGreaterThan(0);
  expect(sandboxResult).toEqual({ timeoutCode: 'ETIMEDOUT', nmGone: true, abortCode: 'ABORT_ERR' });

  // Abort ack scales past commit+rollback budget and is not capped at 60s;
  // disjoint small-archive put does not purge a looser peer's cached blob when under total cap.
  const crossResult = await page.evaluate(
    async ({ sbOrigin, manifestText, lockText }) => {
      const runtimeUrl = '/runtime.js';
      const {
        BrowserContainer,
        SandboxContainer,
        clearPackageCache,
        createIndexedDbPackageCacheStore,
      } = (await import(runtimeUrl)) as typeof RuntimeModule;
      const delays: number[] = [];
      const origSet = window.setTimeout.bind(window);
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
        if (typeof ms === 'number' && ms > 60000) delays.push(ms);
        return origSet(fn, ms, ...rest);
      }) as typeof window.setTimeout;
      const sb = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`, {
        rpcTimeoutMs: 5000,
        installTimeoutMs: 250,
      });
      try {
        await sb.mount({ '/app/package.json': '{}', '/app/package-lock.json': '{}' });
        const ac = new AbortController();
        const pending = sb.install({ cwd: '/app', signal: ac.signal }).catch(() => undefined);
        ac.abort();
        await pending;
      } finally {
        window.setTimeout = origSet;
        await sb.dispose().catch(() => {});
      }

      await clearPackageCache('indexeddb');
      const sig = new AbortController().signal;
      const bcBig = await BrowserContainer.boot();
      try {
        await bcBig.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        await bcBig.install({ cwd: '/app' });
      } finally {
        await bcBig.teardown().catch(() => {});
      }
      const bcSmall = await BrowserContainer.boot({ resources: { install: { archiveBytes: 8 } } });
      try {
        const store = createIndexedDbPackageCacheStore();
        await store.put('sha512-tiny-disjoint', new Uint8Array([1, 2, 3]), sig);
      } finally {
        await bcSmall.teardown().catch(() => {});
      }
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('inbrowser-node:package-cache:v1');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const count = await new Promise<number>((resolve, reject) => {
        const tx = db.transaction('tarballs', 'readonly');
        const req = tx.objectStore('tarballs').count();
        req.onsuccess = () => resolve(req.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
      db.close();
      await clearPackageCache('indexeddb');
      const bcWedged = await BrowserContainer.boot();
      let wedgeCode = '';
      let afterCode = '';
      try {
        await bcWedged.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        const raw = bcWedged as unknown as {
          rpc: (req: Record<string, unknown>, t?: Transferable[], ms?: number) => Promise<unknown>;
        };
        const origRpc = raw.rpc.bind(bcWedged);
        raw.rpc = (req, t, ms) =>
          req.op === 'installCommit'
            ? Promise.reject(Object.assign(new Error('hung'), { code: 'ETIMEDOUT' }))
            : origRpc(req, t, ms);
        try {
          await bcWedged.install({ cwd: '/app', cacheStore: null });
        } catch (err) {
          wedgeCode = (err as { code?: string }).code ?? 'unknown';
        }
        try {
          await bcWedged.fs.stat('/app/package.json');
          afterCode = 'ok';
        } catch (err) {
          afterCode = (err as { code?: string }).code ?? 'unknown';
        }
      } finally {
        await bcWedged.teardown().catch(() => {});
      }
      return { hasLargeAck: delays.some((d) => d >= 130000), count, wedgeCode, afterCode };
    },
    { sbOrigin, manifestText: fixture.manifestText, lockText: fixture.lockText },
  );
  expect(crossResult).toEqual({
    hasLargeAck: true,
    count: 3,
    wedgeCode: 'ETIMEDOUT',
    afterCode: 'EPIPE',
  });
});

test('default install prunes optional platform-specific and scripted packages while keeping pure-JS optional deps and rejecting required native deps', async ({
  page,
}) => {
  const coreTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({ name: 'core-pkg', version: '1.0.0' }),
      'package/index.js': 'module.exports = "core-ok";\n',
    }),
  );
  const pureOptTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({ name: 'pure-opt', version: '1.0.0' }),
      'package/index.js': 'module.exports = "pure-opt-ok";\n',
    }),
  );
  const coreIntegrity = `sha512-${createHash('sha512').update(coreTgz).digest('base64')}`;
  const pureOptIntegrity = `sha512-${createHash('sha512').update(pureOptTgz).digest('base64')}`;
  const coreUrl = 'https://registry.npmjs.org/core-pkg/-/core-pkg-1.0.0.tgz';
  const pureOptUrl = 'https://registry.npmjs.org/pure-opt/-/pure-opt-1.0.0.tgz';
  const skippedUrl = 'https://registry.npmjs.org/fsevents/-/fsevents-2.3.3.tgz';

  const requestedUrls: string[] = [];
  await page.route('https://registry.npmjs.org/**', async (route) => {
    const url = route.request().url();
    requestedUrls.push(url);
    if (url === coreUrl) {
      await route.fulfill({ status: 200, contentType: 'application/gzip', body: coreTgz });
      return;
    }
    if (url === pureOptUrl) {
      await route.fulfill({ status: 200, contentType: 'application/gzip', body: pureOptTgz });
      return;
    }
    await route.fulfill({ status: 404, body: 'unexpected fetch' });
  });

  const manifestText = JSON.stringify({
    name: 'opt-default-app',
    version: '1.0.0',
    dependencies: { 'core-pkg': '1.0.0' },
    optionalDependencies: { 'pure-opt': '1.0.0', fsevents: '2.3.3' },
  });
  const lockText = JSON.stringify({
    name: 'opt-default-app',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': {
        dependencies: { 'core-pkg': '1.0.0' },
        optionalDependencies: { 'pure-opt': '1.0.0', fsevents: '2.3.3' },
      },
      'node_modules/core-pkg': { version: '1.0.0', resolved: coreUrl, integrity: coreIntegrity },
      'node_modules/pure-opt': {
        version: '1.0.0',
        resolved: pureOptUrl,
        integrity: pureOptIntegrity,
        optional: true,
      },
      'node_modules/fsevents': {
        version: '2.3.3',
        resolved: skippedUrl,
        integrity: coreIntegrity,
        optional: true,
        os: ['darwin'],
        hasInstallScript: true,
      },
      'node_modules/fsevents/node_modules/nested-native': {
        version: '1.0.0',
        resolved: skippedUrl,
        integrity: coreIntegrity,
        optional: true,
      },
      'node_modules/@napi-rs/lzma-linux-x64-gnu': {
        version: '1.0.0',
        resolved: skippedUrl,
        integrity: coreIntegrity,
        devOptional: true,
        os: ['linux'],
        cpu: ['x64'],
      },
    },
  });
  const requiredNativeManifest = JSON.stringify({
    name: 'req-native-app',
    version: '1.0.0',
    dependencies: { 'native-only': '1.0.0' },
  });
  const requiredNativeLock = JSON.stringify({
    name: 'req-native-app',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { 'native-only': '1.0.0' } },
      'node_modules/native-only': {
        version: '1.0.0',
        resolved: skippedUrl,
        integrity: coreIntegrity,
        os: ['linux'],
        cpu: ['x64'],
      },
    },
  });

  await page.goto('/');
  const result = await page.evaluate(
    async ({ manifestText, lockText, requiredNativeManifest, requiredNativeLock }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
      const container = await BrowserContainer.boot();
      try {
        await container.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        await container.install({ cwd: '/app', cacheStore: null });
        const defaultDirs = (await container.fs.readdir('/app/node_modules')).sort();

        await container.install({ cwd: '/app', omitOptional: true, cacheStore: null });
        const omitDirs = (await container.fs.readdir('/app/node_modules')).sort();

        await container.mount({
          '/req/package.json': requiredNativeManifest,
          '/req/package-lock.json': requiredNativeLock,
        });
        let reqCode = 'none';
        try {
          await container.install({ cwd: '/req', cacheStore: null });
        } catch (err) {
          reqCode = (err as { code?: string }).code ?? 'unknown';
        }
        return { defaultDirs, omitDirs, reqCode };
      } finally {
        await container.teardown().catch(() => {});
      }
    },
    { manifestText, lockText, requiredNativeManifest, requiredNativeLock },
  );

  expect(result).toEqual({
    defaultDirs: ['core-pkg', 'pure-opt'],
    omitDirs: ['core-pkg'],
    reqCode: 'ENOSYS',
  });
  expect(requestedUrls).not.toContain(skippedUrl);
});

test('installs wasm32 packages and returns omitted optional entries across BrowserContainer and SandboxContainer', async ({
  page,
}) => {
  const hostPort = Number(process.env.PORT || '4173');
  const sandboxPort = Number(process.env.SANDBOX_PORT || String(hostPort + 2));
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;

  const wasmTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({
        name: '@rolldown/binding-wasm32-wasi',
        version: '1.0.0',
      }),
      'package/index.js': 'module.exports = "wasm32-binding-ok";\n',
    }),
  );
  const helperTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({ name: 'wasm-helper', version: '1.0.0' }),
      'package/index.js': 'module.exports = "wasm-helper-ok";\n',
    }),
  );
  const wasmIntegrity = `sha512-${createHash('sha512').update(wasmTgz).digest('base64')}`;
  const helperIntegrity = `sha512-${createHash('sha512').update(helperTgz).digest('base64')}`;
  const wasmUrl =
    'https://registry.npmjs.org/@rolldown/binding-wasm32-wasi/-/binding-wasm32-wasi-1.0.0.tgz';
  const helperUrl = 'https://registry.npmjs.org/wasm-helper/-/wasm-helper-1.0.0.tgz';
  const skippedUrl = 'https://registry.npmjs.org/native-linux/-/native-linux-1.0.0.tgz';

  const requestedUrls: string[] = [];
  await page.route('https://registry.npmjs.org/**', async (route) => {
    const url = route.request().url();
    requestedUrls.push(url);
    if (url === wasmUrl) {
      await route.fulfill({ status: 200, contentType: 'application/gzip', body: wasmTgz });
      return;
    }
    if (url === helperUrl) {
      await route.fulfill({ status: 200, contentType: 'application/gzip', body: helperTgz });
      return;
    }
    await route.fulfill({ status: 404, body: 'unexpected fetch' });
  });

  const manifestText = JSON.stringify({
    name: 'wasm32-e2e-app',
    version: '1.0.0',
    dependencies: { 'req-wasm': '1.0.0' },
    optionalDependencies: {
      '@rolldown/binding-wasm32-wasi': '1.0.0',
      'native-linux': '1.0.0',
      'scripted-wasm': '1.0.0',
    },
  });
  const lockText = JSON.stringify({
    name: 'wasm32-e2e-app',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': {
        dependencies: { 'req-wasm': '1.0.0' },
        optionalDependencies: {
          '@rolldown/binding-wasm32-wasi': '1.0.0',
          'native-linux': '1.0.0',
          'scripted-wasm': '1.0.0',
        },
      },
      'node_modules/@rolldown/binding-wasm32-wasi': {
        version: '1.0.0',
        resolved: wasmUrl,
        integrity: wasmIntegrity,
        optional: true,
        cpu: ['wasm32'],
      },
      'node_modules/@rolldown/binding-wasm32-wasi/node_modules/wasm-helper': {
        version: '1.0.0',
        resolved: helperUrl,
        integrity: helperIntegrity,
        optional: true,
      },
      'node_modules/native-linux': {
        version: '1.0.0',
        resolved: skippedUrl,
        integrity: wasmIntegrity,
        optional: true,
        os: ['linux'],
        cpu: ['x64'],
      },
      'node_modules/native-linux/node_modules/nested-native': {
        version: '1.0.0',
        resolved: skippedUrl,
        integrity: wasmIntegrity,
        optional: true,
      },
      'node_modules/req-wasm': {
        version: '1.0.0',
        resolved: wasmUrl,
        integrity: wasmIntegrity,
        cpu: ['wasm32'],
      },
      'node_modules/scripted-wasm': {
        version: '1.0.0',
        resolved: skippedUrl,
        integrity: wasmIntegrity,
        optional: true,
        cpu: ['wasm32'],
        hasInstallScript: true,
      },
    },
  });

  await page.goto('/');
  const outcome = await page.evaluate(
    async ({ sbOrigin, manifestText, lockText }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer, SandboxContainer } = (await import(
        runtimeUrl
      )) as typeof RuntimeModule;

      const bc = await BrowserContainer.boot();
      let bcInstall: unknown;
      let bcOmitInstall: unknown;
      let bcWasmIndex: string | Uint8Array = '';
      let bcHelperIndex: string | Uint8Array = '';
      try {
        await bc.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        bcInstall = await bc.install({ cwd: '/app', cacheStore: null });
        bcWasmIndex = await bc.fs.readFile(
          '/app/node_modules/@rolldown/binding-wasm32-wasi/index.js',
          'utf8',
        );
        bcHelperIndex = await bc.fs.readFile(
          '/app/node_modules/@rolldown/binding-wasm32-wasi/node_modules/wasm-helper/index.js',
          'utf8',
        );
        bcOmitInstall = await bc.install({ cwd: '/app', omitOptional: true, cacheStore: null });
      } finally {
        await bc.teardown().catch(() => {});
      }

      const sb = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
      let sbInstall: unknown;
      let sbWasmIndex = '';
      try {
        await sb.mount({
          '/app/package.json': manifestText,
          '/app/package-lock.json': lockText,
        });
        sbInstall = await sb.install({ cwd: '/app' });
        sbWasmIndex = await sb.fs.readFile(
          '/app/node_modules/@rolldown/binding-wasm32-wasi/index.js',
          'utf8',
        );
      } finally {
        await sb.dispose().catch(() => {});
      }

      return { bcInstall, bcOmitInstall, bcWasmIndex, bcHelperIndex, sbInstall, sbWasmIndex };
    },
    { sbOrigin, manifestText, lockText },
  );

  const expectedOmitted = {
    omitted: [
      { path: 'node_modules/native-linux', reason: 'unsupported-platform' },
      { path: 'node_modules/native-linux/node_modules/nested-native', reason: 'parent-omitted' },
      { path: 'node_modules/scripted-wasm', reason: 'install-script' },
    ],
  };
  expect(outcome.bcInstall).toEqual(expectedOmitted);
  expect(outcome.sbInstall).toEqual(expectedOmitted);
  expect(outcome.bcOmitInstall).toEqual({
    omitted: [
      { path: 'node_modules/@rolldown/binding-wasm32-wasi', reason: 'omit-optional' },
      {
        path: 'node_modules/@rolldown/binding-wasm32-wasi/node_modules/wasm-helper',
        reason: 'parent-omitted',
      },
      { path: 'node_modules/native-linux', reason: 'omit-optional' },
      { path: 'node_modules/native-linux/node_modules/nested-native', reason: 'parent-omitted' },
      { path: 'node_modules/scripted-wasm', reason: 'omit-optional' },
    ],
  });
  expect(outcome.bcWasmIndex).toBe('module.exports = "wasm32-binding-ok";\n');
  expect(outcome.bcHelperIndex).toBe('module.exports = "wasm-helper-ok";\n');
  expect(outcome.sbWasmIndex).toBe('module.exports = "wasm32-binding-ok";\n');
  expect(requestedUrls).not.toContain(skippedUrl);
});

test('installs packages with nested binding.gyp (cold and warm) and names refused native addons', async ({
  page,
}) => {
  const hostPort = Number(process.env.PORT || '4173');
  const sandboxPort = Number(process.env.SANDBOX_PORT || String(hostPort + 2));
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;

  const wrapperTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({ name: 'sharp-like', version: '0.35.6' }),
      'package/dist/index.js': 'module.exports = "sharp-wrapper-ok";\n',
      'package/src/binding.gyp': '{"targets":[]}\n',
    }),
  );
  const addonTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({ name: 'native-bin', version: '1.0.0' }),
      'package/build/addon.node': 'ELF',
    }),
  );
  const rootGypTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({ name: 'root-gyp', version: '1.0.0' }),
      'package/binding.gyp': '{}',
    }),
  );
  const wrapperUrl = 'https://registry.npmjs.org/sharp-like/-/sharp-like-0.35.6.tgz';
  const addonUrl = 'https://registry.npmjs.org/native-bin/-/native-bin-1.0.0.tgz';
  const rootGypUrl = 'https://registry.npmjs.org/root-gyp/-/root-gyp-1.0.0.tgz';
  const sha = (buf: Uint8Array) => `sha512-${createHash('sha512').update(buf).digest('base64')}`;

  const bodies = new Map<string, Buffer>([
    [wrapperUrl, wrapperTgz],
    [addonUrl, addonTgz],
    [rootGypUrl, rootGypTgz],
  ]);
  let wrapperFetches = 0;
  await page.route('https://registry.npmjs.org/**', async (route) => {
    const url = route.request().url();
    const body = bodies.get(url);
    if (!body) {
      await route.fulfill({ status: 404, body: 'unexpected fetch' });
      return;
    }
    if (url === wrapperUrl) wrapperFetches++;
    await route.fulfill({ status: 200, contentType: 'application/gzip', body });
  });

  const makePair = (name: string, version: string, url: string, integrity: string, opt = false) => {
    const section = opt ? 'optionalDependencies' : 'dependencies';
    return {
      manifest: JSON.stringify({ name: 'app', version: '1.0.0', [section]: { [name]: version } }),
      lock: JSON.stringify({
        name: 'app',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { [section]: { [name]: version } },
          [`node_modules/${name}`]: {
            version,
            resolved: url,
            integrity,
            ...(opt ? { optional: true } : {}),
          },
        },
      }),
    };
  };

  const wrapperPair = makePair('sharp-like', '0.35.6', wrapperUrl, sha(wrapperTgz), true);
  const addonPair = makePair('native-bin', '1.0.0', addonUrl, sha(addonTgz));
  const rootGypPair = makePair('root-gyp', '1.0.0', rootGypUrl, sha(rootGypTgz));

  await page.goto('/');
  const outcome = await page.evaluate(
    async ({ sbOrigin, wrapperPair, addonPair, rootGypPair }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer, SandboxContainer, clearPackageCache } = (await import(
        runtimeUrl
      )) as typeof RuntimeModule;
      await clearPackageCache('indexeddb');

      const capture = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
          return { code: 'none', message: '' };
        } catch (err) {
          const e = err as { code?: string; message?: string };
          return { code: e.code ?? 'unknown', message: e.message ?? '' };
        }
      };

      const bc = await BrowserContainer.boot();
      let cold: unknown;
      let warm: unknown;
      let gypContent: string | Uint8Array = '';
      let addonErr: { code: string; message: string };
      let rootGypErr: { code: string; message: string };
      try {
        await bc.mount({
          '/ok/package.json': wrapperPair.manifest,
          '/ok/package-lock.json': wrapperPair.lock,
          '/addon/package.json': addonPair.manifest,
          '/addon/package-lock.json': addonPair.lock,
          '/gyp/package.json': rootGypPair.manifest,
          '/gyp/package-lock.json': rootGypPair.lock,
        });
        cold = await bc.install({ cwd: '/ok' });
        warm = await bc.install({ cwd: '/ok' });
        gypContent = await bc.fs.readFile('/ok/node_modules/sharp-like/src/binding.gyp', 'utf8');
        addonErr = await capture(() => bc.install({ cwd: '/addon', cacheStore: null }));
        rootGypErr = await capture(() => bc.install({ cwd: '/gyp', cacheStore: null }));
      } finally {
        await bc.teardown().catch(() => {});
        await clearPackageCache('indexeddb').catch(() => {});
      }

      const sb = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
      let sbAddonErr: { code: string; message: string };
      try {
        await sb.mount({
          '/addon/package.json': addonPair.manifest,
          '/addon/package-lock.json': addonPair.lock,
        });
        sbAddonErr = await capture(() => sb.install({ cwd: '/addon' }));
      } finally {
        await sb.dispose().catch(() => {});
      }

      return { cold, warm, gypContent, addonErr, rootGypErr, sbAddonErr };
    },
    { sbOrigin, wrapperPair, addonPair, rootGypPair },
  );

  expect(outcome.cold).toEqual({ omitted: [] });
  expect(outcome.warm).toEqual({ omitted: [] });
  expect(outcome.gypContent).toBe('{"targets":[]}\n');
  expect(wrapperFetches).toBe(1);
  expect(outcome.addonErr).toEqual({
    code: 'ENOSYS',
    message:
      'Native addons are not supported by the browser installer: node_modules/native-bin (build/addon.node)',
  });
  expect(outcome.rootGypErr).toEqual({
    code: 'ENOSYS',
    message:
      'Native addons are not supported by the browser installer: node_modules/root-gyp (binding.gyp)',
  });
  expect(outcome.sbAddonErr).toEqual(outcome.addonErr);
});
