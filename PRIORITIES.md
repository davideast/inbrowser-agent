# Priorities

Source of truth for active engineering focus across the `@inbrowser/*` monorepo. Read this before proposing or starting new work.

## Current thesis

Turn the end-to-end in-browser coding agent loop (`@inbrowser/agent` + `@inbrowser/sandbox/node` + `@inbrowser/node` + `@inbrowser/driver`, shipped in `@inbrowser/node@0.11.0` + `@inbrowser/sandbox@0.6.0`) from a proven same-origin demo into a runtime external developers can safely embed on day one.

## Active focus (Bet C)

1. **Opt-in npm `package_install` resolver for `@inbrowser/sandbox/node`:** Let coding agents install real packages by name (e.g. `zod`, `hono`) from `registry.npmjs.org` by updating `package.json` + v3 `package-lock.json` and calling `sandbox.install()`, without bundling a resolver into `@inbrowser/sandbox` root or relaxing `installLocked()` trust checks.
   - *Done when:* Chromium E2E installs a package by name on a lockfile-less `/app`, imports it inside guest Node, and verifies SHA-512 enforcement plus clean rollback on failure.
2. **3-origin `SandboxContainer` coding-agent mode and deployment guide:** Wire `examples/coding-agent-browser` (or a dedicated mode) onto `SandboxContainer` + per-origin previews and document the exact COOP/COEP/CORP/CSP headers needed for untrusted BYOK or user code.
   - *Done when:* Automated E2E proves the closed agent loop completes across three mutually cross-origin tiers while the preview frame cannot access host DOM or storage.
3. **Cross-browser baseline (Firefox and WebKit smoke):** Run a focused smoke subset (`boot`, `fs`, `spawn`, `install`, `preview`) in Playwright Firefox and WebKit so browser caveats are measured facts rather than assumptions.
   - *Done when:* Results matrix is recorded in `packages/node/docs/guide/limits.md` with a reproducible smoke script (or explicit unsupported-browser gates where COI/OPFS/SW behavior diverges).
4. **VFS syscall throughput (`fs.stat_sync_1k`, `fs.write_read_1k_200`):** Profile and trim the two largest remaining `bench:runtime` bottlenecks (`~373 ms` and `~257 ms`), directly accelerating Vite, Vitest, ESLint, and agent file searches.
   - *Done when:* Both cases improve by `>= 25%` on same-host `bench:runtime` with zero conformance regressions and no regression in `bench:runtime` geomean vs `v0.11.0`.

## Completed (Bet B, shipped in `node-v0.11.0` / `sandbox-v0.6.0`)

- `@inbrowser/sandbox/node` adapter with honest `package_install` capability gating (`#216`, `#219`).
- Flagship `examples/coding-agent-browser` app with closed-loop Chromium E2E (`#218`).
- Zero-friction default `install()` pruning optional platform/scripted subtrees; `conformance:compat` at `24/24` core (`#217`).
- `bench:runtime` regression recovery (`1.001x` vs `v0.9.0`) and measured IndexedDB default cache rationale (`#220`).

## Guardrails (do not regress)

- **Upstream Node `v24.23.0` parity:** `suite-v1 >= 793/927` (`0` regressions), `suite-v2 >= 489/636`, `conformance:diff -- --strict` at `75/75`, `conformance:census -- --check` green.
- **Real-world compat:** `conformance:compat >= 24/24` core workloads passing (`usedOmitOptional: false`).
- **Footprint & boundaries:** `@inbrowser/node` packed tarball `<= 2.30 MB`, `process_inline_wasm_base64_chars === 0`, `bun run smoke` green, zero required third-party deps on `@inbrowser/node`, `@inbrowser/driver`, or default `@inbrowser/agent`.

## Prioritization filter

Any proposed task outside items 1-4 must clear all four checks before coding starts:

1. **Unlock:** Unblocks a class of real apps or a core user journey (not one obscure API edge case).
2. **Evidence:** Backed by a failing golden workload, measured benchmark/size regression, security/isolation bug, or real user/PR report.
3. **Leverage:** Removes default-path friction rather than polishing an opt-in corner.
4. **Finite exit criterion:** Names a concrete passing test or numeric target up front.

## Explicit non-goals (this cycle)

- Grinding the remaining `147` out-of-scope `suite-v2` failures or `121` `suite-v1` failures unless a golden workload or real user hits a specific gap.
- Raw TCP/TLS/HTTP2/dgram sockets, native `.node` addons, or separate-realm V8 `vm` emulation (documented in `packages/node/docs/guide/limits.md`).
- Adding new `@inbrowser/*` packages or collapsing existing package boundaries.
- Changing the default `'indexeddb'` package cache backend without a worker `createSyncAccessHandle()` / packed-blob benchmark beating IndexedDB in `bench:install`.

## Review trigger

Revisit and rewrite this file once Bet C items 1-4 meet their exit criteria, before cutting the next coordinated minor release, or if the product thesis changes.
