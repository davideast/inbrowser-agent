# `@inbrowser/node`

Browser-isolated Node.js `24.23` container runtime for the `@inbrowser` monorepo.

## Architecture invariants

Read [docs/reference/architecture.md](docs/reference/architecture.md), [docs/guide/limits.md](docs/guide/limits.md), and [docs/reference/threat-model.md](docs/reference/threat-model.md) before changing runtime code.

- **Strict Worker boundaries** (AST + import-graph checked by `scripts/check-boundaries.mjs` on every `build`, plus esbuild/smoke bundling):
  - Only `src/kernel.ts` may import `memfs`, and no other source imports `./kernel`. Guest processes never touch `memfs` directly; all VFS access crosses the syscall channel and kernel validation.
  - Browser runtime sources under `src/**` must never import `node:*` host modules or unshimmed bare Node builtins or rely on a Node-host fallback. `eval`/`new Function`/dynamic guest import stay confined to `loader.ts` (and compile-forwarding `globalThis.eval` to `context-compiler.ts`).
  - `src/index.ts` (runtime entry), `src/service-worker.ts`/`sw.ts`, and sandbox client/host stay decoupled from guest-process/loader/builtin internals; `process.js` is loaded cross-boundary via `new Worker(...)`.
- **Zero runtime npm dependencies**: `scripts/build.mjs` bundles browser shims and the 31 pure-JS files under `vendor/node-v24.23.0/lib/` into minified `dist/` entries plus shared `chunk-*.js` ESM chunks, copies the three core lazy WebAssembly sidecars (`sqlite.wasm`, `zlib-brotli.wasm`, `zlib-zstd.wasm`), and generates `dist/THIRD_PARTY_NOTICES.txt`. Sourcemaps (`--sourcemap` / `build:debug`) and the experimental async-context compiler WASM (`context-esbuild.wasm`, `--include-context-wasm` / `build:context-wasm`, or supplied at runtime via `BootOptions.contextCompilerWasmURL` pinned to `CONTEXT_ESBUILD_WASM_VERSION`) are opt-in and excluded from the default npm tarball. Keep `dependencies` absent so consumer installs stay zero-bloat, and ensure `dist/types/**` emits zero bare imports to dev-only shim packages.
- **Lazy WASM cold boot**: Never compile or instantiate heavy WASM sidecars (`sqlite.wasm`, `zlib-brotli.wasm`, `zlib-zstd.wasm`, or opt-in `context-esbuild.wasm`) during cold Worker boot; load them lazily on first module/codec use.
- **Honest boundaries**: Unsupported APIs fail explicitly with `ENOSYS` or Node-compatible error codes rather than silent no-ops. Do not claim untrusted-code isolation inside a guest Worker realm; cross-origin isolation of host DOM/storage requires `SandboxContainer` + per-origin previews (`BootOptions.preview.origin`).
- **Pre-release carve-out for persisted origin state**: API-level deprecated aliases/removed `resources` keys stay deleted per the root no-shims rule, but on-origin browser storage (for example IndexedDB `onupgradeneeded` from v1/v2 to v3 tarball metadata, and OPFS blob validation/eviction) does version-gated self-healing upgrades so deploying a newer embedder does not strand or break reload/install persistence on a user's profile.

## Verification

```bash
bun run --cwd packages/node typecheck
bun run --cwd packages/node build
bun run --cwd packages/node test
PORT=4670 bun run --cwd packages/node test:e2e
bun run --cwd packages/node conformance:diff -- --strict
bun run --cwd packages/node bench:size
```
