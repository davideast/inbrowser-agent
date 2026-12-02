import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'hardlinks');
fs.mkdirSync(base, { recursive: true });

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

// 1. Hard links: linkSync + nlink + shared inode + content mutation + unlink.
const orig = path.join(base, 'orig.txt');
const hard = path.join(base, 'hard.txt');
fs.writeFileSync(orig, 'hello');
fs.linkSync(orig, hard);
const sOrig = fs.statSync(orig);
const sHard = fs.statSync(hard);
fs.appendFileSync(hard, '-world');
const origAfterAppend = fs.readFileSync(orig, 'utf8');
const linkExistErr = errCode(() => fs.linkSync(orig, hard));
const linkMissingErr = errCode(() =>
  fs.linkSync(path.join(base, 'missing.txt'), path.join(base, 'out.txt')),
);
fs.unlinkSync(orig);
const hardAfterUnlink = fs.readFileSync(hard, 'utf8');
const hardNlinkAfterUnlink = fs.statSync(hard).nlink;

// Async link.
const hard2 = path.join(base, 'hard2.txt');
await fs.promises.link(hard, hard2);
const nlinkAfterAsyncLink = fs.statSync(hard2).nlink;

// 2. truncateSync / fsp.truncate: shrink, extend with NULs, default len 0.
const truncFile = path.join(base, 'trunc.bin');
fs.writeFileSync(truncFile, 'abcdefghij');
fs.truncateSync(truncFile, 4);
const afterShrink = fs.readFileSync(truncFile, 'utf8');
fs.truncateSync(truncFile, 7);
const afterExtend = Array.from(fs.readFileSync(truncFile));
await fs.promises.truncate(truncFile);
const afterDefaultTrunc = fs.statSync(truncFile).size;
const truncMissingErr = errCode(() => fs.truncateSync(path.join(base, 'nope.bin'), 2));

// 3. ftruncateSync / ftruncate (callback) + read-only fd error.
const ftruncFile = path.join(base, 'ftrunc.bin');
fs.writeFileSync(ftruncFile, '0123456789');
const rwFd = fs.openSync(ftruncFile, 'r+');
fs.ftruncateSync(rwFd, 5);
const ftruncShrink = fs.readFileSync(ftruncFile, 'utf8');
await new Promise((resolve, reject) => {
  fs.ftruncate(rwFd, 8, (err) => (err ? reject(err) : resolve()));
});
const ftruncExtend = Array.from(fs.readFileSync(ftruncFile));
fs.closeSync(rwFd);

const roFd = fs.openSync(ftruncFile, 'r');
const ftruncRoErr = errCode(() => fs.ftruncateSync(roFd, 2));
fs.closeSync(roFd);

// 4. utimesSync / futimesSync / lutimesSync.
const timeTarget = path.join(base, 'target-time.txt');
const timeLink = path.join(base, 'link-time.txt');
fs.writeFileSync(timeTarget, 'time');
fs.symlinkSync(timeTarget, timeLink);

fs.utimesSync(timeTarget, 1700001000, 1700002000);
const stUtimes = fs.statSync(timeTarget);

// utimes on symlink follows to target.
await fs.promises.utimes(timeLink, new Date(1700003000 * 1000), new Date(1700004000 * 1000));
const stAfterLinkUtimes = fs.statSync(timeTarget);

// futimes on open fd.
const tFd = fs.openSync(timeTarget, 'r+');
fs.futimesSync(tFd, 1700005000, 1700006000);
fs.closeSync(tFd);
const stAfterFutimes = fs.statSync(timeTarget);

// lutimes modifies symlink timestamps without modifying target timestamps.
fs.lutimesSync(timeLink, 1700007000, 1700008000);
const lstLink = fs.lstatSync(timeLink);
const stTargetAfterLutimes = fs.statSync(timeTarget);

console.log(
  JSON.stringify({
    nlinkBothTwo: sOrig.nlink === 2 && sHard.nlink === 2,
    sameIno: sOrig.ino === sHard.ino,
    origAfterAppend,
    linkExistErr,
    linkMissingErr,
    hardAfterUnlink,
    hardNlinkAfterUnlink,
    nlinkAfterAsyncLink,
    afterShrink,
    afterExtend,
    afterDefaultTrunc,
    truncMissingErr,
    ftruncShrink,
    ftruncExtend,
    ftruncRoErr,
    utimesSec: [Math.trunc(stUtimes.atimeMs / 1000), Math.trunc(stUtimes.mtimeMs / 1000)],
    linkUtimesTargetSec: [
      Math.trunc(stAfterLinkUtimes.atimeMs / 1000),
      Math.trunc(stAfterLinkUtimes.mtimeMs / 1000),
    ],
    futimesSec: [
      Math.trunc(stAfterFutimes.atimeMs / 1000),
      Math.trunc(stAfterFutimes.mtimeMs / 1000),
    ],
    lutimesLinkSec: [Math.trunc(lstLink.atimeMs / 1000), Math.trunc(lstLink.mtimeMs / 1000)],
    targetUnchangedAfterLutimes: [
      Math.trunc(stTargetAfterLutimes.atimeMs / 1000),
      Math.trunc(stTargetAfterLutimes.mtimeMs / 1000),
    ],
  }),
);
