// Pure, isomorphic helpers and scenario definitions for the `fastify`,
// `edit-session`, and `container-churn` scenarios in
// packages/node/benchmarks/bench-app.mjs.
// Intentionally import-free and restricted to erasable TypeScript syntax so it
// runs directly in Node 24, Bun, Vitest, browsers, and `tsc --noEmit` without
// requiring allowImportingTsExtensions.

export const SCENARIO_NAMES = ['astro', 'fastify', 'edit-session', 'container-churn'] as const;
export type ScenarioName = (typeof SCENARIO_NAMES)[number];

export function isScenarioName(value: string): value is ScenarioName {
  return (SCENARIO_NAMES as readonly string[]).includes(value);
}

export const SCENARIO_BASELINE_FILES: Readonly<Record<ScenarioName, string>> = {
  astro: 'bench-app-baseline.json',
  fastify: 'bench-fastify-baseline.json',
  'edit-session': 'bench-edit-session-baseline.json',
  'container-churn': 'bench-container-churn-baseline.json',
};

export interface ScenarioPhaseDefinition {
  readonly id: string;
  readonly label: string;
  readonly overlapping: boolean;
  readonly nodePhase: string | null;
  readonly nodeComparisonNote?: string;
  readonly description: string;
}

export interface ScenarioWorkaround {
  readonly id: string;
  readonly appliesTo: 'tab' | 'tab and node';
  readonly action: string;
  readonly reason: string;
}

export type MetricUnit = 'ms' | 'rps' | 'bytes' | 'bytes_per_edit' | 'bytes_per_round' | 'count';
export type MetricDirection = 'lower' | 'higher';

export interface ScenarioMetricDefinition {
  readonly id: string;
  readonly label: string;
  readonly unit: MetricUnit;
  readonly direction: MetricDirection;
  readonly signed: boolean;
  /** Whether this metric participates in the Holm-Bonferroni A/B family. */
  readonly abGated: boolean;
  /** Whether a tab/Node ratio is shown in the timing comparison table. */
  readonly compareRatio: boolean;
  readonly note?: string;
}

export interface ScenarioMinEffect {
  abs: number;
  pct: number;
}

export interface ScenarioPhaseCounts {
  scalars: Record<string, number>;
  syscalls: Record<string, number>;
  syscallsTotal: number;
  distinctPaths: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Pure math helpers (percentiles, OLS slope)
// ---------------------------------------------------------------------------

function roundTo(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Linear-interpolated empirical percentile (R-7 / NumPy default) for p in
 * [0, 100]. Matches the exact median at p = 50.
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    throw new RangeError('percentile requires at least one value');
  }
  if (!Number.isFinite(p) || p < 0 || p > 100) {
    throw new RangeError(`percentile p must be in [0, 100] (got ${p})`);
  }
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i]!)) {
      throw new RangeError(`percentile value at index ${i} must be finite (got ${values[i]})`);
    }
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo);
}

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

/**
 * Ordinary least-squares slope dy/dx using centered sums of squares so large
 * y offsets (such as multi-GiB PSS values) do not lose precision.
 */
export function olsSlope(points: readonly Point2D[]): number {
  if (points.length < 2) {
    throw new RangeError(`olsSlope requires at least 2 points (got ${points.length})`);
  }
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      throw new RangeError(`olsSlope point at index ${i} must be finite`);
    }
    sumX += pt.x;
    sumY += pt.y;
  }
  const meanX = sumX / points.length;
  const meanY = sumY / points.length;
  let sxx = 0;
  let sxy = 0;
  for (const pt of points) {
    const dx = pt.x - meanX;
    sxx += dx * dx;
    sxy += dx * (pt.y - meanY);
  }
  if (sxx === 0) {
    throw new RangeError('olsSlope requires at least two distinct x values');
  }
  return sxy / sxx;
}

// ---------------------------------------------------------------------------
// Scenario 1: Fastify HTTP server under load (`fastify`)
// ---------------------------------------------------------------------------

export const FASTIFY_FIXTURE_NAME = 'fastify-http';
export const EXPECTED_FASTIFY_VERSIONS = {
  fastify: '5.12.9',
} as const;
export const FASTIFY_GUEST_PORT = 3000;
export const FASTIFY_READY_HEADING = 'fastify-http ready';
export const FASTIFY_PAYLOAD_BYTES = 64 * 1024;
export const FASTIFY_PAYLOAD_FIRST_BYTE = 0x30; // '0'
export const FASTIFY_PAYLOAD_LAST_BYTE = 0x0a; // '\n'
export const FASTIFY_ECHO_NOTE_LENGTH = 890;
export const FASTIFY_WORKAROUNDS: readonly ScenarioWorkaround[] = [];

export type FastifyRouteKind = 'json' | 'echo' | 'payload';

export interface FastifyLoadPhaseSpec {
  readonly id: string;
  readonly label: string;
  readonly route: FastifyRouteKind;
  readonly requests: number;
  readonly concurrency: number;
  readonly description: string;
}

export const FASTIFY_WARMUP_SPECS: readonly FastifyLoadPhaseSpec[] = [
  {
    id: 'warmup_json',
    label: 'Warmup GET /json',
    route: 'json',
    requests: 18,
    concurrency: 6,
    description: 'Excluded from measured phases; warms up to 6 keep-alive connections.',
  },
  {
    id: 'warmup_echo',
    label: 'Warmup POST /echo',
    route: 'echo',
    requests: 18,
    concurrency: 6,
    description: 'Excluded from measured phases; warms up to 6 keep-alive connections.',
  },
  {
    id: 'warmup_payload',
    label: 'Warmup GET /payload',
    route: 'payload',
    requests: 18,
    concurrency: 6,
    description: 'Excluded from measured phases; warms up to 6 keep-alive connections.',
  },
];

export const FASTIFY_LOAD_PHASES: readonly FastifyLoadPhaseSpec[] = [
  {
    id: 'get_json_c1',
    label: 'GET /json (500 req, c=1)',
    route: 'json',
    requests: 500,
    concurrency: 1,
    description: 'Sequential small JSON GET with AsyncLocalStorage reqId verified across await.',
  },
  {
    id: 'get_json_c6',
    label: 'GET /json (2400 req, c=6)',
    route: 'json',
    requests: 2400,
    concurrency: 6,
    description:
      'Concurrent small JSON GET (c=6 matches Chromium HTTP/1.1 6-socket-per-origin limit).',
  },
  {
    id: 'post_echo_c6',
    label: 'POST /echo (1200 req, c=6, ~1 KiB)',
    route: 'echo',
    requests: 1200,
    concurrency: 6,
    description:
      'Concurrent ~1 KiB JSON POST validated by Fastify JSON schema (Ajv), returning 201 + reqId.',
  },
  {
    id: 'get_payload_c6',
    label: 'GET /payload (900 req, c=6, 64 KiB)',
    route: 'payload',
    requests: 900,
    concurrency: 6,
    description: 'Concurrent 64 KiB binary/ASCII GET exercising body transfer and copying.',
  },
];

export const FASTIFY_COUNT_PHASES: readonly ScenarioPhaseDefinition[] = [
  {
    id: 'server_ready',
    label: 'Server start: listening',
    overlapping: false,
    nodePhase: 'server_ready',
    description: 'Spawn node /app/server.mjs until LISTENING http://127.0.0.1:<port> is printed.',
  },
  {
    id: 'warmup',
    label: 'Warmup (GET / + warmup requests, informational)',
    overlapping: false,
    nodePhase: null,
    description:
      'Open same-origin preview page, verify one invalid POST /echo returns 400, and run warmup requests (excluded from timing metrics).',
  },
  ...FASTIFY_LOAD_PHASES.map((p) => ({
    id: p.id,
    label: p.label,
    overlapping: false,
    nodePhase: p.id,
    description: p.description,
  })),
];

export const FASTIFY_INFORMATIONAL_COUNT_PHASES = ['warmup'] as const;

export const FASTIFY_SEMANTICS_SUMMARY = [
  'Fresh browser context and BrowserContainer per trial with asyncContext: experimental; Fastify 5.12.9 runs unmodified with an AsyncLocalStorage onRequest hook verified across await on every response.',
  'Load is driven by same-origin fetch() (cache: no-store) from a Chromium page loaded at GET / on the preview origin (tab) and at http://127.0.0.1:<port>/ (Node reference).',
  'Warmup (18 requests per route at c=6 plus 1 invalid POST /echo expecting HTTP 400) is excluded from measured timings. Concurrency 6 matches Chromium HTTP/1.1 6-socket-per-origin limit on the Node side.',
  'A/B gates server_ready, *_rps (higher is better), *_p50_ms, *_p95_ms, *_p99_ms, and peak_pss_bytes; *_total_ms is reported and saved but omitted from the Holm family because it equals N * 1000 / rps.',
] as const;

