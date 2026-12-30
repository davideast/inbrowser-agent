import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserContainer, SandboxContainer } from '../../src/index';
import { VERSION } from '../../src/protocol';
import { SANDBOX_PROTOCOL_VERSION, installSandboxHost } from '../../src/sandbox-host';

interface FakeHarness {
  lastConnect: MessagePort | undefined;
  dispose(): void;
}

function stubSandboxGlobals(
  initOverrides: Record<string, unknown> = {},
  rpcHandler?: (req: Record<string, unknown>, ports: readonly MessagePort[]) => unknown,
): FakeHarness {
  const winListeners: Array<(ev: MessageEvent) => void> = [];
  const fakeContentWindow = {
    postMessage(data: Record<string, unknown>, _origin: string, transfer?: MessagePort[]) {
      if (data.type === 'sandbox-connect' && transfer?.[0]) {
        const hp = transfer[0];
        harness.lastConnect = hp;
        hp.onmessage = (ev: MessageEvent) => {
          const req = ev.data as Record<string, unknown>;
          if (req.op === 'dispose') {
            hp.postMessage({
              sandbox: SANDBOX_PROTOCOL_VERSION,
              version: VERSION,
              id: req.id,
              ok: true,
              value: undefined,
            });
            hp.close();
            return;
          }
          const value = rpcHandler?.(req, ev.ports);
          hp.postMessage({
            sandbox: SANDBOX_PROTOCOL_VERSION,
            version: VERSION,
            id: req.id,
            ok: true,
            value,
          });
        };
        hp.postMessage({
          sandbox: SANDBOX_PROTOCOL_VERSION,
          version: VERSION,
          id: 0,
          ok: true,
          value: {
            containerId: '00000000-0000-4000-8000-000000000001',
            origin: 'https://sandbox.example',
            stdinChunkBytes: 4096,
            captureBytes: 4096,
            outputObserverBytes: 4096,
            snapshotEntries: 10,
            snapshotBytes: 4096,
            hasPreview: true,
            ...initOverrides,
          },
        });
      }
    },
  };
  let appended: { contentWindow: typeof fakeContentWindow } | undefined;
  vi.stubGlobal('window', {
    addEventListener(type: string, fn: (ev: MessageEvent) => void) {
      if (type === 'message') winListeners.push(fn);
    },
    removeEventListener(type: string, fn: (ev: MessageEvent) => void) {
      const idx = winListeners.indexOf(fn);
      if (type === 'message' && idx >= 0) winListeners.splice(idx, 1);
    },
  });
  vi.stubGlobal('document', {
    createElement() {
      const frame = {
        hidden: false,
        tabIndex: 0,
        allow: '',
        src: '',
        contentWindow: fakeContentWindow,
        setAttribute() {},
        addEventListener() {},
        removeEventListener() {},
        remove() {
          appended = undefined;
        },
      };
      return frame;
    },
    body: {
      append(el: typeof appended) {
        appended = el;
        queueMicrotask(() => {
          if (!appended) return;
          for (const fn of [...winListeners])
            fn({
              source: fakeContentWindow,
              origin: 'https://sandbox.example',
              ports: [],
              data: {
                sandbox: SANDBOX_PROTOCOL_VERSION,
                version: VERSION,
                type: 'sandbox-host-ready',
              },
            } as unknown as MessageEvent);
        });
      },
    },
  });
  vi.stubGlobal('location', {
    href: 'https://app.example/page',
    origin: 'https://app.example',
  });
  const harness: FakeHarness = {
    lastConnect: undefined,
    dispose() {
      harness.lastConnect?.close();
    },
  };
  return harness;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sandbox client reply hardening', () => {
  it('rejects malformed, spoofed or out-of-range init payloads', async () => {
    const bads: Array<Record<string, unknown>> = [
      { origin: 'https://evil.example' },
      { containerId: '../not-a-uuid' },
      { captureBytes: 0 },
      { captureBytes: 1.5 },
      { snapshotBytes: Number.NaN },
      { stdinChunkBytes: Number.POSITIVE_INFINITY },
      { snapshotEntries: -1 },
      { hasPreview: 'yes' },
    ];
    for (const bad of bads) {
      const h = stubSandboxGlobals(bad);
      await expect(
        SandboxContainer.boot('https://sandbox.example/sandbox.html', { connectTimeoutMs: 500 }),
      ).rejects.toMatchObject({ code: 'EPROTO' });
      h.dispose();
    }
  });

  it('rejects javascript/data/credentialed/parent/sandbox/validator-rejected preview URLs and bad spawn/resources/readdir', async () => {
    let previewReply: unknown = 'javascript:alert(1)';
    let spawnKilled = false;
    const h = stubSandboxGlobals({}, (req, ports) => {
      if (req.op === 'preview') return previewReply;
      if (req.op === 'resources') return { processes: -1, descriptors: 0, listeners: 0 };
      if (req.op === 'fs.readdir') {
        const sparse = new Array<string>(3);
        sparse[0] = 'a';
        sparse[2] = 'c';
        return sparse;
      }
      if (req.op === 'spawn') {
        const p = ports[0];
        if (p)
          p.onmessage = (ev: MessageEvent) => {
            if ((ev.data as { op?: string }).op === 'kill') spawnKilled = true;
          };
        return { pid: 0, hasStdin: false, hasTerminal: false };
      }
      return undefined;
    });
    const sb = await SandboxContainer.boot('https://sandbox.example/sandbox.html', {
      previewOriginValidator: (u) => u.hostname.endsWith('.preview.example'),
    });
    try {
      for (const bad of [
        'javascript:parent.__x=1',
        'data:text/html,hi',
        'blob:https://a.preview.example/x',
        '//relative',
        'https://user:pw@a.preview.example/',
        'https://app.example/sensitive',
        'https://sandbox.example/__preview__/x/3000/',
        'https://evil.com/',
      ]) {
        previewReply = bad;
        await expect(sb.preview(3000)).rejects.toMatchObject({ code: 'EPROTO' });
      }
      previewReply = 'https://ok.preview.example/';
      await expect(sb.preview(3000)).resolves.toBe('https://ok.preview.example/');

      await expect(sb.resources()).rejects.toMatchObject({ code: 'EPROTO' });
      await expect(sb.readdir('/')).rejects.toMatchObject({ code: 'EPROTO' });
      await expect(sb.spawn('node', ['-e', '1'])).rejects.toMatchObject({ code: 'EPROTO' });
      await new Promise((r) => setTimeout(r, 20));
      expect(spawnKilled).toBe(true);
    } finally {
      await sb.dispose();
      h.dispose();
    }
  });

  it('ignores per-install cacheBackend when allowClientBootOptions is false and host backend omitted, and rejects bad host boot at install', async () => {
    const installCalls: unknown[] = [];
    const expectedInstallResult = {
      omitted: [{ path: 'node_modules/fsevents', reason: 'unsupported-platform' as const }],
    };
    vi.spyOn(BrowserContainer, 'boot').mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000002',
      install: async (opts: unknown) => {
        installCalls.push(opts);
        return expectedInstallResult;
      },
      teardown: async () => {},
    } as unknown as BrowserContainer);

    const listeners: Array<(ev: MessageEvent) => void> = [];
    const fw = {
      parent: {},
      addEventListener(_t: string, fn: (ev: MessageEvent) => void) {
        listeners.push(fn);
      },
      removeEventListener() {},
    };
    vi.stubGlobal('window', fw);
    vi.stubGlobal('location', { origin: 'https://sandbox.example' });

    expect(() =>
      installSandboxHost({
        allowedParentOrigins: ['https://app.example'],
        bootOptions: { packageCacheBackend: 'bogus' as never },
      }),
    ).toThrow(/Invalid sandbox host bootOptions/);

    const mutableOpts: Parameters<typeof installSandboxHost>[0] = {
      allowedParentOrigins: ['https://app.example'],
      allowClientBootOptions: false,
      bootOptions: {},
    };
    const handle = installSandboxHost(mutableOpts);
    // Post-install mutation must be ignored by snapshotting.
    mutableOpts.allowClientBootOptions = true;
    if (mutableOpts.bootOptions) mutableOpts.bootOptions.packageCacheBackend = 'opfs';

    const ch = new MessageChannel();
    const waitId = (id: number) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const h = (ev: MessageEvent) => {
          if ((ev.data as { id?: number }).id === id) {
            ch.port1.removeEventListener('message', h);
            resolve(ev.data as Record<string, unknown>);
          }
        };
        ch.port1.addEventListener('message', h);
      });
    try {
      ch.port1.start();
      const ready = waitId(0);
      for (const fn of listeners)
        fn({
          origin: 'https://app.example',
          source: fw.parent,
          ports: [ch.port2],
          data: {
            sandbox: SANDBOX_PROTOCOL_VERSION,
            version: VERSION,
            type: 'sandbox-connect',
            bootOptions: { packageCacheBackend: 'opfs' },
          },
        } as unknown as MessageEvent);
      expect((await ready).ok).toBe(true);
      const reply = waitId(1);
      ch.port1.postMessage({
        sandbox: SANDBOX_PROTOCOL_VERSION,
        version: VERSION,
        id: 1,
        op: 'install',
        options: { cwd: '/', cacheBackend: 'opfs' },
      });
      const installReply = await reply;
      expect(installReply.ok).toBe(true);
      expect(installReply.value).toEqual(expectedInstallResult);
      expect(installCalls).toEqual([{ cwd: '/', cacheBackend: 'indexeddb' }]);
    } finally {
      ch.port1.close();
      await handle.dispose();
    }
  });

  it('validates SandboxContainer.install() omitted result payload and rejects malformed replies', async () => {
    let installReply: unknown = {
      omitted: [
        { path: 'node_modules/fsevents', reason: 'unsupported-platform' },
        { path: 'node_modules/fsevents/node_modules/sub', reason: 'parent-omitted' },
        { path: 'node_modules/opt-a', reason: 'omit-optional' },
        { path: 'node_modules/opt-script', reason: 'install-script' },
      ],
    };
    const h = stubSandboxGlobals({}, (req) => {
      if (req.op === 'install') return installReply;
      return undefined;
    });
    const sb = await SandboxContainer.boot('https://sandbox.example/sandbox.html');
    try {
      await expect(sb.install({ cwd: '/app' })).resolves.toEqual(installReply);

      const sparse = new Array<{ path: string; reason: string }>(2);
      sparse[0] = { path: 'node_modules/a', reason: 'omit-optional' };

      for (const bad of [
        undefined,
        null,
        [],
        {},
        { omitted: 'not-an-array' },
        { omitted: sparse },
        { omitted: [null] },
        { omitted: [{ path: '', reason: 'omit-optional' }] },
        { omitted: [{ path: 'node_modules/a', reason: 'unknown-reason' }] },
      ]) {
        installReply = bad;
        await expect(sb.install({ cwd: '/app' })).rejects.toMatchObject({ code: 'EPROTO' });
      }
    } finally {
      await sb.dispose();
      h.dispose();
    }
  });
});
