import { fileStat } from './file-stat';
import { filesystemWatch } from './filesystem-watch';
import {
  type BootOptions,
  ContainerProcess,
  type FileStat,
  type FilesystemChange,
  type FilesystemSnapshot,
  type InstallResult,
  type MountEntry,
  type OmittedPackage,
  type OmittedPackageReason,
  type PreviewOptions,
  type SpawnOptions,
  type TerminalDimensions,
} from './index';
import { tightMountFiles } from './mount-entries';
import { type PackageCacheBackend, isPackageCacheBackend } from './package-cache-store';
import { validatePreviewClientScript } from './preview-client';
import {
  VERSION,
  asCloneFault,
  fault,
  isUnsharedUint8Array,
  record,
  tightBytes,
  unwrap,
} from './protocol';
import { SANDBOX_PROTOCOL_VERSION, sanitizeClientBootOptions } from './sandbox-host';
import { parseSnapshot } from './snapshot';
import { terminalDimensions } from './terminal';

export type SandboxProcess = ContainerProcess;

export interface SandboxConnectOptions {
  /** Container boot options forwarded to `BrowserContainer.boot` inside the sandbox host. */
  bootOptions?: BootOptions;
  /** Handshake deadline in milliseconds (default `15_000`). */
  connectTimeoutMs?: number;
  /** Per-RPC reply deadline in milliseconds (default `60_000`). */
  rpcTimeoutMs?: number;
  /** Install RPC deadline in milliseconds (defaults to `max(rpcTimeoutMs, 300_000)`). */
  installTimeoutMs?: number;
  /**
   * Permit connecting to a same-origin sandbox URL (default `false`).
   * Keep `false` in production so parent DOM, cookies, `localStorage` and
   * IndexedDB remain origin-isolated from guest execution and previews.
   */
  allowSameOrigin?: boolean;
  /**
   * Defense-in-depth `preview()` reply check: when supplied and false/throwing
   * for `new URL(reply)`, preview rejects as EPROTO before the URL reaches any
   * `iframe.src`. `preview.origin` is host-privileged and invisible to connect.
   */
  previewOriginValidator?: (url: URL) => boolean;
}