export const FASTIFY_METRICS: readonly ScenarioMetricDefinition[] = [
  {
    id: 'server_ready',
    label: 'Server ready',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: true,
  },
  ...FASTIFY_LOAD_PHASES.flatMap((p): ScenarioMetricDefinition[] => [
    {
      id: `${p.id}_total_ms`,
      label: `${p.id} total`,
      unit: 'ms',
      direction: 'lower',
      signed: false,
      abGated: false,
      compareRatio: true,
      note: 'not A/B gated (= N/rps)',
    },
    {
      id: `${p.id}_rps`,
      label: `${p.id} throughput`,
      unit: 'rps',
      direction: 'higher',
      signed: false,
      abGated: true,
      compareRatio: true,
      note: 'higher is better',
    },
    {
      id: `${p.id}_p50_ms`,
      label: `${p.id} p50`,
      unit: 'ms',
      direction: 'lower',
      signed: false,
      abGated: true,
      compareRatio: true,
    },
    {
      id: `${p.id}_p95_ms`,
      label: `${p.id} p95`,
      unit: 'ms',
      direction: 'lower',
      signed: false,
      abGated: true,
      compareRatio: true,
    },
    {
      id: `${p.id}_p99_ms`,
      label: `${p.id} p99`,
      unit: 'ms',
      direction: 'lower',
      signed: false,
      abGated: true,
      compareRatio: true,
    },
  ]),
  {
    id: 'peak_pss_bytes',
    label: 'Peak PSS',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
    note: 'tab browser tree vs Node server tree',
  },
];

export const FASTIFY_AB_METRICS: readonly ScenarioMetricDefinition[] = FASTIFY_METRICS.filter(
  (m) => m.abGated,
);

/** Rounding step for `deriveAbNoiseFloor` on sub-10ms Fastify latency metrics. */
export const FASTIFY_NOISE_FLOOR_ABS_STEPS: Readonly<Record<string, number>> = Object.fromEntries(
  FASTIFY_LOAD_PHASES.flatMap((p) => [
    [`${p.id}_p50_ms`, 0.1],
    [`${p.id}_p95_ms`, 0.1],
    [`${p.id}_p99_ms`, 0.1],
  ]),
);

/**
 * Per-metric minimum effect thresholds for `--scenario fastify`, derived via
 * `deriveAbNoiseFloor` (with `FASTIFY_NOISE_FLOOR_ABS_STEPS`) from a 6-pair
 * (12-run, ABBAABBAABBA) same-dist A/A run on 2027-01-01 (commit 0b6c8d2,
 * Chromium 145.0.7632.6, runner Node v24.16.0, linux-x64, 24 CPUs, 1m load
 * 1.81-5.20, 0 load warnings, 18/18 "no conclusion").
 */
export const FASTIFY_AB_MIN_EFFECTS: Readonly<Record<string, ScenarioMinEffect>> = {
  server_ready: { abs: 101, pct: 1.1 },
  get_json_c1_rps: { abs: 12, pct: 3.8 },
  get_json_c1_p50_ms: { abs: 0.1, pct: 3 },
  get_json_c1_p95_ms: { abs: 0.6, pct: 9.6 },
  get_json_c1_p99_ms: { abs: 0.9, pct: 14.8 },
  get_json_c6_rps: { abs: 45, pct: 5.3 },
  get_json_c6_p50_ms: { abs: 0.4, pct: 6.3 },
  get_json_c6_p95_ms: { abs: 0.6, pct: 5.7 },
  get_json_c6_p99_ms: { abs: 0.8, pct: 3.6 },
  post_echo_c6_rps: { abs: 23, pct: 3.1 },
  post_echo_c6_p50_ms: { abs: 0.3, pct: 4 },
  post_echo_c6_p95_ms: { abs: 1.7, pct: 12.8 },
  post_echo_c6_p99_ms: { abs: 1.7, pct: 5.2 },
  get_payload_c6_rps: { abs: 47, pct: 6.6 },
  get_payload_c6_p50_ms: { abs: 0.5, pct: 5.9 },
  get_payload_c6_p95_ms: { abs: 0.7, pct: 5 },
  get_payload_c6_p99_ms: { abs: 1.9, pct: 9.8 },
  peak_pss_bytes: { abs: 18 * 1024 * 1024, pct: 2.8 },
};

export function isFastifyReadyLine(line: string, port: number): boolean {
  return line.trim() === `LISTENING http://127.0.0.1:${port}`;
}

export interface FastifyEchoBody {
  seq: number;
  kind: 'bench';
  tags: string[];
  meta: { source: string; version: number; active: boolean };
  note: string;
}

export function buildFastifyEchoBody(seq: number): FastifyEchoBody {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new RangeError(`seq must be a non-negative integer (got ${seq})`);
  }
  const chunk = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const note = chunk
    .repeat(Math.ceil(FASTIFY_ECHO_NOTE_LENGTH / chunk.length))
    .slice(0, FASTIFY_ECHO_NOTE_LENGTH);
  return {
    seq,
    kind: 'bench',
    tags: ['http', 'fastify', 'als', 'echo'],
    meta: { source: 'bench-app', version: 1, active: true },
    note,
  };
}

export interface HttpLoadPhaseSummary {
  id: string;
  route: FastifyRouteKind;
  requests: number;
  concurrency: number;
  totalMs: number;
  rps: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  bytesSent: number;
  bytesReceived: number;
}

export function summarizeHttpLoadPhase(
  spec: FastifyLoadPhaseSpec,
  raw: {
    totalMs: number;
    latenciesMs: readonly number[];
    bytesSent: number;
    bytesReceived: number;
  },
): HttpLoadPhaseSummary {
  if (raw.latenciesMs.length !== spec.requests) {
    throw new Error(
      `Phase ${spec.id} expected ${spec.requests} completed requests, got ${raw.latenciesMs.length}`,
    );
  }
  if (!Number.isFinite(raw.totalMs) || raw.totalMs <= 0) {
    throw new RangeError(`Phase ${spec.id} totalMs must be positive finite (got ${raw.totalMs})`);
  }
  const rps = (spec.requests * 1000) / raw.totalMs;
  return {
    id: spec.id,
    route: spec.route,
    requests: spec.requests,
    concurrency: spec.concurrency,
    totalMs: roundTo(raw.totalMs, 2),
    rps: roundTo(rps, 2),
    minMs: roundTo(percentile(raw.latenciesMs, 0), 2),
    p50Ms: roundTo(percentile(raw.latenciesMs, 50), 2),
    p95Ms: roundTo(percentile(raw.latenciesMs, 95), 2),
    p99Ms: roundTo(percentile(raw.latenciesMs, 99), 2),
    maxMs: roundTo(percentile(raw.latenciesMs, 100), 2),
    bytesSent: raw.bytesSent,
    bytesReceived: raw.bytesReceived,
  };
}

// ---------------------------------------------------------------------------
// Scenario 2: Long Astro editing session (`edit-session`)
// ---------------------------------------------------------------------------

export const DEFAULT_EDIT_SESSION_EDITS = 30;
export const MIN_EDIT_SESSION_EDITS = 6;
export const EDIT_SESSION_CHECKPOINT_EVERY = 5;
export const EDIT_SESSION_SETTLE_MS = 2000;

export type EditWindowPhase = 'edits_warmup' | 'edits_early' | 'edits_late';

export interface EditSessionPartition {
  totalEdits: number;
  warmupCount: number;
  measuredCount: number;
  earlyCount: number;
  lateCount: number;
  warmupEnd: number;
  earlyEnd: number;
  /** 1-based edit indices where periodic PSS checkpoints are taken (after warmup, before final). */
  periodicCheckpointEdits: number[];
}

