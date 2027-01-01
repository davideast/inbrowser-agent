# `@inbrowser/node`

Browser-isolated Node.js `24.23` container runtime for the `@inbrowser` stack.

Guest CommonJS and ES module programs run inside dedicated browser Web Workers while a separate kernel Worker owns a shared in-memory POSIX filesystem (`memfs`) synchronized across Workers with `SharedArrayBuffer` and `Atomics`. A Service Worker serves process-scoped ES module graphs and routes browser HTTP, streaming SSR, SSE, and WebSocket requests into guest Node servers.

`@inbrowser/node` is not a hardened hostile-code sandbox: guest code shares its process Worker with guest-side shims, unbridged `fetch` and standard Web APIs, and resource exhaustion is bounded by explicit limits plus cooperative abort and Worker termination rather than preemptive OS isolation. In default prefix mode preview documents also share the host origin. To isolate the parent embedder origin's DOM, cookies, `localStorage`, IndexedDB, and OPFS from guest Workers and preview documents, pair `SandboxContainer` with per-origin previews (`BootOptions.preview.origin`); see [threat-model.md](docs/reference/threat-model.md).

## Install

```bash
bun add @inbrowser/node
```

`@inbrowser/node` ships self-contained browser bundles and on-demand WebAssembly sidecars in `dist/` with **zero runtime npm dependencies**.

## Quick start

Serve your host page and `@inbrowser/node/assets/*` from a cross-origin-isolated origin (`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`, plus `Service-Worker-Allowed: /` if `sw.js` is served from a subdirectory):

```ts
import { BrowserContainer } from '@inbrowser/node';

const container = await BrowserContainer.boot({
  assetBaseURL: '/engine/',
});

await container.mount({
  '/server.mjs': `
    import http from 'node:http';
    import { DatabaseSync } from 'node:sqlite';

    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE greetings (msg TEXT); INSERT INTO greetings VALUES ("Hello from BrowserContainer");');
    const row = db.prepare('SELECT msg FROM greetings').get();

    http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(row));
    }).listen(3000);
  `,
});

const server = await container.spawn('node', ['/server.mjs']);
const previewUrl = await container.preview(3000);
const res = await fetch(previewUrl);
console.log(await res.json()); // { msg: 'Hello from BrowserContainer' }

await server.kill();
await server.exit;
await container.teardown();
```

When your host app already owns the root Service Worker, install the runtime handler inside your Service Worker via `@inbrowser/node/service-worker` and boot with `serviceWorker: 'existing'`:

```ts
import { installRuntimeServiceWorker } from '@inbrowser/node/service-worker';

installRuntimeServiceWorker();
```

## Entrypoints

| Subpath | Purpose |
| --- | --- |
| `@inbrowser/node` | `BrowserContainer`, `ContainerProcess`, `SandboxContainer`, `connectSandboxContainer`, `installSandboxHost` (also aliased as `serveSandboxHost`), `SANDBOX_PROTOCOL_VERSION`, `DEFAULT_RESOURCE_POLICY`, `resolveResourcePolicy`, `UNBOUNDED`, typed error classes (`RuntimeError`, `UnsupportedError`, `LimitError`, `ChannelError`, `LifecycleError`), `clearPackageCache` and package-cache store factories/resolver, `CONTEXT_ESBUILD_WASM_VERSION`, `SEEK_*`, and TypeScript types (see `dist/types/index.d.ts` for the full set). |
| `@inbrowser/node/service-worker` | `installRuntimeServiceWorker()` and `isRuntimeRequest(request)` for composing with an existing root Service Worker (`serviceWorker: 'existing'`). |
| `@inbrowser/node/sandbox-host` | Narrow cross-origin sandbox iframe host subpath: `installSandboxHost(options)` with required `allowedParentOrigins`, `SANDBOX_PROTOCOL_VERSION`, and host option/handle types. (Import `SandboxContainer` in parent pages from the root `@inbrowser/node` entrypoint.) |
| `@inbrowser/node/assets/*` | Prebuilt Worker scripts (`kernel.js`, `process.js`, `sync-wait-worker.js`, `sw.js`, `preview-socket.js`, `context-compiler-worker.js`), shared `chunk-*.js` ESM modules, and lazy WebAssembly sidecars (`sqlite.wasm`, `zlib-brotli.wasm`, `zlib-zstd.wasm`; `context-esbuild.wasm` is externalized via `BootOptions.contextCompilerWasmURL` using the exact optional-peer `esbuild-wasm` version exported as `CONTEXT_ESBUILD_WASM_VERSION`, or opted in via `build:context-wasm`). |
| `@inbrowser/node/preview-origin/*` | Static assets (`__inbrowser_preview_sw.js`, `__inbrowser__/bridge.html`, `__inbrowser__/unavailable.html`) for dedicated per-origin preview domains. |

