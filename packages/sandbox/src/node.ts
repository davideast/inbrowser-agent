import { createSandbox } from './core.js';
import {
  assertInsideSandbox,
  dirname,
  joinSandboxPath,
  normalizeSandboxPath,
  resolveSandboxPath,
} from './path.js';
import { decodeSnapshotContent, encodeSnapshotContent } from './snapshot-content.js';
import { standardSandboxTools } from './tools.js';
import type {
  RuntimeCapabilities,
  Sandbox,
  SandboxDirent,
  SandboxExposedPort,
  SandboxFileEvent,
  SandboxFileSystem,
  SandboxPreviewService,
  SandboxRuntime,
  SandboxServices,
  SandboxSnapshot,
  SandboxSnapshotEntry,
  SandboxStats,
  SandboxTool,
} from './types.js';

export {
  type CreateNpmPackageServiceOptions,
  type NpmDependencySection,
  type NpmPackageInstallResult,
  createNpmPackageService,
} from './node-npm.js';

export interface NodeFileStatLike {
  readonly type: 'file' | 'directory' | 'symlink';
  readonly mode: number;
  readonly size: number;
}

export interface NodeFilesystemChangeLike {
  readonly event: 'rename' | 'change';
  readonly filename: string | null;
}

export type NodeSnapshotEntryLike =
  | { path: string; type: 'directory'; mode: number }
  | { path: string; type: 'file'; mode: number; data: Uint8Array }
  | { path: string; type: 'symlink'; target: string };

export interface NodeFilesystemSnapshotLike {
  version: 1;
  entries: NodeSnapshotEntryLike[];
}

export interface NodeContainerFsLike {
  readFile(path: string, encoding?: 'utf8'): Promise<string | Uint8Array>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<NodeFileStatLike>;
  lstat(path: string): Promise<NodeFileStatLike>;
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  rename(source: string, destination: string): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  watch?(
    path: string,
    options?: { recursive?: boolean },
  ): Promise<ReadableStream<NodeFilesystemChangeLike>>;
}

export interface NodeSpawnOptionsLike {
  stdin?: 'pipe' | 'ignore';
  cwd?: string;
  env?: Record<string, string>;
}

export interface NodeContainerProcessLike {
  readonly pid: number;
  readonly exit: Promise<number>;
  readonly stdoutText: string;
  readonly stderrText: string;
  readonly stdoutTruncatedBytes: number;
  readonly stderrTruncatedBytes: number;
  readonly stdoutStream?: ReadableStream<Uint8Array>;
  readonly stderrStream?: ReadableStream<Uint8Array>;
  kill(): Promise<void>;
}

export interface NodePreviewOptionsLike {
  requestPath?: 'strip' | 'preserve';
  webSocket?: boolean;
  clientScript?: string;
  signal?: AbortSignal;
}

export interface NodeInstallOptionsLike {
  cwd: string;
  omitOptional?: boolean;
  cacheBackend?: 'indexeddb' | 'opfs' | 'auto';
  signal?: AbortSignal;
}

export type NodeOmittedPackageReasonLike =
  | 'omit-optional'
  | 'unsupported-platform'
  | 'install-script'
  | 'parent-omitted';

export interface NodeOmittedPackageLike {
  path: string;
  reason: NodeOmittedPackageReasonLike;
}

export interface NodeInstallResultLike {
  omitted: NodeOmittedPackageLike[];
}

export interface NodeContainerLike {
  readonly id: string;
  readonly fs: NodeContainerFsLike;
  spawn(
    command: string,
    argv: string[],
    options?: NodeSpawnOptionsLike,
  ): Promise<NodeContainerProcessLike>;
  preview?(port: number, options?: NodePreviewOptionsLike): Promise<string>;
  unpreview?(port: number): void;
  install?(options: NodeInstallOptionsLike): Promise<NodeInstallResultLike>;
  snapshot?(): Promise<NodeFilesystemSnapshotLike>;
  restore?(snapshot: NodeFilesystemSnapshotLike): Promise<void>;
  teardown?(): Promise<void>;
  dispose?(): Promise<void>;
}

export interface NodeSandboxPreviewConfig {
  /** Default container port exposed when `services.preview.compile()` is called without a port. */
  port?: number;
  /** Default `PreviewOptions` forwarded to `container.preview()`. */
  options?: NodePreviewOptionsLike;
}

export interface NodeSandboxInstallConfig {
  /** Forwarded to `container.install({ omitOptional })`. */
  omitOptional?: boolean;
  /** Forwarded to `container.install({ cacheBackend })`. */
  cacheBackend?: 'indexeddb' | 'opfs' | 'auto';
}