export function partitionEditSession(
  totalEdits: number,
  checkpointEvery = EDIT_SESSION_CHECKPOINT_EVERY,
): EditSessionPartition {
  if (!Number.isInteger(totalEdits) || totalEdits < MIN_EDIT_SESSION_EDITS) {
    throw new RangeError(
      `totalEdits must be an integer >= ${MIN_EDIT_SESSION_EDITS} (got ${totalEdits})`,
    );
  }
  if (!Number.isInteger(checkpointEvery) || checkpointEvery < 1) {
    throw new RangeError(`checkpointEvery must be an integer >= 1 (got ${checkpointEvery})`);
  }
  const warmupCount = Math.floor(totalEdits / 6);
  const measuredCount = totalEdits - warmupCount;
  const earlyCount = Math.floor(measuredCount / 2);
  const lateCount = measuredCount - earlyCount;
  const warmupEnd = warmupCount;
  const earlyEnd = warmupCount + earlyCount;
  const periodicCheckpointEdits: number[] = [];
  for (let k = checkpointEvery; k < totalEdits; k += checkpointEvery) {
    if (k > warmupEnd) periodicCheckpointEdits.push(k);
  }
  return {
    totalEdits,
    warmupCount,
    measuredCount,
    earlyCount,
    lateCount,
    warmupEnd,
    earlyEnd,
    periodicCheckpointEdits,
  };
}

export function editPhaseForIndex(
  editIndex: number,
  partition: EditSessionPartition,
): EditWindowPhase {
  if (!Number.isInteger(editIndex) || editIndex < 1 || editIndex > partition.totalEdits) {
    throw new RangeError(`editIndex must be in [1, ${partition.totalEdits}] (got ${editIndex})`);
  }
  if (editIndex <= partition.warmupEnd) return 'edits_warmup';
  if (editIndex <= partition.earlyEnd) return 'edits_early';
  return 'edits_late';
}

export interface EditFixtureContent {
  editIndex: number;
  heading: string;
  expectedTotal: number;
  source: string;
}

/**
 * Builds deterministic, timestamp-free Astro page source for 1-based edit k.
 * Includes a small frontmatter computation so Astro recompiles and Vite
 * invalidates and re-evaluates the module on every edit.
 */
export function buildEditIndexAstro(editIndex: number): EditFixtureContent {
  if (!Number.isInteger(editIndex) || editIndex < 1) {
    throw new RangeError(`editIndex must be an integer >= 1 (got ${editIndex})`);
  }
  const heading = `Edit ${editIndex}`;
  // sum_{n=1..5} (n * editIndex + 7) = 15 * editIndex + 35
  const expectedTotal = 15 * editIndex + 35;
  const source = [
    '---',
    `const edit = ${editIndex};`,
    'const items = [1, 2, 3, 4, 5].map((n) => n * edit + 7);',
    'const total = items.reduce((sum, n) => sum + n, 0);',
    '---',
    `<h1>${heading}</h1>`,
    '<p data-edit={edit} data-total={total}>total={total}</p>',
    '',
  ].join('\n');
  return { editIndex, heading, expectedTotal, source };
}

export function buildEditSessionCountPhases(
  partition: EditSessionPartition,
): ScenarioPhaseDefinition[] {
  return [
    {
      id: 'server_ready',
      label: 'Cold start: server ready',
      overlapping: false,
      nodePhase: 'server_ready',
      description: 'Cold Astro dev start (.astro and node_modules/.vite cleared) until ready URL.',
    },
    {
      id: 'first_page',
      label: 'Cold start: first page + settle',
      overlapping: false,
      nodePhase: 'first_page',
      description:
        'Navigate to GET / until initial <h1> is visible, plus load, [vite] connected, and dep-bundling settle.',
    },
    {
      id: 'edits_warmup',
      label: `Edits warmup (${partition.warmupCount} edits, #1-#${partition.warmupEnd})`,
      overlapping: false,
      nodePhase: null,
      description: 'Initial sequential edits excluded from post-warmup latency and growth metrics.',
    },
    {
      id: 'edits_early',
      label: `Edits early (${partition.earlyCount} edits, #${partition.warmupEnd + 1}-#${partition.earlyEnd})`,
      overlapping: false,
      nodePhase: null,
      description: 'First half of post-warmup sequential edits (grouped in one counter epoch).',
    },
    {
      id: 'edits_late',
      label: `Edits late (${partition.lateCount} edits, #${partition.earlyEnd + 1}-#${partition.totalEdits})`,
      overlapping: false,
      nodePhase: null,
      description: 'Second half of post-warmup sequential edits (grouped in one counter epoch).',
    },
  ];
}

export const EDIT_SESSION_SEMANTICS_SUMMARY = [
  'Reuses fixtures/astro-one-page/ (cold start with .astro and node_modules/.vite cleared); restores src/pages/index.astro to its initial content in finally on Node.',
  'Performs N sequential deterministic edits (default 30, --edits N, min 6) with a small frontmatter computation; waits for exact <h1>Edit k</h1> visible, verifies computed data-total, and waits for load plus [vite] connected after any reload before starting edit k+1.',
  'Edits are partitioned into warmup (floor(N/6)), early (first half of remainder), and late (second half of remainder) so work counts use only 5 epochs (well under the 63-epoch cap) and expose per-edit growth.',
  'PSS checkpoints run outside edit latency timers (after first_page, after warmup, every 5 edits, after final edit, and after a 2,000 ms idle settle). Tab absolute PSS covers the whole Chromium tree while Node covers the server tree only; compare growth and slope for retention signals.',
  'Signed metrics (edit_drift_ms, pss_growth_bytes, pss_slope_bytes_per_edit) omit relative percentage change in A/B mode and gate strictly on absolute minimum effect.',
] as const;

export const EDIT_SESSION_METRICS: readonly ScenarioMetricDefinition[] = [
  {
    id: 'server_ready',
    label: 'Server ready (cold)',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: true,
    note: 'context only (gated in astro)',
  },
  {
    id: 'first_page',
    label: 'First page (cold)',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: true,
    note: 'context only (gated in astro)',
  },
  {
    id: 'edit_p50_ms',
    label: 'Edit latency p50',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: true,
    note: 'post-warmup',
  },
  {
    id: 'edit_p95_ms',
    label: 'Edit latency p95',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: true,
    note: 'post-warmup',
  },
  {
    id: 'edit_p99_ms',
    label: 'Edit latency p99',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: true,
    note: 'post-warmup',
  },
  {
    id: 'edit_early_median_ms',
    label: 'Edit early median',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: true,
  },
  {
    id: 'edit_late_median_ms',
    label: 'Edit late median',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: true,
  },
  {
    id: 'edit_drift_ms',
    label: 'Edit drift (late - early)',
    unit: 'ms',
    direction: 'lower',
    signed: true,
    abGated: true,
    compareRatio: false,
    note: 'signed (late - early)',
  },
  {
    id: 'edit_total_ms',
    label: 'Edit total (post-warmup)',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: true,
    note: 'sum of edit-to-visible',
  },
  {
    id: 'peak_pss_bytes',
    label: 'Peak PSS',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
    note: 'tab browser tree vs Node server tree',
  },
  {
    id: 'pss_after_warmup_bytes',
    label: 'PSS after warmup',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
  },
  {
    id: 'pss_after_edits_bytes',
    label: 'PSS after final edit',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
  },
  {
    id: 'pss_settled_bytes',
    label: 'PSS after 2s settle',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
  },
  {
    id: 'pss_growth_bytes',
    label: 'PSS growth (settled - warmup)',
    unit: 'bytes',
    direction: 'lower',
    signed: true,
    abGated: true,
    compareRatio: false,
    note: 'signed (settled - warmup)',
  },
  {
    id: 'pss_slope_bytes_per_edit',
    label: 'PSS OLS slope',
    unit: 'bytes_per_edit',
    direction: 'lower',
    signed: true,
    abGated: true,
    compareRatio: false,
    note: 'signed, post-warmup checkpoints',
  },
];

export const EDIT_SESSION_AB_METRICS: readonly ScenarioMetricDefinition[] =
  EDIT_SESSION_METRICS.filter((m) => m.abGated);

/**
 * Per-metric minimum effect thresholds for `--scenario edit-session` (default
 * 30 edits), derived via `deriveAbNoiseFloor` from a 4-pair (8-run, ABBAABBA)
 * same-dist A/A run on 2027-01-01 (commit 0b6c8d2, Chromium 145.0.7632.6,
 * runner Node v24.16.0, linux-x64, 24 CPUs, 1m load 1.98-2.66, 0 load
 * warnings, 13/13 "no conclusion"). Signed metrics use `pct: 0` (absolute-only
 * gate).
 */
