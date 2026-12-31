# Guide: embedding and hosting `@inbrowser/node`

This guide covers what `@inbrowser/node` provides, what headers and static assets a host application serves, and how to use `BrowserContainer` and `SandboxContainer`. What is supported and where it stops is documented in [limits.md](limits.md).

## What it is

The browser's JavaScript engine executes guest CommonJS and ESM code in dedicated process Workers, while a separate kernel Worker owns a shared in-memory POSIX filesystem. Synchronous syscalls cross the Worker boundary over `SharedArrayBuffer` and `Atomics`. A Service Worker serves process-scoped ES module graphs and routes browser HTTP, streaming SSR, SSE, and WebSocket traffic into guest Node servers.

It is not a hardened hostile-code sandbox: guest code shares its process Worker with guest-side shims and unbridged standard Web APIs (including raw `fetch`, unless constrained by Worker CSP `connect-src`), and per-Worker CPU/heap are bounded by `kill()` / `teardown()` rather than preemptive OS quotas. In default prefix mode preview documents also share the host origin. To isolate the parent embedder origin's DOM, cookies, `localStorage`, IndexedDB, and OPFS from guest Workers and preview documents, pair `SandboxContainer` with per-origin previews (`BootOptions.preview.origin`); see [threat-model.md](../reference/threat-model.md).

## Hosting requirements

- Serve the host page and runtime Worker scripts with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
- The Service Worker requires root scope (`/`). If `sw.js` is hosted under a nested directory, serve it with `Service-Worker-Allowed: /`.
- `BrowserContainer.boot({ assetBaseURL: '/engine/' })` loads the prebuilt Worker scripts (`kernel.js`, `process.js`, `sync-wait-worker.js`, `sw.js`, `preview-socket.js`, `context-compiler-worker.js`), shared `chunk-*.js` ESM chunks, and on-demand sidecar WebAssembly binaries (`sqlite.wasm`, `zlib-brotli.wasm`, `zlib-zstd.wasm` -- exported as `@inbrowser/node/assets/*` and served as `application/wasm`) from a same-origin directory. The host validates same-origin placement before any Worker starts. When enabling `asyncContext: 'experimental'`, pass `BootOptions.contextCompilerWasmURL` pointing to `esbuild-wasm/esbuild.wasm` from `esbuild-wasm` pinned exactly to `CONTEXT_ESBUILD_WASM_VERSION` / the optional peerDependency (the bundled worker glue enforces exact host/binary `--service` pairing and init fail-fast probes it; or build locally with `bun run --cwd packages/node build:context-wasm` to co-locate `context-esbuild.wasm`). Default builds omit `.js.map` sourcemaps from the npm tarball; use `build:debug` (`--sourcemap`) when debugging locally.
- Import the runtime from `@inbrowser/node`. When the host application already owns its root Service Worker, import `installRuntimeServiceWorker()` and `isRuntimeRequest(request)` (takes the fetch `Request`; host handlers must defer `true` cases) from `@inbrowser/node/service-worker` inside that Service Worker and boot with `serviceWorker: 'existing'`. The default `serviceWorker: 'register'` registers `sw.js` automatically; compatible `controllerchange` replacements (new worker passes probe and register handshake) rebind in place, while incompatible takeovers or a missing controller tear down.

```ts
import { BrowserContainer } from '@inbrowser/node';

const container = await BrowserContainer.boot({ assetBaseURL: '/engine/' });
await container.mount({ '/hello.cjs': "console.log('hi')" });
const proc = await container.spawn('node', ['/hello.cjs']);
console.log(await proc.exit, proc.stdoutText);
await container.teardown();
```

## `BrowserContainer` API

