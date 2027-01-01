import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, firefox } from '@playwright/test';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const conformanceRoot = path.resolve(scriptDir, '..');
const pkgRoot = path.resolve(conformanceRoot, '..');
const rowsRoot = path.join(conformanceRoot, 'rows');
const EXPECTED_ORACLE_VERSION = 'v24.23.0';
const PROBE_TIMEOUT_MS = Number(process.env.CONFORMANCE_PROBE_TIMEOUT_MS) || 60_000;
const defaultOracleBin =
  process.version === EXPECTED_ORACLE_VERSION && process.release?.name === 'node'
    ? process.execPath
    : path.join(os.homedir(), '.local/node-v24.23.0/bin/node');
const distContextWasmPath = path.join(pkgRoot, 'dist/context-esbuild.wasm');
const externalContextWasmPath = '/__conformance__/context-esbuild.wasm';

const VALID_STATUSES = new Set(['conforms', 'diverged', 'enosys-intentional', 'unverified']);
const VALID_LANES = new Set(['core-loader', 'fs-process-http', 'sqlite-crypto-zlib']);
const VALID_HARNESSES = new Set(['guest', 'outbound-fetch-egress', 'http-preview']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArgs(argv) {
  const opts = {
    oracleBin: process.env.NODE_ORACLE_BIN || defaultOracleBin,
    port: Number(process.env.PORT) || 4680,
    rowsDir: rowsRoot,
    browser: 'chromium',
    bootOptions: null,
    validateOnly: false,
    strict: false,
    strictNoRegress: false,
    filter: null,
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--validate-only') opts.validateOnly = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--strict-no-regress') opts.strictNoRegress = true;
    else if (arg === '--rows-dir' && argv[i + 1]) opts.rowsDir = path.resolve(argv[++i]);
    else if (arg === '--browser' && argv[i + 1]) {
      const b = argv[++i];
      if (b !== 'chromium' && b !== 'firefox') throw new Error(`Unsupported --browser: ${b}`);
      opts.browser = b;
    } else if (arg === '--boot-options' && argv[i + 1]) {
      const parsed = JSON.parse(argv[++i]);
      if (!isPlainObject(parsed)) throw new Error('--boot-options must be a JSON object');
      opts.bootOptions = parsed;
    } else if (arg === '--filter' && argv[i + 1]) opts.filter = argv[++i];
    else if (arg === '--oracle' && argv[i + 1]) opts.oracleBin = argv[++i];
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--json-out' && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
    else if (arg === '--') continue;
    else throw new Error(`Unknown arg: ${arg}`);
  }
  return opts;
}

async function collectRowFiles(dir) {
  const results = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectRowFiles(full)));
    } else if (entry.name.endsWith('.json')) {
      results.push(full);
    }
  }
  return results.sort();
}

