import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UPSTREAM_VERSION, ensureUpstream } from './fetch-upstream.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = process.env.INBROWSER_NODE_PKG || path.resolve(scriptDir, '../..');
const require = createRequire(path.join(pkgRoot, 'package.json'));
const { chromium, firefox } = require('@playwright/test');
const distContextWasmPath = path.join(pkgRoot, 'dist/context-esbuild.wasm');
const externalContextWasmPath = '/__conformance__/context-esbuild.wasm';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT) || 4690,
    workers: Number(process.env.UPSTREAM_WORKERS) || 4,
    timeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS) || 8_000,
    timeoutExplicit: Boolean(process.env.UPSTREAM_TIMEOUT_MS),
    browser: 'chromium',
    bootOptions: null,
    filter: null,
    jsonOut: null,
    baseline: path.join(scriptDir, 'baseline-v1.json'),
    suite: path.join(scriptDir, 'suite-v1.json'),
    updateBaseline: false,
    strictNoRegress: false,
    verbose: false,
    recycleEvery: 80,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--workers' && argv[i + 1]) opts.workers = Number(argv[++i]);
    else if (a === '--timeout-ms' && argv[i + 1]) {
      opts.timeoutMs = Number(argv[++i]);
      opts.timeoutExplicit = true;
    } else if (a === '--browser' && argv[i + 1]) {
      const b = argv[++i];
      if (b !== 'chromium' && b !== 'firefox') throw new Error(`Unsupported --browser: ${b}`);
      opts.browser = b;
    } else if (a === '--boot-options' && argv[i + 1]) {
      const parsed = JSON.parse(argv[++i]);
      if (!isPlainObject(parsed)) throw new Error('--boot-options must be a JSON object');
      opts.bootOptions = parsed;
    } else if (a === '--filter' && argv[i + 1]) opts.filter = new RegExp(argv[++i]);
    else if (a === '--json-out' && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
    else if (a === '--baseline' && argv[i + 1]) opts.baseline = path.resolve(argv[++i]);
    else if (a === '--suite' && argv[i + 1]) opts.suite = path.resolve(argv[++i]);
    else if (a === '--update-baseline') opts.updateBaseline = true;
    else if (a === '--strict-no-regress') opts.strictNoRegress = true;
    else if (a === '--verbose') opts.verbose = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node run-upstream.mjs [--port N] [--workers N] [--timeout-ms N] ' +
          '[--suite FILE] [--baseline FILE] [--boot-options JSON] [--browser chromium|firefox] ' +
          '[--filter RE] [--json-out FILE] [--update-baseline] [--strict-no-regress] [--verbose]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown arg: ${a}`);
    }
  }
  return opts;
}

const SUITE_ENTRY_RE = /^(?:(?:parallel|async-hooks)\/)?test-[\w.-]+\.js$/;

