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

// write, writeFile, appendFile, chmod, utimes, sync, datasync, chown, and closed EBADF syscalls.
async function errDetail(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object'
      ? { code: err.code || err.name, syscall: err.syscall ?? null }
      : { code: String(err), syscall: null };
  }
}

const rwFile = path.join(root, 'fh-rw.bin');
const rwFh = await fs.promises.open(rwFile, 'w+');
const wBuf = Buffer.from('hello world');
const wPos = await rwFh.write(wBuf, 0, 5, 0);
const wStr = await rwFh.write('!', 5, 'utf8');
const wOpt = await rwFh.write(Buffer.from('XYZ'), { offset: 1, length: 1, position: 6 });
const wNullLen = await rwFh.write(Buffer.from('ab'), 1, null, 7);
const wSeq = await rwFh.write(Buffer.from('AB'));
const wHex = await rwFh.write('4344', null, 'hex');
const wBadArg = await errDetail(() => rwFh.write(123));
await rwFh.chmod(0o640);
await rwFh.utimes(1700001000, 1700002000);
await rwFh.sync();
await rwFh.datasync();
const rwStat = await rwFh.stat();
const hasChown = typeof rwFh.chown === 'function';
const rwText = fs.readFileSync(rwFile, 'utf8');
await rwFh.close();

// writeFile and appendFile advance sequentially from current handle position.
const wfFile = path.join(root, 'fh-wf.bin');
fs.writeFileSync(wfFile, '0123456789');
const wfFh = await fs.promises.open(wfFile, 'r+');
await wfFh.read(Buffer.alloc(3), 0, 3, null);
await wfFh.writeFile('AB');
await wfFh.appendFile('CD');
await wfFh.close();
const wfText = fs.readFileSync(wfFile, 'utf8');

const closedSyscalls = {
  write: await errDetail(() => rwFh.write(Buffer.from('x'))),
  writeFile: await errDetail(() => rwFh.writeFile('x')),
  appendFile: await errDetail(() => rwFh.appendFile('x')),
  chmod: await errDetail(() => rwFh.chmod(0o644)),
  chown: await errDetail(() => rwFh.chown(0, 0)),
  utimes: await errDetail(() => rwFh.utimes(1, 1)),
  sync: await errDetail(() => rwFh.sync()),
  datasync: await errDetail(() => rwFh.datasync()),
};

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
    writeResults: {
      posBytes: wPos.bytesWritten,
      posSameBuf: wPos.buffer === wBuf,
      posNullProto: Object.getPrototypeOf(wPos) === null,
      strBytes: wStr.bytesWritten,
      strBuf: wStr.buffer,
      strNullProto: Object.getPrototypeOf(wStr) === null,
      optBytes: wOpt.bytesWritten,
      nullLenBytes: wNullLen.bytesWritten,
      seqBytes: wSeq.bytesWritten,
      hexBytes: wHex.bytesWritten,
      badArgCode: wBadArg?.code ?? null,
    },
    rwText,
    rwMode: (rwStat.mode & 0o777).toString(8),
    rwTimesSec: [Math.trunc(rwStat.atimeMs / 1000), Math.trunc(rwStat.mtimeMs / 1000)],
    hasChown,
    wfText,
    closedSyscalls,
  }),
);
