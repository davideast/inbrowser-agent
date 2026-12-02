import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'symlinks');
fs.mkdirSync(path.join(base, 'real-dir', 'nested'), { recursive: true });
const realFile = path.join(base, 'real-dir', 'file.txt');
fs.writeFileSync(realFile, 'real-data');

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

const rel = (p) => path.relative(fs.realpathSync(base), p).replaceAll('\\', '/');

const link1 = path.join(base, 'link1.txt');
const link2 = path.join(base, 'link2.txt');
const dirLink = path.join(base, 'dir-link');
const dangling = path.join(base, 'dangling.txt');
const loopA = path.join(base, 'loop-a');
const loopB = path.join(base, 'loop-b');

fs.symlinkSync('real-dir/file.txt', link1);
fs.symlinkSync('link1.txt', link2);
fs.symlinkSync('real-dir', dirLink);
fs.symlinkSync('does-not-exist.txt', dangling);
fs.symlinkSync('loop-b', loopA);
fs.symlinkSync('loop-a', loopB);

const lstatLink1 = fs.lstatSync(link1);
const statLink1 = fs.statSync(link1);
const lstatDangling = fs.lstatSync(dangling);
const statDanglingErr = errCode(() => fs.statSync(dangling));
const lstatReal = fs.lstatSync(realFile);

const rlStr = fs.readlinkSync(link1);
const rlBuf = fs.readlinkSync(link1, { encoding: 'buffer' });
const rlAsync = await fs.promises.readlink(link2);
const rlNonLinkErr = errCode(() => fs.readlinkSync(realFile));
const rlMissingErr = errCode(() => fs.readlinkSync(path.join(base, 'absent')));

const rpChain = rel(fs.realpathSync(link2));
const rpNative = rel(fs.realpathSync.native(link2));
const rpIntermediate = rel(fs.realpathSync(path.join(dirLink, 'nested', '..', 'file.txt')));
const rpAsync = rel(await fs.promises.realpath(path.join(dirLink, 'file.txt')));
const rpDanglingErr = errCode(() => fs.realpathSync(dangling));
const rpLoopErr = errCode(() => fs.realpathSync(loopA));

// Read and write through intermediate directory symlink and chained file symlink.
fs.appendFileSync(path.join(dirLink, 'file.txt'), '+via-dirlink');
const readViaChain = fs.readFileSync(link2, 'utf8');

const symlinkExistErr = errCode(() => fs.symlinkSync('real-dir/file.txt', link1));

console.log(
  JSON.stringify({
    lstatLink1: {
      isSymlink: lstatLink1.isSymbolicLink(),
      isFile: lstatLink1.isFile(),
    },
    statLink1: {
      isSymlink: statLink1.isSymbolicLink(),
      isFile: statLink1.isFile(),
    },
    lstatDangling: {
      isSymlink: lstatDangling.isSymbolicLink(),
      isFile: lstatDangling.isFile(),
    },
    statDanglingErr,
    lstatRealIsSymlink: lstatReal.isSymbolicLink(),
    rlStr,
    rlBufIsBuffer: Buffer.isBuffer(rlBuf),
    rlBufStr: rlBuf.toString('utf8'),
    rlAsync,
    rlNonLinkErr,
    rlMissingErr,
    rpChain,
    rpNative,
    rpIntermediate,
    rpAsync,
    rpDanglingErr,
    rpLoopErr,
    readViaChain,
    symlinkExistErr,
  }),
);