async function loadAndValidateRows(activeRowsRoot = rowsRoot) {
  const probeBase = path.dirname(activeRowsRoot);
  const files = await collectRowFiles(activeRowsRoot);
  const rows = [];
  const errors = [];
  const seenIds = new Set();

  for (const file of files) {
    const rel = path.relative(activeRowsRoot, file).replaceAll('\\', '/');
    const parts = rel.split('/');
    if (parts.length !== 2) {
      errors.push(`${rel}: expected rows/<surface>/<slug>.json`);
      continue;
    }
    const [surfaceDir, filename] = parts;
    const slug = filename.slice(0, -'.json'.length);
    let data;
    try {
      data = JSON.parse(await readFile(file, 'utf8'));
    } catch (err) {
      errors.push(`${rel}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    const expectedId = `${surfaceDir}#${slug}`;
    if (data.id !== expectedId) {
      errors.push(`${rel}: id "${data.id}" does not match path "${expectedId}"`);
    }
    if (seenIds.has(data.id)) {
      errors.push(`${rel}: duplicate id "${data.id}"`);
    }
    seenIds.add(data.id);
    if (data.surface !== surfaceDir) {
      errors.push(`${rel}: surface "${data.surface}" does not match folder "${surfaceDir}"`);
    }
    if (typeof data.title !== 'string' || !data.title.trim()) {
      errors.push(`${rel}: missing non-empty title`);
    }
    if (!VALID_STATUSES.has(data.status)) {
      errors.push(`${rel}: invalid status "${data.status}"`);
    }
    if (!VALID_LANES.has(data.lane)) {
      errors.push(`${rel}: invalid lane "${data.lane}"`);
    }
    if (data.oracleTarget !== EXPECTED_ORACLE_VERSION) {
      errors.push(
        `${rel}: oracleTarget "${data.oracleTarget}" must equal "${EXPECTED_ORACLE_VERSION}"`,
      );
    }
    if (data.harness !== undefined && !VALID_HARNESSES.has(data.harness)) {
      errors.push(`${rel}: invalid harness "${data.harness}"`);
    }
    if (data.bootOptions !== undefined && !isPlainObject(data.bootOptions)) {
      errors.push(`${rel}: bootOptions must be an object`);
    }
    if (data.previewOptions !== undefined && !isPlainObject(data.previewOptions)) {
      errors.push(`${rel}: previewOptions must be an object`);
    }
    if (data.probe !== undefined && data.probe !== null) {
      const probePath = path.join(probeBase, data.probe);
      if (typeof data.probe !== 'string' || !data.probe.startsWith('probes/')) {
        errors.push(`${rel}: probe must live under probes/`);
      } else if (!existsSync(probePath)) {
        errors.push(`${rel}: probe file not found (${data.probe})`);
      }
    }
    if (data.status === 'conforms' && !data.probe) {
      errors.push(`${rel}: status "conforms" requires a runnable differential probe`);
    }
    if (data.status === 'enosys-intentional' && (!data.notes || typeof data.notes !== 'string')) {
      errors.push(`${rel}: status "enosys-intentional" requires rationale in notes`);
    }
    rows.push({ file: rel, slug, ...data });
  }
  return { rows, errors };
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for E2E server at ${url}`);
}

async function runNativeProbe(oracleBin, probeEntry, probeFiles, cwdName, extraEnv = {}) {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), 'inbrowser-node-oracle-'));
  try {
    for (const [relPath, content] of Object.entries(probeFiles)) {
      const full = path.join(tmpBase, relPath.replace(/^\/work\//, ''));
      await writeFile(full, content, 'utf8');
    }
    const entryFull = path.join(tmpBase, probeEntry.replace(/^\/work\//, ''));
    try {
      const { stdout, stderr } = await execFileAsync(oracleBin, [entryFull], {
        cwd: tmpBase,
        timeout: 15000,
        env: {
          PATH: `${path.dirname(oracleBin)}:${process.env.PATH || '/usr/bin:/bin'}`,
          HOME: tmpBase,
          LC_ALL: 'C',
          CONFORMANCE_ROOT: tmpBase,
          CONFORMANCE_CWD: cwdName,
          ...extraEnv,
        },
      });
      return { exitCode: 0, stdout: stdout.trim(), stderr: stderr.trim() };
    } catch (err) {
      const e = err;
      return {
        exitCode: typeof e.code === 'number' ? e.code : 1,
        stdout: String(e.stdout ?? '').trim(),
        stderr: String(e.stderr ?? '').trim(),
      };
    }
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
}

async function loadProbeSpec(relProbe, probeBase = conformanceRoot) {
  const full = path.join(probeBase, relProbe);
  const source = await readFile(full, 'utf8');
  const ext = path.extname(full) || '.mjs';
  const sidecarPath = full.replace(/\.[cm]?js$/, '.files.json');
  let entry = `/work/probe${ext}`;
  const files = { [entry]: source };
  if (existsSync(sidecarPath)) {
    const extra = JSON.parse(await readFile(sidecarPath, 'utf8'));
    if (extra.entry) entry = extra.entry;
    if (extra.files) {
      for (const [k, v] of Object.entries(extra.files)) {
        files[k] = v;
      }
    }
  }
  return { entry, files };
}

function compareOutputs(nativeRes, browserRes, mode = 'stdout-json', expectedExitCode = 0) {
  if (nativeRes.exitCode !== expectedExitCode) {
    return {
      match: false,
      reason: `oracle exitCode ${nativeRes.exitCode} !== expected ${expectedExitCode} (stderr: ${nativeRes.stderr})`,
    };
  }
  if (nativeRes.exitCode !== browserRes.exitCode) {
    return {
      match: false,
      reason: `exitCode mismatch: oracle=${nativeRes.exitCode} browser=${browserRes.exitCode} (oracle stderr: ${nativeRes.stderr}, browser stderr: ${browserRes.stderr})`,
    };
  }
  if (mode === 'stdout-json') {
    let expected;
    let actual;
    try {
      expected = JSON.parse(nativeRes.stdout);
    } catch {
      return { match: false, reason: `oracle stdout is not JSON: ${nativeRes.stdout}` };
    }
    try {
      actual = JSON.parse(browserRes.stdout);
    } catch {
      return {
        match: false,
        reason: `browser stdout is not JSON: ${browserRes.stdout} (stderr: ${browserRes.stderr})`,
      };
    }
    const expStr = JSON.stringify(expected);
    const actStr = JSON.stringify(actual);
    if (expStr !== actStr) {
      return { match: false, reason: `oracle=${expStr} browser=${actStr}` };
    }
    return { match: true, reason: null };
  }
  if (nativeRes.stdout !== browserRes.stdout) {
    return {
      match: false,
      reason: `stdout mismatch: oracle=${JSON.stringify(nativeRes.stdout)} browser=${JSON.stringify(browserRes.stdout)}`,
    };
  }
  return { match: true, reason: null };
}

function resolveBootOptions(
  rawBootOptions,
  { previewPort, contextCompilerWasmURL, extraBootOptions },
) {
  const boot = {
    ...(rawBootOptions ? structuredClone(rawBootOptions) : {}),
    ...(extraBootOptions ? structuredClone(extraBootOptions) : {}),
  };
  if (boot.asyncContext === 'experimental' && contextCompilerWasmURL) {
    boot.contextCompilerWasmURL = contextCompilerWasmURL;
  }
  if (isPlainObject(boot.preview) && typeof boot.preview.origin === 'string') {
    boot.preview.origin = boot.preview.origin.replaceAll('{{PREVIEW_PORT}}', String(previewPort));
  }
  return boot;
}

async function ensureContextCompilerWasmRoute(context) {
  if (existsSync(distContextWasmPath)) {
    return undefined;
  }
  const wasmBytes = await readFile(require.resolve('esbuild-wasm/esbuild.wasm'));
  await context.route(`**${externalContextWasmPath}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/wasm',
      headers: { 'Cross-Origin-Resource-Policy': 'same-origin' },
      body: wasmBytes,
    });
  });
  return externalContextWasmPath;
}