| Member | What it does |
| --- | --- |
| `BrowserContainer.boot(options?)` | Starts the kernel Worker and Service Worker and returns a `BrowserContainer`. |
| `mount(files)` | Writes absolute file paths into the VFS. Values are `string`, `Uint8Array`, or `{ data, mode? }` (`0` to `0o7777`; e.g. `0o755` for executable scripts). Invalid entries reject atomically before writing. |
| `spawn('node', [entry, ...args], options?)` | Starts a guest Node process; `spawn('sh', ['-c', command], options?)` runs the scoped shell. Options: `cwd`, `env`, `stdin: 'pipe'`, `terminal`. |
| `preview(port, options?)` | Waits for a guest listener on `port` and returns its preview URL. Options: `requestPath: 'preserve'`, `webSocket`, `clientScript` (injected into non-redirect `text/html` navigations with a `MessagePort` delivered to `onPreviewClient`), `signal` (aborts lookup / bridge open). Forwarding and origin-bridge traffic are gated per previewed port until `unpreview(port)`. |
| `unpreview(port)` | Revokes prefix/origin forwarding and client injection for `port` and evicts its bridge. |
| `onPreviewClient(port, handler)` | Subscribes to `MessagePort` connections opened by `PreviewOptions.clientScript` across preview navigations and reloads (one listener per port); returns an unsubscribe callback. |
| `previewStreams()` | Reports preview exchanges in progress, peak body bytes in flight per direction, and the last transport failure. |
| `resources()` | Reports live process, owned-descriptor, and listener counts. |
| `fs.readFile` / `fs.writeFile` | Host-side asynchronous reads and writes against the canonical VFS. |
| `fs.readdir`, `fs.stat`, `fs.lstat`, `fs.mkdir`, `fs.rename`, `fs.rm` | Host-side directory and metadata operations (`{ type, mode, size }`). |
| `fs.watch(path, { recursive? })` | Returns a `ReadableStream` of VFS change events. |
| `install({ cwd, omitOptional?, cacheBackend?, cacheStore?, signal? })` | Experimental. Installs `registry.npmjs.org` packages from a mounted v3 lockfile into `<cwd>/node_modules` with a bounded concurrent fetch/extract pool, SHA-512 verification, bin symlinks, and a transactional kernel `installCommit` (prune + symlink-ancestor checks + rollback on quota/abort failure). Optional and `devOptional` platform-specific or install-scripted subtrees (`os`/`cpu`/`hasInstallScript`) are pruned automatically without fetching while pure-JS optional deps install by default (`omitOptional: true` omits pure-JS optional deps too; required native/scripted/linked/bundled entries still reject `ENOSYS`). `cacheBackend` selects `'indexeddb'` (default), `'opfs'`, or `'auto'`; `cacheStore` overrides with a custom `PackageCacheStore` or `null` to disable caching (`BrowserContainer` only). `signal` and teardown abort cleanly, including across sandbox RPC (per-RPC budget via `installTimeoutMs`). |
| `snapshot()`, `restore(snapshot)` | Export and replace the VFS of a stopped container. |
| `saveSnapshot(name)`, `restoreSnapshot(name)` | Persist and restore a snapshot through IndexedDB on the container host origin. |
| `checkpoint(name, { startup })`, `recover(name)` | Experimental. Persist VFS contents and startup configuration; `recover` restores files and returns the configuration. |
| `savePackageCache` / `restorePackageCache` / `removePackageCache` | Experimental. Persist, restore, or evict a named guest `/cache` (e.g. cacache) snapshot in IndexedDB. Distinct from `install()`'s automatic per-tarball `cacheBackend` store (LRU-bounded); use top-level `clearPackageCache(backend?, signal?)` or `container.clearPackageCache(backend?)` (also on `SandboxContainer`) to wipe cached tarballs across `'indexeddb'`/`'opfs'`/`'auto'`. |
| `teardown()` | Terminates Workers and settles pending operations cleanly. |
| `ContainerProcess` | `pid`, `exit`, `kill()`, `resize()`, `stdout`, `stderr`, `stdoutText`, `stderrText`, `stdoutTruncatedBytes`, `stderrTruncatedBytes`, `stdoutStream`, `stderrStream`, `stdin`. |

### Boot options

| Option | Meaning |
| --- | --- |
| `assetBaseURL` | Same-origin directory serving `@inbrowser/node/assets/*`. |
| `serviceWorker` | `'register'` (default) or `'existing'`. |
| `asyncContext` | `'experimental'` enables `AsyncLocalStorage`, context-propagating `AsyncResource`, and continuation lowering via `esbuild-wasm`. Without it, `new AsyncLocalStorage()` parses Node 24 constructor options (inactive `defaultValue` reads via `getStore()` and `name`) and `AsyncResource` / `EventEmitterAsyncResource` act as passthroughs (safe because no store or hook can be active), while `AsyncLocalStorage` `run`/`enterWith`/`exit`/`withScope`/`bind`/`snapshot` and `createHook` reject `ENOSYS` before invoking guest work so requests never silently mix state. |
| `contextCompilerWasmURL` | `https:` or same-origin `http:`/relative URL to the `CONTEXT_ESBUILD_WASM_VERSION` `esbuild.wasm` when `asyncContext: 'experimental'`; defaults to `context-esbuild.wasm` beside `context-compiler-worker.js` (absent in published packages unless co-hosted or built via `--include-context-wasm`). |
| `httpAgentMode` | `'socket'` (default) or `'fetch'` (enables full HTTP methods, outbound request bodies, `AbortSignal`, and `Agent` scheduling). |
| `httpAllowedHosts`, `httpBlockedHosts`, `httpEgress` | Outbound guest HTTP/HTTPS host and port allowlist/denylist rules (`EACCES` on disallowed targets). |
| `httpOmitHeaders` | Maps exact HTTP(S) origins to header names omitted from outbound Fetch requests. |
| `packageCacheBackend` | Default persistent tarball cache backend for `install()`: `'indexeddb'` (default, `inbrowser-node:package-cache:v1` schema v3 with bounded LRU metadata), `'opfs'` (host-thread async Origin Private File System under `inbrowser-node/package-cache/v1/tarballs/`), or `'auto'` (OPFS-first with automatic session fallback to IndexedDB on Safari, where host-thread `createWritable()` is absent, or when OPFS raises `SecurityError`, `NotAllowedError`, `NotSupportedError`, or `TypeError`). |
| `resources` | Deep-partial override of `DEFAULT_RESOURCE_POLICY` byte caps, counts, and deadlines; unknown or removed keys and values above per-key maxima are rejected. See [resource-policy.md](../reference/resource-policy.md). |
| `preview` | Opt-in per-origin preview `{ origin: 'https://{container}-{port}.preview.example.com', embedderPolicy?: 'require-corp' }`. `{container}` is an opaque per-preview v4 UUID committed to host/container/port/secret, not `container.id`. Host `/__preview__/` forwarding is disabled while bridges are active, and un-previewed guest listen ports 503 in both modes. |

