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
baseline. The `bench-app-counts` CI job runs `--mode counts --check` as
informational (`continue-on-error: true`) until runner variation is measured.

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
memory leaks across arms. For each timing phase and `peak_pss_bytes`, it
reports per-pair differences (`head - base`, lower is better), the median and
mean difference, and a two-sided 95% paired Student's t confidence interval on
the mean difference (`df = n - 1`). Whenever `n < 2` or the interval includes
zero (`low <= 0 <= high`), the verdict is `no conclusion`. Intervals are
unadjusted per metric across the 11 reported metrics; use `--pairs 4` or more
because very small `df` (for example `df = 1` at `--pairs 2`) can produce a
narrow interval when two noisy draws happen to land close together.

Each run records 1m/5m/15m load averages before and after. Runs above
`--max-load` (default `max(2, cpus * 0.25)`) or wide load swings emit warnings,
and no run is ever dropped silently: high-load runs remain in the calculation
and failed runs are listed as incomplete pairs with a non-zero exit code.
