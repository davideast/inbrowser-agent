# `@inbrowser/node` Benchmarks

## App-level benchmark (`bench:app`)

`bench:app` runs a real one-page Astro 7.4.2 / Vite 8.3.8 / Rolldown 1.2.19
development server in Chromium with `asyncContext: 'experimental'`, compares it
against ordinary Node v24.23.0 on the same installed `wasm32` packages, and
records deterministic work counts for CI (targeting issues #243, #244, and
#245).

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
- Two workarounds remain (defined once in `WORKAROUNDS` in `bench-app-lib.ts`
  and printed in every report):
  1. `delete process.setSourceMapsEnabled` in `/app/__boot-astro.mjs` (tab
     only), because `process.setSourceMapsEnabled(true)` throws `ENOSYS`.
  2. `ASTRO_TELEMETRY_DISABLED=1` (tab and Node).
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
both the `.inbrowser-instrumented.json` marker and built JS chunks (plus a
runtime check) so timings/memory never come from an instrumented build and
counts never come from a production build.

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
- `esbuild_sources`, `esbuild_bytes_in`, `esbuild_bytes_out`: sources sent to
  the `context-compiler-worker`, UTF-8 bytes sent in, and UTF-8 bytes returned
  on `REPLY_OK` (including inline source maps).
- `prepare_module_source_calls`, `prepare_context_source_calls`,
  `mark_lowered_calls`: calls to each `asyncContext` rewrite stage.
- `esbuild_workers_started`: `context-compiler-worker.js` Workers created.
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
`wasi-worker.mjs` thread in a page phase (adding +1 thread, +1 esbuild Worker,
+10 esbuild sources, and +196 syscalls). Instead of widening tolerances to
absorb an extra thread, `--check` retries on gated regressions up to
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

Pass `--summary-out FILE` to append a Markdown summary of the check (used with
`$GITHUB_STEP_SUMMARY` in CI). In `.github/workflows/ci.yml`,
`bench-app-counts` does not use job-level `continue-on-error` (which still
leaves a failed check mark on PRs). Instead, while
`BENCH_APP_COUNTS_BLOCKING: 'false'`, exit code `2` (verified against the JSON
report) emits a `::warning` annotation plus the job summary and exits `0`,
while harness and integrity errors still fail the job (and `PASS (on retry)`
emits a `::notice`). Flipping `BENCH_APP_COUNTS_BLOCKING` to `'true'` is the
single-line change to make regressions blocking.

### Peak memory (production build only)

On Linux, `bench:app` samples `/proc/<pid>/smaps_rollup` (default every 500 ms,
`--memory-interval-ms`, walking `/proc/<pid>/task/<tid>/children` when
available and reading `smaps_rollup` asynchronously off the runner event loop)
across every descendant PID of the launched Chromium browser process and sums
`Pss`. PSS counts private pages in full and divides shared pages by the number
of mapping processes, avoiding double-counting.

Every process in the tree is included in total PSS and grouped by `--type=`:

- `browser`: root Chromium process (no `--type=`).
- `renderer`: `--type=renderer` (host tab including kernel, guest process,
  guest thread, and esbuild Workers; preview-origin tab; Service Worker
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
a 6-pair (12-run, `ABBAABBAABBA`) same-`dist` A/A run on 2026-12-30 (commit
`2a6ebc3`, Chromium `145.0.7632.6`, Node `v24.23.0`, `linux-x64`, 24 CPUs,
1m load `2.00` to `5.20`, 0 load warnings, 12/12 runs OK). Every metric had
`verdict = no conclusion (CI includes zero)` (raw `p >= 0.1667`,
`p_holm = 1.0000`) even before applying the minimum-effect gate:

```text
abs = ceil(max(|medianDiff|, |meanDiff|, median(|diff|)))   # whole MiB for *_bytes
pct = ceil(max(|medianPct|, median(|pct|)) * 10) / 10
```

| Metric | Base median | `\|medianDiff\|` | `\|meanDiff\|` | `median(\|diff\|)` | `max(\|diff\|)` | `stdDev` | `minEffect` (`abs` & `pct`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `server_ready` | 19281.8 ms | 50.6 ms | 624.7 ms | 314.5 ms | 2988.7 ms | 1297.3 ms | 625 ms & 1.7% |
| `first_page` | 18694.5 ms | 794.7 ms | 721.3 ms | 1247.3 ms | 3152.2 ms | 1623.1 ms | 1248 ms & 6.8% |
| `dep_bundling` | 3195.0 ms | 193.4 ms | 273.9 ms | 204.1 ms | 1082.0 ms | 454.0 ms | 274 ms & 6.5% |
| `edit_to_visible` | 1025.4 ms | 26.6 ms | 17.9 ms | 56.0 ms | 135.3 ms | 88.8 ms | 57 ms & 5.5% |
| `second_start_ready` | 18230.9 ms | 196.0 ms | 1.3 ms | 337.7 ms | 1056.6 ms | 612.7 ms | 338 ms & 1.9% |
| `second_start_page` | 16763.2 ms | 355.7 ms | 319.5 ms | 384.2 ms | 995.9 ms | 483.9 ms | 385 ms & 2.3% |
| `reload_start_ready` | 18229.1 ms | 406.9 ms | 132.9 ms | 891.4 ms | 1320.2 ms | 1035.3 ms | 892 ms & 4.8% |
| `reload_start_page` | 19017.1 ms | 1116.8 ms | 637.8 ms | 2025.6 ms | 2809.2 ms | 2036.9 ms | 2026 ms & 10.9% |
| `thread_start_1` | 457.7 ms | 7.2 ms | 6.9 ms | 28.5 ms | 85.9 ms | 49.4 ms | 29 ms & 6.1% |
| `thread_start_8` | 819.3 ms | 13.8 ms | 51.8 ms | 13.8 ms | 250.8 ms | 98.1 ms | 52 ms & 1.8% |
| `peak_pss_bytes` | 2292.8 MiB | 49.7 MiB | 39.4 MiB | 71.2 MiB | 120.0 MiB | 69.9 MiB | 72 MiB & 3.2% |

Note that `AB_MIN_EFFECTS` reflects a quiet run on the machine above; after
large speedups or when running on noticeably different hardware, re-measure
with a same-`dist` `--pairs 6` A/A run and recompute via `deriveAbNoiseFloor`.

Each run records 1m/5m/15m load averages before and after. Runs above
`--max-load` (default `max(2, cpus * 0.25)`) or wide load swings emit warnings,
and no run is ever dropped silently: high-load runs remain in the calculation
and failed runs are listed as incomplete pairs with a non-zero exit code.
