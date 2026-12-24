# Priorities

Source of truth for active engineering focus across the `@inbrowser/*` monorepo. Read this before proposing or starting new work.

## Current thesis

Turn the real-LLM in-browser coding agent loop (`@inbrowser/model` + `@inbrowser/agent` + `@inbrowser/sandbox/node` + `@inbrowser/node` + `@inbrowser/driver`) from a scripted-model demo into a multimodal, cross-browser, day-one-embeddable stack that external developers can trust with live BYOK providers.

## Active focus (Bet D)

1. **Fix binary/bloated tool-result serialization & add multimodal screenshot support (`@inbrowser/model`, `@inbrowser/agent`, `@inbrowser/driver`):** Stop `strategy.ts` from JSON-expanding `ui_capture`'s `Uint8Array` bytes and duplicating raw `ui_observe`/`ui_act` `data` payloads alongside compact YAML summaries, and extend `ModelMessage` so vision-capable providers (Gemini, OpenRouter/OAI, Anthropic) receive real screenshot images while host UIs still receive `result.data`.
   - *Done when:* Binary bytes are never expanded in `resultJson`, duplicate raw driver `data` is omitted from prompt serialization, multimodal image parts are wired and unit-tested across Gemini, OpenRouter, and Anthropic, and a mock-HTTP agent turn delivers a `ui_capture` PNG to the model without context blowup.
2. **Harden the real BYOK coding-agent loop & wire missing stack features (`examples/coding-agent-browser`, `@inbrowser/model`, `@inbrowser/agent`):** Validate every `@inbrowser/sandbox/node` and `@inbrowser/driver` tool schema against all provider wire encoders (including strict Firebase AI Logic `rejectUnsupported: true`), wire opt-in `createNpmPackageService` into `examples/coding-agent-browser`, and run `examples/coding-agent-browser/test/` in CI.
   - *Done when:* Cross-provider tool-schema tests and example unit tests run in CI, `examples/coding-agent-browser` can install a package by name via the opt-in npm resolver, and a mocked-wire BYOK E2E test passes end-to-end for both Gemini and OpenRouter error/success paths.
3. **Gate Firefox and measure WebKit in CI (`.github/workflows/ci.yml`, `packages/node`):** Protect the newly passing Firefox `146` `6/6` smoke matrix against regressions and measure Playwright WebKit `26.0` on a runner with WebKit system libraries installed.
   - *Done when:* GitHub Actions runs `smoke:browsers` for Firefox as a blocking check and records measured WebKit results (fixing any small classic-SW-sized blocker or documenting explicit WebKit gates in `packages/node/docs/guide/limits.md`).
4. **Close docs/site drift and ship the coordinated stack release (`README.md`, `site/`, `@inbrowser/model`, `@inbrowser/agent`, `@inbrowser/driver`):** Sync package version tables and docs site content (last updated Dec 11, predating `@inbrowser/sandbox/node`, `createNpmPackageService`, 3-origin `examples/coding-agent-browser`, and Firefox support) and cut a coordinated release covering the multimodal `model`/`agent` changes and PR `#229`'s Gemini `driver` fix.
   - *Done when:* Root `README.md`, `AGENTS.md`, and `site/` reflect current packages and quick-start flows, `bun run --cwd site build` + `bun run typecheck` pass, and updated tarballs pass `bun run smoke`.

## Completed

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

- **Upstream Node `v24.23.0` parity:** `suite-v1 >= 793/927` (`0` regressions), `suite-v2 >= 489/636`, `conformance:diff -- --strict` at `75/75`, `conformance:census -- --check` green.
- **Real-world compat & browsers:** `conformance:compat >= 24/24` core workloads passing (`usedOmitOptional: false`), Chromium `6/6` + Firefox `6/6` in `smoke:browsers`.
- **Performance & footprint:** `bench:runtime` geomean `<= 19.0 ms` (no regression vs `v0.12.0`'s `18.117 ms`), `@inbrowser/node` packed tarball `<= 2.30 MB`, `process_inline_wasm_base64_chars === 0`, `bun run smoke` green, zero required third-party deps on `@inbrowser/node`, `@inbrowser/driver`, or default `@inbrowser/agent`.

## Prioritization filter

Any proposed task outside items 1-4 must clear all four checks before coding starts:

1. **Unlock:** Unblocks a class of real apps or a core user journey (not one obscure API edge case).
2. **Evidence:** Backed by a failing golden workload, measured benchmark/size regression, security/isolation bug, or real user/PR report.
3. **Leverage:** Removes default-path friction rather than polishing an opt-in corner.
4. **Finite exit criterion:** Names a concrete passing test or numeric target up front.

## Explicit non-goals (this cycle)

- Grinding the remaining `147` out-of-scope `suite-v2` failures or `121` `suite-v1` failures unless a golden workload or real user hits a specific gap.
- Raw TCP/TLS/HTTP2/dgram sockets, native `.node` addons (including Vite 7+/rolldown native bindings), or separate-realm V8 `vm` emulation (documented in `packages/node/docs/guide/limits.md`).
- Adding new `@inbrowser/*` packages or collapsing existing package boundaries.
- Changing the default `'indexeddb'` package cache backend without a worker `createSyncAccessHandle()` / packed-blob benchmark beating IndexedDB in `bench:install`.
- Deep `@inbrowser/node` spawn/preview/bundle-size optimization (`lifecycle.spawn_*`, `http.preview_50_small`, `process.js` trimming) unless a guardrail regresses -- parked for Bet E.

## Review trigger

Revisit and rewrite this file once Bet D items 1-4 meet their exit criteria, before cutting the next coordinated release, or if external user feedback shifts the product thesis.
