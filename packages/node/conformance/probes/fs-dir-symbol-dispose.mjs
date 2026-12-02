import fs from 'node:fs';

const root = process.env.CONFORMANCE_ROOT || '/work';

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

const syncDir = fs.opendirSync(root);
const hasSyncDispose = typeof syncDir[Symbol.dispose] === 'function';
const hasAsyncDispose = typeof syncDir[Symbol.asyncDispose] === 'function';
const firstSyncReturn = syncDir[Symbol.dispose]();
const secondSyncErr = catchCode(() => syncDir[Symbol.dispose]());
const readAfterSyncErr = catchCode(() => syncDir.readSync());
const closeAfterSyncErr = catchCode(() => syncDir.closeSync());

const closedFirstDir = fs.opendirSync(root);
closedFirstDir.closeSync();
const syncDisposeAfterCloseErr = catchCode(() => closedFirstDir[Symbol.dispose]());

const asyncDir = await fs.promises.opendir(root);
const firstAsyncReturn = await asyncDir[Symbol.asyncDispose]();
let secondAsyncErr = null;
try {
  await asyncDir[Symbol.asyncDispose]();
} catch (err) {
  secondAsyncErr = err && typeof err === 'object' ? err.code || err.name : String(err);
}
const readAfterAsyncErr = catchCode(() => asyncDir.readSync());

const iterDir = await fs.promises.opendir(root);
for await (const _entry of iterDir) {
  break;
}
let asyncDisposeAfterIterErr = null;
try {
  await iterDir[Symbol.asyncDispose]();
} catch (err) {
  asyncDisposeAfterIterErr = err && typeof err === 'object' ? err.code || err.name : String(err);
}

console.log(
  JSON.stringify({
    hasSyncDispose,
    hasAsyncDispose,
    firstSyncReturn: firstSyncReturn === undefined,
    secondSyncErr,
    readAfterSyncErr,
    closeAfterSyncErr,
    syncDisposeAfterCloseErr,
    firstAsyncReturn: firstAsyncReturn === undefined,
    secondAsyncErr,
    readAfterAsyncErr,
    asyncDisposeAfterIterErr,
  }),
);
