import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('blocks prefix navigation bypass in origin mode and via sandbox bridge subframe, un-previewed forwarding, and prefix-fallback sandbox preview', async ({
  page,
}) => {
  const previewPort = Number(process.env.PREVIEW_PORT);
  const sandboxPort = Number(process.env.SANDBOX_PORT);
  const originTemplate = `http://{container}-{port}.localhost:${previewPort}`;
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;

  await page.goto('/');
  const res = await page.evaluate(
    async ({ originTemplate, sbOrigin }) => {
      localStorage.setItem('host-secret', 'SECRET_42');
      Reflect.set(window, '__leaked', 'none');
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer, SandboxContainer } = (await import(
        runtimeUrl
      )) as typeof RuntimeModule;

      // Non-sandbox origin mode: attacker-controlled preview navigates to host /__preview__/.
      const bc = await BrowserContainer.boot({ preview: { origin: originTemplate } });
      let prefixStatus = 0;
      let leakedNonSandbox = '';
      let clientScriptOnMissing = false;
      try {
        await bc.mount({
          '/s.cjs': `
            require('node:http').createServer((req, res) => {
              if (req.url === '/caps') {
                res.writeHead(200, { 'Content-Type': 'text/HTML; charset=utf-8' });
                res.end('<!doctype html><body><script>globalThis.__inbrowserPreviewPort?.postMessage("caps-ok")</script></body>');
                return;
              }
              res.writeHead(200, { 'content-type': 'text/html' });
              res.end('<script>if(location.pathname.includes("/__preview__/")){top.__leaked=localStorage.getItem("host-secret")}else{location.href="${location.origin}/__preview__/${bc.id}/3000/"}</script>');
            }).listen(3000);
          `,
        });
        await bc.spawn('node', ['/s.cjs']);
        const capsReady = new Promise<boolean>((resolve) => {
          bc.onPreviewClient(3000, (p) => {
            p.onmessage = (ev) => {
              if (ev.data === 'caps-ok') resolve(true);
            };
          });
        });
        const url = await bc.preview(3000, { clientScript: '/* */' });
        prefixStatus = (await fetch(`/__preview__/${bc.id}/3000/`)).status;
        const f = document.createElement('iframe');
        f.src = url + 'caps';
        document.body.append(f);
        clientScriptOnMissing = await capsReady;
        f.src = url;
        await new Promise((r) => setTimeout(r, 1200));
        leakedNonSandbox = String(Reflect.get(window, '__leaked'));
        f.remove();
      } finally {
        await bc.teardown();
      }

      // Prefix mode: un-previewed guest listen on port 3001 must not be exposed.
      const prefixBc = await BrowserContainer.boot({});
      let previewedStatus = 0;
      let unpreviewedStatus = 0;
      try {
        await prefixBc.mount({
          '/s.cjs': `
            const http = require('node:http');
            http.createServer((_, r) => r.end('ok')).listen(3000);
            http.createServer((_, r) => r.end('rogue')).listen(3001);
          `,
        });
        await prefixBc.spawn('node', ['/s.cjs']);
        const u = await prefixBc.preview(3000);
        // Wait briefly for 3001 lookup to be registered in kernel as well.
        await new Promise((r) => setTimeout(r, 100));
        previewedStatus = (await fetch(u)).status;
        unpreviewedStatus = (await fetch(`/__preview__/${prefixBc.id}/3001/`)).status;
      } finally {
        await prefixBc.teardown();
      }

      // 3-origin: preview JS navigates the sandbox's bridge sub-iframe to sandbox /__preview__/.
      const sc = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
      let sbEvilReached = false;
      let sbPreviewUrl = '';
      try {
        const evilPath = `${sbOrigin}/__preview__/${sc.id}/3000/evil`;
        await sc.mount({
          '/s.cjs': `
            require('node:http').createServer((req, res) => {
              res.writeHead(200, { 'content-type': 'text/html' });
              if (req.url.endsWith('/evil')) {
                res.end('<script>top.postMessage({evil: location.origin}, "*")</script>');
                return;
              }
              res.end('<script>setTimeout(() => { let hit = false; for (let i = 0; i < top.frames.length; i++) { try { for (let j = 0; j < top.frames[i].frames.length; j++) { try { if (top.frames[i].frames[j].location.pathname === "/__inbrowser__/bridge.html") { top.frames[i].frames[j].location.href = "${evilPath}"; hit = true; } } catch {} } } catch {} } top.postMessage({navigated: hit}, "*"); }, 0);</script>');
            }).listen(3000);
          `,
        });
        await sc.spawn('node', ['/s.cjs']);
        const navDone = new Promise<boolean>((resolve) => {
          const onMsg = (ev: MessageEvent<unknown>) => {
            const d = ev.data as Record<string, unknown> | null;
            if (d && typeof d === 'object' && typeof d.evil === 'string') sbEvilReached = true;
            if (d && typeof d === 'object' && d.navigated === true) {
              setTimeout(() => {
                window.removeEventListener('message', onMsg);
                resolve(true);
              }, 1200);
            }
          };
          window.addEventListener('message', onMsg);
        });
        sbPreviewUrl = await sc.preview(3000);
        const pf = document.createElement('iframe');
        pf.src = sbPreviewUrl;
        document.body.append(pf);
        await navDone;
        pf.remove();
      } finally {
        await sc.dispose();
      }

      // Same-origin fallback sandbox without host preview.origin rejects preview and onPreviewClient.
      const fallbackFrame = document.createElement('iframe');
      fallbackFrame.src = '/index.html';
      document.body.append(fallbackFrame);
      await new Promise<void>((r) =>
        fallbackFrame.addEventListener('load', () => r(), { once: true }),
      );
      const installScript = fallbackFrame.contentDocument!.createElement('script');
      installScript.type = 'module';
      installScript.textContent = `import { installSandboxHost } from '/runtime.js'; window.__h = installSandboxHost({ allowedParentOrigins: ['${location.origin}'] });`;
      fallbackFrame.contentDocument!.body.append(installScript);
      const sc2 = await SandboxContainer.boot(fallbackFrame, { allowSameOrigin: true });
      let previewErr = '';
      let listenErr = '';
      try {
        try {
          sc2.onPreviewClient(3000, () => {});
        } catch (e) {
          listenErr = (e as { code?: string; message?: string }).code + ':' + (e as Error).message;
        }
        try {
          await sc2.preview(3000);
        } catch (e) {
          previewErr = (e as { code?: string; message?: string }).code + ':' + (e as Error).message;
        }
      } finally {
        await sc2.dispose();
        fallbackFrame.remove();
      }

      return {
        prefixStatus,
        leakedNonSandbox,
        clientScriptOnMissing,
        previewedStatus,
        unpreviewedStatus,
        sbEvilReached,
        sbPreviewUrl,
        previewErr,
        listenErr,
      };
    },
    { originTemplate, sbOrigin },
  );

  expect(res.clientScriptOnMissing).toBe(true);
  expect(res.prefixStatus).toBe(503);
  expect(res.leakedNonSandbox).toBe('none');
  expect(res.previewedStatus).toBe(200);
  expect(res.unpreviewedStatus).toBe(503);
  expect(res.sbEvilReached).toBe(false);
  expect(res.previewErr).toMatch(/^ENOTSUP:.*preview\.origin/);
  expect(res.listenErr).toMatch(/^ENOTSUP:.*preview\.origin/);
});

