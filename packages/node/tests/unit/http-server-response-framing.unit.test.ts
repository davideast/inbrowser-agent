import { describe, expect, it } from 'vitest';
import { IncomingMessage, ServerResponse } from '../../src/http';
import type { Exchange, HttpRequest } from '../../src/http-incoming';
import type { PreviewHeaders } from '../../src/preview-stream';

function makeExchange() {
  const heads: Array<{ status: number; headers: PreviewHeaders }> = [];
  const chunks: Buffer[] = [];
  let ended = false;
  const exchange: Exchange = {
    consumed() {},
    head(status, headers) {
      expect(typeof headers.date).toBe('string');
      const rest = { ...headers };
      delete rest.date;
      heads.push({ status, headers: rest });
    },
    data(chunk, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
    end() {
      ended = true;
    },
    fail() {},
  };
  const reqSpec: HttpRequest = {
    id: 1,
    port: 3000,
    method: 'GET',
    url: '/test',
    headers: {},
    body: new Uint8Array(0),
    bodyLength: 0,
  };
  const req = new IncomingMessage(reqSpec, undefined, exchange);
  const res = new ServerResponse(req, exchange);
  return { req, res, heads, chunks, isEnded: () => ended };
}

describe('ServerResponse Content-Length vs Transfer-Encoding framing', () => {
  it('sets Content-Length for single-shot setHeader + end without writeHead', async () => {
    const { res, heads, chunks, isEnded } = makeExchange();
    res.setHeader('content-type', 'text/plain');
    await new Promise<void>((resolve) => {
      res.end('hello', () => resolve());
    });
    expect(isEnded()).toBe(true);
    expect(heads).toEqual([
      {
        status: 200,
        headers: {
          'content-type': 'text/plain',
          'content-length': '5',
        },
      },
    ]);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('hello');
  });

  it('uses chunked Transfer-Encoding when writeHead is called before end without Content-Length', async () => {
    const { res, heads, chunks, isEnded } = makeExchange();
    res.writeHead(200, { 'content-type': 'text/plain' });
    expect(res.headersSent).toBe(true);
    await new Promise<void>((resolve) => {
      res.end('hello', () => resolve());
    });
    expect(isEnded()).toBe(true);
    expect(heads).toEqual([
      {
        status: 200,
        headers: {
          'content-type': 'text/plain',
          'transfer-encoding': 'chunked',
        },
      },
    ]);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('hello');
  });

  it('preserves explicit Content-Length passed to writeHead', async () => {
    const { res, heads } = makeExchange();
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '5' });
    await new Promise<void>((resolve) => {
      res.end('hello', () => resolve());
    });
    expect(heads).toEqual([
      {
        status: 200,
        headers: {
          'content-type': 'text/plain',
          'content-length': '5',
        },
      },
    ]);
  });

  it('uses chunked Transfer-Encoding when write() precedes end() or flushHeaders() is called', async () => {
    const first = makeExchange();
    first.res.setHeader('content-type', 'text/plain');
    first.res.write('part1-');
    await new Promise<void>((resolve) => {
      first.res.end('part2', () => resolve());
    });
    expect(first.heads[0]?.headers['transfer-encoding']).toBe('chunked');
    expect(first.heads[0]?.headers['content-length']).toBeUndefined();

    const second = makeExchange();
    second.res.setHeader('content-type', 'text/plain');
    second.res.flushHeaders();
    await new Promise<void>((resolve) => {
      second.res.end('after-flush', () => resolve());
    });
    expect(second.heads[0]?.headers['transfer-encoding']).toBe('chunked');
    expect(second.heads[0]?.headers['content-length']).toBeUndefined();
  });
});
