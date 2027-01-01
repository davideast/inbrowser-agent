import { describe, expect, it, vi } from 'vitest';
import { IncomingMessage, ServerResponse } from '../../src/http';
import type { Exchange } from '../../src/http-incoming';
import { PreviewCookieJar, pageCookieHeader } from '../../src/preview-cookies';
import { PreviewRelays } from '../../src/preview-relay';
import {
  type PreviewHeaders,
  compareOriginSite,
  normalizeFetchMetadata,
  normalizeRequestHeaders,
  readFrame,
  validPreviewUrl,
} from '../../src/preview-stream';
import { VERSION } from '../../src/protocol';
import { resolveResourcePolicy } from '../../src/resource-policy';

const reqBase = {
  id: 1,
  port: 3000,
  method: 'GET',
  url: '/',
  body: new Uint8Array(0),
  bodyLength: 0 as const,
};

function makeRes() {
  const heads: Array<{ status: number; headers: PreviewHeaders }> = [];
  const fails: unknown[] = [];
  let ended = false;
  const ex: Exchange = {
    consumed() {},
    head(status, headers) {
      heads.push({ status, headers });
    },
    data(_c, done) {
      done();
    },
    end() {
      ended = true;
    },
    fail(err) {
      fails.push(err);
    },
  };
  const req = new IncomingMessage({ ...reqBase, headers: {} }, undefined, ex);
  const res = new ServerResponse(req, ex);
  res.sendDate = false;
  return { req, res, heads, fails, ended: () => ended };
}

describe('readFrame and header hardening', () => {
  it('rejects SAB, oversized backing and non-zero offset views', () => {
    const base = { version: VERSION, type: 'data' };
    expect(
      readFrame({ ...base, bytes: new Uint8Array(new ArrayBuffer(10), 0, 1) }),
    ).toBeUndefined();
    expect(readFrame({ ...base, bytes: new Uint8Array(new ArrayBuffer(2), 1, 1) })).toBeUndefined();
    if (typeof SharedArrayBuffer !== 'undefined')
      expect(
        readFrame({ ...base, bytes: new Uint8Array(new SharedArrayBuffer(1)) }),
      ).toBeUndefined();
    expect(readFrame({ ...base, bytes: new Uint8Array(1) })?.type).toBe('data');
  });

  it('bounds and validates head headers and duplicate case', () => {
    expect(
      readFrame({ version: VERSION, type: 'head', status: 200, headers: { 'x-a': 'b\r\nc' } }),
    ).toBeUndefined();
    expect(
      readFrame({ version: VERSION, type: 'head', status: 200, headers: { A: '1', a: '2' } }),
    ).toBeUndefined();
    expect(
      readFrame(
        { version: VERSION, type: 'head', status: 200, headers: { big: 'x'.repeat(100) } },
        { maxHeaderBytes: 20 },
      ),
    ).toBeUndefined();
    const ok = readFrame({ version: VERSION, type: 'head', status: 200, headers: { Foo: 'bar' } });
    expect(ok?.type === 'head' && Object.getPrototypeOf(ok.headers)).toBeNull();
    expect(ok?.type === 'head' && ok.headers.foo).toBe('bar');
    expect(normalizeRequestHeaders({ Cookie: 'a', cookie: 'b' })).toBeUndefined();
    expect(normalizeRequestHeaders({ a: 1 })).toBeUndefined();
  });

  it('validates preview urls against control/hash/dot-escape forms', () => {
    expect(validPreviewUrl('/ok?a=1')).toBe(true);
    for (const bad of [
      'x',
      '/a#b',
      '/a b',
      '/a\nb',
      '/../etc',
      '/a/./b',
      '/\\x',
      '/' + 'a'.repeat(9000),
    ])
      expect(validPreviewUrl(bad)).toBe(false);
  });
});

describe('PreviewRelays guest boundary', () => {
  it('rejects forged privileged head fields and mismatched bodyLength end', async () => {
    const policy = resolveResourcePolicy();
    const relays = new PreviewRelays(policy);
    const cli = new MessageChannel();
    const gst = new MessageChannel();
    const seen: unknown[] = [];
    cli.port1.onmessage = (e) => seen.push(e.data);
    relays.open(1, cli.port2, gst.port1, false, 0);
    gst.port2.postMessage({
      version: VERSION,
      type: 'head',
      status: 200,
      headers: {},
      previewSocket: true,
    });
    await vi.waitFor(() => {
      expect(seen.some((m) => typeof m === 'object' && m && Reflect.get(m, 'status') === 502)).toBe(
        true,
      );
    });
    expect(relays.stats().lastFailure?.message).toMatch(/Forged/);

    const cli2 = new MessageChannel();
    const gst2 = new MessageChannel();
    const seen2: unknown[] = [];
    cli2.port1.onmessage = (e) => seen2.push(e.data);
    relays.open(1, cli2.port2, gst2.port1, false, 5);
    cli2.port1.postMessage({ version: VERSION, type: 'end' });
    await vi.waitFor(() => {
      expect(
        seen2.some((m) => typeof m === 'object' && m && Reflect.get(m, 'status') === 400),
      ).toBe(true);
    });
    cli.port1.close();
    gst.port2.close();
    cli2.port1.close();
    gst2.port2.close();
  });
});