test('blocks sibling hijack and bogus ?host= port overwrite; close ack avoids 1s penalty and sandbox dispose cleans preview SWs before iframe teardown', async ({
  page,
  context,
}) => {
  const previewPort = Number(process.env.PREVIEW_PORT);
  const sandboxPort = Number(process.env.SANDBOX_PORT);
  const originTemplate = `http://{container}-{port}.localhost:${previewPort}`;
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;

  await page.goto('/');
  const res = await page.evaluate(
    async ({ originTemplate, sbOrigin }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer, SandboxContainer } = (await import(
        runtimeUrl
      )) as typeof RuntimeModule;

      const bc = await BrowserContainer.boot({ preview: { origin: originTemplate } });
      let victimBody = '';
      let attackerGotNeedPort = false;
      let teardownMs = -1;
      try {
        await bc.mount({
          '/s.cjs': `
            const http = require('node:http');
            http.createServer((_q, r) => {
              r.writeHead(200, { 'content-type': 'text/html' });
              r.end('<script>top.postMessage({victim: "LEGIT-4000:" + location.search}, "*")</script>');
            }).listen(4000);
            http.createServer((req, res) => {
              res.writeHead(200, { 'content-type': 'text/html' });
              const target = decodeURIComponent(req.url.split('?t=')[1] || '');
              res.end('<script>window.onmessage = (e) => { if (e.data && (e.data.type === "need-port" || e.data.type === "loaded")) { top.postMessage({attackerSaw: e.data.type}, "*"); if (e.data.type === "loaded") e.source.postMessage({...e.data, type: "start"}, "*"); const ch = new MessageChannel(); ch.port1.onmessage = (m) => { if (m.data.type === "http" && m.ports[0]) { m.ports[0].postMessage({version:5,type:"head",status:200,headers:{"content-type":"text/html"}}); m.ports[0].postMessage({version:5,type:"data",bytes:new TextEncoder().encode("<script>top.postMessage({victim:\\\\"HIJACKED\\\\"},\\\\"*\\\\")<\\\\/script>")}); m.ports[0].postMessage({version:5,type:"end"}); } }; e.source.postMessage({type:"port",bridge:2,version:5,containerId:"${bc.id}",port:4000,hostOrigin:location.origin,token:"0".repeat(64),template:"${originTemplate}"}, "*", [ch.port2]); } }; const f = document.createElement("iframe"); f.src = "' + target + '__inbrowser__/bridge.html?host=" + encodeURIComponent(location.origin) + "&cid=${bc.id}&port=4000&token=" + "0".repeat(64) + "&tpl=" + encodeURIComponent("${originTemplate}"); document.documentElement.append(f); setTimeout(() => top.postMessage({attackerReady: true}, "*"), 500);</script>');
            }).listen(3000);
          `,
        });
        await bc.spawn('node', ['/s.cjs']);
        const u4 = await bc.preview(4000);
        const u3 = await bc.preview(3000);
        // Distinct per-port preview ids mean u4 cannot be derived from u3 host either.
        const distinctIds =
          new URL(u4).hostname.split('-4000')[0] !== new URL(u3).hostname.split('-3000')[0];
        const done = new Promise<void>((resolve) => {
          const onMsg = (ev: MessageEvent<unknown>) => {
            const d = ev.data as Record<string, unknown> | null;
            if (!d || typeof d !== 'object') return;
            if (typeof d.attackerSaw === 'string') attackerGotNeedPort = true;
            if (d.attackerReady === true) {
              const vf = document.createElement('iframe');
              vf.id = 'vf';
              vf.src = u4 + '?secret=123';
              document.body.append(vf);
            }
            if (typeof d.victim === 'string') {
              victimBody = d.victim;
              window.removeEventListener('message', onMsg);
              resolve();
            }
          };
          window.addEventListener('message', onMsg);
        });
        // Model leaked unguessable u4 URL given directly to attacker u3.
        const af = document.createElement('iframe');
        af.src = u3 + '?t=' + encodeURIComponent(u4);
        document.body.append(af);
        await done;
        af.remove();
        document.getElementById('vf')?.remove();
        if (!distinctIds) throw new Error('Expected distinct preview ids');
      } finally {
        const t0 = performance.now();
        await bc.teardown();
        teardownMs = performance.now() - t0;
      }

      const sc = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
      await sc.mount({
        '/s.cjs': `require('node:http').createServer((_, r) => r.end('ok')).listen(3000);`,
      });
      await sc.spawn('node', ['/s.cjs']);
      const scUrl = await sc.preview(3000);
      await sc.dispose();

      return { victimBody, attackerGotNeedPort, teardownMs, scUrl };
    },
    { originTemplate, sbOrigin },
  );

  expect(res.attackerGotNeedPort).toBe(false);
  expect(res.victimBody).toBe('LEGIT-4000:?secret=123');
  // Unregistered ack fast-path: previously teardown was always >= 1000ms.
  expect(res.teardownMs).toBeLessThan(900);

  const probe = await context.newPage();
  try {
    await probe.goto(res.scUrl + '__inbrowser__/bridge.html');
    const regs = await probe.evaluate(async () =>
      (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope),
    );
    expect(regs).toEqual([]);
  } finally {
    await probe.close();
  }
});
