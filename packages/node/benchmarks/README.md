# `@inbrowser/node` Benchmarks

## App-level benchmark (`bench:app`)

`bench:app` runs a real one-page Astro 7.4.2 / Vite 8.3.8 / Rolldown 1.2.19
development server in Chromium with `asyncContext: 'experimental'`, compares it
against ordinary Node v24.23.0 on the same installed `wasm32` packages, and
records deterministic work counts for CI (targeting issues #243, #244, and
#245). Pass `--scenario astro|fastify|edit-session|container-churn` (default
`astro`) to select the additional HTTP-load, long-editing-session, and
sequential-container-churn scenarios documented under
[Additional scenarios](#additional-scenarios) below.

### How to run

Build the production runtime first for timing, memory, or A/B runs. Never run a
build while a browser run is reading the same output directory, and keep the
machine quiet during timing runs.

```bash
# Work counts only (builds instrumented output into .dist-instrumented/, never dist/)
bun run --cwd packages/node bench:app -- --mode counts --check

# Re-measure and write the counts baseline (requires --trials >= 2), then format
bun run --cwd packages/node bench:app -- --mode counts --trials 5 --write-baseline
bun run format

# Production timings, peak PSS memory, and Node v24.23.0 reference
bun run --cwd packages/node build
bun run --cwd packages/node bench:app -- --mode timing --trials 3 --json-out /tmp/bench-app.json

# Both counts (instrumented) and timings/memory (production)
bun run --cwd packages/node bench:app -- --mode all

# Paired ABBA A/B comparison of two production builds (default --pairs 4 = 8 runs)
bun run --cwd packages/node bench:app -- --base-dist /path/to/base/dist --head-dist /path/to/head/dist --pairs 4
```

To build a standalone production output directory for A/B testing without
touching `dist/`, pass `--outdir` to `scripts/build.mjs`:

```bash
node packages/node/scripts/build.mjs --outdir /tmp/node-dist-head
```

### Fixture and workarounds

- Source lives in `fixtures/astro-one-page/` with exact pinned versions and a
  checked-in `package-lock.json` (`astro` 7.4.2, `vite` 8.3.8, `rolldown`
  1.2.19, `@rolldown/binding-wasm32-wasi` 1.2.19).
- Installed outside the repo (default
  `${XDG_CACHE_HOME:-~/.cache}/inbrowser-bench-app/astro-one-page-<sha>`,
  overridable via `--cache-dir` or `INBROWSER_BENCH_APP_CACHE_DIR`) using
  `npm ci --cpu=wasm32 --os=linux --ignore-scripts`.
- Mounted unmodified: no repacking, no `Response` shim, and all package files
  (including `.d.ts`, `.map`, and `.md`) are kept. Only symlink-only `.bin`
  folders, `.git`, `.env*`, the install marker, and cache folders (`.astro`,
  `node_modules/.vite`) are omitted. The bundler asserts every
  `node_modules/astro/templates/**/*.d.ts` file is mounted.
- One workaround remains (defined once in `WORKAROUNDS` in `bench-app-lib.ts`
  and printed in every report):
  1. `ASTRO_TELEMETRY_DISABLED=1` (tab and Node).
  (The previous tab-only `/app/__boot-astro.mjs` wrapper that deleted
  `process.setSourceMapsEnabled` was removed after `#255` made
  `process.setSourceMapsEnabled(true)` a no-op; both tab and Node now spawn
  `./node_modules/astro/bin/astro.mjs` directly.)
- Both tab and Node also run with `--ignore-lock` and `DEBUG=vite:deps` (to
  emit Vite's dependency-optimizer phase markers on stderr).

### Phases and cache semantics

| Phase | Meaning |
| --- | --- |
| `server_ready` | **First start (cold):** fresh browser context and `BrowserContainer`; `.astro` and `node_modules/.vite` cleared on both tab and Node. Spawn until the local URL is printed. |
| `first_page` | Navigate a preview page to `GET /` until `domcontentloaded` and `<h1>Hello from Astro</h1>` is visible. Work counts also include the `load`, `[vite] connected`, and dep-optimizer settle window before editing. |
| `dep_bundling` | **Overlapping sub-phase (not additive).** Timing is Vite's own `Dependencies bundled in <ms>` from `DEBUG=vite:deps`. Work counts capture all guest work during the wall-clock window from `deps_temp` `package.json` creation to `dependencies optimized`, so concurrent SSR work is included; marked informational in the baseline. |
| `edit_to_visible` | After `[vite] connected`, overwrite `src/pages/index.astro` until `<h1>Updated from Astro</h1>` is visible without a manual reload. |
| `second_start_ready` | **Second start (same page, warm app caches):** stop the first server, restore `index.astro`, keep `.astro` and `node_modules/.vite` on both sides, respawn in the same `BrowserContainer`/page (same directory on Node) until ready. |
| `second_start_page` | Navigate a fresh preview page to `GET /` on the second start until the initial `<h1>` is visible. |
| `reload_start_ready` | **Start after page reload (cold app caches, warm origin storage):** tear down the container, reload the host page in the same browser context (keeping IndexedDB/OPFS/CacheStorage), boot a new container, remount with `.astro` and `node_modules/.vite` absent, spawn until ready. Node has no page reload, so the ratio compares against Node's cold `server_ready`. |
| `reload_start_page` | Navigate a fresh preview page to `GET /` after the reload start. Ratio compares against Node's cold `first_page`. |
| `thread_start_1` | From a running guest process (`asyncContext: 'experimental'` in the tab), start 1 `worker_threads.Worker` running a sync script (no `async`, `await`, or `eval`) until it posts `ready`. |
| `thread_start_8` | Same as above, starting 8 sync workers concurrently until all 8 post `ready`. |

The Node v24.23.0 reference (via `NODE_ORACLE_BIN`, `--oracle`, or
`~/.local/node-v24.23.0/bin/node`) serves the same installed `wasm32` fixture
and is loaded by a separate Chromium page so `GET /` and HMR match the tab.
In `timing` and `all` modes, tab and Node trials are interleaved rather than
run back to back so monotonic load drift does not skew the tab/Node ratio:
equal trial counts alternate in `ABBA`-style pairs (for example `tab-1, node-1,
node-2, tab-2, tab-3, node-3`), and unequal counts space the smaller group
evenly across the run. The report prints the execution order and per-run load
averages in that order. Note that the local benchmark server sends
`Cache-Control: no-store` for runtime assets, so HTTP and V8 bytecode caching
are disabled across fetches.

### Work counts (instrumented build only)

Counters in `src/bench-counters.ts` are gated by the esbuild `define`
`__INBROWSER_BENCH_COUNTERS__` (`false` in production `dist/`, `true` only when
`scripts/build.mjs --instrument-counters` writes to a separate directory;
`scripts/build.mjs` refuses to target or overlap `dist/`). `bench:app` checks
both the `.inbrowser-instrumented.json` marker (including `countersVersion`,
currently `2` matching `BENCH_COUNTERS_VERSION`) and built JS chunks (plus a
runtime check) so timings/memory never come from an instrumented build, counts
never come from a production build, and stale `.dist-instrumented` outputs from
an older counter layout are rejected under `--skip-build`.

All counters live in a host-owned `SharedArrayBuffer` (`BigUint64Array`)
updated with `Atomics` before blocking or returning, so increments survive
`worker.terminate()` and `process.exit()` without relying on exit messages.
Each phase owns one or more 6-bit epochs (1..63; 0 is idle).

- `syscalls.total` and `syscalls.<op>`: every blocking kernel syscall via
  `Syscalls.call`, plus blocking host-page queries `host.pageMemory` and
  `host.processKill`. Unknown ops land in `syscalls.other` and fail `--check`.
- `distinct_paths.<op>`: distinct primary string path arguments (`args[0]` for
  `fs.*` and `wasi.validateMoved`, `args[1]` for `watch`; numeric fds skipped),
  recorded in a lock-free 262,144-slot open-addressed table keyed by
  `(epoch, op, 52-bit hash)`. Multi-epoch phases (such as `first_page` spanning
  `dep_bundling`) take the exact union of hashes. Any probe overflow or epoch
  overflow increments an overflow counter and fails `--check`.
- `context_rewrite_sources`: total sources entering `compileNativeAwait`
  (`src/context-native-await.ts`, called by `src/context-compiler.ts` for CJS,
  ESM, sync-ESM, `vm`, `eval`, and `Function` under
  `asyncContext: 'experimental'`).
- `context_rewrite_parsed`: sources that were not fast-skipped by
  `mayNeedContextRewrite` and were sent to `acorn.parse`. Fast-skipped sources
  equal `context_rewrite_sources - context_rewrite_parsed` (printed in the CLI
  summary as `skipped=`, intentionally derived rather than stored as a gated
  counter so improvements to the fast-skip scanner never look like a
  higher-count regression under `--check`).
- `context_rewrite_rewritten`: parsed sources that actually emitted AST rewrite
  edits or top-level await (`edits.length > 0 || rootFrame.hasAwait`; excludes
  ESM modules that only receive the `helper.m(id);` prologue). Thus
  `context_rewrite_parsed - context_rewrite_rewritten` counts fast-scanner
  false positives.
- `context_rewrite_bytes_in`, `context_rewrite_bytes_out`: UTF-8 byte lengths
  of input `source` sent to `acorn.parse` and output `source` returned for
  those parsed (non-skipped) sources, including any inline source maps and ESM
  module prologue/epilogue (matching `contextSourceBytes` and
  `contextOutputBytes`).
- `guest_processes_started`, `guest_threads_started`: `process.js` Workers
  created for guest processes vs `worker_threads` (excluding the internal
  `sync-wait-helper` Worker, which runs no guest code).
- `modules_served`: published ES module entries handed from the host to the
  Service Worker.

### Baseline and `--check`

`bench-app-baseline.json` stores per-phase, per-metric `value`, `tolerance`,
`min`, and `max` measured across multiple trials:

```text
value     = round(median(samples))
tolerance = ceil(max(max - value, value - min) * toleranceMultiplier)  # default 2
```

Metrics identical across every measured trial get `tolerance: 0`. `--check`
fails when a gated metric exceeds `value + tolerance`, a new syscall op appears
above 0, a required phase/metric is missing, the fixture lockfile hash differs,
or any overflow/`other` counter is non-zero. When a gated metric drops below
`value - tolerance`, `--check` passes and prints a `HINT` to tighten the
baseline.

#### Retries and `best-whole-phase` selection

Rolldown's WASI thread pool occasionally spawns one extra timing-dependent
`wasi-worker.mjs` thread in a page phase (adding +1 thread, extra
`context_rewrite_*` work, and extra syscalls). Instead of widening tolerances
to absorb an extra thread, `--check` retries on gated regressions up to
`--max-check-trials` total trials (default `3`; pass `--max-check-trials 1` to
disable retries), stopping early as soon as the check passes. Harness failures
and integrity errors (schema/lockfile mismatch, missing phase or metric,
counter overflow, or `syscalls.other > 0`) are never retried and never waived
by a later clean trial.

Across completed trials, `checkCountsTrialsAgainstBaseline` judges each phase
using **best whole phase** rather than a per-metric minimum:

- For each baseline phase, it selects the single observed trial with the fewest
  phase errors, then fewest gated regressions, then smallest normalized and raw
  excess above `value + tolerance`, breaking ties toward the earliest trial.
- **Why not per-metric minimum:** taking each metric's minimum independently
  can stitch together a synthetic phase that never ran and hide a real
  trade-off or alternating regression (for example, trial 1 regressing
  `fs.statSync` while trial 2 regresses `fs.readFileSync`). Best whole phase
  requires every metric in a phase to pass together in one real execution,
  while still allowing independent phases (such as `first_page` and
  `reload_start_page`) to recover if an extra thread hits different phases in
  different trials. (A shift of work across a boundary between two adjacent
  phases is not blocked by per-phase selection, so every trial's full results
  are always printed and saved in `report.check.trials`.)
- Every trial is reported, and any metric that regressed in an earlier trial
  before passing in the selected trial is marked `RETRY-OK` ("passed only on
  retry") with its per-trial values.

#### Exit codes and CI mode

- `0`: all trials succeeded and `--check` passed (including `PASS (on retry)`).
- `1`: harness failure (failed trial, crash, build/install error) or baseline /
  counter integrity error.
- `2` (`COUNTS_REGRESSION_EXIT_CODE`): all trials succeeded with no integrity
  errors, but gated regressions remained after exhausting `--max-check-trials`.
- `3` (`HOST_UNHEALTHY_EXIT_CODE`): `--skip-if-slow` was set and a host-health
  gate triggered (pre-run or post-run CPU calibration above `--max-cal-ms`,
  calibration drift above `--cal-drift-pct`, or a `--cooldown-load` timeout).
  Exit-code precedence is `1 > 2 > 3 > 0`, so harness failures and completed
  `--check` regressions are never masked.

Pass `--summary-out FILE` to append a Markdown summary of the check (used with
`$GITHUB_STEP_SUMMARY` in CI; includes the scenario name in the heading and
inserts a blank line when appending to a non-empty file). In
`.github/workflows/ci.yml`, `bench-app-counts` runs `astro` (building
`.dist-instrumented`) and then `fastify` (reusing `.dist-instrumented` via
`--skip-build`), uploading both `bench-app-counts.json` and
`bench-fastify-counts.json` as the `node-bench-app-counts` artifact. It does
not use job-level `continue-on-error` (which still leaves a failed check mark
on PRs). Instead, while the job-level `BENCH_APP_COUNTS_BLOCKING: 'false'` is
set, exit code `2` (verified against each JSON report) emits a `::warning`
annotation plus the job summary and exits `0`, while harness and integrity
errors still fail the job (and `PASS (on retry)` emits a `::notice`). Flipping
`BENCH_APP_COUNTS_BLOCKING` to `'true'` is the single-line change to make
regressions blocking for both scenarios.

### CPU calibration probe and load cooldown

Every `bench:app` invocation runs a deterministic pure-CPU LCG probe
(`200,000,000` iterations of `x = (x * 1664525 + 1013904223) | 0` from `x = 1`,
asserting `sink === -1393913343` so V8 cannot eliminate it) once before
launching any browser and once after all trials finish. This detects silent host
CPU throttling or VM slowdowns that do not show up in `os.loadavg()`. Results
are printed to stdout and stored in `report.cpu_calibration` (`iterations`,
`before: { ms, sink, iterations }`, `after`, signed `drift_pct`,
`abs_drift_pct`, thresholds, flags, and `warnings`).

All gating and cooldown flags are optional and off by default so existing
callers and CI stay non-breaking, and **no completed run is ever silently
dropped**:

- `--max-cal-ms N`: emit a warning when pre-run or post-run calibration exceeds
  `N` ms.
- `--cal-drift-pct N`: emit a warning when
  `|after - before| / before * 100 > N`.
- `--cooldown-load N`: poll `os.loadavg()[0]` every 5 s (matching Linux's
  load-average update cadence) until `load1 <= N` or the timeout expires. Runs
  once before pre-run calibration (`pre-run`), between trials in `counts` and
  `timing` modes (and between `counts` and `timing` in `all` mode), and between
  **pairs** in `ab` mode (not between the A and B arms of the same pair, so
  each pair stays contiguous). Wait times, poll counts, and timeouts are saved
  in `report.load_cooldown`.
- `--cooldown-timeout-s N`: maximum wait per cooldown in seconds (default `120`,
  `0` checks once without sleeping; requires `--cooldown-load`).
- `--skip-if-slow`: turn the thresholds above into a deterministic exit code
  `3` (`HOST_UNHEALTHY_EXIT_CODE`) for scheduled runners (requires at least one
  of `--max-cal-ms`, `--cal-drift-pct`, or `--cooldown-load`):
  - **Pre-run:** if `pre-run` cooldown times out or pre-run calibration exceeds
    `--max-cal-ms`, `bench:app` skips **before** starting servers or launching
    any browser, writes `report.skipped` (and `--json-out` / `--summary-out` if
    requested), and exits `3`.
  - **Mid-run:** if a between-trial or between-pair cooldown times out,
    `bench:app` stops launching remaining trials/pairs, keeps all already
    completed runs in the report, skips `--write-baseline`, runs the post-run
    calibration probe, records `report.skipped`, and exits `3` (unless a
    completed trial already had a harness/integrity error, which exits `1`).
  - **Post-run:** if post-run calibration exceeds `--max-cal-ms` or
    `|drift_pct|` exceeds `--cal-drift-pct`, all completed runs stay in the
    report and `bench:app` exits `3` (unless exit code `1` or `2` already
    applies).

### Peak memory (production build only)

On Linux, `bench:app` samples `/proc/<pid>/smaps_rollup` (default every 500 ms,
`--memory-interval-ms`, walking `/proc/<pid>/task/<tid>/children` when
available and reading `smaps_rollup` asynchronously off the runner event loop)
across every descendant PID of the launched Chromium browser process and sums
`Pss`. PSS counts private pages in full and divides shared pages by the number
of mapping processes, avoiding double-counting.

Every process in the tree is included in total PSS and grouped by `--type=`:

- `browser`: root Chromium process (no `--type=`).
- `renderer`: `--type=renderer` (host tab including kernel, guest process, and
  guest thread Workers; preview-origin tab or iframe; Service Worker
  renderers).
- `gpu`: `--type=gpu-process`.
- `utility`: `--type=utility` (for example network and storage services).
- `zygote`: `--type=zygote`.
- `crashpad`: `chrome_crashpad_handler` or `--type=crashpad-handler`.
- `other`: any other descendant process.

Permission errors (`EACCES`/`EPERM`) and transient exits (`ENOENT`/empty
rollup) are counted separately. Node reference PSS samples only the Node server
process tree, excluding the separate client browser.

### A/B mode (`--base-dist` / `--head-dist`)

Runs alternate in `ABBA` order (`AB`, `BA`, `AB`, `BA`, ...) with a fresh
Chromium process and fresh browser context per run so neither origin storage nor
memory leaks across arms. For each of the 10 timing phases and `peak_pss_bytes`
(11 metrics total), it reports per-pair differences (`head - base`, lower is
better), the median and mean difference, a two-sided 95% paired Student's t
confidence interval on the mean difference (`df = n - 1`), the raw two-sided
`p`, the Holm-Bonferroni-adjusted `p_holm`, and the per-metric minimum effect.

A metric is reported as `improved` (`ci.high < 0`) or `regressed`
(`ci.low > 0`) only when it passes every gate in order; otherwise `verdict` is
`no conclusion`:

1. **Minimum pairs:** at least `MIN_AB_PAIRS_FOR_VERDICT = 4` complete pairs.
   With 0 complete pairs it reports `no conclusion (no complete pairs)`; with
   1 to 3 complete pairs it refuses a verdict and reports
   `no conclusion (too few pairs)` (even when a 2- or 3-pair CI excludes zero,
   because tiny `df` can produce a narrow interval from two close noisy draws).
2. **Confidence interval:** the 95% paired-t CI must strictly exclude zero;
   otherwise `no conclusion (CI includes zero)`.
3. **Multiple-testing correction:** Holm-Bonferroni step-down adjustment across
   all `m` metrics in the suite with a computable `p` (`completePairs >= 2`,
   normally `m = 11`) must satisfy `p_holm < 0.05`; otherwise
   `no conclusion (not significant after Holm correction)`.
4. **Minimum effect:** both `|medianDiff|` and `|meanDiff|` must be at least
   `minEffect.abs`, and `|medianPct|` must be at least `minEffect.pct` (when
   available); otherwise `no conclusion (below minimum effect)`.

#### Measured A/A noise floor and minimum effects

`AB_MIN_EFFECTS` in `bench-app-lib.ts` is derived via `deriveAbNoiseFloor` from
a 6-pair (12-run, `ABBAABBAABBA`) same-`dist` A/A run on 2027-01-01 (commit
`0b6c8d2`, Chromium `145.0.7632.6`, runner Node `v24.16.0`, `linux-x64`, 24
CPUs, 1m load `2.16` to `4.48`, 0 load warnings, 12/12 runs OK). Every metric
had `verdict = no conclusion (95% CI includes zero)` (raw `p >= 0.2682`,
`p_holm = 1.0000`) even before applying the minimum-effect gate:

```text
abs = ceil(max(|medianDiff|, |meanDiff|, median(|diff|)))   # whole MiB for *_bytes
pct = ceil(max(|medianPct|, median(|pct|)) * 10) / 10
```

| Metric | Base median | `\|medianDiff\|` | `\|meanDiff\|` | `median(\|diff\|)` | `max(\|diff\|)` | `stdDev` | `minEffect` (`abs` & `pct`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `server_ready` | 6152.1 ms | 11.1 ms | 32.7 ms | 83.5 ms | 1370.1 ms | 791.4 ms | 84 ms & 1.4% |
| `first_page` | 8731.1 ms | 50.9 ms | 315.7 ms | 291.2 ms | 1728.6 ms | 816.4 ms | 316 ms & 3.2% |
| `dep_bundling` | 1358.6 ms | 10.1 ms | 217.3 ms | 43.0 ms | 1020.2 ms | 427.5 ms | 218 ms & 3.2% |
| `edit_to_visible` | 474.8 ms | 4.3 ms | 1.9 ms | 6.1 ms | 16.8 ms | 9.7 ms | 7 ms & 1.4% |
| `second_start_ready` | 5966.4 ms | 15.3 ms | 27.4 ms | 72.2 ms | 198.8 ms | 105.2 ms | 73 ms & 1.3% |
| `second_start_page` | 7890.8 ms | 19.4 ms | 132.1 ms | 363.6 ms | 791.2 ms | 519.2 ms | 364 ms & 4.7% |
| `reload_start_ready` | 6073.4 ms | 10.6 ms | 353.6 ms | 48.4 ms | 2120.4 ms | 866.8 ms | 354 ms & 0.8% |
| `reload_start_page` | 8692.2 ms | 104.2 ms | 92.8 ms | 131.1 ms | 372.2 ms | 193.8 ms | 132 ms & 1.6% |
| `thread_start_1` | 251.5 ms | 2.9 ms | 0.6 ms | 11.9 ms | 17.0 ms | 13.5 ms | 12 ms & 4.7% |
| `thread_start_8` | 426.6 ms | 12.7 ms | 11.2 ms | 20.5 ms | 51.4 ms | 26.5 ms | 21 ms & 4.8% |
| `peak_pss_bytes` | 1142.5 MiB | 1.8 MiB | 12.7 MiB | 13.5 MiB | 56.5 MiB | 30.3 MiB | 14 MiB & 1.3% |

Note that `AB_MIN_EFFECTS` reflects a quiet run on the machine above; after
large speedups or when running on noticeably different hardware, re-measure
with a same-`dist` `--pairs 6` A/A run and recompute via `deriveAbNoiseFloor`.

Each run records 1m/5m/15m load averages before and after. Runs above
`--max-load` (default `max(2, cpus * 0.25)`) or wide load swings emit warnings,
and no run is ever dropped silently: high-load runs remain in the calculation
and failed runs are listed as incomplete pairs with a non-zero exit code.

When booting a container, `bench:app` inspects the loaded `/engine/runtime.js`
module namespace and passes `contextCompilerWasmURL` only when
`CONTEXT_ESBUILD_WASM_VERSION` is exported. It resolves and serves
`esbuild-wasm/esbuild.wasm` (falling back to `packages/workspace/package.json`
if `packages/node` does not list it) only when at least one tested output
directory contains `context-compiler-worker.js`, so builds with and without the
esbuild context compiler can be run and A/B-compared directly.

## Additional scenarios

`--scenario` selects the workload and its default counts baseline (override with
`--baseline FILE`, or pass `[FILE]` directly to `--check` / `--write-baseline`).
Baselines record `fixture.scenario` (plus `fixture.edits` for `edit-session`
and `fixture.rounds` for `container-churn`) so `--check` rejects
cross-scenario, mismatched-edit-count, or mismatched-round-count comparisons.
`astro` and `fastify` run in `.github/workflows/ci.yml` (`bench-app-counts`);
`edit-session` and `container-churn` are not wired into CI yet.

| Scenario | Fixture | Default baseline | A/B family size |
| --- | --- | --- | ---: |
| `astro` (default) | `fixtures/astro-one-page/` | `bench-app-baseline.json` | 11 |
| `fastify` | `fixtures/fastify-http/` | `bench-fastify-baseline.json` | 18 |
| `edit-session` | `fixtures/astro-one-page/` | `bench-edit-session-baseline.json` | 13 |
| `container-churn` | `fixtures/fastify-http/` | `bench-container-churn-baseline.json` | 12 |

```bash
# Fastify HTTP server under load
bun run --cwd packages/node bench:app -- --scenario fastify --mode counts --check
bun run --cwd packages/node bench:app -- --scenario fastify --mode timing --trials 3 --json-out /tmp/bench-fastify.json
bun run --cwd packages/node bench:app -- --scenario fastify --base-dist /path/to/base/dist --head-dist /path/to/head/dist --pairs 6

# Long Astro editing session (default --edits 30, minimum 6)
bun run --cwd packages/node bench:app -- --scenario edit-session --mode counts --check
bun run --cwd packages/node bench:app -- --scenario edit-session --mode timing --trials 3 --json-out /tmp/bench-edit.json
bun run --cwd packages/node bench:app -- --scenario edit-session --edits 12 --mode timing --trials 1
bun run --cwd packages/node bench:app -- --scenario edit-session --base-dist /path/to/base/dist --head-dist /path/to/head/dist --pairs 4

# Sequential BrowserContainer churn in one host page (default --rounds 12, minimum 4, tab-only)
bun run --cwd packages/node bench:app -- --scenario container-churn --mode counts --check
bun run --cwd packages/node bench:app -- --scenario container-churn --mode timing --trials 3 --json-out /tmp/bench-churn.json
bun run --cwd packages/node bench:app -- --scenario container-churn --rounds 6 --mode timing --trials 1
bun run --cwd packages/node bench:app -- --scenario container-churn --base-dist /path/to/base/dist --head-dist /path/to/head/dist --pairs 4
```

### A/B directionality and signed metrics

`analyzePairedAb` and `analyzePairedAbSuite` accept two optional per-metric
flags (defaulting to `direction: 'lower'` and `signed: false`, so `astro` is
unchanged):

- `direction: 'higher'` (used for `*_rps`): `diff` remains `head - base`, so
  `ci.low > 0` is `improved` and `ci.high < 0` is `regressed`.
- `signed: true` (used for `edit_drift_ms`, `pss_growth_bytes`, and
  `pss_slope_bytes_per_edit`): omits relative percentage change (`pct = null`,
  `medianPct = null`) so zero-crossing or near-zero baselines never produce
  inverted or divergent percentages. Unsigned metrics also omit `pct` on any
  pair with `base <= 0`. `deriveAbNoiseFloor` sets `minEffect.pct = 0` for
  signed metrics (or whenever any pair has `base <= 0`), so the minimum-effect
  gate checks only `|medianDiff| >= abs` and `|meanDiff| >= abs`.

### HTTP server under load (`--scenario fastify`)

- **Fixture:** `fixtures/fastify-http/` pins `fastify` `5.12.9` with a
  checked-in `package-lock.json` and `server.mjs`, installed outside the repo
  into `${XDG_CACHE_HOME:-~/.cache}/inbrowser-bench-app/fastify-http-<sha>`
  with `npm ci --cpu=wasm32 --os=linux --ignore-scripts`. Runs unmodified with
  zero workarounds and `asyncContext: 'experimental'`.
- **Routes and correctness checks:** an `onRequest` hook runs
  `requestContext.run({ reqId }, done)` using `AsyncLocalStorage` and the
  `x-bench-req-id` header. Every handler awaits a microtask before reading the
  store, sets `cache-control: no-store` and `x-bench-req-id`, and the client
  fails the trial on any status, header, `reqId`, body, or byte-length mismatch:
  - `GET /`: minimal HTML page so the client executes same-origin `fetch()`.
  - `GET /json`: small JSON object (`200`, `{ ok, reqId, route, service, items }`).
  - `POST /echo`: ~1 KiB JSON body (1,019 bytes at `seq=0`) validated by a
    Fastify JSON schema (Ajv), returning `201` with `{ ok, reqId, echo }`.
  - `GET /payload`: deterministic 64 KiB (`65,536`-byte) ASCII payload
    (`application/octet-stream`), checking exact length and boundary bytes.
- **Phases (fixed counts for deterministic `--mode counts`):**
  - `server_ready`: spawn `node /app/server.mjs 3000` until
    `LISTENING http://127.0.0.1:3000`.
  - `warmup` (excluded from timings; informational in counts baseline): load
    `GET /`, verify one invalid `POST /echo` returns `400`, and send 18 requests
    per route at `c=6` (warming all 6 keep-alive sockets on Node).
  - `get_json_c1`: 500 requests, concurrency 1.
  - `get_json_c6`: 2,400 requests, concurrency 6.
  - `post_echo_c6`: 1,200 requests, concurrency 6 (~1 KiB body).
  - `get_payload_c6`: 900 requests, concurrency 6 (64 KiB response).
- **Metrics:** reports `server_ready`, per-phase `*_total_ms`, `*_rps` (higher
  is better), `*_p50_ms`, `*_p95_ms`, `*_p99_ms` (plus `minMs`/`maxMs` and byte
  counts in `timingMeta.loadPhases`), `peak_pss_bytes`, and point-in-time
  `pss_before_load_bytes` / `pss_after_load_bytes` (with renderer-only values on
  the tab). The A/B Holm family (`m = 18`) gates `server_ready`, `*_rps`,
  `*_p50_ms`, `*_p95_ms`, `*_p99_ms`, and `peak_pss_bytes`; `*_total_ms` is
  still printed and saved in `report.ab.additionalMetrics` (along with
  `*_max_ms` and before/after PSS) but excluded from Holm because it is
  strictly `N * 1000 / rps`.
- **Caveats:**
  - **Why `c=6`:** Chromium caps HTTP/1.1 connections at 6 per origin, so
    higher concurrency queues in Chromium's socket pool against Node while the
    tab's preview Service Worker intercepts `fetch()` without a TCP socket cap.
    (A quick Node loopback check at `c=6` vs `c=12` was flat at ~907 vs ~933
    req/s.)
  - **Client-perceived `fetch()`:** both sides drive load with same-origin
    Chromium `fetch(..., { cache: 'no-store' })` (both pages report
    `crossOriginIsolated === false`, matching timer resolution). This includes
    Chromium `fetch`/NetworkService and Playwright CDP overhead on Node and
    Service Worker + preview-relay overhead on the tab; it is not a raw
    `undici`/`autocannon` server-only benchmark.
  - **PSS accounting:** tab PSS covers the full Chromium process tree (including
    the preview client tab and Service Worker); Node PSS covers only the Node
    server tree. `pss_after_load_bytes` is sampled right after `get_payload_c6`
    without an idle or GC settle, so it includes uncollected transient buffers.
    It also includes Playwright's unconditional CDP `Network.enable` inspector
    cache: in a single-run check on `b4f0950` (Chromium `145.0.7632.6`, 5,054
    requests including `918 x 64 KiB` `application/octet-stream` `/payload`
    responses), total PSS right after `get_payload_c6` was `671.9 MiB` under
    Playwright (load `2.04`; preview client tab `172.5 MiB`, `144.2 MiB` after
    preview GC with `0.6 MiB` V8 used; `4/4` sampled `/payload` bodies
    retained) vs `562.8 MiB` without CDP (load `3.11`; preview client tab
    `81.3 MiB`, `-109.1 MiB` total / `-91.2 MiB` preview tab), dropping to
    `290.9 MiB` at `+35 s` idle without CDP.
  - **Work counts:** `server_ready` is 100% deterministic (0 tolerance across 3
    trials). `warmup` and the four load phases currently record all zeros
    because `src/bench-counters.ts` does not track preview HTTP/IPC messages.

#### Measured `fastify` A/A noise floor

`FASTIFY_AB_MIN_EFFECTS` in `bench-scenarios-lib.ts` is derived via
`deriveAbNoiseFloor` (with `FASTIFY_NOISE_FLOOR_ABS_STEPS`, rounding
`*_p{50,95,99}_ms` up to `0.1 ms` instead of `1 ms`) from a 6-pair (12-run,
`ABBAABBAABBA`) same-`dist` A/A run on 2027-01-01 (commit `0b6c8d2`, Chromium
`145.0.7632.6`, runner Node `v24.16.0`, `linux-x64`, 24 CPUs, 1m load `1.81` to
`5.20`, 0 load warnings, 12/12 runs OK). All 18 metrics reported
`no conclusion` before applying the minimum-effect gate (16 with 95% CI
including zero; `post_echo_c6_p50_ms` raw `p = 0.0369`, `p_holm = 0.6274`, and
`post_echo_c6_p99_ms` raw `p = 0.0196`, `p_holm = 0.3534`). Run #11 (pair 6
head, load `4.50 -> 4.98`) spiked on `server_ready` (`1412.4 ms` vs
`743.1-778.2 ms` on the other 11 runs) and was kept in the calculation, which
sets `server_ready` `minEffect.abs` to `101 ms` (vs `median(|diff|) = 8.2 ms`).

| Metric | Base median | `\|medianDiff\|` | `\|meanDiff\|` | `median(\|diff\|)` | `max(\|diff\|)` | `stdDev` | `minEffect` (`abs` & `pct`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `server_ready` | 768.0 ms | 2.2 ms | 100.5 ms | 8.2 ms | 639.5 ms | 264.4 ms | 101 ms & 1.1% |
| `get_json_c1_rps` | 287.6 req/s | 5.7 req/s | 11.2 req/s | 10.9 req/s | 48.7 req/s | 21.3 req/s | 12 req/s & 3.8% |
| `get_json_c1_p50_ms` | 3.35 ms | 0.05 ms | 0.07 ms | 0.10 ms | 0.30 ms | 0.16 ms | 0.1 ms & 3.0% |
| `get_json_c1_p95_ms` | 4.15 ms | 0.16 ms | 0.58 ms | 0.41 ms | 3.20 ms | 1.34 ms | 0.6 ms & 9.6% |
| `get_json_c1_p99_ms` | 6.00 ms | 0.41 ms | 0.32 ms | 0.85 ms | 1.70 ms | 1.15 ms | 0.9 ms & 14.8% |
| `get_json_c6_rps` | 818.0 req/s | 12.4 req/s | 1.8 req/s | 44.4 req/s | 90.0 req/s | 59.4 req/s | 45 req/s & 5.3% |
| `get_json_c6_p50_ms` | 6.80 ms | 0.10 ms | 0.02 ms | 0.40 ms | 0.80 ms | 0.55 ms | 0.4 ms & 6.3% |
| `get_json_c6_p95_ms` | 10.35 ms | 0.00 ms | 0.38 ms | 0.60 ms | 2.70 ms | 1.25 ms | 0.6 ms & 5.7% |
| `get_json_c6_p99_ms` | 21.45 ms | 0.34 ms | 0.25 ms | 0.74 ms | 2.00 ms | 1.16 ms | 0.8 ms & 3.6% |
| `post_echo_c6_rps` | 713.3 req/s | 20.0 req/s | 14.4 req/s | 22.1 req/s | 34.1 req/s | 21.4 req/s | 23 req/s & 3.1% |
| `post_echo_c6_p50_ms` | 7.60 ms | 0.30 ms | 0.25 ms | 0.30 ms | 0.50 ms | 0.22 ms | 0.3 ms & 4.0% |
| `post_echo_c6_p95_ms` | 13.06 ms | 0.56 ms | 0.03 ms | 1.70 ms | 3.10 ms | 2.00 ms | 1.7 ms & 12.8% |
| `post_echo_c6_p99_ms` | 27.40 ms | 1.39 ms | 1.70 ms | 1.39 ms | 3.99 ms | 1.23 ms | 1.7 ms & 5.2% |
| `get_payload_c6_rps` | 717.1 req/s | 27.6 req/s | 19.3 req/s | 46.5 req/s | 127.5 req/s | 75.3 req/s | 47 req/s & 6.6% |
| `get_payload_c6_p50_ms` | 7.65 ms | 0.35 ms | 0.10 ms | 0.45 ms | 0.80 ms | 0.61 ms | 0.5 ms & 5.9% |
| `get_payload_c6_p95_ms` | 12.71 ms | 0.35 ms | 0.59 ms | 0.65 ms | 5.61 ms | 2.83 ms | 0.7 ms & 5.0% |
| `get_payload_c6_p99_ms` | 19.00 ms | 0.56 ms | 1.72 ms | 1.85 ms | 12.49 ms | 5.62 ms | 1.9 ms & 9.8% |
| `peak_pss_bytes` | 633.2 MiB | 8.5 MiB | 7.2 MiB | 17.5 MiB | 26.6 MiB | 18.2 MiB | 18 MiB & 2.8% |

### Long editing session (`--scenario edit-session`)

- **Fixture:** reuses `fixtures/astro-one-page/` (same install cache and
  `WORKAROUNDS` as `astro`, no second install). On Node, `finally` always
  restores `src/pages/index.astro` to `<h1>Hello from Astro</h1>` and clears
  `.astro` and `node_modules/.vite`.
- **Edit loop:** boots Astro cold, loads `GET /`, waits for
  `<h1>Hello from Astro</h1>`, `load`, `[vite] connected`, and dep-bundling
  settle, then runs `N` sequential edits (default `30`, `--edits N`, min `6`).
  Each edit writes deterministic, timestamp-free source with a small frontmatter
  computation and `<h1>Edit k</h1>`, times write-to-exact-`<h1>`-visible,
  verifies the computed `data-total` attribute, and waits for `load` plus a
  `[vite] connected` event belonging to the current main-frame navigation
  (reset on `framenavigated` and `[vite] connecting`) before starting edit
  `k + 1`.
- **Counter phases (5 epochs, well below the 63-epoch cap):** `server_ready`,
  `first_page`, `edits_warmup` (`floor(N / 6)`, 5 at `N = 30`), `edits_early`
  (first half of the remainder, 12), and `edits_late` (second half, 13).
  `--mode counts` prints an early-vs-late per-edit delta check (saved in
  `report.counts.editDelta`) so `O(N)` syscall, module, or rewrite growth
  stands out; `distinct_paths` are set unions and are compared as raw window
  totals.
- **Metrics:** the A/B Holm family (`m = 13`) gates post-warmup edit latency
  (`edit_p50_ms`, `edit_p95_ms`, `edit_p99_ms`, `edit_early_median_ms`,
  `edit_late_median_ms`, signed `edit_drift_ms = late - early`, and
  `edit_total_ms` = sum of post-warmup edit-to-visible latencies) plus memory
  (`peak_pss_bytes`, `pss_after_warmup_bytes`, `pss_after_edits_bytes`,
  `pss_settled_bytes`, signed `pss_growth_bytes = settled - after_warmup`, and
  signed `pss_slope_bytes_per_edit`, the centered OLS slope across the
  post-warmup checkpoints `after_warmup`, every 5th edit, and `after_edits`).
  `server_ready`, `first_page`, `edit_max_ms`, and `pss_post_gc_bytes` are
  reported outside the Holm family, and the full per-edit array plus checkpoint
  curve (including `rendererPssBytes` on the tab) are saved in `timingMeta`.
- **Caveats:**
  - **PSS accounting and GC sawtooth:** checkpoint snapshots run outside edit
    latency timers (including a 2,000 ms idle settle before `settled`). Tab
    absolute PSS (whole Chromium tree) is not like-for-like with Node (server
    tree only); compare growth and slope for retention signals. Natural V8 GC
    cycles can drop PSS by ~100+ MiB between checkpoints, so `pss_growth_bytes`
    can be negative. Unlike `container-churn` and `fastify`, `edit-session` is
    not inflated by Playwright's `Network.enable` response-body cache: in a
    single-run check on `b4f0950` (load `2.10`), the `95.7 MiB` `/files.bin`
    was not retained and edit 1's preview HTML was evicted by subsequent
    reloads, while most of the `+169.0 MiB` `after_edit_5 -> settled` growth
    (`1210.8 -> 1379.8 MiB`) was uncollected preview-tab reload garbage
    (`78.2 -> 197.0 MiB`, dropping to `60.1 MiB` / `-136.9 MiB` after
    preview-page GC alone; total `1224.5 MiB` after host-page GC as well,
    host renderer `940.8 -> 956.1 MiB`, preview SW `32.1 -> 48.2 MiB`).
  - **Optional `post_gc` snapshot:** on the tab, after `settled` is recorded
    and the periodic PSS sampler is stopped (so neither `pss_settled_bytes` nor
    `peak_pss_bytes` is mutated), `bench:app` runs CDP
    `HeapProfiler.collectGarbage` via Playwright's `newCDPSession` on the host
    and preview **page targets only** (followed by a 200 ms pause and an
    unrecorded PSS snapshot). It does **not** trigger GC in dedicated
    kernel/guest Workers or Service Workers.

#### Measured `edit-session` A/A noise floor

`EDIT_SESSION_AB_MIN_EFFECTS` in `bench-scenarios-lib.ts` is derived via
`deriveAbNoiseFloor` (default 30 edits; `*_bytes` rounded up to whole MiB,
`*_bytes_per_edit` rounded up to whole KiB, signed metrics given `pct: 0`) from
a 4-pair (8-run, `ABBAABBA`) same-`dist` A/A run on 2027-01-01 (commit
`0b6c8d2`, Chromium `145.0.7632.6`, runner Node `v24.16.0`, `linux-x64`, 24
CPUs, 1m load `1.98` to `2.66`, 0 load warnings, 8/8 runs OK). All 13 metrics
reported `no conclusion (95% CI includes zero)` (raw `p >= 0.3576`,
`p_holm = 1.0000`) before applying the minimum-effect gate.

| Metric | Base median | `\|medianDiff\|` | `\|meanDiff\|` | `median(\|diff\|)` | `max(\|diff\|)` | `stdDev` | `minEffect` (`abs` & `pct`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `edit_p50_ms` | 226.0 ms | 9.5 ms | 7.9 ms | 16.4 ms | 29.5 ms | 19.8 ms | 17 ms & 7.6% |
| `edit_p95_ms` | 274.8 ms | 3.1 ms | 51.8 ms | 9.2 ms | 209.3 ms | 105.3 ms | 52 ms & 3.4% |
| `edit_p99_ms` | 286.1 ms | 18.2 ms | 101.2 ms | 19.7 ms | 380.2 ms | 186.7 ms | 102 ms & 7.1% |
| `edit_early_median_ms` | 225.5 ms | 4.7 ms | 7.2 ms | 26.1 ms | 51.8 ms | 36.6 ms | 27 ms & 11.4% |
| `edit_late_median_ms` | 212.9 ms | 3.8 ms | 3.0 ms | 12.7 ms | 34.2 ms | 22.2 ms | 13 ms & 6.3% |
| `edit_drift_ms` | -5.8 ms | 0.8 ms | 10.2 ms | 25.1 ms | 86.0 ms | 54.6 ms | 26 ms (abs only) |
| `edit_total_ms` | 5875.6 ms | 31.6 ms | 163.2 ms | 284.9 ms | 875.4 ms | 538.8 ms | 285 ms & 5.1% |
| `peak_pss_bytes` | 1389.4 MiB | 10.5 MiB | 13.0 MiB | 33.8 MiB | 80.2 MiB | 53.3 MiB | 34 MiB & 2.5% |
| `pss_after_warmup_bytes` | 1181.9 MiB | 5.0 MiB | 7.2 MiB | 10.9 MiB | 34.5 MiB | 20.7 MiB | 11 MiB & 1.0% |
| `pss_after_edits_bytes` | 1389.2 MiB | 10.4 MiB | 13.0 MiB | 33.6 MiB | 80.3 MiB | 53.2 MiB | 34 MiB & 2.5% |
| `pss_settled_bytes` | 1389.4 MiB | 25.4 MiB | 19.0 MiB | 51.6 MiB | 80.2 MiB | 58.7 MiB | 52 MiB & 3.8% |
| `pss_growth_bytes` | 194.2 MiB | 22.2 MiB | 11.9 MiB | 53.4 MiB | 64.1 MiB | 55.9 MiB | 54 MiB (abs only) |
| `pss_slope_bytes_per_edit` | 7606.4 KiB/edit | 860.6 KiB/edit | 240.6 KiB/edit | 1845.6 KiB/edit | 2680.1 KiB/edit | 2143.0 KiB/edit | 1846 KiB/edit (abs only) |

### Sequential container churn (`--scenario container-churn`)

- **Fixture choice (`fastify-http` over `astro-one-page`):** reuses
  `fixtures/fastify-http/` (Fastify `5.12.9`, 2,134 files / 8.4 MiB mounted,
  ~16 MiB on disk, zero workarounds, `asyncContext: 'experimental'`, same
  install cache as `fastify`). Each round exercises `BrowserContainer.boot`
  (kernel Worker + root SW), `container.mount`, `container.spawn` (guest
  `process.js` Worker, ESM/CJS loader, in-process native-await rewriting),
  `container.preview(3000)` (per-origin bridge `<iframe>` +
  `__inbrowser_preview_sw.js`), serving `GET /` and `GET /json` (verifying
  `AsyncLocalStorage` `reqId` across `await`) through an in-page preview
  `<iframe>`, and `container.teardown()` in ~1.05 s per round (~16 s per
  12-round trial) with deterministic work counts (0 tolerance across 3 trials). By contrast, `astro-one-page`
  (~127 MiB installed, ~15-20 s per cold start + first page) would take ~3-4
  minutes per 12-round trial and carries timing-dependent Rolldown WASI thread
  counts. Trade-off: `fastify-http` does not spawn `worker_threads` or compile
  WASI modules.
- **Single-page loop (tab-only):** runs `N` sequential `BrowserContainer`
  instances (default `12`, `--rounds N`, min `4`) inside **one** host page
  without reloading it (asserted via a random `window.__benchPageToken` set
  before round 1). There is no ordinary Node reference for `BrowserContainer`
  churn, so `--mode timing` runs tab trials directly.
- **Per-round lifecycle observations (outside round latency timers):**
  - Active handles before and after teardown: `page.workers().length` (both
    immediate and after a bounded 1,000 ms / 20 ms-poll drain so async CDP
    worker-close notifications are not misread as leaks),
    `context.serviceWorkers()` split into `rootServiceWorkers` and
    `previewServiceWorkers`, host-page `<iframe>` counts (total, bridge, and
    preview), `navigator.serviceWorker.getRegistrations().length`, and CDP
    `Target.getTargets` counts (workers, shared workers, service workers,
    iframes, pages).
  - `container.resources()` before teardown (while Fastify is live) and
    immediately after `container.teardown()` (recorded as
    `{ ok: false, closed: true, code: 'EPIPE', error: 'Container closed' }`
    because `teardown()` closes the kernel RPC channel and terminates the
    kernel Worker).
  - Note that `container.teardown()` is called directly after removing the
    preview `<iframe>` (with the guest Fastify server still running) so full
    live-process teardown is exercised; the harness clears its own process and
    container references on every round.
- **Counter phases (3 epochs, well below the 63-epoch cap for any `N`):**
  `round_1` (round 1), `rounds_mid` (rounds `2..N-1`), and `round_last` (round
  `N`), all sharing the single host page's `SharedArrayBuffer` counter buffer.
  `--mode counts` prints a `round_1` vs `rounds_mid / (N - 2)` vs `round_last`
  delta table (saved in `report.counts.roundDelta`) and writes
  `fixture.rounds` into `bench-container-churn-baseline.json`.
- **PSS curve and metrics:** checkpoints are sampled outside round timers on
  the production build: `baseline` (before round 1), `after_round_1` through
  `after_round_N`, `settled` (after a 2,000 ms idle wait), and an unrecorded
  `post_gc` snapshot after stopping the periodic sampler (CDP
  `HeapProfiler.collectGarbage` on the host **page target only**, matching
  `edit-session`; does not GC dedicated Workers or Service Workers). The A/B
  Holm family (`m = 12`) gates `round_p50_ms`, `round_p95_ms`, signed
  `round_drift_ms` (`late - early` of rounds `2..N`), `round_total_ms`,
  `teardown_p50_ms`, `peak_pss_bytes`, `pss_after_round_1_bytes`,
  `pss_after_round_n_bytes`, `pss_settled_bytes`, signed
  `pss_round_growth_bytes` (`round_N - round_1`), signed `pss_growth_bytes`
  (`settled - round_1`), and signed `pss_slope_bytes_per_round` (OLS slope over
  post-warmup rounds `2..N`, printed as `MiB/round`). `round_1_ms`,
  `pss_baseline_bytes`, `pss_slope_full_bytes_per_round` (rounds `1..N`),
  `pss_post_gc_bytes`, `pss_post_gc_growth_bytes` (`post_gc - round_1`),
  host-renderer-only PSS metrics (`host_renderer_pss_after_round_1_bytes`,
  `host_renderer_pss_settled_bytes`, `host_renderer_pss_growth_bytes`,
  `host_renderer_pss_post_gc_growth_bytes`,
  `host_renderer_pss_slope_bytes_per_round`, tracking the baseline host
  renderer PID selected before round 1 via `selectHostRendererPid`), and
  settled retained handle counts (`retained_page_workers`,
  `retained_preview_sws`, `retained_active_preview_sws`,
  `retained_redundant_preview_sws`, `stopped_redundant_preview_sws`,
  `retained_host_iframes`) are reported outside the Holm family (and
  `post_gc - settled`, `post_gc - baseline`, renderer-only, and full
  host-renderer fields are stored in `timingMeta.memorySummary`).
- **Playwright CDP auto-attach and preview Service Workers:** during
  `container.teardown()`, `preview-bridge-frame.ts` awaits
  `registration.unregister()` (~3 ms) and removes the bridge `<iframe>`. In a
  12-round origin-mode probe on `b4f0950` (Chromium `145.0.7632.6`, minimal
  `node:http` server serving `/` and `/json` through the real bridge and
  `__inbrowser_preview_sw.js`, settled to `+60 s`), Playwright's CDP
  auto-attach kept all 12 deleted, `redundant`, 0-client preview SW renderers
  running indefinitely (past Chromium's ~30 s idle timeout), whereas without
  CDP they exited within ~2 s:

  | Mode | Baseline PSS (renderers) | Round 1 PSS (ren) | Round 12 PSS (ren) | `+2 s` PSS (ren) | `+60 s` PSS (ren) | `+60 s - r1` |
  | --- | ---: | ---: | ---: | ---: | ---: | ---: |
  | Playwright CDP (`chrome-headless-shell`, load `1.28`) | 208.6 MiB (1) | 254.4 MiB (2) | 403.1 MiB (13) | 403.2 MiB (13) | 374.4 MiB (13) | +120.0 MiB |
  | No CDP (`chrome-headless-shell`, same flags, load `0.29`) | 191.6 MiB (1) | 229.0 MiB (1) | 251.6 MiB (1) | 254.0 MiB (1) | 228.6 MiB (1) | -0.4 MiB |
  | No CDP (full `chrome --headless=new`, load `0.85`) | 307.5 MiB (2) | 352.0 MiB (3) | 378.5 MiB (4) | 356.9 MiB (2) | 341.3 MiB (2) | -10.7 MiB |

  At `+60 s` under Playwright CDP, `ServiceWorker.enable` reported `12/13`
  registrations with `isDeleted: true` and all 12 preview versions as
  `status: 'redundant'`, `runningStatus: 'running'`, `controlledClients: []`
  (`14.2-14.3 MiB` PSS each, `171.5 MiB` total, alongside the `57.0 MiB` host
  renderer; full Chrome's 2nd baseline renderer is an idle ~`19.4 MiB` spare).
  To avoid counting that CDP artifact without masking a real SW leak,
  `container-churn` enables CDP `ServiceWorker` in `--mode timing` (leaving
  `--mode counts` untouched), classifies preview SW versions via
  `classifyPreviewServiceWorkers`, and after each round's teardown (outside
  round latency timers, with a bounded 1,000 ms / 20 ms-poll drain) calls
  `ServiceWorker.stopWorker` **only** on versions where `isDeleted === true`,
  `status === 'redundant'`, `controlledClients.length === 0`, and
  `runningStatus !== 'stopped'`. Any preview SW that is still registered,
  missing its registration, non-redundant, or controlling a client is left
  running and counted in `retained_active_preview_sws`.
- **Playwright CDP `Network.enable` inspector cache (`cacheBundle: true`):**
  after stopping the 12 pinned preview SWs, a prior 4-pair A/A on `b4f0950`
  still showed `+11.84 MiB/round` total PSS slope (`+11.76 MiB/round` inside
  the single host renderer, `+126.4 MiB` post-GC vs round 1). A 12-round
  ablation on `b4f0950` (Chromium `145.0.7632.6`, `8.57 MiB` `/files.bin` =
  `11.43 MiB` base64) proved this was Playwright's unconditional CDP
  `Network.enable` buffering each repeated `fetch('/files.bin')` response body
  in Blink's renderer-side inspector cache (despite `Cache-Control: no-store`),
  not a runtime leak. A 24-fetch check of `8,986,000`-byte `no-store`
  responses retained exactly `16/24` bodies (`191.7 MB` base64, under Blink's
  `200 MB` default cap) and evicted earlier ones with
  `Request content was evicted from inspector cache`. Because `Network.enable`
  runs on Playwright's own internal CDP session, `Network.disable` on a
  separate `newCDPSession` does not disable it.

  | Mode (12 rounds, 1 renderer) | Load | Round 1 PSS (anon) | Round 12 PSS (anon) | Post-GC or `+35 s` | Delta vs r1 |
  | --- | ---: | ---: | ---: | ---: | ---: |
  | `fetch-only` (Playwright, no container) | 0.73 | 73.3 (36.0) MiB | 246.3 (205.7) MiB | 201.0 (160.4) MiB | +127.7 MiB |
  | `fetch-only` (no CDP) | 0.83 | 54.5 (20.9) MiB | 95.5 (57.9) MiB | 50.6 (13.0) MiB (`+35 s`) | -3.9 MiB |
  | `boot-only` (Playwright) | 1.02 | 60.8 (18.6) MiB | 65.2 (21.4) MiB | 66.0 (19.6) MiB | +5.2 MiB |
  | `boot-mount-cached` (Playwright) | 1.18 | 111.1 (65.0) MiB | 107.4 (58.6) MiB | 101.7 (52.9) MiB | -9.4 MiB |
  | `full-cached` (Playwright) | 1.17 | 135.5 (82.8) MiB | 143.0 (88.9) MiB | 134.5 (80.5) MiB | -1.0 MiB |
  | `full` (Playwright, re-fetch) | 2.54 | 134.1 (81.4) MiB | 272.8 (218.4) MiB | 255.5 (201.1) MiB | +121.4 MiB |
  | `full` (no CDP, re-fetch) | 2.67 | 130.2 (77.9) MiB | 137.8 (84.0) MiB | 83.6 (30.5) MiB (`+35 s`) | -46.6 MiB |

  In every Playwright mode, post-GC DOM counters returned to `documents=1`,
  `nodes=9`, `jsEventListeners=13`. Accordingly, `container-churn` passes
  `cacheBundle: true` to `window.bench.bootAndMount` (other scenarios are
  unchanged), fetching `/files.bin` once per host page while still slicing
  fresh `Uint8Array`s and calling `container.mount()` for all 2,134 files on
  every round. In the 4-pair A/A below, all 8 runs stayed at `1` renderer,
  stopped `12/12` redundant preview SWs (`retained_preview_sws = 0`,
  `retained_active_preview_sws = 0`), and dropped total PSS slope (base
  median, rounds `2..12`) from `11.84` to `1.22 MiB/round` (`peak_pss_bytes`
  `468.7 -> 349.2 MiB`, `pss_settled_bytes` `422.6 -> 307.0 MiB`,
  `pss_growth_bytes` `+137.3 -> +20.6 MiB`, `pss_post_gc_growth_bytes`
  `+10.5 MiB`, host renderer `128.6 -> 148.4 MiB` settled / `+9.1 MiB`
  post-GC vs round 1, `+1.12 MiB/round` slope before Chromium's ~30 s idle
  purge).

#### Measured `container-churn` A/A noise floor

`CONTAINER_CHURN_AB_MIN_EFFECTS` in `bench-scenarios-lib.ts` is derived via
`deriveAbNoiseFloor` (default 12 rounds; `CONTAINER_CHURN_NOISE_FLOOR_ABS_STEPS`
rounds `teardown_p50_ms` up to `0.1 ms`, `*_bytes` rounded up to whole MiB,
`*_bytes_per_round` rounded up to whole KiB, signed metrics given `pct: 0`)
from a 4-pair (8-run, `ABBAABBA`) same-`dist` A/A run on 2027-01-02 (runtime
dist `b4f0950` / `cecd1bf`, Chromium `145.0.7632.6`, runner Node `v24.23.0`,
`linux-x64`, 24 CPUs, 1m load `1.90` to `3.42`, 0 load warnings, CPU
calibration `1418.15` -> `1419.15 ms` / `+0.07%`, 8/8 runs OK, with
`cacheBundle: true` and deleted/redundant/0-client preview SWs stopped). All
12 metrics reported `no conclusion` (11 with 95% CI including zero, raw
`p >= 0.1375`, `p_holm = 1.0000`; `round_p50_ms` raw `p = 0.0488`,
`p_holm = 0.5853`) before applying the minimum-effect gate.

| Metric | Base median | `\|medianDiff\|` | `\|meanDiff\|` | `median(\|diff\|)` | `max(\|diff\|)` | `stdDev` | `minEffect` (`abs` & `pct`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `round_p50_ms` | 1041.6 ms | 18.9 ms | 15.7 ms | 18.9 ms | 23.4 ms | 9.8 ms | 19 ms & 1.8% |
| `round_p95_ms` | 1138.9 ms | 31.5 ms | 98.2 ms | 31.5 ms | 302.5 ms | 136.2 ms | 99 ms & 3.0% |
| `round_drift_ms` | -11.0 ms | 8.6 ms | 5.0 ms | 14.0 ms | 16.6 ms | 13.8 ms | 15 ms (abs only) |
| `round_total_ms` | 11742.6 ms | 209.7 ms | 318.8 ms | 209.7 ms | 797.8 ms | 327.4 ms | 319 ms & 1.8% |
| `teardown_p50_ms` | 3.46 ms | 0.39 ms | 0.32 ms | 0.39 ms | 0.61 ms | 0.32 ms | 0.4 ms & 11.3% |
| `peak_pss_bytes` | 349.2 MiB | 1.3 MiB | 1.5 MiB | 3.2 MiB | 6.5 MiB | 4.3 MiB | 4 MiB & 1.0% |
| `pss_after_round_1_bytes` | 285.1 MiB | 1.0 MiB | 0.4 MiB | 2.4 MiB | 4.0 MiB | 3.2 MiB | 3 MiB & 0.9% |
| `pss_after_round_n_bytes` | 307.0 MiB | 1.0 MiB | 0.6 MiB | 2.0 MiB | 3.3 MiB | 2.5 MiB | 2 MiB & 0.7% |
| `pss_settled_bytes` | 307.0 MiB | 1.0 MiB | 0.7 MiB | 2.0 MiB | 3.2 MiB | 2.4 MiB | 3 MiB & 0.7% |
| `pss_round_growth_bytes` | 20.5 MiB | 0.8 MiB | 1.1 MiB | 2.0 MiB | 4.4 MiB | 2.8 MiB | 3 MiB (abs only) |
| `pss_growth_bytes` | 20.6 MiB | 0.9 MiB | 1.1 MiB | 2.1 MiB | 4.4 MiB | 2.8 MiB | 3 MiB (abs only) |
| `pss_slope_bytes_per_round` | 1.22 MiB/round | 0.09 MiB/round | 0.02 MiB/round | 0.23 MiB/round | 0.37 MiB/round | 0.28 MiB/round | 236 KiB/round (0.23 MiB/round, abs only) |
