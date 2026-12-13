import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as nodeZlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearWasmModuleCache, loadWasmModuleSync } from '../../src/wasm-loader';
import { createWebCompressionStreams } from '../../src/web-compression-stream';
import { createZlib } from '../../src/zlib';
import { BROTLI_WASM_CACHE_KEY } from '../../src/zlib-brotli';
import { ZSTD_WASM_CACHE_KEY } from '../../src/zlib-zstd';

const req = createRequire(import.meta.url);

beforeAll(() => {
  loadWasmModuleSync(readFileSync(req.resolve('wasm-brotli/wasm_brotli_browser_bg.wasm')), {
    cacheKey: BROTLI_WASM_CACHE_KEY,
  });
  const bundle = readFileSync(req.resolve('@oneidentity/zstd-js/wasm/index.js'), 'utf8');
  const b64 = /data:application\/octet-stream;base64,([A-Za-z0-9+/=]+)/.exec(bundle)?.[1];
  if (!b64) throw new Error('missing embedded zstd wasm');
  loadWasmModuleSync(Buffer.from(b64, 'base64'), { cacheKey: ZSTD_WASM_CACHE_KEY });
});

afterAll(() => {
  clearWasmModuleCache();
});

type ZStream = NodeJS.ReadWriteStream & {
  _level?: number;
  _strategy?: number;
  _chunkSize: number;
  _outOffset: number;
  params(level?: unknown, strategy?: unknown, cb?: unknown): void;
  _processChunk(chunk: Uint8Array, flush: number, cb?: (err?: Error | null) => void): Buffer;
  close(): void;
  end(chunk?: unknown, cb?: () => void): void;
};

type AnyFn = (...args: unknown[]) => unknown;

function collectEnd(stream: NodeJS.ReadWriteStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    stream.on('data', (c: Buffer) => out.push(c));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(out)));
  });
}