describe('IncomingMessage header prototype safety', () => {
  it('handles constructor and __proto__ without crashing distinct folding', () => {
    const req = new IncomingMessage({
      ...reqBase,
      headers: { constructor: 'foo', toString: 'bar', 'X-Up': 'ok' },
    });
    expect(req.headers['x-up']).toBe('ok');
    expect(Object.getPrototypeOf(req.headersDistinct)).toBeNull();
    expect(req.headersDistinct.constructor).toEqual(['foo']);
    expect(req.headersDistinct.tostring).toEqual(['bar']);

    const bare = new IncomingMessage(null);
    bare.rawHeaders = ['constructor', 'x', '__proto__', 'y', 'a', '1', 'a', '2'];
    expect(bare.headers.constructor).toBe('x');
    expect(bare.headers.a).toBe('1, 2');
    expect(bare.headersDistinct.__proto__).toEqual(['y']);
  });
});

describe('ServerResponse hardening', () => {
  it('unrolls array writeHead and guards against bad chunk corrupting single and corked late headers', async () => {
    const a = makeRes();
    a.res.writeHead(200, [
      ['set-cookie', 'a=1'],
      ['set-cookie', 'b=2'],
      ['x-foo', 'bar'],
    ]);
    expect(() => a.res.writeHead(201)).toThrow(/already sent|after they are sent/i);
    expect(a.res.statusCode).toBe(200);
    await new Promise<void>((r) => a.res.end(r));
    expect(a.heads[0]?.headers['set-cookie']).toEqual(['a=1', 'b=2']);
    expect(Object.getPrototypeOf(a.heads[0]?.headers)).toBeNull();

    const b = makeRes();
    expect(() => b.res.end(123)).toThrow(/ERR_INVALID_ARG_TYPE|must be/);
    expect(b.res.headersSent).toBe(false);
    await new Promise<void>((r) => b.res.end('ok', r));
    expect(b.heads[0]?.headers['content-length']).toBe('2');

    const c = makeRes();
    let implicit = 0;
    const orig = c.res.writeHead.bind(c.res);
    c.res.writeHead = (...args: Parameters<typeof orig>) => {
      implicit++;
      return orig(...args);
    };
    c.res.cork();
    c.res.write('a');
    expect(c.res.headersSent).toBe(true);
    expect(implicit).toBe(1);
    expect(() => c.res.setHeader('x-late', 'yes')).toThrow();
    c.res.uncork();
    await new Promise<void>((r) => c.res.end(r));
    expect(c.heads[0]?.headers['x-late']).toBeUndefined();
  });

  it('rejects null/undefined/control/non-latin1 values and bad statusCode and 205 body', async () => {
    const ctx = makeRes();
    expect(() => ctx.res.setHeader('x', undefined)).toThrow(/undefined/);
    expect(() => ctx.res.setHeader('x', 'a\u0000b')).toThrow(/Invalid character/);
    expect(() => ctx.res.setHeader('x', '\u0100')).toThrow(/Invalid character/);
    ctx.res.setHeader('__proto__', 'ignored');
    ctx.res.statusCode = 999;
    expect(() => ctx.res.end('x')).toThrow(/Preview supports|status/i);
    ctx.res.statusCode = 205;
    await new Promise<void>((r) => ctx.res.end(r));
    expect(ctx.heads[0]?.headers.__proto__).toBeUndefined();
    expect(ctx.heads[0]?.headers['transfer-encoding']).toBeUndefined();
  });

  it('delivers ECANCELED to pending write callbacks on disconnect and surfaces write-after-end', async () => {
    const ex: Exchange = { consumed() {}, head() {}, data() {}, end() {}, fail() {} };
    const req = new IncomingMessage({ ...reqBase, headers: {} }, undefined, ex);
    const res = new ServerResponse(req, ex);
    let gotCode: unknown;
    res.write('abc', (err) => {
      gotCode = err && typeof err === 'object' ? Reflect.get(err, 'code') : undefined;
    });
    res._disconnect();
    expect(gotCode).toBe('ECANCELED');

    const d = makeRes();
    const errs: unknown[] = [];
    d.res.on('error', (e) => errs.push(Reflect.get(e as object, 'code')));
    d.res.end('ok');
    d.res.end('bad');
    await new Promise((r) => setTimeout(r, 10));
    expect(errs).toContain('ERR_STREAM_WRITE_AFTER_END');
    expect(d.ended()).toBe(true);
    expect(d.fails.every((f) => f === undefined)).toBe(true);
  });
});

