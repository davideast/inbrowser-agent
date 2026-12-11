import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearWasmModuleCache, loadWasmModuleSync } from '../../src/wasm-loader';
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

describe('zlib wasm correctness regressions', () => {
  const zlib = createZlib((cb) => setTimeout(cb, 0)) as Record<string, CallableFunction>;

  it('rejects wasm-unsupported large windows and lgwin |0 sign bypass at construction', () => {
    expect(() => zlib.createZstdCompress({ params: { 101: 28 } })).toThrowError(
      expect.objectContaining({ code: 'ENOSYS' }),
    );
    expect(() => zlib.createZstdDecompress({ params: { 100: 30 } })).toThrowError(
      expect.objectContaining({ code: 'ENOSYS' }),
    );
    expect(() => zlib.createBrotliCompress({ params: { 6: 1, 2: 0x8000001c } })).toThrowError(
      expect.objectContaining({ code: 'ERR_ZLIB_INITIALIZATION_FAILED' }),
    );
    expect(() => zlib.createBrotliCompress({ params: { 6: 1, 2: 2.5 } })).toThrowError(
      expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }),
    );
    expect(() => zlib.createBrotliCompress({ params: { 6: 1, 2: -1 } })).toThrowError(
      expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }),
    );
  });

  it('rejects corrupt/reserved blocks and fhd reserved bits instead of bypassing low windowLogMax shortcut', () => {
    // fhd 0x60 = single-segment 2-byte fcs; fcs = 2000; block type 3 is reserved.
    const badBlock = Buffer.from('28b52ffd60d006070000', 'hex');
    expect(() => zlib.zstdDecompressSync(badBlock, { params: { 100: 10 } })).toThrowError(
      expect.objectContaining({ code: 'ZSTD_error_frameParameter_windowTooLarge' }),
    );
    const reserved = Buffer.from('28b52ffd68d00629000068656c6c6f', 'hex');
    expect(() => zlib.zstdDecompressSync(reserved, { params: { 100: 10 } })).toThrowError(
      expect.objectContaining({ code: 'ZSTD_error_frameParameter_unsupported' }),
    );
  });

  it('wraps failed sync writes with codes and survives follow-up fresh sync calls', () => {
    expect(() => zlib.brotliDecompressSync(Buffer.from('not-brotli'))).toThrowError(
      expect.objectContaining({ code: expect.stringMatching(/^ERR_/) }),
    );
    expect(() => zlib.createGzip({ chunkSize: 64.5 })).toThrowError(
      expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }),
    );
    const rt = zlib.brotliDecompressSync(zlib.brotliCompressSync('after')) as Buffer;
    expect(rt.toString()).toBe('after');
  });

  it('preserves brotli large-window decode and q=0 across reset, and blocks reset or swallowed error during write', async () => {
    const comp = zlib.brotliCompressSync('hello', { params: { 6: 1, 2: 20 } }) as Buffer;
    const dec = zlib.createBrotliDecompress({ params: { 1: 1 } }) as NodeJS.ReadWriteStream & {
      reset(): void;
    };
    dec.reset();
    const out = await new Promise<Buffer>((resolveP, rejectP) => {
      const ch: Buffer[] = [];
      dec.on('data', (c: Buffer) => ch.push(c));
      dec.on('error', rejectP);
      dec.on('end', () => resolveP(Buffer.concat(ch)));
      dec.end(comp);
    });
    expect(out.toString()).toBe('hello');

    const inf = zlib.createInflate() as NodeJS.ReadWriteStream & { reset(): void };
    const errP = new Promise<Error>((res) => inf.on('error', res));
    inf.write(Buffer.from('garbage'));
    expect(() => inf.reset()).toThrow(/write is in progress/);
    expect(((await errP) as Error & { code?: string }).code).toBe('Z_DATA_ERROR');
  });

  it('rejects incomplete gzip member reset and unvalidated stub gzip / new Unzip asymmetries are gone', async () => {
    const gz = zlib.createGzip() as NodeJS.ReadWriteStream & { reset(): void };
    gz.resume();
    const errP = new Promise<Error & { code?: string }>((res) => gz.on('error', res));
    await new Promise<void>((res) => gz.write('hello', () => res()));
    gz.reset();
    expect((await errP).code).toBe('ERR_ZLIB_INCOMPLETE_FRAME');

    // _destroy then removeAllListeners('close') on standard new Unzip does not leak retain.
    let active = 0;
    const tracked = createZlib(
      (cb) => setTimeout(cb, 0),
      () => {
        active++;
        return () => {
          active--;
        };
      },
    ) as Record<string, new () => { destroy(): void; removeAllListeners(ev: string): void }>;
    const u = new tracked.Unzip();
    u.destroy();
    u.removeAllListeners('close');
    await new Promise((r) => setTimeout(r, 20));
    expect(active).toBe(0);
  });
});
