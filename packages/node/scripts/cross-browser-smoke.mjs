import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { chromium, firefox, webkit } from '@playwright/test';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, '..');
const distDir = path.join(pkgRoot, 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};
const HOST_HTML =
  '<!doctype html><meta charset="utf-8"><title>@inbrowser/node cross-browser smoke</title><body></body>\n';

function buildTar(entries) {
  const blocks = [];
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

function makeFixture() {
  const tgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({
        name: 'smoke-pkg',
        version: '1.0.0',
      }),
      'package/index.js': 'module.exports = "smoke-pkg-ok";\n',
    }),
  );
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  const url = 'https://registry.npmjs.org/smoke-pkg/-/smoke-pkg-1.0.0.tgz';
  const manifest = JSON.stringify({
    name: 'smoke-app',
    version: '1.0.0',
    dependencies: { 'smoke-pkg': '1.0.0' },
  });
  const lock = JSON.stringify({
    name: 'smoke-app',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'smoke-app',
        version: '1.0.0',
        dependencies: { 'smoke-pkg': '1.0.0' },
      },
      'node_modules/smoke-pkg': {
        version: '1.0.0',
        resolved: url,
        integrity,
      },
    },
  });
  return { url, tgz, manifest, lock };
}

function startStaticServer(rootDir) {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(HOST_HTML);
        return;
      }
      const filename = path.resolve(rootDir, `.${pathname}`);
      if (!filename.startsWith(rootDir + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      const data = await readFile(filename);
      res.setHeader('Content-Type', MIME[path.extname(filename)] ?? 'application/octet-stream');
      res.end(data);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function parseArgs(argv) {
  let browsers = ['chromium', 'firefox', 'webkit'];
  let strict = false;
  let jsonOut = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--browsers' && argv[i + 1]) {
      browsers = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--json-out' && argv[i + 1]) {
      jsonOut = argv[++i];
    }
  }
  return { browsers, strict, jsonOut };
}

const LAUNCHERS = { chromium, firefox, webkit };