describe('Cookie edge hardening', () => {
  it('clamps huge max-age, rejects case-insensitive bad prefixes and =a=b, ignores tossed domains', () => {
    const jar = new PreviewCookieJar('https://x.example.com');
    const ops = jar.store(
      ['ok=1; Max-Age=' + '9'.repeat(400), '__host-bad=y; Secure; Path=/sub', '=a=b'],
      '/',
      1000,
    );
    expect(ops).toHaveLength(1);
    expect(ops[0].op === 'set' && Number.isFinite(ops[0].expires)).toBe(true);
    const req = { path: '/', crossSite: false, navigation: false, method: 'GET' };
    expect(jar.header(req, 1000)).toBe('ok=1');

    // Cross-path held does not block unheld root page cookie on root request.
    jar.store(['scoped=1; HttpOnly; Path=/api'], '/', 1000);
    expect(jar.cookieHeader(req, 'scoped=root', 1000)).toBe('ok=1; scoped=root');

    expect(
      pageCookieHeader(
        [
          { name: 'host', value: '1', path: '/', sameSite: 'lax', domain: null },
          { name: 'toss', value: '2', path: '/', sameSite: 'lax', domain: 'example.com' },
        ],
        req,
      ),
    ).toBe('host=1');
  });
});

import { gzipSync } from 'node:zlib';
import { deriveFetchMetadata, previewFetch } from '../../src/preview-fetch';

