import { describe, expect, test } from 'bun:test';
import { createSandbox } from '../src/core.js';
import {
  type NodeContainerFsLike,
  type NodeContainerLike,
  type NodeContainerProcessLike,
  type NodeFileStatLike,
  type NodeFilesystemChangeLike,
  type NodeFilesystemSnapshotLike,
  type NodeInstallOptionsLike,
  type NodePreviewOptionsLike,
  type NodeSnapshotEntryLike,
  type NodeSpawnOptionsLike,
  createNodeSandbox,
  nodeSandboxTools,
  previewPortTool,
} from '../src/node.js';
import { assertInsideSandbox, dirname, normalizeSandboxPath } from '../src/path.js';
import { standardSandboxTools } from '../src/tools.js';
import type { SandboxEvent, SandboxPackageService, SandboxSnapshot } from '../src/types.js';

interface FakeFsNode {
  type: 'file' | 'directory' | 'symlink';
  mode: number;
  data?: Uint8Array;
  target?: string;
}

interface SpawnedCall {
  command: string;
  argv: string[];
  options: NodeSpawnOptionsLike | undefined;
  killed: boolean;
  resolveExit: (code: number) => void;
  setStdout: (text: string, truncatedBytes?: number) => void;
  setStderr: (text: string, truncatedBytes?: number) => void;
}

interface FakeContainerHarness {
  container: NodeContainerLike;
  nodes: Map<string, FakeFsNode>;
  spawns: SpawnedCall[];
  previewCalls: Array<{ port: number; options: NodePreviewOptionsLike | undefined }>;
  unpreviewCalls: number[];
  installCalls: NodeInstallOptionsLike[];
  teardownCount: () => number;
  disposeCount: () => number;
  pushWatchEvent: (change: NodeFilesystemChangeLike) => void;
  watchCancelled: () => boolean;
}

const enc = new TextEncoder();

