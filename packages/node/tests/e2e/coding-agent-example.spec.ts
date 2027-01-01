import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';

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

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const exampleDistDir = path.join(repoRoot, 'examples', 'coding-agent-browser', 'dist');

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

async function startStaticServer(rootDir: string): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const rawPath = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      const rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
      const filename = path.resolve(rootDir, rel);
      if (!filename.startsWith(rootDir + path.sep) && filename !== rootDir) {
        res.writeHead(403).end();
        return;
      }
      const data = await readFile(filename);
      res.setHeader(
        'Content-Type',
        MIME_BY_EXT[path.extname(filename)] ?? 'application/octet-stream',
      );
      res.end(data);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral port for example static server');
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeIdleConnections?.();
        server.close(() => resolve());
      }),
  };
}

test('runs the built examples/coding-agent-browser closed loop (node + sandbox/node + driver + agent + checkpoint restore)', async ({
  page,
}) => {
  test.setTimeout(60_000);
  expect(
    existsSync(path.join(exampleDistDir, 'index.html')),
    'Build examples/coding-agent-browser before running this E2E test',
  ).toBe(true);

  const server = await startStaticServer(exampleDistDir);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await page.goto(`${server.url}/`);
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 25_000,
    });
    await expect(page.getByTestId('run-demo')).toBeEnabled();

    await page.getByTestId('run-demo').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 30_000,
    });

    await expect(page.getByTestId('answer')).toContainText('Open tasks: 1 / 2');
    await expect(page.getByTestId('capture-count')).toHaveText('2');
    await expect(page.getByTestId('file-code')).toContainText(
      'CASE WHEN done = 0 THEN 1 ELSE 0 END',
    );

    const previewFrame = page.frameLocator('[data-testid="preview-frame"]');
    await expect(previewFrame.locator('#summary')).toHaveText('Open tasks: 1 / 2', {
      timeout: 10_000,
    });

    const summary = await page.evaluate(() => {
      const app = (
        window as unknown as {
          __codingAgentApp?: {
            getLastTurn: () => {
              toolResults: Array<{ name: string; ok: boolean }>;
              checkpoints: Array<{ label?: string }>;
              captures: Array<{ mimeType: string; width: number; height: number; dataUrl: string }>;
            } | null;
          };
        }
      ).__codingAgentApp;
      const turn = app?.getLastTurn();
      if (!turn) return null;
      return {
        tools: turn.toolResults.map((r) => ({ name: r.name, ok: r.ok })),
        checkpointLabels: turn.checkpoints.map((c) => c.label ?? ''),
        captures: turn.captures.map((c) => ({
          mimeType: c.mimeType,
          width: c.width,
          height: c.height,
          hasPngPrefix: c.dataUrl.startsWith('data:image/png;base64,'),
        })),
      };
    });

    expect(summary).not.toBeNull();
    expect(summary?.tools).toEqual([
      { name: 'bash', ok: false },
      { name: 'ui_observe', ok: true },
      { name: 'ui_act', ok: true },
      { name: 'ui_capture', ok: true },
      { name: 'read', ok: true },
      { name: 'edit', ok: true },
      { name: 'bash', ok: true },
      { name: 'restart_preview', ok: true },
      { name: 'ui_observe', ok: true },
      { name: 'ui_act', ok: true },
      { name: 'ui_capture', ok: true },
    ]);
    expect(summary?.checkpointLabels).toContain('before-edit');
    expect(summary?.captures).toHaveLength(2);
    for (const cap of summary?.captures ?? []) {
      expect(cap.mimeType).toBe('image/png');
      expect(cap.width).toBeGreaterThan(0);
      expect(cap.height).toBeGreaterThan(0);
      expect(cap.hasPngPrefix).toBe(true);
    }

    // Restore pre-edit checkpoint and confirm both code and live preview roll back cleanly.
    await page.getByTestId('restore-cp').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 20_000,
    });
    await expect(page.getByTestId('file-code')).toContainText('SET done = 0 WHERE id = ?');
    await expect(previewFrame.locator('#summary')).toHaveText('Open tasks: 2 / 2', {
      timeout: 10_000,
    });

    await page.evaluate(async () => {
      const app = (
        window as unknown as {
          __codingAgentApp?: {
            getController: () => { dispose: () => Promise<void> } | null;
          };
        }
      ).__codingAgentApp;
      await app?.getController()?.dispose();
    });

    expect(pageErrors).toEqual([]);
  } finally {
    await server.close();
  }
});