export interface CreateNodeSandboxOptions<
  TContainer extends NodeContainerLike = NodeContainerLike,
> {
  container: TContainer;
  id?: string;
  /** Sandbox working directory and root inside the container VFS (default `'/app'`). */
  cwd?: string;
  /** Shell binary used by `runtime.run()` (default `'sh'`). */
  shell?: string;
  /** Extra environment variables passed to every `runtime.run()` invocation. */
  env?: Record<string, string>;
  /** Start recursive `container.fs.watch(cwd)` so guest-process mutations emit `file` events (default `true`). */
  watch?: boolean;
  /** Call `container.dispose?.()` or `container.teardown?.()` when `sandbox.destroy()` runs (default `false`). */
  teardownOnDestroy?: boolean;
  /** Default preview configuration used by `services.preview` and `exposePort()`. */
  preview?: NodeSandboxPreviewConfig;
  /** Default install options forwarded to `sandbox.install()` / `container.install()`. */
  install?: NodeSandboxInstallConfig;
  capabilities?: Partial<RuntimeCapabilities>;
  /**
   * Optional sandbox services (e.g. a real `packages` resolver or `git` service).
   * `services.packages` is omitted by default because `container.install()` only
   * materializes an existing lockfile; supply `services.packages` to enable
   * `capabilities.packages` and the `package_install` tool.
   */
  services?: Partial<SandboxServices>;
  tools?: readonly SandboxTool[];
}

export interface NodeSandbox<TContainer extends NodeContainerLike = NodeContainerLike>
  extends Sandbox {
  readonly container: TContainer;
  /** Spawn a tracked process inside the container (for long-lived servers or direct execution). */
  spawn(
    command: string,
    argv: string[],
    options?: NodeSpawnOptionsLike,
  ): Promise<NodeContainerProcessLike>;
  /** Expose a listening container port via `container.preview()`, emitting a `port` event. */
  exposePort(port: number, options?: NodePreviewOptionsLike): Promise<SandboxExposedPort>;
  /** Revoke preview forwarding for a previously exposed port via `container.unpreview()`. */
  unexposePort(port: number): void;
  /** List currently exposed preview ports in registration order. */
  listPorts(): SandboxExposedPort[];
  /** Run lockfile installation in the container (`container.install()`). */
  install(options?: Partial<NodeInstallOptionsLike>): Promise<NodeInstallResultLike>;
}

const NODE_SANDBOX_CONTROL = Symbol('inbrowser.sandbox.node.control');
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface NodeSandboxControl {
  exposePort(port: number, options?: NodePreviewOptionsLike): Promise<SandboxExposedPort>;
  unexposePort(port: number): void;
  listPorts(): SandboxExposedPort[];
}

interface StoredNativeSnapshot {
  readonly native: NodeFilesystemSnapshotLike;
  readonly root: string;
}

export function previewPortTool(): SandboxTool {
  return {
    name: 'preview_port',
    description: 'Expose a listening HTTP or WebSocket port from the container as a preview URL.',
    parameters: {
      type: 'object',
      properties: {
        port: {
          type: 'number',
          description: 'Listening TCP port inside the container (integer 1-65535).',
        },
        requestPath: {
          type: 'string',
          enum: ['strip', 'preserve'],
        },
        webSocket: {
          type: 'boolean',
        },
      },
      required: ['port'],
      additionalProperties: false,
    },
    async execute(args, { sandbox, signal }) {
      const control = getNodeSandboxControl(sandbox);
      if (!control) {
        return {
          ok: false,
          summary: 'preview_port is only available on a @inbrowser/sandbox/node sandbox',
        };
      }
      const { port, requestPath, webSocket } = args as {
        port: number;
        requestPath?: 'strip' | 'preserve';
        webSocket?: boolean;
      };
      const previewOptions: NodePreviewOptionsLike = { signal };
      if (requestPath !== undefined) previewOptions.requestPath = requestPath;
      if (webSocket !== undefined) previewOptions.webSocket = webSocket;
      const exposed = await control.exposePort(port, previewOptions);
      return {
        ok: true,
        summary: `exposed port ${exposed.port} at ${exposed.url ?? 'preview'}`,
        data: exposed,
      };
    },
  };
}

export interface NodeSandboxToolsOptions {
  /** Include the `package_install` tool (requires `services.packages`). Defaults to `false`. */
  packages?: boolean;
  /** Include the `git_status` tool (requires `services.git`). Defaults to `false`. */
  git?: boolean;
  /** Include `preview_compile` and `preview_port` tools (requires preview support). Defaults to `true`. */
  preview?: boolean;
}

