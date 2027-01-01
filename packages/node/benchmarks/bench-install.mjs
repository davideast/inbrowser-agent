import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, '..');
const distDir = path.join(pkgRoot, 'dist');

const ALLOWED_CACHE_BACKENDS = new Set(['indexeddb', 'opfs', 'auto']);

function validateCacheBackend(value) {
  if (!ALLOWED_CACHE_BACKENDS.has(value)) {
    throw new Error(
      `Invalid --cache-backend value "${value}". Expected one of: indexeddb, opfs, auto.`,
    );
  }
  return value;
}

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT) || 4690,
    latencyMs: Number(process.env.BENCH_LATENCY_MS) || 15,
    trials: Number(process.env.BENCH_TRIALS) || 3,
    cacheBackend: validateCacheBackend(process.env.BENCH_CACHE_BACKEND || 'indexeddb'),
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--latency-ms' && argv[i + 1]) opts.latencyMs = Number(argv[++i]);
    else if (arg === '--trials' && argv[i + 1]) opts.trials = Number(argv[++i]);
    else if (arg === '--cache-backend') {
      if (!argv[i + 1]) {
        throw new Error('Missing value for --cache-backend (expected indexeddb, opfs, or auto).');
      }
      opts.cacheBackend = validateCacheBackend(argv[++i]);
    } else if (arg.startsWith('--cache-backend=')) {
      opts.cacheBackend = validateCacheBackend(arg.slice('--cache-backend='.length));
    } else if (arg === '--json-out' && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
  }
  return opts;
}

