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
  }),
);
