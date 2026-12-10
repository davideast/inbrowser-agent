import { describe, expect, it, vi } from 'vitest';
import { IncomingMessage, ServerResponse } from '../../src/http';
import type { Exchange } from '../../src/http-incoming';
import { PreviewCookieJar, pageCookieHeader } from '../../src/preview-cookies';
import { PreviewRelays } from '../../src/preview-relay';
import {
  type PreviewHeaders,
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
import { previewFetch } from '../../src/preview-fetch';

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
