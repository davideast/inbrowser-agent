# Priorities

Source of truth for active engineering focus across the `@inbrowser/*` monorepo. Read this before proposing or starting new work.

## Current thesis

Prove the full in-browser coding agent loop end-to-end (`@inbrowser/agent` + `@inbrowser/sandbox` + `@inbrowser/node` + `@inbrowser/driver`), and let real friction from that loop -- rather than synthetic API checklists -- drive runtime and tooling work.

## Active focus (current cycle)

1. **Adapt `@inbrowser/node` into `@inbrowser/sandbox` (`@inbrowser/sandbox/node`):** Implement a runtime adapter over `BrowserContainer` / `SandboxContainer` exposing the `Sandbox` contract (`fs`, `runtime.run`, `checkpoints`, `services.packages`, `services.preview`, and `port` events) behind an optional subpath with zero new required dependencies on `@inbrowser/sandbox` root.
   - *Done when:* Unit and Playwright E2E tests prove `createAgentSession` + `@inbrowser/sandbox/node` can edit files, run commands/tests, checkpoint/restore, and expose preview ports, and `bun run smoke` passes with zero extra root deps.
2. **Ship the flagship full-stack coding agent example and golden journey E2E:** Add the first browser example in `examples/` wiring `@inbrowser/agent`, `@inbrowser/sandbox/node`, `@inbrowser/node`, and `@inbrowser/driver` end-to-end (install a real app template, edit code, run tests, boot preview, observe/act/capture live UI, and fix a failing check).
   - *Done when:* Reproducible app lives under `examples/` and an automated Chromium E2E verifies the closed loop without manual workarounds.
3. **Zero-friction default `install()` for modern JS toolchains:** Handle optional platform-specific dependencies gracefully during default `install()` so toolchains like `vite6` and `vitest3` do not fail with `ENOSYS` unless callers opt into `omitOptional`.
   - *Done when:* `conformance:compat` passes `vite6` and `vitest3` on default `install()` (`usedOmitOptional: false`), plus at least one end-to-end dev-server preview + test workflow.
4. **Reclaim `bench:runtime` speed and lock performance guardrails:** Recover `@inbrowser/node` `bench:runtime` from `20.631 ms` (`v0.10.0`) back to `<= 19.2 ms` (`v0.9.0` baseline `19.158 ms`) and make a measured default decision between IndexedDB and OPFS package caching (`bench:install`).
   - *Done when:* `bench:runtime <= 19.2 ms` geomean across 52 cases with zero conformance regressions, and the default cache backend rationale is documented in `packages/node/docs/guide/README.md`.

## Guardrails (do not regress)

- **Upstream Node `v24.23.0` parity:** `suite-v1 >= 793/927` (`0` regressions), `suite-v2 >= 489/636`, `conformance:diff -- --strict` at `75/75`, `conformance:census -- --check` green.
- **Real-world compat:** `conformance:compat >= 23/23` core workloads passing.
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
- Broad Firefox/WebKit parity work before items 1-3 are green in Chromium (evaluate cross-browser matrix at next review).

## Review trigger

Revisit and rewrite this file once items 1-4 meet their exit criteria, before cutting the next coordinated minor release across `@inbrowser/sandbox` and `@inbrowser/node`, or if the product thesis changes.
