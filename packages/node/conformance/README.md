# `@inbrowser/node` Node `v24.23.0` Conformance Registry

This directory holds the machine-readable Node.js `v24.23.0` (Krypton LTS) oracle census, per-row conformance registry, runnable differential probes, and live comparator for `@inbrowser/node`.

It is excluded from the published npm tarball (`package.json` `files` only ships `dist`, docs, and metadata).

## Layout

- `oracle/census-v24.23.0.json` - Frozen introspection snapshot captured from the pinned native Node `v24.23.0` binary (49 builtins, 72 `builtinModules`, `process.features`, globals, ES2025/V8 13.6 built-ins).
- `rows/<surface>/<slug>.json` - One JSON file per conformance row so parallel branches never conflict on a monolithic table.
- `probes/*.mjs` - Deterministic guest scripts run identically in pinned native Node `v24.23.0` and inside `BrowserContainer` in headless Chromium.
- `scripts/capture-census.mjs` - Regenerates the static API census from the running Node binary.
- `scripts/run-diff.mjs` - Validates all row files, runs differential probes live against `NODE_ORACLE_BIN` (defaults to current Node if `v24.23.0`, else `~/.local/node-v24.23.0/bin/node`) and Chromium (or Firefox via `--browser firefox`), and outputs a JSON scorecard with `conforming_rows`. `--strict` (used in `node-e2e` CI) fails non-zero on any mismatch, failure, diverged, or unverified tracked row. Also accepts `--rows-dir DIR`, `--boot-options JSON`, and `--strict-no-regress` (executes every tracked row, rejects `unverified` rows and any `conforms` regression, allows declared `diverged` rows, and reports `newly_matching`).
- `async-context/rows/async-context/<slug>.json` and `async-context/probes/*.{cjs,mjs}` - Separate differential parity suite for `asyncContext: 'experimental'` (see below).

## Row statuses

- `conforms` - Requires a runnable `probe` under `probes/` whose browser output matches pinned Node `v24.23.0`.
- `diverged` - Verified behavioral difference against pinned Node `v24.23.0`.
- `unverified` - Tracked surface that has not yet been proven with a differential probe.
- `enosys-intentional` - Documented deliberate browser limitation (for example raw `node:tls` sockets, `node:http2` sessions, `node:dgram`, wire `node:dns`, wasm32 oversized compression windows, and native C++ addons). Excluded from `tracked_rows` and `conforming_rows`. Currently all tracked rows are conforming.

## Usage

Build `dist/` and install Playwright Chromium first:

```bash
bun run --cwd packages/node build
(cd packages/node && npx playwright install chromium)

# Validate registry schema only (fast, no browser)
bun run --cwd packages/node conformance:diff -- --validate-only

# Run live strict differential probes against pinned Node v24.23.0 and Chromium
PORT=4680 NODE_ORACLE_BIN="$HOME/.local/node-v24.23.0/bin/node" \
  bun run --cwd packages/node conformance:diff -- --strict
```

## Experimental `asyncContext` parity suites

Two separate suites track `asyncContext: 'experimental'` parity against Node `v24.23.0` while keeping known failures visible without weakening the blocking `conformance:diff -- --strict` gate (which rejects any `diverged` row) or modifying upstream `v1`/`v2`:

