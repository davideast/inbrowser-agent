import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import {
  AB_MIN_EFFECTS,
  ASTRO_CLI_ENTRY,
  BENCH_COUNTERS_GLOBAL,
  BENCH_COUNTERS_VERSION,
  CACHE_DIRS,
  COUNTS_REGRESSION_EXIT_CODE,
  DEFAULT_COOLDOWN_POLL_MS,
  DEFAULT_COOLDOWN_TIMEOUT_S,
  DEFAULT_MAX_CHECK_TRIALS,
  DIAGNOSTIC_ENV,
  EXPECTED_FIXTURE_VERSIONS,
  EXPECTED_ORACLE_VERSION,
  FIXTURE_INSTALLED_MARKER,
  FIXTURE_INSTALL_ARGS,
  FIXTURE_NAME,
  HOST_UNHEALTHY_EXIT_CODE,
  INITIAL_HEADING,
  INITIAL_INDEX_ASTRO,
  INSTRUMENTED_MARKER,
  MEMORY_ACCOUNTING_SUMMARY,
  MIN_AB_PAIRS_FOR_VERDICT,
  PHASE_DEFINITIONS,
  PROCESS_ROLES,
  START_SEMANTICS_SUMMARY,
  UPDATED_HEADING,
  UPDATED_INDEX_ASTRO,
  WORKAROUNDS,
  aggregateMedianCounts,
  analyzePairedAbSuite,
  assertAstroTemplateDtsMounted,
  astroDevArgs,
  buildAbbaSchedule,
  buildInterleavedTimingSchedule,
  buildPssSample,
  checkCountsTrialsAgainstBaseline,
  createPssAccumulator,
  defaultMaxLoad,
  deriveCountsBaseline,
  detectInstrumentedDist,
  evaluateCpuCalibration,
  evaluateLoadWarnings,
  formatCheckReport,
  formatCheckSummaryMarkdown,
  isAstroReadyLine,
  isAstroTemplateDts,
  listProcessTreePids,
  median,
  normalizePosixRel,
  parseProcStatPpid,
  parseViteDepsLine,
  resolveBenchExitCode,
  resolveCountsCheckExitCode,
  round,
  runCpuCalibration,
  shouldRetryCountsCheck,
  shouldSkipFixtureDir,
  shouldSkipFixtureFile,
  stripAnsi,
  summarizeLoadCooldown,
  waitForLoadCooldown,
} from './bench-app-lib.ts';
import {
  abUnitSpec,
  buildAdditionalAbMetrics,
  buildScenarioComparison,
  formatMetricValue,
  formatScenarioRunSummary,
  printChurnCountsDelta,
  printEditCountsDelta,
  printScenarioTimingAndMemory,
  runContainerChurnTabTrial,
  runEditSessionNodeTrial,
  runEditSessionTabTrial,
  runFastifyNodeTrial,
  runFastifyTabTrial,
  scenarioMetricDefs,
} from './bench-app-scenarios.mjs';
import {
  CONTAINER_CHURN_AB_METRICS,
  CONTAINER_CHURN_AB_MIN_EFFECTS,
  CONTAINER_CHURN_SEMANTICS_SUMMARY,
  DEFAULT_CONTAINER_CHURN_ROUNDS,
  DEFAULT_EDIT_SESSION_EDITS,
  EDIT_SESSION_AB_METRICS,
  EDIT_SESSION_AB_MIN_EFFECTS,
  EDIT_SESSION_SEMANTICS_SUMMARY,
  EXPECTED_FASTIFY_VERSIONS,
  FASTIFY_AB_METRICS,
  FASTIFY_AB_MIN_EFFECTS,
  FASTIFY_COUNT_PHASES,
  FASTIFY_FIXTURE_NAME,
  FASTIFY_INFORMATIONAL_COUNT_PHASES,
  FASTIFY_SEMANTICS_SUMMARY,
  FASTIFY_WORKAROUNDS,
  MIN_CONTAINER_CHURN_ROUNDS,
  MIN_EDIT_SESSION_EDITS,
  SCENARIO_BASELINE_FILES,
  SCENARIO_NAMES,
  buildContainerChurnCountPhases,
  buildEditSessionCountPhases,
  computeChurnCountsDelta,
  computeEditCountsDelta,
  isScenarioName,
  partitionContainerChurn,
  partitionEditSession,
} from './bench-scenarios-lib.ts';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(pkgRoot, '../..');
const fixtureSrcDir = path.join(scriptDir, 'fixtures', FIXTURE_NAME);
const fastifyFixtureSrcDir = path.join(scriptDir, 'fixtures', FASTIFY_FIXTURE_NAME);
const defaultDistDir = path.join(pkgRoot, 'dist');
const defaultInstrumentedDir = path.join(pkgRoot, '.dist-instrumented');
const defaultCacheRoot =
  process.env.INBROWSER_BENCH_APP_CACHE_DIR ||
  path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'inbrowser-bench-app');
const defaultOracleBin =
  process.version === EXPECTED_ORACLE_VERSION && process.release?.name === 'node'
    ? process.execPath
    : path.join(os.homedir(), '.local/node-v24.23.0/bin/node');

const req = createRequire(import.meta.url);
const ASTRO_GUEST_PORT = 4321;
const READY_TIMEOUT_MS = 180_000;
const PAGE_TIMEOUT_MS = 120_000;
const EDIT_TIMEOUT_MS = 30_000;
const THREAD_TIMEOUT_MS = 60_000;
const SETTLE_TIMEOUT_MS = 15_000;
const VITE_CONNECT_TIMEOUT_MS = 10_000;

const THREAD_WORKER_NAME = '__bench-thread-worker.cjs';
const THREAD_RUNNER_NAME = '__bench-thread-runner.cjs';
// Intentionally contains no async, await, or eval tokens so #245 can verify
// that a sync thread triggers no context-rewrite AST parse.
const THREAD_WORKER_SOURCE =
  "'use strict';\nconst { parentPort } = require('node:worker_threads');\nparentPort.postMessage('ready');\n";
const THREAD_RUNNER_SOURCE = `'use strict';
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const workerFile = path.join(__dirname, ${JSON.stringify(THREAD_WORKER_NAME)});

function runBatch(count) {
  const t0 = performance.now();
  const workers = [];
  const ready = [];
  for (let i = 0; i < count; i++) {
    const w = new Worker(workerFile);
    workers.push(w);
    ready.push(new Promise((resolve, reject) => {
      w.once('message', (msg) => {
        if (msg === 'ready') resolve();
        else reject(new Error('Unexpected worker message: ' + String(msg)));
      });
      w.once('error', reject);
      w.once('exit', (code) => {
        if (code !== 0) reject(new Error('Worker exited with code ' + code));
      });
    }));
  }
  return Promise.all(ready).then(() => {
    const elapsed = performance.now() - t0;
    return Promise.all(workers.map((w) => w.terminate())).then(() => elapsed);
  });
}

let buf = '';
let chain = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    chain = chain.then(() => {
      if (line === 'quit') {
        process.exit(0);
      }
      const count = Number(line);
      if (!Number.isInteger(count) || count < 1) {
        throw new Error('Invalid thread count: ' + line);
      }
      return runBatch(count).then((ms) => {
        process.stdout.write('__BENCH_THREAD_DONE__ ' + count + ' ' + ms.toFixed(3) + '\\n');
      });
    }).catch((err) => {
      process.stderr.write((err && err.stack ? err.stack : String(err)) + '\\n');
      process.exit(1);
    });
  }
});
process.stdout.write('__BENCH_THREAD_PARENT_READY__\\n');
`;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

const ISOLATED_HEADERS = {
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Cache-Control': 'no-store',
};

const USAGE = [
  'Usage: node benchmarks/bench-app.mjs [options]',
  '',
  'Scenarios:',
  '  --scenario astro|fastify|edit-session|container-churn   Default: astro',
  `  --edits N                     Sequential edits for edit-session (default: ${DEFAULT_EDIT_SESSION_EDITS}, min: ${MIN_EDIT_SESSION_EDITS})`,
  `  --rounds N                    Sequential containers for container-churn (default: ${DEFAULT_CONTAINER_CHURN_ROUNDS}, min: ${MIN_CONTAINER_CHURN_ROUNDS})`,
  '',
  'Modes:',
  '  --mode counts|timing|all|ab   Default: all (or ab when --base-dist/--head-dist set)',
  '  --base-dist DIR               Base production dist for ABBA A/B comparison',
  '  --head-dist DIR               Head production dist for ABBA A/B comparison',
  '',
  'Options:',
  '  --dist DIR                    Production build dir (default: packages/node/dist)',
  '  --instrumented-dist DIR       Instrumented build dir (default: packages/node/.dist-instrumented)',
  '  --skip-build                  Reuse existing --instrumented-dist without rebuilding it',
  '  --trials N                    Trials for counts/timing (default: 1; >= 2 for --write-baseline)',
  '  --node-trials N               Trials for Node v24.23.0 reference (default: --trials)',
  '  --pairs N                     Pairs for ABBA A/B mode (default: 4; >= 4 required for a verdict)',
  '  --baseline FILE               Default baseline JSON for --check/--write-baseline (per-scenario default)',
  '  --check [FILE]                Check work counts against baseline JSON (exit 2 on regression only)',
  '  --max-check-trials N          Max total trials when --check retries regressions (default: 3)',
  '  --summary-out FILE            Append Markdown --check summary (e.g. $GITHUB_STEP_SUMMARY)',
  '  --write-baseline [FILE]       Write baseline JSON with measured tolerances (needs --trials >= 2)',
  '  --tolerance-multiplier N      Multiplier on observed half-spread (default: 2)',
  '  --skip-node                   Skip ordinary Node v24.23.0 reference in timing/all mode',
  '  --oracle PATH                 Path to Node v24.23.0 binary (default: NODE_ORACLE_BIN or pinned)',
  '  --cache-dir DIR               Fixture install cache outside repo',
  '  --reinstall                   Force fresh npm ci of the fixture',
  '  --port N                      Base port (host=N, preview=N+1, node=N+2; default: 4696)',
  '  --memory-interval-ms N        /proc PSS sampling interval in ms (default: 500)',
  '  --max-load N                  1m load-average warning threshold (default: max(2, cpus*0.25))',
  '  --max-cal-ms N                Warn when pre/post CPU calibration exceeds N ms (default: off)',
  '  --cal-drift-pct N             Warn when |after - before| / before * 100 > N (default: off)',
  '  --cooldown-load N             Wait until 1m load <= N before start and between trials/pairs',
  `  --cooldown-timeout-s N        Max wait per cooldown in seconds (default: ${DEFAULT_COOLDOWN_TIMEOUT_S}; needs --cooldown-load)`,
  `  --skip-if-slow                Exit ${HOST_UNHEALTHY_EXIT_CODE} on --max-cal-ms, --cal-drift-pct, or cooldown timeout`,
  '                                (skips before browser launch on pre-run failure; keeps completed runs)',
  '  --json-out FILE               Write full JSON report',
  '  --verbose                     Print Astro stdout/stderr and browser console lines',
  '  -h, --help                    Show this help',
].join('\n');

