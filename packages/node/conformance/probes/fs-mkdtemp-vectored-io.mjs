import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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

// 1b. Node 24 mkdtempDisposableSync and fs/promises.mkdtempDisposable.
const dispSync = fs.mkdtempDisposableSync(path.join(base, 'disp-s-'));
fs.mkdirSync(path.join(dispSync.path, 'nested'));
fs.writeFileSync(path.join(dispSync.path, 'nested', 'f.txt'), 'ok');
const dispSyncShape = {
  protoIsNull: Object.getPrototypeOf(dispSync) === null,
  ownNames: Object.getOwnPropertyNames(dispSync),
  ownSyms: Object.getOwnPropertySymbols(dispSync).map(String),
  sameFn: dispSync[Symbol.dispose] === dispSync.remove,
  existedBefore: fs.existsSync(dispSync.path),
  disposeRetUndef: dispSync[Symbol.dispose]() === undefined,
  existedAfter: fs.existsSync(dispSync.path),
  secondDisposeUndef: dispSync[Symbol.dispose]() === undefined,
  removeAfterDisposeUndef: dispSync.remove() === undefined,
};
const origCwd = process.cwd();
process.chdir(base);
const dispRel = fs.mkdtempDisposableSync('rel-s-');
const dispRelIsAbs = path.isAbsolute(dispRel.path);
process.chdir(origCwd);
const { remove: detachedSyncRemove } = dispRel;
detachedSyncRemove();
const dispRelRemovedAfterChdir = !fs.existsSync(path.join(base, dispRel.path));
const dispUrl = fs.mkdtempDisposableSync(pathToFileURL(path.join(base, 'url-s-')));
const dispUrlType = typeof dispUrl.path;
dispUrl.remove();
const dispBufErr = errCode(() => fs.mkdtempDisposableSync(path.join(base, 'buf-s-'), 'buffer'));
const dispBadPrefixErr = errCode(() => fs.mkdtempDisposableSync(123));

const dispAsync = await fsp.mkdtempDisposable(path.join(base, 'disp-a-'));
fs.writeFileSync(path.join(dispAsync.path, 'a.txt'), 'ok');
const dispAsyncShape = {
  protoIsNull: Object.getPrototypeOf(dispAsync) === null,
  ownNames: Object.getOwnPropertyNames(dispAsync),
  ownSyms: Object.getOwnPropertySymbols(dispAsync).map(String),
  sameFn: dispAsync[Symbol.asyncDispose] === dispAsync.remove,
  sameExport: fs.promises.mkdtempDisposable === fsp.mkdtempDisposable,
  existedBefore: fs.existsSync(dispAsync.path),
  disposeRetUndef: (await dispAsync[Symbol.asyncDispose]()) === undefined,
  existedAfter: fs.existsSync(dispAsync.path),
  secondDisposeUndef: (await dispAsync[Symbol.asyncDispose]()) === undefined,
  removeAfterDisposeUndef: (await dispAsync.remove()) === undefined,
};
process.chdir(base);
const dispAsyncRel = await fsp.mkdtempDisposable('rel-a-');
const dispAsyncRelIsAbs = path.isAbsolute(dispAsyncRel.path);
process.chdir(origCwd);
const { remove: detachedAsyncRemove } = dispAsyncRel;
await detachedAsyncRemove();
const dispAsyncRelRemovedAfterChdir = !fs.existsSync(path.join(base, dispAsyncRel.path));
let dispAsyncBufErr = null;
try {
  await fsp.mkdtempDisposable(path.join(base, 'buf-a-'), 'buffer');
} catch (err) {
  dispAsyncBufErr = err && typeof err === 'object' ? err.code || err.name : String(err);
}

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
    dispSyncShape,
    dispRelIsAbs,
    dispRelRemovedAfterChdir,
    dispUrlType,
    dispBufErr,
    dispBadPrefixErr,
    dispAsyncShape,
    dispAsyncRelIsAbs,
    dispAsyncRelRemovedAfterChdir,
    dispAsyncBufErr,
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
