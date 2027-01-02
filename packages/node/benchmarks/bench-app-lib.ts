// Pure, isomorphic helpers for packages/node/benchmarks/bench-app.mjs.
// Uses only erasable TypeScript syntax and standard ECMAScript APIs so it runs
// directly in Node 24, Bun, Vitest, and browsers without a build step.

export const FIXTURE_NAME = 'astro-one-page';
export const EXPECTED_ORACLE_VERSION = 'v24.23.0';
export const EXPECTED_FIXTURE_VERSIONS = {
  astro: '7.4.2',
  vite: '8.3.8',
  rolldown: '1.2.19',
  rolldownWasmBinding: '1.2.19',
} as const;

export const FIXTURE_INSTALL_ARGS = [
  'ci',
  '--cpu=wasm32',
  '--os=linux',
  '--ignore-scripts',
] as const;

export const FIXTURE_INSTALLED_MARKER = '.inbrowser-bench-installed.json';
export const INSTRUMENTED_MARKER = '.inbrowser-instrumented.json';
export const BENCH_COUNTERS_VERSION = 2;
export const BENCH_COUNTERS_GLOBAL = '__inbrowserBenchCounters';
export const BENCH_COUNTERS_MESSAGE = 'bench-counters';

export const INITIAL_HEADING = 'Hello from Astro';
export const UPDATED_HEADING = 'Updated from Astro';
export const INITIAL_INDEX_ASTRO = `<h1>${INITIAL_HEADING}</h1>\n`;
export const UPDATED_INDEX_ASTRO = `<h1>${UPDATED_HEADING}</h1>\n`;

/** Astro and Vite cache directories cleared identically on tab and Node. */
export const CACHE_DIRS = ['.astro', 'node_modules/.vite'] as const;

export interface Workaround {
  readonly id: string;
  readonly appliesTo: 'tab' | 'tab and node';
  readonly action: string;
  readonly reason: string;
}

/**
 * Single source of truth for the remaining workarounds applied to the
 * unmodified Astro fixture. Printed in every benchmark report.
 */
export const WORKAROUNDS: readonly Workaround[] = [
  {
    id: 'astro-telemetry-disabled',
    appliesTo: 'tab and node',
    action: 'Set ASTRO_TELEMETRY_DISABLED=1 in the spawned Astro process environment.',
    reason: 'Disables Astro CLI telemetry prompts and outbound telemetry during benchmark runs.',
  },
];

/** Diagnostic environment variable used identically on tab and Node for phase markers. */
export const DIAGNOSTIC_ENV = {
  DEBUG: 'vite:deps',
} as const;

export const ASTRO_CLI_ENTRY = './node_modules/astro/bin/astro.mjs';

export function astroDevArgs(port: number): string[] {
  return ['dev', '--host', '127.0.0.1', '--port', String(port), '--ignore-lock'];
}

export const SCALAR_METRIC_NAMES = [
  'context_rewrite_sources',
  'context_rewrite_parsed',
  'context_rewrite_rewritten',
  'context_rewrite_bytes_in',
  'context_rewrite_bytes_out',
  'guest_processes_started',
  'guest_threads_started',
  'modules_served',
] as const;

export type ScalarMetricName = (typeof SCALAR_METRIC_NAMES)[number];

export interface PhaseDefinition {
  readonly id: string;
  readonly label: string;
  readonly overlapping: boolean;
  readonly nodePhase: string | null;
  readonly nodeComparisonNote?: string;
  readonly description: string;
}

export const PHASE_DEFINITIONS: readonly PhaseDefinition[] = [
  {
    id: 'server_ready',
    label: 'First start: server ready',
    overlapping: false,
    nodePhase: 'server_ready',
    description:
      'Cold start (.astro and node_modules/.vite cleared, fresh browser context): spawn until local URL is printed.',
  },
  {
    id: 'first_page',
    label: 'First start: first page',
    overlapping: false,
    nodePhase: 'first_page',
    description:
      'Cold start: navigate preview page to GET / until domcontentloaded and initial <h1> is visible. Counts also cover load and [vite] connected settle.',
  },
  {
    id: 'dep_bundling',
    label: 'First start: dep bundling (sub-phase)',
    overlapping: true,
    nodePhase: 'dep_bundling',
    description:
      "Overlaps first_page (and may begin right after server_ready); not additive. Timing is Vite's `Dependencies bundled in <ms>` (via DEBUG=vite:deps); counts cover all guest work in the wall-clock window from deps_temp package.json creation to `dependencies optimized`.",
  },
  {
    id: 'edit_to_visible',
    label: 'Edit to visible (HMR)',
    overlapping: false,
    nodePhase: 'edit_to_visible',
    description:
      'After [vite] connected, write updated src/pages/index.astro until the updated <h1> is visible without a manual reload.',
  },
  {
    id: 'second_start_ready',
    label: 'Second start (same page): ready',
    overlapping: false,
    nodePhase: 'second_start_ready',
    description:
      'Stop first server, restore index.astro, keep .astro and node_modules/.vite on both sides, respawn in the same BrowserContainer/page (same directory on Node) until ready.',
  },
  {
    id: 'second_start_page',
    label: 'Second start (same page): first page',
    overlapping: false,
    nodePhase: 'second_start_page',
    description:
      'Navigate a fresh preview page to GET / on the second start until domcontentloaded and initial <h1> is visible.',
  },
  {
    id: 'reload_start_ready',
    label: 'After page reload: ready',
    overlapping: false,
    nodePhase: 'server_ready',
    nodeComparisonNote: 'vs Node cold start',
    description:
      'Teardown container, reload host page in the same browser context (preserving origin storage such as IndexedDB/OPFS/CacheStorage), boot a new container, remount fixture with .astro and node_modules/.vite absent, spawn until ready.',
  },
  {
    id: 'reload_start_page',
    label: 'After page reload: first page',
    overlapping: false,
    nodePhase: 'first_page',
    nodeComparisonNote: 'vs Node cold start',
    description:
      'Navigate a fresh preview page to GET / after the page-reload start until domcontentloaded and initial <h1> is visible.',
  },
  {
    id: 'thread_start_1',
    label: 'Thread start: 1 thread (asyncContext)',
    overlapping: false,
    nodePhase: 'thread_start_1',
    description:
      'From a running guest process (asyncContext: experimental in tab), start 1 worker_threads.Worker running a sync script (no async/await/eval) until its ready message.',
  },
  {
    id: 'thread_start_8',
    label: 'Thread start: 8 threads (asyncContext)',
    overlapping: false,
    nodePhase: 'thread_start_8',
    description:
      'From the same running guest process, start 8 sync worker_threads.Worker instances concurrently until all 8 post ready.',
  },
];

export const START_SEMANTICS_SUMMARY = [
  'First start (cold): fresh browser context and BrowserContainer; .astro and node_modules/.vite cleared on both tab and Node; index.astro at initial content.',
  'Second start (same page, warm app caches): first server stopped, index.astro restored, .astro and node_modules/.vite kept on both tab and Node; new Astro process in the same BrowserContainer/page (same directory on Node).',
  'Start after page reload (cold app caches, warm origin storage): container torn down, host page reloaded in the same browser context (origin storage retained), new BrowserContainer booted and fixture remounted with .astro and node_modules/.vite absent. Node has no page reload; ratios compare against Node cold start.',
] as const;

export const MEMORY_ACCOUNTING_SUMMARY =
  'Peak memory sums Pss from /proc/<pid>/smaps_rollup across the entire Chromium process tree rooted at the launched browser PID (sampled periodically on the production build only). PSS counts private pages in full and splits shared pages across mapping processes to avoid double-counting. Processes are grouped by argv --type=: browser (root, no --type), renderer (host tab including kernel/guest Workers, preview tab or iframe, and Service Worker renderers), gpu (--type=gpu-process), utility (--type=utility, e.g. network and storage services), zygote (--type=zygote), crashpad (chrome_crashpad_handler / --type=crashpad-handler), and other. All roles are included in total PSS. Node reference PSS covers only the Node server process tree, excluding the separate client browser.';

// ---------------------------------------------------------------------------
// Build-kind verification
// ---------------------------------------------------------------------------

export interface DistInstrumentationCheck {
  instrumented: boolean;
  reasons: string[];
}

export function detectInstrumentedDist(
  hasMarkerFile: boolean,
  jsFiles: ReadonlyArray<{ name: string; content: string }>,
): DistInstrumentationCheck {
  const reasons: string[] = [];
  if (hasMarkerFile) {
    reasons.push(`contains ${INSTRUMENTED_MARKER}`);
  }
  for (const file of jsFiles) {
    if (file.content.includes(BENCH_COUNTERS_GLOBAL)) {
      reasons.push(`${file.name} references ${BENCH_COUNTERS_GLOBAL}`);
    } else if (
      file.content.includes(`"${BENCH_COUNTERS_MESSAGE}"`) ||
      file.content.includes(`'${BENCH_COUNTERS_MESSAGE}'`)
    ) {
      reasons.push(`${file.name} references ${BENCH_COUNTERS_MESSAGE}`);
    }
  }
  return { instrumented: reasons.length > 0, reasons };
}

// ---------------------------------------------------------------------------
// Fixture mount filter
// ---------------------------------------------------------------------------

const SKIP_DIR_NAMES = new Set(['.bin', '.git']);
const SKIP_REL_DIRS = new Set<string>(CACHE_DIRS);
const SKIP_ROOT_FILES = new Set([FIXTURE_INSTALLED_MARKER, '__boot-astro.mjs']);

