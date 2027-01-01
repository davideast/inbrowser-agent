# Priorities

Source of truth for active engineering focus across the `@inbrowser/*` monorepo. Read this before proposing or starting new work.

## Current thesis

Make `@inbrowser/node` fast enough to use without frustration, and keep it fast. Real WebAssembly tooling (Astro 7, Vite 8, Rolldown) runs in a tab from its published packages; with `node-v0.13.0`, Astro starts directly with only `ASTRO_TELEMETRY_DISABLED=1` (shared with Node, after `#255` and `#253` removed the tab-only `process.setSourceMapsEnabled` wrapper). Bet E items 1-3 cut the one-page Astro cold start plus first page from ~38 s (`19.3 s` + `18.7 s`) to ~14.9 s (`6.15 s` + `8.73 s`) and halved peak Chromium PSS (`2,293 -> 1,143 MiB`). The remaining work is closing the gap to ordinary Node `v24.23.0`, catching retained-memory drift across repeated container lifecycles, and keeping measurements continuous without noisy CI gates.

## Active focus (Bet E: performance, phase 2)

1. **Harden `bench:app` after removing `esbuild-wasm` (`packages/node/benchmarks`):** Replace the retired `esbuild_*` work counters with native-await rewrite counters (zero bytes in published `dist/`), add a CPU-calibration probe and load cooldown for quiet-machine runs, run `fastify` counts in CI alongside `astro`, and add a repeated container open/close memory-churn scenario in a single host page.
   - *Done when:* Regenerated count baselines cover native-await rewrites and the churn scenario, `fastify` runs in `bench-app-counts`, and timing runs record CPU calibration and load cooldown without silently dropping runs. Keep `BENCH_APP_COUNTS_BLOCKING` at `'false'` until Rolldown's 6-vs-7 WASI thread jitter is resolved.
2. **Repeat from the profile to hit target ratios vs Node `v24.23.0` (formerly Bet E item 4):** Tackle the largest verified remaining costs one at a time, compare builds with paired ABBA A/B, and tighten baselines after each gain. Current checked profile leads: duplicate `acorn` top-level-await parsing and `O(E*N)` edit slicing in ESM `prepare()`, repeated `Function`/`AsyncFunction` rewrite compilation, `/__modules__/` Service Worker round-trips, and any retained memory surfaced by repeated container teardown.
   - *Proposed targets* (tab medians from the `0b6c8d2` A/A baselines in `packages/node/benchmarks/README.md`; Node `v24.23.0` values are from an earlier same-machine `bench:app` timing snapshot, so current ratios are approximate until the next interleaved `--mode timing` run):

   | Scenario / metric | Prior base | `0b6c8d2` tab | Node `v24.23.0` | Approx. ratio | Proposed target |
   | --- | ---: | ---: | ---: | ---: | ---: |
   | `astro` `server_ready` | 19.3 s | 6.15 s | 1.63 s | ~3.8x | `<= 2.5x` |
   | `astro` `first_page` | 18.7 s | 8.73 s | 4.53 s | ~1.9x | `<= 1.5x` |
   | `astro` `edit_to_visible` | 1,025 ms | 475 ms | 437 ms | ~1.1x | `<= 1.25x` (hold) |
   | `astro` `peak_pss_bytes` | 2,293 MiB | 1,143 MiB | n/a (server-only) | n/a | no regression (`<= 1,200 MiB`) |
   | `fastify` `server_ready` | 2,299 ms | 768 ms | 322 ms | ~2.4x | `<= 2.0x` |
   | `edit-session` `edit_p50_ms` (30 edits) | 672 ms | 226 ms | 131 ms | ~1.7x | `<= 1.5x` (`<= 1.25x` stretch) |
   | Container open/close churn (12 rounds) | unmeasured | unmeasured | n/a | n/a | 0 leaked workers; flat retained PSS (set bound after baseline) |

   - *Done when:* An interleaved, quiet, CPU-calibrated `--mode timing` run meets the ratified targets above (with `astro` `second_start_ready` at `5.97 s` and `reload_start_ready` at `6.07 s` tracked alongside cold start), or remaining gaps are documented as browser/WASM floor costs.
