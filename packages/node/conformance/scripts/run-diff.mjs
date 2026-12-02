import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const conformanceRoot = path.resolve(scriptDir, '..');
const pkgRoot = path.resolve(conformanceRoot, '..');
const rowsRoot = path.join(conformanceRoot, 'rows');
const defaultOracleBin = path.join(os.homedir(), '.local/node-v24.23.0/bin/node');

const VALID_STATUSES = new Set(['conforms', 'diverged', 'enosys-intentional', 'unverified']);
const VALID_LANES = new Set(['core-loader', 'fs-process-http', 'sqlite-crypto-zlib']);
const EXPECTED_ORACLE_VERSION = 'v24.23.0';

function parseArgs(argv) {
  const opts = {
    oracleBin: process.env.NODE_ORACLE_BIN || defaultOracleBin,
    port: Number(process.env.PORT) || 4680,
    validateOnly: false,
    strict: false,
    filter: null,
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--validate-only') opts.validateOnly = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--filter' && argv[i + 1]) opts.filter = argv[++i];
    else if (arg === '--oracle' && argv[i + 1]) opts.oracleBin = argv[++i];
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--json-out' && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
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

async function loadAndValidateRows() {
  const files = await collectRowFiles(rowsRoot);
  const rows = [];
  const errors = [];
  const seenIds = new Set();

  for (const file of files) {
    const rel = path.relative(rowsRoot, file).replaceAll('\\', '/');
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
    if (data.probe !== undefined && data.probe !== null) {
      const probePath = path.join(conformanceRoot, data.probe);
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
    rows.push({ file: rel, ...data });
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

async function runNativeProbe(oracleBin, probeEntry, probeFiles, cwdName) {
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
          PATH: process.env.PATH || '/usr/bin:/bin',
          HOME: tmpBase,
          LC_ALL: 'C',
          CONFORMANCE_ROOT: tmpBase,
          CONFORMANCE_CWD: cwdName,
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

async function loadProbeSpec(relProbe) {
  const full = path.join(conformanceRoot, relProbe);
  const source = await readFile(full, 'utf8');
  const sidecarPath = full.replace(/\.m?js$/, '.files.json');
  const files = { '/work/probe.mjs': source };
  let entry = '/work/probe.mjs';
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

function compareOutputs(nativeRes, browserRes, mode = 'stdout-json') {
  if (nativeRes.exitCode !== browserRes.exitCode) {
    return {
      match: false,
      reason: `exitCode mismatch: oracle=${nativeRes.exitCode} browser=${browserRes.exitCode}`,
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { rows, errors } = await loadAndValidateRows();
  if (errors.length > 0) {
    console.error('Registry validation failed:\n' + errors.join('\n'));
    process.exit(1);
  }

  const probeRows = rows.filter(
    (r) => r.probe && (!opts.filter || r.id.includes(opts.filter) || r.surface === opts.filter),
  );

  const probeResults = {};
  const mismatches = [];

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
    try {
      await waitForServer(baseUrl);
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({ baseURL: baseUrl });
      const page = await context.newPage();
      await page.goto('/');

      for (const row of probeRows) {
        const { entry, files } = await loadProbeSpec(row.probe);
        const nativeRes = await runNativeProbe(opts.oracleBin, entry, files, '/work');
        const browserRes = await page.evaluate(
          async ({ mountFiles, entryPath }) => {
            const { BrowserContainer } = await import('/runtime.js');
            const container = await BrowserContainer.boot();
            try {
              await container.mount(mountFiles);
              const proc = await container.spawn('node', [entryPath], {
                cwd: '/work',
                env: { CONFORMANCE_ROOT: '/work', HOME: '/work', LC_ALL: 'C' },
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
          { mountFiles: files, entryPath: entry },
        );

        const cmp = compareOutputs(nativeRes, browserRes, row.compare || 'stdout-json');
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
        if (opts.strict && row.status === 'diverged' && cmp.match) {
          mismatches.push(`${row.id}: declared "diverged" but probe now matches oracle!`);
        }
      }
      await context.close();
    } finally {
      if (browser) await browser.close();
      server.kill('SIGTERM');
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
    probeResults,
  };

  if (opts.jsonOut) {
    await writeFile(opts.jsonOut, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(summary, null, 2));

  if (mismatches.length > 0) {
    console.error('Conformance mismatches:\n' + mismatches.join('\n'));
    process.exit(1);
  }
}

await main();
