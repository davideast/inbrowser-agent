import { Duplex, PassThrough, Readable, Writable } from 'readable-stream/lib/stream.js';
import { describe, expect, it } from 'vitest';
import type { createFs } from '../../src/fs';
import { installReadableWebAdapters } from '../../src/stream-web-adapters';
import { createWriteStreamClass } from '../../src/write-stream';

installReadableWebAdapters({ Readable, Writable, Duplex });

describe('web-stream adapter correctness', () => {
  it('writable fromWeb propagates async controller error on pending-write + end instead of silent finish', async () => {
    let ctrl!: WritableStreamDefaultController;
    let resolveWrite!: () => void;
    let writes = 0;
    const ws = new WritableStream({
      start(c) {
        ctrl = c;
      },
      write() {
        writes++;
        return new Promise<void>((r) => {
          resolveWrite = r;
        });
      },
    });
    const w = (Writable as unknown as { fromWeb: (s: WritableStream) => Writable }).fromWeb(ws);
    const events: string[] = [];
    const done = new Promise<void>((resolve) => {
      w.on('finish', () => events.push('finish'));
      w.on('error', (e: Error) => events.push(`err:${e.message}`));
      w.on('close', () => {
        events.push('close');
        resolve();
      });
    });
    w.write('a');
    w.end();
    for (let i = 0; i < 20 && writes === 0; i++) await Promise.resolve();
    expect(writes).toBe(1);
    ctrl.error(new Error('boom'));
    resolveWrite();
    await done;
    expect(events).toEqual(['err:boom', 'close']);
  });

  it('fromWeb destroy() without error closes sink; falsy/string errors and bad hwm handled per node', async () => {
    const ops: string[] = [];
    const ws = new WritableStream({
      close() {
        ops.push('close');
      },
      abort() {
        ops.push('abort');
      },
    });
    const W = Writable as unknown as { fromWeb: (s: WritableStream, o?: object) => Writable };
    const w = W.fromWeb(ws);
    await new Promise<void>((r) => {
      w.on('close', r);
      w.destroy();
    });
    expect(ops).toEqual(['close']);

    const badWs = new WritableStream();
    expect(() => W.fromWeb(badWs, { highWaterMark: 'nope' })).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(badWs.locked).toBe(false);

    const undefWs = new WritableStream({
      write(_c, c) {
        c.error(undefined);
      },
    });
    const uw = W.fromWeb(undefWs);
    const gotErr = new Promise<Error>((r) => uw.on('error', r));
    uw.end('x');
    expect((await gotErr).name).toBe('AbortError');
  });

  it('toWeb half-open duplex readable ends cleanly and cancel forwards non-Error reason and AbortError fallback', async () => {
    const pt = new PassThrough();
    const pair = (
      Duplex as unknown as {
        toWeb: (d: Duplex) => { readable: ReadableStream; writable: WritableStream };
      }
    ).toWeb(pt);
    const ww = pair.writable.getWriter();
    await ww.write(new Uint8Array([1, 2]));
    pt.push(null);
    const rr = pair.readable.getReader();
    expect((await rr.read()).done).toBe(false);
    expect(await rr.read()).toEqual({ value: undefined, done: true });

    let seen: unknown = 'unset';
    const r = new Readable({
      read() {},
      destroy(err, cb) {
        seen = err;
        cb(null);
      },
    });
    await (Readable as unknown as { toWeb: (s: Readable) => ReadableStream })
      .toWeb(r)
      .cancel('oops');
    expect(seen).toBe('oops');
  });

  it('writable toWeb uses byte-aware sizing, surfaces abort-on-external-end, and un-need-drains safely', async () => {
    let chunkCalls = 0;
    const sink = new Writable({
      highWaterMark: 4,
      write(_c, _e, cb) {
        chunkCalls++;
        queueMicrotask(cb);
      },
    });
    const web = (Writable as unknown as { toWeb: (s: Writable) => WritableStream }).toWeb(sink);
    const writer = web.getWriter();
    expect(writer.desiredSize).toBe(4);
    const big = writer.write(new Uint8Array(8));
    expect(writer.desiredSize).toBeLessThan(0);
    await big;
    expect(chunkCalls).toBe(1);
    sink.end();
    await expect(writer.closed).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('WriteStream open/retain lifecycle correctness', () => {
  it('open failure invokes pre-open write and end callbacks with the error in standard order', async () => {
    let retains = 0;
    const WriteStream = createWriteStreamClass(
      {
        openSync() {
          throw Object.assign(new Error('no such'), { code: 'ENOENT' });
        },
        writeSync() {
          return 0;
        },
        closeSync() {},
      } as unknown as ReturnType<typeof createFs>,
      () => {
        retains++;
      },
      () => {
        retains--;
      },
    );
    const order: string[] = [];
    const ws = new WriteStream('/missing/x');
    await new Promise<void>((resolve) => {
      ws.on('error', (e: NodeJS.ErrnoException) => order.push(`err:${e.code}:${e.syscall}`));
      ws.on('close', () => {
        order.push('close');
        resolve();
      });
      ws.write('hi', (e) => order.push(`wcb:${(e as NodeJS.ErrnoException | null)?.code}`));
      ws.end((e?: Error | null) => order.push(`ecb:${(e as NodeJS.ErrnoException | null)?.code}`));
    });
    expect(order).toEqual(['wcb:ENOENT', 'ecb:ENOENT', 'err:ENOENT:open', 'close']);
    expect(retains).toBe(0);
  });

  it('does not retain across unended stream lifetime, accepts extra opts and URL, and close after end works under faked setTimeout', async () => {
    const ops: string[] = [];
    let retains = 0;
    const WriteStream = createWriteStreamClass(
      {
        openSync(p: unknown) {
          ops.push(`open:${String(p)}`);
          return 9;
        },
        writeSync(_fd: unknown, buf: Uint8Array) {
          ops.push(`write:${buf.byteLength}`);
          return buf.byteLength;
        },
        closeSync(fd: unknown) {
          ops.push(`close:${fd}`);
        },
      } as unknown as ReturnType<typeof createFs>,
      () => {
        retains++;
      },
      () => {
        retains--;
      },
    );
    const ws = new WriteStream(new URL('file:///tmp/hello.txt'), { bogus: 1, highWaterMark: 16 });
    expect(ws.path).toBe('/tmp/hello.txt');
    await new Promise<void>((r) => ws.write('ab', () => r()));
    expect(retains).toBe(0);
    expect(ws.bytesWritten).toBe(2);

    const origSetTimeout = globalThis.setTimeout;
    // Simulate a stuck fake timer installed after `process/browser` captured the real one.
    globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
    try {
      await new Promise<void>((resolve, reject) => {
        ws.on('error', reject);
        (ws as unknown as { close: (cb: () => void) => void }).close(resolve);
      });
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
    expect(ops).toEqual(['open:/tmp/hello.txt', 'write:2', 'close:9']);
    expect(ws.fd).toBeNull();
  });

  it('handles deferred abort + destroy in open listener without dangling fd or callbacks', async () => {
    let closed = 0;
    const WriteStream = createWriteStreamClass(
      {
        openSync: () => 5,
        writeSync: (_f: unknown, b: Uint8Array) => b.byteLength,
        closeSync: () => {
          closed++;
        },
      } as unknown as ReturnType<typeof createFs>,
      () => {},
      () => {},
    );
    const ac = new AbortController();
    ac.abort(new Error('why'));
    const ws = new WriteStream('/x', { signal: ac.signal });
    const ev: string[] = [];
    await new Promise<void>((resolve) => {
      ws.on('open', () => ev.push('open'));
      ws.on('error', (e: NodeJS.ErrnoException & { cause?: Error }) =>
        ev.push(`${e.code}:${e.cause?.message}`),
      );
      ws.on('close', () => {
        ev.push('close');
        resolve();
      });
    });
    expect(ev).toEqual(['open', 'ABORT_ERR:why', 'close']);
    expect(closed).toBe(1);
    expect(ws.fd).toBeNull();

    const ws2 = new WriteStream('/y');
    let finishSeen = false;
    ws2.on('finish', () => {
      finishSeen = true;
    });
    ws2.on('open', () => ws2.destroy());
    let ecbCalled = false;
    ws2.end(() => {
      ecbCalled = true;
    });
    await new Promise<void>((r) => ws2.on('close', r));
    expect(finishSeen).toBe(false);
    expect(ecbCalled).toBe(true);
    expect(closed).toBe(2);

    expect(() => new WriteStream(null, { windowsHandle: 1n, fd: 2 })).toThrow(
      expect.objectContaining({ code: 'ERR_INCOMPATIBLE_OPTION_PAIR' }),
    );
    expect(() => new WriteStream(null, { windowsHandle: 1n })).toThrow(
      expect.objectContaining({ code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' }),
    );
  });
});
