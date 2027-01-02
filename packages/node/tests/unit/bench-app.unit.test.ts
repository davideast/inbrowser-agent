import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import {
  AB_MIN_EFFECTS,
  type AbRunSample,
  type AbSuiteEntry,
  BENCH_COUNTERS_GLOBAL,
  COUNTS_REGRESSION_EXIT_CODE,
  type CountsBaseline,
  type CountsBaselineFixture,
  DEFAULT_COOLDOWN_POLL_MS,
  DEFAULT_COOLDOWN_TIMEOUT_S,
  DEFAULT_CPU_CAL_ITERATIONS,
  DEFAULT_MAX_CHECK_TRIALS,
  EXPECTED_CPU_CAL_SINK,
  HOST_UNHEALTHY_EXIT_CODE,
  INSTRUMENTED_MARKER,
  BENCH_COUNTERS_VERSION as LIB_BENCH_COUNTERS_VERSION,
  MIN_AB_PAIRS_FOR_VERDICT,
  PHASE_DEFINITIONS,
  type PhaseCountsInput,
  type ProcReader,
  SCALAR_METRIC_NAMES,
  WORKAROUNDS,
  aggregateMedianCounts,
  analyzePairedAb,
  analyzePairedAbSuite,
  assertAstroTemplateDtsMounted,
  buildAbbaSchedule,
  buildInterleavedTimingSchedule,
  checkCountsAgainstBaseline,
  checkCountsTrialsAgainstBaseline,
  classifyChromiumRole,
  collectDescendantPids,
  createPssAccumulator,
  defaultMaxLoad,
  deriveAbNoiseFloor,
  deriveCountsBaseline,
  detectInstrumentedDist,
  evaluateCpuCalibration,
  evaluateLoadWarnings,
  formatCheckReport,
  formatCheckSummaryMarkdown,
  holmAdjustPValues,
  isAstroReadyLine,
  isAstroTemplateDts,
  mean,
  median,
  parseProcStatPpid,
  parseSmapsRollup,
  parseViteDepsLine,
  resolveBenchExitCode,
  resolveCountsCheckExitCode,
  runCpuCalibration,
  sampleProcessTreePss,
  sampleStdDev,
  selectHostRendererPid,
  shouldRetryCountsCheck,
  shouldSkipFixtureDir,
  shouldSkipFixtureFile,
  studentTCritical,
  studentTTwoSidedPValue,
  summarizeLoadCooldown,
  waitForLoadCooldown,
} from '../../benchmarks/bench-app-lib';
import {
  CONTAINER_CHURN_AB_METRICS,
  CONTAINER_CHURN_AB_MIN_EFFECTS,
  CONTAINER_CHURN_METRICS,
  CONTAINER_CHURN_NOISE_FLOOR_ABS_STEPS,
  type ChurnPssCheckpoint,
  type ChurnRoundTimingRecord,
  DEFAULT_CONTAINER_CHURN_ROUNDS,
  DEFAULT_EDIT_SESSION_EDITS,
  EDIT_SESSION_AB_METRICS,
  EDIT_SESSION_AB_MIN_EFFECTS,
  type EditRecord,
  FASTIFY_AB_METRICS,
  FASTIFY_AB_MIN_EFFECTS,
  FASTIFY_COUNT_PHASES,
  FASTIFY_LOAD_PHASES,
  FASTIFY_METRICS,
  FASTIFY_NOISE_FLOOR_ABS_STEPS,
  MIN_CONTAINER_CHURN_ROUNDS,
  MIN_EDIT_SESSION_EDITS,
  type PssCheckpoint,
  SCENARIO_BASELINE_FILES,
  SCENARIO_NAMES,
  buildContainerChurnCountPhases,
  buildEditIndexAstro,
  buildEditSessionCountPhases,
  buildFastifyEchoBody,
  churnPhaseForRound,
  classifyPreviewServiceWorkers,
  computeChurnCountsDelta,
  computeEditCountsDelta,
  editPhaseForIndex,
  isFastifyReadyLine,
  isScenarioName,
  olsSlope,
  partitionContainerChurn,
  partitionEditSession,
  percentile,
  summarizeContainerChurnLatencies,
  summarizeContainerChurnMemoryCurve,
  summarizeEditMemoryCurve,
  summarizeEditSessionLatencies,
  summarizeHttpLoadPhase,
} from '../../benchmarks/bench-scenarios-lib';
// @ts-expect-error plain .mjs script without type declarations
import { INSTRUMENTED_COUNTERS_VERSION, resolveBuildOptions } from '../../scripts/build.mjs';
import {
  BENCH_CONTEXT_REWRITE_BYTES_IN,
  BENCH_CONTEXT_REWRITE_BYTES_OUT,
  BENCH_CONTEXT_REWRITE_PARSED,
  BENCH_CONTEXT_REWRITE_REWRITTEN,
  BENCH_CONTEXT_REWRITE_SOURCES,
  BENCH_COUNTERS_VERSION,
  BENCH_GUEST_PROCESSES_STARTED,
  BENCH_GUEST_THREADS_STARTED,
  BENCH_MAX_EPOCH,
  BENCH_MODULES_SERVED,
  BENCH_SCALAR_NAMES,
  BENCH_SYSCALL_OPS,
  createBenchCountersBuffer,
  createBenchCountersHandle,
  installBenchCounters,
  recordBenchCounter,
  recordBenchSyscall,
} from '../../src/bench-counters';
import { compileNativeAwait } from '../../src/context-native-await';

const pkgRoot = fileURLToPath(new URL('../..', import.meta.url));
const countersModulePath = path.join(pkgRoot, 'src/bench-counters.ts');

const FIXTURE_META: CountsBaselineFixture = {
  name: 'astro-one-page',
  lockSha256: 'a'.repeat(64),
  astro: '7.4.2',
  vite: '8.3.8',
  rolldown: '1.2.19',
};

const MEASURED_META = {
  commit: 'b3baf95',
  date: '2026-12-30',
  chromium: '145.0.7632.6',
  node: 'v24.23.0',
  platform: 'linux-x64',
  cpus: 24,
};

function makePhaseCounts(
  overrides: {
    scalars?: Partial<Record<string, number>>;
    syscalls?: Record<string, number>;
    distinctPaths?: Record<string, number>;
    pathTableOverflow?: number;
    epochOverflow?: number;
  } = {},
): PhaseCountsInput {
  const scalars: Record<string, number> = {};
  for (const name of SCALAR_METRIC_NAMES) {
    scalars[name] = overrides.scalars?.[name] ?? 0;
  }
  const syscalls = overrides.syscalls ?? {};
  const syscallsTotal = Object.values(syscalls).reduce((sum, v) => sum + v, 0);
  return {
    scalars,
    syscalls,
    syscallsTotal,
    distinctPaths: overrides.distinctPaths ?? {},
    pathTableOverflow: overrides.pathTableOverflow ?? 0,
    epochOverflow: overrides.epochOverflow ?? 0,
  };
}

function makeAbRuns(
  pairs: ReadonlyArray<{
    base: number | null;
    head: number | null;
    baseOk?: boolean;
    headOk?: boolean;
    baseError?: string;
    headError?: string;
    highLoad?: boolean;
  }>,
): AbRunSample[] {
  const schedule = buildAbbaSchedule(pairs.length);
  return schedule.map((slot) => {
    const p = pairs[slot.pairIndex]!;
    const isBase = slot.arm === 'base';
    return {
      runIndex: slot.runIndex,
      pairIndex: slot.pairIndex,
      arm: slot.arm,
      pairOrder: slot.pairOrder,
      ok: isBase ? (p.baseOk ?? true) : (p.headOk ?? true),
      error: isBase ? p.baseError : p.headError,
      value: isBase ? p.base : p.head,
      highLoad: p.highLoad ?? false,
    };
  });
}

