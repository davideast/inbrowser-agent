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