3. **Operate a 3-tier continuous performance loop:**
   - **Per-PR (CI):** Deterministic `bench:app` work counts from the separate instrumented build. Harness and integrity errors fail the job; count regressions warn while `BENCH_APP_COUNTS_BLOCKING` is `'false'` and become merge-blocking once thread-count jitter is eliminated.
   - **Periodic (quiet machine):** Weekly interleaved `bench:app` timing and memory trend vs Node `v24.23.0` (skipped if `main` has not moved, load is high, or CPU calibration is outside the fast band). When a metric drifts or the approved backlog is empty, run a capped profiling pass paired with a mandatory independent check before accepting any finding.
   - **Per-fix (on demand):** One approved finding per PR, verified by paired ABBA A/B (Holm-Bonferroni plus measured A/A minimum effects; no-CDP spot check for `Error`/inspector-sensitive changes) and all conformance guardrails, followed by a baseline refresh. No unattended public issue filing or auto-merging.

Every performance change must pass the conformance guardrails below. Timings and memory are compared between builds on a quiet machine and are not CI limits.

### Carried over from Bet D

- **Close docs/site drift and ship the coordinated stack release (`README.md`, `site/`, `@inbrowser/sandbox`, `@inbrowser/model`, `@inbrowser/agent`, `@inbrowser/driver`):** Sync package version tables and docs site content (last updated Dec 11, predating `@inbrowser/sandbox/node`, `createNpmPackageService`, 3-origin `examples/coding-agent-browser`, Firefox support, and `node-v0.13.0`) and cut a coordinated release covering the `@inbrowser/sandbox/node` half of `#238` (`wasm32` install and omitted-optional reporting), the multimodal `model`/`agent` changes, and PR `#229`'s Gemini `driver` fix.
  - *Done when:* Root `README.md`, `AGENTS.md`, and `site/` reflect current packages and quick-start flows, `bun run --cwd site build` + `bun run typecheck` pass, and updated tarballs pass `bun run smoke`.

## Completed

### Bet E items 1-3 (shipped in `node-v0.13.0`, plus `#253` on `main`)

- **Real-app benchmark (`#247`, `#251`, `#253`):** Added `bench:app` with `astro`, `fastify`, and `edit-session` scenarios, build-time-gated work counters absent from published `dist/`, CI `bench-app-counts` (currently informational on count regressions), paired ABBA A/B analysis with Holm-Bonferroni correction and measured A/A noise floors, and refreshed `0b6c8d2` baselines with the `process.setSourceMapsEnabled` boot wrapper removed. Also added `asyncContext` differential and upstream parity suites (`#248`).
- **Removed `esbuild-wasm` compiler and per-thread compiler startup (`#252`, `#249`, addressing `#243` and `#245`):** Replaced the per-process/per-thread `esbuild-wasm` compiler Worker with an in-process single-pass `acorn` native-await rewriter (breaking removal of `contextCompilerWasmURL`; zero compiler Workers started, zero `esbuild` calls; note cross-start/cross-thread rewrite caching was not added because removing `esbuild-wasm` eliminated the dominant cost, leaving `second_start_ready` at `5.97 s` vs `6.15 s` cold). Extracted the sync child-wait helper into `dist/sync-wait-worker.js` (`#249`). Cut `thread_start_1` / `thread_start_8` from `458 / 819 ms` to `252 / 427 ms`.
- **Filesystem-epoch lookup caching and non-throwing `ENOENT` (`#250`, `#254`, addressing `#244`):** Added a kernel-owned 64-bit VFS change counter in a per-process `SharedArrayBuffer` so loader and WASI lookups reuse results until the volume changes, and skipped `Error` construction on suppressed `existsSync` and `statSync`/`lstatSync` misses.
- **Runtime and preview compatibility fixes shipped in `node-v0.13.0`:** `process.setSourceMapsEnabled(true)` no-op (`#255`), default `/tmp` on boot and snapshot restore (`#256`), preview WebSockets from `Worker` and `SharedWorker` (`#257`), and derived `Sec-Fetch-*` headers on preview requests (`#258`).

### Bet D (`@inbrowser/node` items shipped in `node-v0.12.1` / `node-v0.13.0`; other packages pending release)

- Multimodal tool results without binary expansion (`#231`); BYOK schema hardening and opt-in npm install in `examples/coding-agent-browser` (`#232`); blocking Firefox and informational WebKit smoke in CI (`#233`).
- npm trusted publishing with provenance (`#234`), used for `node-v0.12.1` and `node-v0.13.0`.
- Real WebAssembly tooling: shared memory and modules across threads (`#239`), `wasm32` installs (`#238`; `@inbrowser/node` half shipped in `0.13.0`, `@inbrowser/sandbox` half pending release), `require()` of ES modules (`#242`), and `AsyncIterable` fetch bodies plus a larger default thread queue (`#241`). The stretch `vite` 8 compat workload passes.