export function nodeSandboxTools(options: NodeSandboxToolsOptions = {}): readonly SandboxTool[] {
  const includePackages = options.packages === true;
  const includeGit = options.git === true;
  const includePreview = options.preview !== false;
  const base = standardSandboxTools().filter((tool) => {
    if (tool.name === 'package_install') return includePackages;
    if (tool.name === 'git_status') return includeGit;
    if (tool.name === 'preview_compile') return includePreview;
    return true;
  });
  return includePreview ? [...base, previewPortTool()] : base;
}

export async function createNodeSandbox<TContainer extends NodeContainerLike>(
  options: CreateNodeSandboxOptions<TContainer>,
): Promise<NodeSandbox<TContainer>> {
  const { container } = options;
  const cwd = normalizeSandboxPath(options.cwd ?? '/app');
  const shell = options.shell ?? 'sh';
  const baseEnv = options.env ? { ...options.env } : undefined;
  const teardownOnDestroy = options.teardownOnDestroy === true;
  const watchEnabled = options.watch !== false;

  if (cwd !== '/') {
    await container.fs.mkdir(cwd, { recursive: true });
  }

  let destroyed = false;
  const activeProcesses = new Set<NodeContainerProcessLike>();
  const exposedPorts = new Map<number, SandboxExposedPort>();
  const fileListeners = new Set<(event: SandboxFileEvent) => void>();
  const nativeSnapshots = new WeakMap<SandboxSnapshot, StoredNativeSnapshot>();
  const suppressedHostWatch = new Map<string, number[]>();
  let watchReader: ReadableStreamDefaultReader<NodeFilesystemChangeLike> | null = null;
  const attached: { sandbox?: Sandbox } = {};

  function assertAlive(): void {
    if (destroyed) throw new Error('Sandbox has been destroyed');
  }

  function emitFileEvent(event: SandboxFileEvent): void {
    for (const listener of Array.from(fileListeners)) {
      listener(event);
    }
  }

  function suppressWatchOnce(path: string): void {
    if (!watchEnabled || typeof container.fs.watch !== 'function') return;
    const now = Date.now();
    const queue = (suppressedHostWatch.get(path) ?? []).filter((expiry) => expiry > now);
    queue.push(now + 250);
    suppressedHostWatch.set(path, queue);
  }

  function consumeSuppressedWatch(path: string): boolean {
    const queue = suppressedHostWatch.get(path);
    if (!queue || queue.length === 0) return false;
    const now = Date.now();
    while (queue.length > 0 && (queue[0] ?? 0) <= now) {
      queue.shift();
    }
    if (queue.length === 0) {
      suppressedHostWatch.delete(path);
      return false;
    }
    queue.shift();
    if (queue.length === 0) suppressedHostWatch.delete(path);
    return true;
  }

  function scopedPath(input: string): string {
    return assertInsideSandbox(resolveSandboxPath(cwd, input), cwd);
  }

  async function stopKernelWatch(): Promise<void> {
    const reader = watchReader;
    if (!reader) return;
    watchReader = null;
    await reader.cancel().catch(() => undefined);
  }

  function startKernelWatch(): Promise<void> {
    if (!watchEnabled || destroyed || watchReader || typeof container.fs.watch !== 'function') {
      return Promise.resolve();
    }
    return container.fs
      .watch(cwd, { recursive: true })
      .then((stream) => {
        if (destroyed) {
          void stream.cancel().catch(() => undefined);
          return;
        }
        const reader = stream.getReader();
        watchReader = reader;
        void (async () => {
          try {
            while (!destroyed && watchReader === reader) {
              const { value, done } = await reader.read();
              if (done || !value || destroyed || watchReader !== reader) break;
              if (!value.filename) continue;
              const fullPath = resolveWatchFilename(cwd, value.filename);
              if (!fullPath) continue;
              if (consumeSuppressedWatch(fullPath)) continue;
              const eventType = await classifyWatchEvent(container.fs, fullPath, value.event);
              if (destroyed || watchReader !== reader) break;
              emitFileEvent({ type: eventType, path: fullPath, timestamp: Date.now() });
            }
          } catch {
            // Stream closed or container torn down; lifecycle cleanup owns errors.
          }
        })();
      })
      .catch(() => {
        // Degrade gracefully when a container stub or host denies watching.
      });
  }

  const fs: SandboxFileSystem = {
    root: cwd,
    promises: {
      readFile: readFile as SandboxFileSystem['promises']['readFile'],
      async writeFile(path, data) {
        assertAlive();
        const target = scopedPath(path);
        const payload =
          typeof data === 'string' || data.buffer instanceof ArrayBuffer
            ? data
            : new Uint8Array(data);
        suppressWatchOnce(target);
        await container.fs.writeFile(target, payload);
        emitFileEvent({ type: 'write', path: target, timestamp: Date.now() });
      },
      async mkdir(path, mkdirOptions) {
        assertAlive();
        const target = scopedPath(path);
        if ((target === '/' || target === cwd) && mkdirOptions?.recursive) return;
        suppressWatchOnce(target);
        const forward: { recursive?: boolean } = {};
        if (mkdirOptions?.recursive !== undefined) forward.recursive = mkdirOptions.recursive;
        await container.fs.mkdir(target, forward);
        emitFileEvent({ type: 'mkdir', path: target, timestamp: Date.now() });
      },
      readdir: readdir as SandboxFileSystem['promises']['readdir'],
      async stat(path) {
        assertAlive();
        const target = scopedPath(path);
        return toSandboxStats(await container.fs.stat(target));
      },
      async lstat(path) {
        assertAlive();
        const target = scopedPath(path);
        return toSandboxStats(await container.fs.lstat(target));
      },
      async unlink(path) {
        assertAlive();
        const target = scopedPath(path);
        const info = await container.fs.lstat(target);
        if (info.type === 'directory') {
          throw createFsError('EISDIR', `Cannot unlink directory: ${target}`);
        }
        suppressWatchOnce(target);
        await container.fs.rm(target);
        emitFileEvent({ type: 'delete', path: target, timestamp: Date.now() });
      },
      async rmdir(path, rmdirOptions) {
        assertAlive();
        const target = scopedPath(path);
        if (target === '/') {
          throw createFsError('EINVAL', 'Cannot remove root directory');
        }
        const info = await container.fs.lstat(target);
        if (info.type !== 'directory') {
          throw createFsError('ENOTDIR', `Not a directory: ${target}`);
        }
        if (!rmdirOptions?.recursive) {
          const children = await container.fs.readdir(target);
          if (children.length > 0) {
            throw createFsError('ENOTEMPTY', `Directory not empty: ${target}`);
          }
        }
        suppressWatchOnce(target);
        await container.fs.rm(target, { recursive: true });
        emitFileEvent({ type: 'delete', path: target, timestamp: Date.now() });
      },
      async rename(from, to) {
        assertAlive();
        const source = scopedPath(from);
        const target = scopedPath(to);
        suppressWatchOnce(source);
        suppressWatchOnce(target);
        await container.fs.rename(source, target);
        emitFileEvent({ type: 'rename', path: source, targetPath: target, timestamp: Date.now() });
      },
    },
    watch(callback) {
      fileListeners.add(callback);
      return () => fileListeners.delete(callback);
    },
    async snapshot(snapshotRoot = cwd) {
      assertAlive();
      const targetRoot = assertInsideSandbox(resolveSandboxPath(cwd, snapshotRoot), cwd);
      const createdAt = Date.now();
      if (typeof container.snapshot === 'function') {
        const native = await container.snapshot();
        const entries = toSandboxSnapshotEntries(native.entries, targetRoot);
        const snapshot: SandboxSnapshot = { root: targetRoot, entries, createdAt };
        nativeSnapshots.set(snapshot, { native: cloneNativeSnapshot(native), root: targetRoot });
        return snapshot;
      }
      const entries = await walkSnapshotEntries(container.fs, targetRoot);
      return { root: targetRoot, entries, createdAt };
    },
    async restore(snapshot, restoreOptions) {
      assertAlive();
      const targetRoot = assertInsideSandbox(resolveSandboxPath(cwd, snapshot.root), cwd);
      const clearRoot = restoreOptions?.clearRoot === true;
      const stored = nativeSnapshots.get(snapshot);
      if (
        stored &&
        stored.root === targetRoot &&
        typeof container.restore === 'function' &&
        (targetRoot === '/' || typeof container.snapshot === 'function')
      ) {
        const hadWatch = watchReader !== null;
        await stopKernelWatch();
        let fallbackToFs = false;
        try {
          if (targetRoot === '/' && clearRoot) {
            await container.restore(cloneNativeSnapshot(stored.native));
            return;
          }
          const current = await container.snapshot!();
          const merged = mergeScopedNativeSnapshot(
            current.entries,
            stored.native.entries,
            targetRoot,
            clearRoot,
          );
          await container.restore({ version: 1, entries: merged });
          return;
        } catch (error) {
          if (!isBusyRestoreError(error)) throw error;
          fallbackToFs = true;
        } finally {
          if (hadWatch && !destroyed) {
            await startKernelWatch();
          }
        }
        if (fallbackToFs) {
          await restoreNativeEntriesViaFs(
            container.fs,
            stored.native.entries,
            targetRoot,
            cwd,
            clearRoot,
          );
          return;
        }
      }

      if (clearRoot) {
        await clearDirectoryChildren(container.fs, targetRoot);
      }
      if (targetRoot !== '/') {
        await container.fs.mkdir(targetRoot, { recursive: true });
      }
      const dirs = snapshot.entries
        .filter((entry) => entry.type === 'directory')
        .sort((a, b) => a.path.length - b.path.length);
      for (const entry of dirs) {
        const entryPath = assertInsideSandbox(resolveSandboxPath(targetRoot, entry.path), cwd);
        if (entryPath !== '/') {
          await container.fs.mkdir(entryPath, { recursive: true });
        }
      }
      const files = snapshot.entries.filter((entry) => entry.type === 'file');
      for (const entry of files) {
        const entryPath = assertInsideSandbox(resolveSandboxPath(targetRoot, entry.path), cwd);
        const parent = dirname(entryPath);
        if (parent !== '/') {
          await container.fs.mkdir(parent, { recursive: true });
        }
        await container.fs.writeFile(entryPath, decodeSnapshotContent(entry));
      }
    },
  };

  async function readFile(path: string, encoding?: 'utf8'): Promise<string | Uint8Array> {
    assertAlive();
    const target = scopedPath(path);
    const value =
      encoding === 'utf8'
        ? await container.fs.readFile(target, 'utf8')
        : await container.fs.readFile(target);
    if (encoding === 'utf8') {
      return typeof value === 'string' ? value : textDecoder.decode(value);
    }
    return typeof value === 'string' ? textEncoder.encode(value) : value;
  }

  async function readdir(
    path: string,
    readdirOptions?: { withFileTypes?: boolean },
  ): Promise<string[] | SandboxDirent[]> {
    assertAlive();
    const target = scopedPath(path);
    const names = await container.fs.readdir(target);
    if (!readdirOptions?.withFileTypes) return names;
    return Promise.all(
      names.map(async (name): Promise<SandboxDirent> => {
        const entryPath = joinSandboxPath(target, name);
        const type = await resolveDirentType(container.fs, entryPath);
        return {
          name,
          path: entryPath,
          type,
          isFile: () => type === 'file',
          isDirectory: () => type === 'directory',
        };
      }),
    );
  }

  async function spawnTracked(
    command: string,
    argv: string[],
    spawnOptions?: NodeSpawnOptionsLike,
  ): Promise<NodeContainerProcessLike> {
    assertAlive();
    const resolvedCwd = spawnOptions?.cwd ? scopedPath(spawnOptions.cwd) : cwd;
    const mergedEnv = mergeEnv(baseEnv, spawnOptions?.env);
    const forwarded: NodeSpawnOptionsLike = { cwd: resolvedCwd };
    if (spawnOptions?.stdin !== undefined) forwarded.stdin = spawnOptions.stdin;
    if (mergedEnv !== undefined) forwarded.env = mergedEnv;

    const proc = await container.spawn(command, argv, forwarded);
    if (destroyed) {
      void proc.kill().catch(() => undefined);
      throw new Error('Sandbox has been destroyed');
    }
    activeProcesses.add(proc);
    void proc.exit.finally(() => {
      activeProcesses.delete(proc);
    });
    return proc;
  }

  const runtime: SandboxRuntime = {
    async run(command, runOptions) {
      assertAlive();
      const signal = runOptions?.signal;
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const runCwd = runOptions?.cwd ? scopedPath(runOptions.cwd) : cwd;
      const started = Date.now();
      const proc = await spawnTracked(shell, ['-c', command], {
        cwd: runCwd,
        stdin: 'ignore',
      });
      if (signal?.aborted) {
        void proc.kill().catch(() => undefined);
        throw createAbortError(signal);
      }

      const exitCode = await waitForExitWithSignal(proc, signal);
      return {
        stdout: proc.stdoutText,
        stderr: proc.stderrText,
        exitCode,
        cwd: runCwd,
        durationMs: Date.now() - started,
        stdoutTruncated: proc.stdoutTruncatedBytes > 0,
        stderrTruncated: proc.stderrTruncatedBytes > 0,
      };
    },
  };

  async function exposePort(
    port: number,
    previewOptions?: NodePreviewOptionsLike,
  ): Promise<SandboxExposedPort> {
    assertAlive();
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError(`Invalid preview port: ${String(port)}`);
    }
    if (typeof container.preview !== 'function') {
      throw new Error('Container does not support preview()');
    }
    const mergedOptions = mergePreviewOptions(options.preview?.options, previewOptions);
    const url =
      mergedOptions !== undefined
        ? await container.preview(port, mergedOptions)
        : await container.preview(port);
    const host = parseAbsoluteHost(url);
    const exposed: SandboxExposedPort = {
      id: `port-${port}`,
      port,
      url,
      ...(host !== undefined ? { host } : {}),
      metadata: { containerId: container.id },
    };
    exposedPorts.set(port, exposed);
    attached.sandbox?.emit({ type: 'port', port: exposed });
    return exposed;
  }

  function unexposePort(port: number): void {
    exposedPorts.delete(port);
    container.unpreview?.(port);
  }

  function listPorts(): SandboxExposedPort[] {
    return Array.from(exposedPorts.values());
  }

  async function installPackages(
    installOptions?: Partial<NodeInstallOptionsLike>,
  ): Promise<NodeInstallResultLike> {
    assertAlive();
    if (typeof container.install !== 'function') {
      throw new Error('Container does not support install()');
    }
    const targetCwd = installOptions?.cwd ? scopedPath(installOptions.cwd) : cwd;
    const forwarded: NodeInstallOptionsLike = { cwd: targetCwd };
    const omitOptional = installOptions?.omitOptional ?? options.install?.omitOptional;
    const cacheBackend = installOptions?.cacheBackend ?? options.install?.cacheBackend;
    if (omitOptional !== undefined) forwarded.omitOptional = omitOptional;
    if (cacheBackend !== undefined) forwarded.cacheBackend = cacheBackend;
    if (installOptions?.signal !== undefined) forwarded.signal = installOptions.signal;
    return await container.install(forwarded);
  }

  // `container.install()` runs lockfile installation (`package-lock.json` v3)
  // rather than resolving arbitrary `{ name, version }` specs. Leave
  // `services.packages` unset by default so `capabilities.packages` and agent
  // tools stay honest unless the caller provides a real package resolver via
  // `options.services.packages`. Callers needing lockfile installation can call
  // `sandbox.install()` directly.

  const defaultPreviewService: SandboxPreviewService | undefined =
    typeof container.preview === 'function'
      ? {
          async compile(source) {
            const port = resolvePreviewPort(source, options.preview?.port, exposedPorts);
            const exposed = await exposePort(port);
            return {
              port: exposed.port,
              url: exposed.url,
              ...(exposed.host !== undefined ? { host: exposed.host } : {}),
            };
          },
        }
      : undefined;

  const services: SandboxServices = {
    ...(defaultPreviewService ? { preview: defaultPreviewService } : {}),
    ...options.services,
  };

  const baseSandbox = createSandbox({
    id: options.id ?? container.id,
    cwd,
    fs,
    runtime,
    capabilities: {
      fs: true,
      shell: true,
      git: Boolean(services.git),
      preview: Boolean(services.preview),
      packages: Boolean(services.packages),
      persistentStorage: false,
      syncFs: false,
      ...options.capabilities,
    },
    services,
    tools:
      options.tools ??
      nodeSandboxTools({
        packages: Boolean(services.packages),
        git: Boolean(services.git),
        preview: Boolean(services.preview),
      }),
  });

  attached.sandbox = baseSandbox;

  const control: NodeSandboxControl = {
    exposePort,
    unexposePort,
    listPorts,
  };

  const nodeSandbox: NodeSandbox<TContainer> = {
    get id() {
      return baseSandbox.id;
    },
    get cwd() {
      return baseSandbox.cwd;
    },
    get fs() {
      return baseSandbox.fs;
    },
    get runtime() {
      return baseSandbox.runtime;
    },
    get tools() {
      return baseSandbox.tools;
    },
    get checkpoints() {
      return baseSandbox.checkpoints;
    },
    get capabilities() {
      return baseSandbox.capabilities;
    },
    get services() {
      return baseSandbox.services;
    },
    on: baseSandbox.on,
    emit: baseSandbox.emit,
    container,
    spawn: spawnTracked,
    exposePort,
    unexposePort,
    listPorts,
    install: installPackages,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      void stopKernelWatch();
      for (const proc of Array.from(activeProcesses)) {
        void proc.kill().catch(() => undefined);
      }
      activeProcesses.clear();
      for (const port of Array.from(exposedPorts.keys())) {
        container.unpreview?.(port);
      }
      exposedPorts.clear();
      suppressedHostWatch.clear();
      baseSandbox.destroy();
      if (teardownOnDestroy) {
        if (typeof container.dispose === 'function') {
          void container.dispose().catch(() => undefined);
        } else if (typeof container.teardown === 'function') {
          void container.teardown().catch(() => undefined);
        }
      }
    },
  };

  Object.defineProperty(nodeSandbox, NODE_SANDBOX_CONTROL, {
    value: control,
    enumerable: false,
  });
  Object.defineProperty(baseSandbox, NODE_SANDBOX_CONTROL, {
    value: control,
    enumerable: false,
  });

  await startKernelWatch();
  return nodeSandbox;
}

