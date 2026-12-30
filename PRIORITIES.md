# Priorities

Source of truth for active engineering focus across the `@inbrowser/*` monorepo. Read this before proposing or starting new work.

## Current thesis

Make `@inbrowser/node` fast enough to use without frustration. Real WebAssembly tooling (Astro 7, Vite 8, Rolldown) now runs in a tab from its published packages (Astro still needs two startup workarounds), but a one-page Astro site takes over 30 seconds to show its first page. `bench:runtime` passes its limit and does not show this, because it has no real app, no `asyncContext`, and no memory measurement.

## Active focus (Bet E: performance)

1. **Measure a real app (`packages/node/benchmarks`):** Add `bench:app`, which starts a pinned one-page Astro site and reports work counts (blocking file calls, code rewrites, compiler and thread starts), timings, and peak memory, next to the same site in ordinary Node `v24.23.0`.
   - *Done when:* Counts run in CI against a checked-in baseline, two builds can be compared in alternating runs with a confidence interval, and the counters are absent from the published package.
2. **Stop rewriting the same code and starting a compiler per thread (`#243`, `#245`):** Design these together, since a shared cache and a shared or on-demand compiler solve overlapping costs.
   - *Done when:* A second start sends no unchanged file to esbuild, two threads that load the same file cause one rewrite, and a thread that needs no rewriting starts no compiler.
3. **Stop repeating file lookups in the loader and WASI (`#244`):** Let processes keep lookups until the file system changes.
   - *Done when:* Repeated lookups of unchanged paths make no blocking call, changes by other processes are seen by the next lookup, and WASI's existing path-safety tests pass.
4. **Repeat from the profile:** Fix the largest remaining cost, compare builds, then lower the baseline so the gain cannot be lost. Set a target ratio to ordinary Node once items 1-3 are measured.

Every performance change must pass the conformance guardrails below. Work counts gate merges; timings and memory are compared between builds on a quiet machine and are not CI limits.

### Carried over from Bet D

- **Close docs/site drift and ship the coordinated stack release (`README.md`, `site/`, `@inbrowser/model`, `@inbrowser/agent`, `@inbrowser/driver`):** Sync package version tables and docs site content (last updated Dec 11, predating `@inbrowser/sandbox/node`, `createNpmPackageService`, 3-origin `examples/coding-agent-browser`, and Firefox support) and cut a coordinated release covering the multimodal `model`/`agent` changes and PR `#229`'s Gemini `driver` fix.
  - *Done when:* Root `README.md`, `AGENTS.md`, and `site/` reflect current packages and quick-start flows, `bun run --cwd site build` + `bun run typecheck` pass, and updated tarballs pass `bun run smoke`.

## Completed

### Bet D (items 1-3 on `main`; release pending)

- Multimodal tool results without binary expansion (`#231`); BYOK schema hardening and opt-in npm install in `examples/coding-agent-browser` (`#232`); blocking Firefox and informational WebKit smoke in CI (`#233`).
- npm trusted publishing with provenance (`#234`), first used for `node-v0.12.1`.
- Real WebAssembly tooling: shared memory and modules across threads (`#239`), `wasm32` installs (`#238`), `require()` of ES modules (`#242`), and `AsyncIterable` fetch bodies plus a larger default thread queue (`#241`). The stretch `vite` 8 compat workload now passes.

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

- **Upstream Node `v24.23.0` parity:** `suite-v1 >= 793/927` (`0` regressions), `suite-v2 >= 489/636`, `conformance:diff -- --strict` at `78/78`, `conformance:census -- --check` green.
- **Real-world compat & browsers:** `conformance:compat >= 24/24` core workloads passing (`usedOmitOptional: false`), Chromium `6/6` + Firefox `6/6` in `smoke:browsers`.
- **Performance & footprint:** `bench:runtime` geomean `<= 19.0 ms` (no regression vs `v0.12.0`'s `18.117 ms`), `@inbrowser/node` packed tarball `<= 2.30 MB`, `process_inline_wasm_base64_chars === 0`, `bun run smoke` green, zero required third-party deps on `@inbrowser/node`, `@inbrowser/driver`, or default `@inbrowser/agent`.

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

Revisit and rewrite this file once Bet E items 1-3 meet their exit criteria, before cutting the next coordinated release, or if external user feedback shifts the product thesis.
