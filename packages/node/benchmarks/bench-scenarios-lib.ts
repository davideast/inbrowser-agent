// Pure, isomorphic helpers and scenario definitions for the `fastify` and
// `edit-session` scenarios in packages/node/benchmarks/bench-app.mjs.
// Intentionally import-free and restricted to erasable TypeScript syntax so it
// runs directly in Node 24, Bun, Vitest, browsers, and `tsc --noEmit` without
// requiring allowImportingTsExtensions.

export const SCENARIO_NAMES = ['astro', 'fastify', 'edit-session'] as const;
export type ScenarioName = (typeof SCENARIO_NAMES)[number];

export function isScenarioName(value: string): value is ScenarioName {
  return (SCENARIO_NAMES as readonly string[]).includes(value);
}

export const SCENARIO_BASELINE_FILES: Readonly<Record<ScenarioName, string>> = {
  astro: 'bench-app-baseline.json',
  fastify: 'bench-fastify-baseline.json',
  'edit-session': 'bench-edit-session-baseline.json',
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

export type MetricUnit = 'ms' | 'rps' | 'bytes' | 'bytes_per_edit';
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
