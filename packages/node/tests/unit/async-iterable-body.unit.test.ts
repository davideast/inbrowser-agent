import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getGuestBuffer, installBufferOutputEncodings } from '../../src/buffer-encoding';
import { installCapture } from '../../src/context-hook';
import { asyncIterableBodyToStream, retainBodyReads } from '../../src/native-read-retention';

async function readAll(stream: ReadableStream<Uint8Array<ArrayBuffer>>): Promise<Uint8Array[]> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

function decodeChunks(chunks: readonly Uint8Array[]): string {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

function fromItems(items: readonly unknown[]): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item;
    },
  };
}

describe('asyncIterableBodyToStream and retainBodyReads', () => {
  beforeAll(() => {
    installBufferOutputEncodings();
  });

  afterEach(() => {
    installCapture((fn) => fn);
  });

  it('returns null for primitives, non-async iterables, and standard BodyInit types', () => {
    expect(asyncIterableBodyToStream(undefined)).toBeNull();
    expect(asyncIterableBodyToStream(null)).toBeNull();
    expect(asyncIterableBodyToStream('hello')).toBeNull();
    expect(asyncIterableBodyToStream(123)).toBeNull();
    expect(asyncIterableBodyToStream({ [Symbol.asyncIterator]: null })).toBeNull();
    expect(asyncIterableBodyToStream({ [Symbol.asyncIterator]: undefined })).toBeNull();
    expect(
      asyncIterableBodyToStream({
        *[Symbol.iterator]() {
          yield 'x';
        },
      }),
    ).toBeNull();

    const attach = <T extends object>(obj: T): T => {
      Object.defineProperty(obj, Symbol.asyncIterator, {
        value: async function* () {
          yield 'iter';
        },
      });
      return obj;
    };
    expect(asyncIterableBodyToStream(new ReadableStream())).toBeNull();
    expect(asyncIterableBodyToStream(attach(new Blob(['a'])))).toBeNull();
    expect(asyncIterableBodyToStream(attach(new ArrayBuffer(2)))).toBeNull();
    expect(asyncIterableBodyToStream(attach(new Uint8Array([65])))).toBeNull();
    expect(asyncIterableBodyToStream(attach(new URLSearchParams({ a: '1' })))).toBeNull();
    expect(asyncIterableBodyToStream(attach(new FormData()))).toBeNull();
  });

  it('converts mixed chunks like Node undici, skips empty chunks, and copies buffers', async () => {
    const GuestBuffer = getGuestBuffer();
    const u8 = new Uint8Array([65, 66, 67]);
    const sub = u8.subarray(1, 3);
    const sab = new SharedArrayBuffer(2);
    new Uint8Array(sab).set([68, 69]);
    const ab = new Uint8Array([70]).buffer;
    const u16 = new Uint16Array([0x4847]);
    const dv = new DataView(new Uint8Array([73, 74]).buffer);

    const stream = asyncIterableBodyToStream(
      fromItems([
        '',
        'hi-',
        new Uint8Array(0),
        sub,
        GuestBuffer.from('!'),
        new Uint8Array(sab),
        ab,
        u16,
        dv,
        [75, 76],
      ]),
    );
    expect(stream).toBeInstanceOf(ReadableStream);
    const chunks = await readAll(stream!);
    expect(decodeChunks(chunks)).toBe('hi-BC!DEFGKL');
    for (const chunk of chunks) {
      expect(chunk).toBeInstanceOf(Uint8Array);
      expect(GuestBuffer.isBuffer(chunk)).toBe(false);
      expect(chunk.byteLength).toBeGreaterThan(0);
    }
    // Caller buffers must not be detached by byte-stream enqueue.
    expect(u8.byteLength).toBe(3);
    expect(ab.byteLength).toBe(1);
  });

  it('rejects invalid chunks with ERR_INVALID_ARG_TYPE and bad iterator hooks', async () => {
    const nonCallable = asyncIterableBodyToStream({ [Symbol.asyncIterator]: 42 });
    expect(nonCallable).toBeInstanceOf(ReadableStream);
    await expect(readAll(nonCallable!)).rejects.toThrow(TypeError);
    expect(() =>
      asyncIterableBodyToStream({
        [Symbol.asyncIterator]() {
          throw new Error('boom-ctor');
        },
      }),
    ).toThrow('boom-ctor');
    expect(() =>
      asyncIterableBodyToStream({
        [Symbol.asyncIterator]() {
          return null;
        },
      }),
    ).toThrow(TypeError);

    for (const bad of [123, null, undefined]) {
      const stream = asyncIterableBodyToStream(fromItems([bad]))!;
      await expect(readAll(stream)).rejects.toMatchObject({
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_TYPE',
      });
    }
  });

  it('opens the iterator synchronously, pulls lazily, and cancels with no reason argument', async () => {
    let opened = false;
    let nexts = 0;
    let returned = false;
    let returnArg: unknown = 'unset';
    const stream = asyncIterableBodyToStream({
      [Symbol.asyncIterator]() {
        opened = true;
        return {
          async next() {
            nexts++;
            return { value: 'a', done: false };
          },
          async return(reason?: unknown) {
            returned = true;
            returnArg = reason;
            return { value: undefined, done: true };
          },
        };
      },
    })!;
    expect(opened).toBe(true);
    expect(nexts).toBe(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(nexts).toBe(0);

    const reader = stream.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('a');
    expect(nexts).toBe(1);
    await reader.cancel('stop');
    expect(returned).toBe(true);
    expect(returnArg).toBeUndefined();
  });

  it('runs iterator next and return in the constructing async context', async () => {
    let current = 'ctor';
    installCapture((fn) => {
      const saved = current;
      return (...args: unknown[]) => {
        const prev = current;
        current = saved;
        try {
          return fn(...args);
        } finally {
          current = prev;
        }
      };
    });

    const seen: string[] = [];
    const stream = asyncIterableBodyToStream({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            seen.push(`next:${current}`);
            return { value: 'ok', done: false };
          },
          async return() {
            seen.push(`return:${current}`);
            return { value: undefined, done: true };
          },
        };
      },
    })!;

    current = 'read';
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(seen).toEqual(['next:ctor', 'return:ctor']);
  });

  it('wraps Response and Request constructors and skips GET/HEAD Request bodies', async () => {
    const origResponse = Object.getOwnPropertyDescriptor(globalThis, 'Response')!;
    const origRequest = Object.getOwnPropertyDescriptor(globalThis, 'Request')!;
    const seenResponses: unknown[] = [];
    const seenRequests: Array<{ input: unknown; body: unknown; method: string; header: unknown }> =
      [];

    class Response {
      body: unknown;
      bodyUsed = false;
      headers = new Headers();
      constructor(body?: unknown) {
        seenResponses.push(body);
        this.body = body ?? null;
      }
      async text() {
        return String(this.body);
      }
    }
    class Request {
      body: unknown;
      bodyUsed = false;
      method: string;
      headers = new Headers();
      constructor(input: unknown, init?: { method?: string; body?: unknown; headers?: unknown }) {
        const method = (
          init?.method ?? (input instanceof Request ? input.method : 'GET')
        ).toUpperCase();
        if ((method === 'GET' || method === 'HEAD') && init?.body != null) {
          throw new TypeError('Request with GET/HEAD method cannot have body.');
        }
        this.method = method;
        this.body = init?.body ?? null;
        seenRequests.push({ input, body: init?.body, method, header: init?.headers });
      }
      async text() {
        return String(this.body);
      }
    }

    Object.defineProperty(globalThis, 'Response', { ...origResponse, value: Response });
    Object.defineProperty(globalThis, 'Request', { ...origRequest, value: Request });
    try {
      let holds = 0;
      retainBodyReads(() => {
        holds++;
        return () => {
          holds--;
        };
      });

      const res = new globalThis.Response(fromItems(['<h1>', 'hi</h1>']) as unknown as BodyInit);
      expect(seenResponses[0]).toBeInstanceOf(ReadableStream);
      expect(await res.text()).toBe('<h1>hi</h1>');
      // Stream-bodied reads run through readStreamBody without holding the process.
      expect(holds).toBe(0);

      let getOpened = false;
      const getBody = {
        [Symbol.asyncIterator]() {
          getOpened = true;
          return {
            async next() {
              return { value: undefined, done: true as const };
            },
          };
        },
      };
      expect(
        () =>
          new globalThis.Request('http://x.test/', {
            method: 'GET',
            body: getBody as unknown as BodyInit,
          }),
      ).toThrow(TypeError);
      expect(getOpened).toBe(false);

      const postInit = Object.freeze({
        method: 'POST',
        headers: { 'x-test': '1' },
        body: fromItems(['a', 'b']) as unknown as BodyInit,
      });
      const req = new globalThis.Request('http://x.test/', postInit);
      expect(seenRequests[0]?.body).toBeInstanceOf(ReadableStream);
      expect(seenRequests[0]?.header).toEqual({ 'x-test': '1' });
      // Original init object is not mutated.
      expect(postInit.body).not.toBeInstanceOf(ReadableStream);
      expect(await req.text()).toBe('ab');

      const fromPost = new globalThis.Request(req, {
        body: fromItems(['c']) as unknown as BodyInit,
      });
      expect(await fromPost.text()).toBe('c');
    } finally {
      Object.defineProperty(globalThis, 'Response', origResponse);
      Object.defineProperty(globalThis, 'Request', origRequest);
    }
  });
});
