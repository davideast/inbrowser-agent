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
        const req = indexedDB.open('inbrowser-node:package-cache:v1', 2);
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
