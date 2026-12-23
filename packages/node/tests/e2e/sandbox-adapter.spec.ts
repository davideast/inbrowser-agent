import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

function buildTar(entries: Record<string, string>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const [name, content] of Object.entries(entries)) {
    const data = enc.encode(content);
    const header = new Uint8Array(512);
    header.set(enc.encode(name), 0);
    header.set(enc.encode('0000644\0'), 100);
    header.set(enc.encode('0000000\0'), 108);
    header.set(enc.encode('0000000\0'), 116);
    header.set(enc.encode(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
    header.set(enc.encode(`${(1700000000).toString(8).padStart(11, '0')}\0`), 136);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.set(enc.encode('ustar\0'), 257);
    header.set(enc.encode('00'), 263);
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    header.set(enc.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
    blocks.push(header);
    const padded = Math.ceil(data.length / 512) * 512;
    const body = new Uint8Array(padded);
    body.set(data, 0);
    blocks.push(body);
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((acc, b) => acc + b.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.length;
  }
  return out;
}

test('drives createAgentSession + @inbrowser/sandbox/node over BrowserContainer (edit, test, checkpoint/restore, preview_port)', async ({
  page,
}) => {
  await page.goto('/agent-sandbox-e2e.html');

  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const sandboxRootUrl = '/__pkg__/sandbox/index.js';
    const sandboxUrl = '/__pkg__/sandbox/node.js';
    const agentUrl = '/__pkg__/agent/index.js';
    const agentSandboxUrl = '/__pkg__/agent/sandbox/index.js';

    const [
      { BrowserContainer },
      { standardSandboxTools },
      { createNodeSandbox },
      agentMod,
      agentSandboxMod,
    ] = await Promise.all([
      import(runtimeUrl) as Promise<typeof RuntimeModule>,
      import(sandboxRootUrl),
      import(sandboxUrl),
      import(agentUrl),
      import(agentSandboxUrl),
    ]);

    const container = await BrowserContainer.boot();
    // Write a marker outside sandbox cwd to verify scoped checkpoint restore leaves it untouched.
    await container.fs.mkdir('/tmp', { recursive: true });
    await container.fs.writeFile('/tmp/keep.txt', 'outside-sandbox-ok');

    const sandbox = await createNodeSandbox({ container, cwd: '/app' });
    const eventTypes: string[] = [];
    const portEvents: Array<{ port: number; url?: string }> = [];
    sandbox.on((event: { type: string; port?: { port: number; url?: string } }) => {
      eventTypes.push(event.type);
      if (event.type === 'port' && event.port) {
        portEvents.push({ port: event.port.port, url: event.port.url });
      }
    });

    const sandboxTools = agentSandboxMod.createSandboxAgentTools(sandbox);
    const exposedToolNames = sandboxTools.list().map((tool: { name: string }) => tool.name);
    const defaultCapabilitiesPackages = sandbox.capabilities.packages;
    const defaultHasPackagesService = sandbox.services.packages !== undefined;
    const registry = agentMod.createToolRegistry();
    for (const tool of sandboxTools.list()) {
      registry.register(tool);
    }

    // Deterministic scripted ModelClient driving real agent-session tool calls.
    type ScriptStep = Array<{ id: string; name: string; args: Record<string, unknown> }> | string;
    const script: ScriptStep[] = [
      // Turn 1: scaffold math module, node:test suite, and HTTP preview server.
      [
        {
          id: 'c1',
          name: 'write',
          args: {
            path: 'math.mjs',
            content: 'export function add(a, b) { return a + b; }\n',
          },
        },
        {
          id: 'c2',
          name: 'write',
          args: {
            path: 'math.test.mjs',
            content: [
              "import test from 'node:test';",
              "import assert from 'node:assert/strict';",
              "import { add } from './math.mjs';",
              "test('adds two numbers', () => { assert.equal(add(2, 3), 5); });",
              '',
            ].join('\n'),
          },
        },
        {
          id: 'c3',
          name: 'write',
          args: {
            path: 'server.mjs',
            content: [
              "import http from 'node:http';",
              "import { add } from './math.mjs';",
              'const server = http.createServer((_req, res) => {',
              "  res.writeHead(200, { 'content-type': 'application/json' });",
              '  res.end(JSON.stringify({ answer: add(2, 3) }));',
              '});',
              "server.listen(3210, '127.0.0.1', () => console.log('LISTENING'));",
              '',
            ].join('\n'),
          },
        },
      ],
      'scaffolded',
      // Turn 2: introduce a bug and verify node --test fails.
      [
        {
          id: 'c4',
          name: 'edit',
          args: {
            path: 'math.mjs',
            oldText: 'a + b',
            newText: 'a - b',
          },
        },
      ],
      [
        {
          id: 'c5',
          name: 'bash',
          args: { command: 'node --test math.test.mjs' },
        },
      ],
      'verified-failure',
      // Turn 3 (after checkpoint restore): run passing tests and expose live server port.
      [
        {
          id: 'c6',
          name: 'bash',
          args: { command: 'node --test math.test.mjs' },
        },
      ],
      [
        {
          id: 'c7',
          name: 'preview_port',
          args: { port: 3210 },
        },
      ],
      'preview-ready',
    ];

    let stepIndex = 0;
    const scriptedClient = {
      id: 'scripted:test',
      supportsTools: true,
      async *chat() {
        const next = script[stepIndex++];
        if (Array.isArray(next)) {
          for (const call of next) {
            yield { kind: 'tool_call', id: call.id, name: call.name, args: call.args };
          }
          return;
        }
        yield { kind: 'text', text: typeof next === 'string' ? next : 'done' };
      },
    };

    const session = agentMod.createAgentSession({
      strategy: agentMod.createReactLoopStrategy(),
      llm: scriptedClient,
      tools: agentMod.createDispatch(registry),
      toolList: registry.list(),
      toolContext: () => ({ signal: new AbortController().signal }),
      systemPromptBuilder: () => 'test agent',
      metrics: agentMod.createMetricsCollector(),
      history: [],
    });

    async function runTurn(prompt: string) {
      const namesByCallId = new Map<string, string>();
      const toolResults: Array<{ name: string; ok: boolean; data?: unknown }> = [];
      let text = '';
      for await (const ev of session.submit(prompt, new AbortController().signal)) {
        if (ev.kind === 'text') text += ev.chunk;
        if (ev.kind === 'tool_started') {
          namesByCallId.set(ev.callId, ev.name);
        }
        if (ev.kind === 'tool_finished') {
          toolResults.push({
            name: namesByCallId.get(ev.callId) ?? ev.callId,
            ok: ev.result.ok,
            data: ev.result.data,
          });
        }
      }
      return { text, toolResults };
    }

    try {
      const turn1 = await runTurn('scaffold app');
      const cp = await sandbox.checkpoints.create({ label: 'passing-v1', reason: 'after-turn' });

      const turn2 = await runTurn('break math and run tests');
      const failedBash = turn2.toolResults.find((r) => r.name === 'bash');

      await sandbox.checkpoints.restore(cp.id);
      const restoredMath = await sandbox.fs.promises.readFile('math.mjs', 'utf8');
      const outsideKept = await container.fs.readFile('/tmp/keep.txt', 'utf8');

      // Start the guest HTTP server in the background and wait for it to listen.
      const serverProc = await sandbox.spawn('node', ['server.mjs']);
      const deadline = Date.now() + 8000;
      while (!serverProc.stdoutText.includes('LISTENING') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      const turn3 = await runTurn('verify tests and expose preview');
      const passingBash = turn3.toolResults.find((r) => r.name === 'bash');
      const previewResult = turn3.toolResults.find((r) => r.name === 'preview_port');

      const previewUrl = portEvents[0]?.url;
      if (!previewUrl) throw new Error('Expected port event with preview URL');
      const resp = await fetch(previewUrl);
      const body = await resp.json();

      // Verify checkpoint restore works cleanly even while the preview server is running (EBUSY fallback).
      await sandbox.tools.run('edit', { path: 'math.mjs', oldText: 'a + b', newText: 'a * b' });
      await sandbox.checkpoints.restore(cp.id);
      const liveRestoredMath = await sandbox.fs.promises.readFile('math.mjs', 'utf8');
      const respAfterRestore = await fetch(previewUrl);

      // Verify package_install fails cleanly on a lockfile-less BrowserContainer even when
      // standardSandboxTools() is explicitly passed without a configured services.packages resolver.
      const standardSandbox = await createNodeSandbox({
        container,
        cwd: '/app',
        watch: false,
        tools: standardSandboxTools(),
      });
      const pkgInstallWithoutService = await standardSandbox.tools.run('package_install', {
        name: 'zod',
        version: '^3.0.0',
      });
      let locklessInstallErrorCode = '';
      try {
        await standardSandbox.install();
      } catch (err) {
        locklessInstallErrorCode =
          (err as { code?: string; message?: string })?.code ??
          (err instanceof Error ? err.message : String(err));
      }
      standardSandbox.destroy();

      sandbox.destroy();
      const serverExit = await Promise.race([
        serverProc.exit,
        new Promise<number>((r) => setTimeout(() => r(-1), 4000)),
      ]);

      return {
        exposedToolNames,
        defaultCapabilitiesPackages,
        defaultHasPackagesService,
        pkgInstallWithoutService,
        locklessInstallErrorCode,
        turn1Text: turn1.text,
        failedBashOk: failedBash?.ok ?? null,
        restoredMath,
        liveRestoredMath,
        outsideKept,
        passingBashOk: passingBash?.ok ?? null,
        previewToolOk: previewResult?.ok ?? null,
        portEvents,
        httpStatus: resp.status,
        httpBody: body,
        httpStatusAfterLiveRestore: respAfterRestore.status,
        serverExit,
        eventTypes: Array.from(new Set(eventTypes)),
      };
    } finally {
      sandbox.destroy();
      await container.teardown();
    }
  });

  expect(result.defaultCapabilitiesPackages).toBe(false);
  expect(result.defaultHasPackagesService).toBe(false);
  expect(result.exposedToolNames).not.toContain('package_install');
  expect(result.exposedToolNames).not.toContain('git_status');
  expect(result.exposedToolNames).toContain('preview_port');
  expect(result.pkgInstallWithoutService.ok).toBe(false);
  expect(result.pkgInstallWithoutService.summary).toContain('packages service is not available');
  expect(result.locklessInstallErrorCode).toContain('ENOENT');
  expect(result.turn1Text).toBe('scaffolded');
  expect(result.failedBashOk).toBe(false);
  expect(result.restoredMath).toContain('a + b');
  expect(result.liveRestoredMath).toContain('a + b');
  expect(result.outsideKept).toBe('outside-sandbox-ok');
  expect(result.passingBashOk).toBe(true);
  expect(result.previewToolOk).toBe(true);
  expect(result.portEvents).toHaveLength(1);
  expect(result.portEvents[0]?.port).toBe(3210);
  expect(result.httpStatus).toBe(200);
  expect(result.httpBody).toEqual({ answer: 5 });
  expect(result.httpStatusAfterLiveRestore).toBe(200);
  expect(result.serverExit).not.toBe(-1);
  for (const expectedEvent of [
    'tool:start',
    'file',
    'tool:finish',
    'run:start',
    'run:finish',
    'checkpoint:create',
    'checkpoint:restore',
    'port',
    'destroyed',
  ]) {
    expect(result.eventTypes).toContain(expectedEvent);
  }
});

test('adapts 3-origin SandboxContainer into @inbrowser/sandbox/node with checkpoints and cross-origin preview ports', async ({
  page,
}) => {
  const hostPort = Number(process.env.PORT || '4173');
  const previewPort = Number(process.env.PREVIEW_PORT || String(hostPort + 1));
  const sandboxPort = Number(process.env.SANDBOX_PORT || String(hostPort + 2));
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;

  await page.goto('/agent-sandbox-e2e.html');

  const result = await page.evaluate(
    async ({ sbOrigin, previewPort }) => {
      const runtimeUrl = '/runtime.js';
      const sandboxUrl = '/__pkg__/sandbox/node.js';
      const [{ SandboxContainer }, { createNodeSandbox }] = await Promise.all([
        import(runtimeUrl) as Promise<typeof RuntimeModule>,
        import(sandboxUrl),
      ]);

      const container = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
      const sandbox = await createNodeSandbox({ container, cwd: '/app' });
      const ports: Array<{ port: number; url?: string; host?: string }> = [];
      sandbox.on((ev: { type: string; port?: { port: number; url?: string; host?: string } }) => {
        if (ev.type === 'port' && ev.port) ports.push(ev.port);
      });

      try {
        await sandbox.tools.run('write', {
          path: 'srv.mjs',
          content: [
            "import http from 'node:http';",
            "const msg = 'sandbox-node-ok';",
            'const s = http.createServer((_q, r) => {',
            "  r.writeHead(200, { 'content-type': 'text/plain' });",
            '  r.end(msg);',
            '});',
            "s.listen(4321, '127.0.0.1', () => console.log('READY'));",
            '',
          ].join('\n'),
        });
        const cp = await sandbox.checkpoints.create('v1');
        await sandbox.tools.run('edit', {
          path: 'srv.mjs',
          oldText: 'sandbox-node-ok',
          newText: 'broken',
        });
        await sandbox.checkpoints.restore(cp.id);

        const bashCheck = await sandbox.tools.run('bash', {
          command: 'node -e "console.log(\'hi-sandbox\')"',
        });

        const serverProc = await sandbox.spawn('node', ['srv.mjs']);
        const deadline = Date.now() + 8000;
        while (!serverProc.stdoutText.includes('READY') && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }

        const exposed = await sandbox.tools.run('preview_port', { port: 4321 });
        const previewHost = ports[0]?.host ?? '';
        const previewUrl = ports[0]?.url ?? '';
        const restoredSrc = await sandbox.fs.promises.readFile('srv.mjs', 'utf8');

        return {
          bashOk: bashCheck.ok,
          bashStdout: (bashCheck.data as { stdout: string }).stdout.trim(),
          restoredSrc,
          exposedOk: exposed.ok,
          previewUrl,
          previewHost,
          expectedPortSuffix: `.localhost:${previewPort}`,
        };
      } finally {
        sandbox.destroy();
        await container.dispose();
      }
    },
    { sbOrigin, previewPort },
  );

  expect(result.bashOk).toBe(true);
  expect(result.bashStdout).toBe('hi-sandbox');
  expect(result.restoredSrc).toContain('sandbox-node-ok');
  expect(result.exposedOk).toBe(true);
  expect(result.previewUrl).toMatch(/^http:\/\/.+\.localhost:\d+\/?$/);
  expect(result.previewHost.endsWith(result.expectedPortSuffix)).toBe(true);
});

test('installs npm packages by name on lockfile-less /app, imports in guest Node, and rolls back on SHA-512 failure', async ({
  page,
}) => {
  const prefixTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({
        name: 'demo-prefix',
        version: '1.0.0',
        type: 'module',
        exports: './index.js',
      }),
      'package/index.js': 'export const PREFIX = "HI:";\n',
    }),
  );
  const greeterTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({
        name: 'demo-greeter',
        version: '1.2.0',
        type: 'module',
        exports: './index.js',
        dependencies: { 'demo-prefix': '^1.0.0' },
      }),
      'package/index.js':
        'import { PREFIX } from "demo-prefix";\nexport function greet(name) { return PREFIX + name; }\n',
    }),
  );
  const tamperedRealTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({ name: 'tampered-pkg', version: '1.0.0' }),
      'package/index.js': 'module.exports = "clean";\n',
    }),
  );
  const tamperedBadTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({ name: 'tampered-pkg', version: '1.0.0' }),
      'package/index.js': 'module.exports = "tampered";\n',
    }),
  );
  const sri = (bytes: Uint8Array) =>
    `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

  const packuments: Record<string, unknown> = {
    'demo-prefix': {
      name: 'demo-prefix',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: 'demo-prefix',
          version: '1.0.0',
          dist: {
            tarball: 'https://registry.npmjs.org/demo-prefix/-/demo-prefix-1.0.0.tgz',
            integrity: sri(prefixTgz),
          },
        },
      },
    },
    'demo-greeter': {
      name: 'demo-greeter',
      'dist-tags': { latest: '1.2.0' },
      versions: {
        '1.2.0': {
          name: 'demo-greeter',
          version: '1.2.0',
          dependencies: { 'demo-prefix': '^1.0.0' },
          dist: {
            tarball: 'https://registry.npmjs.org/demo-greeter/-/demo-greeter-1.2.0.tgz',
            integrity: sri(greeterTgz),
          },
        },
      },
    },
    'tampered-pkg': {
      name: 'tampered-pkg',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: 'tampered-pkg',
          version: '1.0.0',
          dist: {
            tarball: 'https://registry.npmjs.org/tampered-pkg/-/tampered-pkg-1.0.0.tgz',
            integrity: sri(tamperedRealTgz),
          },
        },
      },
    },
  };
  const tarballs: Record<string, Buffer> = {
    '/demo-prefix/-/demo-prefix-1.0.0.tgz': prefixTgz,
    '/demo-greeter/-/demo-greeter-1.2.0.tgz': greeterTgz,
    '/tampered-pkg/-/tampered-pkg-1.0.0.tgz': tamperedBadTgz,
  };

  await page.route('https://registry.npmjs.org/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (tarballs[pathname]) {
      await route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        body: tarballs[pathname],
      });
      return;
    }
    const name = decodeURIComponent(pathname.slice(1));
    if (packuments[name]) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(packuments[name]),
      });
      return;
    }
    await route.fulfill({ status: 404, body: 'Not Found' });
  });

  await page.goto('/agent-sandbox-e2e.html');

  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const sandboxUrl = '/__pkg__/sandbox/node.js';
    const [{ BrowserContainer }, { createNodeSandbox, createNpmPackageService }] =
      await Promise.all([import(runtimeUrl) as Promise<typeof RuntimeModule>, import(sandboxUrl)]);

    const container = await BrowserContainer.boot();
    const packages = createNpmPackageService({ container, cwd: '/app' });
    const sandbox = await createNodeSandbox({
      container,
      cwd: '/app',
      services: { packages },
    });

    try {
      const okInstall = await sandbox.tools.run('package_install', { name: 'demo-greeter' });
      const pkgAfterOk = await sandbox.fs.promises.readFile('package.json', 'utf8');
      const lockAfterOk = await sandbox.fs.promises.readFile('package-lock.json', 'utf8');
      const guestRun = await sandbox.tools.run('bash', {
        command: "node -e \"import('demo-greeter').then(m => console.log(m.greet('world')))\"",
      });

      const badInstall = await sandbox.tools.run('package_install', { name: 'tampered-pkg' });
      const pkgAfterFail = await sandbox.fs.promises.readFile('package.json', 'utf8');
      const lockAfterFail = await sandbox.fs.promises.readFile('package-lock.json', 'utf8');
      let tamperedDirExists = true;
      try {
        await sandbox.fs.promises.stat('node_modules/tampered-pkg');
      } catch {
        tamperedDirExists = false;
      }

      return {
        capabilitiesPackages: sandbox.capabilities.packages,
        okInstall,
        pkgAfterOk,
        lockAfterOk,
        guestRunOk: guestRun.ok,
        guestStdout: (guestRun.data as { stdout: string }).stdout.trim(),
        badInstallOk: badInstall.ok,
        badInstallSummary: badInstall.summary,
        pkgRolledBack: pkgAfterFail === pkgAfterOk,
        lockRolledBack: lockAfterFail === lockAfterOk,
        tamperedDirExists,
      };
    } finally {
      sandbox.destroy();
      await container.teardown();
    }
  });

  expect(result.capabilitiesPackages).toBe(true);
  expect(result.okInstall.ok).toBe(true);
  expect(JSON.parse(result.pkgAfterOk).dependencies).toEqual({ 'demo-greeter': '^1.2.0' });
  expect(JSON.parse(result.lockAfterOk).lockfileVersion).toBe(3);
  expect(result.guestRunOk).toBe(true);
  expect(result.guestStdout).toBe('HI:world');
  expect(result.badInstallOk).toBe(false);
  expect(result.badInstallSummary).toMatch(/integrity|SHA-512|hash|digest/i);
  expect(result.pkgRolledBack).toBe(true);
  expect(result.lockRolledBack).toBe(true);
  expect(result.tamperedDirExists).toBe(false);
});
