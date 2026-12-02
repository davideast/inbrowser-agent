import { Readable } from 'node:stream';
import { buffer as consumeBuffer } from 'node:stream/consumers';
import zlib from 'node:zlib';

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return { name: err?.name ?? null, code: err?.code ?? null };
  }
}

async function catchStreamErr(stream, input) {
  return new Promise((resolve) => {
    stream.on('error', (err) => {
      resolve({ name: err?.name ?? null, code: err?.code ?? null });
    });
    stream.on('end', () => resolve(null));
    stream.end(input);
    stream.resume();
  });
}

const payload = Buffer.from('node24-zlib-streaming-parity-'.repeat(200));

// 1. Streaming roundtrips with chunked input across gzip, deflate, deflateRaw, unzip, brotli, zstd
async function streamRoundtrip(enc, dec, data) {
  const chunks = [];
  for (let i = 0; i < data.length; i += 257) {
    chunks.push(data.subarray(i, i + 257));
  }
  const compressed = await consumeBuffer(Readable.from(chunks).pipe(enc));
  const cChunks = [];
  for (let i = 0; i < compressed.length; i += 31) {
    cChunks.push(compressed.subarray(i, i + 31));
  }
  const restored = await consumeBuffer(Readable.from(cChunks).pipe(dec));
  return { ok: restored.equals(data), compressedLenGt0: compressed.length > 0 };
}

// 2. Explicit flush mode test (Z_SYNC_FLUSH emits bytes before end)
async function testGzipSyncFlush() {
  return new Promise((resolve, reject) => {
    const gz = zlib.createGzip();
    const out = [];
    gz.on('data', (c) => out.push(c));
    gz.on('error', reject);
    let flushedBytes = 0;
    gz.write('part-one:');
    gz.flush(zlib.constants.Z_SYNC_FLUSH, () => {
      flushedBytes = Buffer.concat(out).length;
      gz.write('part-two');
      gz.flush(zlib.constants.Z_FULL_FLUSH, () => {
        gz.end();
      });
    });
    gz.on('end', () => {
      const restored = zlib.gunzipSync(Buffer.concat(out)).toString('utf8');
      resolve({ flushedPositive: flushedBytes > 0, restored });
    });
  });
}

// 3. Truncated trailer errors for gzip, deflate, brotli, zstd
const gzFull = zlib.gzipSync(payload);
const dfFull = zlib.deflateSync(payload);
const brFull = zlib.brotliCompressSync(payload);
const zsFull = zlib.zstdCompressSync(payload);

const truncated = {
  gzipSync: catchCode(() => zlib.gunzipSync(gzFull.subarray(0, gzFull.length - 4))),
  gzipStream: await catchStreamErr(zlib.createGunzip(), gzFull.subarray(0, gzFull.length - 4)),
  deflateSync: catchCode(() => zlib.inflateSync(dfFull.subarray(0, dfFull.length - 4))),
  brotliSync: catchCode(() => zlib.brotliDecompressSync(brFull.subarray(0, brFull.length - 3))),
  zstdSync: catchCode(() => zlib.zstdDecompressSync(zsFull.subarray(0, zsFull.length - 3))),
  zstdStream: await catchStreamErr(
    zlib.createZstdDecompress(),
    zsFull.subarray(0, zsFull.length - 3),
  ),
  zstdEmpty: catchCode(() => zlib.zstdDecompressSync(Buffer.alloc(0))),
  zstdConcatOk:
    zlib.zstdDecompressSync(Buffer.concat([zsFull, zsFull])).length === payload.length * 2,
  zstdConcatTrunc: catchCode(() =>
    zlib.zstdDecompressSync(Buffer.concat([zsFull, zsFull.subarray(0, 5)])),
  ),
  unzipGzipSyncOk: zlib.unzipSync(gzFull).equals(payload),
  unzipDeflateSyncOk: zlib.unzipSync(dfFull).equals(payload),
  badGzipHeader: catchCode(() => zlib.gunzipSync(Buffer.from('not-a-gzip-stream'))),
};

// 4. windowLog / LGWIN bounds checks (valid + out-of-range)
const zstdWinOk = zlib
  .zstdDecompressSync(
    zlib.zstdCompressSync(payload, {
      params: { [zlib.constants.ZSTD_c_windowLog]: 16 },
    }),
    { params: { [zlib.constants.ZSTD_d_windowLogMax]: 16 } },
  )
  .equals(payload);
const zstdWinTooLow = catchCode(() =>
  zlib.zstdCompressSync(payload, { params: { [zlib.constants.ZSTD_c_windowLog]: 5 } }),
);
const zstdWinTooHigh = catchCode(() =>
  zlib.zstdCompressSync(payload, { params: { [zlib.constants.ZSTD_c_windowLog]: 99 } }),
);
const brotliLgwinOk = zlib
  .brotliDecompressSync(
    zlib.brotliCompressSync(payload, {
      params: { [zlib.constants.BROTLI_PARAM_LGWIN]: 16 },
    }),
  )
  .equals(payload);
const brotliLgwinBad = catchCode(() =>
  zlib.brotliCompressSync(payload, {
    params: { [zlib.constants.BROTLI_PARAM_LGWIN]: 99 },
  }),
);

console.log(
  JSON.stringify({
    streams: {
      gzip: await streamRoundtrip(zlib.createGzip(), zlib.createGunzip(), payload),
      unzipGzip: await streamRoundtrip(zlib.createGzip(), zlib.createUnzip(), payload),
      deflate: await streamRoundtrip(zlib.createDeflate(), zlib.createInflate(), payload),
      deflateRaw: await streamRoundtrip(zlib.createDeflateRaw(), zlib.createInflateRaw(), payload),
      brotli: await streamRoundtrip(
        zlib.createBrotliCompress(),
        zlib.createBrotliDecompress(),
        payload,
      ),
      zstd: await streamRoundtrip(zlib.createZstdCompress(), zlib.createZstdDecompress(), payload),
    },
    flush: await testGzipSyncFlush(),
    truncated,
    windowBounds: {
      zstdWinOk,
      zstdWinTooLow,
      zstdWinTooHigh,
      brotliLgwinOk,
      brotliLgwinBad,
    },
    v24Parity: {
      createUnzipInstanceof: zlib.createUnzip() instanceof zlib.Unzip,
      newUnzipInstanceof: new zlib.Unzip() instanceof zlib.Unzip,
      constantsCount: Object.keys(zlib.constants).length,
      zlibVernum: zlib.constants.ZLIB_VERNUM,
      brotliBlockSwitch: zlib.constants.BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH,
      brotliCompoundDict: zlib.constants.BROTLI_DECODER_ERROR_COMPOUND_DICTIONARY,
    },
  }),
);
