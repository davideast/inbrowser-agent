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

// 5. Async gzip options + new Unzip parity and multi-member unzip
const gzipAsyncInfo = await new Promise((resolve, reject) => {
  zlib.gzip(Buffer.from('hello'), { level: 1, info: true }, (err, res) => {
    if (err) reject(err);
    else
      resolve({ hasEngine: !!res.engine, ok: zlib.gunzipSync(res.buffer).toString() === 'hello' });
  });
});
const multiGz = Buffer.concat([zlib.gzipSync('aa'), zlib.gzipSync('bb')]);
const newUnzipOut = await consumeBuffer(
  Readable.from([multiGz]).pipe(new zlib.Unzip({ chunkSize: 128 })),
);

// 6. reset() preserves constructor params; mid-write reset rejected
const resetStream = zlib.createZstdDecompress({
  params: { [zlib.constants.ZSTD_d_windowLogMax]: 10 },
});
resetStream.reset();
const defaultWlFrame = await consumeBuffer(
  Readable.from([Buffer.from('hello')]).pipe(zlib.createZstdCompress()),
);
const resetKeepsWindow = await catchStreamErr(resetStream, defaultWlFrame);
const midWrite = zlib.createGzip();
midWrite.resume();
midWrite.write('hello');
const midWriteReset = catchCode(() => midWrite.reset());

// 7. rejectGarbageAfterEnd and zstd junk ignoring, sync and async
const junk = Buffer.from('garbage');
const rejectSync = {
  inflate: catchCode(() =>
    zlib.inflateSync(Buffer.concat([dfFull, junk]), { rejectGarbageAfterEnd: true }),
  ),
  brotli: catchCode(() =>
    zlib.brotliDecompressSync(Buffer.concat([brFull, junk]), { rejectGarbageAfterEnd: true }),
  ),
  zstd: catchCode(() =>
    zlib.zstdDecompressSync(Buffer.concat([zsFull, junk]), { rejectGarbageAfterEnd: true }),
  ),
  zstdIgnored: zlib.zstdDecompressSync(Buffer.concat([zsFull, junk])).equals(payload),
};
const rejectAsyncZstd = await new Promise((resolve) => {
  zlib.zstdDecompress(Buffer.concat([zsFull, junk]), { rejectGarbageAfterEnd: true }, (err) => {
    resolve({ name: err?.name ?? null, code: err?.code ?? null });
  });
});

// 8. pledgedSrcSize validation + mismatch on sync e_end and fcs in flushed stream header
const pledgeBad = {
  str: catchCode(() => zlib.createZstdCompress({ pledgedSrcSize: '5' })),
  nan: catchCode(() => zlib.createZstdCompress({ pledgedSrcSize: Number.NaN })),
  neg: catchCode(() => zlib.createZstdDecompress({ pledgedSrcSize: -1 })),
  mismatch: catchCode(() => zlib.zstdCompressSync('hello', { pledgedSrcSize: 99 })),
  zeroMismatch: catchCode(() => zlib.zstdCompressSync('hello', { pledgedSrcSize: 0 })),
};
const pledgeFlushed = await new Promise((resolve, reject) => {
  const c = zlib.createZstdCompress({ pledgedSrcSize: 5 });
  const ch = [];
  c.on('data', (d) => ch.push(d));
  c.on('error', reject);
  c.write('hel');
  c.flush(() => c.end('lo'));
  c.on('end', () => {
    const out = Buffer.concat(ch);
    resolve({
      header: out.subarray(0, 6).toString('hex'),
      decoded: zlib.zstdDecompressSync(out).toString(),
    });
  });
});

// 9. bad zstd write callback not invoked as success before error; flush out-of-range
const badOrder = await new Promise((resolve) => {
  const events = [];
  const d = zlib.createZstdDecompress();
  d.on('error', (e) => events.push('err:' + e.code));
  d.on('close', () => {
    events.push('close');
    resolve(events);
  });
  d.write(Buffer.from('bad-not-zstd'), (e) => events.push('wcb:' + (e ? e.code : 'ok')));
  d.end();
});
const badFlush = catchCode(() => zlib.createZstdCompress().flush(3, () => {}));

// 10. incomplete zstd frame reset guard + eager 1-3 byte prefix rejection
const resetCases = await Promise.all([
  new Promise((resolve) => {
    const c = zlib.createZstdCompress();
    let dataBytes = 0;
    c.on('data', (d) => (dataBytes += d.length));
    c.on('error', (e) => resolve({ code: e.code, errno: e.errno, hasData: dataBytes > 0 }));
    c.write('hello');
    c.flush(() => c.reset());
  }),
  new Promise((resolve, reject) => {
    const c = zlib.createZstdCompress();
    const ch = [];
    c.on('data', (d) => ch.push(d));
    c.on('error', reject);
    c.on('end', () => resolve(zlib.zstdDecompressSync(Buffer.concat(ch)).toString()));
    c.write('hello', () => {
      c.reset();
      c.end('ok');
    });
  }),
  new Promise((resolve) => {
    const c = zlib.createZstdCompress({ chunkSize: 64 });
    c.on('data', () => {
      if (!c.destroyed) c.reset();
    });
    c.on('error', (e) => resolve(e.code));
    c.end(Buffer.alloc(200).map((_, i) => (i * 37) & 0xff));
  }),
]);
const shortPrefixes = [
  Buffer.from('bad'),
  Buffer.from([0x28, 0x00]),
  Buffer.from([0x28, 0xb5, 0x00]),
  Buffer.from([0x28, 0xb5, 0x2f]),
].map((b) => catchCode(() => zlib.zstdDecompressSync(b)));
const shortNoEnd = await new Promise((resolve) => {
  const ev = [];
  const d = zlib.createZstdDecompress();
  d.on('error', (e) => ev.push('err:' + e.code + ':' + e.errno));
  d.on('close', () => resolve(ev));
  d.write(Buffer.from([0x28]), () => {
    ev.push('first-ok');
    d.write(Buffer.from([0x00]), (e) => ev.push('second:' + (e ? e.code : 'ok')));
  });
});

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
      gzipAsyncInfo,
      newUnzipOut: newUnzipOut.toString(),
      resetKeepsWindow,
      midWriteReset,
      rejectSync,
      rejectAsyncZstd,
      pledgeBad,
      pledgeFlushed,
      badOrder,
      badFlush,
      resetCases,
      shortPrefixes,
      shortNoEnd,
    },
  }),
);