### Bet C (shipped in `node-v0.12.0` / `sandbox-v0.7.0`, plus `#229` on `main`)

- Opt-in `createNpmPackageService` resolver for `@inbrowser/sandbox/node` with SHA-512 verification and clean rollback (`#223`).
- 3-origin `SandboxContainer` mode, deployment guide, and cross-origin isolation E2E for `examples/coding-agent-browser` (`#224`).
- Cross-browser smoke matrix (`smoke:browsers`) and classic standalone `sw.js` bundle unblocking Firefox `146.0.1` (`6/6` alongside Chromium `6/6`) (`#225`, `#227`).
- VFS syscall throughput & protocol v5 SAB `Atomics.waitAsync` IPC (`fs.stat_sync_1k` `-78.1%`, `fs.write_read_1k_200` `-88.7%`, `bench:runtime` geomean `19.768 ms -> 18.117 ms`) (`#226`).
- Pinned `@types/bun` to `1.3.14` (`#222`); fixed Gemini v1beta `ui_act` `value` schema and surfaced `SessionEvent` errors in `examples/coding-agent-browser` (`#229`).

### Bet B (shipped in `node-v0.11.0` / `sandbox-v0.6.0`)

- `@inbrowser/sandbox/node` adapter with honest `package_install` capability gating (`#216`, `#219`).
- Flagship `examples/coding-agent-browser` app with closed-loop Chromium E2E (`#218`).
- Zero-friction default `install()` pruning optional platform/scripted subtrees; `conformance:compat` at `24/24` core (`#217`).
- `bench:runtime` regression recovery (`1.001x` vs `v0.9.0`) and measured IndexedDB default cache rationale (`#220`).

## Guardrails (do not regress)

- **Upstream Node `v24.23.0` parity:** `suite-v1 >= 793/927` (`0` regressions), `suite-v2 >= 489/636`, `conformance:diff -- --strict` at `78/78`, `conformance:diff:async-context -- --strict-no-regress` at `>= 20/27` (`0` regressions), `conformance:census -- --check` green.
- **Real-world compat & browsers:** `conformance:compat >= 24/24` core workloads passing (`usedOmitOptional: false`), Chromium and Firefox passing all `smoke:browsers` checks (`6/6` at `node-v0.13.0`; WebKit informational in CI).
- **Performance & footprint:** `bench:runtime` geomean `<= 19.0 ms` (no regression vs `v0.12.0`'s `18.117 ms`), `@inbrowser/node` packed tarball `<= 2.30 MB` (`2,240,568` B at `node-v0.13.0`), `process_inline_wasm_base64_chars === 0`, `bun run smoke` green, zero required third-party deps on `@inbrowser/node`, `@inbrowser/driver`, or default `@inbrowser/agent`.

## Prioritization filter

Any proposed task outside the active focus must clear all four checks before coding starts:

1. **Unlock:** Unblocks a class of real apps or a core user journey (not one obscure API edge case).
2. **Evidence:** Backed by a failing golden workload, measured benchmark/size regression, security/isolation bug, or real user/PR report.
3. **Leverage:** Removes default-path friction rather than polishing an opt-in corner.
4. **Finite exit criterion:** Names a concrete passing test or numeric target up front.

## Explicit non-goals (this cycle)

- Grinding the remaining `147` out-of-scope `suite-v2` failures or `121` `suite-v1` failures unless a golden workload or real user hits a specific gap.
- Raw TCP/TLS/HTTP2/dgram sockets, native `.node` addons (Vite 8 and Rolldown are supported through their `wasm32` builds), or separate-realm V8 `vm` emulation (documented in `packages/node/docs/guide/limits.md`).
- Adding new `@inbrowser/*` packages or collapsing existing package boundaries.
- Changing the default `'indexeddb'` package cache backend without a worker `createSyncAccessHandle()` / packed-blob benchmark beating IndexedDB in `bench:install`.
- Micro-optimizing `bench:runtime` cases that do not show up in the `bench:app` profile.

## Review trigger

Revisit and rewrite this file once Bet E phase 2 meets its target ratios (or hits a documented browser/WASM floor), before cutting the next coordinated release, or if external user feedback shifts the product thesis.