function parseArgs(argv) {
  const cpus = os.availableParallelism();
  const opts = {
    scenario: 'astro',
    edits: DEFAULT_EDIT_SESSION_EDITS,
    editsExplicit: false,
    rounds: DEFAULT_CONTAINER_CHURN_ROUNDS,
    roundsExplicit: false,
    mode: null,
    distDir: defaultDistDir,
    instrumentedDistDir: defaultInstrumentedDir,
    baseDistDir: null,
    headDistDir: null,
    skipBuild: false,
    trials: 1,
    nodeTrials: null,
    pairs: 4,
    baselinePath: null,
    checkPath: null,
    maxCheckTrials: null,
    summaryOut: null,
    writeBaselinePath: null,
    toleranceMultiplier: 2,
    skipNode: false,
    oracleBin: process.env.NODE_ORACLE_BIN || defaultOracleBin,
    cacheRoot: defaultCacheRoot,
    reinstall: false,
    port: Number(process.env.PORT) || 4696,
    memoryIntervalMs: 500,
    maxLoad: defaultMaxLoad(cpus),
    maxCalMs: null,
    calDriftPct: null,
    cooldownLoad: null,
    cooldownTimeoutS: DEFAULT_COOLDOWN_TIMEOUT_S,
    cooldownTimeoutExplicit: false,
    skipIfSlow: false,
    jsonOut: null,
    verbose: false,
  };

  const needValue = (flag, value) => {
    if (value === undefined || value === '') throw new Error(`${flag} requires a value`);
    return value;
  };
  const optionalPath = (next, fallback) => {
    if (next !== undefined && !next.startsWith('-'))
      return { path: path.resolve(next), consumed: true };
    return { path: fallback, consumed: false };
  };

  let checkRequested = false;
  let writeBaselineRequested = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--scenario') opts.scenario = needValue(arg, argv[++i]);
    else if (arg === '--edits') {
      opts.edits = Number(needValue(arg, argv[++i]));
      opts.editsExplicit = true;
    } else if (arg === '--rounds') {
      opts.rounds = Number(needValue(arg, argv[++i]));
      opts.roundsExplicit = true;
    } else if (arg === '--mode') opts.mode = needValue(arg, argv[++i]);
    else if (arg === '--dist') opts.distDir = path.resolve(needValue(arg, argv[++i]));
    else if (arg === '--instrumented-dist')
      opts.instrumentedDistDir = path.resolve(needValue(arg, argv[++i]));
    else if (arg === '--base-dist') opts.baseDistDir = path.resolve(needValue(arg, argv[++i]));
    else if (arg === '--head-dist') opts.headDistDir = path.resolve(needValue(arg, argv[++i]));
    else if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--trials') opts.trials = Number(needValue(arg, argv[++i]));
    else if (arg === '--node-trials') opts.nodeTrials = Number(needValue(arg, argv[++i]));
    else if (arg === '--pairs') opts.pairs = Number(needValue(arg, argv[++i]));
    else if (arg === '--baseline') opts.baselinePath = path.resolve(needValue(arg, argv[++i]));
    else if (arg === '--check') {
      checkRequested = true;
      const picked = optionalPath(argv[i + 1], null);
      opts.checkPath = picked.path;
      if (picked.consumed) i++;
    } else if (arg === '--max-check-trials') {
      opts.maxCheckTrials = Number(needValue(arg, argv[++i]));
    } else if (arg === '--summary-out') {
      opts.summaryOut = path.resolve(needValue(arg, argv[++i]));
    } else if (arg === '--write-baseline') {
      writeBaselineRequested = true;
      const picked = optionalPath(argv[i + 1], null);
      opts.writeBaselinePath = picked.path;
      if (picked.consumed) i++;
    } else if (arg === '--tolerance-multiplier')
      opts.toleranceMultiplier = Number(needValue(arg, argv[++i]));
    else if (arg === '--skip-node') opts.skipNode = true;
    else if (arg === '--oracle') opts.oracleBin = needValue(arg, argv[++i]);
    else if (arg === '--cache-dir') opts.cacheRoot = path.resolve(needValue(arg, argv[++i]));
    else if (arg === '--reinstall') opts.reinstall = true;
    else if (arg === '--port') opts.port = Number(needValue(arg, argv[++i]));
    else if (arg === '--memory-interval-ms')
      opts.memoryIntervalMs = Number(needValue(arg, argv[++i]));
    else if (arg === '--max-load') opts.maxLoad = Number(needValue(arg, argv[++i]));
    else if (arg === '--max-cal-ms') opts.maxCalMs = Number(needValue(arg, argv[++i]));
    else if (arg === '--cal-drift-pct') opts.calDriftPct = Number(needValue(arg, argv[++i]));
    else if (arg === '--cooldown-load') opts.cooldownLoad = Number(needValue(arg, argv[++i]));
    else if (arg === '--cooldown-timeout-s') {
      opts.cooldownTimeoutS = Number(needValue(arg, argv[++i]));
      opts.cooldownTimeoutExplicit = true;
    } else if (arg === '--skip-if-slow') opts.skipIfSlow = true;
    else if (arg === '--json-out') opts.jsonOut = path.resolve(needValue(arg, argv[++i]));
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!isScenarioName(opts.scenario)) {
    throw new Error(`Invalid --scenario: ${opts.scenario} (expected ${SCENARIO_NAMES.join(', ')})`);
  }
  if (opts.editsExplicit && opts.scenario !== 'edit-session') {
    throw new Error('--edits is only valid with --scenario edit-session');
  }
  if (!Number.isInteger(opts.edits) || opts.edits < MIN_EDIT_SESSION_EDITS) {
    throw new Error(
      `Invalid --edits: ${opts.edits} (expected integer >= ${MIN_EDIT_SESSION_EDITS})`,
    );
  }
  if (opts.roundsExplicit && opts.scenario !== 'container-churn') {
    throw new Error('--rounds is only valid with --scenario container-churn');
  }
  if (!Number.isInteger(opts.rounds) || opts.rounds < MIN_CONTAINER_CHURN_ROUNDS) {
    throw new Error(
      `Invalid --rounds: ${opts.rounds} (expected integer >= ${MIN_CONTAINER_CHURN_ROUNDS})`,
    );
  }
  const resolvedDefaultBaseline =
    opts.baselinePath ?? path.join(scriptDir, SCENARIO_BASELINE_FILES[opts.scenario]);
  if (checkRequested && opts.checkPath === null) opts.checkPath = resolvedDefaultBaseline;
  if (writeBaselineRequested && opts.writeBaselinePath === null) {
    opts.writeBaselinePath = resolvedDefaultBaseline;
  }

  if (Boolean(opts.baseDistDir) !== Boolean(opts.headDistDir)) {
    throw new Error('Both --base-dist and --head-dist must be provided together');
  }
  if (opts.mode === null) {
    opts.mode = opts.baseDistDir ? 'ab' : 'all';
  }
  if (!['counts', 'timing', 'all', 'ab'].includes(opts.mode)) {
    throw new Error(`Invalid --mode: ${opts.mode} (expected counts, timing, all, or ab)`);
  }
  if (opts.mode === 'ab' && (!opts.baseDistDir || !opts.headDistDir)) {
    throw new Error('--mode ab requires --base-dist DIR and --head-dist DIR');
  }
  if (opts.mode !== 'ab' && opts.baseDistDir) {
    throw new Error('--base-dist and --head-dist are only valid with --mode ab');
  }
  if (!Number.isInteger(opts.trials) || opts.trials < 1) {
    throw new Error(`Invalid --trials: ${opts.trials}`);
  }
  if (opts.nodeTrials === null) opts.nodeTrials = opts.trials;
  if (!Number.isInteger(opts.nodeTrials) || opts.nodeTrials < 1) {
    throw new Error(`Invalid --node-trials: ${opts.nodeTrials}`);
  }
  if (!Number.isInteger(opts.pairs) || opts.pairs < 1) {
    throw new Error(`Invalid --pairs: ${opts.pairs}`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65530) {
    throw new Error(`Invalid --port: ${opts.port}`);
  }
  if (!Number.isInteger(opts.memoryIntervalMs) || opts.memoryIntervalMs < 25) {
    throw new Error(`Invalid --memory-interval-ms: ${opts.memoryIntervalMs}`);
  }
  if (!Number.isFinite(opts.maxLoad) || opts.maxLoad <= 0) {
    throw new Error(`Invalid --max-load: ${opts.maxLoad}`);
  }
  if (opts.maxCalMs !== null && (!Number.isFinite(opts.maxCalMs) || opts.maxCalMs <= 0)) {
    throw new Error(`Invalid --max-cal-ms: ${opts.maxCalMs}`);
  }
  if (opts.calDriftPct !== null && (!Number.isFinite(opts.calDriftPct) || opts.calDriftPct <= 0)) {
    throw new Error(`Invalid --cal-drift-pct: ${opts.calDriftPct}`);
  }
  if (
    opts.cooldownLoad !== null &&
    (!Number.isFinite(opts.cooldownLoad) || opts.cooldownLoad <= 0)
  ) {
    throw new Error(`Invalid --cooldown-load: ${opts.cooldownLoad}`);
  }
  if (opts.cooldownTimeoutExplicit && opts.cooldownLoad === null) {
    throw new Error('--cooldown-timeout-s requires --cooldown-load');
  }
  if (!Number.isFinite(opts.cooldownTimeoutS) || opts.cooldownTimeoutS < 0) {
    throw new Error(`Invalid --cooldown-timeout-s: ${opts.cooldownTimeoutS}`);
  }
  if (
    opts.skipIfSlow &&
    opts.maxCalMs === null &&
    opts.calDriftPct === null &&
    opts.cooldownLoad === null
  ) {
    throw new Error(
      '--skip-if-slow requires at least one of --max-cal-ms, --cal-drift-pct, or --cooldown-load',
    );
  }
  if (!Number.isFinite(opts.toleranceMultiplier) || opts.toleranceMultiplier < 1) {
    throw new Error(`Invalid --tolerance-multiplier: ${opts.toleranceMultiplier}`);
  }
  const runsCounts = opts.mode === 'counts' || opts.mode === 'all';
  if ((opts.checkPath || opts.writeBaselinePath) && !runsCounts) {
    throw new Error('--check and --write-baseline require --mode counts or --mode all');
  }
  if (opts.maxCheckTrials !== null) {
    if (!Number.isInteger(opts.maxCheckTrials) || opts.maxCheckTrials < 1) {
      throw new Error(`Invalid --max-check-trials: ${opts.maxCheckTrials}`);
    }
    if (opts.maxCheckTrials < opts.trials) {
      throw new Error(
        `--max-check-trials (${opts.maxCheckTrials}) must be >= --trials (${opts.trials})`,
      );
    }
  } else {
    opts.maxCheckTrials = Math.max(opts.trials, DEFAULT_MAX_CHECK_TRIALS);
  }
  if (opts.summaryOut && !opts.checkPath) {
    throw new Error('--summary-out requires --check');
  }
  if (opts.writeBaselinePath && opts.trials < 2) {
    throw new Error(
      `--write-baseline requires --trials >= 2 to measure run-to-run variation (got ${opts.trials})`,
    );
  }
  return opts;
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readLoadAvg() {
  const [l1, l5, l15] = os.loadavg();
  return [round(l1, 2), round(l5, 2), round(l15, 2)];
}

function formatMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'n/a';
  if (Math.abs(ms) >= 1000) return `${(ms / 1000).toFixed(2)} s (${Math.round(ms)} ms)`;
  return `${ms.toFixed(1)} ms`;
}

function formatShortMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'n/a';
  return `${ms.toFixed(1)} ms`;
}

function formatMiB(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'n/a';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatSigned(value, unit, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)} ${unit}`;
}

function gitShortCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// Build verification and instrumented build
// ---------------------------------------------------------------------------

function inspectDistDir(dir) {
  if (!fs.existsSync(dir) || !fs.existsSync(path.join(dir, 'runtime.js'))) {
    throw new Error(`Build directory is missing runtime.js: ${dir}`);
  }
  const hasMarker = fs.existsSync(path.join(dir, INSTRUMENTED_MARKER));
  const jsFiles = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => ({ name, content: fs.readFileSync(path.join(dir, name), 'utf8') }));
  return detectInstrumentedDist(hasMarker, jsFiles);
}

function assertProductionDist(dir, label) {
  const check = inspectDistDir(dir);
  if (check.instrumented) {
    throw new Error(
      `Refusing to measure timings or memory from instrumented ${label} (${dir}): ${check.reasons.join(', ')}`,
    );
  }
}

function assertInstrumentedDist(dir) {
  const resolved = path.resolve(dir);
  const resolvedProd = path.resolve(defaultDistDir);
  if (resolved === resolvedProd || resolved.startsWith(resolvedProd + path.sep)) {
    throw new Error(`Instrumented build directory must never be ${defaultDistDir}`);
  }
  const check = inspectDistDir(dir);
  if (!check.instrumented) {
    throw new Error(
      `Refusing to collect work counts from uninstrumented build (${dir}); build with --instrument-counters`,
    );
  }
  const markerPath = path.join(dir, INSTRUMENTED_MARKER);
  if (fs.existsSync(markerPath)) {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (marker.countersVersion !== BENCH_COUNTERS_VERSION) {
      throw new Error(
        `Instrumented build countersVersion mismatch in ${dir}: expected ${BENCH_COUNTERS_VERSION}, ` +
          `got ${String(marker.countersVersion)}; rebuild without --skip-build`,
      );
    }
  }
}

function resolveEsbuildWasmPath() {
  try {
    return req.resolve('esbuild-wasm/esbuild.wasm');
  } catch (primaryErr) {
    const workspacePkg = path.join(repoRoot, 'packages/workspace/package.json');
    if (fs.existsSync(workspacePkg)) {
      try {
        return createRequire(workspacePkg).resolve('esbuild-wasm/esbuild.wasm');
      } catch {
        // Fall through to rethrow the primary resolution error.
      }
    }
    throw primaryErr;
  }
}

function buildInstrumentedDist(outDir) {
  console.log(`Building instrumented runtime into ${outDir}...`);
  execFileSync(
    process.execPath,
    [path.join(pkgRoot, 'scripts/build.mjs'), '--instrument-counters', '--outdir', outDir],
    { cwd: pkgRoot, stdio: 'inherit' },
  );
  assertInstrumentedDist(outDir);
}

// ---------------------------------------------------------------------------
// Fixture installation, cache clearing, and bundling
// ---------------------------------------------------------------------------

function resolveNpmBin(oracleBin) {
  const sibling = path.join(path.dirname(oracleBin), 'npm');
  if (fs.existsSync(sibling)) return sibling;
  return 'npm';
}

function verifyOracleNode(oracleBin) {
  if (!fs.existsSync(oracleBin)) {
    throw new Error(
      `Node ${EXPECTED_ORACLE_VERSION} oracle not found at ${oracleBin} (set NODE_ORACLE_BIN or --oracle)`,
    );
  }
  const version = execFileSync(oracleBin, ['-v'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (version !== EXPECTED_ORACLE_VERSION) {
    throw new Error(
      `Expected Node oracle ${EXPECTED_ORACLE_VERSION}, got ${version} from ${oracleBin}`,
    );
  }
  return version;
}

function verifyInstalledFixture(siteDir) {
  const readVer = (pkg) => {
    const p = path.join(siteDir, 'node_modules', pkg, 'package.json');
    if (!fs.existsSync(p)) throw new Error(`Missing installed package ${pkg} in ${siteDir}`);
    return JSON.parse(fs.readFileSync(p, 'utf8')).version;
  };
  const actual = {
    astro: readVer('astro'),
    vite: readVer('vite'),
    rolldown: readVer('rolldown'),
    rolldownWasmBinding: readVer('@rolldown/binding-wasm32-wasi'),
  };
  for (const [key, expected] of Object.entries(EXPECTED_FIXTURE_VERSIONS)) {
    if (actual[key] !== expected) {
      throw new Error(
        `Fixture version mismatch for ${key}: expected ${expected}, got ${actual[key]}`,
      );
    }
  }
  const rolldownScope = path.join(siteDir, 'node_modules', '@rolldown');
  const bindings = fs
    .readdirSync(rolldownScope)
    .filter((name) => name.startsWith('binding-'))
    .sort();
  if (bindings.length !== 1 || bindings[0] !== 'binding-wasm32-wasi') {
    throw new Error(
      `Expected only @rolldown/binding-wasm32-wasi, found: ${bindings.join(', ') || '(none)'}`,
    );
  }
  return actual;
}

async function clearHostAppCaches(siteDir) {
  for (const rel of CACHE_DIRS) {
    await rm(path.join(siteDir, rel), { recursive: true, force: true });
  }
}

async function syncFixtureSources(siteDir) {
  await mkdir(path.join(siteDir, 'src/pages'), { recursive: true });
  await copyFile(
    path.join(fixtureSrcDir, 'astro.config.mjs'),
    path.join(siteDir, 'astro.config.mjs'),
  );
  await writeFile(path.join(siteDir, 'src/pages/index.astro'), INITIAL_INDEX_ASTRO, 'utf8');
  await rm(path.join(siteDir, '__boot-astro.mjs'), { force: true });
}

function verifyInstalledFastifyFixture(siteDir) {
  const p = path.join(siteDir, 'node_modules', 'fastify', 'package.json');
  if (!fs.existsSync(p)) throw new Error(`Missing installed package fastify in ${siteDir}`);
  const actual = { fastify: JSON.parse(fs.readFileSync(p, 'utf8')).version };
  if (actual.fastify !== EXPECTED_FASTIFY_VERSIONS.fastify) {
    throw new Error(
      `Fixture version mismatch for fastify: expected ${EXPECTED_FASTIFY_VERSIONS.fastify}, got ${actual.fastify}`,
    );
  }
  return actual;
}

async function syncFastifyFixtureSources(siteDir) {
  await copyFile(path.join(fastifyFixtureSrcDir, 'server.mjs'), path.join(siteDir, 'server.mjs'));
}

async function ensureFixtureInstalled(opts) {
  const usesFastify = opts.scenario === 'fastify' || opts.scenario === 'container-churn';
  const name = usesFastify ? FASTIFY_FIXTURE_NAME : FIXTURE_NAME;
  const srcDir = usesFastify ? fastifyFixtureSrcDir : fixtureSrcDir;
  const verify = usesFastify ? verifyInstalledFastifyFixture : verifyInstalledFixture;
  const pkgPath = path.join(srcDir, 'package.json');
  const lockPath = path.join(srcDir, 'package-lock.json');
  const pkgSha256 = sha256File(pkgPath);
  const lockSha256 = sha256File(lockPath);
  const resolvedCacheRoot = path.resolve(opts.cacheRoot);
  if (resolvedCacheRoot === repoRoot || resolvedCacheRoot.startsWith(repoRoot + path.sep)) {
    throw new Error(
      `Fixture cache directory must be outside the repository (got ${resolvedCacheRoot})`,
    );
  }
  const siteDir = path.join(resolvedCacheRoot, `${name}-${lockSha256.slice(0, 16)}`);
  const markerPath = path.join(siteDir, FIXTURE_INSTALLED_MARKER);
  const expectedArgs = FIXTURE_INSTALL_ARGS.join(' ');
  let needsInstall = opts.reinstall || !fs.existsSync(markerPath);
  if (!needsInstall) {
    try {
      const marker = JSON.parse(await readFile(markerPath, 'utf8'));
      if (
        marker.pkgSha256 !== pkgSha256 ||
        marker.lockSha256 !== lockSha256 ||
        marker.installArgs !== expectedArgs
      ) {
        needsInstall = true;
      } else {
        verify(siteDir);
      }
    } catch {
      needsInstall = true;
    }
  }

  if (needsInstall) {
    const npmBin = resolveNpmBin(opts.oracleBin);
    console.log(`Installing fixture into ${siteDir} via npm ${expectedArgs}...`);
    await rm(siteDir, { recursive: true, force: true });
    await mkdir(siteDir, { recursive: true });
    await copyFile(pkgPath, path.join(siteDir, 'package.json'));
    await copyFile(lockPath, path.join(siteDir, 'package-lock.json'));
    execFileSync(npmBin, [...FIXTURE_INSTALL_ARGS], {
      cwd: siteDir,
      stdio: 'inherit',
    });
    verify(siteDir);
    await writeFile(
      markerPath,
      `${JSON.stringify({ pkgSha256, lockSha256, installArgs: expectedArgs }, null, 2)}\n`,
      'utf8',
    );
  }

  if (usesFastify) {
    await syncFastifyFixtureSources(siteDir);
  } else {
    await syncFixtureSources(siteDir);
    await clearHostAppCaches(siteDir);
  }
  const versions = verify(siteDir);
  return { name, siteDir, lockSha256, versions, freshlyInstalled: needsInstall };
}

function bundleFixture(siteDir, { requireAstroTemplateDts = true } = {}) {
  const index = [];
  const parts = [];
  const diskTemplateDts = [];
  const skippedDirs = [];
  const skippedSymlinks = [];
  let offset = 0;

  const walk = (folder) => {
    const entries = fs
      .readdirSync(folder, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      const rel = normalizePosixRel(path.relative(siteDir, full));
      if (entry.isDirectory()) {
        if (shouldSkipFixtureDir(rel, entry.name)) {
          skippedDirs.push(rel);
          continue;
        }
        walk(full);
      } else if (entry.isSymbolicLink()) {
        skippedSymlinks.push(rel);
      } else if (entry.isFile()) {
        if (isAstroTemplateDts(rel)) diskTemplateDts.push(rel);
        if (shouldSkipFixtureFile(rel, entry.name)) continue;
        const data = fs.readFileSync(full);
        index.push([`/app/${rel}`, offset, data.length]);
        parts.push(data);
        offset += data.length;
      }
    }
  };

  walk(siteDir);
  if (requireAstroTemplateDts) {
    assertAstroTemplateDtsMounted(
      index.map(([appPath]) => appPath),
      diskTemplateDts,
    );
  }
  if (skippedSymlinks.length > 0) {
    throw new Error(
      `Unexpected symlink(s) outside .bin in fixture: ${skippedSymlinks.slice(0, 5).join(', ')}`,
    );
  }
  const head = Buffer.from(JSON.stringify(index), 'utf8');
  const size = Buffer.alloc(4);
  size.writeUInt32LE(head.length, 0);
  return {
    buffer: Buffer.concat([size, head, ...parts]),
    fileCount: index.length,
    payloadBytes: offset,
    templateDts: diskTemplateDts,
    skippedDirCount: skippedDirs.length,
  };
}

// ---------------------------------------------------------------------------
// Linux /proc PSS sampler
// ---------------------------------------------------------------------------

const hasTaskChildren =
  process.platform === 'linux' &&
  fs.existsSync(`/proc/${process.pid}/task/${process.pid}/children`);

const linuxProcReader = {
  listPids() {
    const out = [];
    for (const name of fs.readdirSync('/proc')) {
      if (/^\d+$/.test(name)) out.push(Number(name));
    }
    return out;
  },
  listChildren(pid) {
    if (!hasTaskChildren) return null;
    let tids;
    try {
      tids = fs.readdirSync(`/proc/${pid}/task`);
    } catch {
      return [];
    }
    const kids = new Set();
    for (const tid of tids) {
      try {
        const text = fs.readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim();
        if (!text) continue;
        for (const token of text.split(/\s+/)) {
          const childPid = Number(token);
          if (Number.isInteger(childPid) && childPid > 0) kids.add(childPid);
        }
      } catch {
        // Thread exited between readdir and read.
      }
    }
    return [...kids];
  },
  readFile(pid, name) {
    try {
      return { ok: true, text: fs.readFileSync(`/proc/${pid}/${name}`, 'utf8') };
    } catch (err) {
      return { ok: false, code: err && typeof err === 'object' ? err.code : undefined };
    }
  },
};

async function readProcFileAsync(pid, name) {
  try {
    return { ok: true, text: await readFile(`/proc/${pid}/${name}`, 'utf8') };
  } catch (err) {
    return { ok: false, code: err && typeof err === 'object' ? err.code : undefined };
  }
}

function canSampleProcPss() {
  if (process.platform !== 'linux') return false;
  try {
    const text = fs.readFileSync('/proc/self/smaps_rollup', 'utf8');
    return /^Pss:\s*\d+\s+kB\s*$/m.test(text);
  } catch {
    return false;
  }
}

function listDirectChildPids(parentPid) {
  const kids = [];
  for (const pid of linuxProcReader.listPids()) {
    const res = linuxProcReader.readFile(pid, 'stat');
    if (!res.ok || res.text === undefined) continue;
    if (parseProcStatPpid(res.text) === parentPid) kids.push(pid);
  }
  return kids.sort((a, b) => a - b);
}

async function launchChromiumWithPid(trackPid) {
  const before = trackPid ? new Set(listDirectChildPids(process.pid)) : null;
  const browser = await chromium.launch({ headless: true });
  if (!trackPid) return { browser, rootPid: null };
  const added = listDirectChildPids(process.pid).filter((pid) => !before.has(pid));
  const candidates = added.filter((pid) => {
    const cmd = linuxProcReader.readFile(pid, 'cmdline');
    if (!cmd.ok || !cmd.text) return false;
    return !cmd.text.includes('--type=') && /chrom|headless_shell/i.test(cmd.text);
  });
  const rootPid = candidates[0] ?? added[0] ?? null;
  if (rootPid === null) {
    await browser.close().catch(() => {});
    throw new Error('Could not locate launched Chromium root PID in /proc');
  }
  return { browser, rootPid };
}

function startPssSampler(initialRootPid, intervalMs) {
  const acc = createPssAccumulator(intervalMs);
  let rootPid = initialRootPid;
  let phase = null;
  let stopped = false;
  let inFlight = null;
  let timer = null;

  const sampleNow = (record = true) => {
    if (rootPid === null) return Promise.resolve(null);
    if (inFlight && record) return inFlight;
    const targetPid = rootPid;
    const targetPhase = phase;
    const t0 = performance.now();
    const tree = listProcessTreePids(targetPid, linuxProcReader);
    // Read smaps_rollup off the main event loop (libuv threadpool) so walking a
    // large renderer's page tables does not stall Playwright timing callbacks.
    const run = Promise.all(
      tree.map(async (pid) => {
        const smaps = await readProcFileAsync(pid, 'smaps_rollup');
        const cmdline = smaps.ok ? await readProcFileAsync(pid, 'cmdline') : { ok: false };
        return { pid, smaps, cmdline };
      }),
    )
      .then((entries) => {
        const sample = buildPssSample(targetPid, entries);
        if (record) acc.record(sample, targetPhase, performance.now() - t0);
        return sample;
      })
      .finally(() => {
        if (inFlight === run) inFlight = null;
      });
    inFlight = run;
    return run;
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      void sampleNow().finally(schedule);
    }, intervalMs);
    timer.unref();
  };

  void sampleNow();
  schedule();
  return {
    setPhase(next) {
      phase = next;
      void sampleNow();
    },
    setRootPid(nextPid) {
      rootPid = nextPid;
      if (nextPid !== null) void sampleNow();
    },
    sampleNow,
    async snapshot({ record = true } = {}) {
      while (inFlight) await inFlight;
      if (rootPid === null) return null;
      return sampleNow(record);
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (inFlight) await inFlight;
      await sampleNow();
      return acc.summary();
    },
  };
}

// ---------------------------------------------------------------------------
// Host + preview HTTP servers and in-page harness
// ---------------------------------------------------------------------------

function buildHostHtml(previewPort) {
  return `<!doctype html>