async function runGuestBrowserProbe(
  page,
  { mountFiles, entryPath, bootOptions = {}, extraEnv = {} },
) {
  return page.evaluate(
    async ({ mountFiles: files, entryPath: entry, bootOptions: boot, extraEnv: envExtra }) => {
      const { BrowserContainer } = await import('/runtime.js');
      const container = await BrowserContainer.boot(boot);
      try {
        await container.mount(files);
        const proc = await container.spawn('node', [entry], {
          cwd: '/work',
          env: { CONFORMANCE_ROOT: '/work', HOME: '/work', LC_ALL: 'C', ...envExtra },
        });
        const exitCode = await proc.exit;
        return {
          exitCode,
          stdout: proc.stdoutText.trim(),
          stderr: proc.stderrText.trim(),
        };
      } catch (err) {
        return {
          exitCode: -1,
          stdout: '',
          stderr: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        };
      } finally {
        await container.teardown().catch(() => {});
      }
    },
    { mountFiles, entryPath, bootOptions, extraEnv },
  );
}

function listenLocalServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

function closeLocalServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function runOutboundFetchEgressRow({ row, oracleBin, page, entry, files }) {
  const delayTimers = new Set();
  const allowedServer = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'content-type, x-probe, x-multi, authorization, x-optional',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'x-echo-method, x-echo-probe, x-echo-multi, x-echo-auth, x-echo-url, x-custom-reply',
    );
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      res.writeHead(204).end();
      return;
    }

    const reqUrl = req.url || '/';
    if (reqUrl.startsWith('/delay')) {
      const timer = setTimeout(() => {
        delayTimers.delete(timer);
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('delayed');
        }
      }, 450);
      delayTimers.add(timer);
      req.on('close', () => {
        clearTimeout(timer);
        delayTimers.delete(timer);
      });
      return;
    }

    if (reqUrl.startsWith('/status/201')) {
      res.writeHead(201, 'Created', {
        'content-type': 'text/plain',
        'x-custom-reply': 'created-ok',
      });
      res.end('created-body');
      return;
    }

    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      res.setHeader('content-type', 'application/json');
      res.setHeader('x-echo-method', req.method || '');
      res.setHeader('x-echo-url', reqUrl);
      res.setHeader('x-echo-probe', String(req.headers['x-probe'] ?? ''));
      res.setHeader('x-echo-multi', String(req.headers['x-multi'] ?? ''));
      res.setHeader('x-echo-auth', String(req.headers.authorization ?? ''));
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end(
        JSON.stringify({
          method: req.method,
          url: reqUrl,
          probe: req.headers['x-probe'] ?? null,
          multi: req.headers['x-multi'] ?? null,
          auth: req.headers.authorization ?? null,
          contentType: req.headers['content-type'] ?? null,
          bodyText: bodyBuf.toString('utf8'),
          bodyHex: bodyBuf.toString('hex'),
          bodyBytes: bodyBuf.length,
        }),
      );
    });
  });

  let blockedHits = 0;
  const blockedServer = http.createServer((_req, res) => {
    blockedHits++;
    res.writeHead(200, {
      'content-type': 'text/plain',
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    res.end('blocked-target-reached');
  });

  const allowedPort = await listenLocalServer(allowedServer);
  const blockedPort = await listenLocalServer(blockedServer);
  const allowedUrl = `http://127.0.0.1:${allowedPort}`;
  const blockedUrl = `http://127.0.0.1:${blockedPort}`;

  try {
    const nativeRes = await runNativeProbe(oracleBin, entry, files, '/work', {
      CONFORMANCE_HTTP_TARGET: allowedUrl,
    });

    const bootOptions = {
      httpAgentMode: 'fetch',
      httpEgress: {
        allowedHosts: [`127.0.0.1:${allowedPort}`],
        blockedHosts: [`127.0.0.1:${blockedPort}`],
      },
    };
    const browserRes = await runGuestBrowserProbe(page, {
      mountFiles: files,
      entryPath: entry,
      bootOptions,
      extraEnv: { CONFORMANCE_HTTP_TARGET: allowedUrl },
    });

    const cmp = compareOutputs(nativeRes, browserRes, row.compare || 'stdout-json');
    if (!cmp.match) {
      return { nativeRes, browserRes, cmp };
    }

    // Verify container HTTP egress policy blocks blockedHosts, unlisted hosts, and
    // enforces deny-overrides-allow with EACCES before touching the network.
    const egressScript = [
      "import http from 'node:http';",
      'function expectBlocked(makeReq) {',
      '  return new Promise((resolve) => {',
      '    let settled = false;',
      '    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };',
      '    try {',
      '      const req = makeReq((res) => {',
      '        res.resume();',
      '        finish({ ok: false, status: res.statusCode });',
      '      });',
      "      req.on('error', (err) => finish({ ok: true, code: err && err.code ? err.code : String(err) }));",
      '      if (!req.writableEnded) req.end();',
      '    } catch (err) {',
      '      finish({ ok: true, code: err && err.code ? err.code : String(err) });',
      '    }',
      '  });',
      '}',
      'const blockedUrl = process.env.CONFORMANCE_HTTP_BLOCKED;',
      'const blockedPort = Number(process.env.CONFORMANCE_HTTP_BLOCKED_PORT);',
      'const blockedGet = await expectBlocked((cb) => http.get(blockedUrl + "/blocked", cb));',
      'const blockedPost = await expectBlocked((cb) => {',
      '  const req = http.request({ hostname: "127.0.0.1", port: blockedPort, method: "POST", path: "/blocked" }, cb);',
      '  req.end("nope");',
      '  return req;',
      '});',
      'const unlistedGet = await expectBlocked((cb) => http.get("http://disallowed.invalid/test", cb));',
      'console.log(JSON.stringify({ blockedGet, blockedPost, unlistedGet }));',
    ].join('\n');

    const egressRes1 = await runGuestBrowserProbe(page, {
      mountFiles: { '/work/egress.mjs': egressScript },
      entryPath: '/work/egress.mjs',
      bootOptions,
      extraEnv: {
        CONFORMANCE_HTTP_BLOCKED: blockedUrl,
        CONFORMANCE_HTTP_BLOCKED_PORT: String(blockedPort),
      },
    });
    const egressRes2 = await runGuestBrowserProbe(page, {
      mountFiles: { '/work/egress.mjs': egressScript },
      entryPath: '/work/egress.mjs',
      bootOptions: {
        httpAgentMode: 'fetch',
        httpEgress: {
          allowedHosts: ['127.0.0.1'],
          blockedHosts: [`127.0.0.1:${blockedPort}`],
        },
      },
      extraEnv: {
        CONFORMANCE_HTTP_BLOCKED: blockedUrl,
        CONFORMANCE_HTTP_BLOCKED_PORT: String(blockedPort),
      },
    });

    const egressErrors = [];
    for (const [label, res] of [
      ['allowlist+blocklist', egressRes1],
      ['deny-overrides-allow', egressRes2],
    ]) {
      if (res.exitCode !== 0) {
        egressErrors.push(`${label} exited ${res.exitCode}: ${res.stderr}`);
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {
        egressErrors.push(`${label} non-JSON stdout: ${res.stdout}`);
        continue;
      }
      for (const checkName of ['blockedGet', 'blockedPost', 'unlistedGet']) {
        const item = parsed[checkName];
        if (!item || item.ok !== true || item.code !== 'EACCES') {
          egressErrors.push(`${label}.${checkName} expected EACCES, got ${JSON.stringify(item)}`);
        }
      }
    }
    if (blockedHits !== 0) {
      egressErrors.push(`blockedServer received ${blockedHits} network hit(s); expected 0`);
    }

    if (egressErrors.length > 0) {
      return {
        nativeRes,
        browserRes,
        cmp: { match: false, reason: `egress check failed: ${egressErrors.join('; ')}` },
      };
    }

    return { nativeRes, browserRes, cmp };
  } finally {
    for (const timer of delayTimers) clearTimeout(timer);
    delayTimers.clear();
    await Promise.all([closeLocalServer(allowedServer), closeLocalServer(blockedServer)]);
  }
}

async function runNativeHttpPreviewProbe({ oracleBin, browser, slug, entry, files }) {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), 'inbrowser-node-http-oracle-'));
  let child;
  let oracleContext;
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = path.join(tmpBase, relPath.replace(/^\/work\//, ''));
      await writeFile(full, content, 'utf8');
    }
    const entryFull = path.join(tmpBase, entry.replace(/^\/work\//, ''));
    child = spawn(oracleBin, [entryFull], {
      cwd: tmpBase,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: tmpBase,
        LC_ALL: 'C',
        CONFORMANCE_ROOT: tmpBase,
        CONFORMANCE_CWD: '/work',
        CONFORMANCE_PORT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    const oraclePort = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Oracle HTTP server timed out before READY (stderr: ${stderrBuf})`)),
        10000,
      );
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        const match = /^READY (\d+)$/m.exec(stdoutBuf);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Oracle HTTP server exited early (${code}): ${stderrBuf}`));
      });
    });

    oracleContext = await browser.newContext();
    const oraclePage = await oracleContext.newPage();
    const pageErrors = [];
    oraclePage.on('pageerror', (err) => pageErrors.push(err.message));

    const oracleUrl = `http://oracle-${slug}.localhost:${oraclePort}/`;
    await oraclePage.goto(oracleUrl, { waitUntil: 'domcontentloaded' });
    await oraclePage.waitForFunction(
      () => '__conformanceResult' in window || '__conformanceError' in window,
      null,
      { timeout: 20000 },
    );
    const outcome = await oraclePage.evaluate(() => ({
      result: window.__conformanceResult,
      error: window.__conformanceError,
    }));

    if (outcome.error || pageErrors.length > 0) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: [outcome.error, ...pageErrors, stderrBuf.trim()].filter(Boolean).join('\n'),
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify(outcome.result),
      stderr: stderrBuf.trim(),
    };
  } catch (err) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (oracleContext) await oracleContext.close().catch(() => {});
    if (child && !child.killed) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await rm(tmpBase, { recursive: true, force: true });
  }
}

