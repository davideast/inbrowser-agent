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
