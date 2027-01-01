import { createHash } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Starts a tiny real host WebSocket echo server to verify external URLs stay native. */
function startExternalWsServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<Duplex>();
  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('error', () => {});
    socket.once('data', (frame: Buffer) => {
      const len = frame[1] & 0x7f;
      const mask = frame.subarray(2, 6);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = frame[6 + i] ^ mask[i & 3];
      const reply = Buffer.from('ext:' + payload.toString('utf8'));
      socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('No address'));
        return;
      }
      resolve({
        url: `ws://127.0.0.1:${addr.port}/ext`,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            sockets.clear();
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

const GUEST_SERVER = `
  const http = require('node:http');
  const crypto = require('node:crypto');
  const zlib = require('node:zlib');
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

  const files = {
    '/': {
      type: 'text/html; charset=utf-8',
      body: '<!doctype html><title>ws-workers</title><p id="ready">ready</p>',
    },
    '/child.html': {
      type: 'text/html; charset=utf-8',
      body: '<!doctype html><title>child</title><p id="child">child</p>',
    },
    '/csp-blob.html': {
      type: 'text/html; charset=utf-8',
      csp: "script-src 'self'; worker-src 'self' blob:",
      body: '<!doctype html><title>csp-blob</title><p id="ready">csp-blob</p>',
    },
    '/csp-self.html': {
      type: 'text/html; charset=utf-8',
      csp: "script-src 'self'; worker-src 'self'",
      body: '<!doctype html><title>csp-self</title><p id="ready">csp-self</p>',
    },
    '/dir/helper-classic.js': {
      type: 'text/javascript; charset=utf-8',
      body: 'self.__helperTag = "classic-helper";',
    },
    '/dir/worker-classic.js': {
      type: 'text/javascript; charset=utf-8',
      body: [
        '"use strict";',
        'const isStrict = (function () { return this === undefined; })();',
        'importScripts("./helper-classic.js");',
        'const seen = [];',
        'onmessage = (e) => {',
        '  seen.push(e.data);',
        '  const ws = new WebSocket("./ws-rel?from=http-classic", "demo");',
        '  ws.onopen = () => ws.send(String(e.data));',
        '  ws.onmessage = (m) => {',
        '    postMessage({ reply: m.data, isStrict, helper: self.__helperTag, href: location.href, seen });',
        '    ws.close();',
        '  };',
        '  ws.onerror = () => postMessage({ error: "ws-error" });',
        '};',
      ].join('\\n'),
    },
    '/dir/worker-classic-gz.js': {
      type: 'text/javascript; charset=utf-8',
      gzip: true,
      body: [
        'const ws = new WebSocket("./ws-gz", "demo");',
        'ws.onopen = () => ws.send("gz");',
        'ws.onmessage = (m) => { postMessage(m.data); ws.close(); };',
        'ws.onerror = () => postMessage("error");',
      ].join('\\n'),
    },
    '/dir/helper-mod.js': {
      type: 'text/javascript; charset=utf-8',
      body: [
        'export const depTag = "mod-helper";',
        '// Open a WebSocket during static dependency top-level evaluation.',
        'export const depReply = new Promise((resolve) => {',
        '  const ws = new WebSocket(new URL("../ws-dep", import.meta.url), "demo");',
        '  ws.onopen = () => ws.send("from-dep");',
        '  ws.onmessage = (m) => { resolve(m.data); ws.close(); };',
        '  ws.onerror = () => resolve("dep-error");',
        '});',
      ].join('\\n'),
    },
    '/dir/worker-module.js': {
      type: 'text/javascript; charset=utf-8',
      body: [
        'import { depTag, depReply } from "./helper-mod.js";',
        'const metaUrl = import.meta.url;',
        'onmessage = async (e) => {',
        '  const dep = await depReply;',
        '  const ws = new WebSocket(new URL("../ws-mod", import.meta.url), "demo");',
        '  ws.onopen = () => ws.send(String(e.data));',
        '  ws.onmessage = (m) => {',
        '    postMessage({ reply: m.data, dep, depTag, metaUrl, href: location.href });',
        '    ws.close();',
        '  };',
        '  ws.onerror = () => postMessage({ error: "ws-error" });',
        '};',
      ].join('\\n'),
    },
    '/dir/shared-classic.js': {
      type: 'text/javascript; charset=utf-8',
      body: [
        'let count = 0;',
        'onconnect = (e) => {',
        '  const id = ++count;',
        '  const port = e.ports[0];',
        '  port.onmessage = (ev) => {',
        '    const ws = new WebSocket("../ws-shared-c", "demo");',
        '    ws.onopen = () => ws.send(ev.data + "#" + id);',
        '    ws.onmessage = (m) => { port.postMessage({ id, reply: m.data }); ws.close(); };',
        '    ws.onerror = () => port.postMessage({ id, error: "ws-error" });',
        '  };',
        '};',
      ].join('\\n'),
    },
    '/dir/shared-module.js': {
      type: 'text/javascript; charset=utf-8',
      body: [
        'import { depTag } from "./helper-mod.js";',
        'let count = 0;',
        'onconnect = (e) => {',
        '  const id = ++count;',
        '  const port = e.ports[0];',
        '  const ws = new WebSocket(new URL("../ws-shared-m", import.meta.url), "demo");',
        '  ws.onopen = () => ws.send(depTag + "#" + id);',
        '  ws.onmessage = (m) => { port.postMessage({ id, reply: m.data, metaUrl: import.meta.url }); ws.close(); };',
        '  ws.onerror = () => port.postMessage({ id, error: "ws-error" });',
        '};',
      ].join('\\n'),
    },
    '/dir/worker-parent.js': {
      type: 'text/javascript; charset=utf-8',
      body: [
        'onmessage = (e) => {',
        '  const wsUrl = e.data;',
        '  const code = "const ws = new WebSocket(" + JSON.stringify(wsUrl) + ", \\\\"demo\\\\");" +',
        '    "ws.onopen = () => ws.send(\\\\"nested-from-http\\\\");" +',
        '    "ws.onmessage = (m) => { postMessage(m.data); ws.close(); };" +',
        '    "ws.onerror = () => postMessage(\\\\"error\\\\");";',
        '  const u = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));',
        '  const child = new Worker(u);',
        '  URL.revokeObjectURL(u);',
        '  child.onmessage = (m) => { postMessage(m.data); child.terminate(); };',
        '  child.onerror = (err) => postMessage("child-err:" + err.message);',
        '};',
      ].join('\\n'),
    },
  };

  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    const entry = files[pathname];
    if (!entry) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('missing');
      return;
    }
    const headers = { 'content-type': entry.type };
    if (entry.csp) headers['content-security-policy'] = entry.csp;
    if (entry.gzip) {
      const gz = zlib.gzipSync(Buffer.from(entry.body));
      headers['content-encoding'] = 'gzip';
      headers['content-length'] = String(gz.length);
      res.writeHead(200, headers).end(gz);
      return;
    }
    res.writeHead(200, headers).end(entry.body);
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const proto = req.headers['sec-websocket-protocol'];
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\\r\\n' +
      'Upgrade: websocket\\r\\n' +
      'Connection: Upgrade\\r\\n' +
      (proto ? 'Sec-WebSocket-Protocol: ' + proto.split(',')[0].trim() + '\\r\\n' : '') +
      'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n'
    );
    socket.on('error', () => {});
    socket.once('data', (frame) => {
      const len = frame[1] & 0x7f;
      const mask = frame.subarray(2, 6);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = frame[6 + i] ^ mask[i & 3];
      const reply = Buffer.from('echo:' + payload.toString('utf8') + '@' + req.url);
      socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
    });
  });

  server.listen(3000, '127.0.0.1');
`;

for (const mode of ['origin', 'prefix'] as const) {
  test(`bridges WebSockets from Worker and SharedWorker in ${mode} preview mode`, async ({
    page,
  }) => {
    const ext = await startExternalWsServer();
    const previewPort = Number(process.env.PREVIEW_PORT || '6173');
    const originTemplate = `http://{container}-{port}.localhost:${previewPort}`;
    try {
      await page.goto('/');
      const previewUrl = await page.evaluate(
        async ({ mode, originTemplate, serverSrc }) => {
          const runtimeUrl = '/runtime.js';
          const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
          const container = await BrowserContainer.boot(
            mode === 'origin' ? { preview: { origin: originTemplate } } : {},
          );
          Reflect.set(window, '__testContainer', container);
          await container.mount({ '/server.cjs': serverSrc });
          await container.spawn('node', ['/server.cjs']);
          const url = await container.preview(3000, { webSocket: true });
          const frame = document.createElement('iframe');
          frame.id = 'preview';
          frame.src = url;
          document.body.append(frame);
          return url;
        },
        { mode, originTemplate, serverSrc: GUEST_SERVER },
      );

      const frameHandle = await page.$('#preview');
      const frame = await frameHandle!.contentFrame();
      await frame!.waitForSelector('#ready');

      const out = await frame!.evaluate(
        async ({ extUrl }) => {
          const limit = <T>(p: Promise<T>, label: string): Promise<T> =>
            Promise.race([
              p,
              new Promise<T>((_r, rej) =>
                setTimeout(() => rej(new Error(`timeout: ${label}`)), 8000),
              ),
            ]);
          const wsBase = new URL('ws', location.href).href.replace(/^http/, 'ws');
          const mkBlob = (code: string, type = 'text/javascript') =>
            URL.createObjectURL(new Blob([code], type ? { type } : undefined));

          // 1. Page WebSocket
          const pageWs = await limit(
            new Promise<string>((resolve) => {
              const s = new WebSocket(wsBase + '?from=page', 'demo');
              s.onopen = () => s.send('pg');
              s.onmessage = (e) => {
                resolve(String(e.data));
                s.close();
              };
              s.onerror = () => resolve('error');
            }),
            'pageWs',
          );

          // 2. blob: Worker classic + immediate revoke + early postMessage + instanceof
          const blobWClassicUrl = mkBlob(`
            const seen = [];
            onmessage = (e) => {
              seen.push(e.data);
              const s = new WebSocket(${JSON.stringify(wsBase + '?from=bwc')}, 'demo');
              s.onopen = () => s.send(String(e.data));
              s.onmessage = (m) => { postMessage({ reply: m.data, seen, proto: s.protocol }); s.close(); };
              s.onerror = () => postMessage({ error: 'ws-error' });
            };
          `);
          const bwc = new Worker(blobWClassicUrl);
          URL.revokeObjectURL(blobWClassicUrl);
          const bwcIsInstance = bwc instanceof Worker;
          bwc.postMessage('early-c');
          const blobWClassic = await limit(
            new Promise<Record<string, unknown>>((resolve) => {
              bwc.onmessage = (e) => {
                resolve(e.data as Record<string, unknown>);
                bwc.terminate();
              };
              bwc.onerror = (e) => resolve({ error: e.message });
            }),
            'blobWClassic',
          );

          // 3. blob: Worker classic with empty MIME type
          const emptyMimeUrl = mkBlob(
            `const s = new WebSocket(${JSON.stringify(wsBase + '?from=empty')}, 'demo');
             s.onopen = () => s.send('em');
             s.onmessage = (m) => { postMessage(m.data); s.close(); };
             s.onerror = () => postMessage('error');`,
            '',
          );
          const emptyMime = await limit(
            new Promise<string>((resolve) => {
              const w = new Worker(emptyMimeUrl);
              URL.revokeObjectURL(emptyMimeUrl);
              w.onmessage = (e) => {
                resolve(String(e.data));
                w.terminate();
              };
              w.onerror = (e) => resolve('err:' + e.message);
            }),
            'emptyMime',
          );

          // 4. blob: Worker module + immediate revoke + early postMessage
          const blobWModUrl = mkBlob(`
            const seen = [];
            self.addEventListener('message', (e) => {
              seen.push(e.data);
              const s = new WebSocket(${JSON.stringify(wsBase + '?from=bwm')}, 'demo');
              s.onopen = () => s.send(String(e.data));
              s.onmessage = (m) => { postMessage({ reply: m.data, seen }); s.close(); };
              s.onerror = () => postMessage({ error: 'ws-error' });
            });
          `);
          const bwm = new Worker(blobWModUrl, { type: 'module' });
          URL.revokeObjectURL(blobWModUrl);
          bwm.postMessage('early-m');
          const blobWModule = await limit(
            new Promise<Record<string, unknown>>((resolve) => {
              bwm.onmessage = (e) => {
                resolve(e.data as Record<string, unknown>);
                bwm.terminate();
              };
              bwm.onerror = (e) => resolve({ error: e.message });
            }),
            'blobWModule',
          );

          // 5. blob: SharedWorker classic WITHOUT calling port.start() in worker + immediate revoke
          const bswNoStartUrl = mkBlob(`
            onconnect = (e) => {
              const p = e.ports[0];
              const s = new WebSocket(${JSON.stringify(wsBase + '?from=bsw-ns')}, 'demo');
              s.onopen = () => s.send('ns');
              s.onmessage = (m) => { p.postMessage(m.data); s.close(); };
              s.onerror = () => p.postMessage('error');
            };
          `);
          const bswNs = new SharedWorker(bswNoStartUrl);
          URL.revokeObjectURL(bswNoStartUrl);
          const bswIsInstance = bswNs instanceof SharedWorker;
          const blobSWNoStart = await limit(
            new Promise<string>((resolve) => {
              bswNs.port.onmessage = (e) => {
                resolve(String(e.data));
                bswNs.port.close();
              };
              bswNs.onerror = (e) => resolve('err:' + e.message);
            }),
            'blobSWNoStart',
          );

          // 6. blob: SharedWorker classic Vite-style (strict prologue + addEventListener + early postMessage)
          const bswViteUrl = mkBlob(
            `"use strict";
            self.addEventListener('connect', (e) => {
              const port = e.ports[0];
              const seen = [];
              port.addEventListener('message', (ev) => seen.push(ev.data));
              port.start();
              const s = new WebSocket(${JSON.stringify(wsBase + '?from=bsw-vite')}, 'demo');
              s.addEventListener('open', () => s.send('ping'));
              s.addEventListener('message', (m) => {
                port.postMessage({ reply: m.data, seen });
                s.close();
              });
              s.addEventListener('error', () => port.postMessage({ error: 'ws-error' }));
            });`,
            'application/javascript',
          );
          const bswVite = new SharedWorker(bswViteUrl);
          const blobSWVite = await limit(
            new Promise<Record<string, unknown>>((resolve) => {
              bswVite.port.addEventListener('message', (e) => {
                resolve(e.data as Record<string, unknown>);
                bswVite.port.close();
              });
              bswVite.port.postMessage({ visibility: 'visible' });
              bswVite.port.start();
            }),
            'blobSWVite',
          );
          URL.revokeObjectURL(bswViteUrl);

          // 7. blob: SharedWorker classic with async onmessage registration (buffered early messages)
          const bswAsyncUrl = mkBlob(`
            onconnect = async (e) => {
              const p = e.ports[0];
              await new Promise((r) => setTimeout(r, 40));
              const seen = [];
              p.onmessage = (ev) => {
                seen.push(ev.data);
                if (seen.length === 2) p.postMessage(seen);
              };
            };
          `);
          const bswAsync = new SharedWorker(bswAsyncUrl);
          bswAsync.port.postMessage('first');
          bswAsync.port.postMessage('second');
          const blobSWAsync = await limit(
            new Promise<string[]>((resolve) => {
              bswAsync.port.onmessage = (e) => {
                resolve(e.data as string[]);
                bswAsync.port.close();
              };
            }),
            'blobSWAsync',
          );
          URL.revokeObjectURL(bswAsyncUrl);

          // 8. blob: SharedWorker module + immediate revoke
          const bswModUrl = mkBlob(`
            onconnect = (e) => {
              const p = e.ports[0];
              const s = new WebSocket(${JSON.stringify(wsBase + '?from=bsw-mod')}, 'demo');
              s.onopen = () => s.send('bm');
              s.onmessage = (m) => { p.postMessage(m.data); s.close(); };
              s.onerror = () => p.postMessage('error');
            };
          `);
          const bswMod = new SharedWorker(bswModUrl, { type: 'module' });
          URL.revokeObjectURL(bswModUrl);
          const blobSWModule = await limit(
            new Promise<string>((resolve) => {
              bswMod.port.onmessage = (e) => {
                resolve(String(e.data));
                bswMod.port.close();
              };
              bswMod.onerror = (e) => resolve('err:' + e.message);
            }),
            'blobSWModule',
          );

          // 9. blob: SharedWorker deduplication by (url, name), including child iframe
          const bswDedupUrl = mkBlob(`
            let n = 0;
            onconnect = (e) => { e.ports[0].postMessage(++n); };
          `);
          const readOnce = (sw: SharedWorker) =>
            new Promise<number>((resolve) => {
              sw.port.onmessage = (e) => resolve(Number(e.data));
            });
          const d1 = new SharedWorker(bswDedupUrl, 'grp');
          const d1n = await limit(readOnce(d1), 'd1');
          const d2 = new SharedWorker(bswDedupUrl, 'grp');
          const d2n = await limit(readOnce(d2), 'd2');
          const dOther = new SharedWorker(bswDedupUrl, 'other');
          const dOtherN = await limit(readOnce(dOther), 'dOther');

          const childFrame = document.createElement('iframe');
          childFrame.src = new URL('child.html', location.href).href;
          document.body.append(childFrame);
          await limit(
            new Promise<void>((resolve) =>
              childFrame.addEventListener('load', () => resolve(), { once: true }),
            ),
            'childLoad',
          );
          const childWin = childFrame.contentWindow as Window & {
            SharedWorker: typeof SharedWorker;
          };
          const d3 = new childWin.SharedWorker(bswDedupUrl, 'grp');
          const d3n = await limit(readOnce(d3), 'd3');
          d1.port.close();
          d2.port.close();
          d3.port.close();
          dOther.port.close();
          URL.revokeObjectURL(bswDedupUrl);

          // 10. HTTP Worker classic (strict mode, relative importScripts, location.href, relative WS)
          const hwcUrl = new URL('dir/worker-classic.js', location.href).href;
          const hwc = new Worker(hwcUrl);
          hwc.postMessage('hc');
          const httpWClassic = await limit(
            new Promise<Record<string, unknown>>((resolve) => {
              hwc.onmessage = (e) => {
                resolve(e.data as Record<string, unknown>);
                hwc.terminate();
              };
              hwc.onerror = (e) => resolve({ error: e.message });
            }),
            'httpWClassic',
          );

          // 11. HTTP Worker classic (gzip-compressed)
          const hwg = new Worker(new URL('dir/worker-classic-gz.js', location.href));
          const httpWGz = await limit(
            new Promise<string>((resolve) => {
              hwg.onmessage = (e) => {
                resolve(String(e.data));
                hwg.terminate();
              };
              hwg.onerror = (e) => resolve('err:' + e.message);
            }),
            'httpWGz',
          );

          // 12. HTTP Worker module (import.meta.url, relative import opening WS at top level)
          const hwmUrl = new URL('dir/worker-module.js', location.href).href;
          const hwm = new Worker(new URL(hwmUrl), { type: 'module' });
          hwm.postMessage('hm');
          const httpWModule = await limit(
            new Promise<Record<string, unknown>>((resolve) => {
              hwm.onmessage = (e) => {
                resolve(e.data as Record<string, unknown>);
                hwm.terminate();
              };
              hwm.onerror = (e) => resolve({ error: e.message });
            }),
            'httpWModule',
          );

          // 13. HTTP SharedWorker classic: shared across child & parent, survives child removal
          const hswcUrl = new URL('dir/shared-classic.js', location.href).href;
          const hswcChild = new childWin.SharedWorker(hswcUrl, 'http-grp');
          const hswc1 = await limit(
            new Promise<Record<string, unknown>>((resolve) => {
              hswcChild.port.onmessage = (e) => resolve(e.data as Record<string, unknown>);
              hswcChild.port.postMessage('c');
            }),
            'hswc1',
          );
          const hswcParent = new SharedWorker(hswcUrl, 'http-grp');
          childFrame.remove();
          await new Promise((r) => setTimeout(r, 50));
          const hswc2 = await limit(
            new Promise<Record<string, unknown>>((resolve) => {
              hswcParent.port.onmessage = (e) => resolve(e.data as Record<string, unknown>);
              hswcParent.port.postMessage('p');
            }),
            'hswc2',
          );
          hswcParent.port.close();

          // 14. HTTP SharedWorker module
          const hswmUrl = new URL('dir/shared-module.js', location.href).href;
          const hswm = new SharedWorker(hswmUrl, { type: 'module', name: 'http-mod' });
          const httpSWModule = await limit(
            new Promise<Record<string, unknown>>((resolve) => {
              hswm.port.onmessage = (e) => {
                resolve(e.data as Record<string, unknown>);
                hswm.port.close();
              };
              hswm.onerror = (e) => resolve({ error: e.message });
            }),
            'httpSWModule',
          );

          // 15. Nested workers: blob -> blob, HTTP -> blob, blob module -> HTTP
          const nestedBlobUrl = mkBlob(`
            const inner = URL.createObjectURL(new Blob([
              "const s = new WebSocket(" + ${JSON.stringify(JSON.stringify(wsBase + '?from=nb'))} + ", 'demo');" +
              "s.onopen = () => s.send('nb');" +
              "s.onmessage = (m) => { postMessage(m.data); s.close(); };" +
              "s.onerror = () => postMessage('error');"
            ], { type: 'text/javascript' }));
            const w = new Worker(inner);
            URL.revokeObjectURL(inner);
            w.onmessage = (e) => { postMessage(e.data); w.terminate(); };
            w.onerror = (e) => postMessage('err:' + e.message);
          `);
          const nestedBlob = await limit(
            new Promise<string>((resolve) => {
              const w = new Worker(nestedBlobUrl);
              URL.revokeObjectURL(nestedBlobUrl);
              w.onmessage = (e) => {
                resolve(String(e.data));
                w.terminate();
              };
              w.onerror = (e) => resolve('err:' + e.message);
            }),
            'nestedBlob',
          );

          const nestedFromHttp = await limit(
            new Promise<string>((resolve) => {
              const w = new Worker(new URL('dir/worker-parent.js', location.href));
              w.onmessage = (e) => {
                resolve(String(e.data));
                w.terminate();
              };
              w.onerror = (e) => resolve('err:' + e.message);
              w.postMessage(wsBase + '?from=nh');
            }),
            'nestedFromHttp',
          );

          const nestedModToHttpUrl = mkBlob(`
            const w = new Worker(${JSON.stringify(new URL('dir/worker-classic-gz.js', location.href).href)});
            w.onmessage = (e) => { postMessage(e.data); w.terminate(); };
            w.onerror = (e) => postMessage('err:' + e.message);
          `);
          const nestedModToHttp = await limit(
            new Promise<string>((resolve) => {
              const w = new Worker(nestedModToHttpUrl, { type: 'module' });
              URL.revokeObjectURL(nestedModToHttpUrl);
              w.onmessage = (e) => {
                resolve(String(e.data));
                w.terminate();
              };
              w.onerror = (e) => resolve('err:' + e.message);
            }),
            'nestedModToHttp',
          );

          // 16. External WebSocket stays native in Worker and SharedWorker
          const extWUrl = mkBlob(`
            const s = new WebSocket(${JSON.stringify(extUrl)});
            s.onopen = () => s.send('w');
            s.onmessage = (m) => { postMessage(m.data); s.close(); };
            s.onerror = () => postMessage('error');
          `);
          const extWorker = await limit(
            new Promise<string>((resolve) => {
              const w = new Worker(extWUrl);
              URL.revokeObjectURL(extWUrl);
              w.onmessage = (e) => {
                resolve(String(e.data));
                w.terminate();
              };
            }),
            'extWorker',
          );
          const extSWUrl = mkBlob(`
            onconnect = (e) => {
              const p = e.ports[0];
              const s = new WebSocket(${JSON.stringify(extUrl)});
              s.onopen = () => s.send('sw');
              s.onmessage = (m) => { p.postMessage(m.data); s.close(); };
              s.onerror = () => p.postMessage('error');
            };
          `);
          const extShared = await limit(
            new Promise<string>((resolve) => {
              const w = new SharedWorker(extSWUrl);
              URL.revokeObjectURL(extSWUrl);
              w.port.onmessage = (e) => {
                resolve(String(e.data));
                w.port.close();
              };
            }),
            'extShared',
          );

          // 17. fetch() of a worker script returns unmodified source
          const fetchedWorkerSrc = await (await fetch(hwcUrl)).text();

          // 18. Invalid constructor args & relative WS inside blob: worker
          const errName = (fn: () => unknown) => {
            try {
              fn();
              return 'none';
            } catch (e) {
              return (e as Error).name;
            }
          };
          const errors = {
            workerNoArgs: errName(() => new (Worker as unknown as new () => Worker)()),
            sharedNoArgs: errName(() => new (SharedWorker as unknown as new () => SharedWorker)()),
            workerBadType: errName(() => new Worker(hwcUrl, { type: 'bad' as WorkerType })),
            workerStrOpt: errName(() => new Worker(hwcUrl, 'bad' as unknown as WorkerOptions)),
            workerCrossOrigin: errName(() => new Worker('http://other.invalid/w.js')),
          };
          const relErrUrl = mkBlob(`
            try { new WebSocket('/rel'); postMessage('none'); }
            catch (e) { postMessage(e.name); }
          `);
          const blobRelWsErr = await limit(
            new Promise<string>((resolve) => {
              const w = new Worker(relErrUrl);
              URL.revokeObjectURL(relErrUrl);
              w.onmessage = (e) => {
                resolve(String(e.data));
                w.terminate();
              };
            }),
            'blobRelWsErr',
          );

          return {
            pageWs,
            bwcIsInstance,
            blobWClassic,
            emptyMime,
            blobWModule,
            bswIsInstance,
            blobSWNoStart,
            blobSWVite,
            blobSWAsync,
            blobSWModule,
            dedup: [d1n, d2n, dOtherN, d3n],
            hwcUrl,
            httpWClassic,
            httpWGz,
            hwmUrl,
            httpWModule,
            hswc1,
            hswc2,
            hswmUrl,
            httpSWModule,
            nestedBlob,
            nestedFromHttp,
            nestedModToHttp,
            extWorker,
            extShared,
            fetchedStartsStrict: fetchedWorkerSrc.startsWith('"use strict";\nconst isStrict'),
            errors,
            blobRelWsErr,
          };
        },
        { extUrl: ext.url },
      );

      expect(out.pageWs).toBe('echo:pg@/ws?from=page');
      expect(out.bwcIsInstance).toBe(true);
      expect(out.blobWClassic).toEqual({
        reply: 'echo:early-c@/ws?from=bwc',
        seen: ['early-c'],
        proto: 'demo',
      });
      expect(out.emptyMime).toBe('echo:em@/ws?from=empty');
      expect(out.blobWModule).toEqual({
        reply: 'echo:early-m@/ws?from=bwm',
        seen: ['early-m'],
      });
      expect(out.bswIsInstance).toBe(true);
      expect(out.blobSWNoStart).toBe('echo:ns@/ws?from=bsw-ns');
      expect(out.blobSWVite).toEqual({
        reply: 'echo:ping@/ws?from=bsw-vite',
        seen: [{ visibility: 'visible' }],
      });
      expect(out.blobSWAsync).toEqual(['first', 'second']);
      expect(out.blobSWModule).toBe('echo:bm@/ws?from=bsw-mod');
      expect(out.dedup).toEqual([1, 2, 1, 3]);
      expect(out.httpWClassic).toEqual({
        reply: 'echo:hc@/dir/ws-rel?from=http-classic',
        isStrict: true,
        helper: 'classic-helper',
        href: out.hwcUrl,
        seen: ['hc'],
      });
      expect(out.httpWGz).toBe('echo:gz@/dir/ws-gz');
      expect(out.httpWModule).toEqual({
        reply: 'echo:hm@/ws-mod',
        dep: 'echo:from-dep@/ws-dep',
        depTag: 'mod-helper',
        metaUrl: out.hwmUrl,
        href: out.hwmUrl,
      });
      expect(out.hswc1).toEqual({ id: 1, reply: 'echo:c#1@/ws-shared-c' });
      expect(out.hswc2).toEqual({ id: 2, reply: 'echo:p#2@/ws-shared-c' });
      expect(out.httpSWModule).toEqual({
        id: 1,
        reply: 'echo:mod-helper#1@/ws-shared-m',
        metaUrl: out.hswmUrl,
      });
      expect(out.nestedBlob).toBe('echo:nb@/ws?from=nb');
      expect(out.nestedFromHttp).toBe('echo:nested-from-http@/ws?from=nh');
      expect(out.nestedModToHttp).toBe('echo:gz@/dir/ws-gz');
      expect(out.extWorker).toBe('ext:w');
      expect(out.extShared).toBe('ext:sw');
      expect(out.fetchedStartsStrict).toBe(true);
      expect(out.errors).toEqual({
        workerNoArgs: 'TypeError',
        sharedNoArgs: 'TypeError',
        workerBadType: 'TypeError',
        workerStrOpt: 'TypeError',
        workerCrossOrigin: 'SecurityError',
      });
      expect(out.blobRelWsErr).toBe('SyntaxError');

      // 19. CSP checks: script-src 'self' (without blob:) + worker-src 'self' blob:, and worker-src 'self'
      await frame!.goto(new URL('csp-blob.html', previewUrl).href);
      await frame!.waitForSelector('#ready');
      const cspBlob = await frame!.evaluate(async () => {
        const wsBase = new URL('ws', location.href).href.replace(/^http/, 'ws');
        const run = (mod: boolean) =>
          Promise.race([
            new Promise<string>((resolve) => {
              const u = URL.createObjectURL(
                new Blob(
                  [
                    `const s = new WebSocket(${JSON.stringify(wsBase + '?csp=' + mod)}, 'demo');
                     s.onopen = () => s.send('ok');
                     s.onmessage = (m) => { postMessage(m.data); s.close(); };
                     s.onerror = () => postMessage('ws-error');`,
                  ],
                  { type: 'text/javascript' },
                ),
              );
              const w = new Worker(u, mod ? { type: 'module' } : undefined);
              URL.revokeObjectURL(u);
              w.onmessage = (e) => {
                resolve(String(e.data));
                w.terminate();
              };
              w.onerror = (e) => resolve('err:' + e.message);
            }),
            new Promise<string>((resolve) =>
              setTimeout(() => resolve(`timeout:csp-blob-${mod}`), 5000),
            ),
          ]);
        return { classic: await run(false), mod: await run(true) };
      });
      expect(cspBlob).toEqual({
        classic: 'echo:ok@/ws?csp=false',
        mod: 'echo:ok@/ws?csp=true',
      });

      await frame!.goto(new URL('csp-self.html', previewUrl).href);
      await frame!.waitForSelector('#ready');
      const cspSelf = await frame!.evaluate(async () => {
        return Promise.race([
          new Promise<string>((resolve) => {
            const w = new Worker(new URL('dir/worker-classic-gz.js', location.href));
            w.onmessage = (e) => {
              resolve(String(e.data));
              w.terminate();
            };
            w.onerror = (e) => resolve('err:' + e.message);
          }),
          new Promise<string>((resolve) => setTimeout(() => resolve('timeout:csp-self'), 5000)),
        ]);
      });
      expect(cspSelf).toBe('echo:gz@/dir/ws-gz');
    } finally {
      await page
        .evaluate(async () => {
          document.getElementById('preview')?.remove();
          const c = Reflect.get(window, '__testContainer') as { teardown(): Promise<void> } | null;
          await c?.teardown();
        })
        .catch(() => {});
      await ext.close();
    }
  });
}

test('isolates prefix-mode worker WebSockets from sibling containers and the host page', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async (serverSrc) => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const c1 = await BrowserContainer.boot();
    const c2 = await BrowserContainer.boot();
    try {
      await c1.mount({ '/server.cjs': serverSrc });
      await c2.mount({ '/server.cjs': serverSrc });
      await c1.spawn('node', ['/server.cjs']);
      await c2.spawn('node', ['/server.cjs']);
      const u1 = await c1.preview(3000, { webSocket: true });
      const u2 = await c2.preview(3000, { webSocket: true });

      const f1 = document.createElement('iframe');
      f1.src = u1;
      document.body.append(f1);
      await new Promise<void>((r) => f1.addEventListener('load', () => r(), { once: true }));

      const w1 = f1.contentWindow as Window & {
        Worker: typeof Worker;
        URL: typeof URL;
        Blob: typeof Blob;
      };
      const c2WsUrl = new URL('ws', u2).href.replace(/^http/, 'ws');
      const c1WsUrl = new URL('ws', u1).href.replace(/^http/, 'ws');

      // Worker inside c1 must not reach c2's WebSocket route.
      const probe = (target: string, win: typeof w1) =>
        new Promise<string>((resolve) => {
          const u = win.URL.createObjectURL(
            new win.Blob(
              [
                `const s = new WebSocket(${JSON.stringify(target)}, 'demo');
                 s.onopen = () => { postMessage('open'); s.close(); };
                 s.onerror = () => postMessage('error');`,
              ],
              { type: 'text/javascript' },
            ),
          );
          const w = new win.Worker(u);
          win.URL.revokeObjectURL(u);
          w.onmessage = (e) => {
            resolve(String(e.data));
            w.terminate();
          };
          w.onerror = () => resolve('worker-error');
        });

      const c1ToC1 = await probe(c1WsUrl, w1);
      const c1ToC2 = await probe(c2WsUrl, w1);
      // Host page does not have preview-socket.js installed.
      const hostHasShim =
        Reflect.get(window.WebSocket, Symbol.for('inbrowser.previewSocket.installed')) !==
        undefined;
      const hostHasRegistry =
        Reflect.get(window, Symbol.for('inbrowser.previewSocket.shared')) !== undefined;
      f1.remove();
      return { c1ToC1, c1ToC2, hostHasShim, hostHasRegistry };
    } finally {
      await c1.teardown();
      await c2.teardown();
    }
  }, GUEST_SERVER);

  expect(res).toEqual({
    c1ToC1: 'open',
    c1ToC2: 'error',
    hostHasShim: false,
    hostHasRegistry: false,
  });
});
