# `@inbrowser/node` Node `v24.23.0` Conformance Registry

This directory holds the machine-readable Node.js `v24.23.0` (Krypton LTS) oracle census, per-row conformance registry, runnable differential probes, and live comparator for `@inbrowser/node`.

It is excluded from the published npm tarball (`package.json` `files` only ships `dist`, docs, and metadata).

## Layout

- `oracle/census-v24.23.0.json` - Frozen introspection snapshot captured from the pinned native Node `v24.23.0` binary (49 builtins, 72 `builtinModules`, `process.features`, globals, ES2025/V8 13.6 built-ins).
- `rows/<surface>/<slug>.json` - One JSON file per conformance row so parallel branches never conflict on a monolithic table.
- `probes/*.mjs` - Deterministic guest scripts run identically in pinned native Node `v24.23.0` and inside `BrowserContainer` in headless Chromium.
- `scripts/capture-census.mjs` - Regenerates the static API census from the running Node binary.
- `scripts/run-diff.mjs` - Validates all row files, runs differential probes live against `NODE_ORACLE_BIN` (default `~/.local/node-v24.23.0/bin/node`) and Chromium, and outputs a JSON scorecard with `conforming_rows`.

## Row statuses

- `conforms` - Requires a runnable `probe` under `probes/` whose browser output matches pinned Node `v24.23.0`.
- `diverged` - Verified behavioral difference against pinned Node `v24.23.0`.
- `unverified` - Tracked surface that has not yet been proven with a differential probe.
- `enosys-intentional` - Documented deliberate browser limitation (for example synchronous `require(esm)` in Phase 1, raw `node:tls` sockets, `node:http2` sessions, `node:dgram`, wire `node:dns`, and native C++ addons). Excluded from `tracked_rows` and `conforming_rows`.

## Usage

```bash
# Validate registry schema only (fast, no browser)
node conformance/scripts/run-diff.mjs --validate-only

# Run live differential probes against pinned Node v24.23.0 and Chromium
PORT=4680 NODE_ORACLE_BIN="$HOME/.local/node-v24.23.0/bin/node" \
  bun run --cwd packages/node conformance:diff
```
