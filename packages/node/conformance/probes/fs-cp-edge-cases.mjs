import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'cp-edge');
fs.mkdirSync(base, { recursive: true });

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

async function errCodeAsync(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

// Build source tree with file, subdir, relative symlink, and dangling symlink.
const src = path.join(base, 'src');
fs.mkdirSync(path.join(src, 'sub', 'skipdir'), { recursive: true });
fs.writeFileSync(path.join(src, 'keep.txt'), 'keep-v1');
fs.writeFileSync(path.join(src, 'skip.tmp'), 'skip');
fs.writeFileSync(path.join(src, 'sub', 'nested.txt'), 'nested');
fs.writeFileSync(path.join(src, 'sub', 'skipdir', 'hidden.txt'), 'nope');
fs.symlinkSync('keep.txt', path.join(src, 'rel-link.txt'));
fs.symlinkSync('missing-target.txt', path.join(src, 'dangling-link.txt'));

// 1. Recursive cpSync preserving symlinks (verbatimSymlinks: true) + sync filter.
const dst1 = path.join(base, 'dst1');
fs.cpSync(src, dst1, {
  recursive: true,
  verbatimSymlinks: true,
  filter(s) {
    return !s.endsWith('.tmp') && !s.endsWith('skipdir');
  },
});

// 2. Non-recursive cpSync on a directory fails.
const nonRecursiveErr = errCode(() => fs.cpSync(src, path.join(base, 'dst-nonrec')));

// 3. force: false preserves existing file; errorOnExist: true throws.
const fSrc = path.join(base, 'f-src.txt');
const fDst = path.join(base, 'f-dst.txt');
fs.writeFileSync(fSrc, 'new-content');
fs.writeFileSync(fDst, 'old-content');
fs.cpSync(fSrc, fDst, { force: false });
const afterNoForce = fs.readFileSync(fDst, 'utf8');
const errorOnExistCode = errCode(() => fs.cpSync(fSrc, fDst, { force: false, errorOnExist: true }));
fs.cpSync(fSrc, fDst, { force: true });
const afterForce = fs.readFileSync(fDst, 'utf8');

// 4. dereference: true resolves valid symlink to a regular file; dangling throws.
// Use filter: () => true on cpSync and also verify fs.promises.cp because Node
// v24.23.0's filterless C++ cpSyncCopyDir fast path leaves symlinks intact even
// when dereference: true is set.
const derefSrc = path.join(base, 'deref-src');
fs.mkdirSync(derefSrc, { recursive: true });
fs.writeFileSync(path.join(derefSrc, 'target.txt'), 'deref-body');
fs.symlinkSync('target.txt', path.join(derefSrc, 'link.txt'));
const derefDst = path.join(base, 'deref-dst');
fs.cpSync(derefSrc, derefDst, { recursive: true, dereference: true, filter: () => true });
const derefAsyncDst = path.join(base, 'deref-async-dst');
await fs.promises.cp(derefSrc, derefAsyncDst, { recursive: true, dereference: true });

const danglingDerefErr = errCode(() =>
  fs.cpSync(path.join(src, 'dangling-link.txt'), path.join(base, 'dangling-out.txt'), {
    dereference: true,
  }),
);

// 5. Structural errors: copy dir into self, dir over file, file over dir.
const intoSelfErr = errCode(() => fs.cpSync(src, path.join(src, 'inside'), { recursive: true }));
const existingFile = path.join(base, 'plain.txt');
fs.writeFileSync(existingFile, 'plain');
const dirOverFileErr = errCode(() => fs.cpSync(derefSrc, existingFile, { recursive: true }));
const existingDir = path.join(base, 'plain-dir');
fs.mkdirSync(existingDir, { recursive: true });
const fileOverDirErr = errCode(() => fs.cpSync(existingFile, existingDir));

// 6. preserveTimestamps + URL inputs.
const tsSrc = path.join(base, 'ts-src.txt');
const tsDst = path.join(base, 'ts-dst.txt');
fs.writeFileSync(tsSrc, 'ts');
fs.utimesSync(tsSrc, 1700000100, 1700000200);
fs.cpSync(pathToFileURL(tsSrc), pathToFileURL(tsDst), { preserveTimestamps: true });
const tsStat = fs.statSync(tsDst);

// 7. Async fs.promises.cp with async filter.
const dstAsync = path.join(base, 'dst-async');
await fs.promises.cp(src, dstAsync, {
  recursive: true,
  verbatimSymlinks: true,
  async filter(s) {
    await Promise.resolve();
    return !s.endsWith('.tmp') && !s.endsWith('skipdir') && !s.endsWith('dangling-link.txt');
  },
});

const asyncErrorOnExist = await errCodeAsync(() =>
  fs.promises.cp(fSrc, fDst, { force: false, errorOnExist: true }),
);

// 8. COPYFILE_EXCL fails when destination exists.
const exclErr = errCode(() => fs.cpSync(fSrc, fDst, { mode: fs.constants.COPYFILE_EXCL }));

console.log(
  JSON.stringify({
    dst1Keep: fs.readFileSync(path.join(dst1, 'keep.txt'), 'utf8'),
    dst1SkipExists: fs.existsSync(path.join(dst1, 'skip.tmp')),
    dst1SkipDirExists: fs.existsSync(path.join(dst1, 'sub', 'skipdir')),
    dst1Nested: fs.readFileSync(path.join(dst1, 'sub', 'nested.txt'), 'utf8'),
    dst1RelIsSymlink: fs.lstatSync(path.join(dst1, 'rel-link.txt')).isSymbolicLink(),
    dst1RelTarget: fs.readlinkSync(path.join(dst1, 'rel-link.txt')),
    dst1DanglingIsSymlink: fs.lstatSync(path.join(dst1, 'dangling-link.txt')).isSymbolicLink(),
    dst1DanglingTarget: fs.readlinkSync(path.join(dst1, 'dangling-link.txt')),
    nonRecursiveErr,
    afterNoForce,
    errorOnExistCode,
    afterForce,
    derefIsFile: fs.lstatSync(path.join(derefDst, 'link.txt')).isFile(),
    derefIsSymlink: fs.lstatSync(path.join(derefDst, 'link.txt')).isSymbolicLink(),
    derefBody: fs.readFileSync(path.join(derefDst, 'link.txt'), 'utf8'),
    derefAsyncIsFile: fs.lstatSync(path.join(derefAsyncDst, 'link.txt')).isFile(),
    derefAsyncIsSymlink: fs.lstatSync(path.join(derefAsyncDst, 'link.txt')).isSymbolicLink(),
    derefAsyncBody: fs.readFileSync(path.join(derefAsyncDst, 'link.txt'), 'utf8'),
    danglingDerefErr,
    intoSelfErr,
    dirOverFileErr,
    fileOverDirErr,
    preservedMtimeSec: Math.trunc(tsStat.mtimeMs / 1000),
    dstAsyncEntries: fs.readdirSync(dstAsync).sort(),
    asyncErrorOnExist,
    exclErr,
  }),
);
