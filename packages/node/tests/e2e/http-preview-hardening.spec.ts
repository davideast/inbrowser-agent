import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('honors omit credentials and no-referrer same-origin form post and WS upgrade cookies in origin mode', async ({
  page,
}) => {
  const previewPort = Number(process.env.PREVIEW_PORT || '6173');
  const originTemplate = `http://{container}-{port}.localhost:${previewPort}`;
  await page.goto('/');
  const result = await page.evaluate(
    async ({ originTemplate }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
      const container = await BrowserContainer.boot({ preview: { origin: originTemplate } });
      try {
        await container.mount({
          '/s.cjs': `
            const http = require('node:http');
            const crypto = require('node:crypto');
            const srv = http.createServer((req, res) => {
              if (req.url === '/') {
                res.writeHead(200, {
                  'content-type': 'text/html',
                  'referrer-policy': 'no-referrer',
                  'set-cookie': 'sid=s1; Path=/; HttpOnly; SameSite=Lax',
                });
                res.end('<!doctype html><body><form method="POST" action="/done"></form><script>document.forms[0].submit();</script></body>');
              } else if (req.url === '/done') {
                res.writeHead(200, { 'content-type': 'text/html' });
                res.end('<!doctype html><body><script>(async () => {' +
                  'const omit = await fetch("/who", { credentials: "omit" }).then(r => r.text());' +
                  'const inc = await fetch("/who").then(r => r.text());' +
                  'const ws = new WebSocket("/ws");' +
                  'const isInst = ws instanceof WebSocket;' +
                  'ws.onopen = () => ws.send(42);' +
                  'ws.onmessage = e => top.postMessage({ tag: "res", post: ' + JSON.stringify(req.headers.cookie || '') + ', host: ' + JSON.stringify(req.headers.host || '') + ', omit, inc, ws: e.data, isInst }, "*");' +
                  '})();</script></body>');
              } else if (req.url === '/who') {
                res.setHeader('set-cookie', 'leaked=1; Path=/');
                res.end(req.headers.cookie || 'none');
              } else res.end('x');
            });
            srv.on('upgrade', (req, sock) => {
              const acc = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
              sock.write('HTTP/1.1 101 SP\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + acc + '\\r\\n\\r\\n');
              sock.once('data', (f) => {
                const len = f[1] & 127;
                const mask = f.subarray(2, 6);
                let out = '';
                for (let i = 0; i < len; i++) out += String.fromCharCode(f[6 + i] ^ mask[i & 3]);
                const body = Buffer.from((f[0] & 15) + ':' + out + ':' + (req.headers.cookie || 'none'));
                sock.write(Buffer.concat([Buffer.from([0x81, body.length]), body]));
              });
            });
            srv.listen(3000);
          `,
        });
        await container.spawn('node', ['/s.cjs']);
        const url = await container.preview(3000);
        const got = new Promise<Record<string, unknown>>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout')), 10000);
          window.addEventListener('message', function fn(ev) {
            if (ev.data?.tag === 'res') {
              clearTimeout(t);
              window.removeEventListener('message', fn);
              resolve(ev.data as Record<string, unknown>);
            }
          });
        });
        const iframe = document.createElement('iframe');
        iframe.src = url;
        document.body.append(iframe);
        const res = await got;
        iframe.remove();
        return { ...res, expectedHost: new URL(url).host, pageHost: location.host } as Record<
          string,
          unknown
        >;
      } finally {
        await container.teardown();
      }
    },
    { originTemplate },
  );
  expect(result.post).toBe('sid=s1');
  expect(result.host).toBe(result.expectedHost);
  expect(result.host).not.toBe(result.pageHost);
  expect(result.omit).toBe('none');
  // omit response's leaked set-cookie must not have been jarred.
  expect(result.inc).toBe('sid=s1');
  expect(result.ws).toBe('1:42:sid=s1; leaked=1');
  expect(result.isInst).toBe(true);
});