## Per-origin preview & preview client channel

By default `preview(port)` returns `<host>/__preview__/<container>/<port>/` for apps using relative URLs. Apps with root-relative URLs (`/assets/app.js`, `fetch('/api')`, router `location.pathname`) opt into per-origin previews:

```ts
const container = await BrowserContainer.boot({
  preview: { origin: 'https://{container}-{port}.preview.example.com' },
});
const url = await container.preview(3000, {
  clientScript: `
    window.__inbrowserPreviewPort?.postMessage({ type: 'ready', href: location.href });
  `,
});
```

On every preview origin, serve the three files from `@inbrowser/node/preview-origin/*` with `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: cross-origin`, and `Cache-Control: no-store`:

| Path | Serve |
| --- | --- |
| `/__inbrowser_preview_sw.js` | `__inbrowser_preview_sw.js` (`text/javascript`) |
| `/__inbrowser__/bridge.html` | `__inbrowser__/bridge.html` (`text/html`) |
| any other path | `__inbrowser__/unavailable.html` with status `503` |

When `clientScript` is provided to `preview(port, { clientScript })`, the Service Worker injects the client bootstrap into HTML navigation responses (including non-redirect 4xx/5xx pages and `gzip`/`deflate` HTML decoded when compressed, while leaving non-HTML assets and non-navigation origin fetches untouched) and delivers a connected `MessagePort` (`window.__inbrowserPreviewPort`) to `container.onPreviewClient(port, (clientPort) => ...)` on every top-of-preview navigation; same-preview sub-iframes are suppressed and only one listener per port is permitted. Subscribe `onPreviewClient` before `preview()` (or before navigating) on `SandboxContainer` so async listen propagation precedes loads.

When embedding a cross-origin per-origin preview URL into your page, `sandbox="allow-scripts allow-same-origin allow-forms"` on that iframe is recommended (the distinct preview origin keeps parent isolation intact while denying top-navigation, popups, and modals; omitting `allow-same-origin` would create an opaque origin uncontrolled by `__inbrowser_preview_sw.js`). For untrusted guest code, host `{container}-{port}` previews and sandbox hosts on a separate eTLD+1 from the main app (not `*.preview.yourapp.com`) to avoid same-site cookie tossing.

## 3-origin isolation (`SandboxContainer` + `installSandboxHost`)

