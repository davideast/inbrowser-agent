import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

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
    if (pathname === '/kernel.js' || pathname === '/process.js') {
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