## Capabilities

- **Kernel & POSIX VFS**: Shared volume across processes with structural lookup, synchronous v5 binary syscalls over `SharedArrayBuffer` + `Atomics`, byte/inode/descriptor quotas, owner permission bits, `fs` / `fs/promises` (`glob`, `cp`, `watch`, `watchFile`, `openAsBlob`, streams), snapshots, IndexedDB and OPFS persistence, transactional `install()` rollback/prune, and `container.fs` host operations.
- **CJS, ESM & TS loader**: Node `24.23` `exports`/`imports` resolution, Service-Worker-backed ES module graphs with live bindings and top-level `await`, `with { type: 'json' }` attributes, direct TypeScript type stripping (`process.features.typescript === 'strip'`), customization `registerHooks`, and CJS named-export detection.
- **Processes, shell & threads**: Independently terminable process Workers (`spawn`, `fork` with structured IPC, `exec`) with flow-controlled stdio, scoped `sh -c`, `node:wasi`, and file-backed or eval `worker_threads`.
- **HTTP, streaming SSR, SSE & WebSockets**: `node:http` servers (`https.createServer` is `ENOSYS`; `node:https` is outbound/client), bidirectional streaming request/response windows, WebSocket upgrades, per-origin previews (`BootOptions.preview.origin`), `PreviewOptions.clientScript` + `onPreviewClient` `MessagePort` channels, and Fetch-backed outbound HTTP (`httpAgentMode: 'fetch'`) with request bodies and host/port egress policies.
- **Builtins & lazy WASM codecs**: `node:stream` and full Web Streams adapters (`Readable` / `Writable` / `Duplex` `.toWeb` and `.fromWeb`), `node:zlib` (`gzip`, `deflate`, `brotli`, `zstd`), `node:sqlite` (`DatabaseSync`, `StatementSync`, UDFs, sessions, backups), `node:crypto` (WebCrypto + ciphers/signing/KDFs/DH/X509 + constant-time `timingSafeEqual`), `node:v8` serializer, `node:test` runner, and opt-in `asyncContext: 'experimental'` (`AsyncLocalStorage`).
- **3-origin isolation**: `SandboxContainer` + `installSandboxHost` isolates the parent embedder origin, the Worker/IndexedDB/OPFS sandbox host origin, and per-port preview origins.

## Documentation

- [Embedding & hosting guide](docs/guide/README.md)
- [Supported surface & deliberate limits](docs/guide/limits.md)
- [Architecture reference](docs/reference/architecture.md)
- [Resource policy](docs/reference/resource-policy.md)
- [Threat model & security posture](docs/reference/threat-model.md)

## Development

From the monorepo root:

```bash
bun run --cwd packages/node typecheck
bun run --cwd packages/node build
bun run --cwd packages/node test
(cd packages/node && npx playwright install chromium)
bun run --cwd packages/node test:e2e
bun run --cwd packages/node conformance:diff -- --strict
```

`test:e2e` and differential conformance (`conformance/README.md`, requires `NODE_ORACLE_BIN` pointing at `v24.23.0` if system Node or `~/.local/node-v24.23.0/bin/node` differs) load from `dist/`, so build first. Both also run as strict CI gates. Use `bun run --cwd packages/node bench:size` for tarball/cold-boot footprint checks, `bench:app` (`benchmarks/README.md`) for the Astro app-level work-count, timing, memory, and A/B benchmark, and `test:coverage` for Vitest v8 coverage.

MIT licensed. Built `dist/` artifacts include `LICENSE` and `THIRD_PARTY_NOTICES.txt` covering bundled runtime shims and vendored Node.js pure-JS modules.