function createFakeContainer(
  options: {
    id?: string;
    initialFiles?: Record<string, string | Uint8Array>;
    autoExit?: (
      command: string,
      argv: string[],
      opts?: NodeSpawnOptionsLike,
    ) => {
      exitCode: number;
      stdout?: string;
      stderr?: string;
      stdoutTruncatedBytes?: number;
      stderrTruncatedBytes?: number;
    } | null;
    previewUrl?: (port: number) => string;
    includeSnapshot?: boolean;
    includeWatch?: boolean;
    includeDispose?: boolean;
  } = {},
): FakeContainerHarness {
  const nodes = new Map<string, FakeFsNode>([['/', { type: 'directory', mode: 0o755 }]]);
  const spawns: SpawnedCall[] = [];
  const previewCalls: Array<{ port: number; options: NodePreviewOptionsLike | undefined }> = [];
  const unpreviewCalls: number[] = [];
  const installCalls: NodeInstallOptionsLike[] = [];
  let teardowns = 0;
  let disposes = 0;
  let watchWasCancelled = false;
  let watchController: ReadableStreamDefaultController<NodeFilesystemChangeLike> | null = null;

  function ensureParentDirs(filePath: string): void {
    const parts = normalizeSandboxPath(filePath).split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += `/${parts[i]}`;
      if (!nodes.has(cur)) nodes.set(cur, { type: 'directory', mode: 0o755 });
    }
  }

  for (const [rawPath, content] of Object.entries(options.initialFiles ?? {})) {
    const p = normalizeSandboxPath(rawPath);
    ensureParentDirs(p);
    nodes.set(p, {
      type: 'file',
      mode: 0o644,
      data: typeof content === 'string' ? enc.encode(content) : content.slice(),
    });
  }

  function resolveSymlink(path: string, depth = 0): FakeFsNode {
    if (depth > 8) throw new Error(`ELOOP: ${path}`);
    const node = nodes.get(normalizeSandboxPath(path));
    if (!node) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    if (node.type === 'symlink' && node.target) {
      const target = node.target.startsWith('/')
        ? normalizeSandboxPath(node.target)
        : normalizeSandboxPath(`${dirname(path)}/${node.target}`);
      return resolveSymlink(target, depth + 1);
    }
    return node;
  }

  const fs: NodeContainerFsLike = {
    async readFile(path, encoding) {
      const node = resolveSymlink(path);
      if (node.type !== 'file')
        throw Object.assign(new Error(`EISDIR: ${path}`), { code: 'EISDIR' });
      const data = node.data ?? new Uint8Array();
      return encoding === 'utf8' ? new TextDecoder().decode(data) : data.slice();
    },
    async writeFile(path, data) {
      const p = normalizeSandboxPath(path);
      const parent = dirname(p);
      const parentNode = nodes.get(parent);
      if (!parentNode || parentNode.type !== 'directory') {
        throw Object.assign(new Error(`ENOENT: ${parent}`), { code: 'ENOENT' });
      }
      const existing = nodes.get(p);
      nodes.set(p, {
        type: 'file',
        mode: existing?.mode ?? 0o644,
        data: typeof data === 'string' ? enc.encode(data) : data.slice(),
      });
    },
    async readdir(path) {
      const p = normalizeSandboxPath(path);
      const node = resolveSymlink(p);
      if (node.type !== 'directory') {
        throw Object.assign(new Error(`ENOTDIR: ${p}`), { code: 'ENOTDIR' });
      }
      const prefix = p === '/' ? '/' : `${p}/`;
      const names = new Set<string>();
      for (const key of nodes.keys()) {
        if (key === p || !key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const seg = rest.split('/')[0];
        if (seg) names.add(seg);
      }
      return Array.from(names).sort();
    },
    async stat(path): Promise<NodeFileStatLike> {
      const node = resolveSymlink(path);
      return { type: node.type, mode: node.mode, size: node.data?.byteLength ?? 0 };
    },
    async lstat(path): Promise<NodeFileStatLike> {
      const p = normalizeSandboxPath(path);
      const node = nodes.get(p);
      if (!node) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      return { type: node.type, mode: node.mode, size: node.data?.byteLength ?? 0 };
    },
    async mkdir(path, mkdirOptions) {
      const p = normalizeSandboxPath(path);
      if (mkdirOptions?.recursive) {
        const parts = p.split('/').filter(Boolean);
        let cur = '';
        for (const part of parts) {
          cur += `/${part}`;
          if (!nodes.has(cur))
            nodes.set(cur, { type: 'directory', mode: mkdirOptions.mode ?? 0o755 });
        }
        return;
      }
      if (nodes.has(p)) throw Object.assign(new Error(`EEXIST: ${p}`), { code: 'EEXIST' });
      const parent = nodes.get(dirname(p));
      if (!parent || parent.type !== 'directory') {
        throw Object.assign(new Error(`ENOENT: ${dirname(p)}`), { code: 'ENOENT' });
      }
      nodes.set(p, { type: 'directory', mode: mkdirOptions?.mode ?? 0o755 });
    },
    async rename(source, destination) {
      const from = normalizeSandboxPath(source);
      const to = normalizeSandboxPath(destination);
      const node = nodes.get(from);
      if (!node) throw Object.assign(new Error(`ENOENT: ${from}`), { code: 'ENOENT' });
      const moving = Array.from(nodes.entries()).filter(
        ([k]) => k === from || k.startsWith(`${from}/`),
      );
      for (const [k] of moving) nodes.delete(k);
      for (const [k, v] of moving) {
        nodes.set(to + k.slice(from.length), v);
      }
    },
    async rm(path, rmOptions) {
      const p = normalizeSandboxPath(path);
      const node = nodes.get(p);
      if (!node) {
        if (rmOptions?.force) return;
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      }
      if (node.type === 'directory' && !rmOptions?.recursive) {
        throw Object.assign(new Error(`EISDIR: ${p}`), { code: 'EISDIR' });
      }
      for (const key of Array.from(nodes.keys())) {
        if (key === p || key.startsWith(`${p}/`)) nodes.delete(key);
      }
    },
  };

  if (options.includeWatch !== false) {
    fs.watch = async () =>
      new ReadableStream<NodeFilesystemChangeLike>({
        start(controller) {
          watchController = controller;
        },
        cancel() {
          watchWasCancelled = true;
          watchController = null;
        },
      });
  }

  let pidSeq = 100;
  const container: NodeContainerLike = {
    id: options.id ?? 'node-container-test',
    fs,
    async spawn(command, argv, spawnOptions): Promise<NodeContainerProcessLike> {
      const pid = ++pidSeq;
      let stdoutText = '';
      let stderrText = '';
      let stdoutTruncatedBytes = 0;
      let stderrTruncatedBytes = 0;
      let resolveExit!: (code: number) => void;
      const exit = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      const record: SpawnedCall = {
        command,
        argv: [...argv],
        options: spawnOptions,
        killed: false,
        resolveExit,
        setStdout(text, truncated = 0) {
          stdoutText = text;
          stdoutTruncatedBytes = truncated;
        },
        setStderr(text, truncated = 0) {
          stderrText = text;
          stderrTruncatedBytes = truncated;
        },
      };
      spawns.push(record);

      const auto = options.autoExit?.(command, argv, spawnOptions);
      if (auto) {
        stdoutText = auto.stdout ?? '';
        stderrText = auto.stderr ?? '';
        stdoutTruncatedBytes = auto.stdoutTruncatedBytes ?? 0;
        stderrTruncatedBytes = auto.stderrTruncatedBytes ?? 0;
        queueMicrotask(() => resolveExit(auto.exitCode));
      }

      return {
        pid,
        exit,
        get stdoutText() {
          return stdoutText;
        },
        get stderrText() {
          return stderrText;
        },
        get stdoutTruncatedBytes() {
          return stdoutTruncatedBytes;
        },
        get stderrTruncatedBytes() {
          return stderrTruncatedBytes;
        },
        async kill() {
          record.killed = true;
          resolveExit(137);
        },
      };
    },
    async preview(port, previewOptions) {
      previewCalls.push({ port, options: previewOptions });
      return options.previewUrl
        ? options.previewUrl(port)
        : `/__preview__/${options.id ?? 'node-container-test'}/${port}/`;
    },
    unpreview(port) {
      unpreviewCalls.push(port);
    },
    async install(installOptions) {
      installCalls.push({ ...installOptions });
      return {
        omitted: [{ path: 'node_modules/fsevents', reason: 'unsupported-platform' }],
      };
    },
    async teardown() {
      teardowns++;
    },
  };

  if (options.includeDispose) {
    container.dispose = async () => {
      disposes++;
    };
  }

  if (options.includeSnapshot !== false) {
    container.snapshot = async (): Promise<NodeFilesystemSnapshotLike> => {
      const entries: NodeSnapshotEntryLike[] = [];
      for (const [p, node] of nodes.entries()) {
        if (p === '/') continue;
        if (node.type === 'directory') {
          entries.push({ path: p, type: 'directory', mode: node.mode });
        } else if (node.type === 'file') {
          entries.push({
            path: p,
            type: 'file',
            mode: node.mode,
            data: (node.data ?? new Uint8Array()).slice(),
          });
        } else {
          entries.push({ path: p, type: 'symlink', target: node.target ?? '' });
        }
      }
      return { version: 1, entries };
    };
    container.restore = async (snapshot: NodeFilesystemSnapshotLike) => {
      nodes.clear();
      nodes.set('/', { type: 'directory', mode: 0o755 });
      for (const entry of snapshot.entries) {
        const p = normalizeSandboxPath(entry.path);
        if (entry.type === 'directory') {
          nodes.set(p, { type: 'directory', mode: entry.mode });
        } else if (entry.type === 'file') {
          nodes.set(p, { type: 'file', mode: entry.mode, data: entry.data.slice() });
        } else {
          nodes.set(p, { type: 'symlink', mode: 0o777, target: entry.target });
        }
      }
    };
  }

  return {
    container,
    nodes,
    spawns,
    previewCalls,
    unpreviewCalls,
    installCalls,
    teardownCount: () => teardowns,
    disposeCount: () => disposes,
    pushWatchEvent(change) {
      watchController?.enqueue(change);
    },
    watchCancelled: () => watchWasCancelled,
  };
}