export const EDIT_SESSION_AB_MIN_EFFECTS: Readonly<Record<string, ScenarioMinEffect>> = {
  edit_p50_ms: { abs: 17, pct: 7.6 },
  edit_p95_ms: { abs: 52, pct: 3.4 },
  edit_p99_ms: { abs: 102, pct: 7.1 },
  edit_early_median_ms: { abs: 27, pct: 11.4 },
  edit_late_median_ms: { abs: 13, pct: 6.3 },
  edit_drift_ms: { abs: 26, pct: 0 },
  edit_total_ms: { abs: 285, pct: 5.1 },
  peak_pss_bytes: { abs: 34 * 1024 * 1024, pct: 2.5 },
  pss_after_warmup_bytes: { abs: 11 * 1024 * 1024, pct: 1 },
  pss_after_edits_bytes: { abs: 34 * 1024 * 1024, pct: 2.5 },
  pss_settled_bytes: { abs: 52 * 1024 * 1024, pct: 3.8 },
  pss_growth_bytes: { abs: 54 * 1024 * 1024, pct: 0 },
  pss_slope_bytes_per_edit: { abs: 1846 * 1024, pct: 0 },
};

export interface EditRecord {
  editIndex: number;
  phase: EditWindowPhase;
  editMs: number;
  readyForNextMs: number;
  reloaded: boolean;
}

export interface EditLatencySummary {
  editP50Ms: number;
  editP95Ms: number;
  editP99Ms: number;
  editMaxMs: number;
  editMinMs: number;
  editEarlyMedianMs: number;
  editLateMedianMs: number;
  editDriftMs: number;
  editTotalMs: number;
  warmupMedianMs: number;
  allEditsTotalMs: number;
  postWarmupReadyTotalMs: number;
}

export function summarizeEditSessionLatencies(
  edits: readonly EditRecord[],
  partition: EditSessionPartition,
): EditLatencySummary {
  if (edits.length !== partition.totalEdits) {
    throw new Error(`Expected ${partition.totalEdits} edit records, got ${edits.length}`);
  }
  const warmup: number[] = [];
  const early: number[] = [];
  const late: number[] = [];
  let postWarmupReadyTotal = 0;
  let allTotal = 0;
  for (const rec of edits) {
    if (!Number.isFinite(rec.editMs) || rec.editMs < 0) {
      throw new RangeError(`Invalid editMs for edit ${rec.editIndex}: ${rec.editMs}`);
    }
    allTotal += rec.editMs;
    if (rec.phase === 'edits_warmup') {
      warmup.push(rec.editMs);
    } else if (rec.phase === 'edits_early') {
      early.push(rec.editMs);
      postWarmupReadyTotal += rec.readyForNextMs;
    } else {
      late.push(rec.editMs);
      postWarmupReadyTotal += rec.readyForNextMs;
    }
  }
  if (
    warmup.length !== partition.warmupCount ||
    early.length !== partition.earlyCount ||
    late.length !== partition.lateCount
  ) {
    throw new Error(
      `Edit phase counts (${warmup.length}/${early.length}/${late.length}) do not match partition ` +
        `(${partition.warmupCount}/${partition.earlyCount}/${partition.lateCount})`,
    );
  }
  const measured = [...early, ...late];
  const earlyMed = percentile(early, 50);
  const lateMed = percentile(late, 50);
  const measuredTotal = measured.reduce((sum, v) => sum + v, 0);
  return {
    editP50Ms: roundTo(percentile(measured, 50), 2),
    editP95Ms: roundTo(percentile(measured, 95), 2),
    editP99Ms: roundTo(percentile(measured, 99), 2),
    editMaxMs: roundTo(percentile(measured, 100), 2),
    editMinMs: roundTo(percentile(measured, 0), 2),
    editEarlyMedianMs: roundTo(earlyMed, 2),
    editLateMedianMs: roundTo(lateMed, 2),
    editDriftMs: roundTo(lateMed - earlyMed, 2),
    editTotalMs: roundTo(measuredTotal, 2),
    warmupMedianMs: roundTo(percentile(warmup, 50), 2),
    allEditsTotalMs: roundTo(allTotal, 2),
    postWarmupReadyTotalMs: roundTo(postWarmupReadyTotal, 2),
  };
}

export interface PssCheckpoint {
  label: string;
  editIndex: number;
  includeInSlope: boolean;
  totalPssBytes: number;
  rendererPssBytes: number | null;
  rendererProcesses: number | null;
  swapPssBytes: number;
  rssBytes: number;
  processCount: number;
  elapsedMs: number;
}

export interface EditMemoryCurveSummary {
  pssAfterFirstPageBytes: number | null;
  pssAfterWarmupBytes: number | null;
  pssAfterEditsBytes: number | null;
  pssSettledBytes: number | null;
  pssGrowthBytes: number | null;
  pssSlopeBytesPerEdit: number | null;
  rendererGrowthBytes: number | null;
  rendererSlopeBytesPerEdit: number | null;
  slopePoints: number;
}

export function summarizeEditMemoryCurve(
  checkpoints: readonly PssCheckpoint[],
): EditMemoryCurveSummary {
  const byLabel = new Map<string, PssCheckpoint>();
  for (const cp of checkpoints) byLabel.set(cp.label, cp);
  const firstPage = byLabel.get('after_first_page') ?? null;
  const warmup = byLabel.get('after_warmup') ?? null;
  const afterEdits = byLabel.get('after_edits') ?? null;
  const settled = byLabel.get('settled') ?? null;

  const slopeCps = checkpoints.filter((cp) => cp.includeInSlope);
  const pssSlopeBytesPerEdit =
    slopeCps.length >= 2
      ? roundTo(olsSlope(slopeCps.map((cp) => ({ x: cp.editIndex, y: cp.totalPssBytes }))), 2)
      : null;

  const rendererSlopeCps = slopeCps.filter(
    (cp): cp is PssCheckpoint & { rendererPssBytes: number } => cp.rendererPssBytes !== null,
  );
  const rendererSlopeBytesPerEdit =
    rendererSlopeCps.length >= 2
      ? roundTo(
          olsSlope(rendererSlopeCps.map((cp) => ({ x: cp.editIndex, y: cp.rendererPssBytes }))),
          2,
        )
      : null;

  const pssGrowthBytes = warmup && settled ? settled.totalPssBytes - warmup.totalPssBytes : null;
  const rendererGrowthBytes =
    warmup && settled && warmup.rendererPssBytes !== null && settled.rendererPssBytes !== null
      ? settled.rendererPssBytes - warmup.rendererPssBytes
      : null;

  return {
    pssAfterFirstPageBytes: firstPage ? firstPage.totalPssBytes : null,
    pssAfterWarmupBytes: warmup ? warmup.totalPssBytes : null,
    pssAfterEditsBytes: afterEdits ? afterEdits.totalPssBytes : null,
    pssSettledBytes: settled ? settled.totalPssBytes : null,
    pssGrowthBytes,
    pssSlopeBytesPerEdit,
    rendererGrowthBytes,
    rendererSlopeBytesPerEdit,
    slopePoints: slopeCps.length,
  };
}

export interface EditCountDeltaRow {
  metric: string;
  earlyTotal: number;
  lateTotal: number;
  earlyPerEdit: number;
  latePerEdit: number;
  deltaPerEdit: number;
  ratio: number | null;
}

export interface EditDistinctPathDeltaRow {
  op: string;
  earlyDistinct: number;
  lateDistinct: number;
  delta: number;
}

export interface EditCountsDeltaReport {
  earlyCount: number;
  lateCount: number;
  perEdit: EditCountDeltaRow[];
  distinctPaths: EditDistinctPathDeltaRow[];
}

/**
 * Compares `edits_early` vs `edits_late` work counts normalized per edit so
 * O(N) syscall, module, or rewrite growth stands out even when early and late
 * window sizes differ by 1. Distinct-path counts are set unions over each
 * window and are reported as raw totals rather than divided by edit count.
 */
