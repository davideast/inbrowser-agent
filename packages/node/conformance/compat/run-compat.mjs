import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKLOADS } from './workloads.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = process.env.INBROWSER_NODE_PKG || path.resolve(scriptDir, '../..');
const require = createRequire(path.join(pkgRoot, 'package.json'));
const { chromium } = require('@playwright/test');

const REGISTRY = 'https://registry.npmjs.org';

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT) || 4696,
    timeoutMs: Number(process.env.COMPAT_TIMEOUT_MS) || 45_000,
    cacheDir:
      process.env.INBROWSER_COMPAT_CACHE || path.join(os.homedir(), '.cache', 'inbrowser-compat'),
    cacheBackend: 'indexeddb',
    live: false,
    filter: null,
    jsonOut: null,
    baseline: path.join(scriptDir, 'baseline-v1.json'),
    updateBaseline: false,
    strictNoRegress: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a === '--cache-dir' && argv[i + 1]) opts.cacheDir = path.resolve(argv[++i]);
    else if (a === '--cache-backend' && argv[i + 1]) opts.cacheBackend = argv[++i];
    else if (a === '--live') opts.live = true;
    else if (a === '--filter' && argv[i + 1]) opts.filter = new RegExp(argv[++i]);
    else if (a === '--json-out' && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
    else if (a === '--baseline' && argv[i + 1]) opts.baseline = path.resolve(argv[++i]);
    else if (a === '--update-baseline') opts.updateBaseline = true;
    else if (a === '--strict-no-regress') opts.strictNoRegress = true;
    else if (a === '--verbose') opts.verbose = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node run-compat.mjs [--port N] [--timeout-ms N] [--cache-dir DIR] ' +
          '[--cache-backend indexeddb|opfs|auto] [--live] [--filter RE] ' +
          '[--json-out FILE] [--update-baseline] [--strict-no-regress] [--verbose]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown arg: ${a}`);
    }
  }
  return opts;
}