test('handles constructor/headersDistinct, unconsumed outbound exit, and uncontrolled-tab boot claim', async ({
  page,
}) => {
  await page.goto('/');
  const first = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const c = await BrowserContainer.boot();
    try {
      await c.mount({
        '/s.cjs': `
          require('node:http').createServer((req, res) => {
            res.end(JSON.stringify({
              ctor: req.headersDistinct.constructor ?? null,
              host: req.headers.host ?? null,
            }));
          }).listen(3000);
        `,
      });
      await c.spawn('node', ['/s.cjs']);
      const url = await c.preview(3000);
      const viaFetch = await fetch(url, {
        headers: { constructor: 'probe-ok', host: 'evil.example' },
      }).then((r) => r.json());
      // Bypass fetch()'s forbidden-header filter to confirm forwardHttp replaces
      // a caller-supplied Host header with the authoritative origin host.
      const viaSw = await new Promise<string>((resolve, reject) => {
        const ch = new MessageChannel();
        const chunks: Uint8Array[] = [];
        const timer = setTimeout(() => {
          ch.port1.close();
          reject(new Error('spoofed http timeout'));
        }, 5000);
        ch.port1.onmessage = (ev) => {
          const frame = ev.data as { type?: string; bytes?: Uint8Array };
          if (frame.type === 'data' && frame.bytes) chunks.push(frame.bytes);
          else if (frame.type === 'end') {
            clearTimeout(timer);
            ch.port1.close();
            const total = chunks.reduce((n, b) => n + b.byteLength, 0);
            const out = new Uint8Array(total);
            let off = 0;
            for (const b of chunks) {
              out.set(b, off);
              off += b.byteLength;
            }
            resolve(new TextDecoder().decode(out));
          } else if (frame.type === 'abort') {
            clearTimeout(timer);
            ch.port1.close();
            reject(new Error('spoofed http aborted'));
          }
        };
        navigator.serviceWorker.dispatchEvent(
          new MessageEvent('message', {
            source: navigator.serviceWorker.controller,
            ports: [ch.port2],
            data: {
              __inbrowser: 'runtime',
              version: 5,
              type: 'http',
              containerId: c.id,
              port: 3000,
              method: 'GET',
              url: '/',
              headers: { host: 'evil.example' },
              bodyLength: 0,
            },
          }),
        );
      });
      return {
        pageHost: location.host,
        viaFetch,
        viaSw: JSON.parse(viaSw) as { ctor: string[] | null; host: string | null },
      };
    } finally {
      await c.teardown();
    }
  });
  expect(first.viaFetch).toEqual({ ctor: ['probe-ok'], host: first.pageHost });
  expect(first.viaSw).toEqual({ ctor: null, host: first.pageHost });

  // Simulate hard-refresh: reload with SW bypassed leaves controller null while active persists.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  await page.reload();
  await cdp.send('Network.setBypassServiceWorker', { bypass: false });
  expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();

  const second = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const c = await BrowserContainer.boot({ httpAgentMode: 'fetch' });
    try {
      const target = new URL('/runtime.js', location.href).href;
      await c.mount({
        '/g.cjs': `require('node:http').get(${JSON.stringify(target)}, (res) => console.log('ST:' + res.statusCode));`,
      });
      const p = await c.spawn('node', ['/g.cjs']);
      const code = await Promise.race([
        p.exit,
        new Promise<number>((_r, rej) => setTimeout(() => rej(new Error('hung')), 5000)),
      ]);
      return { code, out: p.stdoutText };
    } finally {
      await c.teardown();
    }
  });
  expect(second.code).toBe(0);
  expect(second.out).toContain('ST:200');
});