export function computeEditCountsDelta(
  early: ScenarioPhaseCounts,
  late: ScenarioPhaseCounts,
  earlyCount: number,
  lateCount: number,
): EditCountsDeltaReport {
  if (!Number.isInteger(earlyCount) || earlyCount < 1) {
    throw new RangeError(`earlyCount must be an integer >= 1 (got ${earlyCount})`);
  }
  if (!Number.isInteger(lateCount) || lateCount < 1) {
    throw new RangeError(`lateCount must be an integer >= 1 (got ${lateCount})`);
  }
  const perEdit: EditCountDeltaRow[] = [];
  const pushRow = (metric: string, earlyTotal: number, lateTotal: number) => {
    if (earlyTotal === 0 && lateTotal === 0) return;
    const earlyPerEdit = earlyTotal / earlyCount;
    const latePerEdit = lateTotal / lateCount;
    perEdit.push({
      metric,
      earlyTotal,
      lateTotal,
      earlyPerEdit: roundTo(earlyPerEdit, 3),
      latePerEdit: roundTo(latePerEdit, 3),
      deltaPerEdit: roundTo(latePerEdit - earlyPerEdit, 3),
      ratio: earlyPerEdit > 0 ? roundTo(latePerEdit / earlyPerEdit, 3) : null,
    });
  };

  const scalarKeys = [...new Set([...Object.keys(early.scalars), ...Object.keys(late.scalars)])];
  for (const key of scalarKeys) {
    pushRow(key, early.scalars[key] ?? 0, late.scalars[key] ?? 0);
  }
  pushRow('syscalls.total', early.syscallsTotal, late.syscallsTotal);
  const syscallOps = [
    ...new Set([...Object.keys(early.syscalls), ...Object.keys(late.syscalls)]),
  ].sort();
  for (const op of syscallOps) {
    pushRow(`syscalls.${op}`, early.syscalls[op] ?? 0, late.syscalls[op] ?? 0);
  }

  const distinctOps = [
    ...new Set([...Object.keys(early.distinctPaths), ...Object.keys(late.distinctPaths)]),
  ].sort();
  const distinctPaths: EditDistinctPathDeltaRow[] = distinctOps.map((op) => {
    const earlyDistinct = early.distinctPaths[op] ?? 0;
    const lateDistinct = late.distinctPaths[op] ?? 0;
    return { op, earlyDistinct, lateDistinct, delta: lateDistinct - earlyDistinct };
  });

  return { earlyCount, lateCount, perEdit, distinctPaths };
}

// ---------------------------------------------------------------------------
// Scenario 3: Sequential BrowserContainer churn (`container-churn`)
// ---------------------------------------------------------------------------

export const DEFAULT_CONTAINER_CHURN_ROUNDS = 12;
export const MIN_CONTAINER_CHURN_ROUNDS = 4;
export const CONTAINER_CHURN_SETTLE_MS = 2000;
export const CONTAINER_CHURN_WORKER_DRAIN_TIMEOUT_MS = 1000;
export const CONTAINER_CHURN_WORKER_DRAIN_POLL_MS = 20;
export const CONTAINER_CHURN_SW_DRAIN_TIMEOUT_MS = 1000;
export const PREVIEW_SW_SCRIPT_NAME = '__inbrowser_preview_sw.js';

export interface CdpServiceWorkerRegistration {
  registrationId: string;
  scopeURL?: string;
  isDeleted?: boolean;
}

export interface CdpServiceWorkerVersion {
  versionId: string;
  registrationId: string;
  scriptURL: string;
  runningStatus: string;
  status: string;
  controlledClients?: readonly string[];
}

export interface PreviewServiceWorkerClassification {
  /** Preview SW versions not proven deleted, redundant, and 0-client (never stopped). */
  activeVersionIds: string[];
  /** Preview SW registration IDs that are missing or do not have isDeleted === true. */
  activeRegistrationIds: string[];
  /** Number of active preview SW versions (includes stopped-but-still-registered versions). */
  activeCount: number;
  /** Deleted, redundant, 0-client preview SW versions still running (safe to stop via CDP). */
  redundantRunningVersionIds: string[];
  /** Deleted, redundant, 0-client preview SW versions already stopped. */
  redundantStoppedCount: number;
  /** Non-preview (root) SW versions with runningStatus !== 'stopped'. */
  rootRunningCount: number;
}

/**
 * Splits CDP `ServiceWorker` versions into active preview SWs (anything still
 * registered, non-redundant, missing its registration record, or controlling a
 * client) and deleted/redundant/0-client preview SWs. Only the latter are safe
 * to stop via `ServiceWorker.stopWorker` to clear Playwright CDP auto-attach
 * pinning without masking a real Service Worker leak.
 */
export function classifyPreviewServiceWorkers(
  registrations: Iterable<CdpServiceWorkerRegistration>,
  versions: Iterable<CdpServiceWorkerVersion>,
): PreviewServiceWorkerClassification {
  const regById = new Map<string, CdpServiceWorkerRegistration>();
  for (const reg of registrations) regById.set(reg.registrationId, reg);

  const activeVersionIds: string[] = [];
  const activeRegSet = new Set<string>();
  const redundantRunningVersionIds: string[] = [];
  let redundantStoppedCount = 0;
  let rootRunningCount = 0;

  for (const ver of versions) {
    const isRunning = ver.runningStatus !== 'stopped';
    if (!ver.scriptURL.includes(PREVIEW_SW_SCRIPT_NAME)) {
      if (isRunning) rootRunningCount += 1;
      continue;
    }
    const reg = regById.get(ver.registrationId);
    const isDeleted = reg?.isDeleted === true;
    if (!isDeleted) activeRegSet.add(ver.registrationId);
    const clientCount = ver.controlledClients?.length ?? 0;
    if (isDeleted && ver.status === 'redundant' && clientCount === 0) {
      if (isRunning) redundantRunningVersionIds.push(ver.versionId);
      else redundantStoppedCount += 1;
    } else {
      activeVersionIds.push(ver.versionId);
    }
  }

  activeVersionIds.sort();
  redundantRunningVersionIds.sort();
  return {
    activeVersionIds,
    activeRegistrationIds: [...activeRegSet].sort(),
    activeCount: activeVersionIds.length,
    redundantRunningVersionIds,
    redundantStoppedCount,
    rootRunningCount,
  };
}

export type ChurnWindowPhase = 'round_1' | 'rounds_mid' | 'round_last';

export interface ContainerChurnPartition {
  totalRounds: number;
  midStart: number;
  midEnd: number;
  midCount: number;
  /** Post-warmup rounds (2..totalRounds). */
  postWarmupCount: number;
  /** First half of post-warmup rounds (2..earlyEnd). */
  earlyCount: number;
  /** Second half of post-warmup rounds (earlyEnd+1..totalRounds). */
  lateCount: number;
  earlyEnd: number;
}

export function partitionContainerChurn(totalRounds: number): ContainerChurnPartition {
  if (!Number.isInteger(totalRounds) || totalRounds < MIN_CONTAINER_CHURN_ROUNDS) {
    throw new RangeError(
      `totalRounds must be an integer >= ${MIN_CONTAINER_CHURN_ROUNDS} (got ${totalRounds})`,
    );
  }
  const midStart = 2;
  const midEnd = totalRounds - 1;
  const midCount = totalRounds - 2;
  const postWarmupCount = totalRounds - 1;
  const earlyCount = Math.floor(postWarmupCount / 2);
  const lateCount = postWarmupCount - earlyCount;
  const earlyEnd = 1 + earlyCount;
  return {
    totalRounds,
    midStart,
    midEnd,
    midCount,
    postWarmupCount,
    earlyCount,
    lateCount,
    earlyEnd,
  };
}

export function churnPhaseForRound(
  roundIndex: number,
  partition: ContainerChurnPartition,
): ChurnWindowPhase {
  if (!Number.isInteger(roundIndex) || roundIndex < 1 || roundIndex > partition.totalRounds) {
    throw new RangeError(`roundIndex must be in [1, ${partition.totalRounds}] (got ${roundIndex})`);
  }
  if (roundIndex === 1) return 'round_1';
  if (roundIndex === partition.totalRounds) return 'round_last';
  return 'rounds_mid';
}