- **Differential probes (`async-context/`):** 27 rows (26 `.cjs` probes plus `esm-top-level-await.mjs`), currently 15 `conforms` and 12 `diverged` in Chromium (12/27 in Firefox: `esm-top-level-await` hits the known guest `.mjs` entry failure, `stack-traces-lines` reports unmapped lines because Firefox lacks `Error.prepareStackTrace`, and `http-request-isolation` matches all ALS stores but receives empty POST bodies through preview). Probes use `.cjs` entries so they can also run under `--browser firefox`, where guest `.mjs` entry currently fails. Covers thenables, `Promise` subclasses/identity/v24 statics, async generators, `for await`, `await using`, class/object async methods, async arrow lexical bindings, parameter defaults and non-keyword `async`/`await`, nested `run`/`enterWith`/`exit`, `try`/`catch`/`finally`, sync throw vs reject, unhandled rejections, stack lines/columns, `Function.prototype.toString`, `eval`/`AsyncFunction`/`vm`, `require()` of async ESM, ESM top-level await, `worker_threads`, HTTP request isolation (`http-preview`), streams, `createHook` lifecycle and exact `PROMISE` traces, and microtask ordering.
- **Upstream Node tests (`upstream/suite-async-context.json` / `baseline-async-context.json`):** 83 of 145 scanned files from `test/parallel/test-{async-local-storage,als,async-hooks,asyncresource}-*` (40 included) and `test/async-hooks/test-*` (43 included), all passing non-skipped on pinned Linux Node `v24.23.0` without extra flags. The 62 excluded files require `--expose-internals`, `--expose-gc`, `--no-async-context-frame`, native handle wraps, `test/fixtures`, or unsupported raw-socket/network modules (`net`, `dgram`, `dns`, `tls`, `http2`, or UDP flags). Currently 64 passing and 19 failing (recorded in `baseline-async-context.json` under `failing`, including 9 HTTP loopback/agent failures and 10 `async_hooks`/ALS failures). `run-upstream.mjs` accepts `--boot-options JSON`, `--browser chromium|firefox`, and object-format suites (`{ bootOptions, timeoutMs, tests }`), and serves `esbuild-wasm/esbuild.wasm` automatically when `dist/context-esbuild.wasm` is absent.

```bash
PORT=4680 NODE_ORACLE_BIN="$HOME/.local/node-v24.23.0/bin/node" \
  bun run --cwd packages/node conformance:diff:async-context -- --strict-no-regress
PORT=4680 NODE_ORACLE_BIN="$HOME/.local/node-v24.23.0/bin/node" \
  bun run --cwd packages/node conformance:diff:async-context -- --browser firefox
bun run --cwd packages/node conformance:upstream:async-context -- --strict-no-regress
```

## Upstream `test/parallel` burn-down

`upstream/run-upstream.mjs` fetches `node-v24.23.0.tar.gz` (SHA-256 pinned, cached under `~/.cache/inbrowser-upstream/` and not committed), injects a tiny `test/common` adapter prelude, and executes frozen subsets of real upstream `test/parallel/*.js` cases (fixture-free, no internals/`// Flags:`/raw-socket/https, every entry passes non-skipped on pinned Linux `v24.23.0`) each in a fresh `BrowserContainer` with `pr.kill()` + crash/hard-timeout recovery. `suite-v1.json` / `baseline-v1.json` track the frozen 927-test core wave, and `suite-v2.json` / `baseline-v2.json` track an additional 636-test wave across `worker_threads`, `child_process`, `process`, `vm`, `repl`, `domain`, `diagnostics_channel`, `node:test`, `perf_hooks`, and `v8`. A test counts as `ok` iff exit 0 and no `1..0 # Skipped`. Not wired into CI (downloads ~113 MB on cold cache and runs ~2.5-3.5 min per suite headless).

```bash
bun run --cwd packages/node conformance:upstream -- --strict-no-regress
bun run --cwd packages/node conformance:upstream:v2 -- --strict-no-regress
bun run --cwd packages/node conformance:upstream -- --filter "^test-url-" --verbose
```

## Real-world npm compatibility suite

`compat/run-compat.mjs` runs pinned real-world npm workloads from `compat/workloads.mjs` end to end in headless Chromium through `BrowserContainer.install()`, `spawn()`, and (for HTTP/WebSocket servers) `preview()`. Lockfiles (v3, generated with `npm install --package-lock-only --ignore-scripts`) and fetched `registry.npmjs.org` tarballs are cached under `~/.cache/inbrowser-compat/` (not committed); pass `--live` to bypass the read-through proxy and fetch straight from `registry.npmjs.org` under `COEP: require-corp`. When a default install fails with `ENOSYS`, it retries with `omitOptional: true` and records both outcomes. `compat/baseline-v1.json` tracks passing workloads on `main`; excluded from the npm tarball and CI.

```bash
bun run --cwd packages/node conformance:compat -- --strict-no-regress
bun run --cwd packages/node conformance:compat -- --live --filter "^zod$"
```