describe('zlib v24 parity', () => {
  const zlib = createZlib((cb) => setTimeout(cb, 0)) as Record<string, AnyFn>;

  it('supports params() before write, mid-stream across stored/rle/huff/slow, and back-to-back', async () => {
    const d = zlib.createDeflate() as ZStream;
    const p = collectEnd(d);
    const parts: Buffer[] = [];
    const write = (buf: Buffer) => {
      parts.push(buf);
      d.write(buf);
    };
    const setParams = (lvl: unknown, strat: unknown) =>
      new Promise<void>((res, rej) =>
        d.params(lvl, strat, (err?: Error | null) => (err ? rej(err) : res())),
      );

    write(Buffer.from('aaa'.repeat(100)));
    await setParams(1, 3);
    write(Buffer.from('bbb'.repeat(100)));
    await setParams(0, 0);
    // 40 KiB exceeds 32 KiB window so stored->compressed exercises slide_hash/clear.
    write(Buffer.alloc(40000, 99));
    await setParams(6, 0);
    write(Buffer.alloc(40000, 99));
    await setParams(6, 2);
    write(Buffer.from('zzz'.repeat(50)));
    // undefined/NaN are accepted and coerce to 0 in handle.params per v24.
    await setParams(undefined, undefined);
    write(Buffer.from('tail'));
    d.end();

    const restored = nodeZlib.inflateSync(await p);
    expect(restored.equals(Buffer.concat(parts))).toBe(true);

    // Back-to-back params/write ordering without nesting callbacks.
    const d2 = zlib.createDeflate() as ZStream;
    const p2 = collectEnd(d2);
    d2.write('ab');
    d2.params(0, 0);
    d2.write('cd');
    d2.params(9, 1);
    d2.end('ef');
    expect(nodeZlib.inflateSync(await p2).toString()).toBe('abcdef');

    // Equal level/strategy validates callback synchronously.
    const d3 = zlib.createDeflate() as ZStream;
    expect(() => d3.params(-1, 0)).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    d3.close();
  });

  it('supports no-new construction, DEP0184 emission, inheritance and NaN defaulting', async () => {
    const warnings: unknown[][] = [];
    const tracked = createZlib(
      (cb) => setTimeout(cb, 0),
      () => () => {},
      {
        process: {
          emitWarning: (...args: unknown[]) => warnings.push(args),
        },
      },
    ) as Record<string, AnyFn & { prototype: object; name: string }>;

    for (const name of [
      'Deflate',
      'Inflate',
      'Gzip',
      'Gunzip',
      'DeflateRaw',
      'InflateRaw',
      'Unzip',
      'BrotliCompress',
      'BrotliDecompress',
    ]) {
      expect(tracked[name].name).toBe(name);
      const inst = tracked[name]() as ZStream;
      expect(inst).toBeInstanceOf(tracked[name] as unknown as new () => object);
      inst.close();
    }
    expect(warnings.length).toBe(1);
    expect(warnings[0][2]).toBe('DEP0184');

    // Zstd classes remain construct-only ES classes per v24.
    expect(() => tracked.ZstdCompress()).toThrow(TypeError);
    expect(tracked.ZstdDecompress.name).toBe('ZstdDecompress');

    // DeflateRaw.call on a setPrototypeOf subclass.
    function Sub(this: Record<string, unknown>) {
      Reflect.apply(tracked.DeflateRaw, this, []);
      this.custom = true;
    }
    Object.setPrototypeOf(Sub.prototype, tracked.DeflateRaw.prototype);
    Object.setPrototypeOf(Sub, tracked.DeflateRaw);
    const sub = Reflect.construct(Sub, []) as ZStream & { custom: boolean };
    expect(sub.custom).toBe(true);
    const done = collectEnd(sub);
    sub.end('inherited');
    expect(nodeZlib.inflateRawSync(await done).toString()).toBe('inherited');

    const gz = tracked.createGzip({ level: Number.NaN, strategy: Number.NaN }) as ZStream;
    expect(gz._level).toBe(-1);
    expect(gz._strategy).toBe(0);
    gz.close();
  });

  it('ignores decodeStrings:false, freezes codes/constants, and honors scoped maxLength', async () => {
    const gz = zlib.createGzip({ decodeStrings: false }) as ZStream;
    const p = collectEnd(gz);
    gz.end('caf\u00e9');
    expect(nodeZlib.gunzipSync(await p).toString('utf8')).toBe('caf\u00e9');

    const cDesc = Object.getOwnPropertyDescriptor(zlib, 'constants');
    expect(cDesc?.writable).toBe(false);
    expect(cDesc?.configurable).toBe(false);
    expect(Object.getPrototypeOf(zlib.constants)).toBeNull();
    expect(() => {
      (zlib.constants as unknown as Record<string, number>).Z_OK = 1;
    }).toThrow(TypeError);
    expect(() => {
      (zlib as Record<string, unknown>).codes = {};
    }).toThrow(TypeError);

    const capped = createZlib(
      (cb) => setTimeout(cb, 0),
      () => () => {},
      { maxLength: 64 },
    ) as Record<string, AnyFn>;
    const payload = nodeZlib.gzipSync(Buffer.alloc(128, 65));
    expect(() => capped.gunzipSync(payload)).toThrowError(
      expect.objectContaining({ code: 'ERR_BUFFER_TOO_LARGE' }),
    );
  });

  it('rejects trailing members/junk with rejectGarbageAfterEnd and validates boolean', async () => {
    const gz = nodeZlib.gzipSync('a');
    expect((zlib.gunzipSync(Buffer.concat([gz, gz])) as Buffer).toString()).toBe('aa');
    for (const trailing of [gz, Buffer.from([0]), Buffer.from('bad')]) {
      expect(() =>
        zlib.gunzipSync(Buffer.concat([gz, trailing]), { rejectGarbageAfterEnd: true }),
      ).toThrowError(expect.objectContaining({ code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' }));

      const s = zlib.createUnzip({ rejectGarbageAfterEnd: true }) as ZStream;
      const errP = collectEnd(s).catch((e: Error & { code?: string }) => e);
      await new Promise<void>((res) => s.write(gz, () => res()));
      s.end(trailing);
      const err = await errP;
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error & { code?: string }).code).toBe('ERR_TRAILING_JUNK_AFTER_STREAM_END');
    }

    expect(() => zlib.createInflate({ rejectGarbageAfterEnd: 1 })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
  });

  it('bounds-checks spoofed byteLength and outOffset, and validates brotli/zstd dictionary types', () => {
    const spoofed = new Uint8Array(1).fill(0x41);
    Object.defineProperty(spoofed, 'length', { get: () => 5000 });
    Object.defineProperty(spoofed, 'byteLength', { get: () => 5000 });
    for (const fn of ['deflateSync', 'brotliCompressSync', 'zstdDecompressSync']) {
      expect(() => zlib[fn](spoofed)).toThrowError(
        expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }),
      );
    }

    const d = zlib.createDeflate() as ZStream;
    d._outOffset = d._chunkSize + 1;
    expect(() => d._processChunk(Buffer.alloc(1), 4)).toThrowError(
      expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }),
    );
    d.close();

    // Non-Uint8Array view in sync and detached view handling.
    const u16 = new Uint16Array([0x4241]);
    expect((zlib.inflateSync(zlib.deflateSync(u16)) as Buffer).toString()).toBe('AB');

    for (const bad of [null, 'str', 1, {}, [1]]) {
      expect(() => zlib.createBrotliCompress({ dictionary: bad })).toThrowError(
        expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
      );
      expect(() => zlib.createZstdDecompress({ dictionary: bad })).toThrowError(
        expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
      );
    }

    expect(() => zlib.createGzip({ chunkSize: 0 })).toThrowError(/must be >= 64\. Received 0/);
  });

  it('supports brotli web CompressionStream/DecompressionStream and rejects junk/invalid chunks', async () => {
    const { CompressionStream: CS, DecompressionStream: DS } = createWebCompressionStreams({
      retain: () => () => {},
      getZlib: () => zlib,
    });
    expect(() => new CS('zstd' as CompressionFormat)).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );

    const readAll = async (readable: ReadableStream<Uint8Array>): Promise<Uint8Array[]> => {
      const reader = readable.getReader();
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) return chunks;
        chunks.push(value);
      }
    };

    const cs = new CS('brotli' as CompressionFormat);
    const w = cs.writable.getWriter();
    await w.write(new Uint8Array(Buffer.from('hello ')));
    await w.write(new Uint8Array(Buffer.from('brotli')));
    await w.close();
    const compChunks = await readAll(cs.readable);
    const compressed = Buffer.concat(compChunks);
    expect(Buffer.isBuffer(compChunks[0])).toBe(false);

    const ds = new DS('brotli' as CompressionFormat);
    const dw = ds.writable.getWriter();
    await dw.write(compressed);
    await dw.close();
    const dec = Buffer.concat(await readAll(ds.readable));
    expect(dec.toString()).toBe('hello brotli');

    const bad = Buffer.concat([compressed, Buffer.from([0])]);
    await expect(
      readAll(new Blob([bad]).stream().pipeThrough(new DS('brotli' as CompressionFormat))),
    ).rejects.toBeInstanceOf(TypeError);

    const sabCs = new CS('brotli' as CompressionFormat);
    await expect(
      sabCs.writable
        .getWriter()
        .write(new Uint8Array(new SharedArrayBuffer(4)) as unknown as Uint8Array<ArrayBuffer>),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_TYPE' });
  });
});