function getNodeSandboxControl(sandbox: Sandbox): NodeSandboxControl | undefined {
  return (sandbox as Sandbox & { [NODE_SANDBOX_CONTROL]?: NodeSandboxControl })[
    NODE_SANDBOX_CONTROL
  ];
}

function toSandboxStats(stat: NodeFileStatLike): SandboxStats {
  const type = stat.type === 'directory' ? 'directory' : 'file';
  return {
    type,
    size: stat.size,
    mtimeMs: 0,
    ctimeMs: 0,
    isFile: () => type === 'file',
    isDirectory: () => type === 'directory',
  };
}

async function resolveDirentType(
  fs: NodeContainerFsLike,
  path: string,
): Promise<'file' | 'directory'> {
  const info = await fs.lstat(path);
  if (info.type === 'directory') return 'directory';
  if (info.type === 'file') return 'file';
  try {
    const target = await fs.stat(path);
    return target.type === 'directory' ? 'directory' : 'file';
  } catch {
    return 'file';
  }
}

function resolveWatchFilename(root: string, filename: string): string | null {
  const normalized = filename.startsWith('/')
    ? normalizeSandboxPath(filename)
    : joinSandboxPath(root, filename);
  if (root === '/' || normalized === root || normalized.startsWith(`${root}/`)) {
    return normalized;
  }
  return null;
}

