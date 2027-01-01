import {
  DEFAULT_RESOURCE_POLICY,
  type HttpEgressPolicy,
  type ResolvedHttpEgressPolicy,
  type ResourcePolicy,
  type ResourcePolicyOverrides,
  attachHttpEgressPolicy,
  installResourcePolicy,
  resolveResourcePolicy,
  validateHttpEgressPolicy,
} from './resource-policy';
export type {
  HttpEgressPolicy,
  ResourcePolicy,
  ResourcePolicyOverrides,
  SyscallPolicy,
  FilesystemPolicy,
  ModulesPolicy,
  HttpPolicy,
  PreviewPolicy,
  ChildPolicy,
  SnapshotPolicy,
  InstallPolicy,
  TimersPolicy,
} from './resource-policy';
export { DEFAULT_RESOURCE_POLICY, UNBOUNDED, resolveResourcePolicy } from './resource-policy';
import { PreviewBridges } from './preview-bridge';
import { validatePreviewClientScript } from './preview-client';
import { type PreviewOriginOptions, parsePreviewOptions } from './preview-origin';
import { type PreviewHeadHook, PreviewRelays, type PreviewStreams } from './preview-relay';
import {
  compareOriginSite,
  normalizeFetchMetadata,
  normalizeRequestHeaders,
  validPreviewMethod,
  validPreviewUrl,
} from './preview-stream';
export type { PreviewStreams } from './preview-relay';
import {
  type CheckpointReceipt,
  type StartupConfiguration,
  checkpointKey,
  parseStartup,
  prepareCheckpoint,
} from './workspace-checkpoint';
import { commitWorkspace, loadWorkspace } from './workspace-store';
export type { StartupConfiguration, CheckpointReceipt } from './workspace-checkpoint';
import { SEEK_CUR, SEEK_END, SEEK_SET, type StdioBindings, isStdioBindings } from './protocol';
export { SEEK_CUR, SEEK_END, SEEK_SET };
export { CONTEXT_ESBUILD_WASM_VERSION } from './context-esbuild-version';
import { assetLocation, contextCompilerWasmLocation } from './asset-location';
import {
  BENCH_GUEST_PROCESSES_STARTED,
  BENCH_GUEST_THREADS_STARTED,
  BENCH_MODULES_SERVED,
  exposeHostBenchCounters,
  getBenchCountersBuffer,
  recordBenchCounter,
} from './bench-counters';
import { TailCapture } from './output-capture';
import { OutputChannel } from './output-channel';
import { type TerminalDimensions, terminalDimensions } from './terminal';
export type { TerminalDimensions } from './terminal';
import { type FilesystemSnapshot, parseSnapshot } from './snapshot';
import { readSnapshot, snapshotKey, writeSnapshot } from './snapshot-store';
export type { FilesystemSnapshot, SnapshotEntry } from './snapshot';
import { type MountEntry, parseMountEntries, tightMountFiles } from './mount-entries';
export type { MountEntry } from './mount-entries';
import {
  CAPACITY,
  HEADER_BYTES,
  VERSION,
  asCloneFault,
  errorRecord,
  fault,
  isUnsharedUint8Array,
  record,
  sliceBytes,
  tightBytes,
  unwrap,
} from './protocol';
// Public error taxonomy: an embedder discriminates on `kind` or `instanceof`
// instead of parsing messages. Codes, errno, syscall and messages are unchanged.
export { RuntimeError, UnsupportedError, LimitError, ChannelError, LifecycleError } from './errors';
export type { RuntimeErrorKind } from './errors';
import { parseExecArgv } from './exec-argv';
import { type FileStat, fileStat } from './file-stat';
import { type HttpHeaderPolicy, validateHttpHeaderPolicy } from './http-header-policy';
import {
  type InstallResult,
  type OmittedPackage,
  type OmittedPackageReason,
  installLocked,
} from './install';
export type { InstallResult, OmittedPackage, OmittedPackageReason };
import { answerPageHeap } from './page-memory';
import { answerProcessKill } from './process-kill';
import { SocketRelay } from './socket-relay';
export type { FileStat } from './file-stat';
import { type FilesystemChange, filesystemWatch } from './filesystem-watch';
export type { FilesystemChange } from './filesystem-watch';
import { capturePackageCache, packageCachePath, validatePackageCache } from './package-cache';
import {
  type PackageCacheBackend,
  type PackageCacheStore,
  clearPackageCache,
  isPackageCacheBackend,
  packageCacheKey,
  readPackageCache,
  removePackageCache,
  validatePackageCacheStore,
  withCacheLimits,
  writePackageCache,
} from './package-cache-store';
export {
  clearPackageCache,
  createAutoPackageCacheStore,
  createIndexedDbPackageCacheStore,
  createOpfsPackageCacheStore,
  resolvePackageCacheStore,
} from './package-cache-store';
export type {
  AutoPackageCacheStoreOptions,
  OpfsDirectoryLike,
  OpfsFileLike,
  OpfsPackageCacheStoreOptions,
  OpfsStorageProvider,
  OpfsWritableLike,
  PackageCacheBackend,
  PackageCacheStore,
} from './package-cache-store';

export interface BootOptions {
  /** Experimental browser compilation and async context propagation. */
  asyncContext?: 'experimental';
  /**
   * Optional URL to `esbuild.wasm` used by `asyncContext: 'experimental'`.
   * The binary must be from `esbuild-wasm` at exactly `CONTEXT_ESBUILD_WASM_VERSION`
   * (also declared as an optional peer dependency); the bundled worker host enforces
   * exact `--service` pairing and init runs a trivial probe transform to fail fast.
   * Accepts an `https:` URL or a same-origin `http:` / relative URL.
   * Defaults to `context-esbuild.wasm` adjacent to `context-compiler-worker.js`.
   */
  contextCompilerWasmURL?: string;
  assetBaseURL?: string;
  serviceWorker?: 'register' | 'existing';
  /**
   * When boot finds no controller but an active root worker (e.g. hard
   * refresh), request `clients.claim()` via the runtime helper. Defaults to
   * `true` under `serviceWorker: 'register'` and `false` under `'existing'`,
   * since `claim()` adopts all uncontrolled clients in scope and an existing
   * host worker may intentionally avoid mid-session takeover of other tabs;
   * with `false`, an uncontrolled page with `existing` fails fast (ENOTSUP).
   */
  claimOnUncontrolled?: boolean;
  httpAgentMode?: 'socket' | 'fetch';
  httpOmitHeaders?: HttpHeaderPolicy;
  /** Allowed outbound guest HTTP/HTTPS host patterns (`example.com`, `*.example.com`, `host:port`). */
  httpAllowedHosts?: readonly string[];
  /** Blocked outbound guest HTTP/HTTPS host patterns (`example.com`, `*.example.com`, `host:port`); overrides `httpAllowedHosts`. */
  httpBlockedHosts?: readonly string[];
  /** Grouped outbound guest HTTP/HTTPS egress policy (`allowedHosts` / `blockedHosts`). */
  httpEgress?: HttpEgressPolicy | ResolvedHttpEgressPolicy;
  /** Persistent tarball cache backend used by `install()` (`'indexeddb'` default, `'opfs'`, or `'auto'`). */
  packageCacheBackend?: PackageCacheBackend;
  /**
   * Overrides for the resource policy - every byte cap, count and deadline the
   * runtime enforces, grouped by area. Unset groups and keys keep their
   * documented defaults. See docs/reference/resource-policy.md.
   */
  resources?: ResourcePolicyOverrides;
  /**
   * Per-origin preview (opt-in). With it, `preview(port)` returns the origin
   * `origin` names for this container and port instead of a
   * `/__preview__/<id>/<port>/` URL, so root-relative URLs work unmodified.
   * The embedder serves the runtime's `preview-origin/` files on every such
   * origin; see docs/guide/README.md.
   */
  preview?: {
    /**
     * Origin template with `{container}` and `{port}`, for example
     * 'https://{container}-{port}.preview.example.com'. `{container}` is an
     * opaque per-preview random v4 UUID (not `container.id`), committed to the
     * host origin, container, port and bridge secret. Each substitution must
     * map to a distinct https or localhost origin other than the host's.
     */
    origin: string;
    /** Embedder policy on preview responses. Only 'require-corp' is supported. */
    embedderPolicy?: 'require-corp';
  };
}
export interface PreviewOptions {
  requestPath?: 'strip' | 'preserve';
  /**
   * Bridge page WebSockets to the guest's `upgrade` handler. Off by default in
   * prefix mode; on by default with `BootOptions.preview` (pass false to disable).
   */
  webSocket?: boolean;
  /**
   * Optional self-contained client JavaScript source injected into HTML
   * preview navigation documents (any non-redirect status, `text/html`). Inside
   * a top-of-preview document `globalThis.__inbrowserPreviewPort` exposes a
   * `MessagePort` relayed to `onPreviewClient`; same-origin preview subframes
   * do not relay.
   */
  clientScript?: string;
  /** Aborts lookup polling and origin-bridge open for this call. */
  signal?: AbortSignal;
}
export interface SpawnOptions {
  stdin?: 'pipe' | 'ignore';
  terminal?: TerminalDimensions;
  cwd?: string;
  env?: Record<string, string>;
}
interface InternalSpawnOptions extends SpawnOptions {
  argv0?: string;
}
export class ContainerProcess {
  // Convenience captures keep the most recent `resources.child.captureBytes`
  // per stream; the live streams below are unbounded by it. The retained chunks
  // back both the byte arrays and the text, so no other copy of output exists.
  private readonly captures: { stdout: TailCapture; stderr: TailCapture };
  /** Retained stdout bytes (the tail, at most `resources.child.captureBytes`). */
  get stdout(): Uint8Array[] {
    return this.captures.stdout.chunks;
  }
  /** Retained stderr bytes (the tail, at most `resources.child.captureBytes`). */
  get stderr(): Uint8Array[] {
    return this.captures.stderr.chunks;
  }
  /** Retained stdout as text; starts on a character boundary once truncated. */
  get stdoutText(): string {
    return this.captures.stdout.text(this.done);
  }
  /** Retained stderr as text; starts on a character boundary once truncated. */
  get stderrText(): string {
    return this.captures.stderr.text(this.done);
  }
  /** Bytes of stdout dropped from the front of the capture; 0 when complete. */
  get stdoutTruncatedBytes(): number {
    return this.captures.stdout.truncatedBytes;
  }
  /** Bytes of stderr dropped from the front of the capture; 0 when complete. */
  get stderrTruncatedBytes(): number {
    return this.captures.stderr.truncatedBytes;
  }
  readonly exit: Promise<number>;
  private resolveExit!: (code: number) => void;
  private done = false;
  private readonly out: OutputChannel;
  private readonly err: OutputChannel;
  readonly stdoutStream: ReadableStream<Uint8Array>;
  readonly stderrStream: ReadableStream<Uint8Array>;
  readonly stdin: WritableStream<Uint8Array> | null;
  private inputController?: WritableStreamDefaultController;
  /** @internal Intercepts output before capture/observer for direct relaying (sandbox). */
  onOutput?: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => Promise<void> | void;
  constructor(
    readonly pid: number,
    private stop: () => Promise<void>,
    input?: (bytes: Uint8Array | null) => Promise<void>,
    private resizeTerminal?: (dimensions: TerminalDimensions) => void,
    private readonly stdinChunkBytes = DEFAULT_RESOURCE_POLICY.child.stdinChunkBytes,
    captureBytes = DEFAULT_RESOURCE_POLICY.child.captureBytes,
    outputObserverBytes = DEFAULT_RESOURCE_POLICY.child.outputObserverBytes,
  ) {
    this.captures = {
      stdout: new TailCapture(captureBytes),
      stderr: new TailCapture(captureBytes),
    };
    this.out = new OutputChannel(outputObserverBytes);
    this.err = new OutputChannel(outputObserverBytes);
    this.stdoutStream = this.out.stream;
    this.stderrStream = this.err.stream;
    let writeFailed = false;
    let killRequested = false;
    this.stdin = input
      ? new WritableStream<Uint8Array>(
          {
            start: (controller) => {
              this.inputController = controller;
              // Abort/pipeTo-failure during a backpressured write must unstick
              // `await input(...)` before standard `abort()` gets queued behind it.
              if (controller.signal instanceof AbortSignal) {
                controller.signal.addEventListener(
                  'abort',
                  () => {
                    if (!this.done && !writeFailed) {
                      killRequested = true;
                      void this.stop().catch(() => undefined);
                    }
                  },
                  { once: true },
                );
              }
            },
            write: async (bytes, controller) => {
              try {
                if (!isUnsharedUint8Array(bytes))
                  throw fault('EINVAL', 'stdin expects a non-shared Uint8Array chunk');
                if (bytes.byteLength > this.stdinChunkBytes)
                  throw fault('E2BIG', `stdin chunk exceeds ${this.stdinChunkBytes} byte limit`, {
                    limit: this.stdinChunkBytes,
                    actual: bytes.byteLength,
                  });
                if (!bytes.byteLength) await input(new Uint8Array(0));
                for (let offset = 0; offset < bytes.byteLength; offset += 65536) {
                  if (controller.signal?.aborted)
                    throw fault('ABORT_ERR', 'stdin aborted', { kind: 'lifecycle' });
                  await input(
                    sliceBytes(bytes, offset, Math.min(offset + 65536, bytes.byteLength)),
                  );
                }
              } catch (error) {
                writeFailed = true;
                // Kill instead of graceful EOF so a partial or rejected write
                // cannot be processed by the guest as complete truncated input.
                // A closed reader (EPIPE/ESRCH) is the guest's own doing unless aborted.
                const aborted = controller.signal?.aborted === true;
                const code = record(error) ? error.code : undefined;
                if (!this.done && (aborted || (code !== 'EPIPE' && code !== 'ESRCH'))) {
                  killRequested = true;
                  const stopping = this.stop().catch(() => undefined);
                  if (aborted) await stopping;
                }
                throw error;
              }
            },
            close: async () => {
              try {
                await input(null);
              } catch (error) {
                writeFailed = true;
                throw error;
              }
            },
            abort: async () => {
              if (!this.done && (!writeFailed || killRequested))
                await this.stop().catch(() => undefined);
            },
          },
          {
            highWaterMark: 65536,
            size: (bytes) => (bytes instanceof Uint8Array ? bytes.byteLength : 1),
          },
        )
      : null;
    this.exit = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }
  async kill(): Promise<void> {
    if (!this.done) await this.stop();
  }
  resize(dimensions: TerminalDimensions): void {
    const size = terminalDimensions(dimensions);
    if (this.done) throw fault('EPIPE', 'Process has exited');
    if (!this.resizeTerminal) throw fault('ENOTTY', 'Process has no terminal');
    this.resizeTerminal(size);
  }
  /** @internal */ complete(code: number) {
    if (!this.done) {
      this.done = true;
      this.out.close();
      this.err.close();
      this.inputController?.error(fault('EPIPE', 'Process stdin is closed'));
      this.resolveExit(Number.isFinite(code) ? Math.trunc(code) | 0 : 1);
    }
  }
  /** @internal */ output(
    stream: 'stdout' | 'stderr',
    bytes: Uint8Array,
  ): Promise<void> | undefined {
    if (this.done || bytes.byteLength === 0) return;
    if (this.onOutput) return this.onOutput(stream, bytes) ?? undefined;
    this.captures[stream].push(bytes);
    const channel = stream === 'stdout' ? this.out : this.err;
    channel.push(bytes);
    return channel.waitForRoom();
  }
}
async function sha256Hex(prefix: string, body: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prefix + body)),
  );
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