export function buildContainerChurnCountPhases(
  partition: ContainerChurnPartition,
): ScenarioPhaseDefinition[] {
  return [
    {
      id: 'round_1',
      label: 'Round 1 (first container in host page)',
      overlapping: false,
      nodePhase: null,
      description:
        'Boot, mount fastify-http, start server.mjs, serve GET / and GET /json via preview iframe/SW/bridge, and tear down the first BrowserContainer.',
    },
    {
      id: 'rounds_mid',
      label: `Middle rounds (${partition.midCount} rounds, #${partition.midStart}-#${partition.midEnd})`,
      overlapping: false,
      nodePhase: null,
      description:
        'Sequential BrowserContainer boot/mount/start/serve/teardown rounds 2..N-1 in the same host page (grouped in one counter epoch).',
    },
    {
      id: 'round_last',
      label: `Round ${partition.totalRounds} (final container in host page)`,
      overlapping: false,
      nodePhase: null,
      description:
        'Final sequential BrowserContainer round in the same host page, directly comparable to round_1.',
    },
  ];
}

export const CONTAINER_CHURN_SEMANTICS_SUMMARY = [
  'Reuses fixtures/fastify-http/ (Fastify 5.12.9, zero workarounds, asyncContext: experimental) to exercise kernel Worker, VFS mount, guest process, native-await rewrite, per-origin preview bridge iframe, preview Service Worker, and teardown quickly and deterministically.',
  'Runs N sequential BrowserContainer instances (default 12, --rounds N, min 4) inside ONE single host page without reloading it (verified via a per-page token). Tab-only scenario; no ordinary Node reference applies.',
  'Each round boots, mounts (fetching /files.bin once per host page with cacheBundle: true to avoid Playwright CDP Network.enable buffering repeated 8.57 MiB response bodies, while still slicing fresh Uint8Arrays and mounting all files every round), starts /app/server.mjs, opens container.preview(3000), loads GET / in an in-page preview <iframe>, runs same-origin fetch(/json) verifying AsyncLocalStorage reqId across await, removes the preview <iframe>, and calls container.teardown() while the guest server is live.',
  'Records per-round active workers (page.workers, context.serviceWorkers split into root vs preview, host iframes, and CDP Target.getTargets counts) and container.resources() before and after teardown (post-teardown expects EPIPE Container closed). In timing mode, tracks CDP ServiceWorker registration/version state to separate active preview SWs from deleted, redundant, 0-client preview SWs pinned by Playwright CDP auto-attach, stopping only the latter via ServiceWorker.stopWorker (counted in stopped_redundant_preview_sws) outside round timers.',
  'Work counts use 3 epochs (round_1, rounds_mid, round_last) sharing the host page counter buffer, staying well below the 63-epoch cap for any --rounds N. PSS checkpoints run outside round timers: baseline (before round 1, capturing the host renderer PID), after each round 1..N, after a 2,000 ms idle settle, and an unrecorded page-target-only CDP post_gc snapshot, reporting both full-tree and host-renderer PSS.',
] as const;

export const CONTAINER_CHURN_METRICS: readonly ScenarioMetricDefinition[] = [
  {
    id: 'round_1_ms',
    label: 'Round 1 duration (cold)',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'context only (first round in page)',
  },
  {
    id: 'round_p50_ms',
    label: 'Round duration p50',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
    note: 'rounds 2..N',
  },
  {
    id: 'round_p95_ms',
    label: 'Round duration p95',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
    note: 'rounds 2..N',
  },
  {
    id: 'round_drift_ms',
    label: 'Round drift (late - early)',
    unit: 'ms',
    direction: 'lower',
    signed: true,
    abGated: true,
    compareRatio: false,
    note: 'signed, rounds 2..N',
  },
  {
    id: 'round_total_ms',
    label: 'Round total (post-warmup)',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
    note: 'sum of rounds 2..N',
  },
  {
    id: 'teardown_p50_ms',
    label: 'Teardown latency p50',
    unit: 'ms',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
    note: 'rounds 2..N',
  },
  {
    id: 'peak_pss_bytes',
    label: 'Peak PSS',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
    note: 'full Chromium tree',
  },
  {
    id: 'pss_baseline_bytes',
    label: 'PSS baseline (pre-round 1)',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'context only',
  },
  {
    id: 'pss_after_round_1_bytes',
    label: 'PSS after round 1',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
  },
  {
    id: 'pss_after_round_n_bytes',
    label: 'PSS after round N',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
  },
  {
    id: 'pss_settled_bytes',
    label: 'PSS after 2s settle',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: true,
    compareRatio: false,
  },
  {
    id: 'pss_round_growth_bytes',
    label: 'PSS growth (round N - 1)',
    unit: 'bytes',
    direction: 'lower',
    signed: true,
    abGated: true,
    compareRatio: false,
    note: 'signed (round_N - round_1)',
  },
  {
    id: 'pss_growth_bytes',
    label: 'PSS growth (settled - 1)',
    unit: 'bytes',
    direction: 'lower',
    signed: true,
    abGated: true,
    compareRatio: false,
    note: 'signed (settled - round_1)',
  },
  {
    id: 'pss_slope_bytes_per_round',
    label: 'PSS OLS slope (2..N)',
    unit: 'bytes_per_round',
    direction: 'lower',
    signed: true,
    abGated: true,
    compareRatio: false,
    note: 'signed, rounds 2..N',
  },
  {
    id: 'pss_slope_full_bytes_per_round',
    label: 'PSS OLS slope (1..N)',
    unit: 'bytes_per_round',
    direction: 'lower',
    signed: true,
    abGated: false,
    compareRatio: false,
    note: 'signed, all rounds 1..N (not gated)',
  },
  {
    id: 'pss_post_gc_bytes',
    label: 'PSS post-GC (host page)',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'page target only (not gated)',
  },
  {
    id: 'pss_post_gc_growth_bytes',
    label: 'PSS growth (post_gc - 1)',
    unit: 'bytes',
    direction: 'lower',
    signed: true,
    abGated: false,
    compareRatio: false,
    note: 'signed (post_gc - round_1, not gated)',
  },
  {
    id: 'host_renderer_pss_after_round_1_bytes',
    label: 'Host renderer PSS (round 1)',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'baseline host PID only (not gated)',
  },
  {
    id: 'host_renderer_pss_settled_bytes',
    label: 'Host renderer PSS (settled)',
    unit: 'bytes',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'baseline host PID only (not gated)',
  },
  {
    id: 'host_renderer_pss_growth_bytes',
    label: 'Host renderer growth (settled - 1)',
    unit: 'bytes',
    direction: 'lower',
    signed: true,
    abGated: false,
    compareRatio: false,
    note: 'signed, host PID (not gated)',
  },
  {
    id: 'host_renderer_pss_post_gc_growth_bytes',
    label: 'Host renderer growth (post_gc - 1)',
    unit: 'bytes',
    direction: 'lower',
    signed: true,
    abGated: false,
    compareRatio: false,
    note: 'signed, host PID (not gated)',
  },
  {
    id: 'host_renderer_pss_slope_bytes_per_round',
    label: 'Host renderer OLS slope (2..N)',
    unit: 'bytes_per_round',
    direction: 'lower',
    signed: true,
    abGated: false,
    compareRatio: false,
    note: 'signed, host PID, rounds 2..N (not gated)',
  },
  {
    id: 'retained_page_workers',
    label: 'Retained page workers',
    unit: 'count',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'after final settle (not gated)',
  },
  {
    id: 'retained_preview_sws',
    label: 'Retained preview SWs',
    unit: 'count',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'after final settle (not gated)',
  },
  {
    id: 'retained_active_preview_sws',
    label: 'Retained active preview SWs',
    unit: 'count',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'non-deleted/non-redundant/clients>0 (not gated)',
  },
  {
    id: 'retained_redundant_preview_sws',
    label: 'Retained redundant preview SWs',
    unit: 'count',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'deleted, redundant, 0-client, running (not gated)',
  },
  {
    id: 'stopped_redundant_preview_sws',
    label: 'Stopped redundant preview SWs',
    unit: 'count',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'stopped via CDP stopWorker (not gated)',
  },
  {
    id: 'retained_host_iframes',
    label: 'Retained host iframes',
    unit: 'count',
    direction: 'lower',
    signed: false,
    abGated: false,
    compareRatio: false,
    note: 'after final settle (not gated)',
  },
];

export const CONTAINER_CHURN_AB_METRICS: readonly ScenarioMetricDefinition[] =
  CONTAINER_CHURN_METRICS.filter((m) => m.abGated);

/** Rounding step for `deriveAbNoiseFloor` on sub-10ms container-churn teardown latency. */
export const CONTAINER_CHURN_NOISE_FLOOR_ABS_STEPS: Readonly<Record<string, number>> = {
  teardown_p50_ms: 0.1,
};

