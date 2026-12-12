import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('boot/preview/unpreview/teardown and sandbox boot/dispose do not leak workers, idb, or frames', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const hostPort = Number(process.env.PORT || '4173');
  const previewPort = Number(process.env.PREVIEW_PORT || String(hostPort + 1));
  const sandboxPort = Number(process.env.SANDBOX_PORT || String(hostPort + 2));
  const originTemplate = `http://{container}-{port}.localhost:${previewPort}`;
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('/');
  const result = await page.evaluate(
    async ({ originTemplate, sbOrigin }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer, SandboxContainer } = (await import(
        runtimeUrl
      )) as typeof RuntimeModule;

      const baselineDbs = (await indexedDB.databases()).map((d) => d.name ?? '');
      const serverSrc = `
        require('node:http').createServer((req, res) => {
          if (req.url === '/data') {
            res.writeHead(200, { 'content-type': 'text/plain' }).end('pong');
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
            '<!doctype html><body><script>' +
            'fetch("/data").then(r => r.text()).then(t => ' +
            'globalThis.__inbrowserPreviewPort?.postMessage({ body: t }));' +
            '</script></body>'
          );
        }).listen(3000);
      `;

      const previewOrigins: string[] = [];
      type Previewable = {
        preview(port: number, opts?: { clientScript?: string }): Promise<string>;
        onPreviewClient(port: number, cb: (p: MessagePort) => void): () => void;
      };
      const originRoundtrip = async (target: Previewable, label: string) => {
        let got: unknown;
        let done: () => void = () => {};
        const wait = new Promise<void>((resolve) => {
          done = resolve;
        });
        const unsub = target.onPreviewClient(3000, (port) => {
          port.onmessage = (ev) => {
            got = ev.data;
            port.close();
            done();
          };
        });
        const url = await target.preview(3000, { clientScript: '/* soak */' });
        previewOrigins.push(new URL(url).origin);
        const frame = document.createElement('iframe');
        frame.src = url;
        document.body.append(frame);
        try {
          await wait;
          if (!got || (got as { body?: string }).body !== 'pong')
            throw new Error('bad origin body ' + label);
        } finally {
          unsub();
          frame.remove();
        }
      };

      // 30 BrowserContainer boot/teardown iterations, alternating plain boot,
      // prefix preview+fetch, and origin preview+fetch+unpreview/close.
      for (let i = 0; i < 30; i++) {
        const mode = i % 3;
        const bc = await BrowserContainer.boot(
          mode === 2 ? { preview: { origin: originTemplate, embedderPolicy: 'require-corp' } } : {},
        );
        try {
          if (mode === 0) {
            await bc.mount({ '/ok.cjs': 'process.exitCode = 0;' });
            const p = await bc.spawn('node', ['/ok.cjs']);
            if ((await p.exit) !== 0) throw new Error('plain exit ' + i + ' ' + p.stderrText);
          } else if (mode === 1) {
            await bc.mount({ '/srv.cjs': serverSrc });
            const p = await bc.spawn('node', ['/srv.cjs']);
            const url = await bc.preview(3000);
            const txt = await fetch(url + 'data').then((r) => {
              if (!r.ok) throw new Error('bad status ' + r.status + ' iter ' + i);
              return r.text();
            });
            if (txt !== 'pong') throw new Error('bad body ' + txt);
            if (i % 2 === 1) bc.unpreview(3000);
            p.kill();
            await p.exit;
          } else {
            await bc.mount({ '/srv.cjs': serverSrc });
            const p = await bc.spawn('node', ['/srv.cjs']);
            await originRoundtrip(bc, 'bc-' + i);
            if (i % 2 === 0) bc.unpreview(3000);
            p.kill();
            await p.exit;
          }
        } finally {
          await bc.teardown();
        }
        if (document.querySelectorAll('iframe').length !== 0)
          throw new Error('leaked iframe after bc iter ' + i);
      }

      // 6 SandboxContainer boot/dispose iterations.
      for (let i = 0; i < 6; i++) {
        const sb = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
        try {
          await sb.mount({ '/srv.cjs': serverSrc });
          const p = await sb.spawn('node', ['/srv.cjs']);
          await originRoundtrip(sb, 'sb-' + i);
          if (i % 2 === 1) await sb.unpreview(3000);
          await p.kill();
          await p.exit;
        } finally {
          await sb.dispose();
        }
        if (document.querySelectorAll('iframe').length !== 0)
          throw new Error('leaked iframe after sb iter ' + i);
      }

      const regs = await navigator.serviceWorker.getRegistrations();
      const finalDbs = (await indexedDB.databases()).map((d) => d.name ?? '');
      return {
        scopes: regs.map((r) => r.scope),
        baselineDbs,
        finalDbs,
        iframes: document.querySelectorAll('iframe').length,
        previewOrigins,
      };
    },
    { originTemplate, sbOrigin },
  );

  expect(pageErrors).toEqual([]);
  expect(result.iframes).toBe(0);
  // Boot installs at most one shared root-scope runtime worker per page; origin
  // preview workers are unregistered during unpreview/teardown and sandbox
  // bootstrap iframes are removed by dispose.
  expect(result.scopes.length).toBeLessThanOrEqual(1);
  for (const scope of result.scopes) {
    expect(new URL(scope).pathname).toBe('/');
    expect(scope).not.toContain('__preview__');
  }
  expect(result.finalDbs.length).toBeLessThanOrEqual(result.baselineDbs.length + 1);

  // Verify per-origin preview registrations are truly gone (redundant threads
  // may linger briefly under devtools attachment but scopes must unregister).
  const previewOrigins = [...new Set(result.previewOrigins)];
  expect(previewOrigins.length).toBe(16);
  for (const origin of previewOrigins) {
    await page.goto(origin + '/__inbrowser__/bridge.html');
    const c = await page.evaluate(
      async () => (await navigator.serviceWorker.getRegistrations()).length,
    );
    expect(c).toBe(0);
  }
  await page.goto(`${sbOrigin}/`);
  const sbState = await page.evaluate(async () => ({
    scopes: (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope),
    dbs: (await indexedDB.databases()).length,
  }));
  expect(sbState.scopes.length).toBeLessThanOrEqual(1);
  expect(sbState.dbs).toBeLessThanOrEqual(1);
  expect(pageErrors).toEqual([]);
});