async function createContainerIdentity(): Promise<{ id: string; secret: string; query: string }> {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  let secret = '';
  for (const b of raw) secret += b.toString(16).padStart(2, '0');
  const h = (await sha256Hex('inbrowser-container-v1\0', secret)).split('');
  h[12] = '4';
  h[16] = ((Number.parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const s = h.slice(0, 32).join('');
  const id = `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
  return { id, secret, query: await sha256Hex('inbrowser-discover-v1\0', id) };
}

export class BrowserContainer {
  // Advisory page measurement only: browsers do not expose the guest Worker's limit.
  private readonly advisoryHeapLimit = (() => {
    const memory: unknown = Reflect.get(performance, 'memory');
    const limit = record(memory) ? memory.jsHeapSizeLimit : undefined;
    return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : undefined;
  })();
  private readonly kernel: Worker;
  private serviceWorker?: ServiceWorker;
  private rebindingWorker?: ServiceWorker;
  private rebindEpoch = 0;
  private servicePending = new Set<(error: unknown) => void>();
  private readonly serviceChange = () => {
    if (this.closed || !this.serviceWorker) return;
    const nextWorker = navigator.serviceWorker.controller;
    if (nextWorker === this.serviceWorker) {
      this.rebindingWorker = undefined;
      this.rebindEpoch++;
      return;
    }
    if (!nextWorker) {
      this.rebindingWorker = undefined;
      this.rebindEpoch++;
      void this.teardown();
      return;
    }
    if (nextWorker === this.rebindingWorker) return;
    const epoch = ++this.rebindEpoch;
    this.rebindingWorker = nextWorker;
    void this.registerController(nextWorker).then(
      () => {
        if (this.closed || epoch !== this.rebindEpoch) return;
        this.rebindingWorker = undefined;
        if (navigator.serviceWorker.controller !== nextWorker) {
          this.serviceChange();
        }
      },
      () => {
        if (this.closed || epoch !== this.rebindEpoch) return;
        this.rebindingWorker = undefined;
        if (
          navigator.serviceWorker.controller &&
          navigator.serviceWorker.controller !== nextWorker
        ) {
          this.serviceChange();
          return;
        }
        void this.teardown();
      },
    );
  };
  readonly id: string;
  private readonly secret: string;
  private readonly discoverQuery: string;
  private readonly serviceMessage = (event: MessageEvent<unknown>) => {
    const message = event.data;
    if (
      this.closed ||
      !record(message) ||
      message.__inbrowser !== 'runtime' ||
      message.version !== VERSION
    )
      return;
    if (
      this.serviceWorker !== undefined &&
      event.source &&
      event.source !== this.serviceWorker &&
      event.source !== this.rebindingWorker &&
      event.source === navigator.serviceWorker.controller
    ) {
      // skipWaiting + claim can dispatch new-worker discover/http before controllerchange fires.
      this.serviceChange();
    }
    if (
      event.source !== this.serviceWorker &&
      (this.rebindingWorker === undefined || event.source !== this.rebindingWorker)
    )
      return;
    const port = event.ports[0];
    if (!port) return;
    if (message.type === 'discover') {
      if (message.query !== this.discoverQuery) return;
      port.postMessage({
        containerId: this.id,
        secret: this.secret,
        version: VERSION,
        assetBaseURL: this.assetBaseURL.href,
        resources: this.policy,
        originMode: this.bridges !== undefined,
      });
      port.close();
      return;
    }
    if (message.containerId !== this.id) return;
    if (
      message.type === 'module' &&
      typeof message.pid === 'number' &&
      typeof message.url === 'string'
    ) {
      const owner = this.processes.get(message.pid);
      const source = owner?.modules.get(message.url);
      if (owner && source !== undefined) {
        // The Worker realm's module map deduplicates and caches each URL after
        // one fetch; drop host-side text so later dynamic imports and wrappers
        // reclaim graph and count quota instead of monotonically exhausting it.
        owner.modules.delete(message.url);
        owner.moduleBytes = Math.max(
          0,
          owner.moduleBytes - message.url.length - new TextEncoder().encode(source).length,
        );
        if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
          recordBenchCounter(BENCH_MODULES_SERVED);
        }
      }
      port.postMessage({ source });
      port.close();
      return;
    }
    // In origin mode previews are served exclusively through per-origin bridges;
    // refuse root-SW http/socket/client traffic with clean error/close frames
    // so `/__preview__/` cannot be used as a host-origin execution fallback.
    if (this.bridges) {
      if (message.type === 'http') {
        port.postMessage({
          version: VERSION,
          type: 'head',
          status: 503,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
        const bytes = new TextEncoder()
          .encode('Prefix preview disabled in origin mode')
          .slice(
            0,
            Math.min(
              65536,
              this.policy.preview.responseWindowBytes,
              this.policy.preview.responseBytes,
            ),
          );
        if (bytes.byteLength > 0) port.postMessage({ version: VERSION, type: 'data', bytes });
        port.postMessage({ version: VERSION, type: 'end' });
      } else if (message.type === 'socket') {
        port.postMessage({ version: VERSION, type: 'error' });
      } else if (message.type === 'client-script') {
        port.postMessage({});
      }
      port.close();
      return;
    }
    if (message.type === 'http') void this.forwardHttp(message, port);
    else if (message.type === 'socket') void this.forwardSocket(message, port);
    else if (message.type === 'preview-client') this.forwardPreviewClient(message, port);
    else if (message.type === 'client-script') {
      port.postMessage({ source: this.previewClientScript(message.port) });
      port.close();
    } else {
      port.close();
    }
  };
  private previewPaths = new Map<
    number,
    { pid: number; preserve: boolean; webSocket: boolean; clientScript?: string }
  >();
  private openingPreviews = new Map<number, Set<{ pid: number; dead: boolean }>>();
  private previewEpochs = new Map<number, number>();
  private bumpPreviewEpoch(port: number): void {
    this.previewEpochs.set(port, (this.previewEpochs.get(port) ?? 0) + 1);
  }
  private closePortRelays(port: number, text = 'Preview revoked'): void {
    for (const socket of this.sockets) if (socket.port === port) socket.close();
    this.streams.closePort(port, text);
  }
  private previewClientListeners = new Map<number, Set<(clientPort: MessagePort) => void>>();
  private sockets = new Set<SocketRelay>();
  // Streamed preview HTTP exchanges, relayed between the service worker and guests.
  private readonly streams: PreviewRelays;
  // Per-origin preview bridges; absent in prefix mode.
  private readonly bridges?: PreviewBridges;
  private nextId = 1;
  private readonly pidCounter = (() => {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(view, 0, 1);
    return view;
  })();
  private startingProcesses = 0;
  private pendingThreads = new Map<
    string,
    Array<(target: NonNullable<ReturnType<typeof this.processes.get>> | undefined) => void>
  >();
  private pendingSpawns = new Map<
    number,
    { pendingKill: boolean; pendingSignals: Array<'SIGINT' | 'SIGTERM'> }
  >();
  private finishing = new Map<number, { parent?: number; promise: Promise<void> }>();
  private startingByParent = new Map<number, Set<Promise<unknown>>>();
  private allStarting = new Set<Promise<unknown>>();
  private drainWaiters = new Map<number, Set<() => void>>();
  private closed = false;
  private installing = false;
  private caching = false;
  private checkpointing = false;

  /** The container's own snapshot bounds, for the shared parser. */
  private snapshotBounds(): [number, number] {
    return [this.policy.snapshot.entries, this.policy.snapshot.bytes];
  }
  private requireCacheIdle(): void {
    if (this.caching || this.checkpointing)
      throw fault('EBUSY', 'Wait for the persistence operation');
  }
  private requireInstallIdle(): void {
    if (this.installing)
      throw fault('EBUSY', 'Wait for installation before mutating the filesystem or spawning');
  }
  private readonly installation = new AbortController();
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private processes = new Map<
    number,
    {
      worker: Worker;
      handle: ContainerProcess;
      modules: Map<string, string>;
      moduleBytes: number;
      parent?: number;
      ppid: number;
      bridge?: MessagePort;
      threadScope?: string;
      threadId?: number;
      interactiveShell: boolean;
      commandInterrupted: boolean;
      interrupt?: { id: number; timer: ReturnType<typeof setTimeout> };
      flow: Int32Array;
      onBridgeClosed?: () => void;
      terminal?: {
        device: {
          dimensions: TerminalDimensions;
          owner: number;
          foreground: Set<number>;
          interruptEpoch: number;
        };
        fds: boolean[];
      };
    }
  >();
  private nextInterrupt = 1;
  private constructor(
    private readonly asyncContext: 'experimental' | undefined,
    private readonly httpAgentMode: 'socket' | 'fetch',
    private readonly httpOmitHeaders: HttpHeaderPolicy,
    private readonly policy: ResourcePolicy,
    private readonly assetBaseURL: URL,
    private readonly serviceWorkerMode: 'register' | 'existing',
    previewOrigin?: PreviewOriginOptions,
    private readonly contextCompilerWasmURL?: string,
    private readonly packageCacheBackend: PackageCacheBackend = 'indexeddb',
    identity: { id: string; secret: string; query: string } = { id: '', secret: '', query: '' },
    private readonly claimOnUncontrolled = false,
  ) {
    this.id = identity.id;
    this.secret = identity.secret;
    this.discoverQuery = identity.query;
    if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
      exposeHostBenchCounters();
    }
    this.kernel = new Worker(new URL('kernel.js', assetBaseURL), { type: 'module' });
    this.streams = new PreviewRelays(policy);
    if (previewOrigin)
      this.bridges = new PreviewBridges(previewOrigin.origin, {
        containerId: this.id,
        policy,
        forward: (message, port, onHead, origin) =>
          void this.forwardHttp(message, port, onHead, true, origin),
        socket: (message, port, origin, cookie) =>
          void this.forwardSocket(message, port, origin, true, cookie),
        previewClient: (message, port, origin) =>
          this.forwardPreviewClient(message, port, origin, true),
        clientScript: (port) => this.previewClientScript(port),
      });
    navigator.serviceWorker.addEventListener('message', this.serviceMessage);
    navigator.serviceWorker.addEventListener('controllerchange', this.serviceChange);
    this.kernel.onmessage = (event: MessageEvent<unknown>) => {
      if (
        record(event.data) &&
        event.data.type === 'terminal-interrupt' &&
        event.data.version === VERSION &&
        typeof event.data.pid === 'number' &&
        Number.isSafeInteger(event.data.pid) &&
        event.data.pid > 0
      ) {
        this.interruptTerminal(event.data.pid);
        return;
      }
      if (
        record(event.data) &&
        event.data.type === 'stdin-drain' &&
        event.data.version === VERSION &&
        typeof event.data.pid === 'number'
      ) {
        const waiters = this.drainWaiters.get(event.data.pid);
        if (waiters) {
          this.drainWaiters.delete(event.data.pid);
          for (const wake of waiters) wake();
        }
        return;
      }
      if (!record(event.data) || typeof event.data.id !== 'number') return;
      const task = this.pending.get(event.data.id);
      if (!task) return;
      this.pending.delete(event.data.id);
      clearTimeout(task.timer);
      try {
        task.resolve(unwrap(event.data));
      } catch (error) {
        task.reject(error);
      }
    };
    this.kernel.onerror = () => {
      const error = fault(
        'EASSET',
        `Kernel worker failed (${new URL('kernel.js', this.assetBaseURL).href}); check assetBaseURL and hosting headers`,
      );
      for (const task of this.pending.values()) {
        clearTimeout(task.timer);
        task.reject(error);
      }
      this.pending.clear();
      void this.teardown();
    };
  }
  static async boot(options: BootOptions = {}): Promise<BrowserContainer> {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options) ||
      Object.keys(options).some(
        (key) =>
          ![
            'asyncContext',
            'contextCompilerWasmURL',
            'httpAgentMode',
            'httpOmitHeaders',
            'httpAllowedHosts',
            'httpBlockedHosts',
            'httpEgress',
            'packageCacheBackend',
            'resources',
            'assetBaseURL',
            'serviceWorker',
            'claimOnUncontrolled',
            'preview',
          ].includes(key),
      ) ||
      (options.asyncContext !== undefined && options.asyncContext !== 'experimental') ||
      (options.serviceWorker !== undefined &&
        options.serviceWorker !== 'register' &&
        options.serviceWorker !== 'existing') ||
      (options.claimOnUncontrolled !== undefined &&
        typeof options.claimOnUncontrolled !== 'boolean') ||
      (options.httpAgentMode !== undefined &&
        options.httpAgentMode !== 'socket' &&
        options.httpAgentMode !== 'fetch') ||
      (options.packageCacheBackend !== undefined &&
        !isPackageCacheBackend(options.packageCacheBackend))
    )
      throw fault('EINVAL', 'Invalid container boot options');
    // Like the policy below, the preview origin template and HTTP egress policy
    // are validated before any Worker or service-worker registration exists.
    const previewOrigin = parsePreviewOptions(options.preview, location.origin);
    const contextCompilerWasmURL = contextCompilerWasmLocation(
      options.contextCompilerWasmURL,
      location.href,
    );
    const egressPolicy = validateHttpEgressPolicy(
      options.httpEgress,
      options.httpAllowedHosts,
      options.httpBlockedHosts,
    );
    // The policy is resolved, and an invalid override rejected, before any
    // Worker or service-worker registration exists. The key check above
    // accepted only known BootOptions names; resolveResourcePolicy still
    // validates `resources` groups, names and ranges.
    const policy = attachHttpEgressPolicy(
      resolveResourcePolicy(options.resources as ResourcePolicyOverrides | undefined),
      egressPolicy,
    );
    if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined')
      throw fault('ENOTSUP', 'COOP/COEP cross-origin isolation is required');
    if (typeof Worker !== 'function') throw fault('ENOTSUP', 'Dedicated Workers are required');
    if (typeof MessageChannel !== 'function') throw fault('ENOTSUP', 'MessageChannel is required');
    if (!navigator.serviceWorker)
      throw fault(
        'ENOTSUP',
        'Service workers are required; use a supported browser in a secure context',
      );
    if (typeof WebAssembly !== 'object' || typeof WebAssembly.instantiate !== 'function')
      throw fault('ENOTSUP', 'WebAssembly is required by the guest runtime');
    if (!crypto.subtle || typeof crypto.subtle.digest !== 'function')
      throw fault('ENOTSUP', 'Web Crypto subtle.digest is required');
    const httpOmit = validateHttpHeaderPolicy(options.httpOmitHeaders);
    const assetBase = assetLocation(options.assetBaseURL, new URL('./', import.meta.url).href);
    const identity = await createContainerIdentity();
    const container = new BrowserContainer(
      options.asyncContext,
      options.httpAgentMode ?? 'socket',
      httpOmit,
      policy,
      assetBase,
      options.serviceWorker ?? 'register',
      previewOrigin,
      contextCompilerWasmURL,
      options.packageCacheBackend ?? 'indexeddb',
      identity,
      options.claimOnUncontrolled ?? options.serviceWorker !== 'existing',
    );
    try {
      if (
        (await container.rpc({
          op: 'ready',
          resources: policy,
          pidCounter: container.pidCounter.buffer,
        })) !== VERSION
      )
        throw fault(
          'EPROTO',
          'Incompatible kernel protocol version; serve matching runtime assets',
        );
      await container.connectServiceWorker();
      // Host-realm helper modules (persistence stores, install) read from the
      // realm accessor at call time and reinstall per operation; installing here
      // keeps pre-op reads aligned with the latest live boot without a failed
      // boot clobbering `resourceLimits()` for `httpOmitHeaders`/rpc rejects.
      installResourcePolicy(policy);
      return container;
    } catch (error) {
      await container.teardown();
      throw error;
    }
  }
  private rpc(
    request: Record<string, unknown>,
    transfer: Transferable[] = [],
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(fault('EPIPE', 'Container closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(fault('ETIMEDOUT', 'Kernel request timed out'));
      }, timeoutMs ?? this.policy.syscall.kernelRequestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.kernel.postMessage({ ...request, id }, transfer);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(asCloneFault(error));
      }
    });
  }
  async preview(port: number, options: PreviewOptions = {}): Promise<string> {
    if (
      !record(options) ||
      Object.keys(options).some(
        (key) =>
          key !== 'requestPath' &&
          key !== 'webSocket' &&
          key !== 'clientScript' &&
          key !== 'signal',
      ) ||
      (options.webSocket !== undefined && typeof options.webSocket !== 'boolean') ||
      (options.signal !== undefined && !(options.signal instanceof AbortSignal)) ||
      (options.requestPath !== undefined &&
        options.requestPath !== 'strip' &&
        options.requestPath !== 'preserve')
    )
      throw fault('EINVAL', 'Invalid preview options');
    const signal = options.signal;
    const throwIfAborted = () => {
      if (signal?.aborted) throw fault('ABORT_ERR', 'Preview aborted', { kind: 'lifecycle' });
    };
    throwIfAborted();
    const clientScript = validatePreviewClientScript(options.clientScript);
    if (this.closed) throw fault('EPIPE', 'Container closed');
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw fault('EINVAL', 'Invalid preview port');
    // On its own origin the app already sees its real paths.
    if (this.bridges && options.requestPath === 'preserve')
      throw fault('EINVAL', "requestPath 'preserve' has no meaning with a preview origin");
    // boot() already registered, and serviceChange handles controller swaps. Re-running
    // connect/register here races unregistration on timeout with in-flight modules/previews.
    if (
      !this.serviceWorker ||
      navigator.serviceWorker.controller !== this.serviceWorker ||
      this.rebindingWorker
    )
      await this.connectServiceWorker();
    throwIfAborted();
    const deadline = Date.now() + this.policy.timers.previewLookupMs;
    let owner = await this.rpc({ op: 'lookup', port });
    while (typeof owner !== 'number') {
      throwIfAborted();
      if (!this.processes.size) throw fault('ESRCH', 'No process is listening');
      if (Date.now() >= deadline) throw fault('ETIMEDOUT', 'Guest did not listen on preview port');
      await new Promise((resolve) => setTimeout(resolve, 10));
      throwIfAborted();
      owner = await this.rpc({ op: 'lookup', port });
    }
    throwIfAborted();
    if (this.closed) throw fault('EPIPE', 'Container closed');
    if (!this.processes.has(owner)) throw fault('ESRCH', 'Preview owner exited');
    // If a prior preview/bridge bound this port to another pid, drop it so the
    // new owner does not share jar/origin state with the old one.
    const existing = this.previewPaths.get(port);
    const opening = this.openingPreviews.get(port);
    const staleOpening =
      opening !== undefined && [...opening].some((o) => !o.dead && o.pid !== owner);
    if ((existing && existing.pid !== owner) || staleOpening) {
      if (opening) for (const o of opening) if (o.pid !== owner) o.dead = true;
      this.previewPaths.delete(port);
      this.bumpPreviewEpoch(port);
      this.closePortRelays(port);
      this.bridges?.evict(port);
    }
    const entry = {
      pid: owner,
      preserve: options.requestPath === 'preserve',
      // Decision 5: the WebSocket bridge is on by default for a preview origin.
      webSocket: this.bridges ? options.webSocket !== false : options.webSocket === true,
      ...(clientScript !== undefined ? { clientScript } : {}),
    };
    const commit = () => {
      if (!entry.webSocket && this.previewPaths.get(port)?.webSocket)
        for (const socket of this.sockets) if (socket.port === port) socket.close();
      this.previewPaths.set(port, entry);
    };
    if (this.bridges) {
      // Bridge open (iframe load + SW install/claim) gets its own fresh budget
      // so a slow listen lookup does not starve origin bootstrap. Defer the
      // previewPaths binding until ready so out-of-order concurrent aborts
      // cannot restore an unsettled/bridgeless same-owner entry.
      const epoch = this.previewEpochs.get(port) ?? 0;
      const ticket = { pid: owner, dead: false };
      let set = this.openingPreviews.get(port);
      if (!set) {
        set = new Set();
        this.openingPreviews.set(port, set);
      }
      set.add(ticket);
      let opened = false;
      let url: string;
      try {
        url = await this.bridges.open(
          port,
          Date.now() +
            Math.max(this.policy.timers.previewLookupMs, this.policy.timers.serviceTaskMs),
          signal,
        );
        opened = true;
        throwIfAborted();
        if (this.closed) throw fault('EPIPE', 'Container closed');
        if (
          ticket.dead ||
          (this.previewEpochs.get(port) ?? 0) !== epoch ||
          !this.processes.has(owner) ||
          (this.previewPaths.has(port) && this.previewPaths.get(port)?.pid !== owner)
        )
          throw fault('ESRCH', 'Preview owner exited or preview revoked');
        commit();
      } catch (error) {
        ticket.dead = true;
        set.delete(ticket);
        if (!set.size && this.openingPreviews.get(port) === set) this.openingPreviews.delete(port);
        if (
          opened &&
          !this.closed &&
          !this.previewPaths.has(port) &&
          ![...(this.openingPreviews.get(port) ?? [])].some((o) => !o.dead)
        )
          this.bridges.evict(port);
        throw error;
      }
      set.delete(ticket);
      if (!set.size && this.openingPreviews.get(port) === set) this.openingPreviews.delete(port);
      return url;
    }
    commit();
    return new URL(`/__preview__/${this.id}/${port}/`, location.origin).href;
  }
  /** Revokes prefix/origin forwarding and `clientScript` injection for `port` and evicts its bridge. */
  unpreview(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw fault('EINVAL', 'Invalid preview port');
    this.previewPaths.delete(port);
    const opening = this.openingPreviews.get(port);
    if (opening) for (const o of opening) o.dead = true;
    this.bumpPreviewEpoch(port);
    this.closePortRelays(port);
    if (!this.closed) this.bridges?.evict(port);
  }
  /** Strips or replaces `port`'s injected `clientScript` in place without evicting a live bridge/URL. */
  clearPreviewClientScript(port: number, replacement?: string): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw fault('EINVAL', 'Invalid preview port');
    const next = validatePreviewClientScript(replacement);
    const cur = this.previewPaths.get(port);
    if (!cur) return;
    if (next !== undefined) cur.clientScript = next;
    else delete cur.clientScript;
  }
  /** @internal */ _previewBinding(port: number): { entry: object; epoch: number } | undefined {
    const entry = this.previewPaths.get(port);
    return entry ? { entry, epoch: this.previewEpochs.get(port) ?? 0 } : undefined;
  }
  /** @internal */ _rollbackPreview(
    port: number,
    expected: object,
    prior: { entry: object; epoch: number } | undefined,
  ): void {
    if (this.closed) return;
    const cur = this.previewPaths.get(port);
    if (cur !== expected) return;
    const pe = prior?.entry as typeof cur | undefined;
    if (
      prior &&
      pe &&
      pe.pid === cur.pid &&
      this.processes.has(pe.pid) &&
      (this.previewEpochs.get(port) ?? 0) === prior.epoch
    ) {
      if (!pe.webSocket && cur.webSocket)
        for (const socket of this.sockets) if (socket.port === port) socket.close();
      this.previewPaths.set(port, pe);
      return;
    }
    const opening = this.openingPreviews.get(port);
    if (opening && [...opening].some((o) => !o.dead && o.pid === cur.pid)) {
      this.previewPaths.delete(port);
      if (cur.webSocket)
        for (const socket of this.sockets) if (socket.port === port) socket.close();
      return;
    }
    this.unpreview(port);
  }
  onPreviewClient(port: number, listener: (clientPort: MessagePort) => void): () => void {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw fault('EINVAL', 'Invalid preview port');
    if (typeof listener !== 'function')
      throw fault('EINVAL', 'Preview client listener must be a function');
    if (this.closed) throw fault('EPIPE', 'Container closed');
    if (this.previewClientListeners.has(port))
      throw fault('EBUSY', `A preview client listener is already registered for port ${port}`);
    const wrapped = (clientPort: MessagePort) => listener(clientPort);
    const listeners = new Set<(clientPort: MessagePort) => void>([wrapped]);
    this.previewClientListeners.set(port, listeners);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.previewClientListeners.get(port) === listeners)
        this.previewClientListeners.delete(port);
    };
  }
  private previewClientScript(port: unknown): string | undefined {
    if (this.closed || typeof port !== 'number' || !Number.isInteger(port)) return undefined;
    const policy = this.previewPaths.get(port);
    if (!policy || policy.clientScript === undefined || !this.processes.has(policy.pid))
      return undefined;
    return policy.clientScript;
  }
  private previewClientWindow = { start: 0, count: 0 };
  private forwardPreviewClient(
    message: Record<string, unknown>,
    port: MessagePort,
    origin = location.origin,
    fromBridge = false,
  ): void {
    const now = Date.now();
    if (now - this.previewClientWindow.start > 1000)
      this.previewClientWindow = { start: now, count: 0 };
    if (
      this.closed ||
      ++this.previewClientWindow.count > 64 ||
      (this.bridges !== undefined && !fromBridge) ||
      message.version !== VERSION ||
      message.containerId !== this.id ||
      typeof message.port !== 'number' ||
      !Number.isInteger(message.port) ||
      typeof message.origin !== 'string' ||
      message.origin !== origin ||
      message.subframe === true
    ) {
      port.close();
      return;
    }
    const policy = this.previewPaths.get(message.port);
    const listeners = this.previewClientListeners.get(message.port);
    if (
      !policy ||
      policy.clientScript === undefined ||
      !this.processes.has(policy.pid) ||
      !listeners ||
      listeners.size === 0
    ) {
      port.close();
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(port);
      } catch {
        // An embedder listener error must not crash container message routing.
        port.close();
      }
    }
  }
  private serviceTask<T>(operation: () => Promise<T>, timeoutMessage: string): Promise<T> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        this.servicePending.delete(cancel);
      };
      const cancel = (error: unknown) => {
        if (settled) return;
        cleanup();
        reject(error);
      };
      const timer = setTimeout(
        () => cancel(fault('ETIMEDOUT', timeoutMessage)),
        this.policy.timers.serviceTaskMs,
      );
      this.servicePending.add(cancel);
      if (this.closed) {
        cancel(fault('EPIPE', 'Container closed'));
        return;
      }
      try {
        operation().then((value) => {
          // Native registration cannot be aborted. Ignore late completion;
          // never unregister shared browser state to clean up one container.
          if (settled) return;
          cleanup();
          resolve(value);
        }, cancel);
      } catch (error) {
        cancel(error);
      }
    });
  }
  private async connectServiceWorker(): Promise<void> {
    if (this.closed) throw fault('EPIPE', 'Container closed');
    const scriptURL = new URL('sw.js', this.assetBaseURL).href;
    const rootScope = new URL('/', location.href).href;
    const isRoot = (reg: ServiceWorkerRegistration | undefined) =>
      reg !== undefined && reg.scope === rootScope;
    const lookup = (soft: boolean): Promise<ServiceWorkerRegistration | undefined> =>
      this.serviceTask(
        () =>
          soft
            ? navigator.serviceWorker.getRegistration('/').catch(() => undefined)
            : navigator.serviceWorker.getRegistration('/'),
        'Service-worker registration lookup timed out; check browser service-worker availability',
      );
    const registrationRaw = await lookup(false);
    const registration = isRoot(registrationRaw) ? registrationRaw : undefined;
    if (this.closed) throw fault('EPIPE', 'Container closed');
    let currentController = navigator.serviceWorker.controller;
    let regCheck = registration;
    if (currentController && regCheck?.active !== currentController) {
      const again = await lookup(true);
      if (this.closed) throw fault('EPIPE', 'Container closed');
      regCheck = isRoot(again) ? again : undefined;
      currentController = navigator.serviceWorker.controller;
    }
    if (currentController && regCheck?.active !== currentController) {
      // A narrower sub-scope controller intercepts page code but misses root
      // /__preview__/ and /__modules__/ fetches.
      throw fault(
        this.serviceWorkerMode === 'existing' ? 'ENOTSUP' : 'EBUSY',
        'Page controller is not a root-scope "/" service worker; /__preview__/ and /__modules__/ would hit the network',
      );
    }
    const workers = [
      currentController,
      registration?.active,
      registration?.waiting,
      registration?.installing,
    ];
    if (
      this.serviceWorkerMode === 'register' &&
      workers.some((worker) => worker && worker.scriptURL !== scriptURL)
    )
      throw fault(
        'EBUSY',
        "A host service worker already owns this scope; integrate the runtime helper and use serviceWorker: 'existing'",
      );
    // Never trigger an update of a live controller as a side effect of boot.
    // Its actual protocol is validated by registration acknowledgement below.
    if (
      this.serviceWorkerMode === 'existing' &&
      !currentController &&
      (!this.claimOnUncontrolled || !registration?.active)
    )
      throw fault(
        'ENOTSUP',
        'Existing root-scope service worker is not controlling this page; install/activate and claim, or pass claimOnUncontrolled: true to recover from a hard refresh',
      );
    if (
      this.serviceWorkerMode === 'register' &&
      !currentController &&
      registration?.active &&
      !this.claimOnUncontrolled
    )
      throw fault(
        'ENOTSUP',
        'Active root service worker is not controlling this page and claimOnUncontrolled is false',
      );
    if (this.serviceWorkerMode === 'register' && !registration?.active)
      await this.serviceTask(
        () =>
          navigator.serviceWorker
            .register(scriptURL, {
              scope: '/',
            })
            .catch((cause: unknown) => {
              throw Object.assign(
                fault(
                  'EASSET',
                  `Unable to register service worker ${scriptURL}; check assetBaseURL, HTTPS and Service-Worker-Allowed`,
                ),
                { cause },
              );
            }),
        'Service-worker registration timed out; check the asset response and hosting configuration',
      );
    if (this.closed) throw fault('EPIPE', 'Container closed');
    // Hard-refresh or pre-control bootstrap with an already-active SW skips
    // activate's claim(); ask the active worker to claim via the runtime channel.
    if (this.claimOnUncontrolled && !navigator.serviceWorker.controller && registration?.active) {
      try {
        registration.active.postMessage({
          __inbrowser: 'runtime',
          type: 'claim',
          version: VERSION,
        });
      } catch {
        // Redundant or restarting; polling below will time out with ETIMEDOUT.
      }
    }
    const deadline = Date.now() + this.policy.timers.serviceTaskMs;
    let lastClaim = Date.now();
    while (true) {
      while (!navigator.serviceWorker.controller) {
        if (this.closed) throw fault('EPIPE', 'Container closed');
        if (Date.now() >= deadline) throw fault('ETIMEDOUT', 'Service worker did not take control');
        if (this.claimOnUncontrolled && Date.now() - lastClaim > 250) {
          lastClaim = Date.now();
          const reg = await lookup(true);
          if (this.closed) throw fault('EPIPE', 'Container closed');
          if (!navigator.serviceWorker.controller && isRoot(reg) && reg?.active) {
            try {
              reg.active.postMessage({ __inbrowser: 'runtime', type: 'claim', version: VERSION });
            } catch {
              // Ignored.
            }
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (this.closed) throw fault('EPIPE', 'Container closed');
      const worker = navigator.serviceWorker.controller;
      const finalReg = await lookup(true);
      if (this.closed) throw fault('EPIPE', 'Container closed');
      if (navigator.serviceWorker.controller !== worker) continue;
      if (!isRoot(finalReg) || finalReg?.active !== worker)
        throw fault('ENOTSUP', 'Page became controlled by a non-root service worker');
      try {
        await this.registerController(worker);
        return;
      } catch (error) {
        if (
          !this.closed &&
          Date.now() < deadline &&
          navigator.serviceWorker.controller !== worker
        ) {
          continue;
        }
        throw error;
      }
    }
  }
  private registerController(worker: ServiceWorker): Promise<void> {
    const channel = new MessageChannel();
    return new Promise<void>((resolve, reject) => {
      const onControllerChange = () => {
        if (navigator.serviceWorker.controller !== worker) {
          cancel(fault('EPIPE', 'Service-worker controller changed; reboot the container'));
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
        this.servicePending.delete(cancel);
        channel.port1.close();
        channel.port2.close();
      };
      const cancel = (error: unknown) => {
        cleanup();
        try {
          if (this.closed || this.serviceWorker !== worker)
            worker.postMessage({
              __inbrowser: 'runtime',
              type: 'unregister',
              version: VERSION,
              containerId: this.id,
            });
        } catch {
          /* A redundant worker owns no usable registration. */
        }
        reject(error);
      };
      const timer = setTimeout(
        () =>
          cancel(
            fault(
              'ETIMEDOUT',
              'Runtime service-worker handshake timed out; install the matching routing helper',
            ),
          ),
        this.policy.timers.serviceTaskMs,
      );
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
      this.servicePending.add(cancel);
      channel.port1.onmessage = (event: MessageEvent<unknown>) => {
        const reply = event.data;
        if (
          !record(reply) ||
          reply.__inbrowser !== 'runtime' ||
          reply.type !== 'registered' ||
          reply.version !== VERSION ||
          reply.containerId !== this.id ||
          reply.ok !== true
        )
          cancel(
            fault(
              'EPROTO',
              'Incompatible service-worker protocol version; serve matching runtime assets',
            ),
          );
        else if (this.closed || navigator.serviceWorker.controller !== worker)
          cancel(fault('EPIPE', 'Service-worker controller changed; reboot the container'));
        else {
          this.serviceWorker = worker;
          cleanup();
          resolve();
        }
      };
      try {
        worker.postMessage(
          {
            __inbrowser: 'runtime',
            type: 'register',
            version: VERSION,
            containerId: this.id,
            secret: this.secret,
            assetBaseURL: this.assetBaseURL.href,
            resources: this.policy,
            originMode: this.bridges !== undefined,
          },
          [channel.port2],
        );
      } catch (error) {
        cancel(error);
      }
    });
  }
  /**
   * Streamed preview exchanges this container is relaying, with the peak
   * number of body bytes that were in flight in each direction. The peaks never
   * exceed `preview.requestWindowBytes` and `preview.responseWindowBytes`.
   */
  previewStreams(): PreviewStreams {
    return this.streams.stats();
  }
  private async forwardHttp(
    message: Record<string, unknown>,
    port: MessagePort,
    onHead?: PreviewHeadHook,
    fromBridge = false,
    origin = fromBridge ? '' : location.origin,
  ) {
    let relayOpen = false;
    const fail = (status = 503, text = 'Guest unavailable') => {
      if (relayOpen) return;
      try {
        port.postMessage({
          version: VERSION,
          type: 'head',
          status,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
        const bytes = new TextEncoder()
          .encode(text)
          .slice(
            0,
            Math.min(
              65536,
              this.policy.preview.responseWindowBytes,
              this.policy.preview.responseBytes,
            ),
          );
        if (bytes.byteLength > 0) port.postMessage({ version: VERSION, type: 'data', bytes });
        port.postMessage({ version: VERSION, type: 'end' });
      } catch {
        // Closed below.
      }
      port.close();
    };
    let acquired = false;
    try {
      if (this.closed || (this.bridges !== undefined && !fromBridge)) {
        fail();
        return;
      }
      const bodyLength = message.bodyLength;
      const headers = normalizeRequestHeaders(message.headers, this.policy.http.headerBytes);
      const fetchMetadata =
        message.fetchMetadata === undefined
          ? undefined
          : normalizeFetchMetadata(message.fetchMetadata);
      if (
        message.version !== VERSION ||
        message.containerId !== this.id ||
        typeof message.port !== 'number' ||
        !Number.isInteger(message.port) ||
        !validPreviewUrl(message.url) ||
        !validPreviewMethod(message.method) ||
        !headers ||
        (message.fetchMetadata !== undefined && !fetchMetadata) ||
        (bodyLength !== null &&
          (typeof bodyLength !== 'number' ||
            !Number.isSafeInteger(bodyLength) ||
            bodyLength < 0 ||
            bodyLength > this.policy.preview.requestBodyBytes))
      ) {
        fail(400, 'Bad request');
        return;
      }
      // Strip hop-by-hop/framing/forbidden headers a stolen bridge or prefix
      // caller could smuggle past fetch(); framing is derived from bodyLength.
      for (const k of Object.keys(headers)) {
        if (
          k === 'host' ||
          k === 'connection' ||
          k === 'transfer-encoding' ||
          k === 'content-length' ||
          k === 'keep-alive' ||
          k === 'upgrade' ||
          k === 'te' ||
          k === 'trailer' ||
          k === 'expect' ||
          k.startsWith('proxy-') ||
          k.startsWith('sec-fetch-')
        )
          delete headers[k];
      }
      if (!fromBridge) delete headers.cookie;
      const upper = message.method.toUpperCase();
      if (upper === 'CONNECT' || upper === 'TRACE') {
        fail(400, 'Bad request');
        return;
      }
      const method =
        upper === 'GET' ||
        upper === 'HEAD' ||
        upper === 'POST' ||
        upper === 'PUT' ||
        upper === 'DELETE' ||
        upper === 'OPTIONS'
          ? upper
          : message.method;
      if ((method === 'GET' || method === 'HEAD') && bodyLength !== 0) {
        fail(400, 'Bad request');
        return;
      }
      // Re-populate Host authoritatively from the trusted preview or host origin
      // after stripping any caller-supplied value above (matches forwardSocket).
      let expectedHost = '';
      try {
        expectedHost = new URL(origin).host;
      } catch {
        fail(400, 'Bad request');
        return;
      }
      if (!expectedHost) {
        fail(400, 'Bad request');
        return;
      }
      headers.host = expectedHost;
      // Re-populate Fetch Metadata solely from the separately validated,
      // allowlisted envelope field derived by the service worker from the
      // FetchEvent Request, never from caller-supplied `headers`.
      if (fetchMetadata) {
        if (fetchMetadata.dest !== undefined) headers['sec-fetch-dest'] = fetchMetadata.dest;
        if (fetchMetadata.mode !== undefined) headers['sec-fetch-mode'] = fetchMetadata.mode;
        if (fetchMetadata.site !== undefined) {
          let site = fetchMetadata.site;
          if (Object.hasOwn(headers, 'origin') && headers.origin !== origin) {
            const originSite = compareOriginSite(headers.origin, origin);
            if (site === 'same-origin' || site === 'none' || originSite === 'cross-site')
              site = originSite;
          }
          headers['sec-fetch-site'] = site;
        }
      }
      if (
        bodyLength !== null &&
        (bodyLength > 0 || (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'))
      )
        headers['content-length'] = String(bodyLength);
      const maxStreams = Math.max(1024, this.policy.preview.relaysPerContainer * 8);
      if (
        !this.previewPaths.has(message.port) ||
        this.streams.openCount + this.pendingHttp >= maxStreams
      ) {
        fail();
        return;
      }
      const epoch = this.previewEpochs.get(message.port) ?? 0;
      this.pendingHttp++;
      acquired = true;
      const pid = await this.rpc({ op: 'lookup', port: message.port });
      this.pendingHttp--;
      acquired = false;
      const policy = this.previewPaths.get(message.port);
      const process = typeof pid === 'number' ? this.processes.get(pid) : undefined;
      if (
        this.closed ||
        !process ||
        typeof pid !== 'number' ||
        policy?.pid !== pid ||
        (this.previewEpochs.get(message.port) ?? 0) !== epoch
      ) {
        fail();
        return;
      }
      const requestUrl = policy.preserve
        ? `/__preview__/${this.id}/${message.port}${message.url}`
        : message.url;
      // The relay owns both ports from here: it forwards body frames and
      // credit, enforces the windows and budgets, and fails the browser side
      // if the guest never answers or exits.
      const channel = new MessageChannel();
      const relay = this.streams.open(
        pid,
        port,
        channel.port1,
        policy.webSocket,
        bodyLength,
        onHead,
        policy.clientScript !== undefined,
        message.port,
      );
      relayOpen = true;
      try {
        process.worker.postMessage(
          {
            type: 'http',
            version: VERSION,
            id: this.nextId++,
            port: message.port,
            method,
            url: requestUrl,
            headers,
            // The body follows as frames on the port; see src/preview-stream.ts.
            body: new Uint8Array(),
            bodyLength,
          },
          [channel.port2],
        );
      } catch {
        channel.port2.close();
        relay.fail(503, 'Guest unavailable');
      }
    } catch {
      if (acquired) this.pendingHttp--;
      fail();
    }
  }
  private pendingHttp = 0;
  private pendingSockets = 0;
  /** `origin` is the page's: the host's own in prefix mode, a preview origin's through a bridge. */
  private async forwardSocket(
    message: Record<string, unknown>,
    port: MessagePort,
    origin = location.origin,
    fromBridge = false,
    cookie?: string,
  ) {
    const fail = () => {
      try {
        port.postMessage({ version: VERSION, type: 'error' });
      } catch {
        // Ignored.
      }
      port.close();
    };
    let acquired = false;
    let relay: SocketRelay | undefined;
    try {
      let expectedHost = '';
      try {
        expectedHost = new URL(origin).host;
      } catch {
        return fail();
      }
      if (
        this.closed ||
        (this.bridges !== undefined && !fromBridge) ||
        message.version !== VERSION ||
        message.containerId !== this.id ||
        typeof message.port !== 'number' ||
        !Number.isInteger(message.port) ||
        !validPreviewUrl(message.url) ||
        typeof message.key !== 'string' ||
        !/^[A-Za-z0-9+/]{22}==$/.test(message.key) ||
        typeof message.protocols !== 'string' ||
        message.protocols.length > 1024 ||
        (message.protocols !== '' &&
          !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:, *[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/.test(
            message.protocols,
          )) ||
        typeof message.host !== 'string' ||
        message.host !== expectedHost ||
        typeof message.origin !== 'string' ||
        message.origin !== origin ||
        this.previewPaths.get(message.port)?.webSocket !== true ||
        this.sockets.size + this.pendingSockets >= this.policy.preview.relaysPerContainer
      )
        return fail();
      const epoch = this.previewEpochs.get(message.port) ?? 0;
      this.pendingSockets++;
      acquired = true;
      const pid = await this.rpc({ op: 'lookup', port: message.port });
      this.pendingSockets--;
      acquired = false;
      const owner = typeof pid === 'number' ? this.processes.get(pid) : undefined;
      const policy = this.previewPaths.get(message.port);
      if (
        !owner ||
        typeof pid !== 'number' ||
        policy?.pid !== pid ||
        !policy.webSocket ||
        (this.previewEpochs.get(message.port) ?? 0) !== epoch ||
        this.closed ||
        this.sockets.size >= this.policy.preview.relaysPerContainer
      )
        return fail();
      const rawHeaders: Record<string, string> = {
        host: message.host,
        origin: message.origin,
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': message.key,
        'sec-websocket-version': '13',
        ...(message.protocols ? { 'sec-websocket-protocol': message.protocols } : {}),
        ...(cookie ? { cookie } : {}),
      };
      const headers = normalizeRequestHeaders(rawHeaders, this.policy.http.headerBytes);
      if (!headers) return fail();
      const channel = new MessageChannel();
      const created = new SocketRelay(
        pid,
        port,
        channel.port1,
        () => this.sockets.delete(created),
        this.policy.timers.previewSocketIdleMs,
        message.port,
      );
      relay = created;
      this.sockets.add(created);
      try {
        owner.worker.postMessage(
          {
            type: 'upgrade',
            version: VERSION,
            id: this.nextId++,
            port: message.port,
            method: 'GET',
            url: policy.preserve
              ? `/__preview__/${this.id}/${message.port}${message.url}`
              : message.url,
            headers,
            body: new Uint8Array(),
          },
          [channel.port2],
        );
      } catch {
        channel.port2.close();
        created.close();
      }
    } catch {
      if (acquired) this.pendingSockets--;
      if (relay) relay.close();
      else fail();
    }
  }
  async resources(): Promise<{ processes: number; descriptors: number; listeners: number }> {
    const counts = await this.rpc({ op: 'resources' });
    if (
      !record(counts) ||
      typeof counts.processes !== 'number' ||
      typeof counts.descriptors !== 'number' ||
      typeof counts.listeners !== 'number'
    )
      throw fault('EPROTO', 'Invalid resource accounting');
    return {
      processes: counts.processes,
      descriptors: counts.descriptors,
      listeners: counts.listeners,
    };
  }
  async mount(files: Record<string, MountEntry>): Promise<void> {
    this.requireCacheIdle();
    this.requireInstallIdle();
    // The kernel validates again (protocol input is untrusted); this rejects
    // before the round trip and tightens any subarray views before cloning.
    await this.rpc({ op: 'mount', files: tightMountFiles(files) });
  }
  async snapshot(): Promise<FilesystemSnapshot> {
    if (this.installing) throw fault('EBUSY', 'Wait for installation before taking a snapshot');
    return parseSnapshot(await this.rpc({ op: 'snapshot' }), ...this.snapshotBounds());
  }
  async restore(snapshot: FilesystemSnapshot): Promise<void> {
    this.requireCacheIdle();
    if (this.installing) throw fault('EBUSY', 'Wait for installation before restoring a snapshot');
    const parsed = parseSnapshot(snapshot, ...this.snapshotBounds());
    // Structured cloning a view clones its entire backing buffer. Validate first
    // and own tightly sized bytes so unrelated storage cannot bypass the limit.
    const normalized: FilesystemSnapshot = {
      version: 1,
      entries: parsed.entries.map((entry) =>
        entry.type === 'file' ? { ...entry, data: new Uint8Array(entry.data) } : entry,
      ),
    };
    await this.rpc({ op: 'restore', snapshot: normalized });
  }
  async saveSnapshot(name: string): Promise<void> {
    installResourcePolicy(this.policy);
    const key = snapshotKey(name);
    await writeSnapshot(key, await this.snapshot(), this.installation.signal, this.policy);
  }
  async restoreSnapshot(name: string): Promise<void> {
    installResourcePolicy(this.policy);
    const key = snapshotKey(name);
    const snapshot = parseSnapshot(
      await readSnapshot(key, this.installation.signal, this.policy),
      ...this.snapshotBounds(),
    );
    await this.restore(snapshot);
  }
  async checkpoint(
    name: string,
    options: { startup: StartupConfiguration | null } = { startup: null },
  ): Promise<CheckpointReceipt> {
    installResourcePolicy(this.policy);
    const key = checkpointKey(name);
    if (!record(options) || Object.keys(options).some((key) => key !== 'startup'))
      throw fault('EINVAL', 'Invalid checkpoint options');
    const startup = parseStartup(options.startup, this.policy);
    this.requireCacheIdle();
    if (this.installing) throw fault('EBUSY', 'Wait for installation before checkpointing');
    this.checkpointing = true;
    try {
      const snapshot = await this.snapshot();
      const prepared = await prepareCheckpoint(
        snapshot,
        startup,
        this.installation.signal,
        this.policy,
      );
      return await commitWorkspace(
        key,
        prepared.manifest,
        prepared.blobs,
        this.installation.signal,
        this.policy,
      );
    } finally {
      this.checkpointing = false;
    }
  }
  async recover(name: string): Promise<{ revision: number; startup: StartupConfiguration | null }> {
    installResourcePolicy(this.policy);
    const key = checkpointKey(name);
    this.requireCacheIdle();
    if (this.installing) throw fault('EBUSY', 'Wait for installation before recovery');
    this.checkpointing = true;
    try {
      const saved = await loadWorkspace(key, this.installation.signal, this.policy);
      await this.rpc({ op: 'restore', snapshot: saved.snapshot });
      return { revision: saved.revision, startup: saved.startup };
    } finally {
      this.checkpointing = false;
    }
  }
  async removePackageCache(name: string): Promise<void> {
    installResourcePolicy(this.policy);
    const key = packageCacheKey(name);
    this.requireCacheIdle();
    if (this.installing) throw fault('EBUSY', 'Wait for installation before caching');
    this.caching = true;
    try {
      if ((await this.resources()).processes)
        throw fault('EBUSY', 'Stop processes before evicting their download cache');
      await removePackageCache(key, this.installation.signal, this.policy);
    } finally {
      this.caching = false;
    }
  }
  async clearPackageCache(backend?: PackageCacheBackend): Promise<void> {
    if (backend !== undefined && !isPackageCacheBackend(backend))
      throw fault('EINVAL', "Package cache backend must be 'indexeddb', 'opfs', or 'auto'");
    this.requireCacheIdle();
    if (this.closed) throw fault('EPIPE', 'Container closed');
    if (this.installing) throw fault('EBUSY', 'Wait for installation before clearing the cache');
    installResourcePolicy(this.policy);
    this.caching = true;
    try {
      await withCacheLimits(this.policy, () =>
        clearPackageCache(backend, this.installation.signal),
      );
    } finally {
      this.caching = false;
    }
  }
  async savePackageCache(name: string, options: { path: string }): Promise<void> {
    installResourcePolicy(this.policy);
    const key = packageCacheKey(name);
    const root = packageCachePath(options);
    this.requireCacheIdle();
    if (this.installing) throw fault('EBUSY', 'Wait for installation before caching');
    // Reserve synchronously before the first RPC. Earlier mutations/attachments
    // are ordered before resources(); later writers cannot change this capture.
    this.caching = true;
    try {
      if ((await this.resources()).processes)
        throw fault('EBUSY', 'Stop processes before saving their download cache');
      const pkgFs = {
        ...this.fs,
        readFile: async (p: string): Promise<string | Uint8Array> => {
          const value = await this.rpc({
            op: 'fs',
            method: 'readFileSync',
            args: [p, undefined, this.policy.snapshot.packageCacheBytes],
          });
          if (typeof value !== 'string' && !(value instanceof Uint8Array))
            throw fault('EPROTO', 'Invalid read result');
          return value;
        },
      };
      const cache = await capturePackageCache(pkgFs, root, this.installation.signal, this.policy);
      await writePackageCache(key, cache, this.installation.signal, this.policy);
    } finally {
      this.caching = false;
    }
  }
  async restorePackageCache(name: string, options: { path: string }): Promise<void> {
    installResourcePolicy(this.policy);
    const key = packageCacheKey(name);
    const root = packageCachePath(options);
    this.requireCacheIdle();
    if (this.installing) throw fault('EBUSY', 'Wait for installation before caching');
    this.caching = true;
    try {
      if ((await this.resources()).processes)
        throw fault('EBUSY', 'Stop processes before restoring their download cache');
      const cache = await validatePackageCache(
        await readPackageCache(key, this.installation.signal, this.policy),
        this.installation.signal,
        this.policy,
      );
      try {
        await this.fs.lstat(root);
        throw fault('EEXIST', 'Package cache destination already exists');
      } catch (error) {
        if (!record(error) || error.code !== 'ENOENT') throw error;
      }
      this.installation.signal.throwIfAborted();
      // The reservation covers the destination check through kernel publication.
      await this.rpc({
        op: 'mount',
        files: Object.fromEntries(
          Object.entries(cache.files).map(([name, bytes]) => [root + '/' + name, bytes]),
        ),
      });
    } finally {
      this.caching = false;
    }
  }
  async install(options: {
    cwd: string;
    omitOptional?: boolean;
    cacheBackend?: PackageCacheBackend;
    cacheStore?: PackageCacheStore | null;
    signal?: AbortSignal;
  }): Promise<InstallResult> {
    this.requireCacheIdle();
    if (this.closed) throw fault('EPIPE', 'Container closed');
    if (this.installing) throw fault('EBUSY', 'An installation is already running');
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options) ||
      Object.keys(options).some(
        (key) =>
          key !== 'cwd' &&
          key !== 'omitOptional' &&
          key !== 'cacheBackend' &&
          key !== 'cacheStore' &&
          key !== 'signal',
      )
    )
      throw fault('EINVAL', 'Install options are required');
    if (options.omitOptional !== undefined && typeof options.omitOptional !== 'boolean')
      throw fault('EINVAL', 'omitOptional must be a boolean');
    if (options.cacheBackend !== undefined && !isPackageCacheBackend(options.cacheBackend))
      throw fault('EINVAL', "Package cache backend must be 'indexeddb', 'opfs', or 'auto'");
    if (options.signal !== undefined && !(options.signal instanceof AbortSignal))
      throw fault('EINVAL', 'Invalid install abort signal');
    const validatedCacheStore =
      options.cacheStore === undefined || options.cacheStore === null
        ? options.cacheStore
        : validatePackageCacheStore(options.cacheStore);
    const callerSignal = options.signal;
    if (callerSignal?.aborted)
      throw fault('ABORT_ERR', 'Installation aborted', { kind: 'lifecycle' });
    // Reinstall this container's limits for host-side install/archive work in case
    // another `boot()` swapped globals in the same browsing context.
    installResourcePolicy(this.policy);
    const callController = new AbortController();
    const onCallerAbort = () =>
      callController.abort(fault('ABORT_ERR', 'Installation aborted', { kind: 'lifecycle' }));
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    const lifetime = callerSignal
      ? AbortSignal.any([this.installation.signal, callController.signal])
      : this.installation.signal;
    const commitTimeoutMs = Math.max(this.policy.syscall.kernelRequestTimeoutMs, 60000);
    let rollbackTimedOut = false;
    this.installing = true;
    try {
      return await installLocked(
        {
          readFile: this.fs.readFile,
          mount: async (files) => {
            await this.rpc({ op: 'mount', files: tightMountFiles(files) }, [], commitTimeoutMs);
          },
          chmod: async (filename, mode) => {
            await this.rpc({ op: 'fs', method: 'chmodSync', args: [filename, mode] });
          },
          link: async (target, filename) => {
            await this.rpc({
              op: 'fs',
              method: 'mkdirSync',
              args: [filename.slice(0, filename.lastIndexOf('/')) || '/', { recursive: true }],
            });
            if (lifetime.aborted) throw lifetime.reason;
            await this.rpc({ op: 'fs', method: 'symlinkSync', args: [target, filename] });
          },
          rm: async (_targetPath) => {
            // An empty installCommit prunes `<cwd>/node_modules` with the same
            // strict non-following lstat walk and inner-mode-agnostic teardown.
            try {
              await this.rpc(
                { op: 'installCommit', cwd: options.cwd, files: {}, executables: [], links: [] },
                [],
                commitTimeoutMs,
              );
            } catch (error) {
              // Fail closed if rollback times out so `installing=false` is never
              // observed with stale commit/prune work still queued on the kernel.
              if (!this.closed && record(error) && error.code === 'ETIMEDOUT') {
                rollbackTimedOut = true;
                void this.teardown();
              }
              throw error;
            }
          },
          commit: async (cwd, files, executables, links) => {
            const seen = new Set<ArrayBuffer>();
            const transfer: Transferable[] = [];
            for (const value of Object.values(files)) {
              if (
                value.byteLength > 0 &&
                value.buffer instanceof ArrayBuffer &&
                value.byteOffset === 0 &&
                value.byteLength === value.buffer.byteLength &&
                !seen.has(value.buffer)
              ) {
                seen.add(value.buffer);
                transfer.push(value.buffer);
              }
            }
            await this.rpc(
              { op: 'installCommit', cwd, files, executables, links },
              transfer,
              commitTimeoutMs,
            );
          },
        },
        options.cwd,
        lifetime,
        options.omitOptional,
        {
          cacheBackend: options.cacheBackend ?? this.packageCacheBackend,
          ...(validatedCacheStore !== undefined ? { cacheStore: validatedCacheStore } : {}),
          limits: this.policy,
        },
      );
    } catch (error) {
      if (rollbackTimedOut)
        throw fault('ETIMEDOUT', 'Installation rollback timed out; container torn down', {
          kind: 'channel',
        });
      throw error;
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      this.installing = false;
    }
  }
  readonly fs = {
    watch: async (
      path: string,
      options: { recursive?: boolean } = {},
    ): Promise<ReadableStream<FilesystemChange>> => {
      if (typeof path !== 'string') throw fault('EINVAL', 'Invalid path');
      if (
        !record(options) ||
        Array.isArray(options) ||
        Object.keys(options).some((key) => key !== 'recursive') ||
        (options.recursive !== undefined && typeof options.recursive !== 'boolean')
      )
        throw fault('EINVAL', 'Invalid watch options');
      const channel = new MessageChannel();
      const token = crypto.randomUUID();
      try {
        await this.rpc(
          {
            op: 'hostWatch',
            path,
            recursive: options.recursive ?? false,
            token,
            port: channel.port2,
          },
          [channel.port2],
        );
        if (this.closed) throw fault('EPIPE', 'Container closed');
        return filesystemWatch(
          channel.port1,
          async () => {
            if (!this.closed)
              await this.rpc({ op: 'hostUnwatch', token }).catch((err: unknown) => {
                if (!this.closed) throw err;
              });
          },
          this.installation.signal,
        );
      } catch (error) {
        // Also reaches a registration whose RPC response arrived after its timeout.
        try {
          channel.port1.postMessage({ version: VERSION, type: 'close' });
        } catch {
          /* Closed or neutered. */
        }
        channel.port1.close();
        channel.port2.close();
        if (!this.closed) void this.rpc({ op: 'hostUnwatch', token }).catch(() => undefined);
        throw error;
      }
    },
    readFile: async (path: string, encoding?: 'utf8'): Promise<string | Uint8Array> => {
      if (typeof path !== 'string' || (encoding !== undefined && encoding !== 'utf8'))
        throw fault('EINVAL', 'Invalid readFile arguments');
      const value = await this.rpc({ op: 'fs', method: 'readFileSync', args: [path, encoding] });
      if (typeof value !== 'string' && !(value instanceof Uint8Array))
        throw fault('EPROTO', 'Invalid read result');
      const limit = this.policy.filesystem.fileReadBytes;
      const actual = typeof value === 'string' ? value.length : value.byteLength;
      if (actual > limit)
        throw fault('E2BIG', `File exceeds ${limit} byte read limit`, { limit, actual });
      return value;
    },
    writeFile: async (path: string, data: string | Uint8Array): Promise<void> => {
      if (typeof path !== 'string' || (typeof data !== 'string' && !isUnsharedUint8Array(data)))
        throw fault('EINVAL', 'Invalid writeFile arguments');
      this.requireCacheIdle();
      this.requireInstallIdle();
      const payload = typeof data === 'string' ? data : tightBytes(data);
      await this.rpc({ op: 'fs', method: 'writeFileSync', args: [path, payload] });
    },
    readdir: async (path: string): Promise<string[]> => {
      if (typeof path !== 'string') throw fault('EINVAL', 'Invalid path');
      const value = await this.rpc({ op: 'fs', method: 'readdirSync', args: [path] });
      if (
        !Array.isArray(value) ||
        !Array.from(value).every((name: unknown) => typeof name === 'string')
      )
        throw fault('EPROTO', 'Invalid directory listing');
      return value;
    },
    stat: async (path: string): Promise<FileStat> => {
      if (typeof path !== 'string') throw fault('EINVAL', 'Invalid path');
      return fileStat(await this.rpc({ op: 'fs', method: 'statSync', args: [path] }));
    },
    lstat: async (path: string): Promise<FileStat> => {
      if (typeof path !== 'string') throw fault('EINVAL', 'Invalid path');
      return fileStat(await this.rpc({ op: 'fs', method: 'lstatSync', args: [path] }));
    },
    mkdir: async (
      path: string,
      options: { recursive?: boolean; mode?: number } = {},
    ): Promise<void> => {
      if (typeof path !== 'string') throw fault('EINVAL', 'Invalid path');
      if (
        !record(options) ||
        Array.isArray(options) ||
        Object.keys(options).some((key) => key !== 'recursive' && key !== 'mode') ||
        (options.recursive !== undefined && typeof options.recursive !== 'boolean') ||
        (options.mode !== undefined &&
          (!Number.isSafeInteger(options.mode) || options.mode < 0 || options.mode > 0o7777))
      )
        throw fault('EINVAL', 'Invalid mkdir options');
      this.requireCacheIdle();
      this.requireInstallIdle();
      await this.rpc({
        op: 'fs',
        method: 'mkdirSync',
        args: [
          path,
          {
            ...(options.recursive !== undefined ? { recursive: options.recursive } : {}),
            ...(options.mode !== undefined ? { mode: options.mode } : {}),
          },
        ],
      });
    },
    rename: async (source: string, destination: string): Promise<void> => {
      if (typeof source !== 'string' || typeof destination !== 'string')
        throw fault('EINVAL', 'Invalid rename paths');
      this.requireCacheIdle();
      this.requireInstallIdle();
      await this.rpc({ op: 'fs', method: 'renameSync', args: [source, destination] });
    },
    rm: async (
      path: string,
      options: { recursive?: boolean; force?: boolean } = {},
    ): Promise<void> => {
      if (typeof path !== 'string') throw fault('EINVAL', 'Invalid path');
      if (
        !record(options) ||
        Array.isArray(options) ||
        Object.keys(options).some((key) => key !== 'recursive' && key !== 'force') ||
        (options.recursive !== undefined && typeof options.recursive !== 'boolean') ||
        (options.force !== undefined && typeof options.force !== 'boolean')
      )
        throw fault('EINVAL', 'Invalid removal options');
      this.requireCacheIdle();
      this.requireInstallIdle();
      await this.rpc({
        op: 'fs',
        method: 'rmSync',
        args: [
          path,
          {
            ...(options.recursive !== undefined ? { recursive: options.recursive } : {}),
            ...(options.force !== undefined ? { force: options.force } : {}),
          },
        ],
      });
    },
  };
  async spawn(
    command: string,
    argv: string[],
    options: SpawnOptions = {},
  ): Promise<ContainerProcess> {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options) ||
      Object.keys(options).some(
        (key) => key !== 'stdin' && key !== 'terminal' && key !== 'cwd' && key !== 'env',
      ) ||
      (options.stdin !== undefined && options.stdin !== 'pipe' && options.stdin !== 'ignore')
    )
      throw fault('EINVAL', 'Invalid spawn options');
    const terminal =
      options.terminal === undefined ? undefined : terminalDimensions(options.terminal);
    if (terminal && options.stdin === 'ignore') throw fault('EINVAL', 'A terminal requires input');
    if (command !== 'node' && command !== 'sh')
      throw fault('ENOSYS', 'Only node <entry> or sh -c <command> is supported');
    return this.spawnProcess(
      command,
      argv,
      {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        terminal,
      },
      undefined,
      undefined,
      terminal !== undefined || options.stdin === 'pipe',
    );
  }
  private async spawnProcess(
    command: string,
    argv: string[],
    options: InternalSpawnOptions,
    parent?: number,
    bridge?: MessagePort,
    stdinPipe = false,
    stdinInherit = false,
    ipcPort?: MessagePort,
    ipcSerialization: 'json' | 'advanced' = 'json',
    thread?: {
      port: MessagePort;
      data: unknown;
      processId: number;
      threadId?: number;
      parentTid?: number;
      tidSab?: SharedArrayBuffer;
      timeOrigin?: number;
      scope?: string;
      name?: string;
      dataUrl?: boolean;
      evalSource?: string;
      environmentData?: unknown;
      resourceLimits?: Record<string, number>;
      threadPorts?: MessagePort[];
      portStates?: unknown;
      transfer?: Transferable[];
    },
    execArgv: unknown = [],
    outputPipes: OutputPipes = createOutputPipes(),
    stdio: StdioBindings = [null, null, null],
    reservedPid?: number,
  ): Promise<ContainerProcess> {
    installResourcePolicy(this.policy);
    const startup = parseExecArgv(execArgv);
    if (
      typeof command !== 'string' ||
      !Array.isArray(argv) ||
      Array.from(argv).some(
        (arg, index) => typeof arg !== 'string' || (index === 0 && !arg) || arg.includes('\0'),
      ) ||
      !record(options) ||
      (options.cwd !== undefined &&
        (typeof options.cwd !== 'string' ||
          !options.cwd.startsWith('/') ||
          options.cwd.includes('\0') ||
          options.cwd.length > 4096)) ||
      (options.env !== undefined &&
        (!record(options.env) ||
          Array.isArray(options.env) ||
          Object.entries(options.env).some(
            ([key, value]) =>
              typeof value !== 'string' ||
              key === '' ||
              key === '__proto__' ||
              key.includes('\0') ||
              key.includes('=') ||
              value.includes('\0'),
          )))
    ) {
      throw fault(
        'EINVAL',
        'spawn requires string arguments, absolute cwd, and string environment values',
      );
    }
    const cleanArgv = Array.from(argv);
    const cleanEnv = options.env ? Object.fromEntries(Object.entries(options.env)) : undefined;
    if (
      (command !== 'node' && command !== 'sh' && command !== 'posix') ||
      (cleanArgv.length < 1 && (parent === undefined || command === 'posix'))
    )
      throw fault('ENOSYS', 'Only node <entry> or sh -c <command> is supported');
    if (this.closed) throw fault('EPIPE', 'Container closed');
    if (parent !== undefined && !this.processes.has(parent))
      throw fault('EPIPE', 'Parent process exited during child startup');
    // An existing parent makes cache preflight reject. Its descendants must
    // remain runnable while that resource query is in flight.
    if (parent === undefined) {
      this.requireCacheIdle();
      this.requireInstallIdle();
    }
    const maxProcesses = this.policy.child.maxProcesses;
    const activeProcesses = this.processes.size + this.startingProcesses + this.finishing.size;
    if (activeProcesses >= maxProcesses)
      throw fault('EAGAIN', `Process count exceeds ${maxProcesses} process limit`, {
        kind: 'limit',
        limit: maxProcesses,
        actual: activeProcesses + 1,
      });
    const pid =
      parent !== undefined &&
      reservedPid !== undefined &&
      Number.isSafeInteger(reservedPid) &&
      reservedPid > 0 &&
      !this.processes.has(reservedPid) &&
      !this.finishing.has(reservedPid)
        ? reservedPid
        : Atomics.add(this.pidCounter, 0, 1);
    const ppid = thread
      ? parent !== undefined
        ? (this.processes.get(parent)?.ppid ?? 0)
        : 0
      : (parent ?? 0);
    const inheritedTerminal =
      parent === undefined || thread ? undefined : this.processes.get(parent)?.terminal;
    const terminal = options.terminal
      ? {
          device: {
            dimensions: terminalDimensions(options.terminal),
            owner: pid,
            foreground: new Set<number>(),
            interruptEpoch: 0,
          },
          fds: [true, true, true],
        }
      : inheritedTerminal
        ? {
            device: inheritedTerminal.device,
            // A standard descriptor number names that parent descriptor in any slot.
            fds: stdio.map((binding, fd) => {
              const source = binding === 'inherit' ? fd : binding;
              return source !== null && source < 3 && inheritedTerminal.fds[source] === true;
            }),
          }
        : undefined;
    // Threads do not inherit TTY descriptors, but pending admissions still
    // belong to the foreground job containing their nearest terminal ancestor.
    let admissionDevice = terminal?.device;
    for (
      let ancestor = parent;
      !admissionDevice && ancestor !== undefined;
      ancestor = this.processes.get(ancestor)?.parent
    )
      admissionDevice = this.processes.get(ancestor)?.terminal?.device;
    const interruptEpoch = admissionDevice?.interruptEpoch;
    this.startingProcesses++;
    let tracked: Promise<unknown> | undefined;
    let runDone = false;
    const run = (async (): Promise<ContainerProcess> => {
      let registered = false;
      let kernelAttached = false;
      let channel: MessageChannel | undefined;
      let workerCreated: Worker | undefined;
      let handleCreated: ContainerProcess | undefined;
      const flowBuf = createFlowBuffer();
      const flow = new Int32Array(flowBuf);
      try {
        channel = new MessageChannel();
        const shared = new SharedArrayBuffer(HEADER_BYTES + CAPACITY);
        const fsEpoch = new SharedArrayBuffer(8);
        const attached = await this.rpc(
          {
            op: 'attach',
            pid,
            shared,
            port: channel.port1,
            stdinPipe,
            terminal: options.terminal !== undefined,
            stdinParent: stdinInherit ? parent : undefined,
            descriptorParent: parent,
            stdio,
            flow: flowBuf,
            sabRequests: true,
            fsEpoch,
          },
          [channel.port1],
        ).catch((error: unknown) => {
          // A timed-out attach RPC may still land in the kernel's table after rejection.
          if (record(error) && error.code === 'ETIMEDOUT') kernelAttached = true;
          throw error;
        });
        kernelAttached = true;
        if (
          !Array.isArray(attached) ||
          attached.length > 3 ||
          Array.from(attached).some((fd) => fd !== 0 && fd !== 1 && fd !== 2)
        )
          throw fault('EPROTO', 'Invalid stdio attachment reply');
        const fileStdio: number[] = Array.from(attached);
        if (this.closed || (parent !== undefined && !this.processes.has(parent)))
          throw fault('EPIPE', 'Parent process exited during child startup');
        if (
          parent !== undefined &&
          admissionDevice &&
          (admissionDevice.interruptEpoch !== interruptEpoch ||
            this.processes.get(parent)?.commandInterrupted)
        ) {
          channel.port2.close();
          ipcPort?.close();
          thread?.port.close();
          if (thread?.threadPorts)
            for (const tp of thread.threadPorts) {
              try {
                tp.postMessage({ version: VERSION, type: 'close' });
              } catch {
                // Best effort.
              }
              tp.close();
            }
          if (thread?.transfer) {
            for (const item of thread.transfer) {
              if (item instanceof MessagePort) item.close();
            }
          }
          kernelAttached = false;
          try {
            await this.rpc({ op: 'remove', pid });
          } catch (removeErr) {
            if (!this.closed) void this.teardown();
            throw removeErr;
          }
          bridge?.postMessage({ type: 'spawned', version: VERSION, pid });
          bridge?.postMessage({ type: 'exit', version: VERSION, code: 130, signal: 'SIGINT' });
          bridge?.close();
          const cancelled = new ContainerProcess(pid, async () => {});
          cancelled.complete(130);
          return cancelled;
        }

        let inputEnded = !stdinPipe;
        let inputFailed = false;
        let bridgeClosed = false;
        const stdinStep = Math.min(65536, Math.max(1, Math.floor(this.policy.child.pipeBytes / 2)));
        // Serializes 64 KiB (or smaller) host->kernel stdin forwarding per piped
        // process so backpressure, ordering and close/EOF interleave safely for
        // top-level input and bridged child stdin alike.
        let stdinChain: Promise<unknown> = Promise.resolve();
        const enqueueStdin = (bytes: Uint8Array | null): Promise<void> => {
          const op = async (): Promise<void> => {
            if (inputFailed || this.closed || !this.processes.has(pid))
              throw fault('EPIPE', 'Process stdin is closed');
            if (bytes === null) {
              await this.rpc({ op: 'stdin', pid, bytes: null, backpressure: true });
              return;
            }
            if (bytes.byteLength === 0) {
              const empty = new Uint8Array(0);
              await this.rpc({ op: 'stdin', pid, bytes: empty, backpressure: true }, [
                empty.buffer,
              ]);
              return;
            }
            let off = 0;
            while (off < bytes.byteLength) {
              if (inputFailed || this.closed || !this.processes.has(pid))
                throw fault('EPIPE', 'Process stdin is closed');
              const end = Math.min(off + stdinStep, bytes.byteLength);
              const chunk = sliceBytes(bytes, off, end);
              let wake!: () => void;
              const drained = new Promise<void>((resolve) => {
                wake = resolve;
              });
              let waiters = this.drainWaiters.get(pid);
              if (!waiters) {
                waiters = new Set();
                this.drainWaiters.set(pid, waiters);
              }
              waiters.add(wake);
              let blocked = false;
              try {
                const reply = await this.rpc(
                  { op: 'stdin', pid, bytes: chunk, backpressure: true },
                  [chunk.buffer],
                );
                blocked = record(reply) && reply.blocked === true;
              } finally {
                if (!blocked) {
                  waiters.delete(wake);
                  if (waiters.size === 0 && this.drainWaiters.get(pid) === waiters)
                    this.drainWaiters.delete(pid);
                }
              }
              if (blocked) await drained;
              else off = end;
            }
          };
          const next = stdinChain.then(op, op).catch((err: unknown) => {
            inputFailed = true;
            throw err;
          });
          stdinChain = next.catch(() => undefined);
          return next;
        };

        const worker = new Worker(new URL('process.js', this.assetBaseURL), { type: 'module' });
        workerCreated = worker;
        if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
          recordBenchCounter(thread ? BENCH_GUEST_THREADS_STARTED : BENCH_GUEST_PROCESSES_STARTED);
        }
        const handle = new ContainerProcess(
          pid,
          () => this.finish(pid, 137),
          parent === undefined && stdinPipe
            ? async (bytes) => {
                if (bytes === null && (!this.processes.has(pid) || inputEnded || inputFailed)) {
                  inputEnded = true;
                  return;
                }
                if (!this.processes.has(pid) || inputEnded)
                  throw fault('EPIPE', 'Process stdin is closed');
                if (bytes === null) inputEnded = true;
                try {
                  await enqueueStdin(bytes);
                } catch (error) {
                  const code = record(error) ? error.code : undefined;
                  if (
                    bytes === null &&
                    !this.processes.has(pid) &&
                    (code === 'EPIPE' || code === 'ESRCH')
                  )
                    return;
                  throw error;
                }
              }
            : undefined,
          options.terminal
            ? (dimensions) => {
                if (!this.processes.has(pid)) throw fault('EPIPE', 'Process has exited');
                if (!terminal) throw fault('ENOTTY', 'Process has no terminal');
                terminal.device.dimensions = dimensions;
                for (const entry of this.processes.values())
                  if (
                    entry.terminal?.device === terminal.device &&
                    entry.terminal.fds.some(Boolean)
                  )
                    entry.worker.postMessage({
                      type: 'terminal-resize',
                      version: VERSION,
                      dimensions,
                    });
              }
            : undefined,
          this.policy.child.stdinChunkBytes,
          bridge ? 1 : this.policy.child.captureBytes,
          bridge ? 1 : this.policy.child.outputObserverBytes,
        );
        handleCreated = handle;
        const process: NonNullable<ReturnType<typeof this.processes.get>> = {
          worker,
          handle,
          modules: new Map<string, string>(),
          moduleBytes: 0,
          parent,
          ppid,
          bridge,
          flow,
          onBridgeClosed: () => {
            bridgeClosed = true;
          },
          terminal,
          interactiveShell: command === 'sh' && cleanArgv.length === 1 && cleanArgv[0] === '-i',
          commandInterrupted: false,
          threadScope: thread?.scope,
          threadId: thread?.threadId,
        };
        if (parent !== undefined && this.processes.get(parent)?.interactiveShell && terminal)
          terminal.device.foreground.add(pid);
        this.processes.set(pid, process);
        registered = true;
        this.startingProcesses--;
        if (thread?.scope !== undefined && thread.threadId !== undefined) {
          const key = `${thread.scope}:${thread.threadId}`;
          const queued = this.pendingThreads.get(key);
          if (queued) {
            this.pendingThreads.delete(key);
            for (const deliver of queued) deliver(process);
          }
        }

        const outWindow = outputWindow(
          this.policy.child.outputObserverBytes,
          this.policy.child.outputBytes,
        );
        let hostUnacked = 0;
        let lastInputId = 0;
        let inputDeliveries = 0;
        let inputBytes = 0;
        // Unguessable per-process segment so a leaked containerId/pid cannot forge a consuming GET.
        const modulePrefix = `/__modules__/${this.id}/${pid}/${crypto.randomUUID().replaceAll('-', '')}/`;

        worker.onmessage = (event: MessageEvent<unknown>) => {
          const message = event.data;
          if (!record(message) || this.processes.get(pid) !== process) return;
          if (message.type === 'terminal-prompt' && message.version === VERSION) {
            if (process.interactiveShell) process.commandInterrupted = false;
            return;
          }
          if (message.type === 'page-memory' && message.version === VERSION) {
            answerPageHeap(message.shared);
            return;
          }
          if (message.type === 'process-kill' && message.version === VERSION) {
            answerProcessKill(
              message.targetPid,
              message.signal,
              message.shared,
              this.processes,
              (targetPid) => {
                void this.finish(targetPid, 137, 'SIGKILL');
              },
              (targetPid, signal) => {
                const pending = this.pendingSpawns.get(targetPid);
                if (!pending) return undefined;
                if (signal === 0) return 0;
                if (signal === 9) {
                  pending.pendingKill = true;
                  return 0;
                }
                if (signal === 2 || signal === 15) {
                  pending.pendingSignals.push(signal === 2 ? 'SIGINT' : 'SIGTERM');
                  return 0;
                }
                return -38;
              },
            );
            return;
          }
          if (message.type === 'signal-ack' && message.version === VERSION) {
            if (process.interrupt && message.id === process.interrupt.id) {
              clearTimeout(process.interrupt.timer);
              process.interrupt = undefined;
            }
            return;
          }
          if (message.type === 'spawn-child') {
            this.handleSpawnChild(pid, message, outputPipes);
            return;
          }
          if (message.type === 'thread-message' && message.version === VERSION) {
            const replyPort = message.replyPort;
            const rawPorts = Array.isArray(message.threadPorts)
              ? message.threadPorts.filter(
                  (item): item is MessagePort => item instanceof MessagePort,
                )
              : [];
            const rawBuffers = Array.isArray(message.transferBuffers)
              ? message.transferBuffers.filter(
                  (item): item is ArrayBuffer => item instanceof ArrayBuffer,
                )
              : [];
            const closeAll = () => {
              for (const p of rawPorts) {
                try {
                  p.postMessage({ version: VERSION, type: 'close' });
                  p.close();
                } catch {
                  // Best effort.
                }
              }
              if (replyPort instanceof MessagePort) {
                try {
                  replyPort.postMessage({
                    version: VERSION,
                    type: 'error',
                    code: 'ERR_WORKER_MESSAGING_FAILED',
                  });
                } catch {
                  // Sender gone.
                }
                try {
                  replyPort.close();
                } catch {
                  // Best effort.
                }
              }
            };
            const targetTid = message.targetTid;
            if (
              !(replyPort instanceof MessagePort) ||
              typeof targetTid !== 'number' ||
              !Number.isSafeInteger(targetTid) ||
              targetTid < 0 ||
              process.threadScope === undefined
            ) {
              closeAll();
              return;
            }
            const deliverTo = (
              targetProc: NonNullable<ReturnType<typeof this.processes.get>> | undefined,
            ) => {
              if (!targetProc) {
                closeAll();
                return;
              }
              const transferSet = new Set<Transferable>();
              transferSet.add(replyPort);
              for (const p of rawPorts) transferSet.add(p);
              for (const b of rawBuffers) transferSet.add(b);
              try {
                targetProc.worker.postMessage(
                  {
                    type: 'thread-message',
                    version: VERSION,
                    sourceTid: process.threadId ?? 0,
                    value: message.value,
                    replyPort,
                    ...(rawPorts.length ? { threadPorts: rawPorts } : {}),
                    ...(Array.isArray(message.portStates)
                      ? { portStates: message.portStates }
                      : {}),
                    ...(rawBuffers.length ? { transferBuffers: rawBuffers } : {}),
                  },
                  Array.from(transferSet),
                );
              } catch {
                closeAll();
              }
            };
            let targetProc: NonNullable<ReturnType<typeof this.processes.get>> | undefined;
            for (const candidate of this.processes.values()) {
              if (
                candidate.threadScope === process.threadScope &&
                candidate.threadId === targetTid
              ) {
                targetProc = candidate;
                break;
              }
            }
            if (targetProc) {
              deliverTo(targetProc);
            } else {
              const key = `${process.threadScope}:${targetTid}`;
              const queued = this.pendingThreads.get(key);
              if (queued) queued.push(deliverTo);
              else closeAll();
            }
            return;
          }
          if (
            message.type === 'unpublish-modules' &&
            message.version === VERSION &&
            Array.isArray(message.paths)
          ) {
            const prefix = modulePrefix;
            for (const p of message.paths) {
              if (typeof p !== 'string' || !p.startsWith(prefix)) continue;
              const src = process.modules.get(p);
              if (src !== undefined) {
                process.modules.delete(p);
                process.moduleBytes = Math.max(
                  0,
                  process.moduleBytes - p.length - new TextEncoder().encode(src).length,
                );
              }
            }
            return;
          }
          if (message.type === 'publish-modules') {
            const reply = event.ports[0];
            if (!reply) return;
            try {
              if (message.version !== VERSION || !Array.isArray(message.modules))
                throw fault('EPROTO', 'Invalid module publication');
              if (
                process.modules.size + message.modules.length >
                this.policy.modules.countPerProcess
              )
                throw fault('E2BIG', 'Module count exceeds process limit');
              const prefix = modulePrefix;
              const srcLimit = Math.min(
                this.policy.modules.sourceBytes,
                this.policy.preview.moduleSourceBytes,
              );
              const entries = new Map<string, string>();
              let mbytes = 0;
              for (const entry of message.modules) {
                if (
                  !Array.isArray(entry) ||
                  entry.length !== 2 ||
                  typeof entry[0] !== 'string' ||
                  typeof entry[1] !== 'string'
                )
                  throw fault('EPROTO', 'Invalid module entry');
                const [url, source] = entry;
                // Cheap pre-checks before regex/URL parsing bound hostile lengths.
                if (url.length > srcLimit || source.length > srcLimit)
                  throw fault('E2BIG', 'Module entry exceeds process limit');
                // Canonical fetchable pathname only (no query/fragment/dot collapse):
                // the service worker forwards `url.pathname`, so non-canonical keys
                // would be unreachable stranded entries.
                let canonical = false;
                if (
                  url.length > prefix.length &&
                  url.startsWith(prefix) &&
                  !/[^A-Za-z0-9_.~!$&'()*+,;=:@/%-]/.test(url) &&
                  !/%(?![0-9A-Fa-f]{2})/.test(url)
                ) {
                  try {
                    canonical = new URL(url, 'http://localhost').pathname === url;
                  } catch {
                    canonical = false;
                  }
                }
                if (!canonical) throw fault('EPROTO', 'Invalid module URL');
                const size = new TextEncoder().encode(source).length;
                mbytes += url.length + size;
                if (
                  size > srcLimit ||
                  process.moduleBytes + mbytes > this.policy.modules.graphBytes
                )
                  throw fault('E2BIG', 'Module source exceeds process limit');
                if (entries.has(url) || process.modules.has(url))
                  throw fault('EEXIST', 'Module URL was already published');
                entries.set(url, source);
              }
              // Validate the entire graph before publishing any member. A failed
              // graph cannot strand dependency URLs and poison a later import.
              for (const [url, source] of entries) process.modules.set(url, source);
              process.moduleBytes += mbytes;
              reply.postMessage({ ok: true });
            } catch (error) {
              reply.postMessage({ ok: false, error: errorRecord(error) });
            }
            reply.close();
            return;
          }
          if (
            message.type === 'output' &&
            (message.stream === 'stdout' || message.stream === 'stderr') &&
            isUnsharedUint8Array(message.bytes)
          ) {
            const len = message.bytes.byteLength;
            if (len === 0) return;
            const cost = outputCost(len, outWindow);
            if (len > OUTPUT_CHUNK_MAX || hostUnacked + cost > outWindow) {
              void this.finish(pid, 137);
              return;
            }
            const tight = tightBytes(message.bytes);
            if (bridge) {
              hostUnacked += cost;
              bridge.postMessage(
                { type: 'output', version: VERSION, stream: message.stream, bytes: tight, cost },
                [tight.buffer],
              );
            } else {
              const deferred = handle.output(message.stream, tight);
              if (deferred) {
                hostUnacked += cost;
                void deferred.then(() => {
                  hostUnacked -= cost;
                  releaseOutput(flow, cost);
                });
              } else {
                releaseOutput(flow, cost);
              }
            }
            return;
          }
          if (
            thread &&
            message.version === VERSION &&
            (message.type === 'thread-online' || message.type === 'thread-error')
          ) {
            bridge?.postMessage(
              message.type === 'thread-online'
                ? { type: 'thread-online', version: VERSION }
                : {
                    type: 'thread-error',
                    version: VERSION,
                    message: typeof message.message === 'string' ? message.message : 'Worker error',
                    name: typeof message.name === 'string' ? message.name : 'Error',
                    ...(typeof message.serialized === 'string' &&
                    message.serialized.length <= 300_000
                      ? { serialized: message.serialized }
                      : {}),
                    ...(typeof message.threadSent === 'number' &&
                    Number.isSafeInteger(message.threadSent) &&
                    message.threadSent >= 0
                      ? { threadSent: message.threadSent }
                      : {}),
                  },
            );
            return;
          }
          if (
            message.type === 'exit' &&
            typeof message.code === 'number' &&
            Number.isSafeInteger(message.code) &&
            (message.signal === undefined ||
              message.signal === 'SIGTERM' ||
              message.signal === 'SIGINT' ||
              message.signal === 'SIGPIPE' ||
              message.signal === 'SIGKILL' ||
              message.signal === 'SIGABRT')
          ) {
            const ipcSent =
              typeof message.ipcSent === 'number' &&
              Number.isSafeInteger(message.ipcSent) &&
              message.ipcSent >= 0
                ? message.ipcSent
                : undefined;
            void this.finish(pid, message.code | 0, message.signal, ipcSent);
          }
        };
        worker.onerror = (event) => {
          if (this.processes.get(pid) !== process) return;
          const errMsg =
            event.message ||
            `EASSET: Process worker failed (${new URL('process.js', this.assetBaseURL).href}); check assetBaseURL and hosting headers`;
          if (thread) {
            bridge?.postMessage({
              type: 'thread-error',
              version: VERSION,
              message: errMsg,
              name: 'Error',
            });
            void this.finish(pid, 1);
            return;
          }
          const bytes = new TextEncoder().encode(errMsg + '\n');
          if (bridge)
            bridge.postMessage({ type: 'output', version: VERSION, stream: 'stderr', bytes });
          else void handle.output('stderr', bytes);
          void this.finish(pid, 1);
        };
        if (bridge) {
          bridge.onmessage = (event: MessageEvent<unknown>) => {
            if (bridgeClosed) return;
            const message = event.data;
            if (!record(message) || message.version !== VERSION) return;
            if (
              message.type === 'output-ack' &&
              typeof message.bytes === 'number' &&
              Number.isSafeInteger(message.bytes) &&
              message.bytes > 0
            ) {
              const ack = Math.min(message.bytes, hostUnacked);
              if (ack > 0) {
                hostUnacked -= ack;
                releaseOutput(flow, ack);
              }
              return;
            }
            if (
              message.type === 'stdin' &&
              typeof message.id === 'number' &&
              Number.isSafeInteger(message.id) &&
              (message.bytes === null || isUnsharedUint8Array(message.bytes))
            ) {
              const msgId = message.id;
              let added = 0;
              let accepted = false;
              const replyError = (error: unknown) => {
                if (bridgeClosed) return;
                const failure = errorRecord(error);
                const exited =
                  this.processes.get(pid) !== process &&
                  (failure.code === 'EPIPE' || failure.code === 'ESRCH');
                bridge.postMessage(
                  exited
                    ? { type: 'stdin-ack', version: VERSION, id: msgId, ignored: true }
                    : {
                        type: 'stdin-ack',
                        version: VERSION,
                        id: msgId,
                        error: failure.message,
                        code: failure.code,
                      },
                );
              };
              try {
                if (msgId <= lastInputId) throw fault('EPROTO', 'Stale stdin write');
                lastInputId = msgId;
                if (inputEnded || inputFailed || this.processes.get(pid) !== process)
                  throw fault('EPIPE', 'Child stdin is closed');
                added = message.bytes?.byteLength ?? 0;
                if (
                  inputDeliveries >= this.policy.child.inputQueueDeliveries ||
                  inputBytes + added > this.policy.child.inputQueueBytes
                )
                  throw fault('E2BIG', 'Child input delivery queue exceeds limit');
                inputDeliveries++;
                inputBytes += added;
                accepted = true;
                if (message.bytes === null) inputEnded = true;
                // Ack only after kernel acceptance / drain so bridge acks apply
                // end-to-end backpressure to `child.stdin` and spawnSync pumps.
                void enqueueStdin(message.bytes === null ? null : tightBytes(message.bytes)).then(
                  () => {
                    inputDeliveries--;
                    inputBytes -= added;
                    if (!bridgeClosed)
                      bridge.postMessage({ type: 'stdin-ack', version: VERSION, id: msgId });
                  },
                  (error: unknown) => {
                    inputDeliveries--;
                    inputBytes -= added;
                    replyError(error);
                  },
                );
              } catch (error) {
                if (accepted) {
                  inputDeliveries--;
                  inputBytes -= added;
                }
                replyError(error);
              }
              return;
            }
            if (message.type === 'kill' && this.processes.get(pid) === process) {
              const signal = message.signal;
              if (signal === undefined) void this.finish(pid, thread ? 1 : 137);
              else if (!thread && signal === 'SIGKILL') void this.finish(pid, 137, signal);
              else if (!thread && (signal === 'SIGTERM' || signal === 'SIGINT')) {
                signalFlow(flow, signal);
                worker.postMessage({ type: 'signal', version: VERSION, signal });
              }
            }
          };
        }
        const bootThread = thread
          ? {
              port: thread.port,
              data: thread.data,
              processId: thread.processId,
              ...(thread.threadId !== undefined ? { threadId: thread.threadId } : {}),
              ...(thread.parentTid !== undefined ? { parentTid: thread.parentTid } : {}),
              ...(thread.tidSab !== undefined ? { tidSab: thread.tidSab } : {}),
              ...(thread.timeOrigin !== undefined ? { timeOrigin: thread.timeOrigin } : {}),
              ...(thread.scope !== undefined ? { scope: thread.scope } : {}),
              ...(thread.name !== undefined ? { name: thread.name } : {}),
              ...(thread.dataUrl !== undefined ? { dataUrl: thread.dataUrl } : {}),
              ...(thread.evalSource !== undefined ? { evalSource: thread.evalSource } : {}),
              ...(thread.environmentData !== undefined
                ? { environmentData: thread.environmentData }
                : {}),
              ...(thread.resourceLimits !== undefined
                ? { resourceLimits: thread.resourceLimits }
                : {}),
              ...(thread.threadPorts !== undefined ? { threadPorts: thread.threadPorts } : {}),
              ...(thread.portStates !== undefined ? { portStates: thread.portStates } : {}),
            }
          : undefined;
        try {
          if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
            const benchBuffer = getBenchCountersBuffer();
            if (benchBuffer) {
              worker.postMessage({ type: 'bench-counters', buffer: benchBuffer });
            }
          }
          worker.postMessage(
            {
              type: 'boot',
              version: VERSION,
              advisoryHeapLimit: this.advisoryHeapLimit,
              httpAgentMode: this.httpAgentMode,
              httpOmitHeaders: this.httpOmitHeaders,
              resources: this.policy,
              asyncContext: this.asyncContext,
              ...(this.contextCompilerWasmURL !== undefined
                ? { contextCompilerWasmURL: this.contextCompilerWasmURL }
                : {}),
              command,
              stdinPipe,
              pid,
              ppid,
              ipcPort,
              ipcSerialization,
              thread: bootThread,
              argv: cleanArgv,
              execArgv: startup.argv,
              options: {
                ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
                ...(cleanEnv !== undefined ? { env: cleanEnv } : {}),
                ...(typeof options.argv0 === 'string' && !options.argv0.includes('\0')
                  ? { argv0: options.argv0 }
                  : {}),
                terminal: terminal?.device.dimensions,
              },
              terminalFds: terminal?.fds,
              outputPipes,
              fileStdio,
              shared,
              fsEpoch,
              flow: flowBuf,
              moduleBase: new URL(modulePrefix, location.origin).href,
              port: channel.port2,
            },
            [
              channel.port2,
              ...(ipcPort ? [ipcPort] : []),
              ...(thread ? [thread.port, ...(thread.transfer ?? [])] : []),
            ],
          );
        } catch (error) {
          throw asCloneFault(error);
        }
        if (bridge) bridge.postMessage({ type: 'spawned', version: VERSION, pid });
        const pendingSpawn = this.pendingSpawns.get(pid);
        if (pendingSpawn) {
          this.pendingSpawns.delete(pid);
          if (pendingSpawn.pendingKill) {
            void this.finish(pid, 137, 'SIGKILL');
          } else {
            for (const sigName of pendingSpawn.pendingSignals) {
              signalFlow(flow, sigName);
              worker.postMessage({ type: 'signal', version: VERSION, signal: sigName });
            }
          }
        }
        return handle;
      } catch (error) {
        abortFlow(flow);
        channel?.port2.close();
        if (registered && workerCreated && this.processes.get(pid)?.worker === workerCreated) {
          const cur = this.processes.get(pid);
          if (cur) {
            cur.bridge = undefined;
            cur.onBridgeClosed?.();
            if (bridge) bridge.onmessage = null;
          }
          await this.finish(pid, 137).catch(() => undefined);
        } else {
          workerCreated?.terminate();
          handleCreated?.complete(137);
          const staleWaiters = this.drainWaiters.get(pid);
          if (staleWaiters) {
            this.drainWaiters.delete(pid);
            for (const wake of staleWaiters) wake();
          }
          if (kernelAttached && !this.closed) {
            try {
              await this.rpc({ op: 'remove', pid });
            } catch {
              if (!this.closed) void this.teardown();
            }
          }
        }
        throw error;
      } finally {
        runDone = true;
        this.pendingSpawns.delete(pid);
        if (!registered) {
          this.startingProcesses--;
          if (thread?.scope !== undefined && thread.threadId !== undefined) {
            const key = `${thread.scope}:${thread.threadId}`;
            const queued = this.pendingThreads.get(key);
            if (queued) {
              this.pendingThreads.delete(key);
              for (const deliver of queued) deliver(undefined);
            }
          }
        }
        if (tracked) {
          this.allStarting.delete(tracked);
          if (parent !== undefined) {
            const set = this.startingByParent.get(parent);
            if (set) {
              set.delete(tracked);
              if (set.size === 0) this.startingByParent.delete(parent);
            }
          }
        }
      }
    })();
    tracked = run.then(
      () => undefined,
      () => undefined,
    );
    if (!runDone) {
      this.allStarting.add(tracked);
      if (parent !== undefined) {
        let set = this.startingByParent.get(parent);
        if (!set) {
          set = new Set();
          this.startingByParent.set(parent, set);
        }
        set.add(tracked);
      }
    }
    return await run;
  }
  private handleSpawnChild(
    pid: number,
    message: Record<string, unknown>,
    outputPipes: OutputPipes,
  ): void {
    const port = message.port;
    if (!(port instanceof MessagePort)) return;
    const closeSpawnThreadPorts = () => {
      if (!record(message.thread)) return;
      if (message.thread.port instanceof MessagePort) message.thread.port.close();
      if (Array.isArray(message.thread.threadPorts)) {
        for (const item of message.thread.threadPorts) {
          if (item instanceof MessagePort) {
            try {
              item.postMessage({ version: VERSION, type: 'close' });
            } catch {
              // Best effort.
            }
            item.close();
          }
        }
      }
      if (Array.isArray(message.thread.transfer)) {
        for (const item of message.thread.transfer) {
          if (item instanceof MessagePort) item.close();
        }
      }
    };
    const rejectReq = (msg: string) => {
      try {
        port.postMessage({ type: 'error', version: VERSION, code: 'EINVAL', message: msg });
      } catch {
        /* Bridge could overlap ipc/thread on malformed request; closed below. */
      }
      if (message.ipcPort instanceof MessagePort) message.ipcPort.close();
      closeSpawnThreadPorts();
      port.close();
    };
    const threadValid =
      message.thread === undefined ||
      (record(message.thread) &&
        !Array.isArray(message.thread) &&
        message.thread.port instanceof MessagePort &&
        typeof message.thread.processId === 'number' &&
        Number.isSafeInteger(message.thread.processId) &&
        message.thread.processId >= 1 &&
        (message.thread.name === undefined ||
          (typeof message.thread.name === 'string' &&
            new TextEncoder().encode(message.thread.name).byteLength <=
              this.policy.child.threadMessageBytes)) &&
        (message.thread.evalSource === undefined ||
          (typeof message.thread.evalSource === 'string' &&
            new TextEncoder().encode(message.thread.evalSource).byteLength <=
              this.policy.modules.sourceBytes)) &&
        (message.thread.threadId === undefined ||
          (typeof message.thread.threadId === 'number' &&
            Number.isSafeInteger(message.thread.threadId) &&
            message.thread.threadId >= 1)) &&
        (message.thread.parentTid === undefined ||
          (typeof message.thread.parentTid === 'number' &&
            Number.isSafeInteger(message.thread.parentTid) &&
            message.thread.parentTid >= 0)) &&
        (message.thread.tidSab === undefined ||
          (message.thread.tidSab instanceof SharedArrayBuffer &&
            message.thread.tidSab.byteLength === 4)) &&
        (message.thread.timeOrigin === undefined ||
          (typeof message.thread.timeOrigin === 'number' &&
            Number.isFinite(message.thread.timeOrigin) &&
            message.thread.timeOrigin > 0)) &&
        (message.thread.scope === undefined ||
          (typeof message.thread.scope === 'string' &&
            /^[A-Za-z0-9._:-]{1,128}$/.test(message.thread.scope))) &&
        (message.thread.dataUrl === undefined || typeof message.thread.dataUrl === 'boolean') &&
        (message.thread.resourceLimits === undefined ||
          (record(message.thread.resourceLimits) &&
            !Array.isArray(message.thread.resourceLimits) &&
            Object.entries(message.thread.resourceLimits).every(
              ([k, v]) =>
                (k === 'maxYoungGenerationSizeMb' ||
                  k === 'maxOldGenerationSizeMb' ||
                  k === 'codeRangeSizeMb' ||
                  k === 'stackSizeMb') &&
                typeof v === 'number' &&
                Number.isFinite(v) &&
                v >= 0,
            ))) &&
        (message.thread.portStates === undefined ||
          (Array.isArray(message.thread.portStates) &&
            Array.isArray(message.thread.threadPorts) &&
            message.thread.portStates.length === message.thread.threadPorts.length)) &&
        (message.thread.threadPorts === undefined ||
          (Array.isArray(message.thread.threadPorts) &&
            message.thread.threadPorts.length <= 65536 &&
            Array.from(message.thread.threadPorts).every((item) => item instanceof MessagePort))) &&
        (message.thread.transfer === undefined ||
          (Array.isArray(message.thread.transfer) &&
            message.thread.transfer.length <= 65536 &&
            Array.from(message.thread.transfer).every(
              (item) => item instanceof MessagePort || item instanceof ArrayBuffer,
            ))));
    if (
      !threadValid ||
      message.version !== VERSION ||
      (message.command !== 'node' && message.command !== 'sh' && message.command !== 'posix') ||
      typeof message.stdinPipe !== 'boolean' ||
      typeof message.stdinInherit !== 'boolean' ||
      (message.outputPipes !== undefined && !isOutputPipes(message.outputPipes)) ||
      (message.stdio !== undefined && !isStdioBindings(message.stdio)) ||
      (message.ipcPort !== undefined && !(message.ipcPort instanceof MessagePort)) ||
      (message.ipcSerialization !== undefined &&
        message.ipcSerialization !== 'json' &&
        message.ipcSerialization !== 'advanced') ||
      !Array.isArray(message.args) ||
      !Array.from(message.args).every((arg) => typeof arg === 'string') ||
      (message.pid !== undefined &&
        (typeof message.pid !== 'number' ||
          !Number.isSafeInteger(message.pid) ||
          message.pid < 1)) ||
      !record(message.options) ||
      Array.isArray(message.options)
    ) {
      rejectReq('Invalid child request');
      return;
    }
    // Bridge, ipcPort and thread/transfer ports must all be disjoint and
    // unaliased, and threadPorts must be a subset of transfer, so boot's
    // transfer list cannot duplicate or miss a reachable port.
    const usedObjects = new Set<object>([port]);
    let disjoint = true;
    const claim = (obj: object) => {
      if (usedObjects.has(obj)) disjoint = false;
      else usedObjects.add(obj);
    };
    if (message.ipcPort) claim(message.ipcPort);
    if (record(message.thread) && message.thread.port instanceof MessagePort) {
      claim(message.thread.port);
      const xferSet = new Set<object>();
      if (Array.isArray(message.thread.transfer)) {
        for (const item of message.thread.transfer as object[]) {
          claim(item);
          xferSet.add(item);
        }
      }
      if (Array.isArray(message.thread.threadPorts)) {
        const tpSeen = new Set<object>();
        for (const tp of message.thread.threadPorts as object[]) {
          if (!xferSet.has(tp) || tpSeen.has(tp)) disjoint = false;
          tpSeen.add(tp);
        }
      }
    }
    if (!disjoint) {
      rejectReq('Invalid child request');
      return;
    }
    const opts = message.options;
    if (
      typeof opts.cwd !== 'string' ||
      (opts.argv0 !== undefined && (typeof opts.argv0 !== 'string' || opts.argv0.includes('\0'))) ||
      !record(opts.env) ||
      Array.isArray(opts.env) ||
      !Object.values(opts.env).every((value) => typeof value === 'string')
    ) {
      rejectReq('Invalid child options');
      return;
    }
    const env: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(opts.env))
      if (typeof value === 'string') env[key] = value;
    const threadPayload =
      record(message.thread) &&
      message.thread.port instanceof MessagePort &&
      typeof message.thread.processId === 'number'
        ? {
            port: message.thread.port,
            data: message.thread.data,
            processId: message.thread.processId,
            ...(typeof message.thread.threadId === 'number'
              ? { threadId: message.thread.threadId }
              : {}),
            ...(typeof message.thread.parentTid === 'number'
              ? { parentTid: message.thread.parentTid }
              : {}),
            ...(message.thread.tidSab instanceof SharedArrayBuffer
              ? { tidSab: message.thread.tidSab }
              : {}),
            ...(typeof message.thread.timeOrigin === 'number' &&
            Number.isFinite(message.thread.timeOrigin) &&
            message.thread.timeOrigin > 0
              ? { timeOrigin: message.thread.timeOrigin }
              : {}),
            ...(typeof message.thread.scope === 'string' ? { scope: message.thread.scope } : {}),
            ...(typeof message.thread.name === 'string' ? { name: message.thread.name } : {}),
            ...(typeof message.thread.dataUrl === 'boolean'
              ? { dataUrl: message.thread.dataUrl }
              : {}),
            ...(typeof message.thread.evalSource === 'string'
              ? { evalSource: message.thread.evalSource }
              : {}),
            ...(message.thread.environmentData !== undefined
              ? { environmentData: message.thread.environmentData }
              : {}),
            ...(record(message.thread.resourceLimits)
              ? {
                  resourceLimits: Object.fromEntries(
                    Object.entries(message.thread.resourceLimits).filter(
                      (entry): entry is [string, number] => typeof entry[1] === 'number',
                    ),
                  ),
                }
              : {}),
            ...(Array.isArray(message.thread.threadPorts)
              ? {
                  threadPorts: message.thread.threadPorts.filter(
                    (item): item is MessagePort => item instanceof MessagePort,
                  ),
                }
              : {}),
            ...(Array.isArray(message.thread.portStates)
              ? { portStates: message.thread.portStates }
              : {}),
            ...(Array.isArray(message.thread.transfer)
              ? {
                  transfer: message.thread.transfer.filter(
                    (item): item is Transferable =>
                      item instanceof MessagePort || item instanceof ArrayBuffer,
                  ),
                }
              : {}),
          }
        : undefined;
    if (threadPayload?.scope !== undefined) {
      const parentProc = this.processes.get(pid);
      if (parentProc && parentProc.threadScope === undefined) {
        parentProc.threadScope = threadPayload.scope;
        parentProc.threadId = 0;
      }
      if (threadPayload.threadId !== undefined) {
        const key = `${threadPayload.scope}:${threadPayload.threadId}`;
        if (!this.pendingThreads.has(key)) this.pendingThreads.set(key, []);
      }
    }
    const reservedPid = typeof message.pid === 'number' ? message.pid : undefined;
    const trackPendingSpawn =
      reservedPid !== undefined &&
      !threadPayload &&
      !this.processes.has(reservedPid) &&
      !this.finishing.has(reservedPid) &&
      !this.pendingSpawns.has(reservedPid);
    if (trackPendingSpawn) {
      this.pendingSpawns.set(reservedPid, { pendingKill: false, pendingSignals: [] });
    }
    void this.spawnProcess(
      message.command,
      Array.from(message.args),
      {
        cwd: opts.cwd,
        env,
        ...(typeof opts.argv0 === 'string' ? { argv0: opts.argv0 } : {}),
      },
      pid,
      port,
      message.stdinPipe,
      message.stdinInherit,
      message.ipcPort,
      message.ipcSerialization,
      threadPayload,
      message.execArgv,
      isOutputPipes(message.outputPipes) ? message.outputPipes : outputPipes,
      isStdioBindings(message.stdio) ? message.stdio : [null, 'inherit', 'inherit'],
      reservedPid,
    ).catch((error: unknown) => {
      if (trackPendingSpawn) this.pendingSpawns.delete(reservedPid);
      if (message.ipcPort instanceof MessagePort) message.ipcPort.close();
      closeSpawnThreadPorts();
      try {
        port.postMessage({ type: 'error', version: VERSION, ...errorRecord(error) });
      } catch {
        /* Closed or dead during shutdown. */
      }
      port.close();
    });
  }
  private interruptTerminal(pid: number) {
    const device = this.processes.get(pid)?.terminal?.device;
    if (!device) return;
    device.interruptEpoch++;
    for (const process of this.processes.values())
      if (process.terminal?.device === device && process.interactiveShell)
        process.commandInterrupted = true;
    const roots = device.foreground.size ? device.foreground : new Set([device.owner]);
    const targets = [...this.processes].filter(([candidate]) => {
      for (
        let ancestor: number | undefined = candidate;
        ancestor !== undefined;
        ancestor = this.processes.get(ancestor)?.parent
      )
        if (roots.has(ancestor)) return true;
      return false;
    });
    for (const [target, process] of targets) {
      // Coalesce while delivery is unacknowledged: repeated input must not
      // extend a busy Worker's original termination deadline.
      if (process.interrupt) continue;
      const id = this.nextInterrupt++;
      // A busy Worker cannot dispatch JavaScript signal handlers. Give a
      // responsive guest a chance to handle SIGINT, then terminate its owner.
      const timer = setTimeout(() => {
        if (this.processes.get(target)?.interrupt?.id === id)
          void this.finish(target, 130, 'SIGINT');
      }, this.policy.timers.interruptGraceMs);
      process.interrupt = { id, timer };
      signalFlow(process.flow, 'SIGINT');
      process.worker.postMessage({ type: 'signal', version: VERSION, signal: 'SIGINT', id });
    }
  }
  private finish(
    pid: number,
    code: number,
    signal?: 'SIGTERM' | 'SIGKILL' | 'SIGPIPE' | 'SIGINT' | 'SIGABRT',
    ipcSent?: number,
  ): Promise<void> {
    const existing = this.finishing.get(pid);
    if (existing) return existing.promise;
    const process = this.processes.get(pid);
    if (!process) return Promise.resolve();
    if (process.interrupt) clearTimeout(process.interrupt.timer);
    abortFlow(process.flow);
    this.processes.delete(pid);
    const stale = this.drainWaiters.get(pid);
    if (stale) {
      this.drainWaiters.delete(pid);
      for (const wake of stale) wake();
    }
    for (const socket of this.sockets) if (socket.pid === pid) socket.close();
    const evictedPorts = new Set<number>();
    for (const [port, policy] of this.previewPaths)
      if (policy.pid === pid) {
        this.previewPaths.delete(port);
        evictedPorts.add(port);
      }
    for (const [port, set] of this.openingPreviews)
      for (const ticket of set)
        if (!ticket.dead && ticket.pid === pid) {
          ticket.dead = true;
          evictedPorts.add(port);
        }
    for (const port of evictedPorts) {
      this.bumpPreviewEpoch(port);
      if (!this.closed) this.bridges?.evict(port);
    }
    process.worker.onmessage = null;
    process.worker.onerror = null;
    process.worker.terminate();
    if (
      ipcSent === undefined &&
      process.threadScope !== undefined &&
      process.threadId !== undefined &&
      typeof BroadcastChannel === 'function'
    ) {
      try {
        const deadBc = new BroadcastChannel(`ibdead:${process.threadScope}`);
        deadBc.postMessage({ dead: process.threadId });
        deadBc.close();
      } catch {
        // Best-effort ungraceful thread teardown notification.
      }
    }
    // A response the guest had not started gets a 503; one already streaming
    // has its body errored, so the browser reader fails instead of waiting.
    this.streams.closeProcess(pid, 'Guest exited');
    const childWaits: Promise<unknown>[] = [];
    for (const [childPid, child] of [...this.processes])
      if (child.parent === pid) childWaits.push(this.finish(childPid, 137));
    for (const entry of this.finishing.values())
      if (entry.parent === pid) childWaits.push(entry.promise);
    const starting = this.startingByParent.get(pid);
    if (starting) for (const sp of starting) childWaits.push(sp);
    let resolveDone!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.finishing.set(pid, { parent: process.parent, promise });
    void (async () => {
      let needTeardown = false;
      try {
        if (childWaits.length > 0) await Promise.all(childWaits);
        if (!this.closed) await this.rpc({ op: 'remove', pid });
      } catch {
        // A failed kernel cleanup means this container cannot safely continue.
        if (!this.closed) needTeardown = true;
      }
      this.finishing.delete(pid);
      if (needTeardown) void this.teardown();
      process.terminal?.device.foreground.delete(pid);
      process.onBridgeClosed?.();
      try {
        process.bridge?.postMessage({
          type: 'exit',
          version: VERSION,
          code,
          signal,
          ...(ipcSent !== undefined ? { ipcSent } : {}),
        });
      } catch {
        /* Bridge peer or structured clone failure; close regardless. */
      }
      if (process.bridge) process.bridge.onmessage = null;
      process.bridge?.close();
      process.handle.complete(code);
      resolveDone();
    })();
    return promise;
  }
  private tearingDown?: Promise<void>;
  teardown(): Promise<void> {
    this.tearingDown ??= this.doTeardown();
    return this.tearingDown;
  }
  private async doTeardown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const staleRebind = this.rebindingWorker;
    this.rebindingWorker = undefined;
    this.previewClientListeners.clear();
    this.previewPaths.clear();
    this.installation.abort(fault('EPIPE', 'Container closed'));
    navigator.serviceWorker.removeEventListener('message', this.serviceMessage);
    navigator.serviceWorker.removeEventListener('controllerchange', this.serviceChange);
    for (const cancel of this.servicePending) cancel(fault('EPIPE', 'Container closed'));
    // Bridges tell their workers the host is gone and unregister them, bounded.
    const bridges = this.bridges?.close();
    const unregTargets = new Set<ServiceWorker>();
    if (this.serviceWorker) unregTargets.add(this.serviceWorker);
    if (staleRebind) unregTargets.add(staleRebind);
    try {
      const ctl = navigator.serviceWorker.controller;
      if (ctl) unregTargets.add(ctl);
    } catch {
      // Ignored.
    }
    for (const sw of unregTargets) {
      try {
        sw.postMessage({
          __inbrowser: 'runtime',
          type: 'unregister',
          version: VERSION,
          containerId: this.id,
        });
      } catch {
        // A replaced controller may no longer accept messages. Remote notification
        // is best-effort; local kernel and process disposal must always continue.
      }
    }
    for (const task of this.pending.values()) {
      clearTimeout(task.timer);
      task.reject(fault('EPIPE', 'Container closed'));
    }
    this.pending.clear();
    for (const set of this.drainWaiters.values()) for (const wake of set) wake();
    this.drainWaiters.clear();
    this.kernel.onmessage = null;
    this.kernel.onerror = null;
    this.kernel.terminate();
    const waits: Promise<unknown>[] = [
      ...Array.from(this.finishing.values(), (entry) => entry.promise),
      ...this.allStarting,
    ];
    for (const pid of [...this.processes.keys()]) waits.push(this.finish(pid, 137));
    await Promise.all(waits);
    this.streams.closeAll('Guest exited');
    await bridges;
  }
}
import {
  OUTPUT_CHUNK_MAX,
  type OutputPipes,
  abortFlow,
  createFlowBuffer,
  createOutputPipes,
  isOutputPipes,
  outputCost,
  outputWindow,
  releaseOutput,
  signalFlow,
} from './output-pipe';
export {
  installSandboxHost,
  installSandboxHost as serveSandboxHost,
  SANDBOX_PROTOCOL_VERSION,
  type SandboxHostHandle,
  type SandboxHostOptions,
} from './sandbox-host';
export {
  SandboxContainer,
  connectSandboxContainer,
  type SandboxConnectOptions,
  type SandboxFilesystem,
  type SandboxProcess,
} from './sandbox-client';
