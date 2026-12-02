import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'mkdtemp-vec');
fs.mkdirSync(base, { recursive: true });

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

// 1. mkdtempSync / mkdtemp (cb) / fsp.mkdtemp.
const prefix = path.join(base, 'tmp-');
const d1 = fs.mkdtempSync(prefix);
const d2 = await fs.promises.mkdtemp(prefix);
const d3 = await new Promise((resolve, reject) => {
  fs.mkdtemp(prefix, (err, dir) => (err ? reject(err) : resolve(dir)));
});
const dBuf = fs.mkdtempSync(prefix, { encoding: 'buffer' });
const mkdtempMissingParent = errCode(() => fs.mkdtempSync(path.join(base, 'no-such', 'p-')));

// 2. writevSync / writev (cb) sequential and positioned.
const vecFile = path.join(base, 'vec.bin');
const wFd = fs.openSync(vecFile, 'w+');
const backing = Buffer.from('XXhello-worldYY');
const wCount1 = fs.writevSync(wFd, [backing.subarray(2, 8), backing.subarray(8, 13)]);
const wCountEmpty = fs.writevSync(wFd, []);
const wCountPos = fs.writevSync(wFd, [Buffer.from('NODE'), Buffer.from('24')], 6);
const wCountCb = await new Promise((resolve, reject) => {
  fs.writev(wFd, [Buffer.from('!')], 12, (err, written) => (err ? reject(err) : resolve(written)));
});
fs.closeSync(wFd);
const fileAfterWritev = fs.readFileSync(vecFile, 'utf8');

// 3. readvSync / readv (cb) with subarray views (non-zero byteOffset), sequential & positioned.
const rFd = fs.openSync(vecFile, 'r');
const rBacking = Buffer.alloc(12, 0x2e);
const rSlice1 = rBacking.subarray(1, 5);
const rSlice2 = rBacking.subarray(7, 11);
const rCount1 = fs.readvSync(rFd, [rSlice1, rSlice2]);
const rTail = Buffer.alloc(10);
const rCount2 = fs.readvSync(rFd, [rTail]);
const rCountEof = fs.readvSync(rFd, [Buffer.alloc(4)]);
const rCountEmptyErr = errCode(() => fs.readvSync(rFd, []));
const rPos1 = Buffer.alloc(4);
const rPos2 = Buffer.alloc(3);
const rCountPos = await new Promise((resolve, reject) => {
  fs.readv(rFd, [rPos1, rPos2], 6, (err, bytesRead) => (err ? reject(err) : resolve(bytesRead)));
});

// 4. EBADF on mode mismatch and closed descriptors.
const writeOnReadErr = errCode(() => fs.writeSync(rFd, Buffer.from('x')));
const writevOnReadErr = errCode(() => fs.writevSync(rFd, [Buffer.from('x')]));
fs.closeSync(rFd);
const readOnClosedErr = errCode(() => fs.readSync(rFd, Buffer.alloc(1), 0, 1, 0));
const writeOnClosedErr = errCode(() => fs.writeSync(rFd, Buffer.from('x')));

const woFd = fs.openSync(path.join(base, 'wo.bin'), 'w');
const readOnWriteErr = errCode(() => fs.readSync(woFd, Buffer.alloc(1), 0, 1, 0));
const readvOnWriteErr = errCode(() => fs.readvSync(woFd, [Buffer.alloc(1)]));
fs.closeSync(woFd);

const aoFd = fs.openSync(path.join(base, 'ao.bin'), 'a');
const readOnAppendErr = errCode(() => fs.readSync(aoFd, Buffer.alloc(1), 0, 1, 0));
fs.closeSync(aoFd);

console.log(
  JSON.stringify({
    mkdtempAllDirs:
      fs.statSync(d1).isDirectory() &&
      fs.statSync(d2).isDirectory() &&
      fs.statSync(d3).isDirectory() &&
      fs.statSync(dBuf.toString('utf8')).isDirectory(),
    mkdtempAllUnique: new Set([d1, d2, d3, dBuf.toString('utf8')]).size === 4,
    mkdtempLengths: [d1, d2, d3].map((d) => d.length - prefix.length),
    mkdtempPrefixOk: [d1, d2, d3].every((d) => d.startsWith(prefix)),
    mkdtempBufIsBuffer: Buffer.isBuffer(dBuf),
    mkdtempMissingParent,
    wCount1,
    wCountEmpty,
    wCountPos,
    wCountCb,
    fileAfterWritev,
    rCount1,
    rBackingText: rBacking.toString('utf8'),
    rCount2,
    rTailText: rTail.subarray(0, rCount2).toString('utf8'),
    rCountEof,
    rCountEmptyErr,
    rCountPos,
    rPosText: `${rPos1.toString('utf8')}|${rPos2.toString('utf8')}`,
    writeOnReadErr,
    writevOnReadErr,
    readOnClosedErr,
    writeOnClosedErr,
    readOnWriteErr,
    readvOnWriteErr,
    readOnAppendErr,
  }),
);