async function runBrowser(name, baseUrl, fixture) {
  const launcher = LAUNCHERS[name];
  if (!launcher) throw new Error(`Unknown browser: ${name}`);
  const row = {
    browser: name,
    version: 'n/a',
    launchOk: false,
    crossOriginIsolated: false,
    hasSharedArrayBuffer: false,
    hasOpfsCreateWritable: false,
    checks: {},
  };

  let browser;
  try {
    browser = await launcher.launch({ headless: true });
    row.launchOk = true;
    row.version = browser.version();
  } catch (err) {
    row.launchError = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return row;
  }

  try {
    const context = await browser.newContext({ baseURL: baseUrl });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    await context.route(fixture.url, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        body: fixture.tgz,
      });
    });
    // WebKit routes fetch() from Service-Worker-controlled pages past
    // Playwright's context.route, so stub the fixture URL in page fetch too.
    await page.addInitScript(
      ({ targetUrl, base64 }) => {
        const origFetch = globalThis.fetch.bind(globalThis);
        globalThis.fetch = async (input, init) => {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input && typeof input.url === 'string'
                  ? input.url
                  : '';
          if (url === targetUrl) {
            const bin = atob(base64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return new Response(bytes, {
              status: 200,
              headers: { 'content-type': 'application/octet-stream' },
            });
          }
          return origFetch(input, init);
        };
      },
      { targetUrl: fixture.url, base64: fixture.tgz.toString('base64') },
    );
    await page.goto('/');

    const result = await page.evaluate(
      async ({ manifest, lock }) => {
        const out = {
          crossOriginIsolated: globalThis.crossOriginIsolated === true,
          hasSharedArrayBuffer: typeof SharedArrayBuffer === 'function',
          hasOpfsCreateWritable: false,
          checks: {},
        };
        try {
          if (navigator.storage && typeof navigator.storage.getDirectory === 'function') {
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle('__probe__.bin', { create: true });
            out.hasOpfsCreateWritable = typeof handle.createWritable === 'function';
            await root.removeEntry('__probe__.bin').catch(() => {});
          }
        } catch {
          out.hasOpfsCreateWritable = false;
        }

        const runCheck = async (label, fn) => {
          const t0 = performance.now();
          try {
            const detail = await fn();
            out.checks[label] = {
              ok: true,
              ms: Number((performance.now() - t0).toFixed(1)),
              detail: detail ?? 'ok',
            };
          } catch (err) {
            out.checks[label] = {
              ok: false,
              ms: Number((performance.now() - t0).toFixed(1)),
              error: err instanceof Error ? err.message : String(err),
            };
          }
        };

        const withTimeout = (promise, ms, label) =>
          Promise.race([
            promise,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
            ),
          ]);

        let container = null;
        await runCheck('boot', async () => {
          const mod = await import('/runtime.js');
          container = await withTimeout(mod.BrowserContainer.boot(), 15_000, 'boot');
          return 'booted';
        });
        if (!container) {
          for (const step of [
            'fs',
            'spawn',
            'readline_dispose',
            'uncaught_error',
            'install_idb',
            'install_auto',
            'preview',
          ]) {
            out.checks[step] = { ok: false, ms: 0, error: 'skipped (boot failed)' };
          }
          return out;
        }

        try {
          await runCheck('fs', async () => {
            await container.mount({ '/app/hello.txt': 'hello-vfs' });
            const readBack = await container.fs.readFile('/app/hello.txt', 'utf8');
            if (readBack !== 'hello-vfs') throw new Error(`unexpected read: ${readBack}`);
            await container.fs.writeFile('/app/written.txt', 'ok');
            const names = await container.fs.readdir('/app');
            if (!names.includes('written.txt')) throw new Error('missing written.txt');
            await container.fs.rm('/app/written.txt');
            return 'mount/read/write/readdir/rm ok';
          });

          await runCheck('spawn', async () => {
            await container.mount({
              '/app/check.cjs':
                'const fs = require("node:fs"); console.log("NODE:" + fs.readFileSync("/app/hello.txt", "utf8"));\n',
            });
            const proc = await withTimeout(
              container.spawn('node', ['/app/check.cjs']),
              10_000,
              'spawn',
            );
            const code = await withTimeout(proc.exit, 10_000, 'spawn.exit');
            if (code !== 0) throw new Error(`exit=${code} stderr=${proc.stderrText}`);
            if (!proc.stdoutText.includes('NODE:hello-vfs')) {
              throw new Error(`unexpected stdout=${proc.stdoutText}`);
            }
            return proc.stdoutText.trim();
          });

          await runCheck('readline_dispose', async () => {
            await container.mount({
              '/app/readline-worker.mjs': [
                'import { PassThrough } from "node:stream";',
                'import { parentPort } from "node:worker_threads";',
                'const rl = await import("node:readline");',
                'const rlp = await import("node:readline/promises");',
                'const iface = rl.createInterface({ input: new PassThrough() });',
                'let closed = false;',
                'iface.once("close", () => { closed = true; });',
                'iface[Symbol.dispose]();',
                'parentPort.postMessage({',
                '  dispose: typeof Symbol.dispose,',
                '  asyncDispose: typeof Symbol.asyncDispose,',
                '  disposeDesc: Symbol.dispose?.description,',
                '  asyncDisposeDesc: Symbol.asyncDispose?.description,',
                '  rlDispose: typeof rl.Interface.prototype[Symbol.dispose],',
                '  rlpDispose: typeof rlp.Interface.prototype[Symbol.dispose],',
                '  closed,',
                '});',
                '',
              ].join('\n'),
              '/app/readline-child.mjs': [
                'const rl = await import("node:readline");',
                'const rlp = await import("node:readline/promises");',
                'console.log(JSON.stringify({',
                '  dispose: typeof Symbol.dispose,',
                '  asyncDispose: typeof Symbol.asyncDispose,',
                '  rlDispose: typeof rl.Interface.prototype[Symbol.dispose],',
                '  rlpDispose: typeof rlp.Interface.prototype[Symbol.dispose],',
                '}));',
                '',
              ].join('\n'),
              '/app/readline-dispose.mjs': [
                'import { spawn } from "node:child_process";',
                'import { PassThrough, Writable } from "node:stream";',
                'import { Worker } from "node:worker_threads";',
                'const check = (cond, msg) => { if (!cond) throw new Error(msg); };',
                'for (const [key, expected] of [["dispose", "Symbol.dispose"], ["asyncDispose", "Symbol.asyncDispose"]]) {',
                '  check(typeof Symbol[key] === "symbol", `Symbol.${key} missing`);',
                '  check(Symbol[key].description === expected, `Symbol.${key} description=${Symbol[key].description}`);',
                '  const desc = Object.getOwnPropertyDescriptor(Symbol, key);',
                '  check(desc && !desc.writable && !desc.enumerable && !desc.configurable, `Symbol.${key} descriptor mismatch`);',
                '}',
                'check(typeof Writable.prototype[Symbol.asyncDispose] === "function", "Writable asyncDispose missing");',
                'const rl = await import("node:readline");',
                'const rlp = await import("node:readline/promises");',
                'check(typeof rl.createInterface === "function", "readline.createInterface missing");',
                'check(typeof rlp.createInterface === "function", "readline/promises.createInterface missing");',
                'check(typeof rl.Interface.prototype[Symbol.dispose] === "function", "readline dispose missing");',
                'check(rl.Interface.prototype[Symbol.dispose].name === "[Symbol.dispose]", "readline dispose name mismatch");',
                'check(typeof rlp.Interface.prototype[Symbol.dispose] === "function", "readline/promises dispose missing");',
                'check(rlp.Interface.prototype[Symbol.dispose].name === "[Symbol.dispose]", "readline/promises dispose name mismatch");',
                'for (const mod of [rl, rlp]) {',
                '  const iface = mod.createInterface({ input: new PassThrough() });',
                '  let closed = false;',
                '  iface.once("close", () => { closed = true; });',
                '  iface[Symbol.dispose]();',
                '  check(closed, "readline interface did not close on dispose");',
                '}',
                'const workerRes = await new Promise((resolve, reject) => {',
                '  const w = new Worker("/app/readline-worker.mjs");',
                '  let msg = null;',
                '  w.once("message", (v) => { msg = v; });',
                '  w.once("error", reject);',
                '  w.once("exit", (code) => code === 0 ? resolve(msg) : reject(new Error(`worker exit=${code}`)));',
                '});',
                'check(workerRes && workerRes.dispose === "symbol" && workerRes.asyncDispose === "symbol", `worker symbols=${JSON.stringify(workerRes)}`);',
                'check(workerRes.disposeDesc === "Symbol.dispose" && workerRes.asyncDisposeDesc === "Symbol.asyncDispose", `worker desc=${JSON.stringify(workerRes)}`);',
                'check(workerRes.rlDispose === "function" && workerRes.rlpDispose === "function" && workerRes.closed === true, `worker rl=${JSON.stringify(workerRes)}`);',
                'const childRes = await new Promise((resolve, reject) => {',
                '  const cp = spawn(process.execPath, ["/app/readline-child.mjs"]);',
                '  let stdout = "";',
                '  let stderr = "";',
                '  cp.stdout.on("data", (c) => { stdout += String(c); });',
                '  cp.stderr.on("data", (c) => { stderr += String(c); });',
                '  cp.once("error", reject);',
                '  cp.once("close", (code) => code === 0 ? resolve(JSON.parse(stdout.trim())) : reject(new Error(`child exit=${code} stderr=${stderr}`)));',
                '});',
                'check(childRes.dispose === "symbol" && childRes.asyncDispose === "symbol", `child symbols=${JSON.stringify(childRes)}`);',
                'check(childRes.rlDispose === "function" && childRes.rlpDispose === "function", `child rl=${JSON.stringify(childRes)}`);',
                'console.log("READLINE_DISPOSE_OK");',
                '',
              ].join('\n'),
            });
            const proc = await withTimeout(
              container.spawn('node', ['/app/readline-dispose.mjs']),
              10_000,
              'readline_dispose',
            );
            const code = await withTimeout(proc.exit, 15_000, 'readline_dispose.exit');
            if (code !== 0 || !proc.stdoutText.includes('READLINE_DISPOSE_OK')) {
              throw new Error(`exit=${code} out=${proc.stdoutText} err=${proc.stderrText}`);
            }
            return 'main+worker+child ok';
          });

          await runCheck('uncaught_error', async () => {
            await container.mount({
              '/app/uncaught.cjs': 'throw new Error("x");\n',
              '/app/unhandled.cjs': 'Promise.reject(new Error("reject-x"));\n',
            });
            const assertSingleHeader = async (file, header) => {
              const proc = await withTimeout(
                container.spawn('node', [file]),
                10_000,
                `uncaught_error(${file})`,
              );
              const code = await withTimeout(proc.exit, 10_000, `uncaught_error(${file}).exit`);
              const stderr = proc.stderrText;
              if (code !== 1) {
                throw new Error(`${file}: expected exit=1, got ${code} stderr=${stderr}`);
              }
              if (stderr !== header && !stderr.startsWith(`${header}\n`)) {
                throw new Error(
                  `${file}: missing leading "${header}" in stderr=${JSON.stringify(stderr)}`,
                );
              }
              const count = stderr.split(header).length - 1;
              if (count !== 1) {
                throw new Error(
                  `${file}: expected 1 "${header}", got ${count} in stderr=${JSON.stringify(stderr)}`,
                );
              }
            };
            await assertSingleHeader('/app/uncaught.cjs', 'Error: x');
            await assertSingleHeader('/app/unhandled.cjs', 'Error: reject-x');
            return 'uncaught+unhandled header ok';
          });

          await runCheck('install_idb', async () => {
            await container.mount({
              '/app/package.json': manifest,
              '/app/package-lock.json': lock,
            });
            await withTimeout(
              container.install({ cwd: '/app', cacheBackend: 'indexeddb' }),
              15_000,
              'install_idb',
            );
            const proc = await container.spawn(
              'node',
              ['-e', 'console.log(require("smoke-pkg"))'],
              { cwd: '/app' },
            );
            const code = await withTimeout(proc.exit, 10_000, 'install_idb.exit');
            if (code !== 0 || !proc.stdoutText.includes('smoke-pkg-ok')) {
              throw new Error(`exit=${code} out=${proc.stdoutText} err=${proc.stderrText}`);
            }
            return 'installed+required';
          });

          await runCheck('install_auto', async () => {
            await withTimeout(
              container.install({ cwd: '/app', cacheBackend: 'auto' }),
              15_000,
              'install_auto',
            );
            return 'warm-auto ok';
          });

          await runCheck('preview', async () => {
            await container.mount({
              '/app/server.cjs': [
                'const http = require("node:http");',
                'const s = http.createServer((_q, r) => {',
                '  r.writeHead(200, { "content-type": "application/json" });',
                '  r.end(JSON.stringify({ ok: true }));',
                '});',
                's.listen(3100, "127.0.0.1", () => console.log("READY"));',
              ].join('\n'),
            });
            const srv = await container.spawn('node', ['/app/server.cjs']);
            try {
              const url = await withTimeout(container.preview(3100), 10_000, 'preview');
              const resp = await withTimeout(fetch(url), 10_000, 'preview.fetch');
              if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
              const body = await resp.json();
              if (!body || body.ok !== true)
                throw new Error(`unexpected body ${JSON.stringify(body)}`);
              container.unpreview(3100);
              return `HTTP ${resp.status}`;
            } finally {
              await srv.kill().catch(() => {});
              await withTimeout(srv.exit, 5_000, 'preview.kill').catch(() => {});
            }
          });
        } finally {
          await withTimeout(container.teardown(), 5_000, 'teardown').catch(() => {});
        }
        return out;
      },
      { manifest: fixture.manifest, lock: fixture.lock },
    );

    Object.assign(row, result);
    await context.close();
  } catch (err) {
    row.runtimeError = err instanceof Error ? err.message : String(err);
  } finally {
    await browser.close();
  }
  return row;
}

