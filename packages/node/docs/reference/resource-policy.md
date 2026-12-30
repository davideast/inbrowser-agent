# Resource policy

Every configurable bounded value the runtime enforces - byte caps, counts and deadlines - is named in `src/resource-policy.ts` on `DEFAULT_RESOURCE_POLICY` (83 keys across 9 groups). `resources` is optional on boot and unset keys keep defaults. Structural pre-handshake bounds and wire-format shapes not overridable are listed under [Fixed and code-local limits](#fixed-and-code-local-limits).

```ts
import { BrowserContainer, UNBOUNDED } from '@inbrowser/node';

const container = await BrowserContainer.boot({
  resources: {
    snapshot: { entries: 10 },
    http: { responseBytes: 4 * 1024 * 1024 },
    preview: { responseBytes: UNBOUNDED },
  },
});
```

## Resolution and plumbing

1. `BrowserContainer.boot` calls `resolveResourcePolicy(overrides)` (also exported for embedders, alongside `DEFAULT_RESOURCE_POLICY` and `UNBOUNDED`). Overrides are a deep partial: any subset of groups and keys; `undefined` is ignored.
2. Validation uses Node argument conventions rather than runtime taxonomy (invalid config is a caller mistake pre-boot, not a limit hit): wrong shape, non-number, or unknown group/key (including any removed legacy key/alias such as flat deprecated names or old `channelAckMs`/gzip/unzip/cryptoInit knobs - `REMOVED_LIMITS` is empty/deleted per no-shims) throws `TypeError` `ERR_INVALID_ARG_TYPE`; non-positive/non-safe-integer or above-max throws `RangeError` `ERR_OUT_OF_RANGE`. Messages name the `resources.<group>.<key>` path.
3. Resolution runs before any Worker or SW registration. `installResourcePolicy(policy)` on the host is deferred until connect succeeds (and per-op `installResourcePolicy(this.policy)` refreshes `resourceLimits()` in case another boot happened in the page), so a failed `crossOriginIsolated`/asset/omitHeaders/rpc boot does not clobber global reads.
4. Resolved policy (plus optional resolved `httpEgress` attached via `attachHttpEgressPolicy` onto boot's `resources`) travels on kernel `ready`, every process `boot`, SW `register` and restart `discover`, and preview bridge `port`. Kernel and process use `requireResourcePolicy` (`isResourcePolicy` validates every key present, typed, within unboundable/maxima rules, plus egress shape; failure `EPROTO` rather than fail-open default downgrade); SWs use `policyOrDefault` which rebuilds a clean copy so extra peer payload fields are not retained in owner/host maps. Service workers are multi-tenant so they read limits off the matched owner/target record rather than the realm accessor.
5. `SandboxContainer` client overrides additionally pass through `clampResourceOverrides` (`Math.min(client, hostCeiling)` per key, with `UNBOUNDED` client taking `hostCeiling` which defaults to finite `DEFAULT_RESOURCE_POLICY` preview totals if host omitted them).

### Maxima and `UNBOUNDED`

`RESOURCE_POLICY_MAXIMA` enforces hard upper caps on every key except `UNBOUNDED_LIMITS` (finite unboundable values still require positive safe integers but are not 1 GiB clamped). Defaults by suffix prevent bad `new Uint8Array(limit)` / 32-bit overflow / `setTimeout` wrap:

- `*Ms`: `2_147_483_647` (signed int32 max; larger delays wrap to 1 ms in browsers).
- `*Bytes` and `snapshot.bytes`: `1 GiB`.
- other counts: `16 MiB` (`16_777_216`).

Specific overrides in `SPECIFIC_MAXIMA`: `filesystem.descriptorReadBytes` 64 MiB; `descriptorWriteBytes` and `fileReadBytes` 256 MiB (bound v5 `maxPayloadBytes` burst/reassembly); `maxTotalBytes` 4 GiB; `maxOpenDescriptors` 1 MiB; `modules.contextSourceBytes` 256 MiB and `contextOutputBytes` 1 GiB (growable SAB header is i32 and max reserves address space); `http.responseBytes` 64 MiB; `child.maxProcesses`, `ipcGraphDepth`, `threadGraphDepth` 4096.

`UNBOUNDED` is `Number.POSITIVE_INFINITY`. Only `preview.requestBodyBytes` and `preview.responseBytes` accept it: they are streamed totals where in-flight memory is separately bounded by `requestWindowBytes`/`responseWindowBytes`.

## Configurable defaults

Enforced-in lists file and concept anchors (not volatile line numbers). Limit failures at runtime are `LimitError` `E2BIG`/`ENOSPC`/`EMFILE`/`EAGAIN` etc. with `limit`/`actual` where known (revived across RPC/sandbox); deadline failures `ChannelError` `ETIMEDOUT`.

### syscall

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `syscall.callTimeoutMs` | `5000` (5 s) | `protocol.ts` `Syscalls.call` `Atomics.wait` on kernel and next-chunk pulls (poisons on timeout); `process.ts` + `builtins/v8.ts` `requestPageHeap` `page-memory` sync round-trip. |
| `syscall.kernelRequestTimeoutMs` | `7000` (7 s) | `index.ts` `rpc` host-to-kernel async reply deadline (also therefore bounds `spawn` startup's only blocking RPC: attach). Fork IPC, thread postMessage, child bridge startup and `publish-modules` intentionally have no peer-ack deadline since busy sync guest/host code is valid and queues are bounded below. |

### filesystem

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `filesystem.descriptorReadBytes` | `32 MiB` | `kernel.ts` readSync/stdio capped; `process.ts`/kernel `maxPayloadBytes`; `read-stream.ts`; `sqlite.ts` wasm vfs reads; `wasi.ts` fd_read/pread iov totals. Max 64 MiB. |
| `filesystem.descriptorWriteBytes` | `32 MiB` | `fs.ts` writeSync, large `writeFileSync`/`appendFileSync` single calls; `fs-misc.ts` writev; `kernel.ts` write/writeFile payload + `maxPayloadBytes`; `write-stream.ts`; `child-process.ts` redirected/buffered write sizing; sqlite/wasi write paths. Max 256 MiB. |
| `filesystem.fileReadBytes` | `32 MiB` | `fs.ts` readFileSync/readFile; `kernel.ts` readFileSync and `readdirSync` encoding + `maxPayloadBytes`; `index.ts` host `fs.readFile`. Max 256 MiB. |
| `filesystem.readStreamHighWaterMarkBytes` | `1 MiB` | `read-stream.ts` largest accepted `createReadStream` hwm. |
| `filesystem.maxTotalBytes` | `1 GiB` | `kernel.ts` `VolumeUsage.bytes` `ensureFit` (regular file + symlink logical bytes) -> ENOSPC; `fs-misc.ts` large/truncate pre-checks. Max 4 GiB. |
| `filesystem.maxInodes` | `200000` | `kernel.ts` live file/dir/symlink inode count -> ENOSPC; `install.ts` staged pre-commit `min(maxInodes, 1_000_000)`. |
| `filesystem.maxOpenDescriptors` | `4096` | `kernel.ts` `volume.openFiles` across container -> EMFILE (including WASI `#fds` / `stdio.prepare` opens). Max 1 MiB. |
| `filesystem.processWatchers` | `4096` | `kernel.ts` `watch` per pid. |
| `filesystem.hostWatchers` | `4096` | `kernel.ts` `hostWatch` per container; `sandbox-host.ts` forwards bounded per session. |
| `filesystem.watchQueueEvents` | `256` | `kernel.ts` queued coalesced undelivered/unacked events per host or process watcher (overflow surfaces as watch/stream error and `watch.ack` / stream pull drains). |
| `filesystem.watchQueueBytes` | `1 MiB` | `kernel.ts` queued filename utf8 cost per watcher. |

### modules

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `modules.sourceBytes` | `32 MiB` | `index.ts` `publish-modules` utf8 source and url.length and `spawn-child` thread payload checks; `vm-source.ts` script/compileFunction code; `worker-threads.ts` eval string and filename/url sizing. Large so unbundled framework chunks fit; not a preallocated buffer. |
| `modules.graphBytes` | `128 MiB` | `index.ts` per-process `moduleBytes` (4x source default; reclaimed as SW fetches consume or `unpublish-modules` clears wrappers). |
| `modules.countPerProcess` | `2048` | `index.ts` `process.modules.size + batch` including wrappers. |
| `modules.contextSourceMapBytes` | `32 MiB` | `context-compiler.ts` retained map text for lowered-stack remapping; past bound falls back to compiled positions. |
| `modules.contextSourceBytes` | `32 MiB` | `context-compiler.ts` / `context-compiler-buffer.ts` pre/post rewrite `compile` input gate. Max 256 MiB. |
| `modules.contextOutputBytes` | `128 MiB` | Growable compiler reply SAB ceiling (+ 8-byte header); 4x source default since output carries inline map and transform overhead. Max 1 GiB. |

### http (outbound, plus shared header cap)

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `http.responseBytes` | `8 MiB` | Passed from `process.ts` via `builtins/http.ts`/`http.ts` into fetch-mode `browser-http.ts` decoded chunk accumulation and socket `http-client.ts` response buffering. (Preview fetch/relay reference `preview.responseBytes` instead.) Max 64 MiB. |
| `http.headerBytes` | `64 KiB` | `browser-http.ts` req/res serialized header bytes; `http-client.ts` raw head boundary; also gates `normalizeRequestHeaders` and `readFrame` `maxHeaderBytes` in preview http/socket forwarding (`index.ts`, `preview-bridge.ts`, `preview-fetch.ts`, `preview-relay.ts`, `preview-stream.ts` vs `PREVIEW_HEADER_BYTES` 1 MiB ceiling). |
| `http.clientBodyBytes` | `8 MiB` | `browser-http.ts` outbound `write`/end buffered body; `http-client.ts` socket request/response total-frame sanity (`+ 3 * headerBytes + 16`). |
| `http.agentRequests` | `1024` | `browser-agent.ts` active + free/queued handles per Agent. |

### preview

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `preview.requestBodyBytes` | `1 MiB` (unboundable) | `preview-fetch.ts` (413 pre-dispatch for known/`bodyLength`, mid-stream for uploads), `preview-relay.ts` client-to-guest meter, `index.ts` `forwardHttp` bodyLength guard. |
| `preview.responseBytes` | `64 MiB` (unboundable) | `http.ts` server accepted/pre-head bytes and `reply()` fallback cap; relay + fetch response metering including decompressed output bytes; large default covers unminified dev SSR bundles since window caps residency. See [Preview HTTP transport](architecture.md#preview-http-transport). |
| `preview.requestWindowBytes` | `1 MiB` | `FrameSender`/`WindowMeter` in fetch, relay, guest dispatch; credits on guest consume. `previewStreams()` peak never exceeds it (plus one browser-sized reader chunk at SW edge). |
| `preview.responseWindowBytes` | `1 MiB` | `FrameSender`/`WindowMeter` guest/relay/fetch; credits on page stream pull; `res.write` backpressures. |
| `preview.moduleSourceBytes` | `32 MiB` | `service-worker.ts` `/__modules__/` reply source utf8 (and oversized pathname 414); keep `>= modules.sourceBytes`. |
| `preview.relaysPerContainer` | `64` | `index.ts` `sockets.size + pendingSockets` live WS relays; also informs http `maxStreams = max(1024, relays * 8)`. |

### child

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `child.maxProcesses` | `64` | `index.ts` spawn admission and `kernel.ts` attach, counting threads and top-level/forked/sh-stage guests. Does NOT count unbridged `globalThis.Worker` blob subworkers or up to ~2 internal helpers per guest (sync-wait helper + async-context compiler). Max 4096. |
| `child.outputBytes` | `32 MiB` | Buffered/retained piped child stdout+stderr and deadlock fallback in `child-process.ts` (also caps `exec`/`execSync`/`spawnSync` maxBuffer when smaller than user's); `worker-threads.ts` piped streams; feeds `outputWindow` (`output-pipe.ts` from `index.ts`/`process.ts`/`sandbox-host.ts`). Inherited and drained streaming output is unbounded over process lifetime thanks to `output-ack` flow control. |
| `child.inputQueueBytes` | `32 MiB` | `index.ts` unacked bridge stdin bytes queued awaiting kernel drain; `child-process.ts` pending writes. |
| `child.inputQueueDeliveries` | `1024` | Unacked bridge stdin write count (same sites). |
| `child.stdinChunkBytes` | `32 MiB` | `index.ts` ContainerProcess stdin writer accepted chunk (forwarded in `<= 64 KiB` slices per kernel `stdin.write` packet bound); sandbox `stdin` RPC relay; `child-process.ts` spawnSync/pipe chunking. |
| `child.pipeBytes` | `32 MiB` | `kernel.ts` unread `InputPipe.size` -> paused/`stdin-drain` backpressure for non-bp or pre-EOF; drives `index.ts`/`child-process.ts` thresholds. |
| `child.pendingStdinReads` | `1024` | `stdin.ts` unsatisfied async read requests on guest stdin. |
| `child.terminalInputBytes` | `32 MiB` | `terminal-input.ts` / kernel effective `min(pipeBytes, terminalInputBytes)` for cooked+raw queued plus buffered unterminated line; overflow E2BIG before interrupt/partial state change. |
| `child.terminalLineBytes` | `64 KiB` | `terminal-input.ts` single canonical line before `\n`/EOF. |
| `child.readlineLineBytes` | `64 KiB` | `readline-interface.ts` (used by interactive shell wrapper) AND `builtins/readline.ts` monkey-patches `_ttyWrite`/dumb/line/buffered appends for `node:readline` and repl. Measured in `.length` UTF-16 code units despite the `*Bytes` naming. |
| `child.captureBytes` | `16 MiB` | `index.ts` `OutputCapture` tail per stdout/stderr on host handle; sandbox mirrors `captureBytes` into `SandboxProcess`. |
| `child.outputObserverBytes` | `1 MiB` | `output-channel.ts` stdoutStream/stderrStream hwm + E2BIG-on-overflow (non-fatal to guest); `outputWindow` `floor(obs/2)` component; sandbox relay. |
| `child.shellWords` | `2048` | `shell.ts` lexer word/operator budget. |
| `child.shellScriptBytes` | `64 KiB` | `shell.ts` input utf8. |
| `child.execArgvCount` | `256` | `exec-argv.ts` `parseExecArgv` length at spawn/boot/fork (array holes rejected too). |
| `child.execArgvBytes` | `64 KiB` | `exec-argv.ts` total string bytes of exec args and `NODE_OPTIONS` fallback. |
| `child.randomAllocationBytes` | `32 MiB` | `crypto-random.ts` randomBytes / randomFill / getRandomValues wrapper. Other heap-intensive crypto (e.g. scrypt `maxmem`, prime bits) enforces standard per-API bounds. |
| `child.comparisonBytes` | `32 MiB` | `crypto-compare.ts` `timingSafeEqual` input bound per chunked WASM compare. |
| `child.ipcMessageBytes` | `1 MiB` | `ipc.ts` encoded send payload. |
| `child.ipcQueuedMessages` | `64` | `ipc.ts` unacked/undelivered outbound messages per channel -> E2BIG (divergence from unbounded native buffering; liveness by `ipcSent` + termination). |
| `child.ipcQueuedBytes` | `8 MiB` | `ipc.ts` queued byte total. |
| `child.ipcGraphNodes` / `ipcGraphEdges` / `ipcGraphDepth` / `ipcArraySlots` | `4096` / `65536` / `128` / `1 MiB` | `ipc-codec.ts` advanced serialization graph walk. Depth max 4096. |
| `child.threadMessageBytes` | `1 MiB` | `thread-clone.ts`/`thread-port.ts` cloned non-transfer payload budget; `worker-threads.ts`/`index.ts` workerData on spawn. |
| `child.threadQueuedMessages` / `threadQueuedBytes` | `16384` / `8 MiB` | `thread-port.ts` unread inbound/outbound (tracked with running byte totals); `postMessage` past bound throws E2BIG. |
| `child.threadTransferBytes` | `32 MiB` | `thread-port.ts` detached `ArrayBuffer` transfer accounting per message (wired into validation AND queued: `TRANSFER_QUEUED = max(queuedBytes, transferBytes * 2)` so a large `<= 32 MiB` transfer is not capped down to `threadMessageBytes`). `SharedArrayBuffer` (including views over it), shared `WebAssembly.Memory`, and `WebAssembly.Module` are passed as handles and charged a small fixed handle cost against `threadMessageBytes` instead of backing-store bytes. |
| `child.threadCollectionEntries` / `threadGraphNodes` / `threadGraphEdges` / `threadGraphDepth` | `65536` / `4096` / `65536` / `128` | `thread-clone.ts` + `thread-port.ts` graph walk (sparse array slot cap is fixed `threadArraySlots` 1 MiB). Depth max 4096. |

### snapshot

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `snapshot.bytes` | `128 MiB` | `kernel.ts` snapshot/restore plus `max(64 MiB, snapshot.bytes)` `readdirSync` reply sanity; `index.ts` + `workspace-checkpoint.ts` `snapshotBounds()` into `parseSnapshot` (path + data + target); `workspace-store.ts` logical bytes on read; sandbox RPC bounds forwarded in hello and enforced both sides. |
| `snapshot.entries` | `100000` | Same `parseSnapshot`/kernel/store sites on `entries.length`. |
| `snapshot.packageCacheBytes` | `128 MiB` | `package-cache.ts` named save/restore stat + actual and `index.ts` readFile arg; `install.ts` inflight and batch queued write cap; IDB/OPFS tarball stores `totalCap = max(packageCacheBytes, archiveBytes)` (cumulative LRU on IDB v3; per-batch on OPFS) and `tarballReadCap = max(packageBytes, packageCacheBytes, archiveBytes)` partial truncation in getMany. |
| `snapshot.packageCacheFiles` | `100000` | `package-cache.ts` named cache entries. |
| `snapshot.startupConfigBytes` | `64 KiB` | `workspace-checkpoint.ts` serialized startup descriptor. |

### install

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `install.packageBytes` | `256 MiB` | `install.ts` aggregate retained extracted + total staged bytes (and remaining passed as per-archive max to `packageFiles`); cache read-cap floor. |
| `install.archiveBytes` | `64 MiB` | `package-archive.ts` `boundedBytes` compressed download; cache put `copyTightBytes`/validate and hit `> archiveLimit` corrupt eviction in install + both backends; `totalCap`/`readCap`/inflight floors. |
| `install.lockedPackages` | `2048` | `install.ts` non-root lock entries; IDB tarball meta `max(lockedPackages * 4, batch)` entry-count eviction. |

### timers

| Key | Default | Enforced in / notes |
| --- | --- | --- |
| `timers.interruptGraceMs` | `250 ms` | `index.ts` unacked SIGINT to busy/unresponsive process `finish(130)`. |
| `timers.storeMs` | `7 s` | IDB open + tx in snapshot/workspace/package-cache stores and `raceWithDeadline` ops in OPFS backend. |
| `timers.downloadMs` | `20 s` | `install.ts` head fetch; `package-archive.ts` pausable bounded body read and gunzip `packageFiles` deadline. |
| `timers.contextCompilerMs` | `20 s` | `context-compiler.ts` init probe and per-compile sync wait. |
| `timers.httpRequestMs` | `20 s` | `browser-http.ts` / `http-client.ts` outbound end-to-end. |
| `timers.previewLookupMs` | `30 s` | `index.ts` `preview()` kernel listener poll + bridge `whenReady` deadline (raised for slow cold framework boots). |
| `timers.previewHostRequestMs` | `120 s` | `preview-relay.ts` pre-head wait restarted by request `data`; `http.ts` ignored-upgrade guard until first socket write. |
| `timers.previewGuestRequestMs` | `125 s` | `preview-fetch.ts` SW head timer; must exceed host wait so a host 503 wins (5 s margin by default). |
| `timers.previewModuleRequestMs` | `5 s` | `service-worker.ts` module and client-script host reply; origin SW client-script reply. |
| `timers.previewDiscoverMs` | `500 ms` | `service-worker.ts` restart `discover` query window per container; origin SW reconnect. |
| `timers.serviceTaskMs` | `5 s` | `index.ts` per SW register/activate/probe/handshake and `controllerchange` rebind step. |
| `timers.previewSocketIdleMs` | `15 s` | `index.ts` relay idle ping/close; injected shim receives the override so keepalives respect tighter values. |
| `timers.previewStreamIdleMs` | `15 s` | Post-head `ping`/silence deadline in `preview-fetch.ts`/`preview-relay.ts` and origin SW `alive` probe (no overall post-head deadline for SSE). |

## HTTP egress policy

Resolved via `validateHttpEgressPolicy(httpEgress, httpAllowedHosts, httpBlockedHosts)` (rejects sparse holes via `Array.from`/dense checks, non-strings, `> 1024` list length, oversize/invalid URLs/userinfo/bad v6/bad port/extra keys with `EINVAL`; grouped `httpEgress.allowedHosts`/`blockedHosts` take precedence over flat aliases when both supplied; result is `ResolvedHttpEgressPolicy` frozen rules `{ mode: any|exact|subdomain, host lowercase canonical IPv4 or unbracketed IPv6 or FQDN no trailing dot, port? }`). `*` / `*:<port>` -> any; `*.example.com` -> subdomain suffix (non-IP, strict `endsWith('.' + host)`); default-port lookup at match time derives from https:443 / http:80 of request URL with trailing dot stripped and mapped v6 unwrapped. Blocked checked first then `allowed.some` then each `allowedLayers.every(some)` (layers capped at 16; `intersectHttpEgressPolicies` wraps host+client into layers and unions blocked so sandbox or multi-layer tightening is sound and `[]` denies all). Disallowed pre-fetch and post-response `result.url` throw `UnsupportedError` EACCES.

Egress gates `node:http`/`node:https` adapters (including forked children and worker threads via their boot policy). Install is pinned separately to npmjs `redirect: 'error'`. Raw guest `globalThis.fetch` and standard Web networking are NOT egress-filtered in JS (use Worker `connect-src` CSP; see threat-model).

## Fixed and code-local limits

`FIXED_LIMITS` exported constants: `syscallPayloadBytes` `CAPACITY` 1 MiB chunk/slot and `syscallHeaderBytes` 16 (protocol; actual per-call `maxPayloadBytes` is derived + 64 KiB `SYSCALL_FRAMING_SLACK`, see syscall and fs groups, with `MAX_DECODE_DEPTH` 256); `transportChunkBytes` 64 KiB (preview `PREVIEW_CHUNK_BYTES`, output/stdin forward slices `OUTPUT_CHUNK_MAX` with `OUTPUT_WINDOW_MAX` 512 KiB and `FLOW_BYTES` 32); `previewSocketBytes` 1 MiB `SOCKET_LIMIT` plus `previewSocketQueuedPackets` and `previewSocketFragments` 1024 each on relay/shim buffering; `threadArraySlots` 1 MiB in thread graph clone.

Other code-local bounds not tunable by policy: kernel `MAX_PATH_BYTES` 4096 / `MAX_SYMLINK_BYTES` 8192 / depth 256 / hops 40 / hard-links 65000 / `MAX_FILE_BYTES` `0x7fffffff` and fd range wrap; listeners `1..65535` (port 0 searches 3000..65535 then 1024..2999 else EADDRINUSE); preview `validPreviewUrl` 8192, method 64, `PREVIEW_HEADER_BYTES` 1 MiB / count 2000 / mirror ops 512, `PREVIEW_COOKIE_LIMITS` 180 cookies 4096 pair 32 KiB total `MAX_AGE` 400d, deflate 1 KiB feed per step, `PREVIEW_BRIDGE_PORT_ISSUES` 256 per 60s / 10k lifetime / 8 superseded 10s / `PREVIEW_BRIDGE_CLOSE_MS` 1s; archive 10k files / 30k headers / 256 KiB pax and install concurrency 16/extract 2/put-batch 8 MiB/staged-inodes 1M; page-memory 24 B; sync-helper 5 s start; host poll interval 10 ms; vm label 4096; `MAX_HEADER_SIZE` standard http parser; `clientScript` 256 KiB (`validatePreviewClientScript`); sandbox watch token/path validation and unacked caps plus connect 15s / rpc 60s / install `max(rpc,300s)` / dispose ack capped `<= 1s` (tunable via `SandboxConnectOptions`, not `resources`); crypto-compare 64 KiB wasm page / `wasm32` brotli/zstd windowLog caps and brotli/zstd input-driven scratch.

## Deliberately unbounded

See [threat-model.md](threat-model.md): per-Worker CPU and V8 heap (no browser primitive for preemptive quotas over own Workers; byte budgets bound individual buffers and standard structures, peak per op or concurrent allocations can exceed any single budget, bounded by kill/teardown); virtual listener count up to unallocated port exhaustion; containers and unbridged raw `fetch`/blob-Worker creations per page; total origin IndexedDB across distinct snapshot/checkpoint/named-cache keys and OPFS tarball accumulation across installs without `clearPackageCache` (subject to browser storage quota and IDB tarball LRU).

## Tests

- `tests/unit/resource-policy.unit.test.ts` - defaults/ratios/maxima/unknown/type/range/unbounded-only-on-preview-totals plus egress validation/matching/intersection. `preview-stream`, `context-compiler-buffer`, `module-limits`, `errors` unit suites cover framing/windows, growable buffer, graph limits and limit revival.
- Hardening unit suites (`kernel-vfs-wasi-hardening`, `install-archive-hardening`, `http-preview-hardening`, `lifecycle-io-hardening`, `sandbox-hardening`, `package-cache-opfs`) cover quota/EMFILE/preopen, tar bomb/rollback/cache tamper, header/cookie/injection caps, flow/ack/exit behavior, sandbox merge/protocol hardening and store backends in vitest mocked harnesses.
- E2E: `sandbox-isolation.spec.ts` covers real 3-origin maxTotalBytes `ENOSPC` revival plus widening refusal, egress deny/allow across fetch+socket, EAGAIN/EBUSY/unauthorized; `http-preview-streaming.spec.ts` upload/SSE/WS windowed flows; `lifecycle-io-hardening.spec.ts` `> pipeBytes` streaming, large thread transfers, handshake/watch timeout cleanup; `install-cache.spec.ts` abort and backend bounds; `async-context.spec.ts` wasm pairing/init; `boundary-hardening.spec.ts` and `http-preview-hardening.spec.ts` relay and origin abuse cases; conformance http probes also cover SSE backpressure and outbound egress.