const FETCH_META_SERVER = `
  const http = require('node:http');
  const seen = Object.create(null);
  const pick = (h) => {
    const out = {};
    for (const [k, v] of Object.entries(h)) {
      if (k.startsWith('sec-fetch-')) out[k] = v;
    }
    return out;
  };
  http.createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    const meta = pick(req.headers);
    if (path !== '/seen') seen[path] = meta;
    if (path === '/seen') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(seen));
    }
    if (path === '/echo') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(meta));
    }
    if (path === '/mod.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end('export default ' + JSON.stringify(meta) + ';');
    }
    if (path === '/classic.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end('window.__classicMeta = ' + JSON.stringify(meta) + ';');
    }
    if (path === '/worker.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end('postMessage(' + JSON.stringify(meta) + ');');
    }
    if (path === '/style.css') {
      res.writeHead(200, { 'content-type': 'text/css' });
      return res.end('body { margin: 0; }');
    }
    if (path === '/img.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    }
    if (path === '/missing.js') {
      if (req.headers['sec-fetch-dest'] === 'script') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('not found');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><p>fallback</p>');
    }
    if (path === '/next') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><script>top.postMessage({ tag: "fm-next", meta: ' + JSON.stringify(meta) + ' }, "*");</script>');
    }
    if (path === '/retarget') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><script>top.postMessage({ tag: "fm-retarget", meta: ' + JSON.stringify(meta) + ' }, "*");</script>');
    }
    if (path === '/noref') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><script>top.postMessage({ tag: "fm-noref", meta: ' + JSON.stringify(meta) + ' }, "*");</script>');
    }
    if (path === '/bridge-probe') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><body><script>(async () => {' +
        'try {' +
        '  let bw = null;' +
        '  for (let i = 0; i < top.frames.length; i++) {' +
        '    try { if (top.frames[i].location.pathname === "/__inbrowser__/bridge.html") { bw = top.frames[i]; break; } } catch {}' +
        '  }' +
        '  if (!bw) throw new Error("no bridge frame");' +
        '  const qp = new URLSearchParams(bw.location.search);' +
        '  const cid = qp.get("cid");' +
        '  const portNum = Number(qp.get("port"));' +
        '  const stolen = await new Promise((resolve, reject) => {' +
        '    const origPost = bw.ServiceWorker.prototype.postMessage;' +
        '    const restore = () => { bw.ServiceWorker.prototype.postMessage = origPost; };' +
        '    const t = setTimeout(() => { restore(); reject(new Error("port timeout")); }, 5000);' +
        '    bw.ServiceWorker.prototype.postMessage = function(msg, transfer) {' +
        '      if (msg && msg.type === "port" && Array.isArray(transfer) && transfer[0]) {' +
        '        restore();' +
        '        clearTimeout(t);' +
        '        resolve(transfer[0]);' +
        '        return;' +
        '      }' +
        '      return origPost.apply(this, arguments);' +
        '    };' +
        '    const s = bw.document.createElement("script");' +
        '    s.textContent = ' + JSON.stringify('parent.postMessage({ type: "need-port", bridge: 2, version: 5, documentCookies: false }, "*");') + ';' +
        '    bw.document.documentElement.append(s);' +
        '  });' +
        '  const sendRaw = (label, extra) => new Promise((resolve, reject) => {' +
        '    const ch = new MessageChannel();' +
        '    let status = 0; const chunks = [];' +
        '    const t = setTimeout(() => { ch.port1.close(); reject(new Error("raw timeout: " + label)); }, 5000);' +
        '    ch.port1.onmessage = (ev) => {' +
        '      const f = ev.data || {};' +
        '      if (f.type === "head") status = f.status;' +
        '      else if (f.type === "data" && f.bytes) chunks.push(f.bytes);' +
        '      else if (f.type === "end") {' +
        '        clearTimeout(t); ch.port1.close();' +
        '        const len = chunks.reduce((n, b) => n + b.byteLength, 0);' +
        '        const out = new Uint8Array(len); let off = 0;' +
        '        for (const b of chunks) { out.set(b, off); off += b.byteLength; }' +
        '        resolve({ status, body: new TextDecoder().decode(out) });' +
        '      } else if (f.type === "abort") {' +
        '        clearTimeout(t); ch.port1.close();' +
        '        reject(new Error("raw abort: " + label));' +
        '      }' +
        '    };' +
        '    stolen.postMessage({ type: "http", version: 5, containerId: cid, port: portNum, method: "GET", url: "/echo", headers: {}, bodyLength: 0, ...extra }, [ch.port2]);' +
        '  });' +
        '  const stripped = await sendRaw("stripped", { headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "same-origin", "sec-fetch-user": "?1", "sec-fetch-custom": "x" } });' +
        '  const overridden = await sendRaw("overridden", { headers: { "sec-fetch-dest": "document", "sec-fetch-user": "?1" }, fetchMetadata: { dest: "empty", mode: "cors", site: "same-origin" } });' +
        '  const foreignOrigin = await sendRaw("foreignOrigin", { headers: { origin: "https://evil.example" }, fetchMetadata: { dest: "empty", mode: "cors", site: "same-origin" } });' +
        '  const crossSiteFlag = await sendRaw("crossSiteFlag", { crossSite: true, fetchMetadata: { dest: "iframe", mode: "navigate", site: "same-origin" } });' +
        '  const noneSite = await sendRaw("noneSite", { fetchMetadata: { dest: "document", mode: "navigate", site: "none" } });' +
        '  const badStatuses = [];' +
        '  const badList = [null, [], { dest: "script\\\\r\\\\nx: 1" }, { dest: "bogus" }, { user: "?1" }, { dest: "empty", mode: "cors", site: "none" }];' +
        '  for (let i = 0; i < badList.length; i++) {' +
        '    badStatuses.push((await sendRaw("bad-" + i, { fetchMetadata: badList[i] })).status);' +
        '  }' +
        '  stolen.close();' +
        '  top.postMessage({ tag: "fm-bridge", stripped, overridden, foreignOrigin, crossSiteFlag, noneSite, badStatuses }, "*");' +
        '} catch (e) {' +
        '  top.postMessage({ tag: "fm-bridge", error: String(e) }, "*");' +
        '}' +
        '})();</script></body>');
    }
    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><body><script>(async () => {' +
        'const base = new URL("./", location.href).href;' +
        'const imp = (await import(new URL("mod.js", base).href)).default;' +
        'const fetchCors = await fetch("./echo", { headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none", "sec-fetch-user": "?1", "sec-fetch-custom": "spoof" } }).then(r => r.json());' +
        'const fetchSameOrigin = await fetch("./echo", { mode: "same-origin" }).then(r => r.json());' +
        'const fetchNoCors = await fetch("./echo", { mode: "no-cors" }).then(r => r.json());' +
        'const fetchNoRef = await fetch("./echo", { referrerPolicy: "no-referrer" }).then(r => r.json());' +
        'await new Promise((r, j) => { const s = document.createElement("script"); s.onload = r; s.onerror = j; s.src = "./classic.js"; document.head.append(s); });' +
        'await new Promise((r, j) => { const l = document.createElement("link"); l.rel = "stylesheet"; l.onload = r; l.onerror = j; l.href = "./style.css"; document.head.append(l); });' +
        'await new Promise((r, j) => { const i = new Image(); i.onload = r; i.onerror = j; i.src = "./img.svg"; });' +
        'const workerMeta = await new Promise((r, j) => { const w = new Worker("./worker.js"); w.onmessage = e => { w.terminate(); r(e.data); }; w.onerror = j; });' +
        'const blobUrl = URL.createObjectURL(new Blob(["fetch(" + JSON.stringify(new URL("echo", base).href) + ").then(r => r.json()).then(d => postMessage(d))"], { type: "text/javascript" }));' +
        'const blobFetch = await new Promise((r, j) => { const w = new Worker(blobUrl); w.onmessage = e => { w.terminate(); URL.revokeObjectURL(blobUrl); r(e.data); }; w.onerror = j; });' +
        'const missingImportFailed = await import(new URL("missing.js", base).href).then(() => false, () => true);' +
        'const seenAll = await fetch("./seen").then(r => r.json());' +
        'top.postMessage({ tag: "fm-main", initialNav: ' + JSON.stringify(meta) + ', imp, fetchCors, fetchSameOrigin, fetchNoCors, fetchNoRef, classic: window.__classicMeta, style: seenAll["/style.css"], img: seenAll["/img.svg"], workerMeta, blobFetch, missingImportFailed, missingMeta: seenAll["/missing.js"] }, "*");' +
        'location.href = "./next";' +
        '})();</script></body>');
    }
    res.writeHead(404).end('not found');
  }).listen(3000);
`;