async function classifyWatchEvent(
  fs: NodeContainerFsLike,
  path: string,
  event: 'rename' | 'change',
): Promise<SandboxFileEvent['type']> {
  if (event === 'change') return 'write';
  try {
    const stat = await fs.lstat(path);
    return stat.type === 'directory' ? 'mkdir' : 'write';
  } catch {
    return 'delete';
  }
}

function isInsideOrEqual(path: string, root: string): boolean {
  const normalized = normalizeSandboxPath(path);
  if (root === '/') return true;
  return normalized === root || normalized.startsWith(`${root}/`);
}

function toSandboxSnapshotEntries(
  entries: readonly NodeSnapshotEntryLike[],
  root: string,
): SandboxSnapshotEntry[] {
  const out: SandboxSnapshotEntry[] = [];
  for (const entry of entries) {
    const path = normalizeSandboxPath(entry.path);
    if (!isInsideOrEqual(path, root) || path === root) continue;
    if (entry.type === 'directory') {
      out.push({ path, type: 'directory' });
    } else if (entry.type === 'file') {
      out.push({ path, type: 'file', ...encodeSnapshotContent(entry.data) });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function cloneNativeSnapshot(snapshot: NodeFilesystemSnapshotLike): NodeFilesystemSnapshotLike {
  return {
    version: 1,
    entries: snapshot.entries.map((entry) => {
      if (entry.type === 'file') {
        return { path: entry.path, type: 'file', mode: entry.mode, data: entry.data.slice() };
      }
      if (entry.type === 'directory') {
        return { path: entry.path, type: 'directory', mode: entry.mode };
      }
      return { path: entry.path, type: 'symlink', target: entry.target };
    }),
  };
}

function mergeScopedNativeSnapshot(
  currentEntries: readonly NodeSnapshotEntryLike[],
  savedEntries: readonly NodeSnapshotEntryLike[],
  targetRoot: string,
  clearRoot: boolean,
): NodeSnapshotEntryLike[] {
  const savedScoped = savedEntries.filter((entry) => isInsideOrEqual(entry.path, targetRoot));
  const savedPaths = new Set(savedScoped.map((entry) => normalizeSandboxPath(entry.path)));
  const kept = currentEntries.filter((entry) => {
    const normalized = normalizeSandboxPath(entry.path);
    if (!isInsideOrEqual(normalized, targetRoot)) return true;
    if (clearRoot) return false;
    return !savedPaths.has(normalized);
  });
  const combined = [...kept, ...savedScoped];
  if (targetRoot !== '/' && !combined.some((e) => normalizeSandboxPath(e.path) === targetRoot)) {
    combined.push({ path: targetRoot, type: 'directory', mode: 0o755 });
  }
  return cloneNativeSnapshot({ version: 1, entries: combined }).entries;
}

async function walkSnapshotEntries(
  fs: NodeContainerFsLike,
  root: string,
): Promise<SandboxSnapshotEntry[]> {
  const out: SandboxSnapshotEntry[] = [];
  async function visit(dir: string): Promise<void> {
    const names = (await fs.readdir(dir)).slice().sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const child = joinSandboxPath(dir, name);
      const info = await fs.lstat(child);
      if (info.type === 'directory') {
        out.push({ path: child, type: 'directory' });
        await visit(child);
      } else if (info.type === 'file') {
        const raw = await fs.readFile(child);
        const bytes = typeof raw === 'string' ? textEncoder.encode(raw) : raw;
        out.push({ path: child, type: 'file', ...encodeSnapshotContent(bytes) });
      }
    }
  }
  await visit(root);
  return out;
}

async function clearDirectoryChildren(fs: NodeContainerFsLike, root: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    await fs.rm(joinSandboxPath(root, name), { recursive: true, force: true });
  }
}

function isBusyRestoreError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'EBUSY') return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && message.includes('Stop all processes before restoring');
}

