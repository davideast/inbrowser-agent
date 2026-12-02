import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'opendir-iter');
fs.mkdirSync(path.join(base, 'sub'), { recursive: true });
const fileA = path.join(base, 'a.txt');
fs.writeFileSync(fileA, 'alpha');
fs.writeFileSync(path.join(base, 'b.txt'), 'beta');
fs.symlinkSync('a.txt', path.join(base, 'link.txt'));

function errInfo(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object'
      ? { code: err.code || err.name, syscall: err.syscall ?? null }
      : { code: String(err), syscall: null };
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

// 1. opendirSync + readSync + closeSync + ERR_DIR_CLOSED.
const dSync = fs.opendirSync(base);
const syncPathMatches = dSync.path === base;
const syncEntries = [];
for (;;) {
  const e = dSync.readSync();
  if (e === null) break;
  syncEntries.push({
    name: e.name,
    isDirent: e instanceof fs.Dirent,
    parentMatches: e.parentPath === base,
    isFile: e.isFile(),
    isDir: e.isDirectory(),
    isSymlink: e.isSymbolicLink(),
  });
}
syncEntries.sort((a, b) => a.name.localeCompare(b.name));
dSync.closeSync();
const doubleCloseSyncErr = errInfo(() => dSync.closeSync())?.code;
const readSyncAfterCloseErr = errInfo(() => dSync.readSync())?.code;

// 2. fs.opendir (callback) + read(cb) + close(cb).
const cbNames = await new Promise((resolve, reject) => {
  fs.opendir(base, (err, dir) => {
    if (err) return reject(err);
    const out = [];
    const step = () => {
      dir.read((rErr, entry) => {
        if (rErr) return reject(rErr);
        if (entry === null) {
          dir.close((cErr) => (cErr ? reject(cErr) : resolve(out.sort())));
          return;
        }
        out.push(entry.name);
        step();
      });
    };
    step();
  });
});

// 3. fs.promises.opendir + read() promise + close() promise + closed errors.
const dProm = await fs.promises.opendir(pathToFileURL(base));
const promNames = [];
for (;;) {
  const e = await dProm.read();
  if (e === null) break;
  promNames.push(e.name);
}
promNames.sort();
await dProm.close();
const doubleClosePromErr = await errCodeAsync(() => dProm.close());
const readPromAfterCloseErr = await errCodeAsync(() => dProm.read());

// 4. Async iteration auto-closes on completion and on early break.
const dIter = await fs.promises.opendir(base);
const iterNames = [];
for await (const e of dIter) {
  iterNames.push(e.name);
}
iterNames.sort();
const afterIterCloseErr = errInfo(() => dIter.readSync())?.code;

const dBreak = await fs.promises.opendir(base);
let seenBeforeBreak = 0;
for await (const _e of dBreak) {
  seenBeforeBreak++;
  break;
}
const afterBreakCloseErr = errInfo(() => dBreak.readSync())?.code;

// 5. encoding: 'buffer'.
const dBuf = fs.opendirSync(base, { encoding: 'buffer' });
const bufFirst = dBuf.readSync();
const bufNameIsBuffer = Buffer.isBuffer(bufFirst?.name);
dBuf.closeSync();

// 6. Error conditions.
const missingErr = errInfo(() => fs.opendirSync(path.join(base, 'missing')));
const notDirErr = errInfo(() => fs.opendirSync(fileA));
const badBufferSizeErr = errInfo(() => fs.opendirSync(base, { bufferSize: 0 }))?.code;

// 7. Recursive readdirSync Dirent.parentPath across absolute, relative, trailing-slash, and URL paths.
const extraBase = path.join(root, 'fs-tree-extra');
const recDir = path.join(extraBase, 'g');
fs.mkdirSync(path.join(recDir, 'sub', 'deep'), { recursive: true });
fs.writeFileSync(path.join(recDir, 'a.txt'), 'a');
fs.writeFileSync(path.join(recDir, 'sub', 'b.txt'), 'b');
fs.writeFileSync(path.join(recDir, 'sub', 'deep', 'c.txt'), 'c');
const sortDirents = (list) =>
  list.sort((x, y) => `${x.parent}/${x.name}`.localeCompare(`${y.parent}/${y.name}`));

const recAbs = sortDirents(
  fs.readdirSync(recDir, { recursive: true, withFileTypes: true }).map((e) => ({
    name: e.name,
    parent: path.relative(recDir, e.parentPath),
    isDir: e.isDirectory(),
  })),
);
const recUrl = sortDirents(
  fs
    .readdirSync(pathToFileURL(recDir), { recursive: true, withFileTypes: true })
    .map((e) => ({ name: e.name, parent: path.relative(recDir, e.parentPath) })),
);

const savedCwd = process.cwd();
let recRel;
let recTrail;
let mkdirRel;
let mkdirRelPartial;
let mkdirRelDot;
let mkdirRelDotDot;
try {
  process.chdir(extraBase);
  recRel = sortDirents(
    fs
      .readdirSync('g', { recursive: true, withFileTypes: true })
      .map((e) => ({ name: e.name, parent: e.parentPath })),
  );
  recTrail = sortDirents(
    fs
      .readdirSync('g/', { recursive: true, withFileTypes: true })
      .map((e) => ({ name: e.name, parent: e.parentPath })),
  );
  mkdirRel = fs.mkdirSync('rel1/rel2/rel3', { recursive: true });
  mkdirRelPartial = fs.mkdirSync('rel1/rel4/rel5', { recursive: true });
  mkdirRelDot = fs.mkdirSync('./d1/./d2', { recursive: true });
  mkdirRelDotDot = fs.mkdirSync('rel1/../dd1/dd2', { recursive: true });
} finally {
  process.chdir(savedCwd);
}

// 8. Recursive mkdirSync / fsp.mkdir returns first created directory path (or undefined if existing).
const mkBase = path.join(extraBase, 'mk');
fs.mkdirSync(path.join(mkBase, 'real'), { recursive: true });
fs.symlinkSync(path.join(mkBase, 'real'), path.join(mkBase, 'link'));
const relMk = (v) => (typeof v === 'string' ? path.relative(mkBase, v) : (v ?? null));
const mkdirFirstCreated = {
  absNew: relMk(fs.mkdirSync(path.join(mkBase, 'm1', 'm2', 'm3'), { recursive: true })),
  absExist: relMk(fs.mkdirSync(path.join(mkBase, 'm1', 'm2'), { recursive: true })),
  absPartial: relMk(fs.mkdirSync(path.join(mkBase, 'm1', 'm4', 'm5'), { recursive: true })),
  absTrail: relMk(fs.mkdirSync(path.join(mkBase, 't1', 't2') + '/', { recursive: true })),
  linkAncestor: relMk(fs.mkdirSync(path.join(mkBase, 'link', 'x', 'y'), { recursive: true })),
  urlInput: relMk(fs.mkdirSync(pathToFileURL(path.join(mkBase, 'u1', 'u2')), { recursive: true })),
  bufInput: relMk(fs.mkdirSync(Buffer.from(path.join(mkBase, 'b1', 'b2')), { recursive: true })),
  promiseNew: relMk(await fs.promises.mkdir(path.join(mkBase, 'p1', 'p2'), { recursive: true })),
  promiseExist: relMk(await fs.promises.mkdir(path.join(mkBase, 'p1', 'p2'), { recursive: true })),
  nonRecursive: relMk(fs.mkdirSync(path.join(mkBase, 'nr'))),
  rel: mkdirRel,
  relPartial: mkdirRelPartial,
  relDot: mkdirRelDot,
  relDotDot: mkdirRelDotDot,
};

// 9. existsSync handles Buffer, Uint8Array, URL, and returns false for invalid/non-path inputs.
const existsResults = {
  strOk: fs.existsSync(fileA),
  strNul: fs.existsSync(fileA + '\0'),
  bufOk: fs.existsSync(Buffer.from(fileA)),
  u8Ok: fs.existsSync(new TextEncoder().encode(fileA)),
  urlOk: fs.existsSync(pathToFileURL(fileA)),
  urlHttp: fs.existsSync(new URL('https://example.com/a')),
  urlNul: fs.existsSync(new URL('file:///work/a%00b')),
  num: fs.existsSync(123),
  nullVal: fs.existsSync(null),
  undefVal: fs.existsSync(undefined),
  objVal: fs.existsSync({}),
  empty: fs.existsSync(''),
};

// 10. rmSync error code and syscall attribution.
const rmErrors = {
  missing: errInfo(() => fs.rmSync(path.join(extraBase, 'nope'))),
  dirNoRec: errInfo(() => fs.rmSync(path.join(recDir, 'sub'))),
  dirForceNoRec: errInfo(() => fs.rmSync(path.join(recDir, 'sub'), { force: true })),
};

console.log(
  JSON.stringify({
    syncPathMatches,
    syncEntries,
    doubleCloseSyncErr,
    readSyncAfterCloseErr,
    cbNames,
    promNames,
    doubleClosePromErr,
    readPromAfterCloseErr,
    iterNames,
    afterIterCloseErr,
    seenBeforeBreak,
    afterBreakCloseErr,
    bufNameIsBuffer,
    missingErr,
    notDirErr,
    badBufferSizeErr,
    recAbs,
    recUrl,
    recRel,
    recTrail,
    mkdirFirstCreated,
    existsResults,
    rmErrors,
  }),
);
