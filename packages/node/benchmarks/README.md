# `@inbrowser/node` Benchmarks

## App-level benchmark (`bench:app`)

`bench:app` runs a real one-page Astro 7.4.2 / Vite 8.3.8 / Rolldown 1.2.19
development server in Chromium with `asyncContext: 'experimental'`, compares it
against ordinary Node v24.23.0 on the same installed `wasm32` packages, and
records deterministic work counts for CI (targeting issues #243, #244, and
#245). Pass `--scenario astro|fastify|edit-session` (default `astro`) to select
the additional HTTP-load and long-editing-session scenarios documented under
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
Baselines record `fixture.scenario` (and `fixture.edits` for `edit-session`) so
`--check` rejects cross-scenario or mismatched-edit-count comparisons. Neither
`fastify` nor `edit-session` is wired into `.github/workflows/ci.yml` yet.

| Scenario | Fixture | Default baseline | A/B family size |
| --- | --- | --- | ---: |
| `astro` (default) | `fixtures/astro-one-page/` | `bench-app-baseline.json` | 11 |
| `fastify` | `fixtures/fastify-http/` | `bench-fastify-baseline.json` | 18 |
| `edit-session` | `fixtures/astro-one-page/` | `bench-edit-session-baseline.json` | 13 |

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
  - **Work counts:** `server_ready` is 100% deterministic (0 tolerance across 3
    trials). `warmup` and the four load phases currently record all zeros
    because `src/bench-counters.ts` does not track preview HTTP/IPC messages.

#### Measured `fastify` A/A noise floor

`FASTIFY_AB_MIN_EFFECTS` in `bench-scenarios-lib.ts` is derived via
`deriveAbNoiseFloor` (with `FASTIFY_NOISE_FLOOR_ABS_STEPS`, rounding
`*_p{50,95,99}_ms` up to `0.1 ms` instead of `1 ms`) from a 6-pair (12-run,
`ABBAABBAABBA`) same-`dist` A/A run on 2027-01-01 (commit `a8f061e`, Chromium
`145.0.7632.6`, Node `v24.23.0`, `linux-x64`, 24 CPUs, 1m load `3.98` to `5.88`,
0 load warnings, 12/12 runs OK). All 18 metrics reported
`no conclusion (CI includes zero)` (raw `p >= 0.0546`, `p_holm >= 0.9834`)
before applying the minimum-effect gate. Run #10 (pair 5 head, load
`4.96 -> 5.66`) dipped on `get_json_c6` (507.9 req/s) and `post_echo_c6`
(567.4 req/s) and was kept in the calculation.