<meta charset="utf-8" />
<title>@inbrowser/node app benchmark</title>
<script type="module">
  import * as runtime from '/engine/runtime.js';
  const { BrowserContainer } = runtime;

  const COUNTERS_GLOBAL = ${JSON.stringify(BENCH_COUNTERS_GLOBAL)};
  const PREVIEW_PORT = ${previewPort};
  const ASTRO_ENTRY = ${JSON.stringify(ASTRO_CLI_ENTRY)};
  const THREAD_WORKER_PATH = ${JSON.stringify(`/app/${THREAD_WORKER_NAME}`)};
  const THREAD_WORKER_SOURCE = ${JSON.stringify(THREAD_WORKER_SOURCE)};
  const THREAD_RUNNER_PATH = ${JSON.stringify(`/app/${THREAD_RUNNER_NAME}`)};
  const THREAD_RUNNER_SOURCE = ${JSON.stringify(THREAD_RUNNER_SOURCE)};
  const CACHE_DIRS = ${JSON.stringify(CACHE_DIRS)};
  const ANSI_RE = /\\x1b\\[[0-9;?]*[ -/]*[@-~]/g;
  const SCAN_DONE_RE = /vite:deps\\s+Scan completed in\\s+([0-9]+(?:\\.[0-9]+)?)ms/;
  const BUNDLE_START_RE = /vite:deps\\s+creating package\\.json in\\s+(\\S+)/;
  const BUNDLE_DONE_RE = /vite:deps\\s+Dependencies bundled in\\s+([0-9]+(?:\\.[0-9]+)?)ms/;

  let container = null;
  let counters = null;
  let activePhase = null;
  let trackDepBundling = false;
  let depBundlingActive = false;
  const phaseEpochs = Object.create(null);
  let astro = null;
  let scriptProc = null;
  let threadProc = null;
  let cachedBundle = null;

  function pushEpoch(name, epoch) {
    if (!phaseEpochs[name]) phaseEpochs[name] = [];
    phaseEpochs[name].push(epoch);
  }

  function beginPhase(name) {
    activePhase = name;
    if (!counters) return;
    const epoch = counters.advanceEpoch();
    pushEpoch(name, epoch);
    if (depBundlingActive) pushEpoch('dep_bundling', epoch);
  }

  function endPhase() {
    activePhase = null;
    if (!counters) return;
    if (depBundlingActive) {
      const epoch = counters.advanceEpoch();
      pushEpoch('dep_bundling', epoch);
    } else {
      counters.setIdle();
    }
  }

  function onDepBundleStart() {
    if (!trackDepBundling || depBundlingActive) return;
    depBundlingActive = true;
    if (!counters) return;
    const epoch = counters.advanceEpoch();
    pushEpoch('dep_bundling', epoch);
    if (activePhase) pushEpoch(activePhase, epoch);
  }

  function onDepBundleEnd() {
    if (!trackDepBundling || !depBundlingActive) return;
    depBundlingActive = false;
    if (!counters) return;
    if (activePhase) {
      const epoch = counters.advanceEpoch();
      pushEpoch(activePhase, epoch);
    } else {
      counters.setIdle();
    }
  }

  function pumpLines(stream, onLine) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    return (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = pending.indexOf('\\n')) !== -1) {
            const line = pending.slice(0, idx);
            pending = pending.slice(idx + 1);
            onLine(line);
          }
        }
        pending += decoder.decode();
        if (pending.length > 0) onLine(pending);
      } catch {
        // Stream closed on kill/teardown.
      }
    })();
  }

  function stripAnsi(text) {
    return text.replace(ANSI_RE, '');
  }

  window.bench = {
    async bootAndMount(wasmURL, options = {}) {
      const t0 = performance.now();
      const supportsContextWasm = 'CONTEXT_ESBUILD_WASM_VERSION' in runtime;
      container = await BrowserContainer.boot({
        assetBaseURL: '/engine/',
        preview: {
          origin: 'http://{container}-{port}.localhost:' + PREVIEW_PORT,
          embedderPolicy: 'require-corp',
        },
        asyncContext: 'experimental',
        ...(supportsContextWasm && wasmURL ? { contextCompilerWasmURL: wasmURL } : {}),
      });
      const hadCounters = counters !== null;
      counters = globalThis[COUNTERS_GLOBAL] ?? null;
      if (counters) {
        if (activePhase) {
          if (!hadCounters) {
            const epoch = counters.advanceEpoch();
            pushEpoch(activePhase, epoch);
          }
        } else {
          counters.setIdle();
        }
      }
      let bytes;
      let start;
      let index;
      if (options.cacheBundle === true && cachedBundle !== null) {
        bytes = cachedBundle.bytes;
        start = cachedBundle.start;
        index = cachedBundle.index;
      } else {
        const resp = await fetch('/files.bin');
        if (!resp.ok) throw new Error('Failed to fetch /files.bin: HTTP ' + resp.status);
        bytes = new Uint8Array(await resp.arrayBuffer());
        start = 4 + new DataView(bytes.buffer).getUint32(0, true);
        index = JSON.parse(new TextDecoder().decode(bytes.subarray(4, start)));
        if (options.cacheBundle === true) {
          cachedBundle = { bytes, start, index };
        }
      }
      const totalBytes = bytes.byteLength;
      for (let i = 0; i < index.length; i += 400) {
        const batch = Object.create(null);
        const end = Math.min(i + 400, index.length);
        for (let j = i; j < end; j++) {
          const [file, at, size] = index[j];
          batch[file] = bytes.slice(start + at, start + at + size);
        }
        await container.mount(batch);
      }
      bytes = null;
      if (options.mountAstroHelpers !== false) {
        await container.mount({
          [THREAD_WORKER_PATH]: THREAD_WORKER_SOURCE,
          [THREAD_RUNNER_PATH]: THREAD_RUNNER_SOURCE,
        });
      }
      return {
        fileCount: index.length,
        totalBytes,
        bootMountMs: performance.now() - t0,
        hasCounters: counters !== null,
      };
    },

    async clearAppCaches() {
      for (const rel of CACHE_DIRS) {
        await container.fs.rm('/app/' + rel, { recursive: true, force: true });
      }
    },

    async writeIndex(content) {
      await container.fs.writeFile('/app/src/pages/index.astro', content);
    },

    beginPhase,
    endPhase,

    async startAstro({ port, args, env, trackDep, readyPhase, nextPhase, timeoutMs, verbose }) {
      trackDepBundling = Boolean(trackDep);
      depBundlingActive = false;
      const state = {
        child: null,
        ready: false,
        readyMs: null,
        exited: false,
        exitCode: null,
        depEvents: [],
        depOpen: false,
        depWaiters: [],
        logs: [],
      };
      astro = state;

      let resolveReady;
      let rejectReady;
      const readyPromise = new Promise((res, rej) => {
        resolveReady = res;
        rejectReady = rej;
      });

      const recordLog = (stream, line) => {
        if (state.logs.length >= 200) state.logs.shift();
        state.logs.push('[' + stream + '] ' + line);
        if (verbose) console.log('[astro ' + stream + '] ' + line);
      };

      const tSpawn = performance.now();
      const handleLine = (stream, raw) => {
        const clean = stripAnsi(raw);
        const offsetMs = performance.now() - tSpawn;
        recordLog(stream, clean);
        if (clean.includes('[optimizer] bundling dependencies...')) {
          state.depEvents.push({ kind: 'optimizer_notice', offsetMs });
        } else if (clean.includes('vite:deps')) {
          if (/vite:deps\\s+scanning for dependencies\\.\\.\\./.test(clean)) {
            state.depEvents.push({ kind: 'scan_start', offsetMs });
          } else {
            const scan = SCAN_DONE_RE.exec(clean);
            const bStart = BUNDLE_START_RE.exec(clean);
            const bDone = BUNDLE_DONE_RE.exec(clean);
            if (scan) {
              state.depEvents.push({ kind: 'scan_done', durationMs: Number(scan[1]), offsetMs });
            } else if (bStart) {
              state.depEvents.push({ kind: 'bundle_start', dir: bStart[1], offsetMs });
              state.depOpen = true;
              onDepBundleStart();
            } else if (bDone) {
              state.depEvents.push({ kind: 'bundle_done', durationMs: Number(bDone[1]), offsetMs });
            } else if (/vite:deps\\s+dependencies optimized\\b/.test(clean)) {
              state.depEvents.push({ kind: 'optimized', offsetMs });
              state.depOpen = false;
              onDepBundleEnd();
              for (const wake of state.depWaiters.splice(0)) wake();
            }
          }
        }
        if (
          !state.ready &&
          (clean.includes('http://127.0.0.1:' + port) ||
            clean.includes('http://localhost:' + port) ||
            (clean.includes('127.0.0.1:' + port) && /Local/i.test(clean)))
        ) {
          state.ready = true;
          state.readyMs = offsetMs;
          if (nextPhase) beginPhase(nextPhase);
          else endPhase();
          resolveReady(offsetMs);
        }
      };

      beginPhase(readyPhase);
      const child = await container.spawn('node', [ASTRO_ENTRY, ...args], {
        cwd: '/app',
        env,
      });
      state.child = child;
      pumpLines(child.stdoutStream, (line) => handleLine('stdout', line));
      pumpLines(child.stderrStream, (line) => handleLine('stderr', line));
      child.exit.then((code) => {
        state.exited = true;
        state.exitCode = code;
        for (const wake of state.depWaiters.splice(0)) wake();
        if (!state.ready) {
          rejectReady(new Error('Astro exited before ready (code ' + code + '):\\n' + state.logs.slice(-30).join('\\n')));
        }
      });

      const timer = setTimeout(() => {
        if (!state.ready) {
          rejectReady(new Error('Astro timed out waiting for ready after ' + timeoutMs + ' ms:\\n' + state.logs.slice(-30).join('\\n')));
        }
      }, timeoutMs);
      try {
        const readyMs = await readyPromise;
        return { readyMs };
      } finally {
        clearTimeout(timer);
      }
    },

    async preview(port) {
      return container.preview(port);
    },

    async waitForDepBundlingSettle(timeoutMs) {
      if (!astro || !astro.depOpen || astro.exited) return;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        astro.depWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },

    getAstroState() {
      if (!astro) return { depEvents: [], logs: [], exited: true, exitCode: null };
      return {
        depEvents: astro.depEvents.slice(),
        logs: astro.logs.slice(-40),
        exited: astro.exited,
        exitCode: astro.exitCode,
      };
    },

    async stopAstro() {
      const cur = astro;
      astro = null;
      trackDepBundling = false;
      depBundlingActive = false;
      endPhase();
      if (!cur || !cur.child) return;
      try {
        await cur.child.kill();
      } catch {}
      await Promise.race([cur.child.exit, new Promise((r) => setTimeout(r, 10_000))]);
    },

    async startScript({ scriptPath, args, env, readyLine, readyPhase, timeoutMs, verbose }) {
      const state = {
        child: null,
        ready: false,
        exited: false,
        exitCode: null,
        logs: [],
      };
      scriptProc = state;
      let resolveReady;
      let rejectReady;
      const readyPromise = new Promise((res, rej) => {
        resolveReady = res;
        rejectReady = rej;
      });
      const tSpawn = performance.now();
      const handleLine = (stream, raw) => {
        const clean = stripAnsi(raw);
        const offsetMs = performance.now() - tSpawn;
        if (state.logs.length >= 200) state.logs.shift();
        state.logs.push('[' + stream + '] ' + clean);
        if (verbose) console.log('[guest ' + stream + '] ' + clean);
        if (!state.ready && clean.trim() === readyLine) {
          state.ready = true;
          if (readyPhase) endPhase();
          resolveReady(offsetMs);
        }
      };
      if (readyPhase) beginPhase(readyPhase);
      const child = await container.spawn('node', [scriptPath, ...args], {
        cwd: '/app',
        env,
      });
      state.child = child;
      pumpLines(child.stdoutStream, (line) => handleLine('stdout', line));
      pumpLines(child.stderrStream, (line) => handleLine('stderr', line));
      child.exit.then((code) => {
        state.exited = true;
        state.exitCode = code;
        if (!state.ready) {
          rejectReady(new Error('Script exited before ready (code ' + code + '):\\n' + state.logs.slice(-30).join('\\n')));
        }
      });
      const timer = setTimeout(() => {
        if (!state.ready) {
          rejectReady(new Error('Script timed out waiting for ready after ' + timeoutMs + ' ms:\\n' + state.logs.slice(-30).join('\\n')));
        }
      }, timeoutMs);
      try {
        const readyMs = await readyPromise;
        return { readyMs };
      } finally {
        clearTimeout(timer);
      }
    },

    getScriptState() {
      if (!scriptProc) return { logs: [], exited: true, exitCode: null };
      return {
        logs: scriptProc.logs.slice(-40),
        exited: scriptProc.exited,
        exitCode: scriptProc.exitCode,
      };
    },

    async stopScript() {
      const cur = scriptProc;
      scriptProc = null;
      endPhase();
      if (!cur || !cur.child) return;
      try {
        await cur.child.kill();
      } catch {}
      await Promise.race([cur.child.exit, new Promise((r) => setTimeout(r, 10_000))]);
    },

    async startThreadRunner(timeoutMs) {
      endPhase();
      const child = await container.spawn('node', [THREAD_RUNNER_PATH], {
        cwd: '/app',
        stdin: 'pipe',
      });
      if (!child.stdin) throw new Error('Thread runner has no stdin pipe');
      const writer = child.stdin.getWriter();
      const waiters = [];
      const lines = [];
      const errs = [];
      const onLine = (line) => {
        const idx = waiters.findIndex((w) => w.match(line));
        if (idx !== -1) {
          const [w] = waiters.splice(idx, 1);
          w.resolve(line);
        } else {
          lines.push(line);
        }
      };
      pumpLines(child.stdoutStream, onLine);
      pumpLines(child.stderrStream, (line) => errs.push(line));
      const waitLine = (match, label, limitMs) => {
        const existing = lines.findIndex(match);
        if (existing !== -1) return Promise.resolve(lines.splice(existing, 1)[0]);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('Timed out waiting for ' + label + ': ' + errs.join('\\n')));
          }, limitMs);
          const entry = {
            match,
            resolve: (line) => {
              clearTimeout(timer);
              resolve(line);
            },
          };
          waiters.push(entry);
          child.exit.then((code) => {
            clearTimeout(timer);
            reject(new Error('Thread runner exited (' + code + ') waiting for ' + label + ': ' + errs.join('\\n')));
          });
        });
      };
      threadProc = { child, writer, waitLine };
      await waitLine((l) => l.trim() === '__BENCH_THREAD_PARENT_READY__', 'thread parent ready', timeoutMs);
    },

    async runThreadBatch(count, phaseName, timeoutMs) {
      if (!threadProc) throw new Error('Thread runner is not started');
      const prefix = '__BENCH_THREAD_DONE__ ' + count + ' ';
      beginPhase(phaseName);
      try {
        await threadProc.writer.write(new TextEncoder().encode(String(count) + '\\n'));
        const line = await threadProc.waitLine((l) => l.startsWith(prefix), phaseName, timeoutMs);
        const ms = Number(line.slice(prefix.length).trim());
        if (!Number.isFinite(ms)) throw new Error('Invalid thread timing line: ' + line);
        return ms;
      } finally {
        endPhase();
      }
    },

    async stopThreadRunner() {
      const cur = threadProc;
      threadProc = null;
      endPhase();
      if (!cur) return;
      try {
        await cur.writer.write(new TextEncoder().encode('quit\\n'));
        await cur.writer.close();
      } catch {}
      const exited = await Promise.race([
        cur.child.exit.then(() => true),
        new Promise((r) => setTimeout(r, 5000, false)),
      ]);
      if (!exited) {
        try { await cur.child.kill(); } catch {}
      }
    },

    readCounts(phaseNames) {
      if (!counters) throw new Error('Bench counters are not installed in this build');
      const phases = Object.create(null);
      for (const name of phaseNames) {
        phases[name] = counters.readEpochs(phaseEpochs[name] ?? []);
      }
      return { phases, meta: counters.readMeta() };
    },

    mountPreviewFrame(url, name) {
      for (const el of document.querySelectorAll('iframe[data-bench-preview="1"]')) {
        el.remove();
      }
      const frame = document.createElement('iframe');
      frame.setAttribute('data-bench-preview', '1');
      frame.name = name;
      frame.src = url;
      frame.style.width = '320px';
      frame.style.height = '240px';
      document.body.append(frame);
    },

    removePreviewFrame() {
      for (const el of document.querySelectorAll('iframe[data-bench-preview="1"]')) {
        el.remove();
      }
    },

    async readHostDomState() {
      const hostIframes = document.querySelectorAll('iframe').length;
      const previewIframes = document.querySelectorAll('iframe[data-bench-preview="1"]').length;
      const regs = navigator.serviceWorker
        ? await navigator.serviceWorker.getRegistrations()
        : [];
      return {
        hostIframes,
        previewIframes,
        bridgeIframes: hostIframes - previewIframes,
        hostSwRegistrations: regs.length,
      };
    },

    async readResources() {
      if (!container) {
        return { ok: false, closed: true, code: null, error: 'No active container' };
      }
      try {
        const value = await container.resources();
        return { ok: true, closed: false, value };
      } catch (err) {
        return {
          ok: false,
          closed: true,
          code: err && typeof err === 'object' && 'code' in err ? String(err.code) : null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async teardown(options = {}) {
      if (!options.preservePhase) endPhase();
      scriptProc = null;
      astro = null;
      threadProc = null;
      if (!container) return { teardownMs: 0, resourcesAfter: null };
      const cur = container;
      container = null;
      const t0 = performance.now();
      await cur.teardown();
      const teardownMs = performance.now() - t0;
      if (!options.readResourcesAfter) return { teardownMs, resourcesAfter: null };
      try {
        const value = await cur.resources();
        return { teardownMs, resourcesAfter: { ok: true, closed: false, value } };
      } catch (err) {
        return {
          teardownMs,
          resourcesAfter: {
            ok: false,
            closed: true,
            code: err && typeof err === 'object' && 'code' in err ? String(err.code) : null,
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    },
  };
</script>
`;
}

function listenServer(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function startBenchServers({ port, bundleBuffer, esbuildWasmPath, initialDistDir }) {
  const previewPort = port + 1;
  const hostHtml = Buffer.from(buildHostHtml(previewPort), 'utf8');
  const esbuildWasm = esbuildWasmPath ? fs.readFileSync(esbuildWasmPath) : null;
  let activeDistDir = path.resolve(initialDistDir);

  const sendFile = (res, filePath, status = 200) => {
    try {
      const data = fs.readFileSync(filePath);
      res.writeHead(status, {
        'Content-Type': MIME[path.extname(filePath)] ?? 'application/octet-stream',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  };

  const host = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    for (const [k, v] of Object.entries(ISOLATED_HEADERS)) res.setHeader(k, v);
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Service-Worker-Allowed', '/');
    if (pathname === '/') {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(hostHtml);
      return;
    }
    if (pathname === '/files.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(bundleBuffer);
      return;
    }
    if (pathname === '/esbuild.wasm' && esbuildWasm !== null) {
      res.writeHead(200, { 'Content-Type': MIME['.wasm'] });
      res.end(esbuildWasm);
      return;
    }
    if (pathname.startsWith('/engine/')) {
      const rel = pathname.slice('/engine/'.length);
      const target = path.resolve(activeDistDir, rel);
      if (
        target.startsWith(activeDistDir + path.sep) &&
        fs.existsSync(target) &&
        fs.statSync(target).isFile()
      ) {
        sendFile(res, target);
        return;
      }
    }
    res.writeHead(404).end();
  });

  const preview = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    for (const [k, v] of Object.entries(ISOLATED_HEADERS)) res.setHeader(k, v);
    const known =
      pathname === '/__inbrowser_preview_sw.js' || pathname === '/__inbrowser__/bridge.html';
    const rel = known ? pathname.slice(1) : '__inbrowser__/unavailable.html';
    sendFile(res, path.join(activeDistDir, 'preview-origin', rel), known ? 200 : 503);
  });

  await listenServer(host, port);
  try {
    await listenServer(preview, previewPort);
  } catch (err) {
    await closeServer(host);
    throw err;
  }

  return {
    hasEsbuildWasm: esbuildWasm !== null,
    setDistDir(nextDir) {
      activeDistDir = path.resolve(nextDir);
    },
    async close() {
      await Promise.all([closeServer(host), closeServer(preview)]);
    },
  };
}

// ---------------------------------------------------------------------------
// Shared preview navigation & dep-bundling summary
// ---------------------------------------------------------------------------

function summarizeDepEvents(events) {
  const bundleDurations = events.filter((e) => e.kind === 'bundle_done').map((e) => e.durationMs);
  const scanDurations = events.filter((e) => e.kind === 'scan_done').map((e) => e.durationMs);
  const firstStart = events.find((e) => e.kind === 'bundle_start') ?? null;
  const lastOptimized = [...events].reverse().find((e) => e.kind === 'optimized') ?? null;
  const depBundlingMs =
    bundleDurations.length > 0
      ? round(
          bundleDurations.reduce((a, b) => a + b, 0),
          2,
        )
      : null;
  const depScanMs =
    scanDurations.length > 0
      ? round(
          scanDurations.reduce((a, b) => a + b, 0),
          2,
        )
      : null;
  const wallWindowMs =
    firstStart && lastOptimized && lastOptimized.offsetMs >= firstStart.offsetMs
      ? round(lastOptimized.offsetMs - firstStart.offsetMs, 2)
      : null;
  return {
    detected: bundleDurations.length > 0,
    depBundlingMs,
    depScanMs,
    bundleRuns: bundleDurations.length,
    startOffsetMs: firstStart ? round(firstStart.offsetMs, 1) : null,
    optimizedOffsetMs: lastOptimized ? round(lastOptimized.offsetMs, 1) : null,
    wallWindowMs,
    sawOptimizerNotice: events.some((e) => e.kind === 'optimizer_notice'),
  };
}

async function openAndLoadPreview(context, url, verbose) {
  const previewPage = await context.newPage();
  let viteConnected = false;
  let wakeVite = null;
  previewPage.on('console', (msg) => {
    const text = msg.text();
    if (/\[vite\]\s*connected/i.test(text)) {
      viteConnected = true;
      if (wakeVite) wakeVite();
    }
    if (verbose) console.log(`[preview ${msg.type()}] ${text}`);
  });
  previewPage.on('pageerror', (err) => {
    if (verbose) console.log(`[preview pageerror] ${err.stack ?? err.message}`);
  });

  const tNav = performance.now();
  const resp = await previewPage.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout: PAGE_TIMEOUT_MS,
  });
  const status = resp ? resp.status() : null;
  if (status !== 200) {
    await previewPage.close().catch(() => {});
    throw new Error(`Expected HTTP 200 from ${url}, got ${status}`);
  }
  await previewPage
    .locator('h1', { hasText: INITIAL_HEADING })
    .waitFor({ state: 'visible', timeout: 30_000 });
  const pageMs = round(performance.now() - tNav, 2);

  await previewPage.waitForLoadState('load', { timeout: SETTLE_TIMEOUT_MS }).catch(() => {});
  if (!viteConnected) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, VITE_CONNECT_TIMEOUT_MS);
      wakeVite = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  return { previewPage, pageMs, viteConnected };
}

// ---------------------------------------------------------------------------
// Tab trial (either counts-only on instrumented build OR timing+memory on prod)
// ---------------------------------------------------------------------------

async function runTabTrial({ label, distDir, servers, port, kind, memoryIntervalMs, verbose }) {
  const collectCounts = kind === 'counts';
  const collectTiming = kind === 'timing';
  if (collectCounts) assertInstrumentedDist(distDir);
  if (collectTiming) assertProductionDist(distDir, label);

  servers.setDistDir(distDir);
  const loadBefore = readLoadAvg();
  const trackMemory = collectTiming && canSampleProcPss();
  const { browser, rootPid } = await launchChromiumWithPid(trackMemory);
  const chromiumVersion = browser.version();
  const sampler = trackMemory ? startPssSampler(rootPid, memoryIntervalMs) : null;
  const context = await browser.newContext();
  const page = await context.newPage();
  if (verbose) {
    page.on('console', (msg) => console.log(`[host ${msg.type()}] ${msg.text()}`));
    page.on('pageerror', (err) => console.log(`[host pageerror] ${err.stack ?? err.message}`));
  }

  const hostUrl = `http://localhost:${port}/`;
  const wasmUrl = servers.hasEsbuildWasm ? `http://localhost:${port}/esbuild.wasm` : null;
  const args = astroDevArgs(ASTRO_GUEST_PORT);
  const env = { ASTRO_TELEMETRY_DISABLED: '1', ...DIAGNOSTIC_ENV };

  try {
    sampler?.setPhase('boot_mount');
    await page.goto(hostUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => Boolean(window.bench), { timeout: 30_000 });
    const boot1 = await page.evaluate((u) => window.bench.bootAndMount(u), wasmUrl);
    if (boot1.hasCounters !== collectCounts) {
      throw new Error(
        `Runtime counter mismatch for ${label}: expected hasCounters=${collectCounts}, got ${boot1.hasCounters}`,
      );
    }
    await page.evaluate(() => window.bench.clearAppCaches());

    // 1. First start (cold)
    sampler?.setPhase('server_ready');
    const tFirstSpawn = performance.now();
    const start1 = await page.evaluate((cfg) => window.bench.startAstro(cfg), {
      port: ASTRO_GUEST_PORT,
      args,
      env,
      trackDep: true,
      readyPhase: 'server_ready',
      nextPhase: 'first_page',
      timeoutMs: READY_TIMEOUT_MS,
      verbose,
    });

    sampler?.setPhase('first_page');
    const previewUrl1 = await page.evaluate((p) => window.bench.preview(p), ASTRO_GUEST_PORT);
    const firstNav = await openAndLoadPreview(context, previewUrl1, verbose);
    const spawnToFirstPageMs = round(performance.now() - tFirstSpawn, 2);
    await page.evaluate((ms) => window.bench.waitForDepBundlingSettle(ms), SETTLE_TIMEOUT_MS);
    await page.evaluate(() => window.bench.endPhase());

    if (!firstNav.viteConnected) {
      throw new Error('Vite HMR client did not report [vite] connected before edit_to_visible');
    }

    // 2. Edit to visible (HMR)
    sampler?.setPhase('edit_to_visible');
    await page.evaluate(() => window.bench.beginPhase('edit_to_visible'));
    const tEdit = performance.now();
    await page.evaluate((text) => window.bench.writeIndex(text), UPDATED_INDEX_ASTRO);
    await firstNav.previewPage
      .locator('h1', { hasText: UPDATED_HEADING })
      .waitFor({ state: 'visible', timeout: EDIT_TIMEOUT_MS });
    const editMs = round(performance.now() - tEdit, 2);
    await firstNav.previewPage.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});
    await page.evaluate(() => window.bench.endPhase());

    const astro1 = await page.evaluate(() => window.bench.getAstroState());
    const dep1 = summarizeDepEvents(astro1.depEvents);
    await firstNav.previewPage.close().catch(() => {});
    sampler?.setPhase(null);
    await page.evaluate(() => window.bench.stopAstro());

    // 3. Second start in the same page (warm .astro and node_modules/.vite)
    await page.evaluate((text) => window.bench.writeIndex(text), INITIAL_INDEX_ASTRO);
    sampler?.setPhase('second_start_ready');
    const start2 = await page.evaluate((cfg) => window.bench.startAstro(cfg), {
      port: ASTRO_GUEST_PORT,
      args,
      env,
      trackDep: false,
      readyPhase: 'second_start_ready',
      nextPhase: 'second_start_page',
      timeoutMs: READY_TIMEOUT_MS,
      verbose,
    });

    sampler?.setPhase('second_start_page');
    const previewUrl2 = await page.evaluate((p) => window.bench.preview(p), ASTRO_GUEST_PORT);
    const secondNav = await openAndLoadPreview(context, previewUrl2, verbose);
    await page.evaluate((ms) => window.bench.waitForDepBundlingSettle(ms), SETTLE_TIMEOUT_MS);
    await page.evaluate(() => window.bench.endPhase());
    const astro2 = await page.evaluate(() => window.bench.getAstroState());
    const dep2 = summarizeDepEvents(astro2.depEvents);
    await secondNav.previewPage.close().catch(() => {});
    sampler?.setPhase(null);
    await page.evaluate(() => window.bench.stopAstro());

    const page1Counts = collectCounts
      ? await page.evaluate(() =>
          window.bench.readCounts([
            'server_ready',
            'first_page',
            'dep_bundling',
            'edit_to_visible',
            'second_start_ready',
            'second_start_page',
          ]),
        )
      : null;

    // 4. Start after page reload (same browser context/origin storage, cold app caches)
    sampler?.setPhase('reload_boot_mount');
    await page.evaluate(() => window.bench.teardown());
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => Boolean(window.bench), { timeout: 30_000 });
    const boot2 = await page.evaluate((u) => window.bench.bootAndMount(u), wasmUrl);
    if (boot2.hasCounters !== collectCounts) {
      throw new Error(
        `Runtime counter mismatch after reload for ${label}: expected ${collectCounts}, got ${boot2.hasCounters}`,
      );
    }
    await page.evaluate(() => window.bench.clearAppCaches());

    sampler?.setPhase('reload_start_ready');
    const start3 = await page.evaluate((cfg) => window.bench.startAstro(cfg), {
      port: ASTRO_GUEST_PORT,
      args,
      env,
      trackDep: false,
      readyPhase: 'reload_start_ready',
      nextPhase: 'reload_start_page',
      timeoutMs: READY_TIMEOUT_MS,
      verbose,
    });

    sampler?.setPhase('reload_start_page');
    const previewUrl3 = await page.evaluate((p) => window.bench.preview(p), ASTRO_GUEST_PORT);
    const reloadNav = await openAndLoadPreview(context, previewUrl3, verbose);
    await page.evaluate((ms) => window.bench.waitForDepBundlingSettle(ms), SETTLE_TIMEOUT_MS);
    await page.evaluate(() => window.bench.endPhase());
    await reloadNav.previewPage.close().catch(() => {});
    sampler?.setPhase(null);
    await page.evaluate(() => window.bench.stopAstro());

    // 5. Thread startup probes with asyncContext: 'experimental' (#245)
    await page.evaluate((ms) => window.bench.startThreadRunner(ms), THREAD_TIMEOUT_MS);
    sampler?.setPhase('thread_start_1');
    const thread1Ms = await page.evaluate(
      (ms) => window.bench.runThreadBatch(1, 'thread_start_1', ms),
      THREAD_TIMEOUT_MS,
    );
    sampler?.setPhase('thread_start_8');
    const thread8Ms = await page.evaluate(
      (ms) => window.bench.runThreadBatch(8, 'thread_start_8', ms),
      THREAD_TIMEOUT_MS,
    );
    sampler?.setPhase(null);
    await page.evaluate(() => window.bench.stopThreadRunner());

    const page2Counts = collectCounts
      ? await page.evaluate(() =>
          window.bench.readCounts([
            'reload_start_ready',
            'reload_start_page',
            'thread_start_1',
            'thread_start_8',
          ]),
        )
      : null;

    await page.evaluate(() => window.bench.teardown());
    const memory = sampler ? await sampler.stop() : null;
    const loadAfter = readLoadAvg();

    return {
      label,
      kind,
      ok: true,
      chromiumVersion,
      loadBefore,
      loadAfter,
      // Never emit timings or memory from an instrumented build.
      timingsMs: collectTiming
        ? {
            server_ready: round(start1.readyMs, 2),
            first_page: firstNav.pageMs,
            dep_bundling: dep1.depBundlingMs,
            edit_to_visible: editMs,
            second_start_ready: round(start2.readyMs, 2),
            second_start_page: secondNav.pageMs,
            reload_start_ready: round(start3.readyMs, 2),
            reload_start_page: reloadNav.pageMs,
            thread_start_1: round(thread1Ms, 2),
            thread_start_8: round(thread8Ms, 2),
          }
        : null,
      timingMeta: collectTiming
        ? {
            bootMountMs: round(boot1.bootMountMs, 2),
            reloadBootMountMs: round(boot2.bootMountMs, 2),
            spawnToFirstPageSettledMs: spawnToFirstPageMs,
            firstStartDepBundling: dep1,
            secondStartDepBundling: dep2,
          }
        : null,
      memory: collectTiming ? memory : null,
      memoryUnavailableReason:
        collectTiming && !trackMemory
          ? '/proc/<pid>/smaps_rollup is unavailable on this host'
          : null,
      counts: collectCounts ? { ...page1Counts.phases, ...page2Counts.phases } : null,
      countsMeta: collectCounts
        ? {
            page1: page1Counts.meta,
            page2: page2Counts.meta,
            depBundlingDetected: dep1.detected,
            depBundlingRuns: dep1.bundleRuns,
          }
        : null,
    };
  } catch (err) {
    const memory = sampler ? await sampler.stop() : null;
    let tail = '';
    try {
      const st = await page.evaluate(() => window.bench?.getAstroState?.());
      if (st?.logs?.length) tail = `\nLast Astro logs:\n${st.logs.slice(-15).join('\n')}`;
    } catch {}
    await page
      .evaluate(async () => {
        try {
          await window.bench?.stopAstro?.();
        } catch {}
        try {
          await window.bench?.stopThreadRunner?.();
        } catch {}
        try {
          await window.bench?.teardown?.();
        } catch {}
      })
      .catch(() => {});
    return {
      label,
      kind,
      ok: false,
      error: `${err instanceof Error ? err.message : String(err)}${tail}`,
      chromiumVersion,
      loadBefore,
      loadAfter: readLoadAvg(),
      timingsMs: null,
      timingMeta: null,
      memory: collectTiming ? memory : null,
      memoryUnavailableReason: null,
      counts: null,
      countsMeta: null,
    };
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Ordinary Node v24.23.0 reference trial
// ---------------------------------------------------------------------------

function attachLineReader(stream, onLine) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    pending += chunk;
    let idx;
    while ((idx = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, idx);
      pending = pending.slice(idx + 1);
      onLine(line);
    }
  });
  stream.on('end', () => {
    if (pending.length > 0) onLine(pending);
  });
}

