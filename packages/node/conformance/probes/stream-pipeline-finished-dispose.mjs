import { PassThrough, Readable, Transform, Writable, duplexPair } from 'node:stream';
import {
  arrayBuffer as toArrayBuffer,
  blob as toBlob,
  buffer as toBuffer,
  bytes as toBytes,
  json as toJson,
  text as toText,
} from 'node:stream/consumers';
import { finished, pipeline } from 'node:stream/promises';

// 1. stream/promises pipeline (Readable -> Transform -> Writable)
const collected = [];
const upper = new Transform({
  transform(chunk, _enc, cb) {
    cb(null, chunk.toString('utf8').toUpperCase());
  },
});
const sink = new Writable({
  write(chunk, _enc, cb) {
    collected.push(chunk.toString('utf8'));
    cb();
  },
});
await pipeline(Readable.from(['hello ', 'node ', '24']), upper, sink);

// 2. pipeline with async generator transform + AbortSignal cancellation
const ac = new AbortController();
let abortErr = null;
const slow = new Readable({
  read() {},
});
const pAbort = pipeline(slow, new PassThrough(), { signal: ac.signal }).catch((err) => {
  abortErr = err?.code ?? err?.name ?? 'err';
});
ac.abort();
await pAbort;

// 3. stream/promises finished on Readable and Writable
const pt = new PassThrough();
const finPromise = finished(pt);
pt.resume();
pt.end('done');
await finPromise;

// 4. stream/consumers: text, buffer, json, arrayBuffer, blob
const cText = await toText(Readable.from(['abc', 'def']));
const cBuf = (await toBuffer(Readable.from([Buffer.from([1, 2]), Buffer.from([3])]))).toString(
  'hex',
);
const cJson = await toJson(Readable.from(['{"ok":true,', '"n":24}']));
const cAb = new Uint8Array(await toArrayBuffer(Readable.from([Buffer.from([9, 8])])));
const cBlob = await toBlob(Readable.from(['blob-data']));
const cBlobText = await cBlob.text();
const cBytes = await toBytes(Readable.from([new Uint8Array([4, 5]), 'xy']));
const cBytesIsPlainU8 = cBytes instanceof Uint8Array && !Buffer.isBuffer(cBytes);
const cBytesEmptyLen = (await toBytes(Readable.from([]))).byteLength;

// 5. duplexPair roundtrip
const [d0, d1] = duplexPair();
const pairRead = toText(d1);
d0.end('ping-pong');
const pairText = await pairRead;

async function catchAsyncCode(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? 'err';
  }
}

// 6. Symbol.asyncDispose on Readable (un-ended vs ended) and Writable (including idempotency)
const hasReadableAsyncDispose = typeof Readable.prototype[Symbol.asyncDispose] === 'function';
const hasWritableAsyncDispose = typeof Writable.prototype[Symbol.asyncDispose] === 'function';
const rDisp = new Readable({ read() {} });
const rFirstDisposeErr = await catchAsyncCode(() => rDisp[Symbol.asyncDispose]());
const rDestroyed = rDisp.destroyed;
const rSecondDisposeErr = await catchAsyncCode(() => rDisp[Symbol.asyncDispose]());

const rEnded = Readable.from(['x']);
await toText(rEnded);
const rEndedDisposeErr = await catchAsyncCode(() => rEnded[Symbol.asyncDispose]());

const wDisp = new Writable({
  write(_c, _e, cb) {
    cb();
  },
});
const wFirstDisposeErr = await catchAsyncCode(() => wDisp[Symbol.asyncDispose]());
const wDestroyed = wDisp.destroyed;
const wSecondDisposeErr = await catchAsyncCode(() => wDisp[Symbol.asyncDispose]());

console.log(
  JSON.stringify({
    pipelineOut: collected.join(''),
    abortErr,
    finishedOk: true,
    consumers: {
      cText,
      cBuf,
      cJson,
      cAb: [...cAb],
      cBlobSize: cBlob.size,
      cBlobText,
      cBytes: [...cBytes],
      cBytesIsPlainU8,
      cBytesEmptyLen,
    },
    pairText,
    dispose: {
      hasReadableAsyncDispose,
      hasWritableAsyncDispose,
      rFirstDisposeErr,
      rDestroyed,
      rSecondDisposeErr,
      rEndedDisposeErr,
      wFirstDisposeErr,
      wDestroyed,
      wSecondDisposeErr,
    },
  }),
);
