import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  type AbRunSample,
  BENCH_COUNTERS_GLOBAL,
  type CountsBaselineFixture,
  INSTRUMENTED_MARKER,
  type PhaseCountsInput,
  type ProcReader,
  SCALAR_METRIC_NAMES,
  WORKAROUNDS,
  aggregateMedianCounts,
  analyzePairedAb,
  assertAstroTemplateDtsMounted,
  buildAbbaSchedule,
  checkCountsAgainstBaseline,
  classifyChromiumRole,
  collectDescendantPids,
  createPssAccumulator,
  defaultMaxLoad,
  deriveCountsBaseline,
  detectInstrumentedDist,
  evaluateLoadWarnings,
  formatCheckReport,
  isAstroReadyLine,
  isAstroTemplateDts,
  mean,
  median,
  parseProcStatPpid,
  parseSmapsRollup,
  parseViteDepsLine,
  sampleProcessTreePss,
  sampleStdDev,
  shouldSkipFixtureDir,
  shouldSkipFixtureFile,
  studentTCritical,
} from '../../benchmarks/bench-app-lib';
// @ts-expect-error plain .mjs script without type declarations
import { resolveBuildOptions } from '../../scripts/build.mjs';
import {
  BENCH_ESBUILD_BYTES_IN,
  BENCH_ESBUILD_BYTES_OUT,
  BENCH_ESBUILD_SOURCES,
  BENCH_ESBUILD_WORKERS_STARTED,
  BENCH_GUEST_PROCESSES_STARTED,
  BENCH_GUEST_THREADS_STARTED,
  BENCH_MAX_EPOCH,
  BENCH_MODULES_SERVED,
  BENCH_SYSCALL_OPS,
  createBenchCountersBuffer,
  createBenchCountersHandle,
  installBenchCounters,
  recordBenchCounter,
  recordBenchSyscall,
} from '../../src/bench-counters';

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
});

describe('bench-app baseline derivation and --check', () => {
  it('derives tolerances from measured run-to-run variation and rejects < 2 trials or overflow', () => {
    const t1 = {
      server_ready: makePhaseCounts({
        scalars: { esbuild_sources: 237, esbuild_workers_started: 3 },
        syscalls: { 'fs.statSync': 8000, 'fs.openSync': 10 },
        distinctPaths: { 'fs.statSync': 1200 },
      }),
    };
    const t2 = {
      server_ready: makePhaseCounts({
        scalars: { esbuild_sources: 237, esbuild_workers_started: 3 },
        syscalls: { 'fs.statSync': 8010, 'fs.openSync': 10 },
        distinctPaths: { 'fs.statSync': 1200 },
      }),
    };
    const t3 = {
      server_ready: makePhaseCounts({
        scalars: { esbuild_sources: 237, esbuild_workers_started: 3 },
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
    expect(baseline.phases.server_ready!.esbuild_sources).toEqual({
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
            scalars: { esbuild_sources: 100 },
            syscalls: { 'fs.statSync': 500, 'fs.lstatSync': 10 },
            distinctPaths: { 'fs.statSync': 200 },
          }),
          dep_bundling: makePhaseCounts({
            syscalls: { 'fs.lstatSync': 100 },
          }),
        },
        {
          server_ready: makePhaseCounts({
            scalars: { esbuild_sources: 100 },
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
          scalars: { esbuild_sources: 100 },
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
          scalars: { esbuild_sources: 0 },
          syscalls: { 'fs.statSync': 400 },
          distinctPaths: { 'fs.statSync': 200 },
        }),
      },
      baseline,
      { actualLockSha256: FIXTURE_META.lockSha256 },
    );
    expect(improved.ok).toBe(true);
    expect(improved.improvements.map((i) => i.metric).sort()).toEqual([
      'esbuild_sources',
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
          scalars: { esbuild_sources: 101 },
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
      'esbuild_sources',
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
        p: makePhaseCounts({ scalars: { esbuild_sources: 10 }, syscalls: { 'fs.statSync': 100 } }),
      },
      {
        p: makePhaseCounts({
          scalars: { esbuild_sources: 20 },
          syscalls: { 'fs.statSync': 300 },
          pathTableOverflow: 2,
        }),
      },
      {
        p: makePhaseCounts({ scalars: { esbuild_sources: 15 }, syscalls: { 'fs.statSync': 200 } }),
      },
    ]);
    expect(agg.p!.scalars.esbuild_sources).toBe(15);
    expect(agg.p!.syscalls['fs.statSync']).toBe(200);
    expect(agg.p!.pathTableOverflow).toBe(2);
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

  it('keeps astro/templates/**/*.d.ts, skips caches/.bin, and lists the two workarounds', () => {
    expect(WORKAROUNDS.map((w) => w.id)).toEqual([
      'process-set-source-maps-enabled',
      'astro-telemetry-disabled',
    ]);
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
    expect(BENCH_SYSCALL_OPS.length).toBeLessThanOrEqual(64);
    const buf = createBenchCountersBuffer(16);
    expect(installBenchCounters(buf)).toBe(true);
    const handle = createBenchCountersHandle(buf);

    // Idle epoch 0 does not consume path table slots.
    recordBenchSyscall('fs.statSync', ['/app/idle.js']);
    expect(handle.readMeta().pathTableUsed).toBe(0);

    const e1 = handle.advanceEpoch();
    recordBenchCounter(BENCH_ESBUILD_SOURCES, 2);
    recordBenchCounter(BENCH_ESBUILD_BYTES_IN, 500);
    recordBenchCounter(BENCH_ESBUILD_BYTES_OUT, 1500);
    recordBenchCounter(BENCH_ESBUILD_WORKERS_STARTED);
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
    expect(c1.scalars.esbuild_sources).toBe(2);
    expect(c1.scalars.esbuild_bytes_in).toBe(500);
    expect(c1.scalars.esbuild_bytes_out).toBe(1500);
    expect(c1.scalars.esbuild_workers_started).toBe(1);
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
      mod.recordBenchCounter(mod.BENCH_ESBUILD_WORKERS_STARTED, 1);
      mod.recordBenchCounter(mod.BENCH_ESBUILD_SOURCES, 3);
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
    expect(snap.scalars.esbuild_workers_started).toBe(1);
    expect(snap.scalars.esbuild_sources).toBe(3);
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
