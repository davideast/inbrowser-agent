import { describe, expect, it } from 'vitest';
import { createCryptoBuiltin } from '../../src/builtins/crypto';
import { createStreamBuiltins } from '../../src/builtins/stream';
import { createV8Builtin } from '../../src/builtins/v8';
import { createZlibBuiltin } from '../../src/builtins/zlib';

const noopRetain = () => () => {};
const schedule = (fn: () => void) => {
  queueMicrotask(fn);
};

describe('Node v24.23.0 lane census parity (crypto, zlib, stream, v8)', () => {
  it('implements crypto.randomUUIDv7 with RFC 9562 layout and strict option checks', () => {
    const crypto = createCryptoBuiltin({
      retain: noopRetain,
      setImmediate: schedule,
      schedule,
    });
    expect(crypto.randomUUIDv7.length).toBe(1);
    const before = Date.now();
    const id1 = crypto.randomUUIDv7();
    const id2 = crypto.randomUUIDv7({ disableEntropyCache: false });
    const after = Date.now();
    const re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(id1).toMatch(re);
    expect(id2).toMatch(re);
    expect(id1).not.toBe(id2);
    const ts = Number(BigInt(`0x${id1.slice(0, 8)}${id1.slice(9, 13)}`));
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);

    for (const bad of ['x', null, [], () => {}]) {
      expect(() => crypto.randomUUIDv7(bad)).toThrowError(
        expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
      );
    }
    expect(() => crypto.randomUUIDv7({ disableEntropyCache: 'yes' })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
  });

  it('implements crypto.getMacs and createMac for HMAC and fails ENOSYS for OpenSSL-only MACs', () => {
    const crypto = createCryptoBuiltin({
      retain: noopRetain,
      setImmediate: schedule,
      schedule,
    });
    const m1 = crypto.getMacs();
    const m2 = crypto.getMacs();
    expect(m1).toEqual(['hmac']);
    expect(m1).not.toBe(m2);

    const key = Buffer.from('secret');
    const expected = (
      crypto.createHmac('sha256', key) as { update(s: string): { digest(e: string): string } }
    )
      .update('payload')
      .digest('hex');
    const mac = crypto.createMac('hmac', key, { digest: 'sha256' }) as {
      update(s: string): unknown;
      final(e?: string): string;
    };
    expect(mac.update('payload')).toBe(mac);
    expect(mac.final('hex')).toBe(expected);
    expect(() => mac.final('hex')).toThrowError(
      expect.objectContaining({ code: 'ERR_CRYPTO_MAC_FINALIZED' }),
    );
    expect(() => crypto.createMac('cmac', key)).toThrowError(
      expect.objectContaining({ code: 'ENOSYS' }),
    );
    expect(() => crypto.createMac('unknown-mac', key)).toThrowError(
      expect.objectContaining({ code: 'ERR_CRYPTO_INVALID_MAC' }),
    );
    expect(() => crypto.createMac('hmac', key, { digest: 'ripemd160' })).toThrowError(
      expect.objectContaining({ code: 'ENOSYS' }),
    );
    expect(() => crypto.createMac('', key, { digest: 'sha256' })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() => crypto.createMac('hmac', key, { digest: '' })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() => crypto.createMac('hmac\0', key, { digest: 'sha256' })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() => crypto.createMac('hmac', key, { digest: 'sha256\0' })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );

    const macEnc = crypto.createMac('hmac', key, { digest: 'sha256' }) as {
      update(s: string): unknown;
      final(e?: unknown): string;
    };
    macEnc.update('payload');
    expect(() => macEnc.final('bogus-enc')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() => macEnc.final(null)).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(macEnc.final('hex')).toBe(expected);
  });

  it('exposes all 172 zlib constants and preserves minizlib Unzip seam with instanceof parity', () => {
    const zlib = createZlibBuiltin({
      retain: noopRetain,
      setImmediate: schedule,
    });
    const constants = zlib.constants as Record<string, number>;
    expect(Object.keys(constants).length).toBe(172);
    expect(constants.ZLIB_VERNUM).toBe(4897);
    expect(constants.BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH).toBe(-17);
    expect(constants.BROTLI_DECODER_ERROR_COMPOUND_DICTIONARY).toBe(-18);

    type UnzipLike = {
      _handle: { close(): void } | null;
      _processChunk(chunk: Uint8Array, flush: number): Uint8Array;
      close(): void;
      removeAllListeners(event: string): void;
    };
    const UnzipCtor = zlib.Unzip as new (opts?: unknown) => UnzipLike;
    const bounded = new UnzipCtor({
      flush: constants.Z_NO_FLUSH,
      finishFlush: constants.Z_FINISH,
      fullFlushFlag: constants.Z_FULL_FLUSH,
      chunkSize: 1024,
    });
    const createUnzip = zlib.createUnzip as () => UnzipLike;
    const streamed = createUnzip();
    expect(bounded instanceof UnzipCtor).toBe(true);
    expect(streamed instanceof UnzipCtor).toBe(true);
    expect({} instanceof UnzipCtor).toBe(false);
    const nativeHandle = bounded._handle;
    expect(nativeHandle).not.toBeNull();
    expect(typeof nativeHandle!.close).toBe('function');

    const gzipSync = zlib.gzipSync as (input: string) => Uint8Array;
    const gz = gzipSync('hello from seam');
    const origClose = nativeHandle!.close;
    nativeHandle!.close = () => {};
    const first = Buffer.from(bounded._processChunk(gz.subarray(0, 6), 0));
    bounded._handle = nativeHandle;
    bounded.removeAllListeners('error');
    const second = Buffer.from(bounded._processChunk(gz.subarray(6), 4));
    bounded._handle = nativeHandle;
    nativeHandle!.close = origClose;
    expect(Buffer.concat([first, second]).toString()).toBe('hello from seam');

    bounded.close();
    streamed.close();
  });

  it('adds stream/consumers.bytes, stream/web.ReadableStreamTee, and v8.isStringOneByteRepresentation', async () => {
    const streams = createStreamBuiltins();
    const out = await streams['stream/consumers'].bytes(
      (async function* () {
        yield new Uint8Array([1, 2]);
        yield 'ab';
      })(),
    );
    expect(out).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(out)).toBe(false);
    expect([...out]).toEqual([1, 2, 97, 98]);

    const rs = new ReadableStream({
      start(c) {
        c.enqueue('ok');
        c.close();
      },
    });
    const [b1, b2] = streams['stream/web'].ReadableStreamTee(rs);
    expect((await b1.getReader().read()).value).toBe('ok');
    expect((await b2.getReader().read()).value).toBe('ok');
    expect(() => streams['stream/web'].ReadableStreamTee(42)).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );

    const v8 = createV8Builtin({ advisoryHeapLimit: 64 * 1024 * 1024, callTimeoutMs: 100 });
    expect(v8.isStringOneByteRepresentation('')).toBe(true);
    expect(v8.isStringOneByteRepresentation('caf\u00e9\u00ff')).toBe(true);
    expect(v8.isStringOneByteRepresentation('\u0100')).toBe(false);
    expect(() => v8.isStringOneByteRepresentation(null)).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
  });
});