describe('previewFetch gzip bomb and invalid reply', () => {
  it('bounds decoded bytes even when compressed fits, and sends error details on 504/invalid', async () => {
    const gz = new Uint8Array(gzipSync(Buffer.alloc(200_000)));
    expect(gz.length).toBeLessThan(1000);
    const policy = resolveResourcePolicy({ preview: { responseBytes: 4096 } });
    const resp = await previewFetch(new Request('http://localhost/'), {
      containerId: 'c',
      port: 3000,
      url: '/',
      assetBaseURL: 'http://localhost/',
      policy,
      alive: async () => true,
      send(_msg, transfer) {
        const p = transfer[0] as MessagePort;
        p.postMessage({
          version: VERSION,
          type: 'head',
          status: 200,
          headers: { 'content-encoding': 'gzip' },
        });
        p.postMessage({ version: VERSION, type: 'data', bytes: gz });
        p.postMessage({ version: VERSION, type: 'end' });
      },
    });
    expect(resp.status).toBe(200);
    await expect(resp.arrayBuffer()).rejects.toThrow(/budget|aborted/i);
  });

  it('produces CORP/COEP origin error responses for oversized/aborted paths', async () => {
    const policy = resolveResourcePolicy({ preview: { requestBodyBytes: 2 } });
    const resp = await previewFetch(
      new Request('http://localhost/', { method: 'POST', body: 'hello' }),
      {
        containerId: 'c',
        port: 3000,
        url: '/',
        assetBaseURL: 'http://localhost/',
        policy,
        mode: 'origin',
        alive: async () => true,
        send() {},
      },
    );
    expect(resp.status).toBe(413);
    expect(resp.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(resp.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
  });
});

import { Duplex } from 'readable-stream/lib/stream.js';
import { Agent as SocketAgent, createHttpClient } from '../../src/http-client';
import { PortSocket } from '../../src/port-socket';
import { HeadInjector } from '../../src/preview-inject';

describe('regression guards', () => {
  it('allows backslash in preview query but rejects encoded dot segments', () => {
    const u = new URL('http://x/?path=C:\\foo');
    expect(validPreviewUrl(u.pathname + u.search)).toBe(true);
    expect(validPreviewUrl('/app/%2e%2e/pub')).toBe(false);
    expect(validPreviewUrl('/.%2E/')).toBe(false);
  });

  it('defers port-socket ack past hwm so a subsequent 1 MiB chunk does not E2BIG', async () => {
    const { port1, port2 } = new MessageChannel();
    const sock = new PortSocket(port1);
    const acks: number[] = [];
    const errors: unknown[] = [];
    sock.on('error', (e) => errors.push(e));
    port2.onmessage = (ev: MessageEvent) => {
      if (ev.data.type === 'ack') acks.push(ev.data.id);
    };
    sock.on('readable', () => {});
    await new Promise((r) => setTimeout(r, 5));
    port2.postMessage({ version: VERSION, type: 'bytes', id: 1, bytes: new Uint8Array(70_000) });
    await new Promise((r) => setTimeout(r, 20));
    expect(acks).toEqual([]);
    let total = 0;
    let chunk: Buffer | null;
    while ((chunk = sock.read() as Buffer | null)) total += chunk.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(acks).toEqual([1]);
    port2.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 2,
      bytes: new Uint8Array(1024 * 1024),
    });
    await new Promise((r) => setTimeout(r, 20));
    while ((chunk = sock.read() as Buffer | null)) total += chunk.length;
    expect(total).toBe(70_000 + 1024 * 1024);
    expect(errors).toEqual([]);
    expect(sock.destroyed).toBe(false);
    sock.destroy();
    port2.close();
  });

  it('snapshots writeHead against post-headersSent drift and mutated arrays', async () => {
    const { res, heads } = makeRes();
    const cookies = ['a=1'];
    res.setHeader('set-cookie', cookies);
    res.writeHead(200);
    res.statusCode = 404;
    cookies[0] = 'bad\nx';
    await new Promise<void>((resolve) => res.end('ok', resolve));
    expect(heads[0]).toMatchObject({ status: 200 });
    expect(heads[0].headers['set-cookie']).toEqual(['a=1']);
  });

  it('rejects glued socket-client status/CR leftovers and forwards abort to response with ECONNRESET', async () => {
    const client = createHttpClient(
      () => {},
      () => {},
    );
    class BadAgent extends SocketAgent {
      override createConnection(): Duplex {
        const d = new Duplex({
          read() {},
          write(_c, _e, cb) {
            queueMicrotask(() => {
              d.push(Buffer.from('HTTP/1.1 2001\r\n\r\n'));
              d.push(null);
            });
            cb();
          },
        });
        return d;
      }
    }
    const code = await new Promise<unknown>((resolve) => {
      const req = client.get({ agent: new BadAgent(), hostname: 'localhost' }, () => resolve('ok'));
      req.on('error', (err: NodeJS.ErrnoException) => resolve(err.code));
    });
    expect(code).toBe('EPROTO');

    const bigBody = Buffer.alloc(1024, 97);
    class OkAgent extends SocketAgent {
      override createConnection(): Duplex {
        const d = new Duplex({
          read() {},
          write(_c, _e, cb) {
            queueMicrotask(() => {
              d.push(
                Buffer.concat([
                  Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${bigBody.length}\r\n\r\n`),
                  bigBody,
                ]),
              );
            });
            cb();
          },
        });
        return d;
      }
    }
    const evs: string[] = [];
    await new Promise<void>((resolve) => {
      const req = client.get(
        { agent: new OkAgent(), hostname: 'localhost' },
        (res: IncomingMessage) => {
          res.on('data', () => {
            evs.push(`d:${String(req.destroyed)}:${String(res.complete)}`);
            req.destroy(new Error('big'));
          });
          res.on('error', (e: NodeJS.ErrnoException) => evs.push(`re:${e.code}`));
          res.on('end', () => evs.push('end'));
          res.on('close', () => {
            evs.push(`rc:${String(res.aborted)}`);
            setTimeout(resolve, 20);
          });
        },
      );
      req.on('error', (e: Error) => evs.push(`rq:${e.message}`));
    });
    expect(evs).toContain('d:false:false');
    expect(evs).toContain('rq:big');
    expect(evs).toContain('re:ECONNRESET');
    expect(evs).toContain('rc:true');
    expect(evs).not.toContain('end');
  });

  it('bounds async-engine inflate unconsumed and still injects non-redirect 300 navigate', async () => {
    const gz = new Uint8Array(gzipSync(Buffer.alloc(16 * 1024 * 1024)));
    expect(gz.byteLength).toBeGreaterThan(16_000);
    const window = 2048;
    let sent = 0;
    let inflight = 0;
    let ended = false;
    let openPort: MessagePort | undefined;
    const pump = () => {
      if (!openPort) return;
      while (sent < gz.byteLength && inflight < window) {
        const next = Math.min(gz.byteLength, sent + (window - inflight));
        openPort.postMessage({ version: VERSION, type: 'data', bytes: gz.slice(sent, next) });
        inflight += next - sent;
        sent = next;
      }
      if (sent >= gz.byteLength && !ended) {
        ended = true;
        openPort.postMessage({ version: VERSION, type: 'end' });
      }
    };
    const resp = await previewFetch(new Request('http://localhost/'), {
      containerId: 'c',
      port: 3000,
      url: '/',
      assetBaseURL: 'http://localhost/',
      policy: resolveResourcePolicy({ preview: { responseWindowBytes: window } }),
      alive: async () => true,
      send(_msg, transfer) {
        openPort = transfer[0] as MessagePort;
        openPort.onmessage = (ev: MessageEvent) => {
          if (ev.data.type === 'credit') {
            inflight -= ev.data.bytes;
            pump();
          }
        };
        openPort.postMessage({
          version: VERSION,
          type: 'head',
          status: 200,
          headers: { 'content-encoding': 'gzip' },
        });
        pump();
      },
    });
    // Without pulling the body, gated startRead plus withheld over-window
    // credits stall well before end-of-stream even on loaded async inflate.
    await new Promise((r) => setTimeout(r, 150));
    expect(ended).toBe(false);
    expect(sent).toBeLessThan(gz.byteLength);
    // Draining unblocks decode and credits through to clean completion.
    const reader = resp.body!.getReader();
    let total = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
    }
    expect(total).toBe(16 * 1024 * 1024);
    expect(ended).toBe(true);
    openPort?.close();

    const nav = new Request('http://localhost/redir');
    Object.defineProperty(nav, 'mode', { value: 'navigate' });
    const resp300 = await previewFetch(nav, {
      containerId: 'c',
      port: 3000,
      url: '/redir',
      assetBaseURL: 'http://localhost/',
      policy: resolveResourcePolicy(),
      alive: async () => true,
      send(_msg, transfer) {
        const p = transfer[0] as MessagePort;
        p.postMessage({
          version: VERSION,
          type: 'head',
          status: 300,
          headers: { 'content-type': 'text/html', location: '/other' },
          previewSocket: true,
        });
        p.postMessage({
          version: VERSION,
          type: 'data',
          bytes: new TextEncoder().encode('<html><head></head></html>'),
        });
        p.postMessage({ version: VERSION, type: 'end' });
      },
    });
    expect(await resp300.text()).toContain('preview-socket.js');
  }, 30_000);

  it('passes through UTF-16 BOM and incrementally scans trickled prelude linearly', () => {
    const u16 = new HeadInjector('<script></script>');
    expect(u16.write(new Uint8Array([0xff]))).toEqual([]);
    const out = u16.write(new Uint8Array([0xfe, 0x3c, 0x00]));
    expect(out).toEqual([new Uint8Array([0xff, 0xfe, 0x3c, 0x00])]);
    expect(u16.end()).toEqual([]);

    const trickled = new HeadInjector('<S>');
    const start = Date.now();
    trickled.write(new TextEncoder().encode('<!--'));
    for (let i = 0; i < 20000; i++) expect(trickled.write(new Uint8Array([0x20]))).toEqual([]);
    const res = trickled.write(new TextEncoder().encode('--><head>'));
    expect(Date.now() - start).toBeLessThan(2000);
    expect(new TextDecoder().decode(res[0]).endsWith('<head><S>')).toBe(true);
  });

  it('acks mirror tombstones for post-delete re-sets and scopes tombstones by path', () => {
    const jar = new PreviewCookieJar('https://preview.example.test');
    const t0 = 1_700_000_000_000;
    const req = (path: string) => ({ path, crossSite: false, navigation: false, method: 'GET' });
    jar.store(['foo=bar; Path=/'], '/', t0, 'a1');
    expect(jar.store(['foo=; Path=/; Max-Age=0'], '/', t0 + 1, 'a2')).toEqual([
      { op: 'delete', name: 'foo', path: '/' },
    ]);
    expect(jar.cookieHeader(req('/'), 'foo=bar', t0 + 2)).toBeUndefined();
    jar.ackMirror('a2');
    expect(jar.cookieHeader(req('/'), 'foo=bar', t0 + 3)).toBe('foo=bar');

    // Other-path set/clear does not clobber a root tombstone and does not suppress non-matching requests.
    jar.store(['foo=bar; Path=/'], '/', t0 + 10);
    jar.store(['foo=; Path=/; Max-Age=0'], '/', t0 + 11);
    jar.store(['foo=x; Path=/other'], '/', t0 + 12);
    expect(jar.cookieHeader(req('/'), 'foo=bar', t0 + 13)).toBeUndefined();
  });

  it('closes relays by unpreview port with typed synthetic head', async () => {
    const relays = new PreviewRelays(resolveResourcePolicy());
    const c = new MessageChannel();
    const g = new MessageChannel();
    const got = new Promise<Record<string, unknown>>((resolve) => {
      c.port1.onmessage = (ev: MessageEvent) => {
        if (ev.data.type === 'head') resolve(ev.data);
      };
    });
    relays.open(1, c.port2, g.port2, false, 0, undefined, false, 3000);
    relays.closePort(9999, 'nope');
    expect(relays.openCount).toBe(1);
    relays.closePort(3000, 'revoked');
    expect(relays.openCount).toBe(0);
    const head = await got;
    expect(head.headers).toEqual({ 'content-type': 'text/plain; charset=utf-8' });
    c.port1.close();
    g.port1.close();
  });

  it('injects preview-socket shim into worker and sharedworker JS responses only', async () => {
    const shim = '(function __inbrowserPreviewSocket(u,s){})();\n';
    const serve = async (opts: {
      destination: string;
      mode: string;
      previewMode?: 'prefix' | 'origin';
      status?: number;
      contentType?: string;
      disposition?: string;
      previewSocket?: boolean;
      body?: string;
      gzip?: boolean;
    }) => {
      const req = new Request('http://localhost/w.js');
      Object.defineProperty(req, 'destination', { value: opts.destination });
      Object.defineProperty(req, 'mode', { value: opts.mode });
      const raw = new TextEncoder().encode(opts.body ?? '"use strict";\nself.ok = 1;');
      const payload = opts.gzip ? new Uint8Array(gzipSync(raw)) : raw;
      return previewFetch(req, {
        containerId: 'c1',
        port: 3000,
        url: '/w.js',
        assetBaseURL:
          opts.previewMode === 'origin'
            ? 'http://localhost/__inbrowser__/'
            : 'http://localhost/engine/',
        socketSource: shim,
        mode: opts.previewMode ?? 'prefix',
        policy: resolveResourcePolicy(),
        alive: async () => true,
        send(_msg, transfer) {
          const p = transfer[0] as MessagePort;
          p.postMessage({
            version: VERSION,
            type: 'head',
            status: opts.status ?? 200,
            headers: {
              'content-type': opts.contentType ?? 'text/javascript; charset=utf-8',
              'content-length': String(payload.byteLength),
              ...(opts.gzip ? { 'content-encoding': 'gzip' } : {}),
              ...(opts.disposition ? { 'content-disposition': opts.disposition } : {}),
            },
            previewSocket: opts.previewSocket ?? true,
          });
          p.postMessage({ version: VERSION, type: 'data', bytes: payload });
          p.postMessage({ version: VERSION, type: 'end' });
        },
      });
    };

    const prefixEntry = await serve({ destination: 'worker', mode: 'same-origin' });
    expect(prefixEntry.headers.get('content-length')).toBeNull();
    expect(await prefixEntry.text()).toBe(
      '"use strict";;(function __inbrowserPreviewSocket(u,s){})("http://localhost/engine/preview-socket.js","/__preview__/c1/3000/");\n\nself.ok = 1;',
    );

    const originSharedGz = await serve({
      destination: 'sharedworker',
      mode: 'same-origin',
      previewMode: 'origin',
      gzip: true,
      body: 'onconnect = () => {};',
    });
    expect(originSharedGz.headers.get('content-length')).toBeNull();
    expect(await originSharedGz.text()).toBe(
      ';(function __inbrowserPreviewSocket(u,s){})();\nonconnect = () => {};',
    );

    const subMod = await serve({
      destination: 'worker',
      mode: 'cors',
      previewMode: 'origin',
      body: 'export const x = 1;',
    });
    expect(await subMod.text()).toBe(
      'import "http://localhost/__inbrowser__/preview-socket.js";\nexport const x = 1;',
    );

    // Non-worker, non-JS, disabled, error, and attachment responses stay untouched.
    const plain = await serve({ destination: '', mode: 'cors', body: 'self.ok = 1;' });
    expect(await plain.text()).toBe('self.ok = 1;');
    const json = await serve({
      destination: 'worker',
      mode: 'cors',
      contentType: 'application/json',
      body: '{"a":1}',
    });
    expect(await json.text()).toBe('{"a":1}');
    const disabled = await serve({
      destination: 'worker',
      mode: 'same-origin',
      previewSocket: false,
      body: 'self.ok = 1;',
    });
    expect(await disabled.text()).toBe('self.ok = 1;');
    const notFound = await serve({
      destination: 'worker',
      mode: 'same-origin',
      status: 404,
      body: 'missing',
    });
    expect(await notFound.text()).toBe('missing');
    const attach = await serve({
      destination: 'worker',
      mode: 'same-origin',
      disposition: 'attachment; filename="w.js"',
      body: 'self.ok = 1;',
    });
    expect(await attach.text()).toBe('self.ok = 1;');
  });
});

describe('preview Fetch Metadata derivation and validation', () => {
  const withProps = (
    req: Request,
    props: { destination?: string; mode?: string; referrer?: string },
  ) => {
    for (const [key, value] of Object.entries(props)) {
      if (value !== undefined) Object.defineProperty(req, key, { value });
    }
    return req;
  };

  it('validates fetchMetadata strictly against Fetch allowlists', () => {
    expect(normalizeFetchMetadata({ dest: 'script', mode: 'cors', site: 'same-origin' })).toEqual({
      dest: 'script',
      mode: 'cors',
      site: 'same-origin',
    });
    expect(normalizeFetchMetadata({ dest: 'empty', mode: 'no-cors', site: 'same-site' })).toEqual({
      dest: 'empty',
      mode: 'no-cors',
      site: 'same-site',
    });
    expect(normalizeFetchMetadata({ dest: 'document', mode: 'navigate', site: 'none' })).toEqual({
      dest: 'document',
      mode: 'navigate',
      site: 'none',
    });
    expect(
      normalizeFetchMetadata({ dest: 'iframe', mode: 'navigate', site: 'cross-site' }),
    ).toEqual({
      dest: 'iframe',
      mode: 'navigate',
      site: 'cross-site',
    });
    expect(normalizeFetchMetadata({ dest: 'json', mode: 'cors' })).toEqual({
      dest: 'json',
      mode: 'cors',
    });
    expect(normalizeFetchMetadata({ dest: 'fencedframe', mode: 'navigate' })).toEqual({
      dest: 'fencedframe',
      mode: 'navigate',
    });
    expect(normalizeFetchMetadata({ mode: 'websocket' })).toEqual({ mode: 'websocket' });
    expect(normalizeFetchMetadata({})).toEqual({});

    for (const bad of [
      null,
      undefined,
      'script',
      42,
      [],
      ['script'],
      { dest: '' },
      { dest: 'SCRIPT' },
      { dest: 'bogus' },
      { dest: 'script\r\nx-injected: 1' },
      { dest: 1 },
      { dest: undefined },
      { mode: 'CORS' },
      { mode: 'nested-navigate' },
      { mode: 'cors\n' },
      { site: 'SAME-ORIGIN' },
      { site: 'local' },
      { site: 'same-origin\r\n' },
      { site: 'none' },
      { dest: 'empty', mode: 'cors', site: 'none' },
      { user: '?1' },
      { dest: 'empty', extra: 'x' },
      JSON.parse('{"__proto__":{"dest":"script"}}'),
    ]) {
      expect(normalizeFetchMetadata(bad)).toBeUndefined();
    }
  });

  it('compares origins conservatively without a Public Suffix List', () => {
    expect(compareOriginSite('http://localhost:4173/a', 'http://localhost:4173')).toBe(
      'same-origin',
    );
    expect(compareOriginSite('blob:http://localhost:4173/uuid', 'http://localhost:4173')).toBe(
      'same-origin',
    );
    expect(compareOriginSite('http://localhost:4173/', 'http://localhost:4174')).toBe('same-site');
    expect(compareOriginSite('blob:http://localhost:4173/uuid', 'http://localhost:4174')).toBe(
      'same-site',
    );
    expect(compareOriginSite('http://127.0.0.1:4173/', 'http://127.0.0.1:4174')).toBe('same-site');
    // Schemeful and distinct-hostname comparisons stay cross-site without a PSL.
    expect(compareOriginSite('https://localhost:4173/', 'http://localhost:4173')).toBe(
      'cross-site',
    );
    expect(compareOriginSite('http://localhost:4173/', 'http://sub.localhost:4174')).toBe(
      'cross-site',
    );
    expect(compareOriginSite('http://127.0.0.1:4173/', 'http://sub.localhost:4174')).toBe(
      'cross-site',
    );
    expect(compareOriginSite('https://app.example.com/', 'https://p.example.com')).toBe(
      'cross-site',
    );
    for (const opaque of ['', 'null', 'about:client', 'about:blank', 'blob:null/x', 'data:,hi']) {
      expect(compareOriginSite(opaque, 'http://localhost:4173')).toBe('cross-site');
    }
  });

  it('derives Fetch Metadata from Request properties and ignores caller sec-fetch-* headers', () => {
    const origin = 'http://sub.localhost:4174';
    expect(
      deriveFetchMetadata(
        withProps(
          new Request(`${origin}/mod.js`, {
            headers: {
              origin,
              'sec-fetch-dest': 'document',
              'sec-fetch-mode': 'navigate',
              'sec-fetch-site': 'none',
            },
          }),
          { destination: 'script', mode: 'cors', referrer: '' },
        ),
      ),
    ).toEqual({ dest: 'script', mode: 'cors', site: 'same-origin' });

    // Subresource with no-referrer or about:srcdoc referrer remains same-origin.
    expect(
      deriveFetchMetadata(
        withProps(new Request(`${origin}/api`), { destination: '', mode: 'cors', referrer: '' }),
      ),
    ).toEqual({ dest: 'empty', mode: 'cors', site: 'same-origin' });
    expect(
      deriveFetchMetadata(
        withProps(new Request(`${origin}/api`), {
          destination: '',
          mode: 'cors',
          referrer: 'about:srcdoc',
        }),
      ),
    ).toEqual({ dest: 'empty', mode: 'cors', site: 'same-origin' });

    // Subresource with a foreign Origin or referrer is downgraded.
    expect(
      deriveFetchMetadata(
        withProps(new Request(`${origin}/api`, { headers: { origin: 'https://evil.example' } }), {
          destination: '',
          mode: 'cors',
          referrer: `${origin}/`,
        }),
      ),
    ).toEqual({ dest: 'empty', mode: 'cors', site: 'cross-site' });

    // Navigations derive site from referrer and unsafe-method Origin, never sec-fetch-site header.
    expect(
      deriveFetchMetadata(
        withProps(new Request(`${origin}/`, { headers: { 'sec-fetch-site': 'same-origin' } }), {
          destination: 'iframe',
          mode: 'navigate',
          referrer: '',
        }),
      ),
    ).toEqual({ dest: 'iframe', mode: 'navigate', site: 'cross-site' });
    expect(
      deriveFetchMetadata(
        withProps(new Request(`${origin}/`), {
          destination: 'iframe',
          mode: 'navigate',
          referrer: 'http://localhost:4173/',
        }),
      ),
    ).toEqual({ dest: 'iframe', mode: 'navigate', site: 'cross-site' });
    expect(
      deriveFetchMetadata(
        withProps(new Request(`${origin}/next`), {
          destination: 'iframe',
          mode: 'navigate',
          referrer: `${origin}/`,
        }),
      ),
    ).toEqual({ dest: 'iframe', mode: 'navigate', site: 'same-origin' });
    expect(
      deriveFetchMetadata(
        withProps(new Request('http://127.0.0.1:4174/'), {
          destination: 'iframe',
          mode: 'navigate',
          referrer: 'http://127.0.0.1:4173/',
        }),
      ),
    ).toEqual({ dest: 'iframe', mode: 'navigate', site: 'same-site' });
    expect(
      deriveFetchMetadata(
        withProps(new Request(`${origin}/submit`, { method: 'POST', headers: { origin } }), {
          destination: 'iframe',
          mode: 'navigate',
          referrer: '',
        }),
      ),
    ).toEqual({ dest: 'iframe', mode: 'navigate', site: 'same-origin' });
    expect(
      deriveFetchMetadata(
        withProps(
          new Request(`${origin}/submit`, {
            method: 'POST',
            headers: { origin: 'https://evil.example' },
          }),
          { destination: 'iframe', mode: 'navigate', referrer: `${origin}/` },
        ),
      ),
    ).toEqual({ dest: 'iframe', mode: 'navigate', site: 'cross-site' });
    expect(
      deriveFetchMetadata(
        withProps(
          new Request('http://127.0.0.1:4174/submit', {
            method: 'POST',
            headers: { origin: 'http://127.0.0.1:4173' },
          }),
          { destination: 'iframe', mode: 'navigate', referrer: 'https://evil.example/' },
        ),
      ),
    ).toEqual({ dest: 'iframe', mode: 'navigate', site: 'cross-site' });

    // Unknown future destination/mode tokens are omitted instead of failing the request.
    expect(
      deriveFetchMetadata(
        withProps(new Request(`${origin}/x`), {
          destination: 'future-dest',
          mode: 'future-mode',
          referrer: '',
        }),
      ),
    ).toEqual({ site: 'same-origin' });
  });

  it('strips caller sec-fetch-* from previewFetch headers and sends fetchMetadata separately', async () => {
    let sent: Record<string, unknown> | undefined;
    const req = withProps(
      new Request('http://localhost/mod.js', {
        headers: {
          accept: '*/*',
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-site': 'none',
          'sec-fetch-user': '?1',
          'sec-fetch-custom': 'spoof',
        },
      }),
      { destination: 'script', mode: 'cors', referrer: 'http://localhost/' },
    );
    const resp = await previewFetch(req, {
      containerId: 'c',
      port: 3000,
      url: '/mod.js',
      assetBaseURL: 'http://localhost/',
      policy: resolveResourcePolicy(),
      alive: async () => true,
      send(msg, transfer) {
        sent = msg;
        const p = transfer[0] as MessagePort;
        p.postMessage({ version: VERSION, type: 'head', status: 200, headers: {} });
        p.postMessage({ version: VERSION, type: 'end' });
      },
    });
    expect(resp.status).toBe(200);
    const headers = sent?.headers as Record<string, string>;
    expect(Object.keys(headers).filter((k) => k.startsWith('sec-fetch-'))).toEqual([]);
    expect(sent?.fetchMetadata).toEqual({ dest: 'script', mode: 'cors', site: 'same-origin' });
  });
});
