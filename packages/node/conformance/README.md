# `@inbrowser/node` Node `v24.23.0` Conformance Registry

This directory holds the machine-readable Node.js `v24.23.0` (Krypton LTS) oracle census, per-row conformance registry, runnable differential probes, and live comparator for `@inbrowser/node`.

It is excluded from the published npm tarball (`package.json` `files` only ships `dist`, docs, and metadata).

## Layout

- `oracle/census-v24.23.0.json` - Frozen introspection snapshot captured from the pinned native Node `v24.23.0` binary (49 builtins, 72 `builtinModules`, `process.features`, globals, ES2025/V8 13.6 built-ins).
- `rows/<surface>/<slug>.json` - One JSON file per conformance row so parallel branches never conflict on a monolithic table.
- `probes/*.mjs` - Deterministic guest scripts run identically in pinned native Node `v24.23.0` and inside `BrowserContainer` in headless Chromium.
- `scripts/capture-census.mjs` - Regenerates the static API census from the running Node binary.
- `scripts/run-diff.mjs` - Validates all row files, runs differential probes live against `NODE_ORACLE_BIN` (defaults to current Node if `v24.23.0`, else `~/.local/node-v24.23.0/bin/node`) and Chromium, and outputs a JSON scorecard with `conforming_rows`. `--strict` (used in `node-e2e` CI) fails non-zero on any mismatch, failure, diverged, or unverified tracked row.

## Row statuses

- `conforms` - Requires a runnable `probe` under `probes/` whose browser output matches pinned Node `v24.23.0`.
- `diverged` - Verified behavioral difference against pinned Node `v24.23.0`.
- `unverified` - Tracked surface that has not yet been proven with a differential probe.
- `enosys-intentional` - Documented deliberate browser limitation (for example synchronous `require(esm)`, raw `node:tls` sockets, `node:http2` sessions, `node:dgram`, wire `node:dns`, wasm32 oversized compression windows, and native C++ addons). Excluded from `tracked_rows` and `conforming_rows`. Currently all tracked rows are conforming.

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