async function waitForServer(url, deadlineMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    try {
      const r = await fetch(url);
      if (r.ok) {
        await r.arrayBuffer();
        return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server at ${url} did not become ready`);
}

function ensureLockfile(workload, cacheDir) {
  const manifest = {
    name: `compat-${workload.id}`,
    version: '1.0.0',
    private: true,
    ...(workload.type ? { type: workload.type } : {}),
    dependencies: workload.dependencies,
    ...(workload.overrides ? { overrides: workload.overrides } : {}),
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const key = createHash('sha256').update(manifestText).digest('hex').slice(0, 16);
  const dir = path.join(cacheDir, 'locks', `${workload.id}-${key}`);
  const lockPath = path.join(dir, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), manifestText);
    execFileSync(
      'npm',
      [
        'install',
        '--package-lock-only',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--lockfile-version=3',
        `--registry=${REGISTRY}/`,
      ],
      { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    );
  }
  const lockText = fs.readFileSync(lockPath, 'utf8');
  const parsed = JSON.parse(lockText);
  const pkgCount = Math.max(0, Object.keys(parsed.packages || {}).length - 1);
  return { manifestText, lockText, pkgCount };
}

function createTarballFetcher(cacheDir) {
  const tarDir = path.join(cacheDir, 'tarballs');
  fs.mkdirSync(tarDir, { recursive: true });
  const inflight = new Map();

  return async function fetchCached(url) {
    const hash = createHash('sha256').update(url).digest('hex');
    const file = path.join(tarDir, `${hash}.tgz`);
    if (fs.existsSync(file)) {
      return { status: 200, body: await fs.promises.readFile(file), cached: true };
    }
    let p = inflight.get(url);
    if (!p) {
      p = (async () => {
        const res = await fetch(url);
        if (!res.ok) {
          return { status: res.status, body: Buffer.from(await res.text()), cached: false };
        }
        const buf = Buffer.from(await res.arrayBuffer());
        const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
        await fs.promises.writeFile(tmp, buf);
        await fs.promises.rename(tmp, file);
        return { status: 200, body: buf, cached: false };
      })().finally(() => inflight.delete(url));
      inflight.set(url, p);
    }
    return p;
  };
}

async function runOne(browser, baseUrl, workload, opts, fetchCached) {
  const t0 = Date.now();
  let lock;
  try {
    lock = ensureLockfile(workload, opts.cacheDir);
  } catch (err) {
    const msg = err?.stderr ? String(err.stderr).trim() : String(err?.message || err);
    return {
      id: workload.id,
      tier: workload.tier,
      status: 'fail',
      phase: 'lock',
      error: msg.slice(0, 500),
      elapsedMs: Date.now() - t0,
    };
  }

  const mountFiles = {
    '/app/package.json': lock.manifestText,
    '/app/package-lock.json': lock.lockText,
  };
  for (const [rel, content] of Object.entries(workload.files)) {
    mountFiles[`/app/${rel}`] = content;
  }

  const timeoutMs = workload.timeoutMs || opts.timeoutMs;
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  let crashed = false;
  page.on('crash', () => {
    crashed = true;
  });

  if (!opts.live) {
    await page.route(`${REGISTRY}/**`, async (route) => {
      try {
        const res = await fetchCached(route.request().url());
        await route.fulfill({
          status: res.status,
          headers: {
            'content-type': 'application/octet-stream',
            'access-control-allow-origin': '*',
            'cross-origin-resource-policy': 'cross-origin',
          },
          body: res.body,
        });
      } catch (err) {
        await route.abort('failed').catch(() => {});
        if (opts.verbose) console.error(`  [route err] ${workload.id}: ${err}`);
      }
    });
  }

  let timer;
  try {
    await page.goto('/');
    const evalPromise = page.evaluate(
      async ({ wl, files, cacheBackend, deadlineMs }) => {
        const { BrowserContainer } = await import('/runtime.js');
        const fmtErr = (e) => {
          if (!e || typeof e !== 'object') return { code: null, message: String(e) };
          return {
            code: typeof e.code === 'string' ? e.code : null,
            kind: typeof e.kind === 'string' ? e.kind : null,
            message: String(e.message || e),
          };
        };

        const container = await BrowserContainer.boot({ packageCacheBackend: cacheBackend });
        let defaultInstallError = null;
        let usedOmitOptional = false;
        let installMs = 0;
        let runMs = 0;
        try {
          await container.mount(files);
          const ti0 = performance.now();
          try {
            await container.install({ cwd: '/app', omitOptional: false });
          } catch (err) {
            defaultInstallError = fmtErr(err);
            // Retry with omitOptional: true when default fails with ENOSYS so we
            // separate optional platform/native deps from core install failures.
            if (defaultInstallError.code === 'ENOSYS') {
              try {
                await container.install({ cwd: '/app', omitOptional: true });
                usedOmitOptional = true;
              } catch (err2) {
                const e2 = fmtErr(err2);
                return {
                  status: 'fail',
                  phase: 'install',
                  code: e2.code,
                  error: e2.message,
                  defaultInstallError,
                  usedOmitOptional: true,
                  installMs: Math.round(performance.now() - ti0),
                };
              }
            } else {
              return {
                status: 'fail',
                phase: 'install',
                code: defaultInstallError.code,
                error: defaultInstallError.message,
                installMs: Math.round(performance.now() - ti0),
              };
            }
          }
          installMs = Math.round(performance.now() - ti0);

          const tr0 = performance.now();
          const argv = [`/app/${wl.entry}`, ...(wl.args || [])];
          const proc = await container.spawn('node', argv, { cwd: '/app' });

          if (wl.preview) {
            const { port, kind } = wl.preview;
            let exitedEarly = false;
            let exitCode = null;
            const exitWatch = proc.exit.then((c) => {
              exitedEarly = true;
              exitCode = c;
              return { early: true, code: c };
            });
            try {
              const previewRes = await Promise.race([
                container
                  .preview(port, kind === 'ws' ? { webSocket: true } : undefined)
                  .then((url) => ({ early: false, url })),
                exitWatch,
              ]);
              if (previewRes.early) {
                return {
                  status: 'fail',
                  phase: 'spawn',
                  exitCode,
                  error: (proc.stderrText || proc.stdoutText || 'exited before listen').slice(
                    0,
                    600,
                  ),
                  installMs,
                  runMs: Math.round(performance.now() - tr0),
                  usedOmitOptional,
                  defaultInstallError,
                };
              }
              const previewUrl = previewRes.url.replace(/\/$/, '');
              if (kind === 'http') {
                const r1 = await fetch(`${previewUrl}/`);
                const t1 = await r1.text();
                let j1;
                try {
                  j1 = JSON.parse(t1);
                } catch {
                  throw new Error(
                    `GET / -> ${r1.status} non-JSON body=${JSON.stringify(t1.slice(0, 200))}`,
                  );
                }
                if (r1.status !== 200 || j1.ok !== true) {
                  throw new Error(`GET / -> ${r1.status} ${t1.slice(0, 200)}`);
                }
                const r2 = await fetch(`${previewUrl}/echo`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ n: 42, msg: 'hi' }),
                });
                const t2 = await r2.text();
                let j2;
                try {
                  j2 = JSON.parse(t2);
                } catch {
                  throw new Error(
                    `POST /echo -> ${r2.status} non-JSON body=${JSON.stringify(t2.slice(0, 200))}`,
                  );
                }
                if (r2.status !== 201 || j2?.echo?.n !== 42) {
                  throw new Error(`POST /echo -> ${r2.status} ${t2.slice(0, 200)}`);
                }
                const r3 = await fetch(`${previewUrl}/does-not-exist`);
                if (r3.status !== 404) {
                  throw new Error(`GET /does-not-exist -> ${r3.status}`);
                }
              } else if (kind === 'ws') {
                const frame = document.createElement('iframe');
                frame.src = `${previewUrl}/`;
                document.body.append(frame);
                try {
                  const wsVal = await new Promise((resolve, reject) => {
                    const end = Date.now() + Math.min(10_000, deadlineMs);
                    const poll = () => {
                      const v = frame.contentDocument?.body?.dataset.ws;
                      if (v) return resolve(v);
                      if (Date.now() > end) return reject(new Error('WebSocket echo timeout'));
                      setTimeout(poll, 25);
                    };
                    poll();
                  });
                  if (wsVal !== 'pong:ping-ws') {
                    throw new Error(`WebSocket echo mismatch: ${wsVal}`);
                  }
                } finally {
                  frame.remove();
                }
              } else if (kind === 'vite-dev') {
                const rHtml = await fetch(`${previewUrl}/`);
                const html = await rHtml.text();
                if (
                  rHtml.status !== 200 ||
                  !html.includes('/@vite/client') ||
                  !html.includes('/src/main.ts')
                ) {
                  throw new Error(`GET / -> ${rHtml.status} ${html.slice(0, 240)}`);
                }
                const rMain = await fetch(`${previewUrl}/src/main.ts`);
                const mainJs = await rMain.text();
                if (
                  rMain.status !== 200 ||
                  !mainJs.includes('add(20, 22)') ||
                  mainJs.includes(': number')
                ) {
                  throw new Error(`GET /src/main.ts -> ${rMain.status} ${mainJs.slice(0, 240)}`);
                }
                const rMath = await fetch(`${previewUrl}/src/math.ts`);
                const mathJs = await rMath.text();
                if (
                  rMath.status !== 200 ||
                  !mathJs.includes('function add') ||
                  mathJs.includes(': number')
                ) {
                  throw new Error(`GET /src/math.ts -> ${rMath.status} ${mathJs.slice(0, 240)}`);
                }
              }
              try {
                await container.unpreview(port);
              } catch {
                // ignore teardown/unpreview race
              }
              if (!exitedEarly) {
                proc.kill();
                await proc.exit.catch(() => {});
                exitedEarly = true;
              }
              if (wl.testEntry) {
                const testProc = await container.spawn('node', [`/app/${wl.testEntry}`], {
                  cwd: '/app',
                });
                const testCode = await testProc.exit;
                const testOk = testCode === 0 && testProc.stdoutText.includes('COMPAT_OK');
                if (!testOk) {
                  return {
                    status: 'fail',
                    phase: 'test',
                    exitCode: testCode,
                    error: (testProc.stderrText || testProc.stdoutText || `exit=${testCode}`)
                      .trim()
                      .slice(0, 600),
                    installMs,
                    runMs: Math.round(performance.now() - tr0),
                    usedOmitOptional,
                    defaultInstallError,
                  };
                }
              }
              runMs = Math.round(performance.now() - tr0);
              return {
                status: 'ok',
                installMs,
                runMs,
                usedOmitOptional,
                defaultInstallError,
              };
            } catch (err) {
              const fe = fmtErr(err);
              return {
                status: 'fail',
                phase: 'preview',
                code: fe.code,
                error: `${fe.message}${proc.stderrText ? ` | stderr: ${proc.stderrText.slice(0, 400)}` : ''}`,
                installMs,
                runMs: Math.round(performance.now() - tr0),
                usedOmitOptional,
                defaultInstallError,
              };
            } finally {
              if (!exitedEarly) {
                proc.kill();
                await proc.exit.catch(() => {});
              }
            }
          }

          const code = await proc.exit;
          runMs = Math.round(performance.now() - tr0);
          const ok = code === 0 && proc.stdoutText.includes('COMPAT_OK');
          if (!ok) {
            return {
              status: 'fail',
              phase: 'spawn',
              exitCode: code,
              error: (proc.stderrText || proc.stdoutText || `exit=${code}`).trim().slice(0, 600),
              installMs,
              runMs,
              usedOmitOptional,
              defaultInstallError,
            };
          }
          return {
            status: 'ok',
            installMs,
            runMs,
            usedOmitOptional,
            defaultInstallError,
          };
        } finally {
          await container.teardown().catch(() => {});
        }
      },
      { wl: workload, files: mountFiles, cacheBackend: opts.cacheBackend, deadlineMs: timeoutMs },
    );

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`TIMEOUT after ${timeoutMs}ms`)), timeoutMs);
    });
    const res = await Promise.race([evalPromise, timeoutPromise]);
    return {
      id: workload.id,
      tier: workload.tier,
      lockedPackages: lock.pkgCount,
      ...res,
      elapsedMs: Date.now() - t0,
    };
  } catch (err) {
    const msg = String(err?.message || err);
    return {
      id: workload.id,
      tier: workload.tier,
      lockedPackages: lock.pkgCount,
      status: crashed ? 'crash' : msg.startsWith('TIMEOUT') ? 'timeout' : 'fail',
      phase: crashed ? 'crash' : msg.startsWith('TIMEOUT') ? 'timeout' : 'host',
      error: msg.slice(0, 500),
      elapsedMs: Date.now() - t0,
    };
  } finally {
    clearTimeout(timer);
    await context.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const distRuntime = path.join(pkgRoot, 'dist', 'runtime.js');
  if (!fs.existsSync(distRuntime)) {
    throw new Error(`${distRuntime} missing. Build packages/node first.`);
  }
  const selected = WORKLOADS.filter((w) => !opts.filter || opts.filter.test(w.id));
  if (selected.length === 0) {
    throw new Error('No workloads matched --filter');
  }

  const baseUrl = `http://127.0.0.1:${opts.port}`;
  const srv = spawn(process.execPath, [path.join(pkgRoot, 'scripts', 'serve-e2e.mjs')], {
    cwd: pkgRoot,
    env: {
      ...process.env,
      PORT: String(opts.port),
      PREVIEW_PORT: String(opts.port + 1),
      SANDBOX_PORT: String(opts.port + 2),
    },
    stdio: 'ignore',
  });
  const onSig = () => {
    srv.kill('SIGKILL');
    process.exit(130);
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  const fetchCached = createTarballFetcher(opts.cacheDir);
  const results = [];
  let browser;
  const t0 = Date.now();
  try {
    await waitForServer(`${baseUrl}/`);
    browser = await chromium.launch({ headless: true });
    for (const wl of selected) {
      const r = await runOne(browser, baseUrl, wl, opts, fetchCached);
      results.push(r);
      const tag =
        r.status === 'ok'
          ? r.usedOmitOptional
            ? 'ok (omitOptional)'
            : 'ok'
          : `${r.status}:${r.phase}${r.code ? `(${r.code})` : ''}`;
      const detail =
        r.status === 'ok'
          ? `pkgs=${r.lockedPackages} install=${r.installMs}ms run=${r.runMs}ms`
          : (r.error || '').replace(/\s+/g, ' ').slice(0, 160);
      console.error(`  [${r.tier}] ${r.id.padEnd(14)} ${tag.padEnd(24)} ${detail}`);
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.kill('SIGKILL');
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }

  const core = results.filter((r) => r.tier === 'core');
  const stretch = results.filter((r) => r.tier === 'stretch');
  const passing = results.filter((r) => r.status === 'ok').map((r) => r.id);

  const regressions = [];
  const newlyPassing = [];
  if (!opts.updateBaseline && fs.existsSync(opts.baseline)) {
    const prev = JSON.parse(fs.readFileSync(opts.baseline, 'utf8'));
    const prevOk = new Set(prev.passing || []);
    for (const r of results) {
      if (prevOk.has(r.id) && r.status !== 'ok') regressions.push(r.id);
      if (!prevOk.has(r.id) && r.status === 'ok') newlyPassing.push(r.id);
    }
  }

  const summary = {
    schemaVersion: 1,
    mode: opts.live ? 'live' : 'cached-registry',
    cacheBackend: opts.cacheBackend,
    filtered: opts.filter ? opts.filter.source : null,
    total: results.length,
    ok: passing.length,
    coreTotal: core.length,
    coreOk: core.filter((r) => r.status === 'ok').length,
    stretchTotal: stretch.length,
    stretchOk: stretch.filter((r) => r.status === 'ok').length,
    regressions,
    newlyPassing,
    elapsedMs: Date.now() - t0,
    results,
  };

  if (opts.jsonOut) {
    fs.writeFileSync(opts.jsonOut, `${JSON.stringify(summary, null, 2)}\n`);
  }
  if (opts.updateBaseline) {
    if (opts.filter) throw new Error('--update-baseline requires an unfiltered run');
    const base = {
      schemaVersion: 1,
      total: results.length,
      ok: passing.length,
      coreTotal: summary.coreTotal,
      coreOk: summary.coreOk,
      passing,
      omitOptional: results.filter((r) => r.status === 'ok' && r.usedOmitOptional).map((r) => r.id),
    };
    fs.writeFileSync(opts.baseline, `${JSON.stringify(base, null, 2)}\n`);
    console.error(`Wrote baseline ${opts.baseline}`);
  }

  console.log(JSON.stringify(summary, null, 2));
  if (regressions.length > 0 && opts.strictNoRegress) {
    console.error(`REGRESSIONS vs baseline: ${regressions.join(', ')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