async function restoreNativeEntriesViaFs(
  fs: NodeContainerFsLike,
  entries: readonly NodeSnapshotEntryLike[],
  targetRoot: string,
  sandboxRoot: string,
  clearRoot: boolean,
): Promise<void> {
  if (clearRoot) {
    await clearDirectoryChildren(fs, targetRoot);
  }
  if (targetRoot !== '/') {
    await fs.mkdir(targetRoot, { recursive: true });
  }
  const scoped = entries.filter((entry) => isInsideOrEqual(entry.path, targetRoot));
  const dirs = scoped
    .filter(
      (entry): entry is Extract<NodeSnapshotEntryLike, { type: 'directory' }> =>
        entry.type === 'directory',
    )
    .sort((a, b) => a.path.length - b.path.length);
  for (const entry of dirs) {
    const entryPath = assertInsideSandbox(normalizeSandboxPath(entry.path), sandboxRoot);
    if (entryPath !== '/') {
      await fs.mkdir(entryPath, { recursive: true, mode: entry.mode });
    }
  }
  const files = scoped.filter(
    (entry): entry is Extract<NodeSnapshotEntryLike, { type: 'file' }> => entry.type === 'file',
  );
  for (const entry of files) {
    const entryPath = assertInsideSandbox(normalizeSandboxPath(entry.path), sandboxRoot);
    const parent = dirname(entryPath);
    if (parent !== '/') {
      await fs.mkdir(parent, { recursive: true });
    }
    await fs.writeFile(entryPath, entry.data.slice());
  }
}