function cleanNodeEnv() {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? os.homedir(),
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ASTRO_TELEMETRY_DISABLED: '1',
    ...DIAGNOSTIC_ENV,
  };
}

async function startNodeAstro({ oracleBin, siteDir, port, verbose, onSpawn }) {
  const tSpawn = performance.now();
  const child = spawn(oracleBin, [ASTRO_CLI_ENTRY, ...astroDevArgs(port)], {
    cwd: siteDir,
    env: cleanNodeEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid && onSpawn) onSpawn(child.pid);
  const depEvents = [];
  const logs = [];
  const depWaiters = [];
  let depOpen = false;
  let ready = false;
  let exited = false;

  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

  const onLine = (stream, raw) => {
    const clean = stripAnsi(raw);
    const offsetMs = performance.now() - tSpawn;
    if (logs.length >= 200) logs.shift();
    logs.push(`[${stream}] ${clean}`);
    if (verbose) console.log(`[node-astro ${stream}] ${clean}`);
    const ev = parseViteDepsLine(clean);
    if (ev) {
      depEvents.push({ ...ev, offsetMs });
      if (ev.kind === 'bundle_start') depOpen = true;
      if (ev.kind === 'optimized') {
        depOpen = false;
        for (const wake of depWaiters.splice(0)) wake();
      }
    }
    if (!ready && isAstroReadyLine(clean, port)) {
      ready = true;
      resolveReady(round(offsetMs, 2));
    }
  };

  attachLineReader(child.stdout, (line) => onLine('stdout', line));
  attachLineReader(child.stderr, (line) => onLine('stderr', line));

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      for (const wake of depWaiters.splice(0)) wake();
      if (!ready) {
        rejectReady(
          new Error(
            `Node Astro exited before ready (code=${code}, signal=${signal}):\n${logs.slice(-20).join('\n')}`,
          ),
        );
      }
      resolve({ code, signal });
    });
  });

  const timer = setTimeout(() => {
    if (!ready) {
      rejectReady(
        new Error(`Node Astro timed out waiting for ready:\n${logs.slice(-20).join('\n')}`),
      );
    }
  }, READY_TIMEOUT_MS);

  const stop = async () => {
    if (exited) return;
    child.kill('SIGTERM');
    const done = await Promise.race([
      exitPromise.then(() => true),
      new Promise((r) => setTimeout(r, 5000, false)),
    ]);
    if (!done) {
      child.kill('SIGKILL');
      await exitPromise;
    }
  };

  const waitForDepSettle = async (timeoutMs) => {
    if (!depOpen || exited) return;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, timeoutMs);
      depWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  };

  try {
    const readyMs = await readyPromise;
    return { child, readyMs, depEvents, logs, stop, waitForDepSettle };
  } catch (err) {
    await stop();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function runNodeThreadProbe(oracleBin) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'inbrowser-bench-threads-'));
  try {
    await writeFile(path.join(dir, THREAD_WORKER_NAME), THREAD_WORKER_SOURCE, 'utf8');
    await writeFile(path.join(dir, THREAD_RUNNER_NAME), THREAD_RUNNER_SOURCE, 'utf8');
    const child = spawn(oracleBin, [path.join(dir, THREAD_RUNNER_NAME)], {
      cwd: dir,
      env: cleanNodeEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = [];
    const waiters = [];
    const errs = [];
    attachLineReader(child.stdout, (line) => {
      const idx = waiters.findIndex((w) => w.match(line));
      if (idx !== -1) waiters.splice(idx, 1)[0].resolve(line);
      else lines.push(line);
    });
    attachLineReader(child.stderr, (line) => errs.push(line));
    const exitPromise = new Promise((resolve) => child.once('exit', resolve));
    const waitLine = (match, label) => {
      const idx = lines.findIndex(match);
      if (idx !== -1) return Promise.resolve(lines.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Node thread probe timed out on ${label}: ${errs.join('\n')}`)),
          THREAD_TIMEOUT_MS,
        );
        waiters.push({
          match,
          resolve: (line) => {
            clearTimeout(timer);
            resolve(line);
          },
        });
        exitPromise.then((code) => {
          clearTimeout(timer);
          reject(new Error(`Node thread probe exited (${code}) on ${label}: ${errs.join('\n')}`));
        });
      });
    };
    try {
      await waitLine((l) => l.trim() === '__BENCH_THREAD_PARENT_READY__', 'parent ready');
      child.stdin.write('1\n');
      const l1 = await waitLine((l) => l.startsWith('__BENCH_THREAD_DONE__ 1 '), 'thread_start_1');
      child.stdin.write('8\n');
      const l8 = await waitLine((l) => l.startsWith('__BENCH_THREAD_DONE__ 8 '), 'thread_start_8');
      child.stdin.end('quit\n');
      await exitPromise;
      return {
        thread1Ms: round(Number(l1.slice('__BENCH_THREAD_DONE__ 1 '.length).trim()), 2),
        thread8Ms: round(Number(l8.slice('__BENCH_THREAD_DONE__ 8 '.length).trim()), 2),
      };
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runNodeTrial({ label, oracleBin, siteDir, nodePort, memoryIntervalMs, verbose }) {
  const loadBefore = readLoadAvg();
  const trackMemory = canSampleProcPss();
  const sampler = trackMemory ? startPssSampler(null, memoryIntervalMs) : null;
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const url = `http://127.0.0.1:${nodePort}/`;
  let server1 = null;
  let server2 = null;

  try {
    // 1. First start (cold: .astro and node_modules/.vite cleared)
    await syncFixtureSources(siteDir);
    await clearHostAppCaches(siteDir);
    sampler?.setPhase('server_ready');
    server1 = await startNodeAstro({
      oracleBin,
      siteDir,
      port: nodePort,
      verbose,
      onSpawn: (pid) => sampler?.setRootPid(pid),
    });
    const ready1Ms = server1.readyMs;

    sampler?.setPhase('first_page');
    const firstNav = await openAndLoadPreview(context, url, verbose);
    await server1.waitForDepSettle(SETTLE_TIMEOUT_MS);
    if (!firstNav.viteConnected) {
      throw new Error(
        'Node Vite HMR client did not report [vite] connected before edit_to_visible',
      );
    }

    // 2. Edit to visible (HMR)
    sampler?.setPhase('edit_to_visible');
    const tEdit = performance.now();
    await writeFile(path.join(siteDir, 'src/pages/index.astro'), UPDATED_INDEX_ASTRO, 'utf8');
    await firstNav.previewPage
      .locator('h1', { hasText: UPDATED_HEADING })
      .waitFor({ state: 'visible', timeout: EDIT_TIMEOUT_MS });
    const editMs = round(performance.now() - tEdit, 2);
    await firstNav.previewPage.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});

    const dep1 = summarizeDepEvents(server1.depEvents);
    await firstNav.previewPage.close().catch(() => {});
    await sampler?.sampleNow();
    sampler?.setRootPid(null);
    await server1.stop();
    server1 = null;

    // 3. Second start (warm .astro and node_modules/.vite, same directory)
    await writeFile(path.join(siteDir, 'src/pages/index.astro'), INITIAL_INDEX_ASTRO, 'utf8');
    sampler?.setPhase('second_start_ready');
    server2 = await startNodeAstro({
      oracleBin,
      siteDir,
      port: nodePort,
      verbose,
      onSpawn: (pid) => sampler?.setRootPid(pid),
    });
    const ready2Ms = server2.readyMs;

    sampler?.setPhase('second_start_page');
    const secondNav = await openAndLoadPreview(context, url, verbose);
    await server2.waitForDepSettle(SETTLE_TIMEOUT_MS);
    const dep2 = summarizeDepEvents(server2.depEvents);
    await secondNav.previewPage.close().catch(() => {});
    await sampler?.sampleNow();
    sampler?.setRootPid(null);
    await server2.stop();
    server2 = null;

    // 4. Thread startup probe
    const threads = await runNodeThreadProbe(oracleBin);
    const memory = sampler ? await sampler.stop() : null;

    return {
      label,
      ok: true,
      loadBefore,
      loadAfter: readLoadAvg(),
      timingsMs: {
        server_ready: ready1Ms,
        first_page: firstNav.pageMs,
        dep_bundling: dep1.depBundlingMs,
        edit_to_visible: editMs,
        second_start_ready: ready2Ms,
        second_start_page: secondNav.pageMs,
        thread_start_1: threads.thread1Ms,
        thread_start_8: threads.thread8Ms,
      },
      timingMeta: {
        firstStartDepBundling: dep1,
        secondStartDepBundling: dep2,
      },
      memory,
    };
  } catch (err) {
    const memory = sampler ? await sampler.stop() : null;
    return {
      label,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      loadBefore,
      loadAfter: readLoadAvg(),
      timingsMs: null,
      timingMeta: null,
      memory,
    };
  } finally {
    if (server1) await server1.stop().catch(() => {});
    if (server2) await server2.stop().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    await syncFixtureSources(siteDir).catch(() => {});
    await clearHostAppCaches(siteDir).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function printHeader(fixture, bundle, opts, editPartition, churnPartition) {
  console.log('\n=== @inbrowser/node app benchmark (bench:app) ===');
  if (opts.scenario !== 'astro') {
    const extra = editPartition
      ? ` (edits=${editPartition.totalEdits}: warmup=${editPartition.warmupCount}, early=${editPartition.earlyCount}, late=${editPartition.lateCount})`
      : churnPartition
        ? ` (rounds=${churnPartition.totalRounds}: round_1=1, rounds_mid=${churnPartition.midCount}, round_last=1; tab-only)`
        : '';
    console.log(`Scenario: ${opts.scenario}${extra}`);
  }
  if (opts.scenario === 'fastify' || opts.scenario === 'container-churn') {
    console.log(`Fixture: ${FASTIFY_FIXTURE_NAME} (fastify ${fixture.versions.fastify})`);
    console.log(`Lockfile sha256: ${fixture.lockSha256}`);
    console.log(`Install cache: ${fixture.siteDir} (npm ${FIXTURE_INSTALL_ARGS.join(' ')})`);
    console.log(
      `Mounted unmodified: ${bundle.fileCount} files, ${(bundle.payloadBytes / (1024 * 1024)).toFixed(1)} MiB ` +
        `(skipped ${bundle.skippedDirCount} .bin/.git/cache dir(s))`,
    );
    console.log(
      `Load threshold (1m): ${opts.maxLoad.toFixed(2)} (cpus=${os.availableParallelism()})`,
    );
    console.log(`\nWorkarounds applied: ${FASTIFY_WORKAROUNDS.length === 0 ? 'none' : ''}`);
    for (const w of FASTIFY_WORKAROUNDS) {
      console.log(`  - [${w.id}] (${w.appliesTo}): ${w.action} Reason: ${w.reason}`);
    }
    const semantics =
      opts.scenario === 'container-churn'
        ? CONTAINER_CHURN_SEMANTICS_SUMMARY
        : FASTIFY_SEMANTICS_SUMMARY;
    console.log('\nScenario semantics:');
    for (const line of semantics) {
      console.log(`  - ${line}`);
    }
    return;
  }
  console.log(
    `Fixture: ${FIXTURE_NAME} (astro ${fixture.versions.astro}, vite ${fixture.versions.vite}, ` +
      `rolldown ${fixture.versions.rolldown}, @rolldown/binding-wasm32-wasi ${fixture.versions.rolldownWasmBinding})`,
  );
  console.log(`Lockfile sha256: ${fixture.lockSha256}`);
  console.log(`Install cache: ${fixture.siteDir} (npm ${FIXTURE_INSTALL_ARGS.join(' ')})`);
  console.log(
    `Mounted unmodified: ${bundle.fileCount} files, ${(bundle.payloadBytes / (1024 * 1024)).toFixed(1)} MiB ` +
      `(skipped ${bundle.skippedDirCount} .bin/.git/cache dir(s); ` +
      `astro/templates .d.ts mounted: ${bundle.templateDts.join(', ')})`,
  );
  console.log(
    `Diagnostic env (tab and node): ${Object.entries(DIAGNOSTIC_ENV)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')}`,
  );
  console.log(
    `Load threshold (1m): ${opts.maxLoad.toFixed(2)} (cpus=${os.availableParallelism()})`,
  );
  console.log('\nWorkarounds applied (no repacking, no Response shim):');
  for (const w of WORKAROUNDS) {
    console.log(`  - [${w.id}] (${w.appliesTo}): ${w.action} Reason: ${w.reason}`);
  }
  const semantics =
    opts.scenario === 'edit-session' ? EDIT_SESSION_SEMANTICS_SUMMARY : START_SEMANTICS_SUMMARY;
  console.log(
    opts.scenario === 'edit-session' ? '\nScenario semantics:' : '\nStart and cache semantics:',
  );
  for (const line of semantics) {
    console.log(`  - ${line}`);
  }
}

function printCountsSummary(countsByPhase, trialCount, distDir, phaseDefs = PHASE_DEFINITIONS) {
  console.log(
    `\n=== Work counts (instrumented build: ${distDir}, ${trialCount} trial(s), median) ===`,
  );
  for (const def of phaseDefs) {
    const c = countsByPhase[def.id];
    if (!c) continue;
    const tag = def.overlapping ? ' [overlapping sub-phase, not additive]' : '';
    console.log(`\n[${def.id}] ${def.label}${tag}`);
    const skipped = c.scalars.context_rewrite_sources - c.scalars.context_rewrite_parsed;
    console.log(
      `  context_rewrite: sources=${c.scalars.context_rewrite_sources}, skipped=${skipped}, ` +
        `parsed=${c.scalars.context_rewrite_parsed}, rewritten=${c.scalars.context_rewrite_rewritten}, ` +
        `bytes_in=${c.scalars.context_rewrite_bytes_in}, bytes_out=${c.scalars.context_rewrite_bytes_out}`,
    );
    console.log(
      `  runtime: guest_processes=${c.scalars.guest_processes_started}, ` +
        `guest_threads=${c.scalars.guest_threads_started}, modules_served=${c.scalars.modules_served}`,
    );
    console.log(
      `  syscalls: total=${c.syscallsTotal} (path_overflow=${c.pathTableOverflow}, epoch_overflow=${c.epochOverflow})`,
    );
    const ops = Object.entries(c.syscalls).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [op, total] of ops) {
      const distinct = c.distinctPaths[op];
      const suffix = distinct !== undefined ? ` (distinct paths: ${distinct})` : '';
      console.log(`    ${op.padEnd(22)} ${String(total).padStart(7)}${suffix}`);
    }
  }
}

function computeMedianTimings(runs) {
  const okRuns = runs.filter((r) => r.ok && r.timingsMs);
  const out = {};
  for (const def of PHASE_DEFINITIONS) {
    const vals = okRuns
      .map((r) => r.timingsMs[def.id])
      .filter((v) => typeof v === 'number' && Number.isFinite(v));
    out[def.id] = vals.length > 0 ? round(median(vals), 2) : null;
  }
  return out;
}

function buildTimingComparison(tabRuns, nodeRuns) {
  const tabMed = computeMedianTimings(tabRuns);
  const nodeMed = nodeRuns ? computeMedianTimings(nodeRuns) : null;
  return PHASE_DEFINITIONS.map((def) => {
    const tabMs = tabMed[def.id] ?? null;
    const nodeMs = nodeMed && def.nodePhase ? (nodeMed[def.nodePhase] ?? null) : null;
    const ratio = tabMs !== null && nodeMs !== null && nodeMs > 0 ? round(tabMs / nodeMs, 2) : null;
    return {
      phase: def.id,
      label: def.label,
      overlapping: def.overlapping,
      tabMedianMs: tabMs,
      nodeMedianMs: nodeMs,
      tabToNodeRatio: ratio,
      note: def.nodeComparisonNote ?? (def.overlapping ? 'overlaps first_page' : null),
    };
  });
}

function printTimingAndMemory(tabRuns, nodeRuns, comparison, distDir, nodeVersion, orderedRuns) {
  const runsInOrder = orderedRuns ?? [...tabRuns, ...(nodeRuns ?? [])];
  console.log(`\n=== Timings (production build: ${distDir}) ===`);
  console.log(`Order: ${runsInOrder.map((r) => r.label).join(', ')}`);
  console.log(
    `${'Phase'.padEnd(22)} ${'Tab median'.padStart(20)} ${`Node ${nodeVersion ?? ''}`.trim().padStart(20)} ${'Tab/Node'.padStart(9)}  Note`,
  );
  for (const row of comparison) {
    const ratioStr = row.tabToNodeRatio !== null ? `${row.tabToNodeRatio.toFixed(2)}x` : 'n/a';
    console.log(
      `${row.phase.padEnd(22)} ${formatMs(row.tabMedianMs).padStart(20)} ${formatMs(row.nodeMedianMs).padStart(20)} ${ratioStr.padStart(9)}  ${row.note ?? ''}`,
    );
  }
  console.log('\nPer-run load averages (1m/5m/15m, execution order):');
  for (const r of runsInOrder) {
    const status = r.ok ? 'OK' : `FAILED (${r.error.split('\n')[0]})`;
    console.log(
      `  ${r.label.padEnd(18)} ${status}  before=[${r.loadBefore.join(', ')}] after=[${r.loadAfter.join(', ')}]`,
    );
  }

  console.log('\n=== Peak memory (production build only, /proc/<pid>/smaps_rollup PSS) ===');
  console.log(MEMORY_ACCOUNTING_SUMMARY);
  for (const r of tabRuns) {
    if (!r.memory) {
      console.log(`  ${r.label}: unavailable (${r.memoryUnavailableReason ?? 'run failed'})`);
      continue;
    }
    const m = r.memory;
    const roles = PROCESS_ROLES.filter((role) => m.atPeakByRole[role].processes > 0)
      .map(
        (role) =>
          `${role}=${formatMiB(m.atPeakByRole[role].pssBytes)} (${m.atPeakByRole[role].processes})`,
      )
      .join(', ');
    console.log(
      `  ${r.label}: peak PSS=${formatMiB(m.peakPssBytes)} (phase=${m.peakPhase ?? 'idle'}, ` +
        `procs=${m.peakProcessCount}, swapPss=${formatMiB(m.peakSwapPssBytes)}, ` +
        `samples=${m.sampleCount} @ ${m.intervalMs}ms, avg=${m.meanSampleMs}ms, ` +
        `permErr=${m.permissionErrorCount}, exited=${m.transientExitCount})`,
    );
    console.log(`    at peak by role: ${roles}`);
  }
  if (nodeRuns) {
    for (const r of nodeRuns) {
      if (!r.memory) continue;
      console.log(
        `  ${r.label} (Node server tree only): peak PSS=${formatMiB(r.memory.peakPssBytes)} ` +
          `(phase=${r.memory.peakPhase ?? 'idle'}, samples=${r.memory.sampleCount}, ` +
          `permErr=${r.memory.permissionErrorCount})`,
      );
    }
  }
}

function formatPValue(p) {
  if (p === null || p === undefined || !Number.isFinite(p)) return 'n/a';
  if (p < 0.0001) return '<0.0001';
  return p.toFixed(4);
}

function printAbReport(
  opts,
  schedule,
  runs,
  analyses,
  loadReport,
  { metricDefs = null, additionalMetrics = null } = {},
) {
  const defById = metricDefs ? new Map(metricDefs.map((d) => [d.id, d])) : null;
  const hasHigher = analyses.some((a) => a.direction === 'higher');
  const familySize = analyses[0]?.familySize ?? 0;
  console.log(
    '\n=== A/B comparison (ABBA, fresh browser + context per run, production builds) ===',
  );
  console.log(`Base (A): ${opts.baseDistDir}`);
  console.log(`Head (B): ${opts.headDistDir}`);
  console.log(`Order: ${schedule.map((s) => s.code).join('')} (${opts.pairs} pair(s))`);
  console.log(
    `Verdict gate: >= ${MIN_AB_PAIRS_FOR_VERDICT} complete pairs, 95% paired-t CI excludes 0, ` +
      `Holm-Bonferroni p_holm < 0.05 (m=${familySize}), and meets per-metric minimum effect.`,
  );
  if (opts.pairs % 2 === 1) {
    console.log(
      'WARNING: odd --pairs count leaves the final pair without a reversed BA counterpart.',
    );
  }
  if (opts.pairs < MIN_AB_PAIRS_FOR_VERDICT) {
    console.log(
      `WARNING: --pairs ${opts.pairs} is below ${MIN_AB_PAIRS_FOR_VERDICT}; all verdicts are refused as "no conclusion (too few pairs)".`,
    );
  }
  console.log('\nRuns (none dropped):');
  for (const r of runs) {
    const flag = r.highLoad ? ' [HIGH LOAD]' : '';
    const status = r.ok ? 'OK' : `FAILED: ${r.error.split('\n')[0]}`;
    console.log(
      `  #${r.runIndex + 1} pair=${r.pairIndex + 1} ${r.code}(${r.arm}) ${status}${flag} ` +
        `load before=[${r.loadBefore.join(', ')}] after=[${r.loadAfter.join(', ')}]`,
    );
  }
  console.log(
    hasHigher
      ? '\nPaired differences (head - base; lower is better unless marked [higher=better]; 95% paired-t CI on mean diff, Holm-adjusted p):'
      : '\nPaired differences (head - base; lower is better; 95% paired-t CI on mean diff, Holm-adjusted p):',
  );
  const nameWidth = defById
    ? Math.max(
        26,
        ...analyses.map((a) => a.metric.length),
        ...(additionalMetrics ?? []).map((item) => item.metric.length),
      )
    : 20;
  for (const a of analyses) {
    const def = defById?.get(a.metric);
    const spec = def
      ? abUnitSpec(def.unit)
      : a.metric === 'peak_pss_bytes'
        ? { divisor: 1024 * 1024, label: 'MiB', digits: 1 }
        : { divisor: 1, label: 'ms', digits: 1 };
    const scale = (v) => (v === null ? null : v / spec.divisor);
    const unit = spec.label;
    const digits = spec.digits;
    const ciStr = a.ci
      ? `[${formatSigned(scale(a.ci.low), unit, digits)}, ${formatSigned(scale(a.ci.high), unit, digits)}] (df=${a.ci.df})`
      : 'n/a';
    const pctStr =
      a.medianPct !== null ? ` (${a.medianPct > 0 ? '+' : ''}${a.medianPct.toFixed(1)}%)` : '';
    let minStr = 'none';
    if (a.minEffect) {
      const scaledAbs = scale(a.minEffect.abs);
      const absDigits = def?.unit === 'bytes_per_round' ? 2 : 1;
      const absStr = Number.isInteger(scaledAbs)
        ? scaledAbs.toFixed(0)
        : scaledAbs.toFixed(absDigits);
      minStr =
        a.signed || a.minEffect.pct === 0
          ? `${absStr} ${unit}`
          : `${absStr} ${unit} & ${a.minEffect.pct.toFixed(1)}%`;
    }
    const dirTag = a.direction === 'higher' ? ' [higher=better]' : '';
    console.log(
      `  ${a.metric.padEnd(nameWidth)} median=${formatSigned(scale(a.medianDiff), unit, digits)}${pctStr}  ` +
        `mean=${formatSigned(scale(a.meanDiff), unit, digits)}  95% CI=${ciStr}  ` +
        `p=${formatPValue(a.pValue)}  p_holm=${formatPValue(a.adjustedPValue)}  ` +
        `min=${minStr}${dirTag}  => ${a.verdictLabel}`,
    );
    if (a.pairs.length > 0) {
      const pairStr = a.pairs
        .map(
          (p) =>
            `p${p.pairIndex + 1}(${p.pairOrder})=${formatSigned(scale(p.diff), unit, digits)}${p.highLoad ? '*' : ''}`,
        )
        .join(', ');
      console.log(`    pairs: ${pairStr}`);
    }
    for (const inc of a.incompletePairs) {
      console.log(`    INCOMPLETE pair ${inc.pairIndex + 1}: ${inc.reason}`);
    }
  }
  if (additionalMetrics && additionalMetrics.length > 0) {
    console.log('\nAdditional non-gated metrics (medians, excluded from Holm family):');
    for (const item of additionalMetrics) {
      console.log(
        `  ${item.metric.padEnd(nameWidth)} base=${formatMetricValue(item.baseMedian, item.unit, item.signed)}  ` +
          `head=${formatMetricValue(item.headMedian, item.unit, item.signed)}`,
      );
    }
  }
  if (loadReport.warnings.length > 0) {
    console.log('\nLoad warnings (* marks pairs containing a high-load run):');
    for (const w of loadReport.warnings) console.log(`  WARNING: ${w}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const isAstro = opts.scenario === 'astro';
  const isFastify = opts.scenario === 'fastify';
  const isEditSession = opts.scenario === 'edit-session';
  const isContainerChurn = opts.scenario === 'container-churn';
  const usesFastifyFixture = isFastify || isContainerChurn;
  const editPartition = isEditSession ? partitionEditSession(opts.edits) : null;
  const churnPartition = isContainerChurn ? partitionContainerChurn(opts.rounds) : null;
  const countPhaseDefs = isFastify
    ? FASTIFY_COUNT_PHASES
    : isEditSession
      ? buildEditSessionCountPhases(editPartition)
      : isContainerChurn
        ? buildContainerChurnCountPhases(churnPartition)
        : PHASE_DEFINITIONS;
  const runsCounts = opts.mode === 'counts' || opts.mode === 'all';
  const runsTiming = opts.mode === 'timing' || opts.mode === 'all';
  const runsAb = opts.mode === 'ab';
  const runsNode = runsTiming && !opts.skipNode && !isContainerChurn;

  // Validate/build everything BEFORE launching any browser so no build ever
  // runs concurrently with a browser or modifies a served output directory.
  if (runsTiming) assertProductionDist(opts.distDir, '--dist');
  if (runsAb) {
    assertProductionDist(opts.baseDistDir, '--base-dist');
    assertProductionDist(opts.headDistDir, '--head-dist');
  }
  if (runsCounts) {
    if (opts.skipBuild) assertInstrumentedDist(opts.instrumentedDistDir);
    else buildInstrumentedDist(opts.instrumentedDistDir);
  }
  const testedDistDirs = [
    ...(runsCounts ? [opts.instrumentedDistDir] : []),
    ...(runsTiming ? [opts.distDir] : []),
    ...(runsAb ? [opts.baseDistDir, opts.headDistDir] : []),
  ];
  const esbuildWasmPath = testedDistDirs.some((dir) =>
    fs.existsSync(path.join(dir, 'context-compiler-worker.js')),
  )
    ? resolveEsbuildWasmPath()
    : null;
  const nodeVersion = runsNode ? verifyOracleNode(opts.oracleBin) : null;

  const fixture = await ensureFixtureInstalled(opts);
  const bundle = bundleFixture(fixture.siteDir, { requireAstroTemplateDts: !usesFastifyFixture });
  printHeader(fixture, bundle, opts, editPartition, churnPartition);

  const scenarioHarness = {
    ASTRO_GUEST_PORT,
    READY_TIMEOUT_MS,
    PAGE_TIMEOUT_MS,
    EDIT_TIMEOUT_MS,
    SETTLE_TIMEOUT_MS,
    VITE_CONNECT_TIMEOUT_MS,
    assertInstrumentedDist,
    assertProductionDist,
    readLoadAvg,
    canSampleProcPss,
    launchChromiumWithPid,
    startPssSampler,
    attachLineReader,
    summarizeDepEvents,
    startNodeAstro,
    syncAstroFixtureSources: syncFixtureSources,
    clearHostAppCaches,
  };

  const dispatchTabTrial = (params) => {
    if (isFastify) return runFastifyTabTrial(scenarioHarness, params);
    if (isEditSession) {
      return runEditSessionTabTrial(scenarioHarness, { ...params, partition: editPartition });
    }
    if (isContainerChurn) {
      return runContainerChurnTabTrial(scenarioHarness, { ...params, partition: churnPartition });
    }
    return runTabTrial(params);
  };
  const dispatchNodeTrial = (params) => {
    if (isFastify) return runFastifyNodeTrial(scenarioHarness, params);
    if (isEditSession) {
      return runEditSessionNodeTrial(scenarioHarness, { ...params, partition: editPartition });
    }
    return runNodeTrial(params);
  };

  const initialDist = runsCounts
    ? opts.instrumentedDistDir
    : runsAb
      ? opts.baseDistDir
      : opts.distDir;

  const report = {
    schemaVersion: 1,
    scenario: opts.scenario,
    ...(editPartition ? { editPartition } : {}),
    ...(churnPartition ? { churnPartition } : {}),
    timestamp: new Date().toISOString(),
    mode: opts.mode,
    environment: {
      platform: `${process.platform}-${process.arch}`,
      cpus: os.availableParallelism(),
      runnerNode: process.version,
      oracleNode: nodeVersion,
      maxLoad: opts.maxLoad,
      countersVersion: BENCH_COUNTERS_VERSION,
      skipIfSlow: opts.skipIfSlow,
      commit: gitShortCommit(),
    },
    fixture: {
      name: fixture.name,
      lockSha256: fixture.lockSha256,
      versions: fixture.versions,
      installArgs: [...FIXTURE_INSTALL_ARGS],
      mountedFiles: bundle.fileCount,
      mountedBytes: bundle.payloadBytes,
      templateDts: bundle.templateDts,
      skippedDirCount: bundle.skippedDirCount,
    },
    workarounds: usesFastifyFixture ? FASTIFY_WORKAROUNDS : WORKAROUNDS,
    diagnosticEnv: usesFastifyFixture ? {} : DIAGNOSTIC_ENV,
    cacheDirs: usesFastifyFixture ? [] : [...CACHE_DIRS],
    startSemantics: isFastify
      ? [...FASTIFY_SEMANTICS_SUMMARY]
      : isEditSession
        ? [...EDIT_SESSION_SEMANTICS_SUMMARY]
        : isContainerChurn
          ? [...CONTAINER_CHURN_SEMANTICS_SUMMARY]
          : [...START_SEMANTICS_SUMMARY],
    memoryAccounting: MEMORY_ACCOUNTING_SUMMARY,
    cpu_calibration: null,
    load_cooldown: null,
    skipped: null,
    counts: null,
    check: null,
    timing: null,
    ab: null,
    loadWarnings: null,
  };

  let hasHarnessFailure = false;
  let hasCountsRegression = false;
  let cooldownAborted = false;
  let skippedReason = null;
  let ranAnyTrial = false;
  let servers = null;
  const allLoadRecords = [];
  const cooldownEntries = [];

  const runCooldown = async (label) => {
    if (opts.cooldownLoad === null) return null;
    const entry = await waitForLoadCooldown(
      {
        label,
        targetLoad: opts.cooldownLoad,
        timeoutMs: opts.cooldownTimeoutS * 1000,
        pollIntervalMs: DEFAULT_COOLDOWN_POLL_MS,
        onWait: ({ load1, targetLoad, remainingMs, poll }) => {
          if (poll === 1 || opts.verbose) {
            console.log(
              `\n[cooldown:${label}] 1m load ${load1.toFixed(2)} > ${targetLoad.toFixed(2)}; ` +
                `waiting (up to ${(remainingMs / 1000).toFixed(0)}s remaining)...`,
            );
          }
        },
      },
      {
        readLoad1: () => os.loadavg()[0],
        now: () => performance.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
    );
    cooldownEntries.push(entry);
    if (entry.timedOut) {
      const msg =
        `Load cooldown (${label}) timed out after ${(entry.waitedMs / 1000).toFixed(1)}s ` +
        `(1m load ${entry.initialLoad1.toFixed(2)} -> ${entry.finalLoad1.toFixed(2)}, target <= ${entry.targetLoad.toFixed(2)}).`;
      console.log(`WARNING: ${msg}`);
      if (opts.skipIfSlow) {
        cooldownAborted = true;
        skippedReason = skippedReason ? `${skippedReason} ${msg}` : msg;
      }
    } else if (entry.polls > 1) {
      console.log(
        `[cooldown:${label}] settled after ${(entry.waitedMs / 1000).toFixed(1)}s ` +
          `(1m load ${entry.initialLoad1.toFixed(2)} -> ${entry.finalLoad1.toFixed(2)}).`,
      );
    }
    return entry;
  };

  try {
    // Pre-run cooldown and pure-CPU calibration run before launching any browser.
    await runCooldown('pre-run');
    const calBefore = runCpuCalibration();
    const preSlowSkip = opts.skipIfSlow && opts.maxCalMs !== null && calBefore.ms > opts.maxCalMs;
    const preCal = evaluateCpuCalibration({
      before: calBefore,
      after: null,
      maxCalMs: opts.maxCalMs,
      maxDriftPct: opts.calDriftPct,
      skipped: preSlowSkip || cooldownAborted,
    });
    report.cpu_calibration = preCal;
    const preTag = preCal.before_slow ? ` [SLOW > ${opts.maxCalMs} ms]` : '';
    console.log(
      `\nCPU calibration (before): ${calBefore.ms.toFixed(2)} ms ` +
        `(iterations=${calBefore.iterations}, sink=${calBefore.sink})${preTag}`,
    );
    for (const w of preCal.warnings) console.log(`  WARNING: ${w}`);

    if (preSlowSkip) {
      const msg =
        `Pre-run CPU calibration ${calBefore.ms.toFixed(2)} ms exceeded ` +
        `--max-cal-ms ${opts.maxCalMs.toFixed(2)} ms.`;
      skippedReason = skippedReason ? `${skippedReason} ${msg}` : msg;
    }

    if (opts.skipIfSlow && (preCal.before_slow || cooldownAborted)) {
      report.skipped = { phase: 'pre-run', reason: skippedReason };
      console.log(
        `\nSKIPPED before launching browser (exit ${HOST_UNHEALTHY_EXIT_CODE}): ${skippedReason}`,
      );
    } else {
      servers = await startBenchServers({
        port: opts.port,
        bundleBuffer: bundle.buffer,
        esbuildWasmPath,
        initialDistDir: initialDist,
      });

      if (runsCounts) {
        const runs = [];
        let hasCountsHarnessFailure = false;
        const runOneCountsTrial = async (denom, isRetry) => {
          const label = `counts-${runs.length + 1}`;
          if (ranAnyTrial) {
            await runCooldown(`before-${label}`);
            if (cooldownAborted) return null;
          }
          ranAnyTrial = true;
          const tag = isRetry ? 'instrumented, retry' : 'instrumented';
          console.log(`\nRunning ${label}/${denom} (${tag})...`);
          const res = await dispatchTabTrial({
            label,
            distDir: opts.instrumentedDistDir,
            servers,
            port: opts.port,
            kind: 'counts',
            memoryIntervalMs: opts.memoryIntervalMs,
            verbose: opts.verbose,
          });
          runs.push(res);
          allLoadRecords.push({ label, loadBefore: res.loadBefore, loadAfter: res.loadAfter });
          if (!res.ok) {
            console.error(`  ${label} FAILED: ${res.error}`);
            hasCountsHarnessFailure = true;
            hasHarnessFailure = true;
          } else {
            const p2 = res.countsMeta.page2
              ? `, page2=${res.countsMeta.page2.pathTableUsed}/${res.countsMeta.page2.pathTableSlots}`
              : '';
            console.log(
              `  ${label} OK (load ${res.loadBefore[0]} -> ${res.loadAfter[0]}, ` +
                `path table page1=${res.countsMeta.page1.pathTableUsed}/${res.countsMeta.page1.pathTableSlots}${p2})`,
            );
          }
          return res;
        };

        for (let i = 0; i < opts.trials; i++) {
          const ran = await runOneCountsTrial(opts.trials, false);
          if (!ran) break;
        }

        const initialOkRuns = runs.filter((r) => r.ok && r.counts);
        if (opts.writeBaselinePath) {
          if (cooldownAborted) {
            console.log(
              `\nSkipping --write-baseline (${opts.writeBaselinePath}): stopped early after load cooldown timeout.`,
            );
          } else {
            if (initialOkRuns.length !== runs.length) {
              throw new Error(
                `Refusing to write baseline because ${runs.length - initialOkRuns.length} of ${runs.length} counts trial(s) failed`,
              );
            }
            const baselineFixture = isFastify
              ? {
                  name: FASTIFY_FIXTURE_NAME,
                  lockSha256: fixture.lockSha256,
                  scenario: 'fastify',
                  fastify: fixture.versions.fastify,
                }
              : isContainerChurn
                ? {
                    name: FASTIFY_FIXTURE_NAME,
                    lockSha256: fixture.lockSha256,
                    scenario: 'container-churn',
                    rounds: opts.rounds,
                    fastify: fixture.versions.fastify,
                  }
                : isEditSession
                  ? {
                      name: FIXTURE_NAME,
                      lockSha256: fixture.lockSha256,
                      scenario: 'edit-session',
                      edits: opts.edits,
                      astro: fixture.versions.astro,
                      vite: fixture.versions.vite,
                      rolldown: fixture.versions.rolldown,
                    }
                  : {
                      name: FIXTURE_NAME,
                      lockSha256: fixture.lockSha256,
                      astro: fixture.versions.astro,
                      vite: fixture.versions.vite,
                      rolldown: fixture.versions.rolldown,
                    };
            const informationalPhases = isFastify
              ? FASTIFY_INFORMATIONAL_COUNT_PHASES
              : isEditSession || isContainerChurn
                ? []
                : ['dep_bundling'];
            const baseline = deriveCountsBaseline(
              initialOkRuns.map((r) => r.counts),
              baselineFixture,
              {
                commit: gitShortCommit(),
                date: new Date().toISOString().slice(0, 10),
                chromium: initialOkRuns[0].chromiumVersion,
                node: process.version,
                platform: `${process.platform}-${process.arch}`,
                cpus: os.availableParallelism(),
              },
              {
                toleranceMultiplier: opts.toleranceMultiplier,
                informationalPhases,
              },
            );
            await writeFile(
              opts.writeBaselinePath,
              `${JSON.stringify(baseline, null, 2)}\n`,
              'utf8',
            );
            console.log(`\nWrote baseline to ${opts.writeBaselinePath}`);
          }
        }

        let check = null;
        if (opts.checkPath) {
          const baseline = JSON.parse(await readFile(opts.checkPath, 'utf8'));
          const evaluate = () => {
            const completed = runs.filter((r) => r.ok && r.counts);
            if (completed.length === 0) return null;
            const tightenCommand = isAstro
              ? undefined
              : `bun run --cwd packages/node bench:app -- --scenario ${opts.scenario}` +
                (isEditSession && opts.edits !== DEFAULT_EDIT_SESSION_EDITS
                  ? ` --edits ${opts.edits}`
                  : '') +
                (isContainerChurn && opts.rounds !== DEFAULT_CONTAINER_CHURN_ROUNDS
                  ? ` --rounds ${opts.rounds}`
                  : '') +
                ' --mode counts --trials 3 --write-baseline';
            return checkCountsTrialsAgainstBaseline(
              completed.map((r) => ({ label: r.label, counts: r.counts })),
              baseline,
              {
                actualLockSha256: fixture.lockSha256,
                actualScenario: opts.scenario,
                ...(isEditSession ? { actualEdits: opts.edits } : {}),
                ...(isContainerChurn ? { actualRounds: opts.rounds } : {}),
                tightenCommand,
                maxTrials: opts.maxCheckTrials,
                initialTrials: opts.trials,
              },
            );
          };
          check = evaluate();
          while (
            !cooldownAborted &&
            shouldRetryCountsCheck({
              hasHarnessFailure: hasCountsHarnessFailure,
              check,
              trialsRun: runs.length,
              maxTrials: opts.maxCheckTrials,
            })
          ) {
            const phases = [...new Set(check.regressions.map((r) => r.phase))].join(', ');
            console.log(
              `\nRetrying counts check (trial ${runs.length + 1}/${opts.maxCheckTrials}) ` +
                `after ${check.regressions.length} regression(s) in ${phases}...`,
            );
            const ran = await runOneCountsTrial(opts.maxCheckTrials, true);
            if (!ran) break;
            check = evaluate();
          }
          report.check = check;
        }

        const okRuns = runs.filter((r) => r.ok && r.counts);
        const medianCounts =
          okRuns.length > 0 ? aggregateMedianCounts(okRuns.map((r) => r.counts)) : null;
        const editDelta =
          isEditSession && medianCounts?.edits_early && medianCounts?.edits_late
            ? computeEditCountsDelta(
                medianCounts.edits_early,
                medianCounts.edits_late,
                editPartition.earlyCount,
                editPartition.lateCount,
              )
            : null;
        const roundDelta =
          isContainerChurn &&
          medianCounts?.round_1 &&
          medianCounts?.rounds_mid &&
          medianCounts?.round_last
            ? computeChurnCountsDelta(
                medianCounts.round_1,
                medianCounts.rounds_mid,
                medianCounts.round_last,
                churnPartition.midCount,
              )
            : null;
        report.counts = {
          distDir: opts.instrumentedDistDir,
          runs,
          median: medianCounts,
          ...(editDelta ? { editDelta } : {}),
          ...(roundDelta ? { roundDelta } : {}),
        };
        if (medianCounts) {
          printCountsSummary(medianCounts, okRuns.length, opts.instrumentedDistDir, countPhaseDefs);
          if (editDelta) printEditCountsDelta(editDelta);
          if (roundDelta) printChurnCountsDelta(roundDelta);
        }

        if (opts.checkPath) {
          if (!check) {
            if (!cooldownAborted) {
              console.error('Baseline check: FAIL (no completed counts run)');
              hasHarnessFailure = true;
            }
          } else {
            console.log(`\n${formatCheckReport(check)}`);
            const checkExit = resolveCountsCheckExitCode({
              hasHarnessFailure: hasCountsHarnessFailure,
              check,
            });
            if (checkExit === 1) hasHarnessFailure = true;
            else if (checkExit === COUNTS_REGRESSION_EXIT_CODE && !cooldownAborted) {
              hasCountsRegression = true;
            }
          }
        }
      }

      if (runsTiming && !cooldownAborted) {
        const timingSchedule = buildInterleavedTimingSchedule(
          opts.trials,
          runsNode ? opts.nodeTrials : 0,
        );
        const tabRuns = [];
        const nodeRuns = runsNode ? [] : null;
        const orderedRuns = [];
        console.log(
          `\nTiming order (${runsNode ? 'interleaved' : 'tab-only'}): ${timingSchedule.map((s) => s.label).join(', ')}`,
        );
        for (const slot of timingSchedule) {
          const { label } = slot;
          if (ranAnyTrial) {
            await runCooldown(`before-${label}`);
            if (cooldownAborted) break;
          }
          ranAnyTrial = true;
          const step = `[${slot.runIndex + 1}/${timingSchedule.length}]`;
          let res;
          if (slot.kind === 'tab') {
            console.log(`\nRunning ${step} ${label}/${opts.trials} (production)...`);
            res = await dispatchTabTrial({
              label,
              distDir: opts.distDir,
              servers,
              port: opts.port,
              kind: 'timing',
              memoryIntervalMs: opts.memoryIntervalMs,
              verbose: opts.verbose,
            });
            tabRuns.push(res);
          } else {
            console.log(
              `\nRunning ${step} ${label}/${opts.nodeTrials} (Node ${nodeVersion} reference)...`,
            );
            res = await dispatchNodeTrial({
              label,
              oracleBin: opts.oracleBin,
              siteDir: fixture.siteDir,
              nodePort: opts.port + 2,
              memoryIntervalMs: opts.memoryIntervalMs,
              verbose: opts.verbose,
            });
            nodeRuns.push(res);
          }
          orderedRuns.push(res);
          allLoadRecords.push({ label, loadBefore: res.loadBefore, loadAfter: res.loadAfter });
          if (!res.ok) {
            console.error(`  ${label} FAILED: ${res.error}`);
            hasHarnessFailure = true;
          } else if (isAstro) {
            console.log(
              `  ${label} OK: ready=${formatShortMs(res.timingsMs.server_ready)}, ` +
                `page=${formatShortMs(res.timingsMs.first_page)}, ` +
                `dep=${formatShortMs(res.timingsMs.dep_bundling)}, ` +
                `edit=${formatShortMs(res.timingsMs.edit_to_visible)}, ` +
                `peakPSS=${formatMiB(res.memory?.peakPssBytes)}, ` +
                `load ${res.loadBefore[0]} -> ${res.loadAfter[0]}`,
            );
          } else {
            console.log(
              `  ${label} OK: ${formatScenarioRunSummary(opts.scenario, res)}, ` +
                `load ${res.loadBefore[0]} -> ${res.loadAfter[0]}`,
            );
          }
        }

        const comparison = isAstro
          ? buildTimingComparison(tabRuns, nodeRuns)
          : buildScenarioComparison(scenarioMetricDefs(opts.scenario), tabRuns, nodeRuns);
        report.timing = {
          distDir: opts.distDir,
          order: timingSchedule.map((s) => s.label),
          tabRuns,
          nodeRuns,
          comparison,
        };
        if (isAstro) {
          printTimingAndMemory(
            tabRuns,
            nodeRuns,
            comparison,
            opts.distDir,
            nodeVersion,
            orderedRuns,
          );
        } else {
          printScenarioTimingAndMemory({
            scenario: opts.scenario,
            tabRuns,
            nodeRuns,
            comparison,
            distDir: opts.distDir,
            nodeVersion,
            orderedRuns,
          });
        }
      }

      if (runsAb && !cooldownAborted) {
        const schedule = buildAbbaSchedule(opts.pairs);
        const runs = [];
        for (const slot of schedule) {
          // Cool down between pairs (not mid-pair) so each A/B pair stays contiguous.
          if (ranAnyTrial && slot.runIndex % 2 === 0) {
            await runCooldown(`before-pair-${slot.pairIndex + 1}`);
            if (cooldownAborted) break;
          }
          ranAnyTrial = true;
          const label = `ab-${slot.runIndex + 1}-p${slot.pairIndex + 1}-${slot.code}`;
          const distDir = slot.arm === 'base' ? opts.baseDistDir : opts.headDistDir;
          console.log(`\nRunning ${label}/${schedule.length} (${slot.arm}: ${distDir})...`);
          const res = await dispatchTabTrial({
            label,
            distDir,
            servers,
            port: opts.port,
            kind: 'timing',
            memoryIntervalMs: opts.memoryIntervalMs,
            verbose: opts.verbose,
          });
          const highLoad = Math.max(res.loadBefore[0], res.loadAfter[0]) > opts.maxLoad;
          runs.push({ ...slot, ...res, highLoad });
          allLoadRecords.push({ label, loadBefore: res.loadBefore, loadAfter: res.loadAfter });
          if (!res.ok) {
            console.error(`  ${label} FAILED: ${res.error}`);
            hasHarnessFailure = true;
          } else if (isAstro) {
            console.log(
              `  ${label} OK: ready=${formatShortMs(res.timingsMs.server_ready)}, ` +
                `page=${formatShortMs(res.timingsMs.first_page)}, ` +
                `peakPSS=${formatMiB(res.memory?.peakPssBytes)}, ` +
                `load ${res.loadBefore[0]} -> ${res.loadAfter[0]}${highLoad ? ' [HIGH LOAD]' : ''}`,
            );
          } else {
            console.log(
              `  ${label} OK: ${formatScenarioRunSummary(opts.scenario, res)}, ` +
                `load ${res.loadBefore[0]} -> ${res.loadAfter[0]}${highLoad ? ' [HIGH LOAD]' : ''}`,
            );
          }
        }
        const abMetricDefs = isFastify
          ? FASTIFY_AB_METRICS
          : isEditSession
            ? EDIT_SESSION_AB_METRICS
            : isContainerChurn
              ? CONTAINER_CHURN_AB_METRICS
              : null;
        const minEffects = isFastify
          ? FASTIFY_AB_MIN_EFFECTS
          : isEditSession
            ? EDIT_SESSION_AB_MIN_EFFECTS
            : isContainerChurn
              ? CONTAINER_CHURN_AB_MIN_EFFECTS
              : AB_MIN_EFFECTS;
        const suiteEntries = abMetricDefs
          ? abMetricDefs.map((def) => ({
              metric: def.id,
              direction: def.direction,
              signed: def.signed,
              runs: runs.map((r) => ({
                runIndex: r.runIndex,
                pairIndex: r.pairIndex,
                arm: r.arm,
                pairOrder: r.pairOrder,
                ok: r.ok,
                error: r.error,
                value: r.metrics?.[def.id] ?? null,
                highLoad: r.highLoad,
              })),
            }))
          : [...PHASE_DEFINITIONS.map((d) => d.id), 'peak_pss_bytes'].map((metric) => ({
              metric,
              runs: runs.map((r) => ({
                runIndex: r.runIndex,
                pairIndex: r.pairIndex,
                arm: r.arm,
                pairOrder: r.pairOrder,
                ok: r.ok,
                error: r.error,
                value:
                  metric === 'peak_pss_bytes'
                    ? (r.memory?.peakPssBytes ?? null)
                    : (r.timingsMs?.[metric] ?? null),
                highLoad: r.highLoad,
              })),
            }));
        const analyses = analyzePairedAbSuite(suiteEntries, {
          minPairs: MIN_AB_PAIRS_FOR_VERDICT,
          minEffects,
        });
        const additionalMetrics = isAstro ? null : buildAdditionalAbMetrics(opts.scenario, runs);
        const loadReport = evaluateLoadWarnings(allLoadRecords, opts.maxLoad);
        report.ab = {
          baseDistDir: opts.baseDistDir,
          headDistDir: opts.headDistDir,
          pairs: opts.pairs,
          order: schedule.map((s) => s.code).join(''),
          minPairsForVerdict: MIN_AB_PAIRS_FOR_VERDICT,
          correction: 'holm',
          alpha: 0.05,
          minEffects,
          runs,
          analyses,
          ...(additionalMetrics ? { additionalMetrics } : {}),
        };
        report.loadWarnings = loadReport;
        printAbReport(opts, schedule, runs, analyses, loadReport, {
          metricDefs: abMetricDefs,
          additionalMetrics,
        });
      } else {
        const loadReport = evaluateLoadWarnings(allLoadRecords, opts.maxLoad);
        report.loadWarnings = loadReport;
        if (loadReport.warnings.length > 0) {
          console.log('\nLoad warnings:');
          for (const w of loadReport.warnings) console.log(`  WARNING: ${w}`);
        }
      }

      if (cooldownAborted && !report.skipped) {
        report.skipped = { phase: 'mid-run', reason: skippedReason };
        console.log(
          `\nSTOPPED remaining trials/pairs (exit ${HOST_UNHEALTHY_EXIT_CODE}, completed runs kept): ${skippedReason}`,
        );
      }

      // Post-run pure-CPU calibration probe (all completed runs are always kept).
      const calAfter = runCpuCalibration();
      const postCal = evaluateCpuCalibration({
        before: calBefore,
        after: calAfter,
        maxCalMs: opts.maxCalMs,
        maxDriftPct: opts.calDriftPct,
        skipped: false,
      });
      report.cpu_calibration = postCal;
      const driftSign = postCal.drift_pct !== null && postCal.drift_pct > 0 ? '+' : '';
      const driftStr =
        postCal.drift_pct !== null
          ? `${driftSign}${postCal.drift_pct.toFixed(2)}%, |drift|=${postCal.abs_drift_pct.toFixed(2)}%`
          : 'n/a';
      console.log(
        `\nCPU calibration (after): ${calAfter.ms.toFixed(2)} ms ` +
          `(before=${calBefore.ms.toFixed(2)} ms, drift=${driftStr}, sink=${calAfter.sink})`,
      );
      for (const w of postCal.warnings) {
        if (!preCal.warnings.includes(w)) console.log(`  WARNING: ${w}`);
      }
    }
  } finally {
    if (servers) await servers.close().catch(() => {});
    if (opts.cooldownLoad !== null) {
      report.load_cooldown = summarizeLoadCooldown(
        opts.cooldownLoad,
        opts.cooldownTimeoutS,
        DEFAULT_COOLDOWN_POLL_MS,
        cooldownEntries,
      );
    }
    if (opts.jsonOut) {
      await mkdir(path.dirname(opts.jsonOut), { recursive: true });
      await writeFile(opts.jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`\nWrote JSON report to ${opts.jsonOut}`);
    }
    if (opts.summaryOut) {
      const failedTrials = (report.counts?.runs ?? [])
        .filter((r) => !r.ok)
        .map((r) => ({ label: r.label, error: r.error ?? 'unknown error' }));
      const summary = formatCheckSummaryMarkdown(report.check, {
        scenario: opts.scenario,
        skippedReason: report.skipped?.reason ?? null,
        failedTrials,
      });
      await mkdir(path.dirname(opts.summaryOut), { recursive: true });
      const needsGap = fs.existsSync(opts.summaryOut) && fs.statSync(opts.summaryOut).size > 0;
      await appendFile(opts.summaryOut, needsGap ? `\n${summary}` : summary, 'utf8');
      console.log(`Appended Markdown summary to ${opts.summaryOut}`);
    }
  }

  const cal = report.cpu_calibration;
  const hostUnhealthy =
    Boolean(cal?.before_slow || cal?.after_slow || cal?.drift_exceeded) ||
    cooldownEntries.some((e) => e.timedOut);
  const exitCode = resolveBenchExitCode({
    hasHarnessFailure,
    hasCountsRegression,
    hostUnhealthy,
    skipIfSlow: opts.skipIfSlow,
  });
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
