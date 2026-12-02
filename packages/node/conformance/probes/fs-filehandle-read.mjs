import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const file = path.join(root, 'fh-read.bin');
fs.writeFileSync(file, '0123456789abcdef');

async function errCode(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

const fh = await fs.promises.open(file, 'r');
const hasValidFd = typeof fh.fd === 'number' && fh.fd >= 0;

let closeEvents = 0;
fh.on('close', () => {
  closeEvents++;
});

// Positioned read must not advance sequential cursor.
const posBuf = Buffer.alloc(6, 0x5f);
const posRes = await fh.read(posBuf, 1, 4, 10);

// Options object positioned read.
const optBuf = Buffer.alloc(4);
const optRes = await fh.read({ buffer: optBuf, offset: 0, length: 4, position: 6 });

// Sequential reads advance cursor from 0 -> 5 -> 16 -> EOF.
const seq1Buf = Buffer.alloc(5);
const seq1 = await fh.read(seq1Buf, 0, 5, null);
const seq2Buf = Buffer.alloc(20);
const seq2 = await fh.read(seq2Buf, 0, 20);
const seq3Buf = Buffer.alloc(4);
const seq3 = await fh.read(seq3Buf, 0, 4, null);

// Zero-arg read at EOF returns 0 bytes with a Buffer.
const zeroArg = await fh.read();

// readFile from current position vs fresh handle + stat.
const st = await fh.stat();
const freshFh = await fs.promises.open(file, 'r');
const fullText = await freshFh.readFile('utf8');
const hasAsyncDispose = typeof freshFh[Symbol.asyncDispose] === 'function';
await freshFh[Symbol.asyncDispose]();
const afterDisposeErr = await errCode(() => freshFh.read(Buffer.alloc(2), 0, 2, 0));

// Close, double close, and read after close.
await fh.close();
const fdAfterClose = fh.fd;
const doubleCloseErr = await errCode(() => fh.close());
const readAfterCloseErr = await errCode(() => fh.read(Buffer.alloc(2), 0, 2, 0));

// Open missing file rejects with ENOENT.
const missingErr = await errCode(() => fs.promises.open(path.join(root, 'nope.txt'), 'r'));

// readv on FileHandle with explicit position.
const vFh = await fs.promises.open(file, 'r');
const v1 = Buffer.alloc(3);
const v2 = Buffer.alloc(4);
const vRes = await vFh.readv([v1, v2], 2);
await vFh.close();

console.log(
  JSON.stringify({
    hasValidFd,
    posBytes: posRes.bytesRead,
    posText: posBuf.toString('utf8'),
    posSameBuf: posRes.buffer === posBuf,
    optBytes: optRes.bytesRead,
    optText: optBuf.toString('utf8'),
    seq1Bytes: seq1.bytesRead,
    seq1Text: seq1Buf.toString('utf8'),
    seq2Bytes: seq2.bytesRead,
    seq2Text: seq2Buf.subarray(0, seq2.bytesRead).toString('utf8'),
    seq3Bytes: seq3.bytesRead,
    zeroArgBytes: zeroArg.bytesRead,
    zeroArgIsBuffer: Buffer.isBuffer(zeroArg.buffer),
    statSize: st.size,
    fullText,
    hasAsyncDispose,
    afterDisposeErr,
    fdAfterClose,
    closeEvents,
    doubleCloseErr,
    readAfterCloseErr,
    missingErr,
    readvBytes: vRes.bytesRead,
    readvText: v1.toString('utf8') + '|' + v2.toString('utf8'),
  }),
);