function mergeEnv(
  base: Record<string, string> | undefined,
  override: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!base && !override) return undefined;
  return { ...(base ?? {}), ...(override ?? {}) };
}

function mergePreviewOptions(
  base: NodePreviewOptionsLike | undefined,
  override: NodePreviewOptionsLike | undefined,
): NodePreviewOptionsLike | undefined {
  if (!base && !override) return undefined;
  const merged: NodePreviewOptionsLike = {};
  const requestPath = override?.requestPath ?? base?.requestPath;
  const webSocket = override?.webSocket ?? base?.webSocket;
  const clientScript = override?.clientScript ?? base?.clientScript;
  const signal = override?.signal ?? base?.signal;
  if (requestPath !== undefined) merged.requestPath = requestPath;
  if (webSocket !== undefined) merged.webSocket = webSocket;
  if (clientScript !== undefined) merged.clientScript = clientScript;
  if (signal !== undefined) merged.signal = signal;
  return merged;
}

function parseAbsoluteHost(url: string): string | undefined {
  if (!/^https?:\/\//i.test(url)) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

function resolvePreviewPort(
  source: string | undefined,
  defaultPort: number | undefined,
  exposedPorts: ReadonlyMap<number, SandboxExposedPort>,
): number {
  if (source !== undefined && source.trim().length > 0) {
    const trimmed = source.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
    }
    throw new RangeError(`Expected a numeric container port for preview, received: ${source}`);
  }
  if (defaultPort !== undefined) return defaultPort;
  const latest = Array.from(exposedPorts.keys()).at(-1);
  if (latest !== undefined) return latest;
  throw new Error(
    'No preview port specified. Pass a port string to preview_compile, call preview_port, or configure options.preview.port.',
  );
}

function waitForExitWithSignal(
  proc: NodeContainerProcessLike,
  signal: AbortSignal | undefined,
): Promise<number> {
  if (!signal) return proc.exit;
  return new Promise<number>((resolve, reject) => {
    const onAbort = () => {
      void proc.kill().catch(() => undefined);
      reject(createAbortError(signal));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    proc.exit.then(
      (code) => {
        signal.removeEventListener('abort', onAbort);
        resolve(code);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function createFsError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}