/**
 * Per-metric minimum effect thresholds for `--scenario container-churn`
 * (default 12 rounds), derived via `deriveAbNoiseFloor` (with
 * `CONTAINER_CHURN_NOISE_FLOOR_ABS_STEPS`) from a 4-pair (8-run, ABBAABBA)
 * same-dist A/A run on 2027-01-02 (runtime dist b4f0950 / cecd1bf, Chromium
 * 145.0.7632.6, runner Node v24.23.0, linux-x64, 24 CPUs, 1m load 1.90-3.42,
 * 0 load warnings, CPU calibration 1418.15 -> 1419.15 ms (+0.07%), 12/12
 * "no conclusion", with `cacheBundle: true` and deleted/redundant/0-client
 * preview SWs stopped via CDP `ServiceWorker.stopWorker`). Signed metrics use
 * `pct: 0` (absolute-only gate).
 */
export const CONTAINER_CHURN_AB_MIN_EFFECTS: Readonly<Record<string, ScenarioMinEffect>> = {
  round_p50_ms: { abs: 19, pct: 1.8 },
  round_p95_ms: { abs: 99, pct: 3 },
  round_drift_ms: { abs: 15, pct: 0 },
  round_total_ms: { abs: 319, pct: 1.8 },
  teardown_p50_ms: { abs: 0.4, pct: 11.3 },
  peak_pss_bytes: { abs: 4 * 1024 * 1024, pct: 1 },
  pss_after_round_1_bytes: { abs: 3 * 1024 * 1024, pct: 0.9 },
  pss_after_round_n_bytes: { abs: 2 * 1024 * 1024, pct: 0.7 },
  pss_settled_bytes: { abs: 3 * 1024 * 1024, pct: 0.7 },
  pss_round_growth_bytes: { abs: 3 * 1024 * 1024, pct: 0 },
  pss_growth_bytes: { abs: 3 * 1024 * 1024, pct: 0 },
  pss_slope_bytes_per_round: { abs: 236 * 1024, pct: 0 },
};

export interface ChurnRoundTimingRecord {
  roundIndex: number;
  phase: ChurnWindowPhase;
  bootMountMs: number;
  serverReadyMs: number;
  requestMs: number;
  teardownMs: number;
  roundMs: number;
}

export interface ChurnLatencySummary {
  round1Ms: number;
  roundP50Ms: number;
  roundP95Ms: number;
  roundMinMs: number;
  roundMaxMs: number;
  roundEarlyMedianMs: number;
  roundLateMedianMs: number;
  roundDriftMs: number;
  roundTotalMs: number;
  allRoundsTotalMs: number;
  bootMountP50Ms: number;
  serverReadyP50Ms: number;
  requestP50Ms: number;
  teardownP50Ms: number;
}

export function summarizeContainerChurnLatencies(
  rounds: readonly ChurnRoundTimingRecord[],
  partition: ContainerChurnPartition,
): ChurnLatencySummary {
  if (rounds.length !== partition.totalRounds) {
    throw new Error(`Expected ${partition.totalRounds} round records, got ${rounds.length}`);
  }
  let round1Ms: number | null = null;
  const early: number[] = [];
  const late: number[] = [];
  const bootMounts: number[] = [];
  const serverReadies: number[] = [];
  const requests: number[] = [];
  const teardowns: number[] = [];
  let allTotal = 0;

  for (const rec of rounds) {
    if (!Number.isFinite(rec.roundMs) || rec.roundMs < 0) {
      throw new RangeError(`Invalid roundMs for round ${rec.roundIndex}: ${rec.roundMs}`);
    }
    allTotal += rec.roundMs;
    if (rec.roundIndex === 1) {
      round1Ms = rec.roundMs;
      continue;
    }
    if (rec.roundIndex <= partition.earlyEnd) early.push(rec.roundMs);
    else late.push(rec.roundMs);
    bootMounts.push(rec.bootMountMs);
    serverReadies.push(rec.serverReadyMs);
    requests.push(rec.requestMs);
    teardowns.push(rec.teardownMs);
  }

  if (
    round1Ms === null ||
    early.length !== partition.earlyCount ||
    late.length !== partition.lateCount
  ) {
    throw new Error(
      `Round counts (r1=${round1Ms !== null ? 1 : 0}/${early.length}/${late.length}) do not match partition ` +
        `(1/${partition.earlyCount}/${partition.lateCount})`,
    );
  }
  const postWarmup = [...early, ...late];
  const earlyMed = percentile(early, 50);
  const lateMed = percentile(late, 50);
  const postWarmupTotal = postWarmup.reduce((sum, v) => sum + v, 0);
  return {
    round1Ms: roundTo(round1Ms, 2),
    roundP50Ms: roundTo(percentile(postWarmup, 50), 2),
    roundP95Ms: roundTo(percentile(postWarmup, 95), 2),
    roundMinMs: roundTo(percentile(postWarmup, 0), 2),
    roundMaxMs: roundTo(percentile(postWarmup, 100), 2),
    roundEarlyMedianMs: roundTo(earlyMed, 2),
    roundLateMedianMs: roundTo(lateMed, 2),
    roundDriftMs: roundTo(lateMed - earlyMed, 2),
    roundTotalMs: roundTo(postWarmupTotal, 2),
    allRoundsTotalMs: roundTo(allTotal, 2),
    bootMountP50Ms: roundTo(percentile(bootMounts, 50), 2),
    serverReadyP50Ms: roundTo(percentile(serverReadies, 50), 2),
    requestP50Ms: roundTo(percentile(requests, 50), 2),
    teardownP50Ms: roundTo(percentile(teardowns, 50), 2),
  };
}

export interface ChurnPssCheckpoint {
  label: string;
  roundIndex: number;
  isRoundCheckpoint: boolean;
  totalPssBytes: number;
  rendererPssBytes: number | null;
  rendererProcesses: number | null;
  hostRendererPssBytes: number | null;
  swapPssBytes: number;
  rssBytes: number;
  processCount: number;
  elapsedMs: number;
}

export interface ChurnMemoryCurveSummary {
  pssBaselineBytes: number | null;
  pssAfterRound1Bytes: number | null;
  pssAfterRoundNBytes: number | null;
  pssSettledBytes: number | null;
  pssPostGcBytes: number | null;
  /** round_N - round_1 */
  pssRoundGrowthBytes: number | null;
  /** settled - round_1 */
  pssGrowthBytes: number | null;
  /** settled - baseline */
  pssSettledVsBaselineBytes: number | null;
  /** post_gc - round_1 */
  pssPostGcGrowthBytes: number | null;
  /** post_gc - baseline */
  pssPostGcVsBaselineBytes: number | null;
  /** post_gc - settled */
  pssPostGcDeltaBytes: number | null;
  /** OLS slope across rounds 1..N (bytes/round). */
  pssSlopeFullBytesPerRound: number | null;
  /** OLS slope across post-warmup rounds 2..N (bytes/round). */
  pssSlopeBytesPerRound: number | null;
  /** OLS slope across rounds 1..N (MiB/round). */
  pssSlopeFullMibPerRound: number | null;
  /** OLS slope across post-warmup rounds 2..N (MiB/round). */
  pssSlopeMibPerRound: number | null;
  rendererRoundGrowthBytes: number | null;
  rendererGrowthBytes: number | null;
  rendererPostGcGrowthBytes: number | null;
  rendererSlopeFullBytesPerRound: number | null;
  rendererSlopeBytesPerRound: number | null;
  hostRendererBaselineBytes: number | null;
  hostRendererAfterRound1Bytes: number | null;
  hostRendererAfterRoundNBytes: number | null;
  hostRendererSettledBytes: number | null;
  hostRendererPostGcBytes: number | null;
  hostRendererRoundGrowthBytes: number | null;
  hostRendererGrowthBytes: number | null;
  hostRendererPostGcGrowthBytes: number | null;
  hostRendererSlopeFullBytesPerRound: number | null;
  hostRendererSlopeBytesPerRound: number | null;
  fullSlopePoints: number;
  postWarmupSlopePoints: number;
}