function buildTar(entries) {
  const blocks = [];
  const enc = new TextEncoder();
  for (const [name, content] of Object.entries(entries)) {
    const data = typeof content === 'string' ? enc.encode(content) : content;
    const header = new Uint8Array(512);
    const nameBytes = enc.encode(name);
    if (nameBytes.length > 100) {
      throw new Error(`Tar entry name exceeds 100 bytes: ${name}`);
    }
    header.set(nameBytes, 0);
    header.set(enc.encode('0000644\0'), 100);
    header.set(enc.encode('0000000\0'), 108);
    header.set(enc.encode('0000000\0'), 116);
    header.set(enc.encode(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
    header.set(enc.encode(`${(1700000000).toString(8).padStart(11, '0')}\0`), 136);
    header.fill(32, 148, 156);
    header[156] = 48; // regular file '0'
    header.set(enc.encode('ustar\0'), 257);
    header.set(enc.encode('00'), 263);
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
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

function deterministicPayload(seed, sizeBytes) {
  const chunks = [];
  let len = 0;
  let counter = 0;
  while (len < sizeBytes) {
    const line = `export const v_${seed}_${counter} = "${seed}-${counter.toString(36).repeat(4)}";\n`;
    chunks.push(line);
    len += line.length;
    counter++;
  }
  return chunks.join('').slice(0, sizeBytes);
}

function createRegistryFixture() {
  const tarballs = new Map();
  const lockPackages = {
    '': {
      name: 'bench-app',
      version: '1.0.0',
      dependencies: {},
    },
  };
  const manifest = {
    name: 'bench-app',
    version: '1.0.0',
    dependencies: {},
  };
  const expectedFiles = new Map();
  const expectedBins = [];

  const uniqueCount = 18;
  const specs = [];
  for (let i = 0; i < uniqueCount; i++) {
    const name = i % 3 === 0 ? `@bench/pkg-${i}` : `bench-pkg-${i}`;
    const shortName = name.includes('/') ? name.split('/')[1] : name;
    const version = `1.${i}.0`;
    const url = `https://registry.npmjs.org/${name}/-/${shortName}-${version}.tgz`;
    const hasBin = i % 6 === 0;
    const pkgJson = {
      name,
      version,
      main: './index.js',
      ...(hasBin ? { bin: { [`${shortName}-cli`]: './bin/cli.js' } } : {}),
    };
    const fileMap = {
      'package/package.json': `${JSON.stringify(pkgJson, null, 2)}\n`,
      'package/index.js': deterministicPayload(`idx${i}`, 4096 + (i % 5) * 4096),
      'package/index.d.ts': deterministicPayload(`dts${i}`, 1024 + (i % 4) * 512),
      'package/README.md': `# ${name}\n\n${'Bench documentation line.\n'.repeat(40)}`,
    };
    const extraModules = 6 + (i % 6) * 4;
    for (let m = 0; m < extraModules; m++) {
      fileMap[`package/lib/mod-${m}.js`] = deterministicPayload(
        `m${i}_${m}`,
        1024 + (m % 3) * 1024,
      );
    }
    if (hasBin) {
      fileMap['package/bin/cli.js'] = `#!/usr/bin/env node\nconsole.log('${name}@${version}');\n`;
    }
    const tar = buildTar(fileMap);
    const tgz = gzipSync(tar, { level: 6 });
    const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
    tarballs.set(url, tgz);
    specs.push({ name, shortName, version, url, integrity, hasBin, fileMap });

    manifest.dependencies[name] = `^${version}`;
    lockPackages[''].dependencies[name] = `^${version}`;
    const location = `node_modules/${name}`;
    lockPackages[location] = {
      version,
      resolved: url,
      integrity,
      ...(hasBin ? { bin: { [`${shortName}-cli`]: 'bin/cli.js' } } : {}),
    };
    for (const [entryName, text] of Object.entries(fileMap)) {
      const rel = entryName.slice('package/'.length);
      const digest = createHash('sha256').update(text).digest('hex');
      expectedFiles.set(`/app/${location}/${rel}`, digest);
    }
    if (hasBin) {
      expectedBins.push(`/app/node_modules/.bin/${shortName}-cli`);
    }
  }

  // Add 6 nested duplicate entries reusing identical resolved URLs and integrity digests.
  for (let d = 0; d < 6; d++) {
    const parent = specs[d];
    const shared = specs[d + 6];
    const location = `node_modules/${parent.name}/node_modules/${shared.name}`;
    lockPackages[location] = {
      version: shared.version,
      resolved: shared.url,
      integrity: shared.integrity,
      ...(shared.hasBin ? { bin: { [`${shared.shortName}-cli`]: 'bin/cli.js' } } : {}),
    };
    for (const [entryName, text] of Object.entries(shared.fileMap)) {
      const rel = entryName.slice('package/'.length);
      const digest = createHash('sha256').update(text).digest('hex');
      expectedFiles.set(`/app/${location}/${rel}`, digest);
    }
    if (shared.hasBin) {
      expectedBins.push(
        `/app/node_modules/${parent.name}/node_modules/.bin/${shared.shortName}-cli`,
      );
    }
  }

  const lock = {
    name: 'bench-app',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: lockPackages,
  };

  return {
    manifestText: JSON.stringify(manifest, null, 2),
    lockText: JSON.stringify(lock, null, 2),
    tarballs,
    uniqueTarballs: uniqueCount,
    lockedEntries: Object.keys(lockPackages).length - 1,
    expectedFiles,
    expectedBins,
    totalCompressedBytes: [...tarballs.values()].reduce((acc, b) => acc + b.byteLength, 0),
  };
}

function createSyntheticCacache(tarballs) {
  const files = {};
  let indexNum = 0;
  for (const [url, tgz] of tarballs.entries()) {
    const sha512Hex = createHash('sha512').update(tgz).digest('hex');
    const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
    const contentRel = `content-v2/sha512/${sha512Hex.slice(0, 2)}/${sha512Hex.slice(2, 4)}/${sha512Hex.slice(4)}`;
    files[contentRel] = Array.from(tgz);

    const key = `make-fetch-happen:request-cache:${url}`;
    const keyHash = createHash('sha256').update(key).digest('hex');
    const indexRel = `index-v5/${keyHash.slice(0, 2)}/${keyHash.slice(2, 4)}/${keyHash.slice(4)}`;
    const recordJson = JSON.stringify({
      key,
      integrity,
      time: 1700000000000 + indexNum++,
      size: tgz.byteLength,
      metadata: { url },
    });
    const lineSha1 = createHash('sha1').update(recordJson).digest('hex');
    files[indexRel] = Array.from(Buffer.from(`${lineSha1}\t${recordJson}\n`, 'utf8'));
  }
  return files;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Waiting for E2E server.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for E2E server at ${url}`);
}

async function measureDistBytes() {
  const targets = [
    'runtime.js',
    'kernel.js',
    'process.js',
    'sync-wait-worker.js',
    'preview-socket.js',
    'sw.js',
    'service-worker.js',
    'context-esbuild.wasm',
    'zlib-brotli.wasm',
    'sqlite.wasm',
    'zlib-zstd.wasm',
  ];
  const out = {};
  for (const name of targets) {
    const full = path.join(distDir, name);
    if (!existsSync(full)) continue;
    const raw = (await stat(full)).size;
    const gz = gzipSync(await readFile(full)).byteLength;
    out[name] = { raw, gz };
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(path.join(distDir, 'runtime.js'))) {
    throw new Error('packages/node/dist/runtime.js missing. Build packages/node first.');
  }
  const fixture = createRegistryFixture();
  const cacacheFiles = createSyntheticCacache(fixture.tarballs);
  const sampleChecks = [...fixture.expectedFiles.entries()];

  const baseUrl = `http://127.0.0.1:${opts.port}`;
  const server = spawn(process.execPath, [path.join(pkgRoot, 'scripts/serve-e2e.mjs')], {
    cwd: pkgRoot,
    env: {
      ...process.env,
      PORT: String(opts.port),
      PREVIEW_PORT: String(opts.port + 1),
      SANDBOX_PORT: String(opts.port + 2),
    },
    stdio: 'ignore',
  });

  const trials = [];
  let browser;
  try {
    await waitForServer(baseUrl);
    browser = await chromium.launch({ headless: true });

    for (let t = 0; t < opts.trials; t++) {
      const context = await browser.newContext({ baseURL: baseUrl });
      const page = await context.newPage();
      let requestCount = 0;
      let bytesServed = 0;

      await page.route('https://registry.npmjs.org/**', async (route) => {
        const url = route.request().url();
        const body = fixture.tarballs.get(url);
        if (!body) {
          await route.fulfill({ status: 404, body: 'Not found' });
          return;
        }
        requestCount++;
        bytesServed += body.byteLength;
        if (opts.latencyMs > 0) {
          await new Promise((r) => setTimeout(r, opts.latencyMs));
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/octet-stream',
          body,
        });
      });

      await page.goto('/');

      const runOne = async (clearCaches) => {
        const reqBefore = requestCount;
        const bytesBefore = bytesServed;
        const res = await page.evaluate(
          async ({ manifestText, lockText, checks, bins, shouldClear, cacheBackend }) => {
            if (shouldClear) {
              if (typeof indexedDB !== 'undefined') {
                await new Promise((resolve) => {
                  const req = indexedDB.deleteDatabase('inbrowser-node:package-cache:v1');
                  req.onsuccess = req.onerror = req.onblocked = () => resolve();
                });
              }
              if (
                typeof navigator !== 'undefined' &&
                typeof navigator.storage?.getDirectory === 'function'
              ) {
                try {
                  let dir = await navigator.storage.getDirectory();
                  for (const segment of ['inbrowser-node', 'package-cache', 'v1']) {
                    dir = await dir.getDirectoryHandle(segment, { create: false });
                  }
                  await dir.removeEntry('tarballs', { recursive: true });
                } catch {
                  // Ignore missing namespace or unavailable OPFS during cold reset.
                }
              }
            }
            const { BrowserContainer } = await import('/runtime.js');
            const bootStart = performance.now();
            const container = await BrowserContainer.boot({ packageCacheBackend: cacheBackend });
            const bootMs = performance.now() - bootStart;
            try {
              await container.mount({
                '/app/package.json': manifestText,
                '/app/package-lock.json': lockText,
              });
              const installStart = performance.now();
              await container.install({ cwd: '/app' });
              const installMs = performance.now() - installStart;

              // Verify every single extracted file SHA-256 and bin symlink mode.
              const mismatches = [];
              for (const [filePath, expectedHex] of checks) {
                const raw = await container.fs.readFile(filePath);
                const view = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw;
                const digest = new Uint8Array(
                  await crypto.subtle.digest('SHA-256', new Uint8Array(view)),
                );
                const actualHex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(
                  '',
                );
                if (actualHex !== expectedHex) {
                  mismatches.push(`hash mismatch at ${filePath}`);
                  break;
                }
              }
              for (const binPath of bins) {
                const lst = await container.fs.lstat(binPath);
                if (lst.type !== 'symlink') {
                  mismatches.push(`expected symlink at ${binPath}`);
                  break;
                }
                const targetStat = await container.fs.stat(binPath);
                if ((targetStat.mode & 0o100) === 0) {
                  mismatches.push(`bin target not executable for ${binPath}`);
                  break;
                }
              }
              return { bootMs, installMs, verifiedFiles: checks.length, mismatches };
            } finally {
              await container.teardown().catch(() => {});
            }
          },
          {
            manifestText: fixture.manifestText,
            lockText: fixture.lockText,
            checks: sampleChecks,
            bins: fixture.expectedBins,
            shouldClear: clearCaches,
            cacheBackend: opts.cacheBackend,
          },
        );
        return {
          ...res,
          httpRequests: requestCount - reqBefore,
          bytesServed: bytesServed - bytesBefore,
        };
      };

      const cold = await runOne(true);
      if (cold.mismatches.length > 0) {
        throw new Error(`Cold install verification failed: ${cold.mismatches.join('; ')}`);
      }
      const warm = await runOne(false);
      if (warm.mismatches.length > 0) {
        throw new Error(`Warm install verification failed: ${warm.mismatches.join('; ')}`);
      }

      const cacheValidateMs = await page.evaluate(async (rawCache) => {
        const { BrowserContainer } = await import('/runtime.js');
        const container = await BrowserContainer.boot();
        try {
          const mountEntries = {};
          for (const [rel, arr] of Object.entries(rawCache)) {
            mountEntries[`/cache/_cacache/${rel}`] = new Uint8Array(arr);
          }
          await container.mount(mountEntries);
          const start = performance.now();
          await container.savePackageCache('bench-cacache', { path: '/cache' });
          await container.restorePackageCache('bench-cacache', { path: '/cache-restored' });
          return performance.now() - start;
        } finally {
          await container.teardown().catch(() => {});
        }
      }, cacacheFiles);

      trials.push({
        trial: t + 1,
        cold_boot_ms: Number(cold.bootMs.toFixed(2)),
        cold_install_ms: Number(cold.installMs.toFixed(2)),
        warm_install_ms: Number(warm.installMs.toFixed(2)),
        install_total_ms: Number((cold.installMs + warm.installMs).toFixed(2)),
        http_requests_cold: cold.httpRequests,
        http_requests_warm: warm.httpRequests,
        bytes_served_cold: cold.bytesServed,
        bytes_served_warm: warm.bytesServed,
        cache_roundtrip_ms: Number(cacheValidateMs.toFixed(2)),
      });
      await context.close();
    }
  } finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
  }

  const distBytes = await measureDistBytes();
  const report = {
    schemaVersion: 1,
    cache_backend: opts.cacheBackend,
    config: {
      cache_backend: opts.cacheBackend,
      latency_ms: opts.latencyMs,
      trials: opts.trials,
      locked_entries: fixture.lockedEntries,
      unique_tarballs: fixture.uniqueTarballs,
      expected_files: fixture.expectedFiles.size,
      expected_bins: fixture.expectedBins.length,
      unique_compressed_bytes: fixture.totalCompressedBytes,
    },
    primary_metric: 'install_total_ms',
    install_total_ms: Number(median(trials.map((t) => t.install_total_ms)).toFixed(2)),
    cold_install_ms: Number(median(trials.map((t) => t.cold_install_ms)).toFixed(2)),
    warm_install_ms: Number(median(trials.map((t) => t.warm_install_ms)).toFixed(2)),
    cold_boot_ms: Number(median(trials.map((t) => t.cold_boot_ms)).toFixed(2)),
    cache_roundtrip_ms: Number(median(trials.map((t) => t.cache_roundtrip_ms)).toFixed(2)),
    http_requests_cold: trials[0].http_requests_cold,
    http_requests_warm: trials[0].http_requests_warm,
    bytes_served_cold: trials[0].bytes_served_cold,
    bytes_served_warm: trials[0].bytes_served_warm,
    trials,
    dist_bytes: distBytes,
  };

  if (opts.jsonOut) {
    await writeFile(opts.jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
}

await main();