for (const mode of ['origin', 'prefix'] as const) {
  test(`forwards derived Sec-Fetch-* headers and blocks forged metadata in ${mode} mode`, async ({
    page,
  }) => {
    const previewPort = Number(process.env.PREVIEW_PORT || '6173');
    const originTemplate = `http://{container}-{port}.localhost:${previewPort}`;
    const missingStatuses: number[] = [];
    page.on('response', (res) => {
      if (res.url().endsWith('/missing.js')) missingStatuses.push(res.status());
    });
    await page.goto('/');
    const result = await page.evaluate(
      async ({ mode, originTemplate, serverSrc }) => {
        const runtimeUrl = '/runtime.js';
        const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
        const container = await BrowserContainer.boot(
          mode === 'origin' ? { preview: { origin: originTemplate } } : undefined,
        );
        const waitTag = (tag: string) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`timeout waiting for ${tag}`)), 10_000);
            window.addEventListener('message', function fn(ev) {
              if (ev.data?.tag === tag) {
                clearTimeout(t);
                window.removeEventListener('message', fn);
                resolve(ev.data as Record<string, unknown>);
              }
            });
          });
        try {
          await container.mount({ '/s.cjs': serverSrc });
          await container.spawn('node', ['/s.cjs']);
          const url = await container.preview(3000);

          const mainP = waitTag('fm-main');
          const nextP = waitTag('fm-next');
          const iframe = document.createElement('iframe');
          iframe.src = url;
          document.body.append(iframe);
          const main = await mainP;
          const next = await nextP;

          const retargetP = waitTag('fm-retarget');
          iframe.src = new URL('retarget', url).href;
          const retarget = await retargetP;

          const norefP = waitTag('fm-noref');
          const norefFrame = document.createElement('iframe');
          norefFrame.referrerPolicy = 'no-referrer';
          norefFrame.src = new URL('noref', url).href;
          document.body.append(norefFrame);
          const noref = await norefP;
          norefFrame.remove();

          let forged: Record<string, unknown>;
          if (mode === 'origin') {
            const bridgeP = waitTag('fm-bridge');
            iframe.src = new URL('bridge-probe', url).href;
            forged = await bridgeP;
          } else {
            const sendRaw = (extra: Record<string, unknown>) =>
              new Promise<{ status: number; body: string }>((resolve, reject) => {
                const ch = new MessageChannel();
                let status = 0;
                const chunks: Uint8Array[] = [];
                const t = setTimeout(() => {
                  ch.port1.close();
                  reject(new Error('raw sw timeout'));
                }, 5000);
                ch.port1.onmessage = (ev) => {
                  const f = ev.data as { type?: string; status?: number; bytes?: Uint8Array };
                  if (f.type === 'head' && typeof f.status === 'number') status = f.status;
                  else if (f.type === 'data' && f.bytes) chunks.push(f.bytes);
                  else if (f.type === 'end') {
                    clearTimeout(t);
                    ch.port1.close();
                    const total = chunks.reduce((n, b) => n + b.byteLength, 0);
                    const out = new Uint8Array(total);
                    let off = 0;
                    for (const b of chunks) {
                      out.set(b, off);
                      off += b.byteLength;
                    }
                    resolve({ status, body: new TextDecoder().decode(out) });
                  }
                };
                navigator.serviceWorker.dispatchEvent(
                  new MessageEvent('message', {
                    source: navigator.serviceWorker.controller,
                    ports: [ch.port2],
                    data: {
                      __inbrowser: 'runtime',
                      version: 5,
                      type: 'http',
                      containerId: container.id,
                      port: 3000,
                      method: 'GET',
                      url: '/echo',
                      headers: {},
                      bodyLength: 0,
                      ...extra,
                    },
                  }),
                );
              });
            const stripped = await sendRaw({
              headers: {
                'sec-fetch-dest': 'document',
                'sec-fetch-mode': 'navigate',
                'sec-fetch-site': 'same-origin',
                'sec-fetch-user': '?1',
                'sec-fetch-custom': 'x',
              },
            });
            const overridden = await sendRaw({
              headers: { 'sec-fetch-dest': 'document', 'sec-fetch-user': '?1' },
              fetchMetadata: { dest: 'empty', mode: 'cors', site: 'same-origin' },
            });
            const foreignOrigin = await sendRaw({
              headers: { origin: 'https://evil.example' },
              fetchMetadata: { dest: 'empty', mode: 'cors', site: 'same-origin' },
            });
            const diffPortOrigin = await sendRaw({
              headers: { origin: `${location.protocol}//${location.hostname}:65530` },
              fetchMetadata: { dest: 'empty', mode: 'cors', site: 'same-origin' },
            });
            const badStatuses: number[] = [];
            for (const fm of [
              null,
              [],
              'script',
              { dest: '' },
              { dest: 'script\r\nx: 1' },
              { dest: 'bogus' },
              { mode: 'CORS' },
              { user: '?1' },
              { dest: 'empty', extra: '1' },
              { dest: 'empty', mode: 'cors', site: 'none' },
            ]) {
              badStatuses.push((await sendRaw({ fetchMetadata: fm })).status);
            }
            forged = { stripped, overridden, foreignOrigin, diffPortOrigin, badStatuses };
          }
          iframe.remove();
          return { main, next, retarget, noref, forged };
        } finally {
          await container.teardown();
        }
      },
      { mode, originTemplate, serverSrc: FETCH_META_SERVER },
    );

    const expectedHostNavSite = mode === 'origin' ? 'cross-site' : 'same-origin';
    expect(result.main.initialNav).toEqual({
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': expectedHostNavSite,
    });
    expect(result.retarget.meta).toEqual({
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': expectedHostNavSite,
    });
    expect(result.next.meta).toEqual({
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.noref.meta).toEqual({
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'cross-site',
    });
    expect(result.main.imp).toEqual({
      'sec-fetch-dest': 'script',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.fetchCors).toEqual({
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.fetchSameOrigin).toEqual({
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'same-origin',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.fetchNoCors).toEqual({
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.fetchNoRef).toEqual({
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.classic).toEqual({
      'sec-fetch-dest': 'script',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.style).toEqual({
      'sec-fetch-dest': 'style',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.img).toEqual({
      'sec-fetch-dest': 'image',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.workerMeta).toEqual({
      'sec-fetch-dest': 'worker',
      'sec-fetch-mode': 'same-origin',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.blobFetch).toEqual({
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(result.main.missingImportFailed).toBe(true);
    expect(result.main.missingMeta).toEqual({
      'sec-fetch-dest': 'script',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(missingStatuses).toEqual([404]);

    expect(result.forged.error).toBeUndefined();
    const parse = (entry: unknown) => {
      const e = entry as { status: number; body: string };
      return { status: e.status, body: JSON.parse(e.body) as Record<string, string> };
    };
    expect(parse(result.forged.stripped)).toEqual({ status: 200, body: {} });
    expect(parse(result.forged.overridden)).toEqual({
      status: 200,
      body: {
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(parse(result.forged.foreignOrigin)).toEqual({
      status: 200,
      body: {
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'cross-site',
      },
    });
    if (mode === 'origin') {
      expect(parse(result.forged.crossSiteFlag)).toEqual({
        status: 200,
        body: {
          'sec-fetch-dest': 'iframe',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(parse(result.forged.noneSite)).toEqual({
        status: 200,
        body: {
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-site': 'cross-site',
        },
      });
    } else {
      expect(parse(result.forged.diffPortOrigin)).toEqual({
        status: 200,
        body: {
          'sec-fetch-dest': 'empty',
          'sec-fetch-mode': 'cors',
          'sec-fetch-site': 'same-site',
        },
      });
    }
    const badStatuses = result.forged.badStatuses as number[];
    expect(badStatuses.length).toBeGreaterThan(0);
    expect(badStatuses.every((s) => s === 400)).toBe(true);
  });
}