`SandboxContainer.boot(sandboxUrl, options)` runs `BrowserContainer`, its Kernel and Process Workers, Service Worker, IndexedDB, and OPFS package cache inside a dedicated cross-origin `<iframe allow="cross-origin-isolated">` host frame (`installSandboxHost({ allowedParentOrigins, bootOptions, allowClientBootOptions, maxSessions })` from `@inbrowser/node/sandbox-host`; options and a non-empty origin list are mandatory). Combined with per-origin previews, the parent embedder origin, the sandbox runtime origin, and each preview origin are mutually isolated across three origins; `installSandboxHost` `bootOptions.preview.origin` is required for sandboxed `preview()` / `onPreviewClient()` (rejected with `ENOTSUP` otherwise, since prefix fallback is unembeddable under COEP and unsafe); see [threat-model.md section 7](../reference/threat-model.md#7-cross-origin-sandbox-host). Privileged `bootOptions` (`preview`, `httpAgentMode`, `httpOmitHeaders`, `assetBaseURL`, `serviceWorker`, `contextCompilerWasmURL`) are host-only and rejected with `EINVAL` if a client supplies them; resource and `httpAllowedHosts`/`httpBlockedHosts`/`httpEgress` overlays can only tighten the host ceilings. Pass `previewOriginValidator` in `SandboxConnectOptions` for defense-in-depth validation of preview reply URLs. Both `BootOptions.packageCacheBackend` and `SandboxContainer.install({ cwd, cacheBackend })` accept `'indexeddb' | 'opfs' | 'auto'` with strict allowlist validation, keeping cached tarballs on the sandbox host origin; when the host sets `bootOptions.packageCacheBackend` (or `allowClientBootOptions: false`), that pinned/default backend takes precedence over both client boot options and per-install `cacheBackend`.

## Package cache backends

`install()` caches verified registry tarballs by SHA-512 SRI integrity digest across runs of `16`-way `url+integrity`-deduplicated downloads. By default it uses IndexedDB (`'indexeddb'`, v3 `tarballs` + `tarball-meta` stores with cumulative LRU eviction bounded by `max(snapshot.packageCacheBytes, install.archiveBytes)` and `4 * install.lockedPackages`; a v2 upgrade clears stale metadata-less blobs but keeps named `packages` data). Pass `packageCacheBackend: 'opfs'` at boot or `cacheBackend: 'opfs'` per install to store tarballs under `inbrowser-node/package-cache/v1/tarballs/t-<sha256>.bin` in the Origin Private File System using host-thread async `createWritable()` and `getFile().arrayBuffer()` (per-batch bounded and clearable via `clearPackageCache`, but without persistent cross-session LRU since OPFS writes have no transactional metadata join). Pass `'auto'` (or instantiate `createAutoPackageCacheStore()`) to probe OPFS lazily once per session and fall back cleanly to IndexedDB in browsers without host-thread `createWritable()` (such as Safari), non-secure origins, or restricted private contexts. Root exports also provide `createIndexedDbPackageCacheStore`, `createOpfsPackageCacheStore`, `createAutoPackageCacheStore`, `resolvePackageCacheStore`, and `clearPackageCache`. Every cached read is still checked against `resources.install.archiveBytes` and re-verified with SHA-512 before hardened tar extraction; oversized or tampered entries are evicted and refetched automatically.

### Default backend rationale (`indexeddb` vs `opfs`)

Measured with `node packages/node/benchmarks/bench-install.mjs --trials 5` (headless Chromium, 24 locked entries, 18 unique tarballs / 129,094 compressed bytes, 484 files, 4 bins, 15 ms simulated latency; 18 HTTP requests cold, 0 warm on all backends):

| Backend | Cold install (median) | Warm install (median) | Total (median) | vs `indexeddb` total |
| --- | ---: | ---: | ---: | ---: |
| `indexeddb` (default) | 133.89 ms | 45.47 ms | 179.23 ms | baseline |
| `opfs` | 151.65 ms | 71.88 ms | 224.41 ms | +25.2% slower |
| `auto` (resolves to OPFS in Chromium) | 146.32 ms | 68.53 ms | 217.28 ms | +21.2% slower |

`'indexeddb'` remains the default because host-thread async OPFS (`createWritable()` / `getFile().arrayBuffer()` per tarball) is slower than batched IndexedDB v3 transactions for both cold (+13.3%) and warm (+58.1%) installs, lacks transactional cross-session LRU metadata eviction, and is unavailable on Safari main threads without fallback. Use `'opfs'` only when a host specifically wants tarball storage outside IndexedDB; revisit this default only if OPFS moves behind a worker `createSyncAccessHandle()` pool or packed-blob layout that beats IndexedDB in `bench:install`.

## Runtime modes

- **Default mode**: Runs guest CJS and ESM directly on the browser JS engine with no lowering pass for JS (TS `*.ts`/`*.mts`/`*.cts` are type-stripped per v24 unflagged `strip`) and import-specifier rewriting plus stub serving for ESM. `AsyncLocalStorage` activation rejects explicitly so concurrent requests never silently mix state.
- **`asyncContext: 'experimental'`**: Enables process-owned async context frames, `AsyncLocalStorage`, `AsyncResource`, and browser-side continuation lowering through `context-compiler-worker.js` (`esbuild-wasm`) so per-request stores propagate across `async`/`await`, timers, streams, and HTTP servers.

## Further reading

- [Supported surface and deliberate limits](limits.md)
- [Architecture reference](../reference/architecture.md)
- [Resource policy](../reference/resource-policy.md)
- [Threat model and security posture](../reference/threat-model.md)
