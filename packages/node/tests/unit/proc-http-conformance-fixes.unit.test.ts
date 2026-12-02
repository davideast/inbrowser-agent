import { Duplex } from 'readable-stream/lib/stream.js';
import { describe, expect, it } from 'vitest';
import { HttpChunks } from '../../src/http-chunks';
import { createHttpClient } from '../../src/http-client';
import { decodeAdvanced, encodeAdvanced } from '../../src/ipc-codec';

describe('Node 24 child_process & http conformance fixes', () => {
  it('encodes and decodes built-in Error instances with cause and cyclic cause while rejecting custom classes', () => {
    const root = new TypeError('outer', { cause: new RangeError('inner') });
    Object.assign(root, { extraDropped: 123 });
    const roundTripped = decodeAdvanced(encodeAdvanced(root)) as TypeError & {
      cause?: unknown;
      extraDropped?: unknown;
    };
    expect(roundTripped).toBeInstanceOf(TypeError);
    expect(roundTripped.name).toBe('TypeError');
    expect(roundTripped.message).toBe('outer');
    expect(roundTripped.cause).toBeInstanceOf(RangeError);
    expect((roundTripped.cause as RangeError).message).toBe('inner');
    expect(roundTripped.extraDropped).toBeUndefined();

    const customName = new Error('named');
    customName.name = 'CustomName';
    const rtNamed = decodeAdvanced(encodeAdvanced(customName)) as Error;
    expect(rtNamed).toBeInstanceOf(Error);
    expect(rtNamed.name).toBe('CustomName');

    const cyclic = new Error('self');
    Object.defineProperty(cyclic, 'cause', { value: cyclic, configurable: true });
    const rtCyclic = decodeAdvanced(encodeAdvanced(cyclic)) as Error & { cause?: unknown };
    expect(rtCyclic).toBeInstanceOf(Error);
    expect(rtCyclic.cause).toBe(rtCyclic);

    class SubError extends Error {}
    expect(() => encodeAdvanced(new SubError('sub'))).toThrow(/Unsupported advanced IPC object/);
  });

  it('HttpChunks preserves rawTrailers wire casing alongside lowercase trailers', () => {
    const chunks = new HttpChunks(1024);
    const out = chunks.write(
      new TextEncoder().encode('4\r\ntest\r\n0\r\nX-Check-Sum: deadbeef\r\nX-Seq: 2\r\n\r\n'),
    );
    expect(out).toBeDefined();
    expect(out!.body.toString('utf8')).toBe('test');
    expect(out!.trailers).toEqual({ 'x-check-sum': 'deadbeef', 'x-seq': '2' });
    expect(out!.rawTrailers).toEqual(['X-Check-Sum', 'deadbeef', 'X-Seq', '2']);
  });

  it('SocketClientRequest uses chunked framing for write()+end() and Content-Length for single end(data)', async () => {
    const client = createHttpClient(
      () => {},
      () => {},
    );
    const run = (invoke: (req: { write(s: string): void; end(s?: string): void }) => void) =>
      new Promise<{ wire: string; rawTrailers: string[] }>((resolve, reject) => {
        const captured: Buffer[] = [];
        class MockAgent extends client.Agent {
          createConnection(_opts: unknown, cb?: (e: Error | null, s?: Duplex) => void) {
            const s = new Duplex({
              read() {},
              write(chunk: Buffer, _enc: string, done: () => void) {
                captured.push(Buffer.from(chunk));
                done();
                queueMicrotask(() => {
                  s.push(
                    Buffer.from(
                      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\nX-Tag: AbC\r\n\r\n',
                    ),
                  );
                  s.push(null);
                });
              },
            });
            queueMicrotask(() => cb?.(null, s));
            return undefined;
          }
        }
        const req = client.request(
          { host: 'mock.local', port: 80, method: 'POST', path: '/p', agent: new MockAgent() },
          (res: {
            resume(): void;
            on(event: string, fn: () => void): void;
            rawTrailers: string[];
          }) => {
            res.resume();
            res.on('end', () => {
              resolve({
                wire: Buffer.concat(captured).toString('latin1'),
                rawTrailers: res.rawTrailers,
              });
            });
          },
        );
        req.on('error', reject);
        invoke(req as unknown as { write(s: string): void; end(s?: string): void });
      });

    const chunked = await run((req) => {
      req.write('abc');
      req.write('de');
      req.end();
    });
    expect(chunked.wire.toLowerCase()).toContain('transfer-encoding: chunked\r\n');
    expect(chunked.wire).toContain('3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n');
    expect(chunked.rawTrailers).toEqual(['X-Tag', 'AbC']);

    const single = await run((req) => {
      req.end('hello');
    });
    expect(single.wire.toLowerCase()).toContain('content-length: 5\r\n');
    expect(single.wire.endsWith('\r\n\r\nhello')).toBe(true);
  });
});