export function summarizeContainerChurnMemoryCurve(
  checkpoints: readonly ChurnPssCheckpoint[],
  totalRounds: number,
  postGcCheckpoint: ChurnPssCheckpoint | null = null,
): ChurnMemoryCurveSummary {
  const mib = 1024 * 1024;
  const byLabel = new Map<string, ChurnPssCheckpoint>();
  for (const cp of checkpoints) byLabel.set(cp.label, cp);
  const baseline = byLabel.get('baseline') ?? null;
  const round1 = byLabel.get('after_round_1') ?? null;
  const roundN = byLabel.get(`after_round_${totalRounds}`) ?? null;
  const settled = byLabel.get('settled') ?? null;
  const postGc = postGcCheckpoint ?? byLabel.get('post_gc') ?? null;

  const fullCps = checkpoints.filter((cp) => cp.isRoundCheckpoint && cp.roundIndex >= 1);
  const postWarmupCps = fullCps.filter((cp) => cp.roundIndex >= 2);

  const calcSlope = (
    cps: readonly ChurnPssCheckpoint[],
    getter: (cp: ChurnPssCheckpoint) => number | null,
  ): number | null => {
    const pts: Array<{ x: number; y: number }> = [];
    for (const cp of cps) {
      const y = getter(cp);
      if (y !== null) pts.push({ x: cp.roundIndex, y });
    }
    if (pts.length < 2) return null;
    return roundTo(olsSlope(pts), 2);
  };

  const diffField = (
    a: ChurnPssCheckpoint | null,
    b: ChurnPssCheckpoint | null,
    getter: (cp: ChurnPssCheckpoint) => number | null,
  ): number | null => {
    if (!a || !b) return null;
    const va = getter(a);
    const vb = getter(b);
    return va !== null && vb !== null ? va - vb : null;
  };

  const getTotal = (cp: ChurnPssCheckpoint) => cp.totalPssBytes;
  const getRenderer = (cp: ChurnPssCheckpoint) => cp.rendererPssBytes;
  const getHostRenderer = (cp: ChurnPssCheckpoint) => cp.hostRendererPssBytes;

  const pssSlopeFullBytesPerRound = calcSlope(fullCps, getTotal);
  const pssSlopeBytesPerRound = calcSlope(postWarmupCps, getTotal);

  return {
    pssBaselineBytes: baseline ? baseline.totalPssBytes : null,
    pssAfterRound1Bytes: round1 ? round1.totalPssBytes : null,
    pssAfterRoundNBytes: roundN ? roundN.totalPssBytes : null,
    pssSettledBytes: settled ? settled.totalPssBytes : null,
    pssPostGcBytes: postGc ? postGc.totalPssBytes : null,
    pssRoundGrowthBytes: diffField(roundN, round1, getTotal),
    pssGrowthBytes: diffField(settled, round1, getTotal),
    pssSettledVsBaselineBytes: diffField(settled, baseline, getTotal),
    pssPostGcGrowthBytes: diffField(postGc, round1, getTotal),
    pssPostGcVsBaselineBytes: diffField(postGc, baseline, getTotal),
    pssPostGcDeltaBytes: diffField(postGc, settled, getTotal),
    pssSlopeFullBytesPerRound,
    pssSlopeBytesPerRound,
    pssSlopeFullMibPerRound:
      pssSlopeFullBytesPerRound !== null ? roundTo(pssSlopeFullBytesPerRound / mib, 3) : null,
    pssSlopeMibPerRound:
      pssSlopeBytesPerRound !== null ? roundTo(pssSlopeBytesPerRound / mib, 3) : null,
    rendererRoundGrowthBytes: diffField(roundN, round1, getRenderer),
    rendererGrowthBytes: diffField(settled, round1, getRenderer),
    rendererPostGcGrowthBytes: diffField(postGc, round1, getRenderer),
    rendererSlopeFullBytesPerRound: calcSlope(fullCps, getRenderer),
    rendererSlopeBytesPerRound: calcSlope(postWarmupCps, getRenderer),
    hostRendererBaselineBytes: baseline ? baseline.hostRendererPssBytes : null,
    hostRendererAfterRound1Bytes: round1 ? round1.hostRendererPssBytes : null,
    hostRendererAfterRoundNBytes: roundN ? roundN.hostRendererPssBytes : null,
    hostRendererSettledBytes: settled ? settled.hostRendererPssBytes : null,
    hostRendererPostGcBytes: postGc ? postGc.hostRendererPssBytes : null,
    hostRendererRoundGrowthBytes: diffField(roundN, round1, getHostRenderer),
    hostRendererGrowthBytes: diffField(settled, round1, getHostRenderer),
    hostRendererPostGcGrowthBytes: diffField(postGc, round1, getHostRenderer),
    hostRendererSlopeFullBytesPerRound: calcSlope(fullCps, getHostRenderer),
    hostRendererSlopeBytesPerRound: calcSlope(postWarmupCps, getHostRenderer),
    fullSlopePoints: fullCps.length,
    postWarmupSlopePoints: postWarmupCps.length,
  };
}

export interface ChurnCountDeltaRow {
  metric: string;
  round1: number;
  midTotal: number;
  midPerRound: number;
  roundLast: number;
  deltaMidVsFirst: number;
  deltaLastVsFirst: number;
  ratioLastVsFirst: number | null;
}

export interface ChurnDistinctPathDeltaRow {
  op: string;
  round1Distinct: number;
  midDistinct: number;
  roundLastDistinct: number;
  deltaLastVsFirst: number;
}

export interface ChurnCountsDeltaReport {
  midCount: number;
  perRound: ChurnCountDeltaRow[];
  distinctPaths: ChurnDistinctPathDeltaRow[];
}

/**
 * Compares `round_1`, `rounds_mid` (normalized per round), and `round_last`
 * work counts so per-round drift or O(N) growth across sequential containers
 * in one host page stands out. Distinct-path counts are set unions per phase.
 */
export function computeChurnCountsDelta(
  round1: ScenarioPhaseCounts,
  roundsMid: ScenarioPhaseCounts,
  roundLast: ScenarioPhaseCounts,
  midCount: number,
): ChurnCountsDeltaReport {
  if (!Number.isInteger(midCount) || midCount < 1) {
    throw new RangeError(`midCount must be an integer >= 1 (got ${midCount})`);
  }
  const perRound: ChurnCountDeltaRow[] = [];
  const pushRow = (metric: string, r1: number, midTotal: number, rLast: number) => {
    if (r1 === 0 && midTotal === 0 && rLast === 0) return;
    const midPerRound = midTotal / midCount;
    perRound.push({
      metric,
      round1: r1,
      midTotal,
      midPerRound: roundTo(midPerRound, 3),
      roundLast: rLast,
      deltaMidVsFirst: roundTo(midPerRound - r1, 3),
      deltaLastVsFirst: rLast - r1,
      ratioLastVsFirst: r1 > 0 ? roundTo(rLast / r1, 3) : null,
    });
  };

  const scalarKeys = [
    ...new Set([
      ...Object.keys(round1.scalars),
      ...Object.keys(roundsMid.scalars),
      ...Object.keys(roundLast.scalars),
    ]),
  ];
  for (const key of scalarKeys) {
    pushRow(
      key,
      round1.scalars[key] ?? 0,
      roundsMid.scalars[key] ?? 0,
      roundLast.scalars[key] ?? 0,
    );
  }
  pushRow('syscalls.total', round1.syscallsTotal, roundsMid.syscallsTotal, roundLast.syscallsTotal);
  const syscallOps = [
    ...new Set([
      ...Object.keys(round1.syscalls),
      ...Object.keys(roundsMid.syscalls),
      ...Object.keys(roundLast.syscalls),
    ]),
  ].sort();
  for (const op of syscallOps) {
    pushRow(
      `syscalls.${op}`,
      round1.syscalls[op] ?? 0,
      roundsMid.syscalls[op] ?? 0,
      roundLast.syscalls[op] ?? 0,
    );
  }

  const distinctOps = [
    ...new Set([
      ...Object.keys(round1.distinctPaths),
      ...Object.keys(roundsMid.distinctPaths),
      ...Object.keys(roundLast.distinctPaths),
    ]),
  ].sort();
  const distinctPaths: ChurnDistinctPathDeltaRow[] = distinctOps.map((op) => {
    const round1Distinct = round1.distinctPaths[op] ?? 0;
    const midDistinct = roundsMid.distinctPaths[op] ?? 0;
    const roundLastDistinct = roundLast.distinctPaths[op] ?? 0;
    return {
      op,
      round1Distinct,
      midDistinct,
      roundLastDistinct,
      deltaLastVsFirst: roundLastDistinct - round1Distinct,
    };
  });

  return { midCount, perRound, distinctPaths };
}