async function runHttpPreviewRow({
  row,
  oracleBin,
  browser,
  context,
  page,
  baseUrl,
  port,
  previewPort,
  contextCompilerWasmURL,
  extraBootOptions,
  entry,
  files,
}) {
  const nativeRes = await runNativeHttpPreviewProbe({
    oracleBin,
    browser,
    slug: row.slug,
    entry,
    files,
  });

  const bootOptions = resolveBootOptions(row.bootOptions, {
    previewPort,
    contextCompilerWasmURL,
    extraBootOptions,
  });
  const previewCallOptions = isPlainObject(row.previewOptions?.preview)
    ? row.previewOptions.preview
    : {};

  let ownContext;
  let activeContext = context;
  let activePage = page;
  let effectiveBaseUrl = baseUrl;
  let previewPage;
  let browserRes;
  const transportIssues = [];

  try {
    if (row.previewOptions?.sameSiteHost) {
      effectiveBaseUrl = `http://host.localhost:${port}`;
      ownContext = await browser.newContext({ baseURL: effectiveBaseUrl });
      activeContext = ownContext;
      activePage = await ownContext.newPage();
      await activePage.goto('/');
    }

    const started = await activePage.evaluate(
      async ({ mountFiles, entryPath, boot, previewOpts }) => {
        const { BrowserContainer } = await import('/runtime.js');
        const container = await BrowserContainer.boot(boot);
        try {
          await container.mount(mountFiles);
          const proc = await container.spawn('node', [entryPath], {
            cwd: '/work',
            env: {
              CONFORMANCE_ROOT: '/work',
              HOME: '/work',
              LC_ALL: 'C',
              CONFORMANCE_PORT: '3000',
            },
          });
          const previewUrl = await container.preview(3000, previewOpts);
          window.__conformancePreviewState = { container, proc };
          return { ok: true, previewUrl };
        } catch (err) {
          await container.teardown().catch(() => {});
          return {
            ok: false,
            error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          };
        }
      },
      { mountFiles: files, entryPath: entry, boot: bootOptions, previewOpts: previewCallOptions },
    );

    if (!started.ok) {
      browserRes = { exitCode: -1, stdout: '', stderr: started.error };
      const cmp = compareOutputs(nativeRes, browserRes, row.compare || 'stdout-json');
      return { nativeRes, browserRes, cmp };
    }

    if (
      row.previewOptions?.expectDistinctOrigin &&
      new URL(started.previewUrl).origin === new URL(effectiveBaseUrl).origin
    ) {
      transportIssues.push(
        `expected distinct preview origin, got same origin ${new URL(started.previewUrl).origin}`,
      );
    }

    previewPage = await activeContext.newPage();
    const pageErrors = [];
    previewPage.on('pageerror', (err) => pageErrors.push(err.message));

    await previewPage.goto(started.previewUrl, { waitUntil: 'domcontentloaded' });
    await previewPage.waitForFunction(
      () => '__conformanceResult' in window || '__conformanceError' in window,
      null,
      { timeout: 20000 },
    );
    const outcome = await previewPage.evaluate(() => ({
      result: window.__conformanceResult,
      error: window.__conformanceError,
    }));
    await previewPage.close();
    previewPage = undefined;

    const cleanup = await activePage.evaluate(async () => {
      const state = window.__conformancePreviewState;
      delete window.__conformancePreviewState;
      if (!state) return null;
      const { container, proc } = state;
      try {
        const rawStreams = container.previewStreams();
        const streams = {
          open: rawStreams.open,
          peakResponseInFlightBytes: rawStreams.peakResponseInFlightBytes,
          peakRequestInFlightBytes: rawStreams.peakRequestInFlightBytes,
          lastFailure: rawStreams.lastFailure ? String(rawStreams.lastFailure) : null,
        };
        await proc.kill();
        await proc.exit;
        const resourcesAfterKill = await container.resources();
        return {
          streams,
          resourcesAfterKill,
          stderr: proc.stderrText.trim(),
        };
      } finally {
        await container.teardown().catch(() => {});
      }
    });

    if (cleanup) {
      const res = cleanup.resourcesAfterKill;
      if (res.processes !== 0 || res.descriptors !== 0 || res.listeners !== 0) {
        transportIssues.push(`leaked resources after kill: ${JSON.stringify(res)}`);
      }
      if (typeof row.previewOptions?.maxPeakResponseInFlightBytes === 'number') {
        const cap = row.previewOptions.maxPeakResponseInFlightBytes;
        const { streams } = cleanup;
        if (streams.peakResponseInFlightBytes <= 0 || streams.peakResponseInFlightBytes > cap) {
          transportIssues.push(
            `peakResponseInFlightBytes=${streams.peakResponseInFlightBytes} outside (0, ${cap}]`,
          );
        }
        if (streams.open !== 0) {
          transportIssues.push(`expected 0 open preview streams, got ${streams.open}`);
        }
        if (streams.lastFailure) {
          transportIssues.push(`preview stream failure: ${streams.lastFailure}`);
        }
      }
    }

    if (outcome.error || pageErrors.length > 0) {
      browserRes = {
        exitCode: 1,
        stdout: '',
        stderr: [outcome.error, ...pageErrors, cleanup?.stderr].filter(Boolean).join('\n'),
      };
    } else {
      browserRes = {
        exitCode: 0,
        stdout: JSON.stringify(outcome.result),
        stderr: cleanup?.stderr || '',
      };
    }
  } catch (err) {
    browserRes = {
      exitCode: -1,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (previewPage) await previewPage.close().catch(() => {});
    await activePage
      .evaluate(async () => {
        const state = window.__conformancePreviewState;
        delete window.__conformancePreviewState;
        if (state) {
          await state.proc.kill().catch(() => {});
          await state.container.teardown().catch(() => {});
        }
      })
      .catch(() => {});
    if (ownContext) await ownContext.close().catch(() => {});
  }

  let cmp = compareOutputs(nativeRes, browserRes, row.compare || 'stdout-json');
  if (cmp.match && transportIssues.length > 0) {
    cmp = { match: false, reason: `transport invariant failed: ${transportIssues.join('; ')}` };
  }
  return { nativeRes, browserRes, cmp };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const probeBase = path.dirname(opts.rowsDir);
  const { rows, errors } = await loadAndValidateRows(opts.rowsDir);
  if (errors.length > 0) {
    console.error('Registry validation failed:\n' + errors.join('\n'));
    process.exit(1);
  }

  const probeRows = rows.filter(
    (r) => r.probe && (!opts.filter || r.id.includes(opts.filter) || r.surface === opts.filter),
  );

  const probeResults = {};
  const mismatches = [];
  const newlyMatching = [];

  if (!opts.validateOnly && probeRows.length > 0) {
    if (!existsSync(opts.oracleBin)) {
      throw new Error(
        `Oracle binary not found at ${opts.oracleBin}. Set NODE_ORACLE_BIN to Node ${EXPECTED_ORACLE_VERSION}.`,
      );
    }
    const { stdout: verOut } = await execFileAsync(opts.oracleBin, ['-v']);
    const actualVer = verOut.trim();
    if (actualVer !== EXPECTED_ORACLE_VERSION) {
      throw new Error(
        `Oracle version mismatch: expected ${EXPECTED_ORACLE_VERSION}, got ${actualVer}`,
      );
    }
    if (!existsSync(path.join(pkgRoot, 'dist/runtime.js'))) {
      throw new Error(
        'packages/node/dist/runtime.js missing. Run bun run --cwd packages/node build first.',
      );
    }

    const previewPort = opts.port + 1;
    const sandboxPort = opts.port + 2;
    const baseUrl = `http://127.0.0.1:${opts.port}`;
    const server = spawn(process.execPath, [path.join(pkgRoot, 'scripts/serve-e2e.mjs')], {
      cwd: pkgRoot,
      env: {
        ...process.env,
        PORT: String(opts.port),
        PREVIEW_PORT: String(previewPort),
        SANDBOX_PORT: String(sandboxPort),
      },
      stdio: 'ignore',
    });

    let browser;
    activeServer = server;
    try {
      await waitForServer(baseUrl);
      const launcher = opts.browser === 'firefox' ? firefox : chromium;
      browser = await launcher.launch({ headless: true });
      const context = await browser.newContext({ baseURL: baseUrl });
      const needsContextWasm =
        opts.bootOptions?.asyncContext === 'experimental' ||
        probeRows.some((r) => r.bootOptions && r.bootOptions.asyncContext === 'experimental');
      const contextCompilerWasmURL = needsContextWasm
        ? await ensureContextCompilerWasmRoute(context)
        : undefined;
      const page = await context.newPage();
      await page.goto('/');

      for (const row of probeRows) {
        let timer;
        const outcomePromise = (async () => {
          const { entry, files } = await loadProbeSpec(row.probe, probeBase);
          const harness = row.harness || 'guest';
          if (harness === 'outbound-fetch-egress') {
            return runOutboundFetchEgressRow({
              row,
              oracleBin: opts.oracleBin,
              page,
              entry,
              files,
            });
          }
          if (harness === 'http-preview') {
            return runHttpPreviewRow({
              row,
              oracleBin: opts.oracleBin,
              browser,
              context,
              page,
              baseUrl,
              port: opts.port,
              previewPort,
              contextCompilerWasmURL,
              extraBootOptions: opts.bootOptions,
              entry,
              files,
            });
          }
          const bootOptions = resolveBootOptions(row.bootOptions, {
            previewPort,
            contextCompilerWasmURL,
            extraBootOptions: opts.bootOptions,
          });
          const nRes = await runNativeProbe(opts.oracleBin, entry, files, '/work');
          const bRes = await runGuestBrowserProbe(page, {
            mountFiles: files,
            entryPath: entry,
            bootOptions,
          });
          return {
            nativeRes: nRes,
            browserRes: bRes,
            cmp: compareOutputs(nRes, bRes, row.compare || 'stdout-json'),
          };
        })();
        // Prevent late rejection noise if a probe times out and finally closes things.
        outcomePromise.catch(() => {});
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Probe ${row.id} timed out after ${PROBE_TIMEOUT_MS}ms`)),
            PROBE_TIMEOUT_MS,
          );
          timer.unref?.();
        });
        let nativeRes;
        let browserRes;
        let cmp;
        try {
          ({ nativeRes, browserRes, cmp } = await Promise.race([outcomePromise, timeoutPromise]));
        } finally {
          clearTimeout(timer);
        }

        probeResults[row.id] = {
          declaredStatus: row.status,
          match: cmp.match,
          reason: cmp.reason,
          oracleExit: nativeRes.exitCode,
          browserExit: browserRes.exitCode,
        };
        if (row.status === 'conforms' && !cmp.match) {
          mismatches.push(`${row.id}: declared "conforms" but diverged -> ${cmp.reason}`);
        }
        if (row.status === 'diverged' && cmp.match) {
          newlyMatching.push(row.id);
          if (opts.strict) {
            mismatches.push(`${row.id}: declared "diverged" but probe now matches oracle!`);
          }
        }
      }
      await context.close();
    } finally {
      if (browser) await browser.close().catch(() => {});
      server.kill('SIGKILL');
      if (activeServer === server) activeServer = null;
    }
  }

  let conformingRows = 0;
  let divergedRows = 0;
  let unverifiedRows = 0;
  let enosysRows = 0;
  for (const row of rows) {
    if (row.status === 'conforms') {
      const pr = probeResults[row.id];
      if (opts.validateOnly || (pr && pr.match) || (opts.filter && !pr)) {
        conformingRows++;
      }
    } else if (row.status === 'diverged') divergedRows++;
    else if (row.status === 'unverified') unverifiedRows++;
    else if (row.status === 'enosys-intentional') enosysRows++;
  }

  const trackedRows = rows.length - enosysRows;
  const summary = {
    oracleTarget: EXPECTED_ORACLE_VERSION,
    total_rows: rows.length,
    tracked_rows: trackedRows,
    conforming_rows: conformingRows,
    diverged_rows: divergedRows,
    unverified_rows: unverifiedRows,
    enosys_intentional_rows: enosysRows,
    probes_executed: Object.keys(probeResults).length,
    probes_passed: Object.values(probeResults).filter((p) => p.match).length,
    conformance_pct:
      trackedRows > 0 ? Number(((conformingRows / trackedRows) * 100).toFixed(2)) : 0,
    mismatches,
    ...(newlyMatching.length > 0 ? { newly_matching: newlyMatching } : {}),
    probeResults,
  };

  if (opts.strictNoRegress) {
    if (trackedRows === 0) mismatches.push('strict-no-regress: no tracked rows found');
    if (unverifiedRows > 0) {
      mismatches.push(`strict-no-regress: ${unverifiedRows} unverified row(s) declared`);
    }
    if (opts.filter && probeRows.length === 0) {
      mismatches.push(`strict-no-regress: --filter "${opts.filter}" matched no probe rows`);
    }
    if (!opts.validateOnly && !opts.filter && summary.probes_executed !== trackedRows) {
      mismatches.push(
        `strict-no-regress: probes_executed ${summary.probes_executed} !== tracked_rows ${trackedRows}`,
      );
    }
  }

  if (opts.strict) {
    if (trackedRows === 0) mismatches.push('strict: no tracked rows found');
    if (divergedRows > 0) mismatches.push(`strict: ${divergedRows} diverged row(s) declared`);
    if (unverifiedRows > 0) {
      mismatches.push(`strict: ${unverifiedRows} unverified row(s) declared`);
    }
    if (opts.filter && probeRows.length === 0) {
      mismatches.push(`strict: --filter "${opts.filter}" matched no probe rows`);
    }
    if (!opts.validateOnly && !opts.filter && summary.probes_passed !== trackedRows) {
      mismatches.push(
        `strict: probes_passed ${summary.probes_passed} !== tracked_rows ${trackedRows}`,
      );
    }
  }

  if (opts.jsonOut) {
    await writeFile(opts.jsonOut, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(summary, null, 2));

  if (mismatches.length > 0) {
    console.error('Conformance mismatches:\n' + mismatches.join('\n'));
    process.exit(1);
  }
}

let activeServer = null;
const hardDeadline = setTimeout(
  () => {
    console.error('run-diff hard deadline exceeded; aborting.');
    try {
      activeServer?.kill('SIGKILL');
    } catch {}
    process.exit(1);
  },
  Number(process.env.CONFORMANCE_HARD_TIMEOUT_MS) || 8 * 60_000,
);
hardDeadline.unref?.();

try {
  await main();
  clearTimeout(hardDeadline);
} catch (err) {
  console.error(err);
  process.exit(1);
}