async function startThreeOriginServers(appDistDir: string, nodeDistDir: string) {
  const previewRoot = path.join(nodeDistDir, 'preview-origin');
  const previewFiles: Record<string, [string, string, number]> = {
    '/__inbrowser_preview_sw.js': [
      '__inbrowser_preview_sw.js',
      'text/javascript; charset=utf-8',
      200,
    ],
    '/__inbrowser__/bridge.html': ['__inbrowser__/bridge.html', 'text/html; charset=utf-8', 200],
  };

  const appServer = await startStaticServer(appDistDir);

  const previewServer = http.createServer(async (req, res) => {
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const [file, type, status] = previewFiles[pathname] ?? [
      '__inbrowser__/unavailable.html',
      'text/html; charset=utf-8',
      503,
    ];
    try {
      const data = await readFile(path.join(previewRoot, file));
      res.writeHead(status, { 'Content-Type': type }).end(data);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  await new Promise<void>((resolve, reject) => {
    previewServer.once('error', reject);
    previewServer.listen(0, '127.0.0.1', () => resolve());
  });
  const previewAddr = previewServer.address();
  if (!previewAddr || typeof previewAddr === 'string') {
    await appServer.close();
    throw new Error('Failed to bind preview port');
  }

  const sandboxServer = http.createServer(async (req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    if (pathname === '/sandbox.html') {
      const html = `<!doctype html>
<meta charset="utf-8" />
<script type="module">
  import { installSandboxHost } from '/runtime.js';
  installSandboxHost({
    allowedParentOrigins: ${JSON.stringify([appServer.url])},
    bootOptions: {
      preview: {
        origin: 'http://{container}-{port}.localhost:${previewAddr.port}',
        embedderPolicy: 'require-corp',
      },
    },
  });
</script>
`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    if (
      pathname === '/kernel.js' ||
      pathname === '/process.js' ||
      pathname === '/sync-wait-worker.js'
    ) {
      res.setHeader(
        'Content-Security-Policy',
        "worker-src 'self' blob:; object-src 'none'; base-uri 'none'",
      );
    }
    const rel = pathname.replace(/^\/+/, '');
    const filename = path.resolve(nodeDistDir, rel);
    if (!filename.startsWith(nodeDistDir + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const data = await readFile(filename);
      res.setHeader(
        'Content-Type',
        MIME_BY_EXT[path.extname(filename)] ?? 'application/octet-stream',
      );
      res.end(data);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  await new Promise<void>((resolve, reject) => {
    sandboxServer.once('error', reject);
    sandboxServer.listen(0, '127.0.0.1', () => resolve());
  });
  const sandboxAddr = sandboxServer.address();
  if (!sandboxAddr || typeof sandboxAddr === 'string') {
    previewServer.close();
    await appServer.close();
    throw new Error('Failed to bind sandbox port');
  }

  const closeServer = (srv: http.Server) =>
    new Promise<void>((resolve) => {
      srv.closeIdleConnections?.();
      srv.close(() => resolve());
    });

  return {
    appOrigin: appServer.url,
    sandboxOrigin: `http://sandbox.localhost:${sandboxAddr.port}`,
    sandboxUrl: `http://sandbox.localhost:${sandboxAddr.port}/sandbox.html`,
    previewPort: previewAddr.port,
    close: async () => {
      await Promise.all([
        appServer.close(),
        closeServer(previewServer),
        closeServer(sandboxServer),
      ]);
    },
  };
}

test('runs examples/coding-agent-browser across 3 mutually cross-origin tiers with preview DOM/storage isolation', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const nodeDistDir = path.join(repoRoot, 'packages', 'node', 'dist');
  expect(existsSync(path.join(exampleDistDir, 'index.html'))).toBe(true);
  expect(existsSync(path.join(nodeDistDir, 'runtime.js'))).toBe(true);

  const env = await startThreeOriginServers(exampleDistDir, nodeDistDir);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await page.goto(`${env.appOrigin}/?sandbox=${encodeURIComponent(env.sandboxUrl)}`);
    await page.evaluate(() => {
      localStorage.setItem('host-secret', 'top-secret');
      document.cookie = 'host_cookie=top_secret; path=/';
    });
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 25_000,
    });
    await expect(page.getByTestId('isolation-mode')).toHaveText('3-origin sandbox');
    await expect(page.getByTestId('preview-frame')).toHaveAttribute(
      'sandbox',
      'allow-scripts allow-same-origin allow-forms',
    );

    const previewUrlText = (await page.getByTestId('preview-url').textContent()) ?? '';
    const previewOrigin = new URL(previewUrlText).origin;
    expect(previewOrigin).not.toBe(env.appOrigin);
    expect(previewOrigin).not.toBe(env.sandboxOrigin);
    expect(env.sandboxOrigin).not.toBe(env.appOrigin);
    expect(previewOrigin.endsWith(`.localhost:${env.previewPort}`)).toBe(true);

    // Run full 11-tool-call loop across the 3 origins.
    await page.getByTestId('run-demo').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('answer')).toContainText('Open tasks: 1 / 2');
    await expect(page.getByTestId('capture-count')).toHaveText('2');

    const previewFrame = page.frameLocator('[data-testid="preview-frame"]');
    await expect(previewFrame.locator('#summary')).toHaveText('Open tasks: 1 / 2', {
      timeout: 10_000,
    });

    // Verify preview frame cannot read parent DOM, storage, or cookies.
    const latestPreviewUrl = (await page.getByTestId('preview-url').textContent()) ?? '';
    const latestPreviewOrigin = new URL(latestPreviewUrl).origin;
    expect(latestPreviewOrigin).not.toBe(env.appOrigin);
    expect(latestPreviewOrigin).not.toBe(env.sandboxOrigin);
    const rawPreviewFrame = page.frames().find((f) => f.url().startsWith(latestPreviewOrigin));
    expect(rawPreviewFrame).toBeDefined();
    const probe = await rawPreviewFrame!.evaluate(() => {
      const check = (fn: () => unknown) => {
        try {
          fn();
          return 'LEAKED';
        } catch (err) {
          return err instanceof Error ? err.name : 'THREW';
        }
      };
      return {
        parentDoc: check(() => window.parent.document.title),
        parentStorage: check(() => window.parent.localStorage.getItem('host-secret')),
        parentLocation: check(() => window.parent.location.href),
        ownHostSecret: localStorage.getItem('host-secret'),
        ownCookies: document.cookie,
      };
    });
    expect(probe.parentDoc).toBe('SecurityError');
    expect(probe.parentStorage).toBe('SecurityError');
    expect(probe.parentLocation).toBe('SecurityError');
    expect(probe.ownHostSecret).toBeNull();
    expect(probe.ownCookies).not.toContain('host_cookie');

    // Checkpoint restore also works cleanly across SandboxContainer.
    await page.getByTestId('restore-cp').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 20_000,
    });
    await expect(page.getByTestId('file-code')).toContainText('SET done = 0');
    await expect(previewFrame.locator('#summary')).toHaveText('Open tasks: 2 / 2', {
      timeout: 10_000,
    });
    expect(pageErrors).toEqual([]);
  } finally {
    await env.close();
  }
});

test('runs mocked-wire BYOK Gemini (with ?npm=1 package_install + multimodal ui_capture + 400 error) and OpenRouter (multimodal + 500 error)', async ({
  context,
  page,
}) => {
  test.setTimeout(60_000);
  expect(
    existsSync(path.join(exampleDistDir, 'index.html')),
    'Build examples/coding-agent-browser before running this E2E test',
  ).toBe(true);

  const demoTgz = gzipSync(
    buildTar({
      'package/package.json': JSON.stringify({
        name: 'demo-hi',
        version: '1.0.0',
        main: 'index.js',
      }),
      'package/index.js': 'module.exports = (name) => "hi " + name;\n',
    }),
  );
  const demoIntegrity = `sha512-${createHash('sha512').update(demoTgz).digest('base64')}`;

  await context.route('https://registry.npmjs.org/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/demo-hi') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          name: 'demo-hi',
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: 'demo-hi',
              version: '1.0.0',
              dist: {
                tarball: 'https://registry.npmjs.org/demo-hi/-/demo-hi-1.0.0.tgz',
                integrity: demoIntegrity,
              },
            },
          },
        }),
      });
      return;
    }
    if (pathname === '/demo-hi/-/demo-hi-1.0.0.tgz') {
      await route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        body: demoTgz,
      });
      return;
    }
    await route.fulfill({ status: 404, body: 'not found' });
  });

  const geminiBodies: Array<Record<string, unknown>> = [];
  let geminiMode: 'success' | 'error' = 'success';
  await context.route('https://generativelanguage.googleapis.com/**', async (route) => {
    const raw = route.request().postData() ?? '{}';
    geminiBodies.push(JSON.parse(raw) as Record<string, unknown>);
    if (geminiMode === 'error') {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'INVALID_ARGUMENT: simulated key error' } }),
      });
      return;
    }
    const body =
      geminiBodies.length === 1
        ? `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { functionCall: { name: 'package_install', args: { name: 'demo-hi' } } },
                    {
                      functionCall: {
                        name: 'ui_capture',
                        args: { mode: 'screenshot', format: 'png' },
                      },
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 8 },
          })}\n\n`
        : `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Installed demo-hi and verified screenshot.' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 7 },
          })}\n\n`;
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body,
    });
  });

  const openrouterBodies: Array<Record<string, unknown>> = [];
  let openrouterMode: 'success' | 'error' = 'success';
  await context.route('https://openrouter.ai/api/v1/chat/completions', async (route) => {
    const raw = route.request().postData() ?? '{}';
    openrouterBodies.push(JSON.parse(raw) as Record<string, unknown>);
    if (openrouterMode === 'error') {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'simulated upstream outage' } }),
      });
      return;
    }
    const body =
      openrouterBodies.length === 1
        ? [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'or_cap_1',
                        type: 'function',
                        function: {
                          name: 'ui_capture',
                          arguments: '{"mode":"screenshot","format":"png"}',
                        },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 6 },
            })}`,
            'data: [DONE]',
          ].join('\n\n') + '\n\n'
        : [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: { content: 'OpenRouter saw the screenshot.' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 35, completion_tokens: 5 },
            })}`,
            'data: [DONE]',
          ].join('\n\n') + '\n\n';
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body,
    });
  });

  const server = await startStaticServer(exampleDistDir);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await page.goto(`${server.url}/?npm=1`);
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 25_000,
    });

    // 1. Gemini success: package_install + multimodal ui_capture screenshot.
    await page.locator('#provider').selectOption('gemini');
    await page.locator('#api-key').fill('fake-gemini-key');
    await page.locator('#prompt').fill('Install demo-hi and capture a screenshot.');
    await page.locator('#run-prompt').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 25_000,
    });
    await expect(page.getByTestId('answer')).toHaveText(
      'Installed demo-hi and verified screenshot.',
    );
    await expect(page.getByTestId('capture-count')).toHaveText('1');

    expect(geminiBodies).toHaveLength(2);
    const firstGeminiDecls = (
      geminiBodies[0]!.tools as Array<{
        functionDeclarations: Array<{
          name: string;
          parameters: {
            properties?: {
              steps?: {
                items?: {
                  properties?: {
                    value?: { anyOf?: unknown[] };
                  };
                };
              };
            };
          };
        }>;
      }>
    )[0]!.functionDeclarations;
    expect(firstGeminiDecls.map((d) => d.name)).toContain('package_install');
    const uiActDecl = firstGeminiDecls.find((d) => d.name === 'ui_act');
    expect(uiActDecl?.parameters.properties?.steps?.items?.properties?.value?.anyOf).toEqual([
      { type: 'string' },
      { type: 'number' },
      { type: 'array', items: { type: 'string' } },
    ]);

    const secondGeminiJson = JSON.stringify(geminiBodies[1]);
    expect(secondGeminiJson).not.toContain('"0":137');
    const geminiContents = geminiBodies[1]!.contents as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    const geminiToolTurn = geminiContents[2]!;
    expect(geminiToolTurn.role).toBe('user');
    expect(
      geminiToolTurn.parts.some(
        (p) =>
          p.inlineData !== undefined &&
          (p.inlineData as { mimeType?: string }).mimeType === 'image/png',
      ),
    ).toBe(true);

    const installedPkg = await page.evaluate(async () => {
      const app = (
        window as unknown as {
          __codingAgentApp?: {
            getController: () => {
              sandbox: {
                fs: { promises: { readFile: (p: string, enc: string) => Promise<string> } };
              };
            } | null;
          };
        }
      ).__codingAgentApp;
      return app
        ?.getController()
        ?.sandbox.fs.promises.readFile('/app/node_modules/demo-hi/package.json', 'utf8');
    });
    expect(JSON.parse(installedPkg ?? '{}')).toMatchObject({ name: 'demo-hi', version: '1.0.0' });

    // 2. Gemini error path: HTTP 400 stays in error state and records timeline error.
    geminiMode = 'error';
    await page.locator('#prompt').fill('Trigger error');
    await page.locator('#run-prompt').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'error', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('answer')).toContainText('INVALID_ARGUMENT: simulated key error');
    await expect(page.getByTestId('timeline').locator('li[data-ok="false"]').last()).toContainText(
      '[agent:error]',
    );

    // 3. OpenRouter success: multimodal ui_capture screenshot as follow-up user image_url.
    await page.locator('#provider').selectOption('openrouter');
    await page.locator('#api-key').fill('fake-openrouter-key');
    await page.locator('#prompt').fill('Capture with OpenRouter');
    await page.locator('#run-prompt').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'ready', {
      timeout: 20_000,
    });
    await expect(page.getByTestId('answer')).toHaveText('OpenRouter saw the screenshot.');

    expect(openrouterBodies).toHaveLength(2);
    const secondOrJson = JSON.stringify(openrouterBodies[1]);
    expect(secondOrJson).not.toContain('"0":137');
    const orMessages = openrouterBodies[1]!.messages as Array<{ role: string; content: unknown }>;
    expect(orMessages[3]?.role).toBe('tool');
    expect(typeof orMessages[3]?.content).toBe('string');
    expect(orMessages[4]?.role).toBe('user');
    const orUserParts = orMessages[4]?.content as Array<{
      type: string;
      image_url?: { url: string };
    }>;
    expect(
      orUserParts.some(
        (p) =>
          p.type === 'image_url' && p.image_url?.url.startsWith('data:image/png;base64,') === true,
      ),
    ).toBe(true);

    // 4. OpenRouter error path: HTTP 500 stays in error state and records timeline error.
    openrouterMode = 'error';
    await page.locator('#prompt').fill('Trigger OpenRouter error');
    await page.locator('#run-prompt').click();
    await expect(page.getByTestId('status')).toHaveAttribute('data-state', 'error', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('answer')).toContainText('simulated upstream outage');
    await expect(page.getByTestId('timeline').locator('li[data-ok="false"]').last()).toContainText(
      '[agent:error]',
    );

    await page.evaluate(async () => {
      const app = (
        window as unknown as {
          __codingAgentApp?: {
            getController: () => { dispose: () => Promise<void> } | null;
          };
        }
      ).__codingAgentApp;
      await app?.getController()?.dispose();
    });

    expect(pageErrors).toEqual([]);
  } finally {
    await server.close();
  }
});