describe('path root boundary', () => {
  test('assertInsideSandbox permits paths under root "/"', () => {
    expect(assertInsideSandbox('/app/index.js', '/')).toBe('/app/index.js');
    expect(assertInsideSandbox('/', '/')).toBe('/');
    expect(() => assertInsideSandbox('/other/file.js', '/app')).toThrow('escapes sandbox root');
  });
});

describe('@inbrowser/sandbox/node', () => {
  test('runs standard file tools, emits ordered events, and enforces sandbox root', async () => {
    const harness = createFakeContainer({
      initialFiles: { '/outside.txt': 'secret' },
    });
    const sandbox = await createNodeSandbox({ container: harness.container, cwd: '/app' });
    const events: SandboxEvent[] = [];
    sandbox.on((event) => events.push(event));

    expect(sandbox.id).toBe('node-container-test');
    expect(sandbox.cwd).toBe('/app');
    expect(sandbox.capabilities.fs).toBe(true);
    expect(sandbox.capabilities.shell).toBe(true);
    expect(sandbox.capabilities.preview).toBe(true);
    expect(sandbox.capabilities.packages).toBe(false);
    expect(sandbox.capabilities.git).toBe(false);
    expect(sandbox.services.packages).toBeUndefined();
    expect(sandbox.tools.get('package_install')).toBeUndefined();
    expect(sandbox.tools.get('git_status')).toBeUndefined();

    const write = await sandbox.tools.run('write', {
      path: 'src/app.ts',
      content: 'export const greeting = "hello";\n',
    });
    expect(write.ok).toBe(true);

    const edit = await sandbox.tools.run('edit', {
      path: 'src/app.ts',
      oldText: 'hello',
      newText: 'world',
    });
    expect(edit.ok).toBe(true);

    const read = await sandbox.tools.run('read', { path: 'src/app.ts' });
    expect(read.ok).toBe(true);
    expect((read.data as { content: string }).content).toContain('world');

    const grep = await sandbox.tools.run('grep', { path: '.', query: 'world' });
    expect(grep.ok).toBe(true);
    expect((grep.data as { matches: unknown[] }).matches).toHaveLength(1);

    const find = await sandbox.tools.run('find', { path: '.', query: 'app.ts' });
    expect(find.ok).toBe(true);
    expect((find.data as { matches: string[] }).matches).toEqual(['/app/src/app.ts']);

    const escaped = await sandbox.tools.run('read', { path: '../outside.txt' });
    expect(escaped.ok).toBe(false);
    expect(escaped.summary).toContain('escapes sandbox root');

    const types = events.map((e) => e.type);
    const firstWriteStart = types.indexOf('tool:start');
    const firstFile = types.indexOf('file');
    const firstWriteFinish = types.indexOf('tool:finish');
    expect(firstWriteStart).toBeGreaterThanOrEqual(0);
    expect(firstFile).toBeGreaterThan(firstWriteStart);
    expect(firstWriteFinish).toBeGreaterThan(firstFile);

    sandbox.destroy();
  });

  test('supports root "/" cwd and enforces unlink/rmdir/symlink fs semantics', async () => {
    const harness = createFakeContainer();
    const sandbox = await createNodeSandbox({ container: harness.container, cwd: '/' });

    await sandbox.fs.promises.mkdir('/dir/nested', { recursive: true });
    await sandbox.fs.promises.writeFile('/dir/nested/bin.dat', new Uint8Array([0, 1, 2, 255]));
    const bytes = await sandbox.fs.promises.readFile('/dir/nested/bin.dat');
    expect(Array.from(bytes)).toEqual([0, 1, 2, 255]);

    await expect(sandbox.fs.promises.unlink('/dir/nested')).rejects.toThrow(
      'Cannot unlink directory',
    );
    await expect(sandbox.fs.promises.rmdir('/dir/nested/bin.dat')).rejects.toThrow(
      'Not a directory',
    );
    await expect(sandbox.fs.promises.rmdir('/dir/nested')).rejects.toThrow('Directory not empty');

    await sandbox.fs.promises.rename('/dir/nested/bin.dat', '/dir/nested/moved.dat');
    await sandbox.fs.promises.unlink('/dir/nested/moved.dat');
    await sandbox.fs.promises.rmdir('/dir/nested');
    await sandbox.fs.promises.rmdir('/dir', { recursive: true });

    // Dangling symlink must not crash readdir({ withFileTypes: true }).
    harness.nodes.set('/broken-link', { type: 'symlink', mode: 0o777, target: '/does-not-exist' });
    const entries = await sandbox.fs.promises.readdir('/', { withFileTypes: true });
    const broken = entries.find((entry) => entry.name === 'broken-link');
    expect(broken?.type).toBe('file');
    expect(broken?.isFile()).toBe(true);

    sandbox.destroy();
  });

  test('runs shell commands via bash tool, forwards env/truncation, and cancels on AbortSignal', async () => {
    const harness = createFakeContainer({
      autoExit(_command, argv) {
        if (argv[1] === 'hang') return null;
        return {
          exitCode: 0,
          stdout: 'all tests passed\n',
          stderr: '',
          stdoutTruncatedBytes: 12,
          stderrTruncatedBytes: 0,
        };
      },
    });
    const sandbox = await createNodeSandbox({
      container: harness.container,
      cwd: '/app',
      env: { NODE_ENV: 'test' },
    });

    const result = await sandbox.tools.run('bash', { command: 'node --test' });
    expect(result.ok).toBe(true);
    const data = result.data as {
      stdout: string;
      exitCode: number;
      cwd: string;
      stdoutTruncated: boolean;
      stderrTruncated: boolean;
    };
    expect(data.stdout).toBe('all tests passed\n');
    expect(data.exitCode).toBe(0);
    expect(data.cwd).toBe('/app');
    expect(data.stdoutTruncated).toBe(true);
    expect(data.stderrTruncated).toBe(false);
    expect(harness.spawns[0]?.command).toBe('sh');
    expect(harness.spawns[0]?.argv).toEqual(['-c', 'node --test']);
    expect(harness.spawns[0]?.options?.env).toEqual({ NODE_ENV: 'test' });

    const controller = new AbortController();
    const pending = sandbox.runtime.run('hang', { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new Error('user cancelled'));
    await expect(pending).rejects.toThrow('user cancelled');
    expect(harness.spawns[1]?.killed).toBe(true);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(sandbox.runtime.run('echo hi', { signal: preAborted.signal })).rejects.toThrow();
    expect(harness.spawns).toHaveLength(2);

    sandbox.destroy();
  });

  test('checkpoints restore binary files, modes, and symlinks losslessly without clobbering outside cwd', async () => {
    const rawBinary = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const harness = createFakeContainer({
      initialFiles: {
        '/tmp/outside.txt': 'keep-me',
        '/app/index.js': 'console.log(1);\n',
      },
    });
    harness.nodes.set('/app/tool.wasm', { type: 'file', mode: 0o644, data: rawBinary });
    harness.nodes.set('/app/run.sh', {
      type: 'file',
      mode: 0o755,
      data: enc.encode('#!/bin/sh\n'),
    });
    harness.nodes.set('/app/link.sh', { type: 'symlink', mode: 0o777, target: './run.sh' });

    const sandbox = await createNodeSandbox({ container: harness.container, cwd: '/app' });
    const cp = await sandbox.checkpoints.create({ label: 'clean', reason: 'before-tool' });

    await sandbox.tools.run('write', { path: 'index.js', content: 'broken\n' });
    await sandbox.tools.run('write', { path: 'extra.txt', content: 'delete-on-restore' });
    harness.nodes.set('/tmp/outside.txt', {
      type: 'file',
      mode: 0o644,
      data: enc.encode('updated-outside'),
    });

    await sandbox.checkpoints.restore(cp.id);

    expect(await sandbox.fs.promises.readFile('index.js', 'utf8')).toBe('console.log(1);\n');
    expect(harness.nodes.has('/app/extra.txt')).toBe(false);
    expect(Array.from(await sandbox.fs.promises.readFile('tool.wasm'))).toEqual(
      Array.from(rawBinary),
    );
    expect(harness.nodes.get('/app/run.sh')?.mode).toBe(0o755);
    expect(harness.nodes.get('/app/link.sh')?.type).toBe('symlink');
    expect(harness.nodes.get('/app/link.sh')?.target).toBe('./run.sh');
    expect(new TextDecoder().decode(harness.nodes.get('/tmp/outside.txt')?.data)).toBe(
      'updated-outside',
    );

    // Plain deserialized SandboxSnapshot (not in WeakMap) falls back cleanly to container.fs.
    const serialized: SandboxSnapshot = JSON.parse(JSON.stringify(cp.snapshot));
    await sandbox.tools.run('write', { path: 'index.js', content: 'mutated again\n' });
    await sandbox.fs.restore(serialized, { clearRoot: true });
    expect(await sandbox.fs.promises.readFile('index.js', 'utf8')).toBe('console.log(1);\n');

    sandbox.destroy();
  });

  for (const includeSnapshot of [true, false]) {
    test(`serialized snapshots keep exact bytes (native snapshot: ${includeSnapshot})`, async () => {
      const everyByte = Uint8Array.from({ length: 256 }, (_, index) => index);
      const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
      const source = createFakeContainer({ includeSnapshot });
      const from = await createNodeSandbox({ container: source.container, cwd: '/app' });
      await from.fs.promises.writeFile('cart.db', everyByte);
      await from.fs.promises.writeFile('bom.txt', bom);
      await from.fs.promises.writeFile('note.txt', 'héllo');

      const snapshot: SandboxSnapshot = JSON.parse(JSON.stringify(await from.fs.snapshot()));
      expect(snapshot.entries.find((entry) => entry.path === '/app/note.txt')).toEqual({
        path: '/app/note.txt',
        type: 'file',
        content: 'héllo',
      });

      const target = createFakeContainer({ includeSnapshot });
      const to = await createNodeSandbox({ container: target.container, cwd: '/app' });
      await to.fs.restore(snapshot, { clearRoot: true });
      expect(await to.fs.promises.readFile('cart.db')).toEqual(everyByte);
      expect(await to.fs.promises.readFile('bom.txt')).toEqual(bom);
      expect(await to.fs.promises.readFile('note.txt', 'utf8')).toBe('héllo');

      from.destroy();
      to.destroy();
    });
  }

  test('checkpoints fall back to container.fs walk when snapshot/restore are absent', async () => {
    const harness = createFakeContainer({
      includeSnapshot: false,
      initialFiles: { '/app/a.txt': 'alpha' },
    });
    const sandbox = await createNodeSandbox({ container: harness.container, cwd: '/app' });

    const cp = await sandbox.checkpoints.create('v1');
    await sandbox.tools.run('write', { path: 'a.txt', content: 'beta' });
    await sandbox.tools.run('write', { path: 'b.txt', content: 'remove' });
    await sandbox.checkpoints.restore(cp.id);

    expect(await sandbox.fs.promises.readFile('a.txt', 'utf8')).toBe('alpha');
    await expect(sandbox.fs.promises.readFile('b.txt', 'utf8')).rejects.toThrow();

    sandbox.destroy();
  });

  test('bridges kernel watch events and deduplicates host writes', async () => {
    const harness = createFakeContainer();
    const sandbox = await createNodeSandbox({ container: harness.container, cwd: '/app' });
    const fileEvents: Array<{ type: string; path: string }> = [];
    sandbox.on((event) => {
      if (event.type === 'file') {
        fileEvents.push({ type: event.event.type, path: event.event.path });
      }
    });

    // Host write emits once synchronously; matching kernel echo is deduplicated.
    await sandbox.fs.promises.writeFile('host.txt', 'hello');
    harness.pushWatchEvent({ event: 'change', filename: 'host.txt' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fileEvents).toEqual([{ type: 'write', path: '/app/host.txt' }]);

    // Guest-originated file creation and deletion flow through watch.
    harness.nodes.set('/app/guest.txt', { type: 'file', mode: 0o644, data: enc.encode('hi') });
    harness.pushWatchEvent({ event: 'rename', filename: 'guest.txt' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    harness.nodes.delete('/app/guest.txt');
    harness.pushWatchEvent({ event: 'rename', filename: 'guest.txt' });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fileEvents).toEqual([
      { type: 'write', path: '/app/host.txt' },
      { type: 'write', path: '/app/guest.txt' },
      { type: 'delete', path: '/app/guest.txt' },
    ]);

    sandbox.destroy();
    expect(harness.watchCancelled()).toBe(true);
  });

  test('exposes preview ports, emits port events, and integrates preview/package tools', async () => {
    const harness = createFakeContainer({
      previewUrl: (port) => `https://abc-${port}.preview.example.test/`,
    });
    const sandbox = await createNodeSandbox({
      container: harness.container,
      cwd: '/app',
      preview: { port: 4173, options: { webSocket: true } },
      install: { omitOptional: true, cacheBackend: 'auto' },
    });
    const portEvents: Array<{ port: number; url?: string; host?: string }> = [];
    sandbox.on((event) => {
      if (event.type === 'port') {
        portEvents.push({ port: event.port.port, url: event.port.url, host: event.port.host });
      }
    });

    const exposed = await sandbox.tools.run('preview_port', {
      port: 3000,
      requestPath: 'preserve',
    });
    expect(exposed.ok).toBe(true);
    expect(sandbox.listPorts()).toHaveLength(1);
    expect(portEvents[0]).toEqual({
      port: 3000,
      url: 'https://abc-3000.preview.example.test/',
      host: 'abc-3000.preview.example.test',
    });
    expect(harness.previewCalls[0]?.options?.webSocket).toBe(true);
    expect(harness.previewCalls[0]?.options?.requestPath).toBe('preserve');

    // preview_compile uses configured default preview port when source is omitted.
    const compiled = await sandbox.tools.run('preview_compile', {});
    expect(compiled.ok).toBe(true);
    expect((compiled.data as { port: number }).port).toBe(4173);

    await expect(sandbox.exposePort(0)).rejects.toThrow(RangeError);
    await expect(sandbox.exposePort(70000)).rejects.toThrow(RangeError);

    sandbox.unexposePort(3000);
    expect(harness.unpreviewCalls).toContain(3000);
    expect(sandbox.listPorts().map((p) => p.port)).toEqual([4173]);

    // Default sandbox omits package_install (no fake resolver) and leaves install() for lockfiles.
    expect(sandbox.capabilities.packages).toBe(false);
    expect(sandbox.services.packages).toBeUndefined();
    expect(sandbox.tools.get('package_install')).toBeUndefined();
    const missingPkgTool = await sandbox.tools.run('package_install', {
      name: 'zod',
      version: '^3.0.0',
    });
    expect(missingPkgTool.ok).toBe(false);
    expect(missingPkgTool.summary).toContain('Unknown sandbox tool: package_install');
    expect(harness.installCalls).toHaveLength(0);

    // Explicit sandbox.install() forwards configured lockfile install options to container.install().
    const installRes = await sandbox.install();
    expect(installRes).toEqual({
      omitted: [{ path: 'node_modules/fsevents', reason: 'unsupported-platform' }],
    });
    expect(harness.installCalls[0]).toEqual({
      cwd: '/app',
      omitOptional: true,
      cacheBackend: 'auto',
    });

    await sandbox.install({ cacheBackend: 'opfs' });
    expect(harness.installCalls[1]).toEqual({
      cwd: '/app',
      omitOptional: true,
      cacheBackend: 'opfs',
    });

    // previewPortTool fails cleanly on a non-node sandbox.
    const generic = createSandbox({
      fs: sandbox.fs,
      runtime: sandbox.runtime,
      tools: [previewPortTool()],
    });
    const wrongSandbox = await generic.tools.run('preview_port', { port: 3000 });
    expect(wrongSandbox.ok).toBe(false);
    expect(wrongSandbox.summary).toContain('@inbrowser/sandbox/node');
    generic.destroy();

    sandbox.destroy();
    expect(harness.unpreviewCalls).toContain(4173);
  });

  test('gates package_install and capabilities.packages on a real services.packages resolver', async () => {
    // 1. Lockfile-less container with explicit standardSandboxTools() and no package service:
    // package_install must fail explicitly without invoking container.install() or claiming success.
    const locklessHarness = createFakeContainer();
    locklessHarness.container.install = async (opts) => {
      locklessHarness.installCalls.push(opts);
      if (!locklessHarness.nodes.has(`${opts.cwd}/package-lock.json`)) {
        throw Object.assign(new Error(`ENOENT: ${opts.cwd}/package-lock.json`), {
          code: 'ENOENT',
        });
      }
      return { omitted: [] };
    };
    const locklessSandbox = await createNodeSandbox({
      container: locklessHarness.container,
      cwd: '/app',
      tools: standardSandboxTools(),
    });
    expect(locklessSandbox.capabilities.packages).toBe(false);
    expect(locklessSandbox.services.packages).toBeUndefined();

    const unavailableResult = await locklessSandbox.tools.run('package_install', {
      name: 'zod',
      version: '^3.0.0',
    });
    expect(unavailableResult.ok).toBe(false);
    expect(unavailableResult.summary).toContain('packages service is not available');
    expect(locklessHarness.installCalls).toHaveLength(0);
    expect(locklessHarness.nodes.has('/app/node_modules/zod/package.json')).toBe(false);

    // Direct sandbox.install() still propagates real lockfile ENOENT errors honestly.
    await expect(locklessSandbox.install()).rejects.toThrow('ENOENT');
    expect(locklessHarness.installCalls).toHaveLength(1);
    locklessSandbox.destroy();

    // 2. When a real services.packages resolver is provided, capabilities.packages is true,
    // package_install is registered automatically, and resolved packages land in node_modules.
    const resolvedHarness = createFakeContainer();
    const registry: Record<string, { version: string; main: string }> = {
      zod: { version: '3.24.2', main: 'index.js' },
    };
    const installedSpecs: Array<{ name: string; version?: string }> = [];
    const realPackageService: SandboxPackageService = {
      async install(spec) {
        installedSpecs.push({ name: spec.name, version: spec.version });
        const pkg = registry[spec.name];
        if (!pkg) {
          throw new Error(`Package not found in registry: ${spec.name}`);
        }
        const pkgDir = `/app/node_modules/${spec.name}`;
        await resolvedHarness.container.fs.mkdir(pkgDir, { recursive: true });
        await resolvedHarness.container.fs.writeFile(
          `${pkgDir}/package.json`,
          JSON.stringify({ name: spec.name, version: pkg.version, main: pkg.main }),
        );
        return { name: spec.name, version: pkg.version, path: pkgDir };
      },
    };

    const resolvedSandbox = await createNodeSandbox({
      container: resolvedHarness.container,
      cwd: '/app',
      services: { packages: realPackageService },
    });
    expect(resolvedSandbox.capabilities.packages).toBe(true);
    expect(resolvedSandbox.tools.get('package_install')).toBeDefined();

    const okInstall = await resolvedSandbox.tools.run('package_install', {
      name: 'zod',
      version: '^3.24.0',
    });
    expect(okInstall.ok).toBe(true);
    expect(installedSpecs[0]).toEqual({ name: 'zod', version: '^3.24.0' });
    const installedManifest = JSON.parse(
      await resolvedSandbox.fs.promises.readFile('node_modules/zod/package.json', 'utf8'),
    ) as { name: string; version: string };
    expect(installedManifest).toEqual({ name: 'zod', version: '3.24.2', main: 'index.js' });

    const failedInstall = await resolvedSandbox.tools.run('package_install', {
      name: 'nonexistent-pkg',
    });
    expect(failedInstall.ok).toBe(false);
    expect(failedInstall.summary).toContain('Package not found in registry: nonexistent-pkg');
    expect(resolvedHarness.nodes.has('/app/node_modules/nonexistent-pkg/package.json')).toBe(false);
    resolvedSandbox.destroy();

    // 3. Headless container without preview omits preview tools, and nodeSandboxTools honors toggles.
    const headlessHarness = createFakeContainer();
    delete headlessHarness.container.preview;
    const headlessSandbox = await createNodeSandbox({
      container: headlessHarness.container,
      cwd: '/app',
    });
    expect(headlessSandbox.capabilities.preview).toBe(false);
    expect(headlessSandbox.tools.get('preview_port')).toBeUndefined();
    expect(headlessSandbox.tools.get('preview_compile')).toBeUndefined();
    headlessSandbox.destroy();

    expect(nodeSandboxTools().map((t) => t.name)).not.toContain('package_install');
    expect(nodeSandboxTools().map((t) => t.name)).not.toContain('git_status');
    expect(
      nodeSandboxTools({ packages: true, git: true, preview: false }).map((t) => t.name),
    ).toEqual([
      'read',
      'write',
      'edit',
      'ls',
      'grep',
      'find',
      'bash',
      'git_status',
      'package_install',
    ]);
  });

  test('pauses host watch around container.restore and falls back cleanly on EBUSY', async () => {
    const harness = createFakeContainer({
      initialFiles: {
        '/app/bin.dat': new Uint8Array([9, 8, 7, 6]),
        '/app/app.txt': 'v1',
      },
    });
    let activeWatchers = 0;
    const origWatch = harness.container.fs.watch!;
    harness.container.fs.watch = async (path, opts) => {
      activeWatchers++;
      const inner = await origWatch(path, opts);
      const reader = inner.getReader();
      return new ReadableStream({
        async pull(controller) {
          const { value, done } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        async cancel() {
          activeWatchers--;
          await reader.cancel();
        },
      });
    };

    let forceBusy = false;
    const origRestore = harness.container.restore!;
    harness.container.restore = async (snap) => {
      if (activeWatchers > 0 || forceBusy) {
        throw Object.assign(new Error('Stop all processes before restoring a snapshot'), {
          code: 'EBUSY',
        });
      }
      await origRestore(snap);
    };

    const sandbox = await createNodeSandbox({ container: harness.container, cwd: '/app' });
    expect(activeWatchers).toBe(1);
    const cp = await sandbox.checkpoints.create('v1');
    await sandbox.tools.run('write', { path: 'app.txt', content: 'v2' });
    await sandbox.tools.run('write', { path: 'extra.txt', content: 'temp' });

    // Restore pauses the adapter's own watch, runs native restore, and resumes watch.
    await sandbox.checkpoints.restore(cp.id);
    expect(activeWatchers).toBe(1);
    expect(await sandbox.fs.promises.readFile('app.txt', 'utf8')).toBe('v1');
    expect(harness.nodes.has('/app/extra.txt')).toBe(false);

    // When another process keeps container.restore EBUSY, fallback restores binary files via fs.
    forceBusy = true;
    await sandbox.fs.promises.writeFile('bin.dat', new Uint8Array([1, 2]));
    await sandbox.tools.run('write', { path: 'app.txt', content: 'v3' });
    await sandbox.checkpoints.restore(cp.id);
    expect(activeWatchers).toBe(1);
    expect(await sandbox.fs.promises.readFile('app.txt', 'utf8')).toBe('v1');
    expect(Array.from(await sandbox.fs.promises.readFile('bin.dat'))).toEqual([9, 8, 7, 6]);

    sandbox.destroy();
  });

  test('destroy kills spawned processes, unexposes ports, and honors teardownOnDestroy', async () => {
    const harnessDefault = createFakeContainer({ includeDispose: false });
    const sandboxDefault = await createNodeSandbox({ container: harnessDefault.container });
    const serverProc = await sandboxDefault.spawn('node', ['server.js']);
    await sandboxDefault.exposePort(3000);
    expect(serverProc.pid).toBeGreaterThan(0);

    sandboxDefault.destroy();
    expect(harnessDefault.spawns[0]?.killed).toBe(true);
    expect(harnessDefault.unpreviewCalls).toEqual([3000]);
    expect(harnessDefault.teardownCount()).toBe(0);
    await expect(sandboxDefault.runtime.run('echo hi')).rejects.toThrow('destroyed');

    const harnessDispose = createFakeContainer({ includeDispose: true });
    const sandboxDispose = await createNodeSandbox({
      container: harnessDispose.container,
      teardownOnDestroy: true,
      tools: nodeSandboxTools(),
    });
    sandboxDispose.destroy();
    expect(harnessDispose.disposeCount()).toBe(1);
    expect(harnessDispose.teardownCount()).toBe(0);

    const harnessTeardown = createFakeContainer({ includeDispose: false });
    const sandboxTeardown = await createNodeSandbox({
      container: harnessTeardown.container,
      teardownOnDestroy: true,
    });
    sandboxTeardown.destroy();
    expect(harnessTeardown.teardownCount()).toBe(1);
  });
});