export interface SandboxFilesystem {
  watch(path: string, options?: { recursive?: boolean }): Promise<ReadableStream<FilesystemChange>>;
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  readFile(path: string, encoding?: 'utf8'): Promise<string | Uint8Array>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<FileStat>;
  lstat(path: string): Promise<FileStat>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_RPC_TIMEOUT_MS = 60000;
const DEFAULT_INSTALL_TIMEOUT_MS = 300000;
const MAX_TIMEOUT_MS = 0x7fffffff;
const DISPOSE_GRACE_TIMEOUT_MS = 5000;
const MAX_INIT_BYTES = 1024 * 1024 * 1024;
const MAX_INIT_ENTRIES = 16 * 1024 * 1024;
const CONTAINER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isBoundedInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isOmittedPackageReason(value: unknown): value is OmittedPackageReason {
  return (
    value === 'omit-optional' ||
    value === 'unsupported-platform' ||
    value === 'install-script' ||
    value === 'parent-omitted'
  );
}

function parseInstallResult(value: unknown): InstallResult {
  if (!record(value) || Array.isArray(value) || !Array.isArray(value.omitted))
    throw fault('EPROTO', 'Malformed sandbox install result');
  const omitted: OmittedPackage[] = [];
  for (let i = 0; i < value.omitted.length; i++) {
    if (!Object.hasOwn(value.omitted, i)) throw fault('EPROTO', 'Malformed sandbox install result');
    const item: unknown = value.omitted[i];
    if (
      !record(item) ||
      Array.isArray(item) ||
      typeof item.path !== 'string' ||
      item.path.length === 0 ||
      !isOmittedPackageReason(item.reason)
    )
      throw fault('EPROTO', 'Malformed sandbox install result');
    omitted.push({ path: item.path, reason: item.reason });
  }
  return { omitted };
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function closeEventPorts(ports: readonly MessagePort[]): void {
  for (const port of ports) port.close();
}

function parseSandboxUrl(
  rawUrl: string | URL,
  allowSameOrigin: boolean | undefined,
  invalidMessage: string,
): URL {
  let sandboxUrl: URL;
  const base =
    typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI
      ? document.baseURI
      : location.href;
  try {
    sandboxUrl = new URL(String(rawUrl), base);
  } catch {
    throw fault('EINVAL', invalidMessage);
  }
  if (
    (sandboxUrl.protocol !== 'http:' && sandboxUrl.protocol !== 'https:') ||
    sandboxUrl.username ||
    sandboxUrl.password
  )
    throw fault('EINVAL', 'Sandbox host URL must use http or https without credentials');
  if (!allowSameOrigin && sandboxUrl.origin === location.origin)
    throw fault('EINVAL', 'SandboxContainer requires a cross-origin sandbox host URL');
  return sandboxUrl;
}

function resolveSandboxFrame(
  iframeOrUrl: string | URL | HTMLIFrameElement,
  allowSameOrigin: boolean | undefined,
): { sandboxUrl: URL; frame: HTMLIFrameElement; ownsFrame: boolean } {
  if (typeof iframeOrUrl === 'string' || iframeOrUrl instanceof URL) {
    const sandboxUrl = parseSandboxUrl(iframeOrUrl, allowSameOrigin, 'Invalid sandbox host URL');
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    frame.allow = 'cross-origin-isolated';
    return { sandboxUrl, frame, ownsFrame: true };
  }
  if (typeof HTMLIFrameElement !== 'undefined' && iframeOrUrl instanceof HTMLIFrameElement) {
    const rawSrc = iframeOrUrl.src || iframeOrUrl.getAttribute('src');
    if (!rawSrc) throw fault('EINVAL', 'Sandbox iframe must specify a src URL');
    const sandboxUrl = parseSandboxUrl(rawSrc, allowSameOrigin, 'Invalid sandbox iframe src URL');
    const hasCoi = iframeOrUrl.allow.split(';').some((entry) => {
      const trimmed = entry.trim();
      if (trimmed === 'cross-origin-isolated') return true;
      if (!/^cross-origin-isolated\s/.test(trimmed)) return false;
      const tokens = trimmed.slice('cross-origin-isolated'.length).trim().split(/\s+/);
      return tokens.some((tok) => tok === '*' || tok === "'src'" || tok === sandboxUrl.origin);
    });
    if (!hasCoi) {
      // Mutating `allow` on an already-connected frame takes effect only after
      // navigation; reject so callers see a clear client-side misconfiguration.
      if (iframeOrUrl.isConnected) {
        if (sandboxUrl.origin !== location.origin)
          throw fault(
            'EINVAL',
            'Connected cross-origin sandbox iframe must delegate cross-origin-isolated in its allow attribute',
          );
      } else {
        iframeOrUrl.allow = iframeOrUrl.allow
          ? `${iframeOrUrl.allow}; cross-origin-isolated`
          : 'cross-origin-isolated';
      }
    }
    return { sandboxUrl, frame: iframeOrUrl, ownsFrame: !iframeOrUrl.isConnected };
  }
  throw fault('EINVAL', 'SandboxContainer.boot requires a URL or HTMLIFrameElement');
}

export class SandboxContainer {
  private nextId = 1;
  private closed = false;
  private disposing?: Promise<void>;
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly activeProcesses = new Set<{
    handle: ContainerProcess;
    port: MessagePort;
    failPending: (error: Error) => void;
  }>();
  private readonly previewClientListeners = new Map<
    number,
    Set<(clientPort: MessagePort) => void>
  >();

  private hostSessionErrored = false;
  readonly fs: SandboxFilesystem;

  private constructor(
    readonly id: string,
    readonly origin: string,
    private readonly port: MessagePort,
    private readonly frame: HTMLIFrameElement,
    private readonly ownsFrame: boolean,
    private readonly rpcTimeoutMs: number,
    private readonly installTimeoutMs: number,
    private readonly stdinChunkBytes: number,
    private readonly captureBytes: number,
    private readonly outputObserverBytes: number,
    private readonly snapshotEntries: number,
    private readonly snapshotBytes: number,
    private readonly kernelRequestTimeoutMs: number,
    private readonly allowSameOrigin: boolean,
    private readonly hasPreview: boolean,
    private readonly previewOriginValidator?: (url: URL) => boolean,
  ) {
    const failChannel = (message: string) => {
      if (this.closed) return;
      const err = fault('EPROTO', message, { kind: 'channel' });
      for (const task of this.pending.values()) {
        clearTimeout(task.timer);
        task.reject(err);
      }
      this.pending.clear();
      void this.dispose();
    };
    this.port.onmessageerror = () => failChannel('Sandbox RPC message deserialization failed');
    this.port.onmessage = (event: MessageEvent<unknown>) => {
      const reply = event.data;
      if (
        record(reply) &&
        reply.sandbox === SANDBOX_PROTOCOL_VERSION &&
        reply.version === VERSION &&
        reply.type === 'preview-client' &&
        typeof reply.port === 'number' &&
        Number.isInteger(reply.port) &&
        event.ports[0] instanceof MessagePort
      ) {
        for (let i = 1; i < event.ports.length; i++) event.ports[i]?.close();
        const clientPort = event.ports[0];
        const listeners = this.previewClientListeners.get(reply.port);
        if (this.closed || !listeners || listeners.size === 0) {
          clientPort.close();
          return;
        }
        for (const listener of [...listeners]) {
          try {
            listener(clientPort);
          } catch {
            // An embedder listener error must not disrupt sandbox control RPCs.
            clientPort.close();
          }
        }
        return;
      }
      closeEventPorts(event.ports);
      if (!record(reply) || reply.sandbox !== SANDBOX_PROTOCOL_VERSION || reply.version !== VERSION)
        return;
      if (reply.type === 'session-error') {
        this.hostSessionErrored = true;
        failChannel('Sandbox host closed session after message deserialization failure');
        return;
      }
      if (typeof reply.id !== 'number' || !Number.isSafeInteger(reply.id) || reply.id < 1) return;
      const entry = this.pending.get(reply.id);
      if (!entry) return;
      this.pending.delete(reply.id);
      clearTimeout(entry.timer);
      try {
        entry.resolve(unwrap(reply));
      } catch (error) {
        entry.reject(error);
      }
    };

    const requirePath = (value: unknown, label = 'path'): void => {
      if (typeof value !== 'string') throw fault('EINVAL', `Invalid ${label}`);
    };

    const readFileImpl = async (path: string, encoding?: 'utf8'): Promise<string | Uint8Array> => {
      requirePath(path);
      if (encoding !== undefined && encoding !== 'utf8')
        throw fault('EINVAL', 'Unsupported encoding');
      const value = await this.rpc({ op: 'fs.readFile', path, encoding });
      if (encoding === 'utf8') {
        if (typeof value !== 'string') throw fault('EPROTO', 'Invalid UTF-8 readFile reply');
        return value;
      }
      if (isUnsharedUint8Array(value)) return value;
      throw fault('EPROTO', 'Invalid binary readFile reply');
    };

    function readFile(path: string): Promise<Uint8Array>;
    function readFile(path: string, encoding: 'utf8'): Promise<string>;
    function readFile(path: string, encoding?: 'utf8'): Promise<string | Uint8Array>;
    function readFile(path: string, encoding?: 'utf8'): Promise<string | Uint8Array> {
      return readFileImpl(path, encoding);
    }

    this.fs = {
      watch: async (
        path: string,
        options: { recursive?: boolean } = {},
      ): Promise<ReadableStream<FilesystemChange>> => {
        requirePath(path);
        if (
          !record(options) ||
          Array.isArray(options) ||
          Object.keys(options).some((key) => key !== 'recursive') ||
          (options.recursive !== undefined && typeof options.recursive !== 'boolean')
        )
          throw fault('EINVAL', 'Invalid watch options');
        if (this.closed) throw fault('EPIPE', 'Sandbox container closed');
        const cleanOpts = options.recursive !== undefined ? { recursive: options.recursive } : {};
        const channel = new MessageChannel();
        const token = crypto.randomUUID();
        let started = false;
        try {
          await this.rpc({ op: 'fs.watch', path, options: cleanOpts, token }, [channel.port2]);
          started = true;
          if (this.closed) throw fault('EPIPE', 'Sandbox container closed');
          return filesystemWatch(
            channel.port1,
            async () => {
              if (!this.closed)
                await this.rpc({ op: 'fs.unwatch', token }).catch((err: unknown) => {
                  if (!this.closed) throw err;
                });
            },
            this.lifetime.signal,
          );
        } catch (error) {
          // A timed-out or raced rpc can still establish a host watcher; clean
          // up via queued close and bounded unwatch so restore is not wedged.
          try {
            channel.port1.postMessage({ version: VERSION, type: 'close' });
          } catch {
            /* Closed or neutered. */
          }
          channel.port1.close();
          channel.port2.close();
          if (!this.closed && (started || (record(error) && error.code === 'ETIMEDOUT'))) {
            await this.sendRawRpc(
              { op: 'fs.unwatch', token },
              Math.min(Math.max(this.rpcTimeoutMs, 2000), 10000),
            ).catch(() => undefined);
          }
          throw error;
        }
      },
      readFile,
      writeFile: async (path: string, data: string | Uint8Array): Promise<void> => {
        if (typeof path !== 'string' || (typeof data !== 'string' && !isUnsharedUint8Array(data)))
          throw fault('EINVAL', 'Invalid writeFile arguments');
        const payload = typeof data === 'string' ? data : tightBytes(data);
        await this.rpc({ op: 'fs.writeFile', path, data: payload });
      },
      readdir: async (path: string): Promise<string[]> => {
        requirePath(path);
        const value = await this.rpc({ op: 'fs.readdir', path });
        if (
          !Array.isArray(value) ||
          value.length > this.snapshotEntries ||
          Object.keys(value).length !== value.length
        )
          throw fault('EPROTO', 'Invalid readdir reply');
        // Indexed loop plus length cap rejects sparse-array holes and oversized stubs.
        const out: string[] = [];
        for (let i = 0; i < value.length; i++) {
          const entry: unknown = value[i];
          if (typeof entry !== 'string') throw fault('EPROTO', 'Invalid readdir reply');
          out.push(entry);
        }
        return out;
      },
      stat: async (path: string): Promise<FileStat> => {
        requirePath(path);
        return fileStat(await this.rpc({ op: 'fs.stat', path }));
      },
      lstat: async (path: string): Promise<FileStat> => {
        requirePath(path);
        return fileStat(await this.rpc({ op: 'fs.lstat', path }));
      },
      mkdir: async (
        path: string,
        options?: { recursive?: boolean; mode?: number },
      ): Promise<void> => {
        requirePath(path);
        let fwd: Record<string, unknown> | undefined;
        if (options !== undefined) {
          if (
            !record(options) ||
            Array.isArray(options) ||
            Object.keys(options).some((key) => key !== 'recursive' && key !== 'mode') ||
            (options.recursive !== undefined && typeof options.recursive !== 'boolean') ||
            (options.mode !== undefined &&
              (typeof options.mode !== 'number' ||
                !Number.isInteger(options.mode) ||
                options.mode < 0 ||
                options.mode > 0o7777))
          )
            throw fault('EINVAL', 'Invalid mkdir options');
          fwd = {
            ...(options.recursive !== undefined ? { recursive: options.recursive } : {}),
            ...(options.mode !== undefined ? { mode: options.mode } : {}),
          };
        }
        await this.rpc({ op: 'fs.mkdir', path, options: fwd });
      },
      rename: async (oldPath: string, newPath: string): Promise<void> => {
        if (typeof oldPath !== 'string' || typeof newPath !== 'string')
          throw fault('EINVAL', 'Invalid rename paths');
        await this.rpc({ op: 'fs.rename', oldPath, newPath });
      },
      rm: async (
        path: string,
        options?: { recursive?: boolean; force?: boolean },
      ): Promise<void> => {
        requirePath(path);
        let fwd: Record<string, unknown> | undefined;
        if (options !== undefined) {
          if (
            !record(options) ||
            Array.isArray(options) ||
            Object.keys(options).some((key) => key !== 'recursive' && key !== 'force') ||
            (options.recursive !== undefined && typeof options.recursive !== 'boolean') ||
            (options.force !== undefined && typeof options.force !== 'boolean')
          )
            throw fault('EINVAL', 'Invalid removal options');
          fwd = {
            ...(options.recursive !== undefined ? { recursive: options.recursive } : {}),
            ...(options.force !== undefined ? { force: options.force } : {}),
          };
        }
        await this.rpc({ op: 'fs.rm', path, options: fwd });
      },
    };
  }

  static async boot(
    iframeOrUrl: string | URL | HTMLIFrameElement,
    options: SandboxConnectOptions = {},
  ): Promise<SandboxContainer> {
    const previewOriginValidator =
      typeof options === 'object' && options !== null ? options.previewOriginValidator : undefined;
    if (
      !record(options) ||
      Array.isArray(options) ||
      Object.keys(options).some(
        (key) =>
          ![
            'bootOptions',
            'connectTimeoutMs',
            'rpcTimeoutMs',
            'installTimeoutMs',
            'allowSameOrigin',
            'previewOriginValidator',
          ].includes(key),
      ) ||
      (options.connectTimeoutMs !== undefined &&
        (typeof options.connectTimeoutMs !== 'number' ||
          !Number.isFinite(options.connectTimeoutMs) ||
          options.connectTimeoutMs <= 0 ||
          options.connectTimeoutMs > MAX_TIMEOUT_MS)) ||
      (options.rpcTimeoutMs !== undefined &&
        (typeof options.rpcTimeoutMs !== 'number' ||
          !Number.isFinite(options.rpcTimeoutMs) ||
          options.rpcTimeoutMs <= 0 ||
          options.rpcTimeoutMs > MAX_TIMEOUT_MS)) ||
      (options.installTimeoutMs !== undefined &&
        (typeof options.installTimeoutMs !== 'number' ||
          !Number.isFinite(options.installTimeoutMs) ||
          options.installTimeoutMs <= 0 ||
          options.installTimeoutMs > MAX_TIMEOUT_MS)) ||
      (options.allowSameOrigin !== undefined && typeof options.allowSameOrigin !== 'boolean') ||
      (options.previewOriginValidator !== undefined &&
        typeof options.previewOriginValidator !== 'function') ||
      (options.bootOptions !== undefined &&
        (!record(options.bootOptions) ||
          Array.isArray(options.bootOptions) ||
          (options.bootOptions.packageCacheBackend !== undefined &&
            !isPackageCacheBackend(options.bootOptions.packageCacheBackend))))
    )
      throw fault('EINVAL', 'Invalid SandboxContainer connect options');

    const cleanBootOptions = sanitizeClientBootOptions(options.bootOptions);

    if (typeof window === 'undefined' || typeof document === 'undefined')
      throw fault('ENOTSUP', 'SandboxContainer.boot requires a browser Window environment');

    const { sandboxUrl, frame, ownsFrame } = resolveSandboxFrame(
      iframeOrUrl,
      options.allowSameOrigin,
    );
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    const installTimeoutMs =
      options.installTimeoutMs ?? Math.max(rpcTimeoutMs, DEFAULT_INSTALL_TIMEOUT_MS);
    const allowSameOrigin = options.allowSameOrigin === true;
    const expectedOrigin = sandboxUrl.origin;

    return new Promise<SandboxContainer>((resolve, reject) => {
      let settled = false;
      let connectSent = false;
      let controlPort: MessagePort | undefined;
      const nonce = crypto.randomUUID();

      const sendPing = () => {
        if (settled || connectSent || !frame.contentWindow) return;
        try {
          frame.contentWindow.postMessage(
            {
              sandbox: SANDBOX_PROTOCOL_VERSION,
              version: VERSION,
              type: 'sandbox-ping',
              nonce,
            },
            expectedOrigin,
          );
        } catch {
          /* Iframe is still on initial about:blank before cross-origin commit. */
        }
      };

      const cleanupHandshake = (keepPort: boolean) => {
        clearTimeout(timer);
        window.removeEventListener('message', onWindowMessage);
        frame.removeEventListener('load', sendPing);
        if (!keepPort) {
          if (controlPort) {
            try {
              controlPort.postMessage({
                op: 'dispose',
                sandbox: SANDBOX_PROTOCOL_VERSION,
                version: VERSION,
                id: 1,
              });
            } catch {
              /* Port already neutered or closed. */
            }
            controlPort.onmessage = null;
            controlPort.onmessageerror = null;
            controlPort.close();
          }
          if (ownsFrame) frame.remove();
        }
      };

      const failHandshake = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanupHandshake(false);
        reject(error);
      };

      const timer = setTimeout(() => {
        failHandshake(
          fault(
            'ETIMEDOUT',
            `Sandbox host ${expectedOrigin} did not complete handshake within ${connectTimeoutMs}ms`,
            { kind: 'channel' },
          ),
        );
      }, connectTimeoutMs);

      const onWindowMessage = (event: MessageEvent<unknown>) => {
        if (event.source !== frame.contentWindow || event.origin !== expectedOrigin) return;
        const data = event.data;
        if (
          !record(data) ||
          data.sandbox !== SANDBOX_PROTOCOL_VERSION ||
          data.type !== 'sandbox-host-ready' ||
          (data.nonce !== undefined && data.nonce !== nonce)
        )
          return;
        closeEventPorts(event.ports);
        if (settled || connectSent) return;
        if (data.version !== VERSION) {
          failHandshake(
            fault('EPROTO', 'Incompatible sandbox host protocol version; serve matching assets'),
          );
          return;
        }
        if (!frame.contentWindow) return;
        connectSent = true;
        const channel = new MessageChannel();
        controlPort = channel.port1;
        channel.port1.onmessageerror = () => {
          failHandshake(
            fault('EPROTO', 'Sandbox handshake message deserialization failed', {
              kind: 'channel',
            }),
          );
        };
        channel.port1.onmessage = (portEvent: MessageEvent<unknown>) => {
          closeEventPorts(portEvent.ports);
          if (settled) return;
          const reply = portEvent.data;
          if (!record(reply) || reply.sandbox !== SANDBOX_PROTOCOL_VERSION || reply.id !== 0)
            return;
          try {
            if (reply.ok === false) unwrap(reply);
            if (reply.version !== VERSION) {
              throw fault(
                'EPROTO',
                'Incompatible sandbox runtime protocol version; serve matching assets',
              );
            }
            const init = unwrap(reply);
            if (
              !record(init) ||
              typeof init.containerId !== 'string' ||
              !CONTAINER_ID_RE.test(init.containerId) ||
              typeof init.origin !== 'string' ||
              init.origin !== expectedOrigin ||
              !isBoundedInt(init.stdinChunkBytes, 1, MAX_INIT_BYTES) ||
              !isBoundedInt(init.captureBytes, 1, MAX_INIT_BYTES) ||
              !isBoundedInt(init.outputObserverBytes, 1, MAX_INIT_BYTES) ||
              !isBoundedInt(init.snapshotEntries, 1, MAX_INIT_ENTRIES) ||
              !isBoundedInt(init.snapshotBytes, 1, MAX_INIT_BYTES) ||
              (init.kernelRequestTimeoutMs !== undefined &&
                !isBoundedInt(init.kernelRequestTimeoutMs, 1, MAX_TIMEOUT_MS)) ||
              typeof init.hasPreview !== 'boolean'
            )
              throw fault('EPROTO', 'Invalid sandbox initialization payload');
            const sandbox = new SandboxContainer(
              init.containerId,
              init.origin,
              channel.port1,
              frame,
              ownsFrame,
              rpcTimeoutMs,
              installTimeoutMs,
              init.stdinChunkBytes,
              init.captureBytes,
              init.outputObserverBytes,
              init.snapshotEntries,
              init.snapshotBytes,
              typeof init.kernelRequestTimeoutMs === 'number'
                ? init.kernelRequestTimeoutMs
                : DEFAULT_RPC_TIMEOUT_MS,
              allowSameOrigin,
              init.hasPreview,
              previewOriginValidator,
            );
            settled = true;
            cleanupHandshake(true);
            resolve(sandbox);
          } catch (error) {
            failHandshake(error);
          }
        };
        try {
          frame.contentWindow.postMessage(
            {
              sandbox: SANDBOX_PROTOCOL_VERSION,
              version: VERSION,
              type: 'sandbox-connect',
              bootOptions: cleanBootOptions,
            },
            expectedOrigin,
            [channel.port2],
          );
        } catch (error) {
          channel.port2.close();
          failHandshake(asCloneFault(error));
        }
      };

      window.addEventListener('message', onWindowMessage);
      frame.addEventListener('load', sendPing);
      if (ownsFrame) {
        frame.src = sandboxUrl.href;
        (document.body ?? document.documentElement).append(frame);
      } else {
        sendPing();
      }
    });
  }

  private sendRawRpc(
    request: Record<string, unknown>,
    timeoutMs: number,
    transfer: Transferable[] = [],
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(fault('ETIMEDOUT', 'Sandbox RPC request timed out', { kind: 'channel' }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.port.postMessage(
          {
            ...request,
            sandbox: SANDBOX_PROTOCOL_VERSION,
            version: VERSION,
            id,
          },
          transfer,
        );
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(asCloneFault(error));
      }
    });
  }