export function normalizePosixRel(relPath: string): string {
  return relPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * Returns true for directories omitted when mounting the installed fixture:
 * npm's symlink-only .bin folders, .git, and the Astro/Vite cache directories.
 * All package files (including .d.ts, .map, and .md) are mounted unmodified.
 */
export function shouldSkipFixtureDir(relPath: string, entryName: string): boolean {
  const rel = normalizePosixRel(relPath);
  if (SKIP_DIR_NAMES.has(entryName)) return true;
  if (SKIP_REL_DIRS.has(rel)) return true;
  if (entryName === '.vite' && rel.endsWith('/node_modules/.vite')) return true;
  return false;
}

export function shouldSkipFixtureFile(relPath: string, entryName: string): boolean {
  const rel = normalizePosixRel(relPath);
  if (SKIP_ROOT_FILES.has(rel)) return true;
  if (entryName === '.env' || entryName.startsWith('.env.')) return true;
  return false;
}

export function isAstroTemplateDts(relPath: string): boolean {
  const rel = normalizePosixRel(relPath);
  return /^node_modules\/astro\/templates\/.+\.d\.[cm]?ts$/i.test(rel);
}

export function assertAstroTemplateDtsMounted(
  mountedAppPaths: readonly string[],
  diskTemplateDtsRelPaths: readonly string[],
): void {
  if (diskTemplateDtsRelPaths.length === 0) {
    throw new Error('Fixture is missing node_modules/astro/templates/**/*.d.ts files on disk');
  }
  const mounted = new Set(mountedAppPaths);
  const missing = diskTemplateDtsRelPaths
    .map(normalizePosixRel)
    .filter((rel) => !mounted.has(`/app/${rel}`));
  if (missing.length > 0) {
    throw new Error(`Fixture mount omitted Astro template declaration(s): ${missing.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Astro / Vite log parsing
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

export function isAstroReadyLine(line: string, port: number): boolean {
  const clean = stripAnsi(line);
  return (
    clean.includes(`http://127.0.0.1:${port}`) ||
    clean.includes(`http://localhost:${port}`) ||
    (clean.includes(`127.0.0.1:${port}`) && /Local/i.test(clean))
  );
}

export type ViteDepsEvent =
  | { kind: 'scan_start' }
  | { kind: 'scan_done'; durationMs: number }
  | { kind: 'bundle_start'; dir: string }
  | { kind: 'bundle_done'; durationMs: number }
  | { kind: 'optimized' }
  | { kind: 'optimizer_notice' };

const SCAN_DONE_RE = /vite:deps\s+Scan completed in\s+([0-9]+(?:\.[0-9]+)?)ms/;
const BUNDLE_START_RE = /vite:deps\s+creating package\.json in\s+(\S+)/;
const BUNDLE_DONE_RE = /vite:deps\s+Dependencies bundled in\s+([0-9]+(?:\.[0-9]+)?)ms/;

export function parseViteDepsLine(line: string): ViteDepsEvent | null {
  const clean = stripAnsi(line);
  if (clean.includes('[optimizer] bundling dependencies...')) {
    return { kind: 'optimizer_notice' };
  }
  if (!clean.includes('vite:deps')) return null;
  if (/vite:deps\s+scanning for dependencies\.\.\./.test(clean)) {
    return { kind: 'scan_start' };
  }
  const scanDone = SCAN_DONE_RE.exec(clean);
  if (scanDone?.[1]) {
    return { kind: 'scan_done', durationMs: Number(scanDone[1]) };
  }
  const bundleStart = BUNDLE_START_RE.exec(clean);
  if (bundleStart?.[1]) {
    return { kind: 'bundle_start', dir: bundleStart[1] };
  }
  const bundleDone = BUNDLE_DONE_RE.exec(clean);
  if (bundleDone?.[1]) {
    return { kind: 'bundle_done', durationMs: Number(bundleDone[1]) };
  }
  if (/vite:deps\s+dependencies optimized\b/.test(clean)) {
    return { kind: 'optimized' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Linux /proc PSS process-tree sampling (isomorphic via ProcReader)
// ---------------------------------------------------------------------------

export const PROCESS_ROLES = [
  'browser',
  'renderer',
  'gpu',
  'utility',
  'zygote',
  'crashpad',
  'other',
] as const;

export type ProcessRole = (typeof PROCESS_ROLES)[number];

export interface ProcReadResult {
  ok: boolean;
  text?: string;
  code?: string;
}

export interface ProcReader {
  listPids(): number[];
  /** Optional fast path via /proc/<pid>/task/<tid>/children; return null to fall back to listPids. */
  listChildren?(pid: number): number[] | null;
  readFile(pid: number, name: 'stat' | 'cmdline' | 'smaps_rollup'): ProcReadResult;
}

export interface SmapsRollup {
  pssBytes: number;
  pssAnonBytes: number;
  pssFileBytes: number;
  pssShmemBytes: number;
  swapPssBytes: number;
  rssBytes: number;
}

export interface RolePss {
  pssBytes: number;
  processes: number;
}

export interface RendererPssEntry {
  pid: number;
  pssBytes: number;
}

export interface PssSample {
  totalPssBytes: number;
  totalSwapPssBytes: number;
  totalRssBytes: number;
  processCount: number;
  byRole: Record<ProcessRole, RolePss>;
  rendererEntries: RendererPssEntry[];
  otherTypes: string[];
  transientExits: number;
  permissionErrors: number;
}

export interface PssSummary {
  peakPssBytes: number;
  peakSwapPssBytes: number;
  peakRssBytes: number;
  peakProcessCount: number;
  peakPhase: string | null;
  atPeakByRole: Record<ProcessRole, RolePss>;
  peakByRole: Record<ProcessRole, number>;
  peakByPhase: Record<string, number>;
  otherTypes: string[];
  sampleCount: number;
  intervalMs: number;
  meanSampleMs: number;
  transientExitCount: number;
  permissionErrorCount: number;
}

/** Parses PPID (field 4) from /proc/<pid>/stat, tolerating spaces and parens in comm. */
export function parseProcStatPpid(statText: string): number | null {
  const closeParen = statText.lastIndexOf(')');
  if (closeParen === -1) return null;
  const rest = statText
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  // rest[0] is state (field 3), rest[1] is ppid (field 4).
  if (rest.length < 2) return null;
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

function readKibField(text: string, label: string): number | null {
  const match = new RegExp(`^${label}:\\s*(\\d+)\\s+kB\\s*$`, 'm').exec(text);
  if (!match?.[1]) return null;
  return Number(match[1]) * 1024;
}

export function parseSmapsRollup(text: string): SmapsRollup | null {
  const pssBytes = readKibField(text, 'Pss');
  if (pssBytes === null) return null;
  return {
    pssBytes,
    pssAnonBytes: readKibField(text, 'Pss_Anon') ?? 0,
    pssFileBytes: readKibField(text, 'Pss_File') ?? 0,
    pssShmemBytes: readKibField(text, 'Pss_Shmem') ?? 0,
    swapPssBytes: readKibField(text, 'SwapPss') ?? 0,
    rssBytes: readKibField(text, 'Rss') ?? 0,
  };
}

export function classifyChromiumRole(
  cmdline: string,
  isRoot: boolean,
): { role: ProcessRole; rawType: string | null } {
  const argv = cmdline.split('\0').filter((part) => part.length > 0);
  const exe = argv[0] ?? '';
  let rawType: string | null = null;
  for (const arg of argv) {
    if (arg.startsWith('--type=')) {
      rawType = arg.slice('--type='.length);
      break;
    }
  }
  // Chromium on Linux rewrites /proc/<pid>/cmdline via setproctitle into a
  // single NUL-terminated, space-separated string.
  if (rawType === null && exe.includes(' ')) {
    const match = /(?:^|\s)--type=([^\s\0]+)/.exec(exe);
    if (match?.[1]) rawType = match[1];
  }
  if (rawType === 'renderer') return { role: 'renderer', rawType };
  if (rawType === 'gpu-process') return { role: 'gpu', rawType };
  if (rawType === 'utility') return { role: 'utility', rawType };
  if (rawType === 'zygote') return { role: 'zygote', rawType };
  if (rawType === 'crashpad-handler' || exe.includes('crashpad_handler')) {
    return { role: 'crashpad', rawType: rawType ?? 'crashpad_handler' };
  }
  if (rawType === null && isRoot) return { role: 'browser', rawType: null };
  return { role: 'other', rawType };
}

export function collectDescendantPids(
  rootPid: number,
  ppidByPid: ReadonlyMap<number, number>,
): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of ppidByPid) {
    if (pid === ppid) continue;
    let list = children.get(ppid);
    if (!list) {
      list = [];
      children.set(ppid, list);
    }
    list.push(pid);
  }
  const visited = new Set<number>();
  const queue: number[] = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    const kids = children.get(pid);
    if (kids) {
      for (const kid of kids) {
        if (!visited.has(kid)) queue.push(kid);
      }
    }
  }
  return [...visited].sort((a, b) => a - b);
}

function emptyByRole(): Record<ProcessRole, RolePss> {
  return {
    browser: { pssBytes: 0, processes: 0 },
    renderer: { pssBytes: 0, processes: 0 },
    gpu: { pssBytes: 0, processes: 0 },
    utility: { pssBytes: 0, processes: 0 },
    zygote: { pssBytes: 0, processes: 0 },
    crashpad: { pssBytes: 0, processes: 0 },
    other: { pssBytes: 0, processes: 0 },
  };
}

function isPermissionCode(code: string | undefined): boolean {
  return code === 'EACCES' || code === 'EPERM';
}

export function listProcessTreePids(rootPid: number, reader: ProcReader): number[] {
  if (reader.listChildren) {
    const visited = new Set<number>();
    const queue: number[] = [rootPid];
    let supported = true;
    while (queue.length > 0) {
      const pid = queue.shift()!;
      if (visited.has(pid)) continue;
      visited.add(pid);
      const kids = reader.listChildren(pid);
      if (kids === null) {
        supported = false;
        break;
      }
      for (const kid of kids) {
        if (!visited.has(kid)) queue.push(kid);
      }
    }
    if (supported) return [...visited].sort((a, b) => a - b);
  }
  const ppidByPid = new Map<number, number>();
  for (const pid of reader.listPids()) {
    const stat = reader.readFile(pid, 'stat');
    if (!stat.ok || stat.text === undefined) continue;
    const ppid = parseProcStatPpid(stat.text);
    if (ppid !== null) ppidByPid.set(pid, ppid);
  }
  return collectDescendantPids(rootPid, ppidByPid);
}

export interface ProcessProcEntry {
  pid: number;
  smaps: ProcReadResult;
  cmdline: ProcReadResult;
}

export function buildPssSample(rootPid: number, entries: readonly ProcessProcEntry[]): PssSample {
  const byRole = emptyByRole();
  const rendererEntries: RendererPssEntry[] = [];
  const otherTypes = new Set<string>();
  let totalPssBytes = 0;
  let totalSwapPssBytes = 0;
  let totalRssBytes = 0;
  let processCount = 0;
  let transientExits = 0;
  let permissionErrors = 0;

  for (const { pid, smaps: smapsRes, cmdline: cmdRes } of entries) {
    if (!smapsRes.ok || smapsRes.text === undefined) {
      if (isPermissionCode(smapsRes.code)) permissionErrors++;
      else transientExits++;
      continue;
    }
    const parsed = parseSmapsRollup(smapsRes.text);
    if (!parsed) {
      // Zombie or exiting process often yields an empty smaps_rollup.
      transientExits++;
      continue;
    }
    const { role, rawType } = classifyChromiumRole(
      cmdRes.ok && cmdRes.text !== undefined ? cmdRes.text : '',
      pid === rootPid,
    );
    if (role === 'other' && rawType) otherTypes.add(rawType);
    if (role === 'renderer') rendererEntries.push({ pid, pssBytes: parsed.pssBytes });
    byRole[role].pssBytes += parsed.pssBytes;
    byRole[role].processes += 1;
    totalPssBytes += parsed.pssBytes;
    totalSwapPssBytes += parsed.swapPssBytes;
    totalRssBytes += parsed.rssBytes;
    processCount += 1;
  }

  rendererEntries.sort((a, b) => a.pid - b.pid);
  return {
    totalPssBytes,
    totalSwapPssBytes,
    totalRssBytes,
    processCount,
    byRole,
    rendererEntries,
    otherTypes: [...otherTypes].sort(),
    transientExits,
    permissionErrors,
  };
}

/**
 * Picks the baseline host-page renderer PID before any preview origin is opened.
 * When Chromium also keeps an idle spare renderer alive, selects the largest PSS
 * (breaking ties by lowest PID).
 */
export function selectHostRendererPid(entries: readonly RendererPssEntry[]): number | null {
  if (entries.length === 0) return null;
  let best = entries[0]!;
  for (let i = 1; i < entries.length; i++) {
    const cur = entries[i]!;
    if (cur.pssBytes > best.pssBytes || (cur.pssBytes === best.pssBytes && cur.pid < best.pid)) {
      best = cur;
    }
  }
  return best.pid;
}

export function sampleProcessTreePss(rootPid: number, reader: ProcReader): PssSample {
  const tree = listProcessTreePids(rootPid, reader);
  const entries = tree.map((pid) => {
    const smaps = reader.readFile(pid, 'smaps_rollup');
    const cmdline = smaps.ok ? reader.readFile(pid, 'cmdline') : { ok: false };
    return { pid, smaps, cmdline };
  });
  return buildPssSample(rootPid, entries);
}

export function createPssAccumulator(intervalMs: number) {
  let peakPssBytes = 0;
  let peakSwapPssBytes = 0;
  let peakRssBytes = 0;
  let peakProcessCount = 0;
  let peakPhase: string | null = null;
  let atPeakByRole = emptyByRole();
  const peakByRole: Record<ProcessRole, number> = {
    browser: 0,
    renderer: 0,
    gpu: 0,
    utility: 0,
    zygote: 0,
    crashpad: 0,
    other: 0,
  };
  const peakByPhase: Record<string, number> = {};
  const otherTypes = new Set<string>();
  let sampleCount = 0;
  let sampleDurationSumMs = 0;
  let transientExitCount = 0;
  let permissionErrorCount = 0;

  return {
    record(sample: PssSample, phase: string | null, durationMs = 0): void {
      sampleCount += 1;
      sampleDurationSumMs += durationMs;
      transientExitCount += sample.transientExits;
      permissionErrorCount += sample.permissionErrors;
      for (const t of sample.otherTypes) otherTypes.add(t);
      for (const role of PROCESS_ROLES) {
        if (sample.byRole[role].pssBytes > peakByRole[role]) {
          peakByRole[role] = sample.byRole[role].pssBytes;
        }
      }
      if (sample.totalSwapPssBytes > peakSwapPssBytes) {
        peakSwapPssBytes = sample.totalSwapPssBytes;
      }
      if (sample.totalRssBytes > peakRssBytes) {
        peakRssBytes = sample.totalRssBytes;
      }
      if (sample.totalPssBytes > peakPssBytes || sampleCount === 1) {
        peakPssBytes = sample.totalPssBytes;
        peakProcessCount = sample.processCount;
        peakPhase = phase;
        atPeakByRole = sample.byRole;
      }
      if (phase !== null) {
        const prev = peakByPhase[phase] ?? 0;
        if (sample.totalPssBytes > prev) peakByPhase[phase] = sample.totalPssBytes;
      }
    },
    summary(): PssSummary {
      return {
        peakPssBytes,
        peakSwapPssBytes,
        peakRssBytes,
        peakProcessCount,
        peakPhase,
        atPeakByRole,
        peakByRole: { ...peakByRole },
        peakByPhase: { ...peakByPhase },
        otherTypes: [...otherTypes].sort(),
        sampleCount,
        intervalMs,
        meanSampleMs: sampleCount > 0 ? round(sampleDurationSumMs / sampleCount, 2) : 0,
        transientExitCount,
        permissionErrorCount,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Statistics, ABBA schedule, and load-average checks
// ---------------------------------------------------------------------------

export function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError('median requires at least one value');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError('mean requires at least one value');
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function sampleStdDev(values: readonly number[]): number {
  if (values.length < 2) throw new RangeError('sampleStdDev requires at least two values');
  const avg = mean(values);
  let sumSq = 0;
  for (const v of values) {
    const d = v - avg;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (values.length - 1));
}

/**
 * Exact two-sided central probability P(|T| <= t) for Student's t with integer
 * degrees of freedom df >= 1 (Abramowitz & Stegun 26.7.3-26.7.4).
 */
export function studentTCentralProb(t: number, df: number): number {
  if (!Number.isInteger(df) || df < 1) {
    throw new RangeError(`df must be an integer >= 1 (got ${df})`);
  }
  if (t <= 0) return 0;
  if (!Number.isFinite(t)) return 1;
  const theta = Math.atan(t / Math.sqrt(df));
  if (df === 1) return (2 / Math.PI) * theta;
  const s = Math.sin(theta);
  const c = Math.cos(theta);
  const c2 = c * c;
  let sum = 1;
  let term = 1;
  if (df % 2 === 1) {
    for (let k = 2; k <= df - 3; k += 2) {
      term *= (k / (k + 1)) * c2;
      sum += term;
    }
    return Math.min(1, (2 / Math.PI) * (theta + s * c * sum));
  }
  for (let k = 1; k <= df - 3; k += 2) {
    term *= (k / (k + 1)) * c2;
    sum += term;
  }
  return Math.min(1, s * sum);
}

/** Two-sided critical value t* such that P(|T_df| <= t*) = confidence. */
export function studentTCritical(df: number, confidence = 0.95): number {
  if (!Number.isInteger(df) || df < 1) {
    throw new RangeError(`df must be an integer >= 1 (got ${df})`);
  }
  if (!(confidence > 0 && confidence < 1)) {
    throw new RangeError(`confidence must be in (0, 1) (got ${confidence})`);
  }
  if (df > 10_000 && confidence === 0.95) {
    const z = 1.959963984540054;
    return z + (z ** 3 + z) / (4 * df);
  }
  const effectiveDf = Math.min(df, 10_000);
  let lo = 0;
  let hi = 4;
  while (studentTCentralProb(hi, effectiveDf) < confidence) {
    hi *= 2;
  }
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (studentTCentralProb(mid, effectiveDf) < confidence) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Two-sided p-value P(|T_df| >= |tStat|) for Student's t with integer df >= 1.
 */
export function studentTTwoSidedPValue(tStat: number, df: number): number {
  if (!Number.isInteger(df) || df < 1) {
    throw new RangeError(`df must be an integer >= 1 (got ${df})`);
  }
  if (Number.isNaN(tStat)) {
    throw new RangeError('tStat must not be NaN');
  }
  const absT = Math.abs(tStat);
  if (absT === 0) return 1;
  if (!Number.isFinite(absT)) return 0;
  if (df === 1) return Math.max(0, Math.min(1, (2 / Math.PI) * Math.atan(1 / absT)));
  const effectiveDf = Math.min(df, 10_000);
  return Math.max(0, Math.min(1, 1 - studentTCentralProb(absT, effectiveDf)));
}

/**
 * Holm-Bonferroni step-down adjustment for multiple hypothesis tests.
 * Preserves null entries and adjusts across all m non-null p-values while
 * enforcing monotonicity and clamping to [0, 1].
 */
export function holmAdjustPValues(pValues: ReadonlyArray<number | null>): Array<number | null> {
  const out: Array<number | null> = pValues.map(() => null);
  const valid: Array<{ index: number; p: number }> = [];
  for (let i = 0; i < pValues.length; i++) {
    const p = pValues[i];
    if (p === null || p === undefined) continue;
    if (!Number.isFinite(p) || p < 0 || p > 1) {
      throw new RangeError(`p-value at index ${i} must be in [0, 1] (got ${p})`);
    }
    valid.push({ index: i, p });
  }
  valid.sort((a, b) => a.p - b.p);
  const m = valid.length;
  let runningMax = 0;
  for (let rank = 0; rank < m; rank++) {
    const item = valid[rank]!;
    runningMax = Math.min(1, Math.max(runningMax, (m - rank) * item.p));
    out[item.index] = runningMax;
  }
  return out;
}

export type AbArm = 'base' | 'head';

export interface AbSlot {
  runIndex: number;
  pairIndex: number;
  arm: AbArm;
  code: 'A' | 'B';
  pairOrder: 'AB' | 'BA';
}

/** Builds an alternating ABBA schedule: pair 0 is AB, pair 1 is BA, etc. */
export function buildAbbaSchedule(pairs: number): AbSlot[] {
  if (!Number.isInteger(pairs) || pairs < 1) {
    throw new RangeError(`pairs must be an integer >= 1 (got ${pairs})`);
  }
  const slots: AbSlot[] = [];
  let runIndex = 0;
  for (let pairIndex = 0; pairIndex < pairs; pairIndex++) {
    const pairOrder: 'AB' | 'BA' = pairIndex % 2 === 0 ? 'AB' : 'BA';
    const order: readonly AbArm[] = pairOrder === 'AB' ? ['base', 'head'] : ['head', 'base'];
    for (const arm of order) {
      slots.push({
        runIndex: runIndex++,
        pairIndex,
        arm,
        code: arm === 'base' ? 'A' : 'B',
        pairOrder,
      });
    }
  }
  return slots;
}

export interface TimingSlot {
  runIndex: number;
  kind: 'tab' | 'node';
  trialIndex: number;
  label: string;
}

/**
 * Builds an interleaved execution schedule for tab and Node timing trials so
 * monotonic load drift does not skew the tab/Node ratio. Equal counts use
 * alternating ABBA-style pairs (tab, node, node, tab, ...); unequal counts
 * space the smaller group evenly across the full run.
 */
export function buildInterleavedTimingSchedule(
  tabTrials: number,
  nodeTrials: number,
): TimingSlot[] {
  if (!Number.isInteger(tabTrials) || tabTrials < 0) {
    throw new RangeError(`tabTrials must be an integer >= 0 (got ${tabTrials})`);
  }
  if (!Number.isInteger(nodeTrials) || nodeTrials < 0) {
    throw new RangeError(`nodeTrials must be an integer >= 0 (got ${nodeTrials})`);
  }
  const total = tabTrials + nodeTrials;
  if (total < 1) {
    throw new RangeError('timing schedule requires at least one trial');
  }
  const kinds: Array<'tab' | 'node'> = [];
  if (tabTrials === nodeTrials) {
    for (let i = 0; i < tabTrials; i++) {
      if (i % 2 === 0) kinds.push('tab', 'node');
      else kinds.push('node', 'tab');
    }
  } else {
    const minorKind: 'tab' | 'node' = tabTrials < nodeTrials ? 'tab' : 'node';
    const majorKind: 'tab' | 'node' = minorKind === 'tab' ? 'node' : 'tab';
    const minorCount = Math.min(tabTrials, nodeTrials);
    const minorPositions = new Set<number>();
    for (let k = 0; k < minorCount; k++) {
      minorPositions.add(Math.floor(((k + 0.5) * total) / minorCount));
    }
    for (let i = 0; i < total; i++) {
      kinds.push(minorPositions.has(i) ? minorKind : majorKind);
    }
  }
  let tabIdx = 0;
  let nodeIdx = 0;
  return kinds.map((kind, runIndex) => {
    const trialIndex = kind === 'tab' ? tabIdx++ : nodeIdx++;
    return { runIndex, kind, trialIndex, label: `${kind}-${trialIndex + 1}` };
  });
}

export interface LoadRecord {
  label: string;
  loadBefore: readonly [number, number, number];
  loadAfter: readonly [number, number, number];
}

export function defaultMaxLoad(cpus: number): number {
  const safe = Number.isFinite(cpus) && cpus >= 1 ? cpus : 1;
  return Math.max(2, round(safe * 0.25, 1));
}

export interface LoadWarningReport {
  maxLoad: number;
  highLoadLabels: string[];
  minLoad1: number | null;
  maxLoad1: number | null;
  warnings: string[];
}

export function evaluateLoadWarnings(
  records: readonly LoadRecord[],
  maxLoad: number,
): LoadWarningReport {
  if (!(maxLoad > 0) || !Number.isFinite(maxLoad)) {
    throw new RangeError(`maxLoad must be a positive finite number (got ${maxLoad})`);
  }
  const highLoadLabels: string[] = [];
  const warnings: string[] = [];
  let minLoad1: number | null = null;
  let maxLoad1: number | null = null;

  for (const rec of records) {
    const before = rec.loadBefore[0];
    const after = rec.loadAfter[0];
    const lo = Math.min(before, after);
    const hi = Math.max(before, after);
    minLoad1 = minLoad1 === null ? lo : Math.min(minLoad1, lo);
    maxLoad1 = maxLoad1 === null ? hi : Math.max(maxLoad1, hi);
    if (hi > maxLoad) {
      highLoadLabels.push(rec.label);
      warnings.push(
        `High 1m load during ${rec.label}: before=${before.toFixed(2)}, after=${after.toFixed(2)} (threshold=${maxLoad.toFixed(2)}); run kept.`,
      );
    }
  }
  if (minLoad1 !== null && maxLoad1 !== null && maxLoad1 - minLoad1 > maxLoad) {
    warnings.push(
      `Wide 1m load swing across runs: ${minLoad1.toFixed(2)} to ${maxLoad1.toFixed(2)} (span ${(maxLoad1 - minLoad1).toFixed(2)} > threshold ${maxLoad.toFixed(2)}); no runs dropped.`,
    );
  }
  return { maxLoad, highLoadLabels, minLoad1, maxLoad1, warnings };
}

// ---------------------------------------------------------------------------
// CPU calibration probe and load-average cooldown (isomorphic)
// ---------------------------------------------------------------------------

/** Default iteration count for the deterministic pure-CPU LCG probe. */
export const DEFAULT_CPU_CAL_ITERATIONS = 200_000_000;
/** Exact 32-bit signed LCG output after DEFAULT_CPU_CAL_ITERATIONS starting at x = 1. */
export const EXPECTED_CPU_CAL_SINK = -1393913343;
/** Default timeout (seconds) when --cooldown-load is enabled. */
export const DEFAULT_COOLDOWN_TIMEOUT_S = 120;
/** Default polling interval (ms) for --cooldown-load (matches Linux 5s loadavg cadence). */
export const DEFAULT_COOLDOWN_POLL_MS = 5000;
/**
 * Exit code returned by `bench:app` when `--skip-if-slow` is set and a host
 * health gate triggers (pre-run/post-run CPU calibration above `--max-cal-ms`,
 * calibration drift above `--cal-drift-pct`, or `--cooldown-load` timeout).
 * Harness/integrity errors (1) and `--check` regressions (2) take precedence.
 */
export const HOST_UNHEALTHY_EXIT_CODE = 3;

export interface CpuCalibrationSample {
  ms: number;
  sink: number;
  iterations: number;
}

export interface CpuCalibrationOptions {
  iterations?: number;
  now?: () => number;
}

/**
 * Runs a deterministic pure-CPU LCG loop to detect host CPU throttling or
 * silent VM slowdowns invisible to `os.loadavg()`. Uses `(x * 1664525 +
 * 1013904223) | 0` (exact in IEEE-754 double since `|x| * 1664525 < 2^52`) and
 * verifies `sink` at the default iteration count so the loop cannot be
 * eliminated as dead code.
 */
export function runCpuCalibration(options: CpuCalibrationOptions = {}): CpuCalibrationSample {
  const iterations = options.iterations ?? DEFAULT_CPU_CAL_ITERATIONS;
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError(`iterations must be an integer >= 1 (got ${iterations})`);
  }
  const now = options.now ?? (() => performance.now());
  const t0 = now();
  let x = 1;
  for (let i = 0; i < iterations; i++) {
    x = (x * 1664525 + 1013904223) | 0;
  }
  const elapsed = now() - t0;
  if (iterations === DEFAULT_CPU_CAL_ITERATIONS && x !== EXPECTED_CPU_CAL_SINK) {
    throw new Error(`CPU calibration sink mismatch: expected ${EXPECTED_CPU_CAL_SINK}, got ${x}`);
  }
  return {
    ms: round(Math.max(0, elapsed), 2),
    sink: x,
    iterations,
  };
}

export interface CpuCalibrationReport {
  iterations: number;
  before: CpuCalibrationSample;
  after: CpuCalibrationSample | null;
  /** Signed drift ((after - before) / before * 100), or null when `after` is absent. */
  drift_pct: number | null;
  /** Absolute drift (|after - before| / before * 100), or null when `after` is absent. */
  abs_drift_pct: number | null;
  max_cal_ms: number | null;
  max_drift_pct: number | null;
  before_slow: boolean;
  after_slow: boolean;
  drift_exceeded: boolean;
  skipped: boolean;
  warnings: string[];
}

export interface EvaluateCpuCalibrationParams {
  before: CpuCalibrationSample;
  after: CpuCalibrationSample | null;
  maxCalMs?: number | null;
  maxDriftPct?: number | null;
  skipped?: boolean;
}

export function evaluateCpuCalibration(params: EvaluateCpuCalibrationParams): CpuCalibrationReport {
  const maxCalMs = params.maxCalMs ?? null;
  const maxDriftPct = params.maxDriftPct ?? null;
  if (maxCalMs !== null && (!Number.isFinite(maxCalMs) || maxCalMs <= 0)) {
    throw new RangeError(`maxCalMs must be a positive finite number (got ${maxCalMs})`);
  }
  if (maxDriftPct !== null && (!Number.isFinite(maxDriftPct) || maxDriftPct <= 0)) {
    throw new RangeError(`maxDriftPct must be a positive finite number (got ${maxDriftPct})`);
  }
  const { before, after } = params;
  const skipped = params.skipped ?? false;
  const rawDriftPct =
    after !== null && before.ms > 0 ? ((after.ms - before.ms) / before.ms) * 100 : null;
  const rawAbsDriftPct = rawDriftPct !== null ? Math.abs(rawDriftPct) : null;
  const driftPct = rawDriftPct !== null ? round(rawDriftPct, 2) : null;
  const absDriftPct = rawAbsDriftPct !== null ? round(rawAbsDriftPct, 2) : null;

  const beforeSlow = maxCalMs !== null && before.ms > maxCalMs;
  const afterSlow = maxCalMs !== null && after !== null && after.ms > maxCalMs;
  const driftExceeded =
    maxDriftPct !== null && rawAbsDriftPct !== null && rawAbsDriftPct > maxDriftPct;

  const warnings: string[] = [];
  if (beforeSlow && maxCalMs !== null) {
    const action = skipped
      ? 'skipping before browser launch (--skip-if-slow)'
      : 'continuing (no runs dropped)';
    warnings.push(
      `Pre-run CPU calibration ${before.ms.toFixed(2)} ms exceeded --max-cal-ms ${maxCalMs.toFixed(2)} ms; ${action}.`,
    );
  }
  if (afterSlow && after !== null && maxCalMs !== null) {
    warnings.push(
      `Post-run CPU calibration ${after.ms.toFixed(2)} ms exceeded --max-cal-ms ${maxCalMs.toFixed(2)} ms; all completed runs kept.`,
    );
  }
  if (driftExceeded && rawDriftPct !== null && rawAbsDriftPct !== null && maxDriftPct !== null) {
    const sign = rawDriftPct > 0 ? '+' : '';
    warnings.push(
      `CPU calibration drift ${sign}${rawDriftPct.toFixed(2)}% (|drift|=${rawAbsDriftPct.toFixed(2)}%) exceeded --cal-drift-pct ${maxDriftPct.toFixed(2)}%; all completed runs kept.`,
    );
  }

  return {
    iterations: before.iterations,
    before,
    after,
    drift_pct: driftPct,
    abs_drift_pct: absDriftPct,
    max_cal_ms: maxCalMs,
    max_drift_pct: maxDriftPct,
    before_slow: beforeSlow,
    after_slow: afterSlow,
    drift_exceeded: driftExceeded,
    skipped,
    warnings,
  };
}

export interface LoadCooldownDeps {
  readLoad1: () => number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface LoadCooldownOptions {
  label: string;
  targetLoad: number;
  timeoutMs: number;
  pollIntervalMs?: number;
  onWait?: (info: {
    label: string;
    load1: number;
    targetLoad: number;
    remainingMs: number;
    poll: number;
  }) => void;
}

export interface LoadCooldownEntry {
  label: string;
  targetLoad: number;
  timeoutMs: number;
  initialLoad1: number;
  finalLoad1: number;
  waitedMs: number;
  polls: number;
  timedOut: boolean;
}

export interface LoadCooldownReport {
  target_load: number;
  timeout_s: number;
  poll_interval_ms: number;
  total_waited_ms: number;
  timed_out_count: number;
  entries: LoadCooldownEntry[];
}

/**
 * Waits until the 1-minute load average drops to or below `targetLoad` or
 * `timeoutMs` elapses. All host I/O (loadavg, clock, sleep) is injected via
 * `deps` so callers and unit tests stay isomorphic and deterministic.
 */
export async function waitForLoadCooldown(
  options: LoadCooldownOptions,
  deps: LoadCooldownDeps,
): Promise<LoadCooldownEntry> {
  const { label, targetLoad, timeoutMs } = options;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_COOLDOWN_POLL_MS;
  if (!Number.isFinite(targetLoad) || targetLoad <= 0) {
    throw new RangeError(`targetLoad must be a positive finite number (got ${targetLoad})`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`timeoutMs must be a non-negative finite number (got ${timeoutMs})`);
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError(`pollIntervalMs must be a positive finite number (got ${pollIntervalMs})`);
  }

  const start = deps.now();
  const rawInitial = deps.readLoad1();
  let current = rawInitial;
  let polls = 1;

  while (current > targetLoad) {
    const remaining = timeoutMs - (deps.now() - start);
    if (remaining <= 0) break;
    const waitMs = Math.min(pollIntervalMs, remaining);
    options.onWait?.({
      label,
      load1: round(current, 2),
      targetLoad,
      remainingMs: Math.round(remaining),
      poll: polls,
    });
    await deps.sleep(waitMs);
    current = deps.readLoad1();
    polls += 1;
  }

  return {
    label,
    targetLoad,
    timeoutMs,
    initialLoad1: round(rawInitial, 2),
    finalLoad1: round(current, 2),
    waitedMs: round(Math.max(0, deps.now() - start), 1),
    polls,
    timedOut: current > targetLoad,
  };
}

export function summarizeLoadCooldown(
  targetLoad: number,
  timeoutS: number,
  pollIntervalMs: number,
  entries: readonly LoadCooldownEntry[],
): LoadCooldownReport {
  let totalWaited = 0;
  let timedOutCount = 0;
  for (const entry of entries) {
    totalWaited += entry.waitedMs;
    if (entry.timedOut) timedOutCount += 1;
  }
  return {
    target_load: targetLoad,
    timeout_s: timeoutS,
    poll_interval_ms: pollIntervalMs,
    total_waited_ms: round(totalWaited, 1),
    timed_out_count: timedOutCount,
    entries: [...entries],
  };
}

export interface AbRunSample {
  runIndex: number;
  pairIndex: number;
  arm: AbArm;
  pairOrder: 'AB' | 'BA';
  ok: boolean;
  error?: string;
  value: number | null;
  highLoad: boolean;
}

export interface AbPairDiff {
  pairIndex: number;
  pairOrder: 'AB' | 'BA';
  base: number;
  head: number;
  diff: number;
  pct: number | null;
  highLoad: boolean;
}

export interface AbIncompletePair {
  pairIndex: number;
  reason: string;
}

export interface ConfidenceInterval {
  low: number;
  high: number;
  confidence: number;
  method: 'paired-t';
  df: number;
  tCritical: number;
}

/** Minimum complete ABBA pairs required before A/B mode may emit a verdict. */
export const MIN_AB_PAIRS_FOR_VERDICT = 4;

export interface AbMinEffect {
  /** Minimum |medianDiff| and |meanDiff| in the metric's native unit (ms or bytes). */
  abs: number;
  /** Minimum |medianPct| in percentage points (0-100 scale), when available. */
  pct: number;
}

/**
 * Per-metric minimum effect thresholds derived via `deriveAbNoiseFloor` from a
 * 6-pair (12-run, ABBAABBAABBA) same-dist A/A run on 2027-01-01 (commit
 * 0b6c8d2, Chromium 145.0.7632.6, runner Node v24.16.0, linux-x64, 24 CPUs, 1m
 * load 2.16-4.48, 0 load warnings, 11/11 "no conclusion").
 */
export const AB_MIN_EFFECTS: Readonly<Record<string, AbMinEffect>> = {
  server_ready: { abs: 84, pct: 1.4 },
  first_page: { abs: 316, pct: 3.2 },
  dep_bundling: { abs: 218, pct: 3.2 },
  edit_to_visible: { abs: 7, pct: 1.4 },
  second_start_ready: { abs: 73, pct: 1.3 },
  second_start_page: { abs: 364, pct: 4.7 },
  reload_start_ready: { abs: 354, pct: 0.8 },
  reload_start_page: { abs: 132, pct: 1.6 },
  thread_start_1: { abs: 12, pct: 4.7 },
  thread_start_8: { abs: 21, pct: 4.8 },
  peak_pss_bytes: { abs: 14 * 1024 * 1024, pct: 1.3 },
};

export type AbDirection = 'lower' | 'higher';
export type AbVerdict = 'improved' | 'regressed' | 'no conclusion';

export interface AbMetricAnalysis {
  metric: string;
  direction: AbDirection;
  signed: boolean;
  totalPairs: number;
  completePairs: number;
  minPairsForVerdict: number;
  pairs: AbPairDiff[];
  incompletePairs: AbIncompletePair[];
  baseMedian: number | null;
  headMedian: number | null;
  medianDiff: number | null;
  medianPct: number | null;
  meanDiff: number | null;
  stdDevDiff: number | null;
  tStat: number | null;
  pValue: number | null;
  adjustedPValue: number | null;
  alpha: number;
  familySize: number;
  minEffect: AbMinEffect | null;
  meetsMinEffect: boolean | null;
  ci: ConfidenceInterval | null;
  verdict: AbVerdict;
  verdictLabel: string;
  verdictReason: string;
}

export interface AnalyzePairedAbOptions {
  minPairs?: number;
  minEffect?: AbMinEffect | null;
  /** Whether lower or higher values are better (default: 'lower'). */
  direction?: AbDirection;
  /**
   * True for signed/zero-crossing metrics (such as drift, growth, or slope).
   * Omits relative percentage changes (`pct = null`) so A/B gates strictly on
   * absolute differences.
   */
  signed?: boolean;
}

export interface AbSuiteEntry {
  metric: string;
  runs: readonly AbRunSample[];
  direction?: AbDirection;
  signed?: boolean;
}

export interface AnalyzePairedAbSuiteOptions {
  confidence?: number;
  minPairs?: number;
  minEffects?: Readonly<Record<string, AbMinEffect>>;
}

export interface DeriveAbNoiseFloorOptions {
  /** Optional per-metric rounding step for `minEffect.abs` (e.g. 0.1 for sub-10ms latencies). */
  absStepByMetric?: Readonly<Record<string, number>>;
}

export interface AbNoiseFloorEntry {
  metric: string;
  pairs: number;
  baseMedian: number;
  absMedianDiff: number;
  absMeanDiff: number;
  medianAbsDiff: number;
  maxAbsDiff: number;
  stdDevDiff: number;
  absMedianPct: number;
  medianAbsPct: number;
  maxAbsPct: number;
  minEffect: AbMinEffect;
}

function checkMinEffect(
  medianDiff: number | null,
  meanDiff: number | null,
  medianPct: number | null,
  minEffect: AbMinEffect | null,
): boolean | null {
  if (!minEffect) return null;
  if (medianDiff === null || meanDiff === null) return false;
  if (Math.abs(medianDiff) < minEffect.abs || Math.abs(meanDiff) < minEffect.abs) return false;
  if (medianPct !== null && Math.abs(medianPct) < minEffect.pct) return false;
  return true;
}

function decideAbVerdict(params: {
  direction: AbDirection;
  completePairs: number;
  minPairs: number;
  confidence: number;
  alpha: number;
  familySize: number;
  ci: ConfidenceInterval | null;
  adjustedPValue: number | null;
  minEffect: AbMinEffect | null;
  meetsMinEffect: boolean | null;
}): { verdict: AbVerdict; verdictLabel: string; verdictReason: string } {
  const {
    direction,
    completePairs,
    minPairs,
    confidence,
    alpha,
    familySize,
    ci,
    adjustedPValue,
    minEffect,
    meetsMinEffect,
  } = params;
  const pct = Math.round(confidence * 100);
  if (completePairs === 0) {
    return {
      verdict: 'no conclusion',
      verdictLabel: 'no conclusion (no complete pairs)',
      verdictReason: 'no complete pairs',
    };
  }
  if (completePairs < minPairs) {
    const ciNote = completePairs < 2 ? '; need at least 2 for a confidence interval' : '';
    return {
      verdict: 'no conclusion',
      verdictLabel: 'no conclusion (too few pairs)',
      verdictReason: `too few pairs (need at least ${minPairs} complete pairs for a verdict, got ${completePairs}${ciNote})`,
    };
  }
  if (!ci) {
    return {
      verdict: 'no conclusion',
      verdictLabel: 'no conclusion (too few pairs)',
      verdictReason: 'need at least 2 complete pairs for a confidence interval',
    };
  }
  if (ci.low <= 0 && ci.high >= 0) {
    return {
      verdict: 'no conclusion',
      verdictLabel: 'no conclusion (CI includes zero)',
      verdictReason: `${pct}% CI includes zero`,
    };
  }
  if (adjustedPValue === null || adjustedPValue >= alpha) {
    const pStr = adjustedPValue === null ? 'n/a' : adjustedPValue.toFixed(4);
    const label =
      familySize > 1
        ? 'no conclusion (not significant after Holm correction)'
        : 'no conclusion (not significant)';
    return {
      verdict: 'no conclusion',
      verdictLabel: label,
      verdictReason: `adjusted p=${pStr} >= alpha=${alpha.toFixed(4)} (Holm, m=${familySize})`,
    };
  }
  if (minEffect && meetsMinEffect === false) {
    const pctClause = minEffect.pct > 0 ? ` and |median%| >= ${minEffect.pct}%` : '';
    return {
      verdict: 'no conclusion',
      verdictLabel: 'no conclusion (below minimum effect)',
      verdictReason: `below minimum effect (requires |median| and |mean| >= ${minEffect.abs}${pctClause})`,
    };
  }
  const minNote = minEffect ? ', meets minimum effect' : '';
  if (ci.high < 0) {
    const verdict: AbVerdict = direction === 'higher' ? 'regressed' : 'improved';
    const dirNote = direction === 'higher' ? 'head lower, higher is better' : 'head lower';
    return {
      verdict,
      verdictLabel: verdict,
      verdictReason: `${pct}% CI is strictly below zero, Holm p < ${alpha.toFixed(4)} (m=${familySize})${minNote} (${dirNote})`,
    };
  }
  const verdict: AbVerdict = direction === 'higher' ? 'improved' : 'regressed';
  const dirNote = direction === 'higher' ? 'head higher, higher is better' : 'head higher';
  return {
    verdict,
    verdictLabel: verdict,
    verdictReason: `${pct}% CI is strictly above zero, Holm p < ${alpha.toFixed(4)} (m=${familySize})${minNote} (${dirNote})`,
  };
}

/**
 * Computes paired A/B differences (head - base; `direction` defaults to
 * `'lower'`), a two-sided paired Student's t confidence interval, and a
 * two-sided p-value. High-load runs are never dropped. Incomplete/failed pairs
 * are reported explicitly. Relative `pct` is `null` when `signed` is true or
 * when `base <= 0` so zero-crossing metrics never emit inverted or divergent
 * percentages. Refuses a verdict below `minPairs` (default
 * `MIN_AB_PAIRS_FOR_VERDICT = 4`), when the CI includes zero
 * (`low <= 0 <= high`), when `p >= 1 - confidence`, or when an optional
 * `minEffect` is not met. For multi-metric comparisons, call
 * `analyzePairedAbSuite` so Holm-Bonferroni correction and default
 * `AB_MIN_EFFECTS` are applied across the full metric family.
 */
export function analyzePairedAb(
  metric: string,
  runs: readonly AbRunSample[],
  confidence = 0.95,
  options: AnalyzePairedAbOptions = {},
): AbMetricAnalysis {
  if (!(confidence > 0 && confidence < 1)) {
    throw new RangeError(`confidence must be in (0, 1) (got ${confidence})`);
  }
  const minPairs = options.minPairs ?? MIN_AB_PAIRS_FOR_VERDICT;
  if (!Number.isInteger(minPairs) || minPairs < 2) {
    throw new RangeError(`minPairs must be an integer >= 2 (got ${minPairs})`);
  }
  const direction: AbDirection = options.direction ?? 'lower';
  if (direction !== 'lower' && direction !== 'higher') {
    throw new RangeError(`direction must be "lower" or "higher" (got ${String(direction)})`);
  }
  const signed = options.signed ?? false;
  const minEffect = options.minEffect ?? null;
  const alpha = 1 - confidence;
  const byPair = new Map<number, { base?: AbRunSample; head?: AbRunSample }>();
  for (const run of runs) {
    let slot = byPair.get(run.pairIndex);
    if (!slot) {
      slot = {};
      byPair.set(run.pairIndex, slot);
    }
    slot[run.arm] = run;
  }
  const pairIndices = [...byPair.keys()].sort((a, b) => a - b);
  const pairs: AbPairDiff[] = [];
  const incompletePairs: AbIncompletePair[] = [];

  for (const pairIndex of pairIndices) {
    const slot = byPair.get(pairIndex)!;
    const base = slot.base;
    const head = slot.head;
    const baseValid =
      base && base.ok && typeof base.value === 'number' && Number.isFinite(base.value);
    const headValid =
      head && head.ok && typeof head.value === 'number' && Number.isFinite(head.value);
    if (!baseValid || !headValid) {
      const parts: string[] = [];
      if (!base) parts.push('base run missing');
      else if (!base.ok) parts.push(`base failed: ${base.error ?? 'unknown error'}`);
      else if (!baseValid) parts.push(`base has no value for ${metric}`);
      if (!head) parts.push('head run missing');
      else if (!head.ok) parts.push(`head failed: ${head.error ?? 'unknown error'}`);
      else if (!headValid) parts.push(`head has no value for ${metric}`);
      incompletePairs.push({ pairIndex, reason: parts.join('; ') });
      continue;
    }
    const baseVal = base.value as number;
    const headVal = head.value as number;
    const diff = headVal - baseVal;
    const pct = !signed && baseVal > 0 ? (diff / baseVal) * 100 : null;
    pairs.push({
      pairIndex,
      pairOrder: base.pairOrder,
      base: baseVal,
      head: headVal,
      diff,
      pct,
      highLoad: base.highLoad || head.highLoad,
    });
  }

  if (pairs.length === 0) {
    const decision = decideAbVerdict({
      direction,
      completePairs: 0,
      minPairs,
      confidence,
      alpha,
      familySize: 1,
      ci: null,
      adjustedPValue: null,
      minEffect,
      meetsMinEffect: minEffect ? false : null,
    });
    return {
      metric,
      direction,
      signed,
      totalPairs: pairIndices.length,
      completePairs: 0,
      minPairsForVerdict: minPairs,
      pairs,
      incompletePairs,
      baseMedian: null,
      headMedian: null,
      medianDiff: null,
      medianPct: null,
      meanDiff: null,
      stdDevDiff: null,
      tStat: null,
      pValue: null,
      adjustedPValue: null,
      alpha,
      familySize: 1,
      minEffect,
      meetsMinEffect: minEffect ? false : null,
      ci: null,
      ...decision,
    };
  }

  const diffs = pairs.map((p) => p.diff);
  const pcts = pairs.map((p) => p.pct).filter((p): p is number => p !== null);
  const baseMedian = median(pairs.map((p) => p.base));
  const headMedian = median(pairs.map((p) => p.head));
  const medianDiff = median(diffs);
  const medianPct = pcts.length > 0 ? median(pcts) : null;
  const meanDiff = mean(diffs);
  const meetsMinEffect = checkMinEffect(medianDiff, meanDiff, medianPct, minEffect);

  if (pairs.length < 2) {
    const decision = decideAbVerdict({
      direction,
      completePairs: pairs.length,
      minPairs,
      confidence,
      alpha,
      familySize: 1,
      ci: null,
      adjustedPValue: null,
      minEffect,
      meetsMinEffect,
    });
    return {
      metric,
      direction,
      signed,
      totalPairs: pairIndices.length,
      completePairs: pairs.length,
      minPairsForVerdict: minPairs,
      pairs,
      incompletePairs,
      baseMedian,
      headMedian,
      medianDiff,
      medianPct,
      meanDiff,
      stdDevDiff: null,
      tStat: null,
      pValue: null,
      adjustedPValue: null,
      alpha,
      familySize: 1,
      minEffect,
      meetsMinEffect,
      ci: null,
      ...decision,
    };
  }

  const df = pairs.length - 1;
  const stdDevDiff = sampleStdDev(diffs);
  const stdErr = stdDevDiff / Math.sqrt(pairs.length);
  const tCritical = studentTCritical(df, confidence);
  const margin = tCritical * stdErr;
  const ci: ConfidenceInterval = {
    low: meanDiff - margin,
    high: meanDiff + margin,
    confidence,
    method: 'paired-t',
    df,
    tCritical,
  };
  let tStat: number | null;
  let pValue: number;
  if (stdDevDiff === 0) {
    tStat = meanDiff === 0 ? 0 : null;
    pValue = meanDiff === 0 ? 1 : 0;
  } else {
    tStat = meanDiff / stdErr;
    pValue = studentTTwoSidedPValue(tStat, df);
  }

  const decision = decideAbVerdict({
    direction,
    completePairs: pairs.length,
    minPairs,
    confidence,
    alpha,
    familySize: 1,
    ci,
    adjustedPValue: pValue,
    minEffect,
    meetsMinEffect,
  });

  return {
    metric,
    direction,
    signed,
    totalPairs: pairIndices.length,
    completePairs: pairs.length,
    minPairsForVerdict: minPairs,
    pairs,
    incompletePairs,
    baseMedian,
    headMedian,
    medianDiff,
    medianPct,
    meanDiff,
    stdDevDiff,
    tStat,
    pValue,
    adjustedPValue: pValue,
    alpha,
    familySize: 1,
    minEffect,
    meetsMinEffect,
    ci,
    ...decision,
  };
}

/**
 * Analyzes a family of paired A/B metrics together, applying Holm-Bonferroni
 * correction across all metrics with a computable p-value (completePairs >= 2)
 * and enforcing both `minPairs` (default 4) and per-metric `minEffects`
 * (default `AB_MIN_EFFECTS`).
 */
export function analyzePairedAbSuite(
  entries: readonly AbSuiteEntry[],
  options: AnalyzePairedAbSuiteOptions = {},
): AbMetricAnalysis[] {
  const confidence = options.confidence ?? 0.95;
  const minPairs = options.minPairs ?? MIN_AB_PAIRS_FOR_VERDICT;
  const minEffects = options.minEffects ?? AB_MIN_EFFECTS;
  const alpha = 1 - confidence;
  const raw = entries.map((entry) =>
    analyzePairedAb(entry.metric, entry.runs, confidence, {
      minPairs,
      minEffect: minEffects[entry.metric] ?? null,
      direction: entry.direction,
      signed: entry.signed,
    }),
  );
  const pValues = raw.map((a) => a.pValue);
  const familySize = pValues.filter((p) => p !== null).length;
  const adjusted = holmAdjustPValues(pValues);
  return raw.map((a, i) => {
    const adjustedPValue = adjusted[i] ?? null;
    const decision = decideAbVerdict({
      direction: a.direction,
      completePairs: a.completePairs,
      minPairs,
      confidence,
      alpha,
      familySize,
      ci: a.ci,
      adjustedPValue,
      minEffect: a.minEffect,
      meetsMinEffect: a.meetsMinEffect,
    });
    return {
      ...a,
      adjustedPValue,
      familySize,
      ...decision,
    };
  });
}

/**
 * Derives per-metric noise-floor statistics and minimum-effect thresholds from
 * a same-dist A/A run (requires >= `MIN_AB_PAIRS_FOR_VERDICT` complete pairs
 * per metric). Sets `abs = ceil(max(|medianDiff|, |meanDiff|, median(|diff|)))`
 * (rounded up to whole MiB for `*_bytes`, whole KiB for `*_bytes_per_edit`, or
 * an explicit `absStepByMetric` step) and
 * `pct = ceil(max(|medianPct|, median(|pct|)) * 10) / 10` (`0` for signed
 * metrics or when any pair has `base <= 0`).
 */
export function deriveAbNoiseFloor(
  analyses: readonly AbMetricAnalysis[],
  options: DeriveAbNoiseFloorOptions = {},
): AbNoiseFloorEntry[] {
  const kib = 1024;
  const mib = 1024 * 1024;
  const absStepByMetric = options.absStepByMetric ?? {};
  return analyses.map((a) => {
    if (
      a.completePairs < MIN_AB_PAIRS_FOR_VERDICT ||
      a.baseMedian === null ||
      a.medianDiff === null ||
      a.meanDiff === null ||
      a.stdDevDiff === null
    ) {
      throw new RangeError(
        `deriveAbNoiseFloor requires at least ${MIN_AB_PAIRS_FOR_VERDICT} complete pairs for ${a.metric} (got ${a.completePairs})`,
      );
    }
    const omitPct = a.signed || a.pairs.some((p) => p.base <= 0);
    const absDiffs = a.pairs.map((p) => Math.abs(p.diff));
    const absPcts = omitPct
      ? []
      : a.pairs
          .map((p) => p.pct)
          .filter((p): p is number => p !== null)
          .map(Math.abs);
    const absMedianDiff = Math.abs(a.medianDiff);
    const absMeanDiff = Math.abs(a.meanDiff);
    const medianAbsDiff = median(absDiffs);
    const maxAbsDiff = Math.max(...absDiffs);
    const absMedianPct = !omitPct && a.medianPct !== null ? Math.abs(a.medianPct) : 0;
    const medianAbsPct = absPcts.length > 0 ? median(absPcts) : 0;
    const maxAbsPct = absPcts.length > 0 ? Math.max(...absPcts) : 0;
    const rawAbs = Math.max(absMedianDiff, absMeanDiff, medianAbsDiff);
    const customStep = absStepByMetric[a.metric];
    let abs: number;
    if (customStep !== undefined) {
      if (!Number.isFinite(customStep) || customStep <= 0) {
        throw new RangeError(`absStep for ${a.metric} must be positive finite (got ${customStep})`);
      }
      const stepped = rawAbs <= 0 ? 0 : Math.ceil(rawAbs / customStep - 1e-12) * customStep;
      abs = stepped === 0 ? 0 : Number(stepped.toPrecision(12));
    } else if (a.metric.endsWith('_bytes')) {
      abs = Math.ceil(rawAbs / mib) * mib;
    } else if (a.metric.endsWith('_bytes_per_edit') || a.metric.endsWith('_bytes_per_round')) {
      abs = Math.ceil(rawAbs / kib) * kib;
    } else {
      abs = Math.ceil(rawAbs);
    }
    const pct = omitPct ? 0 : Math.ceil(Math.max(absMedianPct, medianAbsPct) * 10) / 10;
    return {
      metric: a.metric,
      pairs: a.completePairs,
      baseMedian: a.baseMedian,
      absMedianDiff,
      absMeanDiff,
      medianAbsDiff,
      maxAbsDiff,
      stdDevDiff: a.stdDevDiff,
      absMedianPct,
      medianAbsPct,
      maxAbsPct,
      minEffect: { abs, pct },
    };
  });
}

// ---------------------------------------------------------------------------
// Work-count baseline derivation and --check
// ---------------------------------------------------------------------------

export interface PhaseCountsInput {
  scalars: Record<string, number>;
  syscalls: Record<string, number>;
  syscallsTotal: number;
  distinctPaths: Record<string, number>;
  pathTableOverflow: number;
  epochOverflow: number;
}

export interface BaselineMetricEntry {
  value: number;
  tolerance: number;
  min: number;
  max: number;
}

export interface CountsBaselineFixture {
  name: string;
  lockSha256: string;
  scenario?: string;
  edits?: number;
  rounds?: number;
  astro?: string;
  vite?: string;
  rolldown?: string;
  fastify?: string;
}

export interface CountsBaselineMeasured {
  commit: string;
  date: string;
  chromium: string;
  node: string;
  platform: string;
  cpus: number;
  trials: number;
  toleranceMultiplier: number;
  toleranceRule: string;
}

export interface CountsBaseline {
  schemaVersion: 1;
  fixture: CountsBaselineFixture;
  measured: CountsBaselineMeasured;
  informationalPhases: string[];
  phases: Record<string, Record<string, BaselineMetricEntry>>;
}

export function flattenPhaseCounts(counts: PhaseCountsInput): Record<string, number> {
  const flat: Record<string, number> = {};
  for (const name of SCALAR_METRIC_NAMES) {
    const val = counts.scalars[name];
    if (typeof val === 'number' && Number.isFinite(val)) {
      flat[name] = val;
    }
  }
  flat['syscalls.total'] = counts.syscallsTotal;
  for (const op of Object.keys(counts.syscalls).sort()) {
    const val = counts.syscalls[op]!;
    if (val > 0) flat[`syscalls.${op}`] = val;
  }
  for (const op of Object.keys(counts.distinctPaths).sort()) {
    const val = counts.distinctPaths[op]!;
    if (val > 0) flat[`distinct_paths.${op}`] = val;
  }
  return flat;
}

function isSparseMetric(key: string): boolean {
  return (
    (key.startsWith('syscalls.') && key !== 'syscalls.total') || key.startsWith('distinct_paths.')
  );
}

export interface DeriveBaselineOptions {
  toleranceMultiplier?: number;
  informationalPhases?: readonly string[];
}

/**
 * Derives a counts baseline and per-metric tolerance strictly from measured
 * run-to-run variation across at least 2 trials:
 *   value = round(median(samples))
 *   tolerance = ceil(max(max - value, value - min) * toleranceMultiplier)
 * Metrics identical across every measured trial get tolerance 0.
 */
export function deriveCountsBaseline(
  trials: ReadonlyArray<Record<string, PhaseCountsInput>>,
  fixture: CountsBaselineFixture,
  measured: Omit<CountsBaselineMeasured, 'trials' | 'toleranceMultiplier' | 'toleranceRule'>,
  options: DeriveBaselineOptions = {},
): CountsBaseline {
  if (trials.length < 2) {
    throw new RangeError(
      `deriveCountsBaseline requires at least 2 measured trials to compute tolerances (got ${trials.length})`,
    );
  }
  const multiplier = options.toleranceMultiplier ?? 2;
  if (!Number.isFinite(multiplier) || multiplier < 1) {
    throw new RangeError(`toleranceMultiplier must be a finite number >= 1 (got ${multiplier})`);
  }

  const phaseOrder: string[] = [];
  const seenPhases = new Set<string>();
  for (const trial of trials) {
    for (const phase of Object.keys(trial)) {
      if (!seenPhases.has(phase)) {
        seenPhases.add(phase);
        phaseOrder.push(phase);
      }
    }
  }

  const phases: Record<string, Record<string, BaselineMetricEntry>> = {};
  for (const phase of phaseOrder) {
    const flats: Array<Record<string, number>> = [];
    const keys = new Set<string>();
    for (let i = 0; i < trials.length; i++) {
      const entry = trials[i]![phase];
      if (!entry) {
        throw new Error(`Trial ${i + 1} is missing phase "${phase}"`);
      }
      if (entry.pathTableOverflow > 0 || entry.epochOverflow > 0) {
        throw new Error(
          `Refusing to write baseline: trial ${i + 1} phase "${phase}" overflowed ` +
            `(pathTableOverflow=${entry.pathTableOverflow}, epochOverflow=${entry.epochOverflow})`,
        );
      }
      if ((entry.syscalls['other'] ?? 0) > 0) {
        throw new Error(
          `Refusing to write baseline: trial ${i + 1} phase "${phase}" recorded ` +
            `${entry.syscalls['other']} unknown syscall(s) in "other"`,
        );
      }
      const flat = flattenPhaseCounts(entry);
      flats.push(flat);
      for (const k of Object.keys(flat)) keys.add(k);
    }

    const orderedKeys = [
      ...SCALAR_METRIC_NAMES.filter((k) => keys.has(k)),
      ...(keys.has('syscalls.total') ? ['syscalls.total'] : []),
      ...[...keys].filter((k) => k.startsWith('syscalls.') && k !== 'syscalls.total').sort(),
      ...[...keys].filter((k) => k.startsWith('distinct_paths.')).sort(),
    ];

    const phaseOut: Record<string, BaselineMetricEntry> = {};
    for (const key of orderedKeys) {
      const samples = flats.map((f, idx) => {
        const v = f[key];
        if (v !== undefined) return v;
        if (isSparseMetric(key)) return 0;
        throw new Error(`Trial ${idx + 1} phase "${phase}" is missing metric "${key}"`);
      });
      const min = Math.min(...samples);
      const max = Math.max(...samples);
      const value = Math.round(median(samples));
      const halfSpread = Math.max(max - value, value - min);
      const tolerance = Math.ceil(halfSpread * multiplier);
      phaseOut[key] = { value, tolerance, min, max };
    }
    phases[phase] = phaseOut;
  }

  return {
    schemaVersion: 1,
    fixture,
    measured: {
      ...measured,
      trials: trials.length,
      toleranceMultiplier: multiplier,
      toleranceRule: `ceil(max(max - value, value - min) * ${multiplier}) where value = round(median); 0 when all trials match`,
    },
    informationalPhases: [...(options.informationalPhases ?? [])],
    phases,
  };
}

export interface CountCheckItem {
  phase: string;
  metric: string;
  actual: number;
  baseline: number;
  tolerance: number;
  delta: number;
  informational: boolean;
}

export interface CountsCheckResult {
  ok: boolean;
  checkedMetrics: number;
  errors: string[];
  regressions: CountCheckItem[];
  improvements: CountCheckItem[];
  informationalDrifts: CountCheckItem[];
  tightenHint: string | null;
}

export interface CheckCountsOptions {
  actualLockSha256?: string;
  actualScenario?: string;
  actualEdits?: number;
  actualRounds?: number;
  tightenCommand?: string;
}

export function checkCountsAgainstBaseline(
  actualPhases: Record<string, PhaseCountsInput>,
  baseline: CountsBaseline,
  options: CheckCountsOptions = {},
): CountsCheckResult {
  const errors: string[] = [];
  const regressions: CountCheckItem[] = [];
  const improvements: CountCheckItem[] = [];
  const informationalDrifts: CountCheckItem[] = [];
  let checkedMetrics = 0;

  if (baseline.schemaVersion !== 1) {
    errors.push(`Unsupported baseline schemaVersion: ${String(baseline.schemaVersion)}`);
  }
  if (
    options.actualLockSha256 !== undefined &&
    baseline.fixture.lockSha256 !== options.actualLockSha256
  ) {
    errors.push(
      `Fixture lockfile mismatch: baseline=${baseline.fixture.lockSha256.slice(0, 12)}, ` +
        `actual=${options.actualLockSha256.slice(0, 12)}`,
    );
  }
  if (options.actualScenario !== undefined) {
    const baselineScenario = baseline.fixture.scenario ?? 'astro';
    if (baselineScenario !== options.actualScenario) {
      errors.push(
        `Scenario mismatch: baseline=${baselineScenario}, actual=${options.actualScenario}`,
      );
    }
  }
  if (
    options.actualEdits !== undefined &&
    baseline.fixture.edits !== undefined &&
    baseline.fixture.edits !== options.actualEdits
  ) {
    errors.push(
      `Edit count mismatch: baseline=${baseline.fixture.edits}, actual=${options.actualEdits}`,
    );
  }
  if (
    options.actualRounds !== undefined &&
    baseline.fixture.rounds !== undefined &&
    baseline.fixture.rounds !== options.actualRounds
  ) {
    errors.push(
      `Round count mismatch: baseline=${baseline.fixture.rounds}, actual=${options.actualRounds}`,
    );
  }

  const informational = new Set(baseline.informationalPhases ?? []);

  for (const [phase, counts] of Object.entries(actualPhases)) {
    if (counts.pathTableOverflow > 0) {
      errors.push(
        `Phase "${phase}" distinct-path hash table overflowed (${counts.pathTableOverflow} dropped entries)`,
      );
    }
    if (counts.epochOverflow > 0) {
      errors.push(`Phase "${phase}" counter epoch overflowed (${counts.epochOverflow})`);
    }
    if ((counts.syscalls['other'] ?? 0) > 0) {
      errors.push(
        `Phase "${phase}" recorded ${counts.syscalls['other']} unknown syscall(s) in "other"`,
      );
    }
  }

  for (const [phase, expectedMetrics] of Object.entries(baseline.phases)) {
    const isInfo = informational.has(phase);
    const actualCounts = actualPhases[phase];
    if (!actualCounts) {
      if (!isInfo) errors.push(`Missing required phase "${phase}" in measured counts`);
      continue;
    }
    const flat = flattenPhaseCounts(actualCounts);
    const allKeys = new Set([...Object.keys(expectedMetrics), ...Object.keys(flat)]);
    for (const metric of allKeys) {
      const expected = expectedMetrics[metric];
      const actual = flat[metric];
      if (expected === undefined) {
        // New metric appearing in actual run (e.g. a newly triggered syscall op).
        if (actual !== undefined && actual > 0) {
          const item: CountCheckItem = {
            phase,
            metric,
            actual,
            baseline: 0,
            tolerance: 0,
            delta: actual,
            informational: isInfo,
          };
          if (isInfo) informationalDrifts.push(item);
          else regressions.push(item);
        }
        continue;
      }
      if (actual === undefined && !isSparseMetric(metric)) {
        errors.push(`Missing metric "${phase}.${metric}" in measured counts`);
        continue;
      }
      const actualValue = actual ?? 0;
      if (!isInfo) checkedMetrics += 1;
      const delta = actualValue - expected.value;
      if (actualValue > expected.value + expected.tolerance) {
        const item: CountCheckItem = {
          phase,
          metric,
          actual: actualValue,
          baseline: expected.value,
          tolerance: expected.tolerance,
          delta,
          informational: isInfo,
        };
        if (isInfo) informationalDrifts.push(item);
        else regressions.push(item);
      } else if (actualValue < expected.value - expected.tolerance) {
        const item: CountCheckItem = {
          phase,
          metric,
          actual: actualValue,
          baseline: expected.value,
          tolerance: expected.tolerance,
          delta,
          informational: isInfo,
        };
        if (isInfo) informationalDrifts.push(item);
        else improvements.push(item);
      }
    }
  }

  const ok = errors.length === 0 && regressions.length === 0;
  const tightenCmd =
    options.tightenCommand ??
    'bun run --cwd packages/node bench:app -- --mode counts --trials 5 --write-baseline';
  const tightenHint =
    improvements.length > 0
      ? `${improvements.length} metric(s) improved below baseline - tolerance. ` +
        `Consider tightening the baseline after verifying across multiple runs: ${tightenCmd}`
      : null;

  return {
    ok,
    checkedMetrics,
    errors,
    regressions,
    improvements,
    informationalDrifts,
    tightenHint,
  };
}

/** Default total-trial cap when `--check` retries after a gated regression. */
export const DEFAULT_MAX_CHECK_TRIALS = 3;

/**
 * Exit code returned by `bench:app` when every trial completed without harness
 * or counter-integrity errors, but `--check` still has gated regressions.
 * Harness and integrity errors always exit with code 1.
 */
export const COUNTS_REGRESSION_EXIT_CODE = 2;

export interface CountsTrialInput {
  label: string;
  counts: Record<string, PhaseCountsInput>;
}

export interface CountTrialMetricValue {
  label: string;
  value: number | null;
  regressed: boolean;
}

export interface CountPassedOnRetryItem {
  phase: string;
  metric: string;
  selectedTrial: string;
  actual: number;
  baseline: number;
  tolerance: number;
  trialValues: CountTrialMetricValue[];
}

export interface CountsTrialCheckSummary {
  label: string;
  trialIndex: number;
  ok: boolean;
  regressionCount: number;
  improvementCount: number;
  errorCount: number;
  regressionsByPhase: Record<string, number>;
  guestThreadsByPhase: Record<string, number>;
  errors: string[];
  regressions: CountCheckItem[];
}

export interface CountsTrialsCheckResult extends CountsCheckResult {
  strategy: 'best-whole-phase';
  trialsRun: number;
  maxTrials: number;
  initialTrials: number;
  passedOnlyOnRetry: boolean;
  selectedTrialByPhase: Record<string, string>;
  passedOnRetry: CountPassedOnRetryItem[];
  trials: CountsTrialCheckSummary[];
}

export interface CheckCountsTrialsOptions extends CheckCountsOptions {
  maxTrials?: number;
  initialTrials?: number;
}

function isGlobalBaselineError(err: string): boolean {
  return (
    err.startsWith('Unsupported baseline schemaVersion:') ||
    err.startsWith('Fixture lockfile mismatch:') ||
    err.startsWith('Scenario mismatch:') ||
    err.startsWith('Edit count mismatch:') ||
    err.startsWith('Round count mismatch:')
  );
}

function countPhaseErrors(errors: readonly string[], phase: string): number {
  const phaseToken = `"${phase}"`;
  const metricToken = `"${phase}.`;
  let count = 0;
  for (const err of errors) {
    if (err.includes(phaseToken) || err.includes(metricToken)) count += 1;
  }
  return count;
}

function readFlatMetric(counts: PhaseCountsInput | undefined, metric: string): number | null {
  if (!counts) return null;
  const flat = flattenPhaseCounts(counts);
  const val = flat[metric];
  if (val !== undefined) return val;
  return isSparseMetric(metric) ? 0 : null;
}

/**
 * Evaluates one or more completed counts trials against a baseline using the
 * `best-whole-phase` rule: for each baseline phase, picks the single observed
 * trial with the fewest phase errors, then fewest gated regressions, then
 * smallest normalized and raw excess above `baseline + tolerance`, breaking
 * ties in favor of the earliest trial.
 *
 * Unlike a per-metric minimum, every judged phase comes intact from one real
 * trial, so alternating regressions or trade-offs between metrics within the
 * same phase cannot be stitched into a synthetic passing phase. Integrity
 * errors (schema/lockfile mismatch, missing phase/metric, overflow, unknown
 * `syscalls.other`) from any trial are never waived by another trial.
 */
export function checkCountsTrialsAgainstBaseline(
  trials: readonly CountsTrialInput[],
  baseline: CountsBaseline,
  options: CheckCountsTrialsOptions = {},
): CountsTrialsCheckResult {
  if (trials.length === 0) {
    throw new RangeError('checkCountsTrialsAgainstBaseline requires at least 1 trial');
  }
  const maxTrials = options.maxTrials ?? Math.max(trials.length, DEFAULT_MAX_CHECK_TRIALS);
  const initialTrials = options.initialTrials ?? 1;
  if (!Number.isInteger(maxTrials) || maxTrials < trials.length) {
    throw new RangeError(
      `maxTrials must be an integer >= trials.length (${trials.length}), got ${maxTrials}`,
    );
  }
  if (!Number.isInteger(initialTrials) || initialTrials < 1) {
    throw new RangeError(`initialTrials must be an integer >= 1 (got ${initialTrials})`);
  }

  const perTrial = trials.map((t) => checkCountsAgainstBaseline(t.counts, baseline, options));
  const summaries: CountsTrialCheckSummary[] = trials.map((t, trialIndex) => {
    const res = perTrial[trialIndex]!;
    const regressionsByPhase: Record<string, number> = {};
    for (const r of res.regressions) {
      regressionsByPhase[r.phase] = (regressionsByPhase[r.phase] ?? 0) + 1;
    }
    const guestThreadsByPhase: Record<string, number> = {};
    for (const [phase, counts] of Object.entries(t.counts)) {
      const threads = counts.scalars['guest_threads_started'];
      if (typeof threads === 'number' && Number.isFinite(threads)) {
        guestThreadsByPhase[phase] = threads;
      }
    }
    return {
      label: t.label,
      trialIndex,
      ok: res.ok,
      regressionCount: res.regressions.length,
      improvementCount: res.improvements.length,
      errorCount: res.errors.length,
      regressionsByPhase,
      guestThreadsByPhase,
      errors: res.errors,
      regressions: res.regressions,
    };
  });

  const selectedPhases: Record<string, PhaseCountsInput> = {};
  const selectedIndexByPhase: Record<string, number> = {};
  const selectedTrialByPhase: Record<string, string> = {};

  for (const phase of Object.keys(baseline.phases)) {
    let bestIdx = 0;
    let bestScore: [number, number, number, number, number] | null = null;
    for (let i = 0; i < trials.length; i++) {
      const res = perTrial[i]!;
      const errCount = countPhaseErrors(res.errors, phase);
      const regs = res.regressions.filter((r) => r.phase === phase);
      let normExcess = 0;
      let rawExcess = 0;
      for (const r of regs) {
        const limit = r.baseline + r.tolerance;
        const excess = Math.max(0, r.actual - limit);
        rawExcess += excess;
        normExcess += excess / Math.max(1, limit);
      }
      const score: [number, number, number, number, number] = [
        errCount,
        regs.length,
        normExcess,
        rawExcess,
        i,
      ];
      if (!bestScore) {
        bestScore = score;
        bestIdx = i;
        continue;
      }
      for (let k = 0; k < score.length; k++) {
        if (score[k]! !== bestScore[k]!) {
          if (score[k]! < bestScore[k]!) {
            bestScore = score;
            bestIdx = i;
          }
          break;
        }
      }
    }
    selectedIndexByPhase[phase] = bestIdx;
    selectedTrialByPhase[phase] = trials[bestIdx]!.label;
    const chosen = trials[bestIdx]!.counts[phase];
    if (chosen) selectedPhases[phase] = chosen;
  }

  const combined = checkCountsAgainstBaseline(selectedPhases, baseline, options);

  // Preserve integrity errors from every trial (deduplicating global baseline errors).
  const errors: string[] = [];
  const seenGlobal = new Set<string>();
  for (let i = 0; i < trials.length; i++) {
    const label = trials[i]!.label;
    for (const err of perTrial[i]!.errors) {
      if (isGlobalBaselineError(err)) {
        if (!seenGlobal.has(err)) {
          seenGlobal.add(err);
          errors.push(err);
        }
      } else {
        errors.push(trials.length === 1 ? err : `[${label}] ${err}`);
      }
    }
  }

  // Record every gated metric that regressed in an earlier trial before passing
  // in the selected whole-phase trial.
  const passedOnRetry: CountPassedOnRetryItem[] = [];
  const informational = new Set(baseline.informationalPhases ?? []);
  for (const phase of Object.keys(baseline.phases)) {
    if (informational.has(phase)) continue;
    const selIdx = selectedIndexByPhase[phase]!;
    if (selIdx === 0) continue;
    const selRegressed = new Set(
      perTrial[selIdx]!.regressions.filter((r) => r.phase === phase).map((r) => r.metric),
    );
    const earlier = new Map<string, { baseline: number; tolerance: number }>();
    for (let i = 0; i < selIdx; i++) {
      for (const r of perTrial[i]!.regressions) {
        if (r.phase === phase && !selRegressed.has(r.metric) && !earlier.has(r.metric)) {
          earlier.set(r.metric, { baseline: r.baseline, tolerance: r.tolerance });
        }
      }
    }
    for (const [metric, bounds] of earlier.entries()) {
      const actual = readFlatMetric(trials[selIdx]!.counts[phase], metric);
      if (actual === null) continue;
      const trialValues: CountTrialMetricValue[] = trials.map((t, i) => ({
        label: t.label,
        value: readFlatMetric(t.counts[phase], metric),
        regressed: perTrial[i]!.regressions.some((r) => r.phase === phase && r.metric === metric),
      }));
      passedOnRetry.push({
        phase,
        metric,
        selectedTrial: trials[selIdx]!.label,
        actual,
        baseline: bounds.baseline,
        tolerance: bounds.tolerance,
        trialValues,
      });
    }
  }

  const ok = errors.length === 0 && combined.regressions.length === 0;
  return {
    ...combined,
    ok,
    errors,
    strategy: 'best-whole-phase',
    trialsRun: trials.length,
    maxTrials,
    initialTrials,
    passedOnlyOnRetry: ok && passedOnRetry.length > 0,
    selectedTrialByPhase,
    passedOnRetry,
    trials: summaries,
  };
}

/** Returns true when `--check` should run another counts trial before failing. */
export function shouldRetryCountsCheck(params: {
  hasHarnessFailure: boolean;
  check: CountsCheckResult | null;
  trialsRun: number;
  maxTrials: number;
}): boolean {
  const { hasHarnessFailure, check, trialsRun, maxTrials } = params;
  if (hasHarnessFailure || !check) return false;
  if (check.errors.length > 0) return false;
  return check.regressions.length > 0 && trialsRun < maxTrials;
}

/**
 * Maps a `--check` outcome to a process exit code:
 *   0 = pass (including pass on retry)
 *   1 = harness failure or counter/baseline integrity error
 *   2 = COUNTS_REGRESSION_EXIT_CODE (regression-only failure)
 */
export function resolveCountsCheckExitCode(params: {
  hasHarnessFailure: boolean;
  check: CountsCheckResult | null;
}): 0 | 1 | typeof COUNTS_REGRESSION_EXIT_CODE {
  const { hasHarnessFailure, check } = params;
  if (hasHarnessFailure || !check || check.errors.length > 0) return 1;
  if (check.regressions.length > 0) return COUNTS_REGRESSION_EXIT_CODE;
  return 0;
}

/**
 * Combines harness, `--check` regression, and `--skip-if-slow` host-health
 * outcomes into a single `bench:app` exit code with precedence 1 > 2 > 3 > 0.
 */
export function resolveBenchExitCode(params: {
  hasHarnessFailure: boolean;
  hasCountsRegression: boolean;
  hostUnhealthy: boolean;
  skipIfSlow: boolean;
}): 0 | 1 | typeof COUNTS_REGRESSION_EXIT_CODE | typeof HOST_UNHEALTHY_EXIT_CODE {
  if (params.hasHarnessFailure) return 1;
  if (params.hasCountsRegression) return COUNTS_REGRESSION_EXIT_CODE;
  if (params.skipIfSlow && params.hostUnhealthy) return HOST_UNHEALTHY_EXIT_CODE;
  return 0;
}

function isTrialsCheckResult(
  result: CountsCheckResult | CountsTrialsCheckResult,
): result is CountsTrialsCheckResult {
  return 'trials' in result && Array.isArray(result.trials);
}

function formatRegressionsByPhase(byPhase: Record<string, number>): string {
  const entries = Object.entries(byPhase);
  if (entries.length === 0) return '';
  return entries.map(([phase, count]) => `${phase}: ${count}`).join(', ');
}

export function formatCheckReport(result: CountsCheckResult | CountsTrialsCheckResult): string {
  const lines: string[] = [];
  if (isTrialsCheckResult(result)) {
    const status = result.ok ? (result.passedOnlyOnRetry ? 'PASS (on retry)' : 'PASS') : 'FAIL';
    lines.push(
      `Baseline check: ${status} ` +
        `(${result.trialsRun}/${result.maxTrials} trial(s), ${result.strategy}; ` +
        `${result.checkedMetrics} gated metrics, ${result.regressions.length} regression(s), ` +
        `${result.passedOnRetry.length} passed on retry, ` +
        `${result.improvements.length} improvement(s), ${result.errors.length} error(s))`,
    );
    for (const t of result.trials) {
      const phaseSummary = formatRegressionsByPhase(t.regressionsByPhase);
      const suffix = phaseSummary ? ` [${phaseSummary}]` : '';
      lines.push(
        `  TRIAL    ${t.label}: ${t.ok ? 'PASS' : 'FAIL'} ` +
          `(${t.regressionCount} regression(s), ${t.improvementCount} improvement(s), ` +
          `${t.errorCount} error(s))${suffix}`,
      );
      if (result.trials.length > 1) {
        for (const r of t.regressions) {
          lines.push(
            `             ${r.phase}.${r.metric}: ${r.actual} > ${r.baseline} + ${r.tolerance} (delta +${r.delta})`,
          );
        }
      }
    }
    const firstLabel = result.trials[0]?.label;
    const nonInitial = Object.entries(result.selectedTrialByPhase).filter(
      ([, label]) => label !== firstLabel,
    );
    if (nonInitial.length > 0) {
      lines.push(
        `  SELECTED ${nonInitial.map(([phase, label]) => `${phase} -> ${label}`).join(', ')}`,
      );
    }
  } else {
    lines.push(
      `Baseline check: ${result.ok ? 'PASS' : 'FAIL'} ` +
        `(${result.checkedMetrics} gated metrics, ${result.regressions.length} regression(s), ` +
        `${result.improvements.length} improvement(s), ${result.errors.length} error(s))`,
    );
  }
  for (const err of result.errors) {
    lines.push(`  ERROR    ${err}`);
  }
  for (const item of result.regressions) {
    lines.push(
      `  REGRESS  ${item.phase}.${item.metric}: ${item.actual} > ${item.baseline} + ${item.tolerance} (delta +${item.delta})`,
    );
  }
  if (isTrialsCheckResult(result)) {
    for (const item of result.passedOnRetry) {
      const vals = item.trialValues
        .map((tv) => `${tv.label}=${tv.value ?? 'n/a'}${tv.regressed ? ' [REGRESS]' : ''}`)
        .join(', ');
      lines.push(
        `  RETRY-OK ${item.phase}.${item.metric}: ${item.actual} <= ${item.baseline} + ${item.tolerance} ` +
          `(passed only on retry in ${item.selectedTrial}; ${vals})`,
      );
    }
  }
  for (const item of result.improvements) {
    lines.push(
      `  IMPROVED ${item.phase}.${item.metric}: ${item.actual} < ${item.baseline} - ${item.tolerance} (delta ${item.delta})`,
    );
  }
  for (const item of result.informationalDrifts) {
    const sign = item.delta >= 0 ? '+' : '';
    lines.push(
      `  INFO     ${item.phase}.${item.metric}: ${item.actual} vs ${item.baseline} +/- ${item.tolerance} (delta ${sign}${item.delta}, informational)`,
    );
  }
  if (result.tightenHint) {
    lines.push(`  HINT     ${result.tightenHint}`);
  }
  return lines.join('\n');
}

export interface CheckSummaryMarkdownOptions {
  scenario?: string;
  skippedReason?: string | null;
  failedTrials?: ReadonlyArray<{ label: string; error: string }>;
}

/** Formats a Markdown job summary (for example `GITHUB_STEP_SUMMARY`) for `--check`. */
export function formatCheckSummaryMarkdown(
  result: CountsTrialsCheckResult | null,
  options: CheckSummaryMarkdownOptions = {},
): string {
  const failedTrials = options.failedTrials ?? [];
  const heading = options.scenario
    ? `### bench:app work counts (${options.scenario})`
    : '### bench:app work counts';
  const lines: string[] = [heading, ''];
  if (!result) {
    if (options.skippedReason && failedTrials.length === 0) {
      lines.push(`Status: **SKIPPED (unhealthy host)** -- ${options.skippedReason}`);
      return `${lines.join('\n')}\n`;
    }
    lines.push('Status: **FAIL (harness error)** -- no completed counts check.');
    for (const ft of failedTrials) {
      lines.push(`- \`${ft.label}\` failed: ${ft.error.split('\n')[0]}`);
    }
    return `${lines.join('\n')}\n`;
  }

  const hasError = failedTrials.length > 0 || result.errors.length > 0;
  const status = hasError
    ? 'FAIL (error)'
    : result.ok
      ? result.passedOnlyOnRetry
        ? 'PASS (on retry)'
        : 'PASS'
      : 'FAIL (regression)';
  lines.push(
    `Status: **${status}** | Trials: ${result.trialsRun}/${result.maxTrials} ` +
      `(\`${result.strategy}\`) | Gated metrics: ${result.checkedMetrics} | ` +
      `Regressions: ${result.regressions.length} | Passed on retry: ${result.passedOnRetry.length} | ` +
      `Improvements: ${result.improvements.length} | Errors: ${result.errors.length + failedTrials.length}`,
  );
  lines.push('');
  lines.push('| Trial | Status | Regressions | Improvements | Errors | Regressed phases |');
  lines.push('| --- | --- | ---: | ---: | ---: | --- |');
  for (const t of result.trials) {
    const phases = formatRegressionsByPhase(t.regressionsByPhase) || 'none';
    lines.push(
      `| \`${t.label}\` | ${t.ok ? 'PASS' : 'FAIL'} | ${t.regressionCount} | ` +
        `${t.improvementCount} | ${t.errorCount} | ${phases} |`,
    );
  }
  for (const ft of failedTrials) {
    const msg = (ft.error.split('\n')[0] ?? 'failed').replaceAll('|', '/');
    lines.push(`| \`${ft.label}\` | ERROR | - | - | 1 | ${msg} |`);
  }

  const firstLabel = result.trials[0]?.label;
  const nonInitial = Object.entries(result.selectedTrialByPhase).filter(
    ([, label]) => label !== firstLabel,
  );
  if (nonInitial.length > 0) {
    lines.push('');
    lines.push(
      `Selected non-initial phase trials: ${nonInitial.map(([p, l]) => `\`${p}\` -> \`${l}\``).join(', ')}.`,
    );
  }

  if (result.errors.length > 0) {
    lines.push('', '#### Errors');
    for (const err of result.errors) lines.push(`- ${err}`);
  }

  if (result.regressions.length > 0) {
    lines.push('', '#### Regressions (selected phase trial)');
    lines.push('| Metric | Selected trial | Actual | Baseline | Tol | Delta |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: |');
    for (const r of result.regressions) {
      const sel = result.selectedTrialByPhase[r.phase] ?? '-';
      lines.push(
        `| \`${r.phase}.${r.metric}\` | \`${sel}\` | ${r.actual} | ${r.baseline} | ${r.tolerance} | +${r.delta} |`,
      );
    }
  }

  if (result.passedOnRetry.length > 0) {
    lines.push('', '#### Passed only on retry');
    lines.push('| Metric | Selected | Baseline | Tol | Per-trial values |');
    lines.push('| --- | ---: | ---: | ---: | --- |');
    for (const item of result.passedOnRetry) {
      const vals = item.trialValues
        .map((tv) => `${tv.label}=${tv.value ?? 'n/a'}${tv.regressed ? '*' : ''}`)
        .join(', ');
      lines.push(
        `| \`${item.phase}.${item.metric}\` | ${item.actual} (\`${item.selectedTrial}\`) | ` +
          `${item.baseline} | ${item.tolerance} | ${vals} |`,
      );
    }
    lines.push('', '`*` marks a trial value above `baseline + tolerance`.');
  }

  if (result.improvements.length > 0) {
    lines.push('', '#### Improvements');
    for (const item of result.improvements) {
      lines.push(
        `- \`${item.phase}.${item.metric}\`: ${item.actual} < ${item.baseline} - ${item.tolerance} (delta ${item.delta})`,
      );
    }
    if (result.tightenHint) lines.push('', `Hint: ${result.tightenHint}`);
  }

  return `${lines.join('\n')}\n`;
}

/** Computes per-metric median across multiple counts trials for summary reporting. */
export function aggregateMedianCounts(
  trials: ReadonlyArray<Record<string, PhaseCountsInput>>,
): Record<string, PhaseCountsInput> {
  if (trials.length === 0) throw new RangeError('aggregateMedianCounts requires at least 1 trial');
  if (trials.length === 1) return trials[0]!;
  const out: Record<string, PhaseCountsInput> = {};
  const phases = new Set<string>();
  for (const t of trials) for (const p of Object.keys(t)) phases.add(p);
  for (const phase of phases) {
    const entries = trials.map((t) => t[phase]).filter((e): e is PhaseCountsInput => Boolean(e));
    if (entries.length === 0) continue;
    const scalars: Record<string, number> = {};
    for (const name of SCALAR_METRIC_NAMES) {
      scalars[name] = Math.round(median(entries.map((e) => e.scalars[name] ?? 0)));
    }
    const syscallOps = new Set<string>();
    const pathOps = new Set<string>();
    for (const e of entries) {
      for (const op of Object.keys(e.syscalls)) syscallOps.add(op);
      for (const op of Object.keys(e.distinctPaths)) pathOps.add(op);
    }
    const syscalls: Record<string, number> = {};
    for (const op of [...syscallOps].sort()) {
      const val = Math.round(median(entries.map((e) => e.syscalls[op] ?? 0)));
      if (val > 0) syscalls[op] = val;
    }
    const distinctPaths: Record<string, number> = {};
    for (const op of [...pathOps].sort()) {
      const val = Math.round(median(entries.map((e) => e.distinctPaths[op] ?? 0)));
      if (val > 0) distinctPaths[op] = val;
    }
    out[phase] = {
      scalars,
      syscalls,
      syscallsTotal: Math.round(median(entries.map((e) => e.syscallsTotal))),
      distinctPaths,
      pathTableOverflow: entries.reduce((sum, e) => sum + e.pathTableOverflow, 0),
      epochOverflow: entries.reduce((sum, e) => sum + e.epochOverflow, 0),
    };
  }
  return out;
}