async function main() {
  if (!existsSync(path.join(distDir, 'runtime.js'))) {
    throw new Error(`${distDir}/runtime.js missing. Build packages/node first.`);
  }
  const { browsers, strict, jsonOut } = parseArgs(process.argv.slice(2));
  const fixture = makeFixture();
  const server = await startStaticServer(distDir);
  const rows = [];
  try {
    for (const name of browsers) {
      rows.push(await runBrowser(name, server.url, fixture));
    }
  } finally {
    await server.close();
  }
  const report = JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2);
  if (jsonOut) {
    await writeFile(path.resolve(jsonOut), `${report}\n`, 'utf8');
  }
  console.log(report);
  if (strict) {
    const failures = [];
    for (const row of rows) {
      if (!row.launchOk) {
        failures.push(`${row.browser}: launch failed (${row.launchError ?? 'unknown'})`);
        continue;
      }
      if (row.runtimeError) {
        failures.push(`${row.browser}: runtime error (${row.runtimeError})`);
        continue;
      }
      for (const [name, check] of Object.entries(row.checks)) {
        if (!check.ok) failures.push(`${row.browser}.${name}: ${check.error ?? 'failed'}`);
      }
    }
    if (failures.length > 0) {
      console.error(`Cross-browser smoke failed:\n- ${failures.join('\n- ')}`);
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