  private rpc(request: Record<string, unknown>, transfer: Transferable[] = []): Promise<unknown> {
    if (this.closed) return Promise.reject(fault('EPIPE', 'Sandbox container closed'));
    return this.sendRawRpc(request, this.rpcTimeoutMs, transfer);
  }

  async mount(files: Record<string, MountEntry>): Promise<void> {
    await this.rpc({ op: 'mount', files: tightMountFiles(files) });
  }

  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  readFile(path: string, encoding?: 'utf8'): Promise<string | Uint8Array>;
  readFile(path: string, encoding?: 'utf8'): Promise<string | Uint8Array> {
    return this.fs.readFile(path, encoding);
  }

  writeFile(path: string, data: string | Uint8Array): Promise<void> {
    return this.fs.writeFile(path, data);
  }

  readdir(path: string): Promise<string[]> {
    return this.fs.readdir(path);
  }

  stat(path: string): Promise<FileStat> {
    return this.fs.stat(path);
  }

  lstat(path: string): Promise<FileStat> {
    return this.fs.lstat(path);
  }

  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void> {
    return this.fs.mkdir(path, options);
  }

  rename(oldPath: string, newPath: string): Promise<void> {
    return this.fs.rename(oldPath, newPath);
  }

  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
    return this.fs.rm(path, options);
  }

  async spawn(
    command: string,
    argv: string[],
    options: SpawnOptions = {},
  ): Promise<SandboxProcess> {
    if (
      typeof command !== 'string' ||
      !Array.isArray(argv) ||
      Array.from(argv).some(
        (arg, index) => typeof arg !== 'string' || (index === 0 && !arg) || arg.includes('\0'),
      ) ||
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options) ||
      Object.keys(options).some(
        (key) => key !== 'stdin' && key !== 'terminal' && key !== 'cwd' && key !== 'env',
      ) ||
      (options.stdin !== undefined && options.stdin !== 'pipe' && options.stdin !== 'ignore') ||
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
    )
      throw fault('EINVAL', 'Invalid spawn arguments or options');
    const cleanTerminal =
      options.terminal === undefined ? undefined : terminalDimensions(options.terminal);
    if (cleanTerminal && options.stdin === 'ignore')
      throw fault('EINVAL', 'A terminal requires input');
    const cleanArgv = Array.from(argv);
    if ((command !== 'node' && command !== 'sh') || cleanArgv.length < 1)
      throw fault('ENOSYS', 'Only node <entry> or sh -c <command> is supported');
    if (this.closed) throw fault('EPIPE', 'Sandbox container closed');
    const cleanOpts: Record<string, unknown> = {
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(cleanTerminal !== undefined ? { terminal: cleanTerminal } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined
        ? { env: Object.fromEntries(Object.entries(options.env)) }
        : {}),
    };
    const channel = new MessageChannel();
    const spawnToken = crypto.randomUUID();
    const fallbackAbort = async (sendAbortRpc: boolean) => {
      try {
        channel.port1.postMessage({
          op: 'kill',
          sandbox: SANDBOX_PROTOCOL_VERSION,
          version: VERSION,
          id: 1,
        });
      } catch {
        /* Channel closed or neutered. */
      }
      channel.port1.close();
      channel.port2.close();
      if (sendAbortRpc && !this.closed) {
        await this.sendRawRpc(
          { op: 'spawn.abort', spawnToken },
          Math.min(Math.max(this.rpcTimeoutMs, 2000), 10000),
        ).catch(() => undefined);
      }
    };
    let created: unknown;
    try {
      created = await this.rpc(
        { op: 'spawn', command, argv: cleanArgv, options: cleanOpts, spawnToken },
        [channel.port2],
      );
    } catch (error) {
      await fallbackAbort(record(error) && error.code === 'ETIMEDOUT');
      throw error;
    }
    if (
      this.closed ||
      !record(created) ||
      !isBoundedInt(created.pid, 1, Number.MAX_SAFE_INTEGER) ||
      typeof created.hasStdin !== 'boolean' ||
      typeof created.hasTerminal !== 'boolean'
    ) {
      await fallbackAbort(true);
      if (this.closed) throw fault('EPIPE', 'Sandbox container closed');
      throw fault('EPROTO', 'Invalid sandbox spawn reply');
    }

    let nextProcRpcId = 1;
    let procClosed = false;
    const procPending = new Map<
      number,
      {
        resolve: (value: unknown) => void;
        reject: (error: unknown) => void;
        timer: ReturnType<typeof setTimeout> | undefined;
      }
    >();

    const sendProcRpc = (
      payload: Record<string, unknown>,
      transfer: Transferable[] = [],
      noTimeout = false,
    ): Promise<unknown> => {
      if (procClosed || this.closed)
        return Promise.reject(fault('EPIPE', 'Process channel closed'));
      const id = nextProcRpcId++;
      return new Promise((resolve, reject) => {
        const timer = noTimeout
          ? undefined
          : setTimeout(() => {
              procPending.delete(id);
              reject(
                fault('ETIMEDOUT', 'Sandbox process RPC request timed out', { kind: 'channel' }),
              );
            }, this.rpcTimeoutMs);
        procPending.set(id, { resolve, reject, timer });
        try {
          channel.port1.postMessage(
            {
              ...payload,
              sandbox: SANDBOX_PROTOCOL_VERSION,
              version: VERSION,
              id,
            },
            transfer,
          );
        } catch (error) {
          if (timer !== undefined) clearTimeout(timer);
          procPending.delete(id);
          reject(asCloneFault(error));
        }
      });
    };

    const failProcPending = (error: Error) => {
      procClosed = true;
      for (const task of procPending.values()) {
        if (task.timer !== undefined) clearTimeout(task.timer);
        task.reject(error);
      }
      procPending.clear();
    };

    let handle!: ContainerProcess;
    try {
      handle = new ContainerProcess(
        created.pid,
        async () => {
          if (!procClosed && !this.closed) {
            try {
              await sendProcRpc({ op: 'kill' });
            } catch (err) {
              // Exit racing kill or concurrent dispose/double-kill is idempotent success.
              if (!procClosed && !this.closed) throw err;
            }
          }
          if (this.closed && !procClosed) await this.disposing?.catch(() => undefined);
          // Host ack and exit ordering is non-deterministic per-microtask, so await
          // exit to guarantee done/complete and trailing output ordering vs kill.
          await handle.exit;
        },
        created.hasStdin
          ? async (bytes: Uint8Array | null) => {
              // No per-rpc deadline: backpressure can legitimately stall until guest reads or abort/kill/exit.
              if (bytes === null) {
                if (procClosed || this.closed) return;
                try {
                  await sendProcRpc({ op: 'stdin', bytes: null }, [], true);
                } catch (err) {
                  const c = record(err) ? err.code : undefined;
                  if (procClosed || this.closed || c === 'ESRCH') return;
                  throw err;
                }
              } else {
                const copy = tightBytes(bytes);
                await sendProcRpc({ op: 'stdin', bytes: copy }, [copy.buffer], true);
              }
            }
          : undefined,
        created.hasTerminal
          ? (dimensions: TerminalDimensions) => {
              void sendProcRpc({ op: 'resize', dimensions }).catch(() => undefined);
            }
          : undefined,
        this.stdinChunkBytes,
        this.captureBytes,
        this.outputObserverBytes,
      );
    } catch (error) {
      await fallbackAbort(true);
      throw error;
    }

    const recordEntry = { handle, port: channel.port1, failPending: failProcPending };
    this.activeProcesses.add(recordEntry);

    channel.port1.onmessageerror = () => {
      if (procClosed) return;
      void this.dispose();
    };
    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      closeEventPorts(event.ports);
      const msg = event.data;
      if (!record(msg) || msg.sandbox !== SANDBOX_PROTOCOL_VERSION || msg.version !== VERSION)
        return;
      if (typeof msg.id === 'number') {
        if (!Number.isSafeInteger(msg.id) || msg.id < 1) return;
        const waiter = procPending.get(msg.id);
        if (!waiter) return;
        procPending.delete(msg.id);
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        try {
          waiter.resolve(unwrap(msg));
        } catch (error) {
          waiter.reject(error);
        }
        return;
      }
      if (
        msg.type === 'output' &&
        (msg.stream === 'stdout' || msg.stream === 'stderr') &&
        isUnsharedUint8Array(msg.bytes)
      ) {
        const len = msg.bytes.byteLength;
        if (len === 0 || len > 65536) return;
        const deferred = handle.output(msg.stream, msg.bytes);
        const sendAck = () => {
          if (procClosed || this.closed) return;
          try {
            channel.port1.postMessage({
              sandbox: SANDBOX_PROTOCOL_VERSION,
              version: VERSION,
              type: 'output-ack',
              bytes: len,
            });
          } catch {
            /* Closed concurrently. */
          }
        };
        if (deferred) void deferred.then(sendAck, sendAck);
        else sendAck();
        return;
      }
      if (msg.type === 'exit' && typeof msg.code === 'number' && Number.isSafeInteger(msg.code)) {
        procClosed = true;
        this.activeProcesses.delete(recordEntry);
        channel.port1.onmessage = null;
        channel.port1.onmessageerror = null;
        channel.port1.close();
        failProcPending(fault('EPIPE', 'Process exited'));
        handle.complete(msg.code);
      }
    };

    return handle;
  }

  async preview(port: number, options?: PreviewOptions): Promise<string> {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw fault('EINVAL', 'Invalid preview port');
    let signal: AbortSignal | undefined;
    let forwarded: Record<string, unknown> | undefined;
    if (options !== undefined) {
      if (
        !record(options) ||
        Array.isArray(options) ||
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
      validatePreviewClientScript(options.clientScript);
      signal = options.signal;
      // AbortSignal is not structured-cloneable; cancellation travels via abortToken below.
      forwarded = {
        ...(options.requestPath !== undefined ? { requestPath: options.requestPath } : {}),
        ...(options.webSocket !== undefined ? { webSocket: options.webSocket } : {}),
        ...(options.clientScript !== undefined ? { clientScript: options.clientScript } : {}),
      };
    }
    if (signal?.aborted) throw fault('ABORT_ERR', 'Preview aborted', { kind: 'lifecycle' });
    if (this.closed) throw fault('EPIPE', 'Sandbox container closed');
    if (!this.hasPreview)
      throw fault(
        'ENOTSUP',
        'Sandboxed preview requires installSandboxHost bootOptions.preview.origin under 3-origin cross-origin isolation',
      );
    const abortToken = crypto.randomUUID();
    let abortSent = false;
    const onAbort = () => {
      if (abortSent || this.closed) return;
      abortSent = true;
      void this.rpc({ op: 'preview.abort', abortToken, port }).catch(() => undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let url: unknown;
    try {
      const rpcPromise = this.rpc({
        op: 'preview',
        port,
        ...(forwarded !== undefined ? { options: forwarded } : {}),
        abortToken,
      });
      if (signal) {
        const sig = signal;
        url = await new Promise<unknown>((resolve, reject) => {
          const rej = () => reject(fault('ABORT_ERR', 'Preview aborted', { kind: 'lifecycle' }));
          sig.addEventListener('abort', rej, { once: true });
          rpcPromise.then(
            (v) => {
              sig.removeEventListener('abort', rej);
              resolve(v);
            },
            (e) => {
              sig.removeEventListener('abort', rej);
              reject(e);
            },
          );
        });
      } else {
        url = await rpcPromise;
      }
      if (this.closed) throw fault('EPIPE', 'Sandbox container closed');
      if (signal?.aborted) throw fault('ABORT_ERR', 'Preview aborted', { kind: 'lifecycle' });
      if (typeof url !== 'string' || url.length > 2048)
        throw fault('EPROTO', 'Invalid sandbox preview URL');
      // The sandbox origin is untrusted under containment: parse with no base and
      // require credential-free http(s) distinct from parent and sandbox origins
      // before any caller `iframe.src = url` assignment (blocks javascript:,
      // data:, parent-origin confusion and prefix-fallback bypasses).
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw fault('EPROTO', 'Invalid sandbox preview URL');
      }
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.username ||
        parsed.password ||
        parsed.origin === this.origin ||
        (!this.allowSameOrigin && parsed.origin === location.origin)
      )
        throw fault('EPROTO', 'Invalid sandbox preview URL');
      if (this.previewOriginValidator) {
        let valid = false;
        try {
          valid = this.previewOriginValidator(new URL(parsed.href)) === true;
        } catch {
          valid = false;
        }
        if (!valid) throw fault('EPROTO', 'Sandbox preview URL rejected by previewOriginValidator');
      }
      return parsed.href;
    } catch (error) {
      // Any local-timeout, late-abort, or post-resolve validation rejection
      // may leave a successful host-side open in flight; tagged abort rolls it back.
      if (url !== undefined || signal?.aborted || (record(error) && error.code === 'ETIMEDOUT'))
        onAbort();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Revokes `port`'s sandbox preview forwarding/injection (best-effort async RPC). */
  unpreview(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw fault('EINVAL', 'Invalid preview port');
    if (!this.closed) void this.rpc({ op: 'preview.unpreview', port }).catch(() => undefined);
  }

  /** Strips/replaces `port`'s injected `clientScript` without evicting a live preview. */
  clearPreviewClientScript(port: number, replacement?: string): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw fault('EINVAL', 'Invalid preview port');
    const next = validatePreviewClientScript(replacement);
    if (!this.closed && this.hasPreview)
      void this.rpc({
        op: 'preview.clearClientScript',
        port,
        ...(next !== undefined ? { replacement: next } : {}),
      }).catch(() => undefined);
  }

  onPreviewClient(port: number, listener: (clientPort: MessagePort) => void): () => void {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw fault('EINVAL', 'Invalid preview port');
    if (typeof listener !== 'function')
      throw fault('EINVAL', 'Preview client listener must be a function');
    if (this.closed) throw fault('EPIPE', 'Sandbox container closed');
    if (!this.hasPreview)
      throw fault(
        'ENOTSUP',
        'Sandboxed preview requires installSandboxHost bootOptions.preview.origin under 3-origin cross-origin isolation',
      );
    if (this.previewClientListeners.has(port))
      throw fault('EBUSY', `A preview client listener is already registered for port ${port}`);
    const wrapped = (clientPort: MessagePort) => listener(clientPort);
    const listeners = new Set<(clientPort: MessagePort) => void>([wrapped]);
    this.previewClientListeners.set(port, listeners);
    void this.rpc({ op: 'preview.listen', port }).catch(() => undefined);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.previewClientListeners.get(port) !== listeners) return;
      this.previewClientListeners.delete(port);
      if (!this.closed) {
        void this.rpc({ op: 'preview.unlisten', port }).catch(() => undefined);
      }
    };
  }

  async clearPackageCache(backend?: PackageCacheBackend): Promise<void> {
    if (backend !== undefined && !isPackageCacheBackend(backend))
      throw fault('EINVAL', "Package cache backend must be 'indexeddb', 'opfs', or 'auto'");
    await this.rpc({ op: 'clearPackageCache', ...(backend !== undefined ? { backend } : {}) });
  }

  async install(options: {
    cwd: string;
    omitOptional?: boolean;
    cacheBackend?: PackageCacheBackend;
    signal?: AbortSignal;
  }): Promise<InstallResult> {
    if (
      !record(options) ||
      Array.isArray(options) ||
      typeof options.cwd !== 'string' ||
      Object.keys(options).some(
        (key) =>
          key !== 'cwd' && key !== 'omitOptional' && key !== 'cacheBackend' && key !== 'signal',
      ) ||
      (options.omitOptional !== undefined && typeof options.omitOptional !== 'boolean') ||
      (options.cacheBackend !== undefined && !isPackageCacheBackend(options.cacheBackend)) ||
      (options.signal !== undefined && !(options.signal instanceof AbortSignal))
    )
      throw fault('EINVAL', 'Invalid install options');
    const signal = options.signal;
    if (signal?.aborted) throw fault('ABORT_ERR', 'Installation aborted', { kind: 'lifecycle' });
    if (this.closed) throw fault('EPIPE', 'Sandbox container closed');
    const forwarded = {
      cwd: options.cwd,
      ...(options.omitOptional !== undefined ? { omitOptional: options.omitOptional } : {}),
      ...(options.cacheBackend !== undefined ? { cacheBackend: options.cacheBackend } : {}),
    };
    const installId = crypto.randomUUID();
    let abortSent: Promise<unknown> | undefined;
    let abortAckTimedOut = false;
    const sendAbort = (): Promise<unknown> => {
      if (abortSent) return abortSent;
      if (this.closed) return Promise.resolve();
      // Host commit + abort-triggered rollback RPCs are non-preemptible and each
      // bounded by max(kernelRequestTimeoutMs, 60s); wait long enough to observe
      // rollback/finally clearing installing (or rollback-timeout teardown).
      const commitMs = Math.max(this.kernelRequestTimeoutMs, DEFAULT_RPC_TIMEOUT_MS);
      const ackTimeout = Math.min(
        MAX_TIMEOUT_MS,
        Math.max(this.rpcTimeoutMs, commitMs * 2 + 10000),
      );
      abortSent = this.sendRawRpc({ op: 'install.abort', installId }, ackTimeout).catch(
        (error: unknown) => {
          if (!this.closed && record(error) && error.code === 'ETIMEDOUT') {
            abortAckTimedOut = true;
            void this.dispose();
          }
          return undefined;
        },
      );
      return abortSent;
    };
    const installReqId = this.nextId;
    const rpcPromise = this.sendRawRpc(
      { op: 'install', options: forwarded, installId },
      this.installTimeoutMs,
    );
    rpcPromise.catch(() => {});
    const dropPending = () => {
      const pending = this.pending.get(installReqId);
      if (pending) {
        this.pending.delete(installReqId);
        clearTimeout(pending.timer);
        pending.reject(fault('ABORT_ERR', 'Installation aborted', { kind: 'lifecycle' }));
      }
    };
    let abortWake: (() => void) | undefined;
    const onAbort = () => {
      void sendAbort();
      abortWake?.();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    let reply: unknown;
    try {
      const wrapped = rpcPromise.catch((error: unknown) => {
        if (record(error) && error.code === 'ETIMEDOUT') timedOut = true;
        throw error;
      });
      if (signal) {
        wrapped.catch(() => {});
        reply = await Promise.race([
          wrapped,
          new Promise<undefined>((resolve) => {
            abortWake = () => resolve(undefined);
          }),
        ]);
      } else {
        reply = await wrapped;
      }
    } catch (error) {
      if (timedOut || signal?.aborted) await sendAbort();
      dropPending();
      if (abortAckTimedOut)
        throw fault('ETIMEDOUT', 'Sandbox install abort acknowledgement timed out', {
          kind: 'channel',
        });
      if (signal?.aborted) throw fault('ABORT_ERR', 'Installation aborted', { kind: 'lifecycle' });
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) {
      await sendAbort();
      dropPending();
      if (abortAckTimedOut)
        throw fault('ETIMEDOUT', 'Sandbox install abort acknowledgement timed out', {
          kind: 'channel',
        });
      throw fault('ABORT_ERR', 'Installation aborted', { kind: 'lifecycle' });
    }
    return parseInstallResult(reply);
  }

  async snapshot(): Promise<FilesystemSnapshot> {
    return parseSnapshot(
      await this.rpc({ op: 'snapshot' }),
      this.snapshotEntries,
      this.snapshotBytes,
    );
  }

  async restore(snapshot: FilesystemSnapshot): Promise<void> {
    const parsed = parseSnapshot(snapshot, this.snapshotEntries, this.snapshotBytes);
    const normalized: FilesystemSnapshot = {
      version: 1,
      entries: parsed.entries.map((entry) =>
        entry.type === 'file' ? { ...entry, data: new Uint8Array(entry.data) } : entry,
      ),
    };
    await this.rpc({ op: 'restore', snapshot: normalized });
  }

  async resources(): Promise<{ processes: number; descriptors: number; listeners: number }> {
    const counts = await this.rpc({ op: 'resources' });
    if (
      !record(counts) ||
      !isNonNegativeInt(counts.processes) ||
      !isNonNegativeInt(counts.descriptors) ||
      !isNonNegativeInt(counts.listeners)
    )
      throw fault('EPROTO', 'Invalid sandbox resource accounting');
    return {
      processes: counts.processes,
      descriptors: counts.descriptors,
      listeners: counts.listeners,
    };
  }

  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.disposing = this.finishDispose();
    return this.disposing;
  }

  private async finishDispose(): Promise<void> {
    this.lifetime.abort();
    this.previewClientListeners.clear();
    const closedError = fault('EPIPE', 'Sandbox container closed');
    for (const task of this.pending.values()) {
      clearTimeout(task.timer);
      task.reject(closedError);
    }
    this.pending.clear();

    if (this.frame.isConnected && !this.hostSessionErrored) {
      try {
        await this.sendRawRpc(
          { op: 'dispose' },
          Math.min(this.rpcTimeoutMs, DISPOSE_GRACE_TIMEOUT_MS),
        );
      } catch {
        /* Host frame already navigated, unresponsive, or closed. */
      }
    }

    if (this.activeProcesses.size > 0) {
      // Ordering across per-process ports and the control port is unspecified;
      // yield a macrotask so any already-queued real exit wins over fallback 137.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    for (const entry of [...this.activeProcesses]) {
      entry.port.onmessage = null;
      entry.port.onmessageerror = null;
      entry.port.close();
      entry.failPending(closedError);
      entry.handle.complete(137);
    }
    this.activeProcesses.clear();
    this.port.onmessage = null;
    this.port.onmessageerror = null;
    this.port.close();
    if (this.ownsFrame) this.frame.remove();
  }

  teardown(): Promise<void> {
    return this.dispose();
  }
}

export function connectSandboxContainer(
  iframeOrUrl: string | URL | HTMLIFrameElement,
  options?: SandboxConnectOptions,
): Promise<SandboxContainer> {
  return SandboxContainer.boot(iframeOrUrl, options);
}