describe('bench-app statistics and ABBA A/B analysis', () => {
  it('builds alternating ABBA schedules', () => {
    expect(
      buildAbbaSchedule(1)
        .map((s) => s.code)
        .join(''),
    ).toBe('AB');
    expect(
      buildAbbaSchedule(2)
        .map((s) => s.code)
        .join(''),
    ).toBe('ABBA');
    expect(
      buildAbbaSchedule(4)
        .map((s) => s.code)
        .join(''),
    ).toBe('ABBAABBA');
    expect(buildAbbaSchedule(3).map((s) => `${s.pairIndex}:${s.arm}`)).toEqual([
      '0:base',
      '0:head',
      '1:head',
      '1:base',
      '2:base',
      '2:head',
    ]);
    expect(() => buildAbbaSchedule(0)).toThrow(RangeError);
    expect(() => buildAbbaSchedule(1.5)).toThrow(RangeError);
  });

  it('computes exact median, mean, sampleStdDev, and Student t critical values', () => {
    expect(median([10, 2, 30])).toBe(10);
    expect(median([10, 2, 30, 4])).toBe(7);
    expect(mean([2, 4, 6])).toBe(4);
    expect(sampleStdDev([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.13809, 5);
    expect(() => median([])).toThrow(RangeError);
    expect(() => sampleStdDev([1])).toThrow(RangeError);

    const expected: ReadonlyArray<[number, number]> = [
      [1, 12.706205],
      [2, 4.302653],
      [3, 3.182446],
      [4, 2.776445],
      [5, 2.570582],
      [9, 2.262157],
      [19, 2.093024],
      [29, 2.04523],
      [99, 1.984217],
      [1000, 1.962339],
      [20000, 1.960083],
    ];
    for (const [df, t] of expected) {
      expect(studentTCritical(df, 0.95)).toBeCloseTo(t, 5);
    }
  });

  it('reports "no conclusion" when CI crosses zero, touches zero, or has fewer than 2 pairs', () => {
    // Noisy diffs spanning zero.
    const noisy = analyzePairedAb(
      'first_page',
      makeAbRuns([
        { base: 1000, head: 900 },
        { base: 1000, head: 1080 },
        { base: 1000, head: 950 },
        { base: 1000, head: 1020 },
      ]),
    );
    expect(noisy.pairs.map((p) => p.diff)).toEqual([-100, 80, -50, 20]);
    expect(noisy.medianDiff).toBe(-15);
    expect(noisy.meanDiff).toBe(-12.5);
    expect(noisy.ci).not.toBeNull();
    expect(noisy.ci!.low).toBeLessThan(0);
    expect(noisy.ci!.high).toBeGreaterThan(0);
    expect(noisy.verdict).toBe('no conclusion');

    // All-zero diffs: CI is [0, 0], which includes zero.
    const flat = analyzePairedAb(
      'server_ready',
      makeAbRuns([
        { base: 500, head: 500 },
        { base: 600, head: 600 },
        { base: 700, head: 700 },
      ]),
    );
    expect(flat.ci!.low).toBe(0);
    expect(flat.ci!.high).toBe(0);
    expect(flat.verdict).toBe('no conclusion');

    // All-negative diffs with high variance at n=2 still cross zero under t(df=1)=12.706.
    const wideTwo = analyzePairedAb(
      'server_ready',
      makeAbRuns([
        { base: 1000, head: 900 },
        { base: 1000, head: 700 },
      ]),
    );
    expect(wideTwo.ci!.high).toBeGreaterThan(0);
    expect(wideTwo.verdict).toBe('no conclusion');

    // Fewer than 2 pairs cannot form a CI.
    const single = analyzePairedAb('server_ready', makeAbRuns([{ base: 1000, head: 500 }]));
    expect(single.ci).toBeNull();
    expect(single.medianDiff).toBe(-500);
    expect(single.verdict).toBe('no conclusion');
  });

  it('reports improved or regressed only when the entire 95% CI excludes zero', () => {
    const faster = analyzePairedAb(
      'server_ready',
      makeAbRuns([
        { base: 1000, head: 700 },
        { base: 1020, head: 710 },
        { base: 990, head: 700 },
        { base: 1010, head: 705 },
      ]),
    );
    expect(faster.ci!.high).toBeLessThan(0);
    expect(faster.verdict).toBe('improved');
    expect(faster.medianDiff).toBe(-302.5);

    const slower = analyzePairedAb(
      'server_ready',
      makeAbRuns([
        { base: 1000, head: 1300 },
        { base: 1000, head: 1320 },
        { base: 1000, head: 1290 },
        { base: 1000, head: 1310 },
      ]),
    );
    expect(slower.ci!.low).toBeGreaterThan(0);
    expect(slower.verdict).toBe('regressed');
  });

  it('keeps high-load runs in the analysis and surfaces failed pairs explicitly', () => {
    const res = analyzePairedAb(
      'first_page',
      makeAbRuns([
        { base: 1000, head: 800, highLoad: true },
        { base: 1000, head: 810 },
        { base: 1000, head: null, headOk: false, headError: 'timed out' },
      ]),
    );
    expect(res.totalPairs).toBe(3);
    expect(res.completePairs).toBe(2);
    expect(res.pairs[0]!.highLoad).toBe(true);
    expect(res.incompletePairs).toEqual([{ pairIndex: 2, reason: 'head failed: timed out' }]);

    expect(defaultMaxLoad(4)).toBe(2);
    expect(defaultMaxLoad(24)).toBe(6);
    const load = evaluateLoadWarnings(
      [
        { label: 'r1', loadBefore: [1.2, 1.0, 1.0], loadAfter: [1.5, 1.1, 1.0] },
        { label: 'r2', loadBefore: [2.0, 1.5, 1.0], loadAfter: [9.5, 4.0, 2.0] },
      ],
      6,
    );
    expect(load.highLoadLabels).toEqual(['r2']);
    expect(load.warnings).toHaveLength(2);
    expect(load.warnings[0]).toContain('run kept');
    expect(load.warnings[1]).toContain('no runs dropped');
  });

  it('builds interleaved tab/Node timing schedules for equal, unequal, and single-side counts', () => {
    expect(buildInterleavedTimingSchedule(3, 3).map((s) => s.label)).toEqual([
      'tab-1',
      'node-1',
      'node-2',
      'tab-2',
      'tab-3',
      'node-3',
    ]);
    expect(buildInterleavedTimingSchedule(4, 4).map((s) => s.label)).toEqual([
      'tab-1',
      'node-1',
      'node-2',
      'tab-2',
      'tab-3',
      'node-3',
      'node-4',
      'tab-4',
    ]);
    expect(buildInterleavedTimingSchedule(4, 2).map((s) => s.label)).toEqual([
      'tab-1',
      'node-1',
      'tab-2',
      'tab-3',
      'node-2',
      'tab-4',
    ]);
    expect(buildInterleavedTimingSchedule(1, 3).map((s) => s.label)).toEqual([
      'node-1',
      'node-2',
      'tab-1',
      'node-3',
    ]);
    expect(buildInterleavedTimingSchedule(3, 0).map((s) => s.label)).toEqual([
      'tab-1',
      'tab-2',
      'tab-3',
    ]);
    expect(buildInterleavedTimingSchedule(0, 2).map((s) => s.label)).toEqual(['node-1', 'node-2']);
    expect(() => buildInterleavedTimingSchedule(0, 0)).toThrow(RangeError);
    expect(() => buildInterleavedTimingSchedule(-1, 2)).toThrow(RangeError);
    expect(() => buildInterleavedTimingSchedule(2, 1.5)).toThrow(RangeError);
  });

  it('computes two-sided Student t p-values and Holm-Bonferroni adjustments', () => {
    for (const df of [1, 2, 3, 5, 19, 99, 1000]) {
      const tc = studentTCritical(df, 0.95);
      expect(studentTTwoSidedPValue(tc, df)).toBeCloseTo(0.05, 8);
      expect(studentTTwoSidedPValue(-tc, df)).toBeCloseTo(0.05, 8);
    }
    expect(studentTTwoSidedPValue(0, 5)).toBe(1);
    expect(studentTTwoSidedPValue(Number.POSITIVE_INFINITY, 5)).toBe(0);
    expect(studentTTwoSidedPValue(1e9, 1)).toBeCloseTo(2 / (Math.PI * 1e9), 15);
    expect(studentTTwoSidedPValue(1.96, 20_000)).toBeCloseTo(0.05, 3);
    expect(() => studentTTwoSidedPValue(Number.NaN, 5)).toThrow(RangeError);
    expect(() => studentTTwoSidedPValue(1, 0)).toThrow(RangeError);

    // Monotonicity, nulls preserved, clamping to 1, and ties.
    const adj = holmAdjustPValues([0.01, null, 0.04, 0.03, 0.8]);
    expect(adj[0]).toBeCloseTo(0.04, 12); // 4 * 0.01
    expect(adj[1]).toBeNull();
    expect(adj[3]).toBeCloseTo(0.09, 12); // 3 * 0.03
    expect(adj[2]).toBeCloseTo(0.09, 12); // max(0.09, 2 * 0.04)
    expect(adj[4]).toBeCloseTo(0.8, 12); // 1 * 0.8

    const tied = holmAdjustPValues([0.02, 0.02, 0.5]);
    expect(tied[0]).toBeCloseTo(0.06, 12);
    expect(tied[1]).toBeCloseTo(0.06, 12);
    expect(tied[2]).toBeCloseTo(0.5, 12);
    expect(holmAdjustPValues([0.6, 0.7])).toEqual([1, 1]);
    expect(() => holmAdjustPValues([1.1])).toThrow(RangeError);
    expect(() => holmAdjustPValues([-0.01])).toThrow(RangeError);
  });

  it('refuses a verdict below 4 complete pairs even for large zero-variance diffs', () => {
    expect(MIN_AB_PAIRS_FOR_VERDICT).toBe(4);
    for (const n of [1, 2, 3]) {
      const pairs = Array.from({ length: n }, () => ({ base: 1000, head: 500 }));
      const res = analyzePairedAb('server_ready', makeAbRuns(pairs));
      expect(res.verdict).toBe('no conclusion');
      expect(res.verdictLabel).toBe('no conclusion (too few pairs)');
      expect(res.verdictReason).toContain('too few pairs');
      if (n >= 2) {
        expect(res.ci).not.toBeNull();
        expect(res.pValue).toBe(0);
      } else {
        expect(res.ci).toBeNull();
        expect(res.pValue).toBeNull();
      }
    }

    // 4 scheduled pairs with 1 failed leaves 3 complete pairs -> still refused.
    const partial = analyzePairedAb(
      'server_ready',
      makeAbRuns([
        { base: 1000, head: 500 },
        { base: 1000, head: 500 },
        { base: 1000, head: 500 },
        { base: 1000, head: null, headOk: false, headError: 'crashed' },
      ]),
    );
    expect(partial.completePairs).toBe(3);
    expect(partial.verdict).toBe('no conclusion');
    expect(partial.verdictLabel).toBe('no conclusion (too few pairs)');

    // 0 complete pairs.
    const empty = analyzePairedAb(
      'server_ready',
      makeAbRuns([{ base: null, head: null, baseOk: false, headOk: false }]),
    );
    expect(empty.verdict).toBe('no conclusion');
    expect(empty.verdictLabel).toBe('no conclusion (no complete pairs)');

    // 4 complete all-zero pairs still report CI includes zero.
    const flat4 = analyzePairedAb(
      'server_ready',
      makeAbRuns([
        { base: 500, head: 500 },
        { base: 600, head: 600 },
        { base: 700, head: 700 },
        { base: 800, head: 800 },
      ]),
    );
    expect(flat4.verdict).toBe('no conclusion');
    expect(flat4.verdictLabel).toBe('no conclusion (CI includes zero)');
    expect(flat4.pValue).toBe(1);
  });

  it('returns "no conclusion" for all 11 metrics of the 2-pair token-equivalent regression case', () => {
    // Recorded 2-pair ABBA comparison of two token-equivalent production builds
    // where unadjusted df=1 CIs previously flagged edit_to_visible and
    // reload_start_ready as "regressed".
    const ab2: AbSuiteEntry[] = [
      {
        metric: 'server_ready',
        runs: makeAbRuns([
          { base: 20726.12, head: 21462.2 },
          { base: 18983.83, head: 20204.45 },
        ]),
      },
      {
        metric: 'first_page',
        runs: makeAbRuns([
          { base: 18863.28, head: 19355.49 },
          { base: 18580.53, head: 18947.84 },
        ]),
      },
      {
        metric: 'dep_bundling',
        runs: makeAbRuns([
          { base: 3465.39, head: 3070.97 },
          { base: 3308.75, head: 3323.08 },
        ]),
      },
      {
        metric: 'edit_to_visible',
        runs: makeAbRuns([
          { base: 927.42, head: 1004.73 },
          { base: 946, head: 1013.6 },
        ]),
      },
      {
        metric: 'second_start_ready',
        runs: makeAbRuns([
          { base: 18265.09, head: 18183.73 },
          { base: 18341.08, head: 18317.56 },
        ]),
      },
      {
        metric: 'second_start_page',
        runs: makeAbRuns([
          { base: 16393.25, head: 17344.06 },
          { base: 17093.37, head: 17406.75 },
        ]),
      },
      {
        metric: 'reload_start_ready',
        runs: makeAbRuns([
          { base: 19319.62, head: 19506.86 },
          { base: 17831.63, head: 18016.11 },
        ]),
      },
      {
        metric: 'reload_start_page',
        runs: makeAbRuns([
          { base: 19666.4, head: 18303.24 },
          { base: 19440.95, head: 19017.1 },
        ]),
      },
      {
        metric: 'thread_start_1',
        runs: makeAbRuns([
          { base: 621.43, head: 484.02 },
          { base: 485.88, head: 479.64 },
        ]),
      },
      {
        metric: 'thread_start_8',
        runs: makeAbRuns([
          { base: 1100.84, head: 934.23 },
          { base: 760.22, head: 1097.97 },
        ]),
      },
      {
        metric: 'peak_pss_bytes',
        runs: makeAbRuns([
          { base: 2409913344, head: 2313734144 },
          { base: 2419283968, head: 2395145216 },
        ]),
      },
    ];

    const guarded = analyzePairedAbSuite(ab2);
    expect(guarded).toHaveLength(11);
    for (const a of guarded) {
      expect(a.verdict).toBe('no conclusion');
      expect(a.verdictLabel).toBe('no conclusion (too few pairs)');
      expect(a.familySize).toBe(11);
    }

    // Even if the minimum-pair gate is lowered to 2, Holm correction across
    // the 11 metrics still prevents both former false positives.
    const holmOnly = analyzePairedAbSuite(ab2, { minPairs: 2 });
    for (const a of holmOnly) {
      expect(a.verdict).toBe('no conclusion');
    }
    const edit = holmOnly.find((a) => a.metric === 'edit_to_visible')!;
    const reload = holmOnly.find((a) => a.metric === 'reload_start_ready')!;
    expect(edit.ci!.low).toBeGreaterThan(0);
    expect(edit.pValue!).toBeLessThan(0.05);
    expect(edit.adjustedPValue!).toBeGreaterThanOrEqual(0.05);
    expect(edit.verdictLabel).toBe('no conclusion (not significant after Holm correction)');
    expect(reload.ci!.low).toBeGreaterThan(0);
    expect(reload.pValue!).toBeLessThan(0.05);
    expect(reload.adjustedPValue!).toBeGreaterThanOrEqual(0.05);
    expect(reload.meetsMinEffect).toBe(false);
    expect(reload.verdictLabel).toBe('no conclusion (not significant after Holm correction)');
  });

  it('enforces Holm correction and minimum effect across a multi-metric suite and derives noise floors', () => {
    // 6-pair marginal diff: mean=-100, sd~73.5, se~30.0, t~-3.33, df=5 -> p~0.021
    // (significant alone, NOT significant after Holm across m=11).
    const marginalDiffs = [-10, -40, -90, -110, -160, -190];
    const entries: AbSuiteEntry[] = [
      {
        metric: 'm_marginal',
        runs: makeAbRuns(marginalDiffs.map((d) => ({ base: 1000, head: 1000 + d }))),
      },
      {
        metric: 'm_tiny_sig',
        runs: makeAbRuns(Array.from({ length: 6 }, () => ({ base: 10_000, head: 9_995 }))),
      },
      {
        metric: 'm_strong_win',
        runs: makeAbRuns(
          [-500, -520, -490, -510, -505, -495].map((d) => ({ base: 2000, head: 2000 + d })),
        ),
      },
      {
        metric: 'm_strong_loss',
        runs: makeAbRuns(
          [500, 520, 490, 510, 505, 495].map((d) => ({ base: 2000, head: 2000 + d })),
        ),
      },
      ...Array.from({ length: 7 }, (_, i) => ({
        metric: `m_noise_${i}`,
        runs: makeAbRuns([-20, 20, -10, 10, -5, 5].map((d) => ({ base: 1000, head: 1000 + d }))),
      })),
    ];

    const res = analyzePairedAbSuite(entries, {
      minEffects: {
        m_marginal: { abs: 50, pct: 2 },
        m_tiny_sig: { abs: 50, pct: 2 },
        m_strong_win: { abs: 100, pct: 5 },
        m_strong_loss: { abs: 100, pct: 5 },
      },
    });
    const byName = new Map(res.map((a) => [a.metric, a]));
    const marginal = byName.get('m_marginal')!;
    expect(marginal.ci!.high).toBeLessThan(0);
    expect(marginal.pValue!).toBeLessThan(0.05);
    expect(marginal.adjustedPValue!).toBeGreaterThan(0.1);
    expect(marginal.verdict).toBe('no conclusion');
    expect(marginal.verdictLabel).toBe('no conclusion (not significant after Holm correction)');

    const tiny = byName.get('m_tiny_sig')!;
    expect(tiny.adjustedPValue).toBe(0);
    expect(tiny.meetsMinEffect).toBe(false);
    expect(tiny.verdict).toBe('no conclusion');
    expect(tiny.verdictLabel).toBe('no conclusion (below minimum effect)');

    expect(byName.get('m_strong_win')!.verdict).toBe('improved');
    expect(byName.get('m_strong_win')!.verdictLabel).toBe('improved');
    expect(byName.get('m_strong_loss')!.verdict).toBe('regressed');
    expect(byName.get('m_strong_loss')!.verdictLabel).toBe('regressed');

    // Noise-floor derivation from a 4-pair synthetic A/A run (ms and bytes).
    const mib = 1024 * 1024;
    const aa = analyzePairedAbSuite(
      [
        {
          metric: 'server_ready',
          runs: makeAbRuns([
            { base: 1000, head: 1010.2 },
            { base: 1000, head: 980 },
            { base: 1000, head: 1030 },
            { base: 1000, head: 990 },
          ]),
        },
        {
          metric: 'peak_pss_bytes',
          runs: makeAbRuns([
            { base: 1000 * mib, head: 1012.2 * mib },
            { base: 1000 * mib, head: 988 * mib },
            { base: 1000 * mib, head: 1005 * mib },
            { base: 1000 * mib, head: 995 * mib },
          ]),
        },
      ],
      { minEffects: {} },
    );
    const floors = deriveAbNoiseFloor(aa);
    // |diffs| = [10, 10.2, 20, 30] -> medianAbsDiff = 15.1 -> ceil = 16; pct = 1.51 -> 1.6.
    expect(floors[0]!.minEffect).toEqual({ abs: 16, pct: 1.6 });
    expect(floors[0]!.maxAbsDiff).toBe(30);
    // |diffs| in MiB = [5, 5, 12, 12.2] -> medianAbsDiff = 8.5 MiB -> ceil = 9 MiB; pct = 0.85 -> 0.9.
    expect(floors[1]!.minEffect).toEqual({ abs: 9 * mib, pct: 0.9 });
    expect(() =>
      deriveAbNoiseFloor([
        analyzePairedAb(
          'server_ready',
          makeAbRuns([
            { base: 100, head: 101 },
            { base: 100, head: 99 },
          ]),
        ),
      ]),
    ).toThrow(RangeError);

    // Every reported A/B metric has a measured non-negative minimum effect.
    const expectedMetrics = [...PHASE_DEFINITIONS.map((d) => d.id), 'peak_pss_bytes'].sort();
    expect(Object.keys(AB_MIN_EFFECTS).sort()).toEqual(expectedMetrics);
    for (const metric of expectedMetrics) {
      expect(AB_MIN_EFFECTS[metric]!.abs).toBeGreaterThan(0);
      expect(AB_MIN_EFFECTS[metric]!.pct).toBeGreaterThan(0);
    }
  });
});

describe('bench-app baseline derivation and --check', () => {
  it('derives tolerances from measured run-to-run variation and rejects < 2 trials or overflow', () => {
    const t1 = {
      server_ready: makePhaseCounts({
        scalars: { context_rewrite_parsed: 237, context_rewrite_rewritten: 200 },
        syscalls: { 'fs.statSync': 8000, 'fs.openSync': 10 },
        distinctPaths: { 'fs.statSync': 1200 },
      }),
    };
    const t2 = {
      server_ready: makePhaseCounts({
        scalars: { context_rewrite_parsed: 237, context_rewrite_rewritten: 200 },
        syscalls: { 'fs.statSync': 8010, 'fs.openSync': 10 },
        distinctPaths: { 'fs.statSync': 1200 },
      }),
    };
    const t3 = {
      server_ready: makePhaseCounts({
        scalars: { context_rewrite_parsed: 237, context_rewrite_rewritten: 200 },
        syscalls: { 'fs.statSync': 8025, 'fs.openSync': 10 },
        distinctPaths: { 'fs.statSync': 1204 },
      }),
    };

    expect(() => deriveCountsBaseline([t1], FIXTURE_META, MEASURED_META)).toThrow(RangeError);
    expect(() =>
      deriveCountsBaseline(
        [t1, { server_ready: makePhaseCounts({ pathTableOverflow: 1 }) }],
        FIXTURE_META,
        MEASURED_META,
      ),
    ).toThrow(/overflowed/);
    expect(() =>
      deriveCountsBaseline(
        [t1, { server_ready: makePhaseCounts({ syscalls: { other: 1 } }) }],
        FIXTURE_META,
        MEASURED_META,
      ),
    ).toThrow(/unknown syscall/);

    const baseline = deriveCountsBaseline([t1, t2, t3], FIXTURE_META, MEASURED_META);
    expect(baseline.phases.server_ready!.context_rewrite_parsed).toEqual({
      value: 237,
      tolerance: 0,
      min: 237,
      max: 237,
    });
    // median=8010, max-median=15, tolerance=ceil(15*2)=30
    expect(baseline.phases.server_ready!['syscalls.fs.statSync']).toEqual({
      value: 8010,
      tolerance: 30,
      min: 8000,
      max: 8025,
    });
    expect(baseline.phases.server_ready!['distinct_paths.fs.statSync']).toEqual({
      value: 1200,
      tolerance: 8,
      min: 1200,
      max: 1204,
    });
  });

  it('checks tolerance boundaries, regressions, new ops, improvements with tighten hint, and informational phases', () => {
    const baseline = deriveCountsBaseline(
      [
        {
          server_ready: makePhaseCounts({
            scalars: { context_rewrite_parsed: 100 },
            syscalls: { 'fs.statSync': 500, 'fs.lstatSync': 10 },
            distinctPaths: { 'fs.statSync': 200 },
          }),
          dep_bundling: makePhaseCounts({
            syscalls: { 'fs.lstatSync': 100 },
          }),
        },
        {
          server_ready: makePhaseCounts({
            scalars: { context_rewrite_parsed: 100 },
            syscalls: { 'fs.statSync': 510, 'fs.lstatSync': 10 },
            distinctPaths: { 'fs.statSync': 200 },
          }),
          dep_bundling: makePhaseCounts({
            syscalls: { 'fs.lstatSync': 100 },
          }),
        },
      ],
      FIXTURE_META,
      MEASURED_META,
      { informationalPhases: ['dep_bundling'] },
    );
    // statSync: value=505, tolerance=10 -> [495, 515]

    // Exact upper boundary passes; informational phase drift does not fail.
    const atBound = checkCountsAgainstBaseline(
      {
        server_ready: makePhaseCounts({
          scalars: { context_rewrite_parsed: 100 },
          syscalls: { 'fs.statSync': 515, 'fs.lstatSync': 10 },
          distinctPaths: { 'fs.statSync': 200 },
        }),
        dep_bundling: makePhaseCounts({
          syscalls: { 'fs.lstatSync': 999 },
        }),
      },
      baseline,
      { actualLockSha256: FIXTURE_META.lockSha256 },
    );
    expect(atBound.ok).toBe(true);
    expect(atBound.improvements).toHaveLength(0);
    expect(atBound.tightenHint).toBeNull();
    expect(atBound.informationalDrifts.length).toBeGreaterThan(0);

    // Improvement (including an eliminated sparse syscall op) passes and prints tighten hint.
    const improved = checkCountsAgainstBaseline(
      {
        server_ready: makePhaseCounts({
          scalars: { context_rewrite_parsed: 0 },
          syscalls: { 'fs.statSync': 400 },
          distinctPaths: { 'fs.statSync': 200 },
        }),
      },
      baseline,
      { actualLockSha256: FIXTURE_META.lockSha256 },
    );
    expect(improved.ok).toBe(true);
    expect(improved.improvements.map((i) => i.metric).sort()).toEqual([
      'context_rewrite_parsed',
      'syscalls.fs.lstatSync',
      'syscalls.fs.statSync',
      'syscalls.total',
    ]);
    expect(improved.tightenHint).toContain('--write-baseline');
    expect(formatCheckReport(improved)).toContain('HINT');

    // Regression + new op + overflow + lockfile mismatch fail.
    const bad = checkCountsAgainstBaseline(
      {
        server_ready: makePhaseCounts({
          scalars: { context_rewrite_parsed: 101 },
          syscalls: { 'fs.statSync': 516, 'fs.lstatSync': 10, 'fs.unlinkSync': 2 },
          distinctPaths: { 'fs.statSync': 200 },
          pathTableOverflow: 3,
        }),
      },
      baseline,
      { actualLockSha256: 'b'.repeat(64) },
    );
    expect(bad.ok).toBe(false);
    expect(bad.regressions.map((r) => r.metric).sort()).toEqual([
      'context_rewrite_parsed',
      'syscalls.fs.statSync',
      'syscalls.fs.unlinkSync',
      'syscalls.total',
    ]);
    expect(bad.errors.some((e) => e.includes('lockfile mismatch'))).toBe(true);
    expect(bad.errors.some((e) => e.includes('overflowed'))).toBe(true);

    // Missing required phase fails.
    const missing = checkCountsAgainstBaseline({}, baseline);
    expect(missing.ok).toBe(false);
    expect(missing.errors[0]).toContain('Missing required phase "server_ready"');
  });

  it('aggregates median counts while summing overflow flags', () => {
    const agg = aggregateMedianCounts([
      {
        p: makePhaseCounts({
          scalars: { context_rewrite_parsed: 10 },
          syscalls: { 'fs.statSync': 100 },
        }),
      },
      {
        p: makePhaseCounts({
          scalars: { context_rewrite_parsed: 20 },
          syscalls: { 'fs.statSync': 300 },
          pathTableOverflow: 2,
        }),
      },
      {
        p: makePhaseCounts({
          scalars: { context_rewrite_parsed: 15 },
          syscalls: { 'fs.statSync': 200 },
        }),
      },
    ]);
    expect(agg.p!.scalars.context_rewrite_parsed).toBe(15);
    expect(agg.p!.syscalls['fs.statSync']).toBe(200);
    expect(agg.p!.pathTableOverflow).toBe(2);
  });

  it('passes on retry for the CI extra-Rolldown-thread reload_start_page spike and fails on persistent regressions', () => {
    // reload_start_page baseline and extra-thread trial from CI run 52861557830,
    // adapted to v2 context_rewrite_* scalars (7 vs 6 guest threads: +10 parsed
    // sources, +196 syscalls, 17 regressions).
    const cleanReload = makePhaseCounts({
      scalars: {
        context_rewrite_sources: 500,
        context_rewrite_parsed: 389,
        context_rewrite_rewritten: 350,
        context_rewrite_bytes_in: 9164635,
        context_rewrite_bytes_out: 14267260,
        guest_processes_started: 0,
        guest_threads_started: 6,
        modules_served: 130,
      },
      syscalls: {
        'fs.closeSync': 361,
        'fs.constants': 6,
        'fs.existsSync': 552,
        'fs.fstatSync': 346,
        'fs.lstatSync': 20395,
        'fs.mkdirSync': 1,
        'fs.openSync': 361,
        'fs.readFileSync': 750,
        'fs.readSync': 662,
        'fs.realpathSync': 349,
        'fs.renameSync': 1,
        'fs.statSync': 1164,
        'fs.writeFileSync': 2,
        'fs.writeSync': 27,
      },
      distinctPaths: {
        'fs.existsSync': 316,
        'fs.lstatSync': 2069,
        'fs.mkdirSync': 1,
        'fs.openSync': 347,
        'fs.readFileSync': 397,
        'fs.realpathSync': 82,
        'fs.renameSync': 1,
        'fs.statSync': 244,
        'fs.writeFileSync': 2,
      },
    });
    const ciExtraThreadReload = makePhaseCounts({
      scalars: {
        context_rewrite_sources: 512,
        context_rewrite_parsed: 399,
        context_rewrite_rewritten: 359,
        context_rewrite_bytes_in: 9752930,
        context_rewrite_bytes_out: 15999789,
        guest_processes_started: 0,
        guest_threads_started: 7,
        modules_served: 138,
      },
      syscalls: {
        'fs.closeSync': 362,
        'fs.constants': 7,
        'fs.existsSync': 552,
        'fs.fstatSync': 349,
        'fs.lstatSync': 20396,
        'fs.mkdirSync': 1,
        'fs.openSync': 362,
        'fs.readFileSync': 789,
        'fs.readSync': 663,
        'fs.realpathSync': 382,
        'fs.renameSync': 1,
        'fs.statSync': 1280,
        'fs.writeFileSync': 2,
        'fs.writeSync': 27,
      },
      distinctPaths: cleanReload.distinctPaths,
    });
    expect(cleanReload.syscallsTotal).toBe(24977);
    expect(ciExtraThreadReload.syscallsTotal).toBe(25173);

    const baseline: CountsBaseline = deriveCountsBaseline(
      [{ reload_start_page: cleanReload }, { reload_start_page: cleanReload }],
      FIXTURE_META,
      MEASURED_META,
    );
    baseline.phases.reload_start_page!.context_rewrite_bytes_in = {
      value: 9164635,
      tolerance: 56,
      min: 9164635,
      max: 9164663,
    };

    // Trial 1 alone fails with the exact 17 regressions and requests a retry.
    const after1 = checkCountsTrialsAgainstBaseline(
      [{ label: 'counts-1', counts: { reload_start_page: ciExtraThreadReload } }],
      baseline,
      { maxTrials: DEFAULT_MAX_CHECK_TRIALS },
    );
    expect(after1.ok).toBe(false);
    expect(after1.regressions).toHaveLength(17);
    expect(after1.passedOnlyOnRetry).toBe(false);
    expect(
      shouldRetryCountsCheck({
        hasHarnessFailure: false,
        check: after1,
        trialsRun: 1,
        maxTrials: DEFAULT_MAX_CHECK_TRIALS,
      }),
    ).toBe(true);

    // Adding a clean trial 2 passes via best-whole-phase and marks all 17 metrics.
    const after2 = checkCountsTrialsAgainstBaseline(
      [
        { label: 'counts-1', counts: { reload_start_page: ciExtraThreadReload } },
        { label: 'counts-2', counts: { reload_start_page: cleanReload } },
      ],
      baseline,
      { maxTrials: DEFAULT_MAX_CHECK_TRIALS },
    );
    expect(after2.ok).toBe(true);
    expect(after2.strategy).toBe('best-whole-phase');
    expect(after2.passedOnlyOnRetry).toBe(true);
    expect(after2.regressions).toHaveLength(0);
    expect(after2.selectedTrialByPhase.reload_start_page).toBe('counts-2');
    expect(after2.passedOnRetry).toHaveLength(17);
    expect(after2.trials.map((t) => [t.label, t.regressionCount])).toEqual([
      ['counts-1', 17],
      ['counts-2', 0],
    ]);
    expect(after2.trials[0]!.guestThreadsByPhase.reload_start_page).toBe(7);
    expect(after2.trials[1]!.guestThreadsByPhase.reload_start_page).toBe(6);
    expect(
      shouldRetryCountsCheck({
        hasHarnessFailure: false,
        check: after2,
        trialsRun: 2,
        maxTrials: DEFAULT_MAX_CHECK_TRIALS,
      }),
    ).toBe(false);
    expect(resolveCountsCheckExitCode({ hasHarnessFailure: false, check: after2 })).toBe(0);

    const reportText = formatCheckReport(after2);
    expect(reportText).toContain('Baseline check: PASS (on retry)');
    expect(reportText).toContain('TRIAL    counts-1: FAIL (17 regression(s)');
    expect(reportText).toContain('TRIAL    counts-2: PASS (0 regression(s)');
    expect(reportText).toContain('SELECTED reload_start_page -> counts-2');
    expect(reportText).toContain(
      'RETRY-OK reload_start_page.guest_threads_started: 6 <= 6 + 0 (passed only on retry in counts-2; counts-1=7 [REGRESS], counts-2=6)',
    );
    const md = formatCheckSummaryMarkdown(after2);
    expect(md).toContain('Status: **PASS (on retry)**');
    expect(md).toContain('#### Passed only on retry');
    expect(md).toContain('counts-1=7*, counts-2=6');

    // A real regression present in all 3 trials (even alongside an extra thread in trial 1)
    // still fails, picks the cleanest failing trial, stops retrying at 3, and exits with code 2.
    const withRealReg = (base: PhaseCountsInput) =>
      makePhaseCounts({
        scalars: base.scalars,
        syscalls: { ...base.syscalls, 'fs.existsSync': base.syscalls['fs.existsSync']! + 1 },
        distinctPaths: base.distinctPaths,
      });
    const persistent = checkCountsTrialsAgainstBaseline(
      [
        { label: 'counts-1', counts: { reload_start_page: withRealReg(ciExtraThreadReload) } },
        { label: 'counts-2', counts: { reload_start_page: withRealReg(cleanReload) } },
        { label: 'counts-3', counts: { reload_start_page: withRealReg(cleanReload) } },
      ],
      baseline,
      { maxTrials: DEFAULT_MAX_CHECK_TRIALS },
    );
    expect(persistent.ok).toBe(false);
    expect(persistent.passedOnlyOnRetry).toBe(false);
    expect(persistent.selectedTrialByPhase.reload_start_page).toBe('counts-2');
    expect(persistent.regressions.map((r) => r.metric).sort()).toEqual([
      'syscalls.fs.existsSync',
      'syscalls.total',
    ]);
    expect(
      shouldRetryCountsCheck({
        hasHarnessFailure: false,
        check: persistent,
        trialsRun: 3,
        maxTrials: DEFAULT_MAX_CHECK_TRIALS,
      }),
    ).toBe(false);
    expect(resolveCountsCheckExitCode({ hasHarnessFailure: false, check: persistent })).toBe(
      COUNTS_REGRESSION_EXIT_CODE,
    );
    expect(formatCheckSummaryMarkdown(persistent)).toContain('Status: **FAIL (regression)**');
  });

  it('rejects within-phase metric trade-offs and never retries or waives integrity/harness errors', () => {
    const base = makePhaseCounts({
      scalars: { context_rewrite_parsed: 10 },
      syscalls: { 'fs.statSync': 100, 'fs.readFileSync': 100 },
    });
    const baseline = deriveCountsBaseline(
      [
        { first_page: base, reload_start_page: base },
        { first_page: base, reload_start_page: base },
      ],
      FIXTURE_META,
      MEASURED_META,
    );

    // Trade-off inside one phase: trial 1 regresses statSync (+50, readFileSync -50),
    // trial 2 regresses readFileSync (+50, statSync -50). A per-metric minimum would
    // pass (50, 50, total 200), but best-whole-phase fails because neither trial is clean.
    const tradeoff = checkCountsTrialsAgainstBaseline(
      [
        {
          label: 'counts-1',
          counts: {
            first_page: makePhaseCounts({
              scalars: { context_rewrite_parsed: 10 },
              syscalls: { 'fs.statSync': 150, 'fs.readFileSync': 50 },
            }),
            reload_start_page: base,
          },
        },
        {
          label: 'counts-2',
          counts: {
            first_page: makePhaseCounts({
              scalars: { context_rewrite_parsed: 10 },
              syscalls: { 'fs.statSync': 50, 'fs.readFileSync': 150 },
            }),
            reload_start_page: base,
          },
        },
      ],
      baseline,
    );
    expect(tradeoff.ok).toBe(false);
    expect(tradeoff.regressions).toHaveLength(1);
    expect(tradeoff.regressions[0]!.metric).toBe('syscalls.fs.statSync');

    // Independent phases can each select their own clean trial, while reporting
    // the later trial's regression on the initially clean phase.
    const spiked = makePhaseCounts({
      scalars: { context_rewrite_parsed: 20 },
      syscalls: { 'fs.statSync': 100, 'fs.readFileSync': 100, 'fs.unlinkSync': 1 },
    });
    const split = checkCountsTrialsAgainstBaseline(
      [
        { label: 'counts-1', counts: { first_page: base, reload_start_page: spiked } },
        { label: 'counts-2', counts: { first_page: spiked, reload_start_page: base } },
      ],
      baseline,
    );
    expect(split.ok).toBe(true);
    expect(split.passedOnlyOnRetry).toBe(true);
    expect(split.selectedTrialByPhase).toEqual({
      first_page: 'counts-1',
      reload_start_page: 'counts-2',
    });
    expect(split.passedOnRetry.map((p) => `${p.phase}.${p.metric}`).sort()).toEqual([
      'reload_start_page.context_rewrite_parsed',
      'reload_start_page.syscalls.fs.unlinkSync',
      'reload_start_page.syscalls.total',
    ]);
    expect(split.trials[1]!.regressionsByPhase).toEqual({ first_page: 3 });
    expect(formatCheckReport(split)).toContain('first_page.context_rewrite_parsed: 20 > 10 + 0');

    // Overflow in trial 1 is never waived by a clean trial 2, never retried, and exits 1.
    const overflowed = makePhaseCounts({
      scalars: { context_rewrite_parsed: 11 },
      syscalls: { 'fs.statSync': 100, 'fs.readFileSync': 100 },
      pathTableOverflow: 2,
    });
    const withOverflow = checkCountsTrialsAgainstBaseline(
      [
        { label: 'counts-1', counts: { first_page: overflowed, reload_start_page: base } },
        { label: 'counts-2', counts: { first_page: base, reload_start_page: base } },
      ],
      baseline,
      { actualLockSha256: 'b'.repeat(64) },
    );
    expect(withOverflow.ok).toBe(false);
    expect(withOverflow.errors).toHaveLength(2); // 1 deduplicated lockfile + 1 [counts-1] overflow
    expect(withOverflow.errors.some((e) => e.startsWith('[counts-1]'))).toBe(true);
    expect(
      shouldRetryCountsCheck({
        hasHarnessFailure: false,
        check: withOverflow,
        trialsRun: 2,
        maxTrials: 3,
      }),
    ).toBe(false);
    expect(resolveCountsCheckExitCode({ hasHarnessFailure: false, check: withOverflow })).toBe(1);
    expect(resolveCountsCheckExitCode({ hasHarnessFailure: true, check: tradeoff })).toBe(1);
    expect(resolveCountsCheckExitCode({ hasHarnessFailure: false, check: null })).toBe(1);
    expect(
      shouldRetryCountsCheck({
        hasHarnessFailure: true,
        check: tradeoff,
        trialsRun: 1,
        maxTrials: 3,
      }),
    ).toBe(false);
    expect(
      formatCheckSummaryMarkdown(null, {
        failedTrials: [{ label: 'counts-1', error: 'browser crashed\nstack' }],
      }),
    ).toContain('Status: **FAIL (harness error)**');
  });
});

describe('bench-app /proc PSS sampler, fixture filter, and log parsers', () => {
  it('parses /proc stat with spaces and parens, smaps_rollup, and Chromium roles', () => {
    expect(parseProcStatPpid('42 (chrome (foo) bar) S 10 10 10 0')).toBe(10);
    expect(parseProcStatPpid('bad')).toBeNull();

    const rollup = parseSmapsRollup(
      'Rss:  4096 kB\nPss:  2048 kB\nPss_Anon: 1024 kB\nPss_File: 512 kB\nPss_Shmem: 512 kB\nSwapPss: 16 kB\n',
    );
    expect(rollup).toEqual({
      rssBytes: 4096 * 1024,
      pssBytes: 2048 * 1024,
      pssAnonBytes: 1024 * 1024,
      pssFileBytes: 512 * 1024,
      pssShmemBytes: 512 * 1024,
      swapPssBytes: 16 * 1024,
    });
    expect(parseSmapsRollup('')).toBeNull();

    expect(classifyChromiumRole('/opt/chrome\0--headless\0', true).role).toBe('browser');
    expect(classifyChromiumRole('/opt/chrome\0--type=renderer\0', false).role).toBe('renderer');
    expect(classifyChromiumRole('/opt/chrome\0--type=gpu-process\0', false).role).toBe('gpu');
    expect(classifyChromiumRole('/opt/chrome\0--type=utility\0', false).role).toBe('utility');
    expect(classifyChromiumRole('/opt/chrome\0--type=zygote\0', false).role).toBe('zygote');
    expect(classifyChromiumRole('/opt/chrome_crashpad_handler\0', false).role).toBe('crashpad');
    expect(classifyChromiumRole('/opt/chrome\0--type=broker\0', false)).toEqual({
      role: 'other',
      rawType: 'broker',
    });
    // Linux Chromium setproctitle rewrites cmdline into one space-separated string.
    expect(
      classifyChromiumRole(
        '/opt/chrome-headless-shell --type=renderer --headless=old --no-sandbox\0',
        false,
      ).role,
    ).toBe('renderer');
    expect(
      classifyChromiumRole('/opt/chrome-headless-shell --type=gpu-process --no-sandbox\0', false)
        .role,
    ).toBe('gpu');
    expect(
      classifyChromiumRole(
        '/opt/chrome-headless-shell --type=utility --utility-sub-type=network.mojom.NetworkService\0',
        false,
      ).role,
    ).toBe('utility');

    expect(
      collectDescendantPids(
        100,
        new Map([
          [100, 1],
          [101, 100],
          [102, 101],
          [200, 1],
        ]),
      ),
    ).toEqual([100, 101, 102]);
  });

  it('sums PSS across the browser tree, tracks role breakdown, and counts unreadable PIDs', () => {
    const files = new Map<string, { ok: boolean; text?: string; code?: string }>([
      ['100/stat', { ok: true, text: '100 (chrome) S 1 1' }],
      ['100/cmdline', { ok: true, text: '/bin/chrome\0--headless\0' }],
      ['100/smaps_rollup', { ok: true, text: 'Rss: 200 kB\nPss: 100 kB\n' }],
      ['101/stat', { ok: true, text: '101 (chrome) S 100 1' }],
      ['101/cmdline', { ok: true, text: '/bin/chrome\0--type=zygote\0' }],
      ['101/smaps_rollup', { ok: true, text: 'Rss: 50 kB\nPss: 20 kB\n' }],
      ['102/stat', { ok: true, text: '102 (chrome (r)) S 101 1' }],
      ['102/cmdline', { ok: true, text: '/bin/chrome\0--type=renderer\0' }],
      ['102/smaps_rollup', { ok: true, text: 'Rss: 900 kB\nPss: 700 kB\n' }],
      ['103/stat', { ok: true, text: '103 (chrome) S 100 1' }],
      ['103/cmdline', { ok: true, text: '/bin/chrome\0--type=gpu-process\0' }],
      ['103/smaps_rollup', { ok: true, text: 'Rss: 150 kB\nPss: 80 kB\n' }],
      ['104/stat', { ok: true, text: '104 (chrome) S 100 1' }],
      ['104/cmdline', { ok: true, text: '/bin/chrome\0--type=utility\0' }],
      ['104/smaps_rollup', { ok: true, text: 'Rss: 60 kB\nPss: 40 kB\n' }],
      ['105/stat', { ok: true, text: '105 (chrome) S 100 1' }],
      ['105/smaps_rollup', { ok: false, code: 'EACCES' }],
      ['106/stat', { ok: true, text: '106 (chrome) Z 100 1' }],
      ['106/smaps_rollup', { ok: false, code: 'ENOENT' }],
      ['999/stat', { ok: true, text: '999 (unrelated) S 1 1' }],
      ['999/smaps_rollup', { ok: true, text: 'Rss: 9999 kB\nPss: 9999 kB\n' }],
    ]);
    const reader: ProcReader = {
      listPids: () => [100, 101, 102, 103, 104, 105, 106, 999],
      readFile: (pid, name) => files.get(`${pid}/${name}`) ?? { ok: false, code: 'ENOENT' },
    };
    const sample = sampleProcessTreePss(100, reader);
    expect(sample.totalPssBytes).toBe(940 * 1024);
    expect(sample.processCount).toBe(5);
    expect(sample.byRole.renderer).toEqual({ pssBytes: 700 * 1024, processes: 1 });
    expect(sample.rendererEntries).toEqual([{ pid: 102, pssBytes: 700 * 1024 }]);
    expect(selectHostRendererPid([])).toBeNull();
    expect(selectHostRendererPid(sample.rendererEntries)).toBe(102);
    expect(
      selectHostRendererPid([
        { pid: 200, pssBytes: 20 * 1024 },
        { pid: 205, pssBytes: 50 * 1024 },
        { pid: 201, pssBytes: 50 * 1024 },
      ]),
    ).toBe(201);
    expect(sample.byRole.gpu).toEqual({ pssBytes: 80 * 1024, processes: 1 });
    expect(sample.byRole.utility).toEqual({ pssBytes: 40 * 1024, processes: 1 });
    expect(sample.permissionErrors).toBe(1);
    expect(sample.transientExits).toBe(1);

    const acc = createPssAccumulator(200);
    acc.record(sample, 'first_page', 3);
    const sum = acc.summary();
    expect(sum.peakPssBytes).toBe(940 * 1024);
    expect(sum.peakPhase).toBe('first_page');
    expect(sum.peakByPhase.first_page).toBe(940 * 1024);
    expect(sum.meanSampleMs).toBe(3);

    // Fast path via listChildren avoids scanning unrelated /proc PIDs.
    const childrenMap = new Map<number, number[]>([
      [100, [101, 103, 104, 105, 106]],
      [101, [102]],
    ]);
    const fastReader: ProcReader = {
      listPids: () => {
        throw new Error('listPids should not be called when listChildren succeeds');
      },
      listChildren: (pid) => childrenMap.get(pid) ?? [],
      readFile: reader.readFile,
    };
    expect(sampleProcessTreePss(100, fastReader).totalPssBytes).toBe(940 * 1024);
  });

  it('keeps astro/templates/**/*.d.ts, skips caches/.bin, and lists the remaining workaround', () => {
    expect(WORKAROUNDS.map((w) => w.id)).toEqual(['astro-telemetry-disabled']);
    expect(shouldSkipFixtureDir('.astro', '.astro')).toBe(true);
    expect(shouldSkipFixtureDir('node_modules/.vite', '.vite')).toBe(true);
    expect(shouldSkipFixtureDir('node_modules/.bin', '.bin')).toBe(true);
    expect(shouldSkipFixtureDir('node_modules/astro/templates', 'templates')).toBe(false);
    expect(
      shouldSkipFixtureFile('node_modules/astro/templates/content/types.d.ts', 'types.d.ts'),
    ).toBe(false);
    expect(
      shouldSkipFixtureFile('.inbrowser-bench-installed.json', '.inbrowser-bench-installed.json'),
    ).toBe(true);
    expect(isAstroTemplateDts('node_modules/astro/templates/content/types.d.ts')).toBe(true);
    expect(isAstroTemplateDts('node_modules/astro/dist/index.d.ts')).toBe(false);
    expect(() =>
      assertAstroTemplateDtsMounted(
        ['/app/node_modules/astro/templates/content/types.d.ts'],
        ['node_modules/astro/templates/content/types.d.ts'],
      ),
    ).not.toThrow();
    expect(() =>
      assertAstroTemplateDtsMounted([], ['node_modules/astro/templates/content/types.d.ts']),
    ).toThrow(/omitted/);
  });

  it('parses Astro ready and Vite DEBUG=vite:deps lines with ANSI codes', () => {
    expect(isAstroReadyLine('\x1b[32mLocal\x1b[0m http://127.0.0.1:4321/', 4321)).toBe(true);
    expect(isAstroReadyLine('Local http://127.0.0.1:9999/', 4321)).toBe(false);
    expect(
      parseViteDepsLine('2026-12-30T00:00:00Z vite:deps scanning for dependencies...'),
    ).toEqual({
      kind: 'scan_start',
    });
    expect(
      parseViteDepsLine('vite:deps Scan completed in 166.55ms: no dependencies found'),
    ).toEqual({ kind: 'scan_done', durationMs: 166.55 });
    expect(
      parseViteDepsLine(
        'vite:deps \x1b[32mcreating package.json in /app/node_modules/.vite/deps_temp_1\x1b[39m',
      ),
    ).toEqual({ kind: 'bundle_start', dir: '/app/node_modules/.vite/deps_temp_1' });
    expect(parseViteDepsLine('vite:deps Dependencies bundled in 599.66ms')).toEqual({
      kind: 'bundle_done',
      durationMs: 599.66,
    });
    expect(parseViteDepsLine('vite:deps dependencies optimized')).toEqual({ kind: 'optimized' });
    expect(parseViteDepsLine('20:59:20 [vite] [optimizer] bundling dependencies...')).toEqual({
      kind: 'optimizer_notice',
    });
    expect(parseViteDepsLine('unrelated line')).toBeNull();
  });
});

describe('bench-counters SharedArrayBuffer and build-boundary guards', () => {
  it('tracks per-epoch counts, exact distinct-path unions across epochs, and overflow', () => {
    expect(BENCH_COUNTERS_VERSION).toBe(2);
    expect(LIB_BENCH_COUNTERS_VERSION).toBe(BENCH_COUNTERS_VERSION);
    expect(INSTRUMENTED_COUNTERS_VERSION).toBe(BENCH_COUNTERS_VERSION);
    expect([...SCALAR_METRIC_NAMES]).toEqual([...BENCH_SCALAR_NAMES]);
    expect(BENCH_SYSCALL_OPS.length).toBeLessThanOrEqual(64);
    expect(BENCH_SCALAR_NAMES.length + 1 + BENCH_SYSCALL_OPS.length).toBeLessThanOrEqual(64);
    const buf = createBenchCountersBuffer(16);
    expect(installBenchCounters(buf)).toBe(true);
    const handle = createBenchCountersHandle(buf);
    expect(handle.version).toBe(2);

    // Idle epoch 0 does not consume path table slots.
    recordBenchSyscall('fs.statSync', ['/app/idle.js']);
    expect(handle.readMeta().pathTableUsed).toBe(0);

    const e1 = handle.advanceEpoch();
    recordBenchCounter(BENCH_CONTEXT_REWRITE_SOURCES, 5);
    recordBenchCounter(BENCH_CONTEXT_REWRITE_PARSED, 2);
    recordBenchCounter(BENCH_CONTEXT_REWRITE_REWRITTEN, 1);
    recordBenchCounter(BENCH_CONTEXT_REWRITE_BYTES_IN, 500);
    recordBenchCounter(BENCH_CONTEXT_REWRITE_BYTES_OUT, 1500);
    recordBenchCounter(BENCH_GUEST_PROCESSES_STARTED);
    recordBenchCounter(BENCH_GUEST_THREADS_STARTED, 3);
    recordBenchCounter(BENCH_MODULES_SERVED, 7);
    recordBenchSyscall('fs.statSync', ['/app/a.js']);
    recordBenchSyscall('fs.statSync', ['/app/a.js']);
    recordBenchSyscall('fs.statSync', ['/app/b.js']);
    recordBenchSyscall('fs.readFileSync', [3]); // fd, not a path
    recordBenchSyscall('watch', [1, '/app/src', true, 'utf8']);
    recordBenchSyscall('unknown.op', ['/app/x']);

    const e2 = handle.advanceEpoch();
    recordBenchSyscall('fs.statSync', ['/app/b.js']);
    recordBenchSyscall('fs.statSync', ['/app/c.js']);

    const c1 = handle.readEpochs([e1]);
    expect(c1.scalars.context_rewrite_sources).toBe(5);
    expect(c1.scalars.context_rewrite_parsed).toBe(2);
    expect(c1.scalars.context_rewrite_rewritten).toBe(1);
    expect(c1.scalars.context_rewrite_bytes_in).toBe(500);
    expect(c1.scalars.context_rewrite_bytes_out).toBe(1500);
    expect(c1.scalars.guest_processes_started).toBe(1);
    expect(c1.scalars.guest_threads_started).toBe(3);
    expect(c1.scalars.modules_served).toBe(7);
    expect(c1.syscalls['fs.statSync']).toBe(3);
    expect(c1.distinctPaths['fs.statSync']).toBe(2);
    expect(c1.distinctPaths['fs.readFileSync']).toBeUndefined();
    expect(c1.distinctPaths['watch']).toBe(1);
    expect(c1.syscalls['other']).toBe(1);

    // Union of e1 and e2 deduplicates /app/b.js -> 3 distinct paths, 5 total calls.
    const combined = handle.readEpochs([e1, e2]);
    expect(combined.syscalls['fs.statSync']).toBe(5);
    expect(combined.distinctPaths['fs.statSync']).toBe(3);

    // Fill past 16 slots to confirm overflow is recorded rather than silently dropped.
    const e3 = handle.advanceEpoch();
    for (let i = 0; i < 32; i++) {
      recordBenchSyscall('fs.lstatSync', [`/app/p-${i}.js`]);
    }
    expect(handle.readEpochs([e3]).pathTableOverflow).toBeGreaterThan(0);

    // Advancing past BENCH_MAX_EPOCH clamps and increments epochOverflow.
    for (let i = 0; i < BENCH_MAX_EPOCH; i++) handle.advanceEpoch();
    expect(handle.currentEpoch()).toBe(BENCH_MAX_EPOCH);
    expect(handle.readMeta().epochOverflow).toBeGreaterThan(0);
  });

  it('records context_rewrite_* counters in compileNativeAwait only when enabled', () => {
    const enc = new TextEncoder();
    const buf = createBenchCountersBuffer(64);
    expect(installBenchCounters(buf)).toBe(true);
    const handle = createBenchCountersHandle(buf);
    const helper = '__contextEval_test';

    // Disabled by default when __INBROWSER_BENCH_COUNTERS__ is undefined.
    const eOff = handle.advanceEpoch();
    compileNativeAwait('async function f(v) { return await v; }\n', helper);
    expect(handle.readEpochs([eOff]).scalars.context_rewrite_sources).toBe(0);

    vi.stubGlobal('__INBROWSER_BENCH_COUNTERS__', true);
    try {
      // 1. Fast-skipped script and fast-skipped ESM module (prologue only, no parse).
      const eSkip = handle.advanceEpoch();
      const s1 = compileNativeAwait('const x = 1 + 2;\n', helper);
      const s2 = compileNativeAwait('export const x = 1;\n', helper, { module: 1 });
      expect(s1.skipped).toBe(true);
      expect(s2.skipped).toBe(true);
      expect(handle.readEpochs([eSkip]).scalars).toMatchObject({
        context_rewrite_sources: 2,
        context_rewrite_parsed: 0,
        context_rewrite_rewritten: 0,
        context_rewrite_bytes_in: 0,
        context_rewrite_bytes_out: 0,
      });

      // 2. Parsed without rewrite edits (call to identifier named `async`).
      const eNoop = handle.advanceEpoch();
      const noopScript = 'const y = async(1);\n';
      const noopMod = 'export const y = async(1);\n';
      const n1 = compileNativeAwait(noopScript, helper);
      const n2 = compileNativeAwait(noopMod, helper, { module: 2 });
      expect(n1.skipped).toBe(false);
      expect(n2.skipped).toBe(false);
      expect(handle.readEpochs([eNoop]).scalars).toMatchObject({
        context_rewrite_sources: 2,
        context_rewrite_parsed: 2,
        context_rewrite_rewritten: 0,
        context_rewrite_bytes_in: enc.encode(noopScript).length + enc.encode(noopMod).length,
        context_rewrite_bytes_out: enc.encode(n1.source).length + enc.encode(n2.source).length,
      });

      // 3. Rewritten async function with a 2-byte UTF-8 character (counts UTF-8 bytes, not UTF-16).
      const eRw = handle.advanceEpoch();
      const rwSrc = 'async function f(v) { return (await v) + "\u00e9"; }\n';
      expect(enc.encode(rwSrc).length).toBe(rwSrc.length + 1);
      const rw = compileNativeAwait(rwSrc, helper);
      expect(rw.skipped).toBe(false);
      const rwCounts = handle.readEpochs([eRw]).scalars;
      expect(rwCounts).toMatchObject({
        context_rewrite_sources: 1,
        context_rewrite_parsed: 1,
        context_rewrite_rewritten: 1,
        context_rewrite_bytes_in: enc.encode(rwSrc).length,
        context_rewrite_bytes_out: enc.encode(rw.source).length,
      });
      expect(rwCounts.context_rewrite_bytes_out).toBeGreaterThan(rwCounts.context_rewrite_bytes_in);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retains counts and distinct paths written by a thread killed with worker.terminate()', async () => {
    const buf = createBenchCountersBuffer(256);
    const handle = createBenchCountersHandle(buf);
    const epoch = handle.advanceEpoch();
    const gate = new Int32Array(new SharedArrayBuffer(4));

    const worker = new Worker(
      `
      import { workerData } from 'node:worker_threads';
      const mod = await import(workerData.modulePath);
      mod.installBenchCounters(workerData.buf);
      mod.recordBenchCounter(mod.BENCH_CONTEXT_REWRITE_REWRITTEN, 1);
      mod.recordBenchCounter(mod.BENCH_CONTEXT_REWRITE_SOURCES, 3);
      mod.recordBenchSyscall('fs.lstatSync', ['/app/a']);
      mod.recordBenchSyscall('fs.lstatSync', ['/app/a']);
      mod.recordBenchSyscall('fs.lstatSync', ['/app/b']);
      const gate = new Int32Array(workerData.gateBuf);
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      // Park forever without posting any message back; parent terminates us.
      Atomics.wait(gate, 0, 1);
      `,
      {
        eval: true,
        workerData: { modulePath: countersModulePath, buf, gateBuf: gate.buffer },
      },
    );

    const waited = Atomics.wait(gate, 0, 0, 10_000);
    expect(waited).not.toBe('timed-out');
    await worker.terminate();

    const snap = handle.readEpochs([epoch]);
    expect(snap.scalars.context_rewrite_rewritten).toBe(1);
    expect(snap.scalars.context_rewrite_sources).toBe(3);
    expect(snap.syscalls['fs.lstatSync']).toBe(3);
    expect(snap.distinctPaths['fs.lstatSync']).toBe(2);
  });

  it('forbids instrumented builds targeting or overlapping dist/ (including symlinks)', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'inbrowser-build-opts-'));
    try {
      const dist = path.join(tmp, 'dist');
      mkdirSync(dist);
      const link = path.join(tmp, 'dist-link');
      symlinkSync(dist, link);

      expect(resolveBuildOptions([], {}, tmp, tmp)).toMatchObject({
        instrumentCounters: false,
        outDir: dist,
        isDefaultDist: true,
      });
      expect(resolveBuildOptions(['--instrument-counters'], {}, tmp, tmp)).toMatchObject({
        instrumentCounters: true,
        outDir: path.join(tmp, '.dist-instrumented'),
        isDefaultDist: false,
      });
      for (const bad of ['dist', './dist', 'dist/sub', '.', 'dist-link']) {
        expect(() =>
          resolveBuildOptions(['--instrument-counters', '--outdir', bad], {}, tmp, tmp),
        ).toThrow(/Refusing to write an instrumented build/);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects instrumented builds and confirms production dist/ has zero counter code', () => {
    expect(detectInstrumentedDist(true, []).instrumented).toBe(true);
    expect(
      detectInstrumentedDist(false, [
        { name: 'chunk-1.js', content: `x="${BENCH_COUNTERS_GLOBAL}"` },
      ]).instrumented,
    ).toBe(true);
    expect(
      detectInstrumentedDist(false, [{ name: 'runtime.js', content: 'export {}' }]).instrumented,
    ).toBe(false);

    const distDir = path.join(pkgRoot, 'dist');
    if (existsSync(path.join(distDir, 'runtime.js'))) {
      const hasMarker = existsSync(path.join(distDir, INSTRUMENTED_MARKER));
      const jsFiles = readdirSync(distDir)
        .filter((f) => f.endsWith('.js'))
        .map((name) => ({ name, content: readFileSync(path.join(distDir, name), 'utf8') }));
      expect(detectInstrumentedDist(hasMarker, jsFiles)).toEqual({
        instrumented: false,
        reasons: [],
      });
      expect(existsSync(path.join(distDir, 'types/bench-counters.d.ts'))).toBe(false);
    }
  });
});

describe('bench-app A/B directionality, signed metrics, and scenario baselines', () => {
  it('supports higher-is-better metrics in analyzePairedAb and mixed analyzePairedAbSuite', () => {
    const up = analyzePairedAb(
      'get_json_c6_rps',
      makeAbRuns([
        { base: 500, head: 650 },
        { base: 510, head: 665 },
        { base: 495, head: 640 },
        { base: 505, head: 655 },
      ]),
      0.95,
      { direction: 'higher', minEffect: { abs: 50, pct: 5 } },
    );
    expect(up.direction).toBe('higher');
    expect(up.signed).toBe(false);
    expect(up.ci!.low).toBeGreaterThan(0);
    expect(up.verdict).toBe('improved');
    expect(up.verdictReason).toContain('higher is better');

    const down = analyzePairedAb(
      'get_json_c6_rps',
      makeAbRuns([
        { base: 500, head: 350 },
        { base: 510, head: 355 },
        { base: 495, head: 345 },
        { base: 505, head: 350 },
      ]),
      0.95,
      { direction: 'higher', minEffect: { abs: 50, pct: 5 } },
    );
    expect(down.ci!.high).toBeLessThan(0);
    expect(down.verdict).toBe('regressed');
    expect(down.verdictReason).toContain('higher is better');

    // Mixed suite preserves directionality after Holm-Bonferroni adjustment.
    const suite = analyzePairedAbSuite(
      [
        {
          metric: 'get_json_c6_rps',
          direction: 'higher',
          runs: makeAbRuns([
            { base: 400, head: 600 },
            { base: 405, head: 610 },
            { base: 395, head: 595 },
            { base: 400, head: 605 },
          ]),
        },
        {
          metric: 'post_echo_c6_rps',
          direction: 'higher',
          runs: makeAbRuns([
            { base: 400, head: 250 },
            { base: 405, head: 255 },
            { base: 395, head: 245 },
            { base: 400, head: 248 },
          ]),
        },
        {
          metric: 'get_json_c6_p50_ms',
          runs: makeAbRuns([
            { base: 10, head: 6 },
            { base: 10.1, head: 6.1 },
            { base: 9.9, head: 5.9 },
            { base: 10, head: 6.05 },
          ]),
        },
        {
          metric: 'tiny_rps',
          direction: 'higher',
          runs: makeAbRuns(Array.from({ length: 4 }, () => ({ base: 1000, head: 1005 }))),
        },
      ],
      {
        minEffects: {
          get_json_c6_rps: { abs: 20, pct: 5 },
          post_echo_c6_rps: { abs: 20, pct: 5 },
          get_json_c6_p50_ms: { abs: 0.5, pct: 5 },
          tiny_rps: { abs: 20, pct: 5 },
        },
      },
    );
    const byName = new Map(suite.map((a) => [a.metric, a]));
    expect(byName.get('get_json_c6_rps')!.verdict).toBe('improved');
    expect(byName.get('post_echo_c6_rps')!.verdict).toBe('regressed');
    expect(byName.get('get_json_c6_p50_ms')!.direction).toBe('lower');
    expect(byName.get('get_json_c6_p50_ms')!.verdict).toBe('improved');
    expect(byName.get('tiny_rps')!.verdictLabel).toBe('no conclusion (below minimum effect)');

    expect(() =>
      analyzePairedAb('x', makeAbRuns([{ base: 1, head: 2 }]), 0.95, {
        direction: 'sideways' as 'lower',
      }),
    ).toThrow(RangeError);
  });

  it('handles signed and non-positive/near-zero bases cleanly in A/B and deriveAbNoiseFloor', () => {
    // Near-zero positive and negative bases on a signed metric never emit pct.
    const driftWorse = analyzePairedAb(
      'edit_drift_ms',
      makeAbRuns([
        { base: 0.2, head: 40.2 },
        { base: -10, head: 31 },
        { base: 0, head: 39 },
        { base: -5, head: 35 },
      ]),
      0.95,
      { signed: true, minEffect: { abs: 15, pct: 0 } },
    );
    expect(driftWorse.signed).toBe(true);
    expect(driftWorse.pairs.every((p) => p.pct === null)).toBe(true);
    expect(driftWorse.medianPct).toBeNull();
    expect(driftWorse.meetsMinEffect).toBe(true);
    expect(driftWorse.verdict).toBe('regressed');

    const driftBelowMin = analyzePairedAb(
      'edit_drift_ms',
      makeAbRuns(Array.from({ length: 4 }, () => ({ base: -2, head: -7 }))),
      0.95,
      { signed: true, minEffect: { abs: 15, pct: 0 } },
    );
    expect(driftBelowMin.verdictLabel).toBe('no conclusion (below minimum effect)');
    expect(driftBelowMin.verdictReason).toBe(
      'below minimum effect (requires |median| and |mean| >= 15)',
    );

    const growthBetter = analyzePairedAb(
      'pss_growth_bytes',
      makeAbRuns([
        { base: 50, head: -10 },
        { base: 48, head: -12 },
        { base: 52, head: -8 },
        { base: 50, head: -11 },
      ]),
      0.95,
      { signed: true, minEffect: { abs: 10, pct: 0 } },
    );
    expect(growthBetter.verdict).toBe('improved');

    // Unsigned metric with a non-positive base omits pct on those pairs instead of inverting sign,
    // and deriveAbNoiseFloor sets pct=0 so a single tiny positive base cannot explode the floor.
    const mixedUnsigned = analyzePairedAb(
      'weird_metric',
      makeAbRuns([
        { base: -10, head: 10 },
        { base: 0, head: 5 },
        { base: 0.01, head: 10.01 },
        { base: -2, head: -7 },
      ]),
    );
    expect(mixedUnsigned.pairs[0]!.pct).toBeNull();
    expect(mixedUnsigned.pairs[1]!.pct).toBeNull();
    expect(mixedUnsigned.pairs[2]!.pct).toBeCloseTo(100_000, 3);

    const kib = 1024;
    const mib = 1024 * 1024;
    const aa = analyzePairedAbSuite(
      [
        {
          metric: 'pss_growth_bytes',
          signed: true,
          runs: makeAbRuns([
            { base: -5 * mib, head: -2.5 * mib },
            { base: 1 * mib, head: -1.5 * mib },
            { base: 0, head: 1 * mib },
            { base: 2 * mib, head: 1 * mib },
          ]),
        },
        {
          metric: 'pss_slope_bytes_per_edit',
          signed: true,
          runs: makeAbRuns([
            { base: 100 * kib, head: 110.2 * kib },
            { base: -20 * kib, head: -30.2 * kib },
            { base: 50 * kib, head: 55 * kib },
            { base: 50 * kib, head: 45 * kib },
          ]),
        },
        {
          metric: 'pss_slope_bytes_per_round',
          signed: true,
          runs: makeAbRuns([
            { base: 0, head: 256.4 * kib },
            { base: 10 * kib, head: -246.4 * kib },
            { base: 0, head: 100 * kib },
            { base: 0, head: -100 * kib },
          ]),
        },
        {
          metric: 'get_json_c1_p50_ms',
          runs: makeAbRuns([
            { base: 2.0, head: 2.12 },
            { base: 2.0, head: 1.88 },
            { base: 2.0, head: 2.15 },
            { base: 2.0, head: 1.85 },
          ]),
        },
        {
          metric: 'zero_step_ms',
          runs: makeAbRuns(Array.from({ length: 4 }, () => ({ base: 5, head: 5 }))),
        },
        {
          metric: 'quarter_step_ms',
          runs: makeAbRuns([
            { base: 10, head: 10.2 },
            { base: 10, head: 9.8 },
            { base: 10, head: 10.2 },
            { base: 10, head: 9.8 },
          ]),
        },
      ],
      { minEffects: {} },
    );
    const floors = deriveAbNoiseFloor([...aa, mixedUnsigned], {
      absStepByMetric: {
        ...FASTIFY_NOISE_FLOOR_ABS_STEPS,
        zero_step_ms: 0.1,
        quarter_step_ms: 0.25,
      },
    });
    const fByName = new Map(floors.map((f) => [f.metric, f]));
    // |diffs| = [1, 1, 2.5, 2.5] MiB -> median 1.75 -> ceil 2 MiB; signed -> pct 0.
    expect(fByName.get('pss_growth_bytes')!.minEffect).toEqual({ abs: 2 * mib, pct: 0 });
    // |diffs| = [5, 5, 10.2, 10.2] KiB -> median 7.6 -> ceil 8 KiB; signed -> pct 0.
    expect(fByName.get('pss_slope_bytes_per_edit')!.minEffect).toEqual({ abs: 8 * kib, pct: 0 });
    // |diffs| = [100, 100, 256.4, 256.4] KiB -> median 178.2 -> ceil 179 KiB; signed -> pct 0.
    expect(fByName.get('pss_slope_bytes_per_round')!.minEffect).toEqual({ abs: 179 * kib, pct: 0 });
    // |diffs| = [0.12, 0.12, 0.15, 0.15] -> median 0.135 -> ceil to 0.1 = 0.2; pct 6.75 -> 6.8.
    expect(fByName.get('get_json_c1_p50_ms')!.minEffect).toEqual({ abs: 0.2, pct: 6.8 });
    // Zero diff produces +0, never -0.
    expect(Object.is(fByName.get('zero_step_ms')!.minEffect.abs, 0)).toBe(true);
    expect(fByName.get('quarter_step_ms')!.minEffect.abs).toBe(0.25);
    expect(fByName.get('weird_metric')!.minEffect.pct).toBe(0);

    expect(() =>
      deriveAbNoiseFloor([aa[3]!], { absStepByMetric: { get_json_c1_p50_ms: 0 } }),
    ).toThrow(RangeError);
  });

  it('rejects scenario, edit-count, and round-count baseline mismatches and supports fastify baselines', () => {
    const sample = { server_ready: makePhaseCounts({ scalars: { context_rewrite_parsed: 12 } }) };
    const astroBaseline = deriveCountsBaseline([sample, sample], FIXTURE_META, MEASURED_META);
    const wrongScenario = checkCountsTrialsAgainstBaseline(
      [
        { label: 'counts-1', counts: sample },
        { label: 'counts-2', counts: sample },
      ],
      astroBaseline,
      { actualLockSha256: FIXTURE_META.lockSha256, actualScenario: 'edit-session' },
    );
    expect(wrongScenario.ok).toBe(false);
    expect(wrongScenario.errors).toEqual([
      'Scenario mismatch: baseline=astro, actual=edit-session',
    ]);

    const editBaseline = deriveCountsBaseline(
      [sample, sample],
      { ...FIXTURE_META, scenario: 'edit-session', edits: 30 },
      MEASURED_META,
    );
    const wrongEdits = checkCountsTrialsAgainstBaseline(
      [
        { label: 'counts-1', counts: sample },
        { label: 'counts-2', counts: sample },
      ],
      editBaseline,
      {
        actualLockSha256: FIXTURE_META.lockSha256,
        actualScenario: 'edit-session',
        actualEdits: 12,
      },
    );
    expect(wrongEdits.ok).toBe(false);
    expect(wrongEdits.errors).toEqual(['Edit count mismatch: baseline=30, actual=12']);

    const churnBaseline = deriveCountsBaseline(
      [sample, sample],
      {
        name: 'fastify-http',
        lockSha256: 'c'.repeat(64),
        scenario: 'container-churn',
        rounds: 12,
        fastify: '5.12.9',
      },
      MEASURED_META,
    );
    const wrongRounds = checkCountsTrialsAgainstBaseline(
      [
        { label: 'counts-1', counts: sample },
        { label: 'counts-2', counts: sample },
      ],
      churnBaseline,
      {
        actualLockSha256: 'c'.repeat(64),
        actualScenario: 'container-churn',
        actualRounds: 6,
      },
    );
    expect(wrongRounds.ok).toBe(false);
    expect(wrongRounds.errors).toEqual(['Round count mismatch: baseline=12, actual=6']);

    const fastifyFixture: CountsBaselineFixture = {
      name: 'fastify-http',
      lockSha256: 'f'.repeat(64),
      scenario: 'fastify',
      fastify: '5.12.9',
    };
    const fastifyBaseline = deriveCountsBaseline([sample, sample], fastifyFixture, MEASURED_META);
    const improved = checkCountsAgainstBaseline(
      { server_ready: makePhaseCounts({ scalars: { context_rewrite_parsed: 5 } }) },
      fastifyBaseline,
      {
        actualLockSha256: fastifyFixture.lockSha256,
        actualScenario: 'fastify',
        tightenCommand:
          'bun run --cwd packages/node bench:app -- --scenario fastify --mode counts --trials 3 --write-baseline',
      },
    );
    expect(improved.ok).toBe(true);
    expect(improved.tightenHint).toContain('--scenario fastify');
  });
});

describe('bench-scenarios-lib pure helpers', () => {
  it('defines scenario registry and stays import-free for Node 24 + tsc', () => {
    expect(SCENARIO_NAMES).toEqual(['astro', 'fastify', 'edit-session', 'container-churn']);
    expect(isScenarioName('astro')).toBe(true);
    expect(isScenarioName('fastify')).toBe(true);
    expect(isScenarioName('edit-session')).toBe(true);
    expect(isScenarioName('container-churn')).toBe(true);
    expect(isScenarioName('unknown')).toBe(false);
    expect(SCENARIO_BASELINE_FILES).toEqual({
      astro: 'bench-app-baseline.json',
      fastify: 'bench-fastify-baseline.json',
      'edit-session': 'bench-edit-session-baseline.json',
      'container-churn': 'bench-container-churn-baseline.json',
    });
    const src = readFileSync(path.join(pkgRoot, 'benchmarks/bench-scenarios-lib.ts'), 'utf8');
    expect(/^\s*import\s/m.test(src)).toBe(false);
  });

  it('computes linear-interpolated percentiles and numerically stable OLS slopes', () => {
    const input = [40, 10, 30, 20];
    expect(percentile(input, 0)).toBe(10);
    expect(percentile(input, 50)).toBe(median(input));
    expect(percentile(input, 100)).toBe(40);
    expect(input).toEqual([40, 10, 30, 20]); // not mutated
    expect(percentile([42], 99)).toBe(42);
    const seq = Array.from({ length: 101 }, (_, i) => i);
    expect(percentile(seq, 95)).toBe(95);
    expect(percentile(seq, 99)).toBe(99);
    expect(percentile([1, 2, 3, 4, 5], 25)).toBe(2);
    expect(percentile([0, 10], 95)).toBeCloseTo(9.5, 12);
    expect(() => percentile([], 50)).toThrow(RangeError);
    expect(() => percentile([1], -1)).toThrow(RangeError);
    expect(() => percentile([1], 101)).toThrow(RangeError);
    expect(() => percentile([1, Number.NaN], 50)).toThrow(RangeError);

    // Exact positive, negative, zero, and noisy OLS slopes with a 2 GiB offset.
    const offset = 2 * 1024 * 1024 * 1024;
    const pts = [5, 10, 15, 20, 25, 30].map((x) => ({ x, y: offset + 512 * 1024 * x }));
    expect(olsSlope(pts)).toBeCloseTo(512 * 1024, 6);
    expect(
      olsSlope([
        { x: 1, y: 100 },
        { x: 5, y: 60 },
        { x: 6, y: 50 },
      ]),
    ).toBeCloseTo(-10, 12);
    expect(
      olsSlope([
        { x: 5, y: offset },
        { x: 10, y: offset },
        { x: 15, y: offset },
      ]),
    ).toBe(0);
    // (1, 1), (2, 3), (3, 2), (4, 5): meanX=2.5, meanY=2.75, sxx=5, sxy=5.5 -> 1.1.
    expect(
      olsSlope([
        { x: 1, y: 1 },
        { x: 2, y: 3 },
        { x: 3, y: 2 },
        { x: 4, y: 5 },
      ]),
    ).toBeCloseTo(1.1, 12);
    expect(() => olsSlope([{ x: 1, y: 2 }])).toThrow(RangeError);
    expect(() =>
      olsSlope([
        { x: 5, y: 10 },
        { x: 5, y: 20 },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      olsSlope([
        { x: 1, y: 1 },
        { x: 2, y: Number.POSITIVE_INFINITY },
      ]),
    ).toThrow(RangeError);
  });

  it('builds fastify payloads, parses ready lines, summarizes load phases, and keeps A/B family non-redundant', () => {
    expect(isFastifyReadyLine('LISTENING http://127.0.0.1:3000\n', 3000)).toBe(true);
    expect(isFastifyReadyLine('LISTENING http://127.0.0.1:3001', 3000)).toBe(false);

    const body = buildFastifyEchoBody(7);
    const encoded = JSON.stringify(body);
    expect(encoded.length).toBeGreaterThanOrEqual(980);
    expect(encoded.length).toBeLessThanOrEqual(1080);
    expect(body.seq).toBe(7);
    expect(() => buildFastifyEchoBody(-1)).toThrow(RangeError);

    const spec = { ...FASTIFY_LOAD_PHASES[0]!, requests: 5 };
    const summary = summarizeHttpLoadPhase(spec, {
      totalMs: 250,
      latenciesMs: [10, 20, 30, 40, 100],
      bytesSent: 0,
      bytesReceived: 500,
    });
    expect(summary).toMatchObject({
      id: 'get_json_c1',
      requests: 5,
      totalMs: 250,
      rps: 20,
      minMs: 10,
      p50Ms: 30,
      p95Ms: 88,
      p99Ms: 97.6,
      maxMs: 100,
    });
    expect(() =>
      summarizeHttpLoadPhase(spec, {
        totalMs: 100,
        latenciesMs: [1, 2],
        bytesSent: 0,
        bytesReceived: 0,
      }),
    ).toThrow(/expected 5/);
    expect(() =>
      summarizeHttpLoadPhase(spec, {
        totalMs: 0,
        latenciesMs: [1, 2, 3, 4, 5],
        bytesSent: 0,
        bytesReceived: 0,
      }),
    ).toThrow(RangeError);

    // *_total_ms is reported in FASTIFY_METRICS but excluded from FASTIFY_AB_METRICS.
    expect(FASTIFY_METRICS.some((m) => m.id.endsWith('_total_ms'))).toBe(true);
    expect(FASTIFY_AB_METRICS.some((m) => m.id.endsWith('_total_ms'))).toBe(false);
    const rpsMetrics = FASTIFY_AB_METRICS.filter((m) => m.id.endsWith('_rps'));
    expect(rpsMetrics).toHaveLength(FASTIFY_LOAD_PHASES.length);
    expect(rpsMetrics.every((m) => m.direction === 'higher')).toBe(true);
    expect(FASTIFY_COUNT_PHASES.map((p) => p.id)).toEqual([
      'server_ready',
      'warmup',
      'get_json_c1',
      'get_json_c6',
      'post_echo_c6',
      'get_payload_c6',
    ]);
    expect(FASTIFY_COUNT_PHASES.length).toBeLessThan(BENCH_MAX_EPOCH);
  });

  it('partitions edit sessions, builds deterministic Astro edits, and summarizes latency, memory, and count deltas', () => {
    expect(DEFAULT_EDIT_SESSION_EDITS).toBe(30);
    expect(MIN_EDIT_SESSION_EDITS).toBe(6);
    const p30 = partitionEditSession(30);
    expect(p30).toEqual({
      totalEdits: 30,
      warmupCount: 5,
      measuredCount: 25,
      earlyCount: 12,
      lateCount: 13,
      warmupEnd: 5,
      earlyEnd: 17,
      periodicCheckpointEdits: [10, 15, 20, 25],
    });
    expect(editPhaseForIndex(1, p30)).toBe('edits_warmup');
    expect(editPhaseForIndex(5, p30)).toBe('edits_warmup');
    expect(editPhaseForIndex(6, p30)).toBe('edits_early');
    expect(editPhaseForIndex(17, p30)).toBe('edits_early');
    expect(editPhaseForIndex(18, p30)).toBe('edits_late');
    expect(editPhaseForIndex(30, p30)).toBe('edits_late');
    expect(() => editPhaseForIndex(0, p30)).toThrow(RangeError);
    expect(() => editPhaseForIndex(31, p30)).toThrow(RangeError);

    const p6 = partitionEditSession(6);
    expect(p6).toMatchObject({
      warmupCount: 1,
      earlyCount: 2,
      lateCount: 3,
      periodicCheckpointEdits: [5],
    });
    expect(partitionEditSession(12).periodicCheckpointEdits).toEqual([5, 10]);
    expect(() => partitionEditSession(5)).toThrow(RangeError);
    expect(() => partitionEditSession(10.5)).toThrow(RangeError);

    const countPhases = buildEditSessionCountPhases(p30);
    expect(countPhases.map((p) => p.id)).toEqual([
      'server_ready',
      'first_page',
      'edits_warmup',
      'edits_early',
      'edits_late',
    ]);
    expect(countPhases.length).toBeLessThan(BENCH_MAX_EPOCH);

    const edit4 = buildEditIndexAstro(4);
    expect(edit4.heading).toBe('Edit 4');
    expect(edit4.expectedTotal).toBe(95); // (1+2+3+4+5)*4 + 35
    expect(edit4.source).toContain('<h1>Edit 4</h1>');
    expect(edit4.source).toBe(buildEditIndexAstro(4).source);
    expect(() => buildEditIndexAstro(0)).toThrow(RangeError);

    const edits: EditRecord[] = [
      { editIndex: 1, phase: 'edits_warmup', editMs: 900, readyForNextMs: 950, reloaded: true },
      { editIndex: 2, phase: 'edits_early', editMs: 200, readyForNextMs: 240, reloaded: true },
      { editIndex: 3, phase: 'edits_early', editMs: 300, readyForNextMs: 340, reloaded: true },
      { editIndex: 4, phase: 'edits_late', editMs: 100, readyForNextMs: 130, reloaded: true },
      { editIndex: 5, phase: 'edits_late', editMs: 150, readyForNextMs: 180, reloaded: true },
      { editIndex: 6, phase: 'edits_late', editMs: 250, readyForNextMs: 280, reloaded: true },
    ];
    const lat = summarizeEditSessionLatencies(edits, p6);
    expect(lat.warmupMedianMs).toBe(900);
    expect(lat.editEarlyMedianMs).toBe(250);
    expect(lat.editLateMedianMs).toBe(150);
    expect(lat.editDriftMs).toBe(-100);
    expect(lat.editP50Ms).toBe(200);
    expect(lat.editTotalMs).toBe(1000);
    expect(lat.allEditsTotalMs).toBe(1900);
    expect(lat.postWarmupReadyTotalMs).toBe(1170);
    expect(() => summarizeEditSessionLatencies(edits.slice(1), p6)).toThrow(/Expected 6/);

    // Memory curve: slope uses only includeInSlope checkpoints; growth uses settled - warmup.
    const mib = 1024 * 1024;
    const mkCp = (
      label: string,
      editIndex: number,
      includeInSlope: boolean,
      totalMiB: number,
      renMiB: number | null,
    ): PssCheckpoint => ({
      label,
      editIndex,
      includeInSlope,
      totalPssBytes: totalMiB * mib,
      rendererPssBytes: renMiB === null ? null : renMiB * mib,
      rendererProcesses: renMiB === null ? null : 2,
      swapPssBytes: 0,
      rssBytes: totalMiB * mib,
      processCount: 5,
      elapsedMs: editIndex * 1000,
    });
    const curve = summarizeEditMemoryCurve([
      mkCp('after_first_page', 0, false, 500, 400),
      mkCp('after_warmup', 5, true, 1000, 800),
      mkCp('after_edit_10', 10, true, 1010, 805),
      mkCp('after_edits', 15, true, 1020, 810),
      mkCp('settled', 15, false, 990, 795),
    ]);
    expect(curve.pssAfterFirstPageBytes).toBe(500 * mib);
    expect(curve.pssGrowthBytes).toBe(-10 * mib);
    expect(curve.pssSlopeBytesPerEdit).toBe(2 * mib);
    expect(curve.rendererGrowthBytes).toBe(-5 * mib);
    expect(curve.rendererSlopeBytesPerEdit).toBe(1 * mib);
    expect(curve.slopePoints).toBe(3);

    const nodeCurve = summarizeEditMemoryCurve([
      mkCp('after_warmup', 5, true, 200, null),
      mkCp('after_edits', 15, true, 210, null),
      mkCp('settled', 15, false, 205, null),
    ]);
    expect(nodeCurve.rendererGrowthBytes).toBeNull();
    expect(nodeCurve.rendererSlopeBytesPerEdit).toBeNull();
    expect(nodeCurve.pssGrowthBytes).toBe(5 * mib);
    expect(summarizeEditMemoryCurve([]).pssSlopeBytesPerEdit).toBeNull();

    // Early (12) vs late (13) per-edit count delta normalizes unequal window sizes.
    const delta = computeEditCountsDelta(
      makePhaseCounts({
        scalars: { context_rewrite_parsed: 12 * 28 },
        syscalls: { 'fs.statSync': 12 * 10, 'fs.readFileSync': 12 * 5 },
        distinctPaths: { 'fs.statSync': 8 },
      }),
      makePhaseCounts({
        scalars: { context_rewrite_parsed: 13 * 28 },
        syscalls: { 'fs.statSync': 13 * 12, 'fs.readFileSync': 13 * 5 },
        distinctPaths: { 'fs.statSync': 10 },
      }),
      12,
      13,
    );
    const byMetric = new Map(delta.perEdit.map((r) => [r.metric, r]));
    expect(byMetric.get('context_rewrite_parsed')!.deltaPerEdit).toBe(0);
    expect(byMetric.get('syscalls.fs.statSync')).toMatchObject({
      earlyPerEdit: 10,
      latePerEdit: 12,
      deltaPerEdit: 2,
      ratio: 1.2,
    });
    expect(byMetric.get('syscalls.total')!.deltaPerEdit).toBe(2);
    expect(delta.distinctPaths).toEqual([
      { op: 'fs.statSync', earlyDistinct: 8, lateDistinct: 10, delta: 2 },
    ]);

    // Signed metrics in EDIT_SESSION_AB_METRICS are explicitly flagged.
    const signedIds = EDIT_SESSION_AB_METRICS.filter((m) => m.signed).map((m) => m.id);
    expect(signedIds).toEqual(['edit_drift_ms', 'pss_growth_bytes', 'pss_slope_bytes_per_edit']);
  });

  it('partitions container-churn rounds and summarizes latency, memory curve, and count deltas', () => {
    expect(DEFAULT_CONTAINER_CHURN_ROUNDS).toBe(12);
    expect(MIN_CONTAINER_CHURN_ROUNDS).toBe(4);
    const p12 = partitionContainerChurn(12);
    expect(p12).toEqual({
      totalRounds: 12,
      midStart: 2,
      midEnd: 11,
      midCount: 10,
      postWarmupCount: 11,
      earlyCount: 5,
      lateCount: 6,
      earlyEnd: 6,
    });
    expect(churnPhaseForRound(1, p12)).toBe('round_1');
    expect(churnPhaseForRound(2, p12)).toBe('rounds_mid');
    expect(churnPhaseForRound(11, p12)).toBe('rounds_mid');
    expect(churnPhaseForRound(12, p12)).toBe('round_last');
    expect(() => churnPhaseForRound(0, p12)).toThrow(RangeError);
    expect(() => churnPhaseForRound(13, p12)).toThrow(RangeError);

    const p4 = partitionContainerChurn(4);
    expect(p4).toEqual({
      totalRounds: 4,
      midStart: 2,
      midEnd: 3,
      midCount: 2,
      postWarmupCount: 3,
      earlyCount: 1,
      lateCount: 2,
      earlyEnd: 2,
    });
    expect(() => partitionContainerChurn(3)).toThrow(RangeError);
    expect(() => partitionContainerChurn(5.5)).toThrow(RangeError);

    const phases = buildContainerChurnCountPhases(p12);
    expect(phases.map((p) => p.id)).toEqual(['round_1', 'rounds_mid', 'round_last']);
    expect(phases.length).toBeLessThan(BENCH_MAX_EPOCH);

    const rounds: ChurnRoundTimingRecord[] = [
      {
        roundIndex: 1,
        phase: 'round_1',
        bootMountMs: 400,
        serverReadyMs: 900,
        requestMs: 200,
        teardownMs: 100,
        roundMs: 1600,
      },
      {
        roundIndex: 2,
        phase: 'rounds_mid',
        bootMountMs: 200,
        serverReadyMs: 700,
        requestMs: 80,
        teardownMs: 20,
        roundMs: 1000,
      },
      {
        roundIndex: 3,
        phase: 'rounds_mid',
        bootMountMs: 210,
        serverReadyMs: 710,
        requestMs: 90,
        teardownMs: 30,
        roundMs: 1040,
      },
      {
        roundIndex: 4,
        phase: 'round_last',
        bootMountMs: 220,
        serverReadyMs: 740,
        requestMs: 100,
        teardownMs: 40,
        roundMs: 1100,
      },
    ];
    const lat = summarizeContainerChurnLatencies(rounds, p4);
    expect(lat.round1Ms).toBe(1600);
    expect(lat.roundEarlyMedianMs).toBe(1000);
    expect(lat.roundLateMedianMs).toBe(1070);
    expect(lat.roundDriftMs).toBe(70);
    expect(lat.roundP50Ms).toBe(1040);
    expect(lat.roundTotalMs).toBe(3140);
    expect(lat.allRoundsTotalMs).toBe(4740);
    expect(lat.teardownP50Ms).toBe(30);
    expect(() => summarizeContainerChurnLatencies(rounds.slice(1), p4)).toThrow(/Expected 4/);

    const mib = 1024 * 1024;
    const mkCp = (
      label: string,
      roundIndex: number,
      isRoundCheckpoint: boolean,
      totalMiB: number,
      renMiB: number,
      hostMiB: number | null = null,
    ): ChurnPssCheckpoint => ({
      label,
      roundIndex,
      isRoundCheckpoint,
      totalPssBytes: totalMiB * mib,
      rendererPssBytes: renMiB * mib,
      rendererProcesses: 2,
      hostRendererPssBytes: hostMiB === null ? null : hostMiB * mib,
      swapPssBytes: 0,
      rssBytes: totalMiB * mib,
      processCount: 5,
      elapsedMs: roundIndex * 1000,
    });
    // Round 1 starts at 200 MiB; rounds 2..4 are 220, 222, 224 (+2 MiB/round post-warmup).
    const postGc = mkCp('post_gc', 4, false, 205, 115, 82);
    const curve = summarizeContainerChurnMemoryCurve(
      [
        mkCp('baseline', 0, false, 150, 70, 50),
        mkCp('after_round_1', 1, true, 200, 110, 80),
        mkCp('after_round_2', 2, true, 220, 130, 84),
        mkCp('after_round_3', 3, true, 222, 131, 84.5),
        mkCp('after_round_4', 4, true, 224, 132, 85),
        mkCp('settled', 4, false, 218, 126, 84),
      ],
      4,
      postGc,
    );
    expect(curve.pssBaselineBytes).toBe(150 * mib);
    expect(curve.pssRoundGrowthBytes).toBe(24 * mib);
    expect(curve.pssGrowthBytes).toBe(18 * mib);
    expect(curve.pssSettledVsBaselineBytes).toBe(68 * mib);
    expect(curve.pssPostGcGrowthBytes).toBe(5 * mib);
    expect(curve.pssPostGcVsBaselineBytes).toBe(55 * mib);
    expect(curve.pssPostGcDeltaBytes).toBe(-13 * mib);
    expect(curve.pssSlopeBytesPerRound).toBe(2 * mib);
    expect(curve.pssSlopeMibPerRound).toBe(2);
    // Full (1..4): x=[1,2,3,4], y=[200,220,222,224] -> sxx=5, sxy=37 -> 7.4 MiB/round.
    expect(curve.pssSlopeFullMibPerRound).toBe(7.4);
    expect(curve.rendererSlopeBytesPerRound).toBe(1 * mib);
    expect(curve.rendererGrowthBytes).toBe(16 * mib);
    expect(curve.rendererPostGcGrowthBytes).toBe(5 * mib);
    expect(curve.hostRendererBaselineBytes).toBe(50 * mib);
    expect(curve.hostRendererAfterRound1Bytes).toBe(80 * mib);
    expect(curve.hostRendererAfterRoundNBytes).toBe(85 * mib);
    expect(curve.hostRendererSettledBytes).toBe(84 * mib);
    expect(curve.hostRendererPostGcBytes).toBe(82 * mib);
    expect(curve.hostRendererRoundGrowthBytes).toBe(5 * mib);
    expect(curve.hostRendererGrowthBytes).toBe(4 * mib);
    expect(curve.hostRendererPostGcGrowthBytes).toBe(2 * mib);
    expect(curve.hostRendererSlopeBytesPerRound).toBe(0.5 * mib);
    expect(curve.fullSlopePoints).toBe(4);
    expect(curve.postWarmupSlopePoints).toBe(3);
    const emptyCurve = summarizeContainerChurnMemoryCurve([], 4);
    expect(emptyCurve.pssSlopeBytesPerRound).toBeNull();
    expect(emptyCurve.hostRendererSlopeBytesPerRound).toBeNull();
    expect(emptyCurve.hostRendererGrowthBytes).toBeNull();

    const delta = computeChurnCountsDelta(
      makePhaseCounts({
        scalars: { context_rewrite_sources: 50, guest_processes_started: 1 },
        syscalls: { 'fs.statSync': 100 },
        distinctPaths: { 'fs.statSync': 40 },
      }),
      makePhaseCounts({
        scalars: { context_rewrite_sources: 500, guest_processes_started: 10 },
        syscalls: { 'fs.statSync': 1005 },
        distinctPaths: { 'fs.statSync': 40 },
      }),
      makePhaseCounts({
        scalars: { context_rewrite_sources: 50, guest_processes_started: 1 },
        syscalls: { 'fs.statSync': 102 },
        distinctPaths: { 'fs.statSync': 41 },
      }),
      10,
    );
    const byMetric = new Map(delta.perRound.map((r) => [r.metric, r]));
    expect(byMetric.get('context_rewrite_sources')).toMatchObject({
      round1: 50,
      midPerRound: 50,
      roundLast: 50,
      deltaMidVsFirst: 0,
      deltaLastVsFirst: 0,
      ratioLastVsFirst: 1,
    });
    expect(byMetric.get('syscalls.fs.statSync')).toMatchObject({
      round1: 100,
      midPerRound: 100.5,
      roundLast: 102,
      deltaMidVsFirst: 0.5,
      deltaLastVsFirst: 2,
      ratioLastVsFirst: 1.02,
    });
    expect(delta.distinctPaths).toEqual([
      {
        op: 'fs.statSync',
        round1Distinct: 40,
        midDistinct: 40,
        roundLastDistinct: 41,
        deltaLastVsFirst: 1,
      },
    ]);
    expect(() =>
      computeChurnCountsDelta(makePhaseCounts(), makePhaseCounts(), makePhaseCounts(), 0),
    ).toThrow(RangeError);

    expect(CONTAINER_CHURN_AB_METRICS).toHaveLength(12);
    for (const id of [
      'pss_slope_full_bytes_per_round',
      'host_renderer_pss_after_round_1_bytes',
      'host_renderer_pss_settled_bytes',
      'host_renderer_pss_growth_bytes',
      'host_renderer_pss_post_gc_growth_bytes',
      'host_renderer_pss_slope_bytes_per_round',
      'retained_active_preview_sws',
      'retained_redundant_preview_sws',
      'stopped_redundant_preview_sws',
    ]) {
      expect(CONTAINER_CHURN_METRICS.some((m) => m.id === id && !m.abGated)).toBe(true);
    }
    expect(CONTAINER_CHURN_AB_METRICS.filter((m) => m.signed).map((m) => m.id)).toEqual([
      'round_drift_ms',
      'pss_round_growth_bytes',
      'pss_growth_bytes',
      'pss_slope_bytes_per_round',
    ]);
  });

  it('classifies preview Service Workers so only deleted redundant 0-client versions are stoppable', () => {
    const previewUrl = 'http://c1-3000.localhost:4791/__inbrowser_preview_sw.js';
    const rootUrl = 'http://localhost:4790/engine/sw.js';
    const res = classifyPreviewServiceWorkers(
      [
        { registrationId: 'r-root', isDeleted: false },
        { registrationId: 'r-del-run', isDeleted: true },
        { registrationId: 'r-del-stop', isDeleted: true },
        { registrationId: 'r-del-client', isDeleted: true },
        { registrationId: 'r-del-act', isDeleted: true },
        { registrationId: 'r-live', isDeleted: false },
        { registrationId: 'r-live-stopped', isDeleted: false },
      ],
      [
        {
          versionId: 'v-root',
          registrationId: 'r-root',
          scriptURL: rootUrl,
          status: 'activated',
          runningStatus: 'running',
          controlledClients: ['host'],
        },
        {
          versionId: 'v-del-run',
          registrationId: 'r-del-run',
          scriptURL: previewUrl,
          status: 'redundant',
          runningStatus: 'running',
          controlledClients: [],
        },
        {
          versionId: 'v-del-stop',
          registrationId: 'r-del-stop',
          scriptURL: previewUrl,
          status: 'redundant',
          runningStatus: 'stopped',
          controlledClients: [],
        },
        {
          versionId: 'v-del-client',
          registrationId: 'r-del-client',
          scriptURL: previewUrl,
          status: 'redundant',
          runningStatus: 'running',
          controlledClients: ['frame-1'],
        },
        {
          versionId: 'v-del-act',
          registrationId: 'r-del-act',
          scriptURL: previewUrl,
          status: 'activated',
          runningStatus: 'running',
          controlledClients: [],
        },
        {
          versionId: 'v-live',
          registrationId: 'r-live',
          scriptURL: previewUrl,
          status: 'redundant',
          runningStatus: 'running',
          controlledClients: [],
        },
        {
          versionId: 'v-live-stopped',
          registrationId: 'r-live-stopped',
          scriptURL: previewUrl,
          status: 'activated',
          runningStatus: 'stopped',
          controlledClients: [],
        },
        {
          versionId: 'v-missing-reg',
          registrationId: 'r-missing',
          scriptURL: previewUrl,
          status: 'redundant',
          runningStatus: 'running',
          controlledClients: [],
        },
      ],
    );
    expect(res).toEqual({
      activeVersionIds: ['v-del-act', 'v-del-client', 'v-live', 'v-live-stopped', 'v-missing-reg'],
      activeRegistrationIds: ['r-live', 'r-live-stopped', 'r-missing'],
      activeCount: 5,
      redundantRunningVersionIds: ['v-del-run'],
      redundantStoppedCount: 1,
      rootRunningCount: 1,
    });
  });

  it('defines measured minimum effects for every gated fastify, edit-session, and container-churn A/B metric', () => {
    expect(Object.keys(FASTIFY_AB_MIN_EFFECTS).sort()).toEqual(
      FASTIFY_AB_METRICS.map((m) => m.id).sort(),
    );
    for (const def of FASTIFY_AB_METRICS) {
      const eff = FASTIFY_AB_MIN_EFFECTS[def.id]!;
      expect(eff.abs).toBeGreaterThan(0);
      expect(eff.pct).toBeGreaterThan(0);
    }

    expect(Object.keys(EDIT_SESSION_AB_MIN_EFFECTS).sort()).toEqual(
      EDIT_SESSION_AB_METRICS.map((m) => m.id).sort(),
    );
    for (const def of EDIT_SESSION_AB_METRICS) {
      const eff = EDIT_SESSION_AB_MIN_EFFECTS[def.id]!;
      expect(eff.abs).toBeGreaterThan(0);
      if (def.signed) expect(eff.pct).toBe(0);
      else expect(eff.pct).toBeGreaterThan(0);
    }

    expect(CONTAINER_CHURN_NOISE_FLOOR_ABS_STEPS).toEqual({ teardown_p50_ms: 0.1 });
    expect(Object.keys(CONTAINER_CHURN_AB_MIN_EFFECTS).sort()).toEqual(
      CONTAINER_CHURN_AB_METRICS.map((m) => m.id).sort(),
    );
    for (const def of CONTAINER_CHURN_AB_METRICS) {
      const eff = CONTAINER_CHURN_AB_MIN_EFFECTS[def.id]!;
      expect(eff.abs).toBeGreaterThan(0);
      if (def.signed) expect(eff.pct).toBe(0);
      else expect(eff.pct).toBeGreaterThan(0);
    }
  });
});

describe('bench-app CPU calibration, load cooldown, and exit-code gating', () => {
  it('runs deterministic LCG CPU calibration and evaluates thresholds and drift', () => {
    expect(DEFAULT_CPU_CAL_ITERATIONS).toBe(200_000_000);
    expect(EXPECTED_CPU_CAL_SINK).toBe(-1393913343);
    expect(HOST_UNHEALTHY_EXIT_CODE).toBe(3);

    const ticks = [100, 112.345];
    let idx = 0;
    const one = runCpuCalibration({ iterations: 1, now: () => ticks[idx++]! });
    expect(one).toEqual({ ms: 12.35, sink: 1015568748, iterations: 1 });

    const a = runCpuCalibration({ iterations: 1000 });
    const b = runCpuCalibration({ iterations: 1000 });
    expect(a.sink).toBe(b.sink);
    expect(a.iterations).toBe(1000);
    expect(a.ms).toBeGreaterThanOrEqual(0);
    expect(() => runCpuCalibration({ iterations: 0 })).toThrow(RangeError);
    expect(() => runCpuCalibration({ iterations: -5 })).toThrow(RangeError);
    expect(() => runCpuCalibration({ iterations: 1.5 })).toThrow(RangeError);

    // Exact boundary values do not trigger warnings.
    const clean = evaluateCpuCalibration({
      before: { ms: 1000, sink: 1, iterations: 1000 },
      after: { ms: 1100, sink: 1, iterations: 1000 },
      maxCalMs: 1100,
      maxDriftPct: 10,
    });
    expect(clean.drift_pct).toBe(10);
    expect(clean.abs_drift_pct).toBe(10);
    expect(clean.before_slow).toBe(false);
    expect(clean.after_slow).toBe(false);
    expect(clean.drift_exceeded).toBe(false);
    expect(clean.warnings).toEqual([]);

    // Pre-run slow (warn-only vs skipped) and negative post-run drift.
    const preWarn = evaluateCpuCalibration({
      before: { ms: 2000, sink: 1, iterations: 1000 },
      after: null,
      maxCalMs: 1500,
      skipped: false,
    });
    expect(preWarn.before_slow).toBe(true);
    expect(preWarn.drift_pct).toBeNull();
    expect(preWarn.warnings[0]).toContain('continuing (no runs dropped)');

    const preSkip = evaluateCpuCalibration({
      before: { ms: 2000, sink: 1, iterations: 1000 },
      after: null,
      maxCalMs: 1500,
      skipped: true,
    });
    expect(preSkip.skipped).toBe(true);
    expect(preSkip.warnings[0]).toContain('skipping before browser launch');

    const drifted = evaluateCpuCalibration({
      before: { ms: 2000, sink: 1, iterations: 1000 },
      after: { ms: 1600, sink: 1, iterations: 1000 },
      maxCalMs: 1500,
      maxDriftPct: 10,
    });
    expect(drifted.before_slow).toBe(true);
    expect(drifted.after_slow).toBe(true);
    expect(drifted.drift_pct).toBe(-20);
    expect(drifted.abs_drift_pct).toBe(20);
    expect(drifted.drift_exceeded).toBe(true);
    expect(drifted.warnings).toHaveLength(3);

    expect(() =>
      evaluateCpuCalibration({
        before: { ms: 100, sink: 1, iterations: 10 },
        after: null,
        maxCalMs: 0,
      }),
    ).toThrow(RangeError);
    expect(() =>
      evaluateCpuCalibration({
        before: { ms: 100, sink: 1, iterations: 10 },
        after: null,
        maxDriftPct: -1,
      }),
    ).toThrow(RangeError);
  });

  it('waits for load cooldown deterministically with injected clock, sleep, and loadavg', async () => {
    expect(DEFAULT_COOLDOWN_TIMEOUT_S).toBe(120);
    expect(DEFAULT_COOLDOWN_POLL_MS).toBe(5000);

    // Already at or below target: zero sleeps.
    let clock = 1000;
    const sleeps1: number[] = [];
    const immediate = await waitForLoadCooldown(
      { label: 'pre-run', targetLoad: 2, timeoutMs: 30_000, pollIntervalMs: 5000 },
      {
        readLoad1: () => 2.0,
        now: () => clock,
        sleep: async (ms) => {
          sleeps1.push(ms);
          clock += ms;
        },
      },
    );
    expect(sleeps1).toEqual([]);
    expect(immediate).toEqual({
      label: 'pre-run',
      targetLoad: 2,
      timeoutMs: 30_000,
      initialLoad1: 2,
      finalLoad1: 2,
      waitedMs: 0,
      polls: 1,
      timedOut: false,
    });

    // Drops below target after two polls (2.004 is still strictly > 2.0 before rounding).
    clock = 0;
    const loads = [3.5, 2.004, 1.8];
    let li = 0;
    const sleeps2: number[] = [];
    const waits: number[] = [];
    const settled = await waitForLoadCooldown(
      {
        label: 'before-pair-2',
        targetLoad: 2,
        timeoutMs: 30_000,
        pollIntervalMs: 5000,
        onWait: (info) => waits.push(info.poll),
      },
      {
        readLoad1: () => loads[Math.min(li++, loads.length - 1)]!,
        now: () => clock,
        sleep: async (ms) => {
          sleeps2.push(ms);
          clock += ms;
        },
      },
    );
    expect(sleeps2).toEqual([5000, 5000]);
    expect(waits).toEqual([1, 2]);
    expect(settled).toMatchObject({
      initialLoad1: 3.5,
      finalLoad1: 1.8,
      waitedMs: 10_000,
      polls: 3,
      timedOut: false,
    });

    // Timeout clamps final sleep to remaining budget.
    clock = 0;
    const sleeps3: number[] = [];
    const timedOut = await waitForLoadCooldown(
      { label: 'before-pair-3', targetLoad: 2, timeoutMs: 12_000, pollIntervalMs: 5000 },
      {
        readLoad1: () => 4.2,
        now: () => clock,
        sleep: async (ms) => {
          sleeps3.push(ms);
          clock += ms;
        },
      },
    );
    expect(sleeps3).toEqual([5000, 5000, 2000]);
    expect(timedOut).toMatchObject({
      waitedMs: 12_000,
      polls: 4,
      timedOut: true,
    });

    // Zero timeout checks once without sleeping.
    const sleeps4: number[] = [];
    const zero = await waitForLoadCooldown(
      { label: 'zero', targetLoad: 2, timeoutMs: 0, pollIntervalMs: 5000 },
      {
        readLoad1: () => 5,
        now: () => 0,
        sleep: async (ms) => {
          sleeps4.push(ms);
        },
      },
    );
    expect(sleeps4).toEqual([]);
    expect(zero.timedOut).toBe(true);
    expect(zero.polls).toBe(1);

    const summary = summarizeLoadCooldown(2, 30, 5000, [immediate, settled, timedOut]);
    expect(summary).toMatchObject({
      target_load: 2,
      timeout_s: 30,
      poll_interval_ms: 5000,
      total_waited_ms: 22_000,
      timed_out_count: 1,
    });
    expect(summary.entries).toHaveLength(3);

    const noopDeps = { readLoad1: () => 0, now: () => 0, sleep: async () => {} };
    await expect(
      waitForLoadCooldown({ label: 'x', targetLoad: 0, timeoutMs: 1000 }, noopDeps),
    ).rejects.toThrow(RangeError);
    await expect(
      waitForLoadCooldown({ label: 'x', targetLoad: 1, timeoutMs: -1 }, noopDeps),
    ).rejects.toThrow(RangeError);
    await expect(
      waitForLoadCooldown(
        { label: 'x', targetLoad: 1, timeoutMs: 1000, pollIntervalMs: 0 },
        noopDeps,
      ),
    ).rejects.toThrow(RangeError);
  });

  it('resolves exit codes with precedence 1 > 2 > 3 > 0 and formats scenario/skipped summaries', () => {
    expect(
      resolveBenchExitCode({
        hasHarnessFailure: false,
        hasCountsRegression: false,
        hostUnhealthy: false,
        skipIfSlow: true,
      }),
    ).toBe(0);
    expect(
      resolveBenchExitCode({
        hasHarnessFailure: false,
        hasCountsRegression: false,
        hostUnhealthy: true,
        skipIfSlow: false,
      }),
    ).toBe(0);
    expect(
      resolveBenchExitCode({
        hasHarnessFailure: false,
        hasCountsRegression: false,
        hostUnhealthy: true,
        skipIfSlow: true,
      }),
    ).toBe(HOST_UNHEALTHY_EXIT_CODE);
    expect(
      resolveBenchExitCode({
        hasHarnessFailure: false,
        hasCountsRegression: true,
        hostUnhealthy: true,
        skipIfSlow: true,
      }),
    ).toBe(COUNTS_REGRESSION_EXIT_CODE);
    expect(
      resolveBenchExitCode({
        hasHarnessFailure: true,
        hasCountsRegression: true,
        hostUnhealthy: true,
        skipIfSlow: true,
      }),
    ).toBe(1);

    const skippedMd = formatCheckSummaryMarkdown(null, {
      scenario: 'fastify',
      skippedReason: 'Pre-run CPU calibration 2500.00 ms exceeded --max-cal-ms 1600.00 ms.',
    });
    expect(skippedMd).toContain('### bench:app work counts (fastify)');
    expect(skippedMd).toContain('Status: **SKIPPED (unhealthy host)**');

    const failedMd = formatCheckSummaryMarkdown(null, {
      scenario: 'fastify',
      skippedReason: 'cooldown timed out',
      failedTrials: [{ label: 'counts-1', error: 'boom' }],
    });
    expect(failedMd).toContain('Status: **FAIL (harness error)**');
  });
});