| Metric | Base median | `\|medianDiff\|` | `\|meanDiff\|` | `median(\|diff\|)` | `max(\|diff\|)` | `stdDev` | `minEffect` (`abs` & `pct`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `server_ready` | 2298.7 ms | 12.1 ms | 42.2 ms | 18.1 ms | 194.7 ms | 78.3 ms | 43 ms & 0.8% |
| `get_json_c1_rps` | 303.9 req/s | 11.0 req/s | 11.2 req/s | 11.0 req/s | 23.8 req/s | 11.5 req/s | 12 req/s & 3.6% |
| `get_json_c1_p50_ms` | 3.20 ms | 0.15 ms | 0.13 ms | 0.15 ms | 0.40 ms | 0.21 ms | 0.2 ms & 4.8% |
| `get_json_c1_p95_ms` | 3.80 ms | 0.15 ms | 0.21 ms | 0.15 ms | 0.50 ms | 0.24 ms | 0.3 ms & 3.9% |
| `get_json_c1_p99_ms` | 5.41 ms | 0.46 ms | 0.38 ms | 0.46 ms | 0.80 ms | 0.38 ms | 0.5 ms & 7.7% |
| `get_json_c6_rps` | 838.5 req/s | 3.4 req/s | 49.6 req/s | 48.3 req/s | 320.2 req/s | 139.4 req/s | 50 req/s & 5.9% |
| `get_json_c6_p50_ms` | 6.65 ms | 0.00 ms | 0.51 ms | 0.45 ms | 3.30 ms | 1.43 ms | 0.6 ms & 6.7% |
| `get_json_c6_p95_ms` | 10.35 ms | 0.20 ms | 2.03 ms | 0.40 ms | 12.61 ms | 5.21 ms | 2.1 ms & 3.9% |
| `get_json_c6_p99_ms` | 21.76 ms | 0.75 ms | 0.26 ms | 2.55 ms | 5.30 ms | 3.30 ms | 2.6 ms & 11.8% |
| `post_echo_c6_rps` | 748.8 req/s | 21.6 req/s | 35.8 req/s | 21.6 req/s | 138.0 req/s | 54.1 req/s | 36 req/s & 2.9% |
| `post_echo_c6_p50_ms` | 7.40 ms | 0.05 ms | 0.18 ms | 0.10 ms | 0.70 ms | 0.31 ms | 0.2 ms & 1.4% |
| `post_echo_c6_p95_ms` | 11.61 ms | 0.35 ms | 0.80 ms | 0.54 ms | 5.81 ms | 2.61 ms | 0.8 ms & 5.2% |
| `post_echo_c6_p99_ms` | 20.45 ms | 0.25 ms | 1.86 ms | 2.03 ms | 9.81 ms | 4.91 ms | 2.1 ms & 8.1% |
| `get_payload_c6_rps` | 728.0 req/s | 1.2 req/s | 3.6 req/s | 27.9 req/s | 51.9 req/s | 34.3 req/s | 28 req/s & 3.9% |
| `get_payload_c6_p50_ms` | 7.40 ms | 0.00 ms | 0.02 ms | 0.50 ms | 0.60 ms | 0.49 ms | 0.5 ms & 6.7% |
| `get_payload_c6_p95_ms` | 14.16 ms | 0.12 ms | 0.37 ms | 0.70 ms | 2.70 ms | 1.27 ms | 0.7 ms & 4.9% |
| `get_payload_c6_p99_ms` | 24.75 ms | 0.22 ms | 0.53 ms | 0.29 ms | 2.18 ms | 0.87 ms | 0.6 ms & 1.3% |
| `peak_pss_bytes` | 738.4 MiB | 0.8 MiB | 0.2 MiB | 5.4 MiB | 12.9 MiB | 8.0 MiB | 6 MiB & 0.8% |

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
  totals. (At `N = 30`, 1-digit edits #6-#9 vs 2-digit edits #18-#30 produce a
  deterministic `+2.00` bytes/edit difference in `esbuild_bytes_in` and
  `esbuild_bytes_out`.)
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
    can be negative.
  - **Optional `post_gc` snapshot:** on the tab, after `settled` is recorded
    and the periodic PSS sampler is stopped (so neither `pss_settled_bytes` nor
    `peak_pss_bytes` is mutated), `bench:app` runs CDP
    `HeapProfiler.collectGarbage` via Playwright's `newCDPSession` on the host
    and preview **page targets only** (followed by a 200 ms pause and an
    unrecorded PSS snapshot). It does **not** trigger GC in dedicated
    kernel/guest/esbuild Workers or Service Workers.

#### Measured `edit-session` A/A noise floor

`EDIT_SESSION_AB_MIN_EFFECTS` in `bench-scenarios-lib.ts` is derived via
`deriveAbNoiseFloor` (default 30 edits; `*_bytes` rounded up to whole MiB,
`*_bytes_per_edit` rounded up to whole KiB, signed metrics given `pct: 0`) from
a 4-pair (8-run, `ABBAABBA`) same-`dist` A/A run on 2027-01-01 (commit
`a8f061e`, Chromium `145.0.7632.6`, Node `v24.23.0`, `linux-x64`, 24 CPUs, 1m
load `2.55` to `5.50`, 0 load warnings, 8/8 runs OK). All 13 metrics reported
`no conclusion (CI includes zero)` (raw `p >= 0.0612`, `p_holm >= 0.7956`)
before applying the minimum-effect gate.

| Metric | Base median | `\|medianDiff\|` | `\|meanDiff\|` | `median(\|diff\|)` | `max(\|diff\|)` | `stdDev` | `minEffect` (`abs` & `pct`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `edit_p50_ms` | 671.7 ms | 20.5 ms | 21.1 ms | 20.5 ms | 52.4 ms | 25.4 ms | 22 ms & 3.1% |
| `edit_p95_ms` | 759.6 ms | 24.1 ms | 26.3 ms | 63.2 ms | 228.3 ms | 138.6 ms | 64 ms & 8.0% |
| `edit_p99_ms` | 978.9 ms | 102.5 ms | 221.2 ms | 151.9 ms | 1280.8 ms | 707.7 ms | 222 ms & 15.7% |
| `edit_early_median_ms` | 673.4 ms | 25.3 ms | 26.2 ms | 25.3 ms | 48.9 ms | 17.9 ms | 27 ms & 3.8% |
| `edit_late_median_ms` | 677.0 ms | 15.4 ms | 14.1 ms | 20.3 ms | 46.3 ms | 27.7 ms | 21 ms & 3.1% |
| `edit_drift_ms` | 8.5 ms | 9.9 ms | 12.1 ms | 9.9 ms | 26.1 ms | 10.1 ms | 13 ms (abs only) |
| `edit_total_ms` | 17152.6 ms | 494.1 ms | 72.5 ms | 937.9 ms | 1647.8 ms | 1219.0 ms | 938 ms & 5.4% |
| `peak_pss_bytes` | 2337.0 MiB | 15.9 MiB | 2.1 MiB | 32.1 MiB | 62.6 MiB | 45.2 MiB | 33 MiB & 1.4% |
| `pss_after_warmup_bytes` | 2216.0 MiB | 5.7 MiB | 9.8 MiB | 5.7 MiB | 32.6 MiB | 16.0 MiB | 10 MiB & 0.3% |
| `pss_after_edits_bytes` | 2290.2 MiB | 29.5 MiB | 24.4 MiB | 34.7 MiB | 61.1 MiB | 37.4 MiB | 35 MiB & 1.6% |
| `pss_settled_bytes` | 2287.8 MiB | 30.3 MiB | 25.1 MiB | 32.2 MiB | 61.1 MiB | 35.7 MiB | 33 MiB & 1.4% |
| `pss_growth_bytes` | 63.3 MiB | 49.2 MiB | 34.9 MiB | 49.2 MiB | 67.3 MiB | 41.5 MiB | 50 MiB (abs only) |
| `pss_slope_bytes_per_edit` | 4486.8 KiB/edit | 476.0 KiB/edit | 60.8 KiB/edit | 718.4 KiB/edit | 1953.8 KiB/edit | 1279.7 KiB/edit | 719 KiB/edit (abs only) |