function loadSuite(suitePath) {
  const raw = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
  let names;
  let bootOptions = {};
  let timeoutMs = null;
  if (Array.isArray(raw)) {
    names = raw;
  } else if (isPlainObject(raw) && Array.isArray(raw.tests)) {
    names = raw.tests;
    if (raw.bootOptions !== undefined) {
      if (!isPlainObject(raw.bootOptions)) {
        throw new Error(`Invalid bootOptions in suite file ${suitePath}`);
      }
      bootOptions = raw.bootOptions;
    }
    if (raw.timeoutMs !== undefined) {
      if (!Number.isInteger(raw.timeoutMs) || raw.timeoutMs <= 0) {
        throw new Error(`Invalid timeoutMs in suite file ${suitePath}`);
      }
      timeoutMs = raw.timeoutMs;
    }
  } else {
    throw new Error(`Invalid suite file ${suitePath}`);
  }
  if (names.some((n) => typeof n !== 'string' || !SUITE_ENTRY_RE.test(n))) {
    throw new Error(`Invalid suite file ${suitePath}`);
  }
  return { names, bootOptions, timeoutMs };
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

// Adapter prelude injected before upstream test/common/index.js in the guest:
// stub umask (read-only 0o022), wire _rawDebug for mustCall diagnostics, and
// report linux/x64/icu/openssl presence so POSIX and crypto code paths run
// instead of false-skipping. This ONLY affects the upstream-adapter harness;
// production process.platform/arch and feature honesty are unchanged and still
// gated by `run-diff.mjs --strict`.
const COMMON_PRELUDE = `'use strict';
globalThis.process.umask = () => 0o022;
globalThis.process._rawDebug ??= (...a) => console.error(...a);
try {
  Object.defineProperty(globalThis.process, 'config', {
    configurable: true,
    enumerable: true,
    value: {
      target_defaults: {},
      variables: {
        ...globalThis.process.config?.variables,
        v8_enable_i18n_support: 1,
        icu_small: false,
        host_arch: 'x64',
        target_arch: 'x64',
        node_shared: false, node_use_amaro: true,
      },
    },
  });
} catch {}
globalThis.process.versions.openssl ??= '3.5.0+inbrowser';
globalThis.process.versions.icu ??= '76.1';
globalThis.process.versions.amaro ??= '1.1.0';
globalThis.process.platform = 'linux';
globalThis.process.arch = 'x64';
`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(path.join(pkgRoot, 'dist/runtime.js'))) {
    throw new Error('dist/runtime.js missing. Run `bun run --cwd packages/node build` first.');
  }
  const suite = loadSuite(opts.suite);
  const suiteNames = suite.names;
  if (!opts.timeoutExplicit && suite.timeoutMs !== null) {
    opts.timeoutMs = suite.timeoutMs;
  }
  const configuredBootOptions = { ...suite.bootOptions, ...(opts.bootOptions ?? {}) };
  const hasCustomBoot = Object.keys(configuredBootOptions).length > 0;
  const needsAsyncHooks = suiteNames.some((n) => n.startsWith('async-hooks/'));
  const needsExternalWasm =
    configuredBootOptions.asyncContext === 'experimental' &&
    !configuredBootOptions.contextCompilerWasmURL &&
    !fs.existsSync(distContextWasmPath);
  const contextWasmBytes = needsExternalWasm
    ? fs.readFileSync(require.resolve('esbuild-wasm/esbuild.wasm'))
    : null;
  const runtimeBootOptions = needsExternalWasm
    ? { ...configuredBootOptions, contextCompilerWasmURL: externalContextWasmPath }
    : configuredBootOptions;

  const tree = await ensureUpstream({ includeAsyncHooks: needsAsyncHooks });
  const base = path.join(tree, 'test');

  const baseFiles = { '/tmp/.keep': '', '/dev/.keep': '' };
  for (const ent of fs.readdirSync(path.join(base, 'common'), { withFileTypes: true })) {
    if (ent.isFile() && /\.(m?js|json)$/.test(ent.name)) {
      baseFiles[`/work/test/common/${ent.name}`] = fs.readFileSync(
        path.join(base, 'common', ent.name),
        'utf8',
      );
    }
  }
  baseFiles['/work/test/common/index.js'] =
    COMMON_PRELUDE + baseFiles['/work/test/common/index.js'];
  baseFiles['/work/test/sqlite/next-db.js'] = fs.readFileSync(
    path.join(base, 'sqlite', 'next-db.js'),
    'utf8',
  );
  if (needsAsyncHooks) {
    for (const ent of fs.readdirSync(path.join(base, 'async-hooks'), { withFileTypes: true })) {
      if (ent.isFile() && !ent.name.startsWith('test-') && /\.(m?js|json)$/.test(ent.name)) {
        baseFiles[`/work/test/async-hooks/${ent.name}`] = fs.readFileSync(
          path.join(base, 'async-hooks', ent.name),
          'utf8',
        );
      }
    }
  }

  const tests = [];
  for (const name of suiteNames) {
    if (opts.filter && !opts.filter.test(name)) continue;
    const rel = name.includes('/') ? name : `parallel/${name}`;
    tests.push([name, rel, fs.readFileSync(path.join(base, rel), 'utf8')]);
  }
  const bootTag = hasCustomBoot ? `, boot=${JSON.stringify(configuredBootOptions)}` : '';
  console.error(
    `Running ${tests.length}/${suiteNames.length} upstream ${UPSTREAM_VERSION} tests ` +
      `(browser=${opts.browser}, workers=${opts.workers}, timeout=${opts.timeoutMs}ms, port=${opts.port}${bootTag})`,
  );

  const baseUrl = `http://127.0.0.1:${opts.port}`;
  const srv = spawn(process.execPath, [path.join(pkgRoot, 'scripts/serve-e2e.mjs')], {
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
    try {
      srv.kill('SIGKILL');
    } catch {}
    process.exit(130);
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  const results = Object.create(null);
  const details = Object.create(null);
  let idx = 0;
  let done = 0;
  const counts = { ok: 0, skip: 0, fail: 0, timeout: 0, crash: 0 };
  const t0 = Date.now();
  const hardMs = opts.timeoutMs + 8_000;

  async function worker() {
    let browser;
    let page;
    let crashed = false;
    let crashReject = null;
    let uses = 0;
    async function recycle() {
      if (browser) await browser.close().catch(() => {});
      crashed = false;
      crashReject = null;
      const launcher = opts.browser === 'firefox' ? firefox : chromium;
      browser = await launcher.launch({ headless: true });
      const ctx = await browser.newContext();
      if (contextWasmBytes) {
        await ctx.route(`**${externalContextWasmPath}`, async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/wasm',
            headers: { 'Cross-Origin-Resource-Policy': 'same-origin' },
            body: contextWasmBytes,
          });
        });
      }
      page = await ctx.newPage();
      page.on('crash', () => {
        crashed = true;
        crashReject?.(new Error('page crashed'));
      });
      await page.goto(`${baseUrl}/`, { timeout: 15_000 });
      await page.evaluate(
        async ({ bf, boot }) => {
          window.__bf = bf;
          window.__boot = boot;
          window.__mod = await import('/runtime.js');
        },
        { bf: baseFiles, boot: runtimeBootOptions },
      );
      uses = 0;
    }
    await recycle();
    try {
      while (idx < tests.length) {
        const [name, rel, src] = tests[idx++];
        if (crashed || uses >= opts.recycleEvery) await recycle();
        let timer;
        let outcome;
        try {
          const rp = page.evaluate(
            async ({ rel, src, tms }) => {
              const c = await window.__mod.BrowserContainer.boot(window.__boot);
              try {
                await c.mount({ ...window.__bf, [`/work/test/${rel}`]: src });
                const pr = await c.spawn('node', [`/work/test/${rel}`], {
                  cwd: '/work',
                  env: {
                    HOME: '/work',
                    TERM: 'xterm-256color',
                    LC_ALL: 'C',
                    NODE_SKIP_FLAG_CHECK: '1',
                    NODE_TEST_KNOWN_GLOBALS: '0',
                    NODE_TEST_DIR: '/tmp',
                    TEST_THREAD_ID: '0',
                  },
                });
                let to = false;
                const th = setTimeout(() => {
                  to = true;
                  try {
                    pr.kill();
                  } catch {}
                }, tms);
                const code = await pr.exit;
                clearTimeout(th);
                const notOk = pr.stdoutText.indexOf('\nnot ok ');
                const merged =
                  notOk >= 0
                    ? `${pr.stdoutText.slice(notOk + 1, notOk + 801)}\n${pr.stderrText.slice(0, 400)}`
                    : `${pr.stderrText}\n${pr.stdoutText}`;
                const snippet = merged.trim().slice(0, 800);
                if (to) return { st: 'timeout', detail: snippet };
                if (code === 0 && !/^1\.\.0 # Skipped/m.test(pr.stdoutText)) {
                  return { st: 'ok', detail: '' };
                }
                if (code === 0) return { st: 'skip', detail: pr.stdoutText.trim().slice(0, 200) };
                return { st: 'fail', detail: `exit=${code} ${snippet}` };
              } finally {
                await Promise.race([
                  c.teardown().catch(() => {}),
                  new Promise((r) => setTimeout(r, 2000)),
                ]);
              }
            },
            { rel, src, tms: opts.timeoutMs },
          );
          rp.catch(() => {});
          const tp = new Promise((_, rej) => {
            crashReject = rej;
            if (crashed) rej(new Error('page crashed'));
            timer = setTimeout(() => rej(new Error(`hard timeout ${hardMs}ms`)), hardMs);
          });
          outcome = await Promise.race([rp, tp]);
          uses++;
        } catch (err) {
          outcome = {
            st: 'crash',
            detail: err instanceof Error ? err.message.slice(0, 200) : String(err),
          };
          uses = opts.recycleEvery;
        } finally {
          crashReject = null;
          clearTimeout(timer);
        }
        results[name] = outcome.st;
        if (outcome.st !== 'ok') details[name] = outcome.detail;
        counts[outcome.st]++;
        done++;
        if (opts.verbose && outcome.st !== 'ok') {
          console.error(
            `  [${outcome.st}] ${name}: ${outcome.detail.split('\n')[0].slice(0, 160)}`,
          );
        }
        if (done % 100 === 0 || done === tests.length) {
          console.error(
            `  progress ${done}/${tests.length} ${((Date.now() - t0) / 1000).toFixed(1)}s ` +
              `ok=${counts.ok} skip=${counts.skip} fail=${counts.fail} to=${counts.timeout} cr=${counts.crash}`,
          );
        }
      }
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
  }

  try {
    await waitForServer(`${baseUrl}/`);
    const wc = Math.max(1, Math.min(opts.workers, tests.length || 1));
    await Promise.all(Array.from({ length: wc }, () => worker()));
  } finally {
    srv.kill('SIGKILL');
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }

  const elapsedMs = Date.now() - t0;
  const perPrefix = Object.create(null);
  for (const [name] of tests) {
    const slash = name.indexOf('/');
    const baseName = slash >= 0 ? name.slice(slash + 1) : name;
    const stem = /^test-([a-z0-9]+)/.exec(baseName)?.[1] ?? 'other';
    const pf = slash >= 0 ? `${name.slice(0, slash)}/${stem}` : stem;
    (perPrefix[pf] ??= { ok: 0, skip: 0, fail: 0, timeout: 0, crash: 0, total: 0 })[
      results[name]
    ]++;
    perPrefix[pf].total++;
  }

  const regressions = [];
  const newlyPassing = [];
  if (!opts.updateBaseline && fs.existsSync(opts.baseline)) {
    const prev = JSON.parse(fs.readFileSync(opts.baseline, 'utf8'));
    const prevOk = new Set(prev.passing || []);
    const flaky = new Set(prev.flaky || []);
    for (const [name] of tests) {
      if (flaky.has(name)) continue;
      if (prevOk.has(name) && results[name] !== 'ok') regressions.push(name);
      if (!prevOk.has(name) && results[name] === 'ok') newlyPassing.push(name);
    }
  }

  const passing = tests.map(([n]) => n).filter((n) => results[n] === 'ok');
  const passRate = tests.length ? counts.ok / tests.length : 0;
  const summary = {
    upstreamVersion: UPSTREAM_VERSION,
    total: tests.length,
    suiteTotal: suiteNames.length,
    filtered: opts.filter ? opts.filter.source : null,
    ...counts,
    passRate: Number(passRate.toFixed(6)),
    elapsedMs,
    regressions: regressions.length,
    newlyPassing: newlyPassing.length,
    perPrefix,
  };

  if (opts.jsonOut) {
    fs.writeFileSync(
      opts.jsonOut,
      `${JSON.stringify({ ...summary, regressionList: regressions, newlyPassingList: newlyPassing, results, details }, null, 2)}\n`,
    );
  }
  if (opts.updateBaseline) {
    if (opts.filter) throw new Error('--update-baseline requires unfiltered run');
    let flaky = [];
    if (fs.existsSync(opts.baseline)) {
      flaky = JSON.parse(fs.readFileSync(opts.baseline, 'utf8')).flaky || [];
    }
    const baselinePayload = {
      upstreamVersion: UPSTREAM_VERSION,
      ...(hasCustomBoot ? { bootOptions: configuredBootOptions } : {}),
      total: tests.length,
      ok: counts.ok,
      flaky,
      passing,
      ...(hasCustomBoot
        ? {
            failing: Object.fromEntries(
              tests
                .map(([n]) => n)
                .filter((n) => results[n] !== 'ok')
                .map((n) => [n, results[n]]),
            ),
          }
        : {}),
    };
    fs.writeFileSync(opts.baseline, `${JSON.stringify(baselinePayload, null, 2)}\n`);
    console.error(`Wrote baseline ${opts.baseline}`);
  }

  console.log(JSON.stringify(summary, null, 2));
  if (newlyPassing.length)
    console.error(
      `Newly passing vs baseline (${newlyPassing.length}): ${newlyPassing.slice(0, 30).join(', ')}${newlyPassing.length > 30 ? ' ...' : ''}`,
    );
  if (regressions.length) {
    console.error(`REGRESSIONS vs baseline (${regressions.length}): ${regressions.join(', ')}`);
    if (opts.strictNoRegress) process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
