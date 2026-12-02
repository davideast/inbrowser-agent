import fs from 'node:fs';
import path from 'node:path';
import {
  MessageChannel,
  MessagePort,
  Worker,
  isMainThread,
  locks,
  parentPort,
  receiveMessageOnPort,
  threadId,
  threadName,
  workerData,
} from 'node:worker_threads';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'wt');
fs.mkdirSync(base, { recursive: true });

function errName(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.name || err.code : String(err);
  }
}

// 1. Main-thread constants.
const mainInfo = {
  isMainThread,
  threadId,
  parentPortIsNull: parentPort === null,
  workerDataIsNull: workerData === null,
};

// 2. Local MessageChannel with ArrayBuffer transfer and close event.
const localCh = new MessageChannel();
const portInstances = [localCh.port1 instanceof MessagePort, localCh.port2 instanceof MessagePort];
const transferAb = new Uint8Array([1, 2, 3, 4]).buffer;
let portClosed = false;
const localClosed = new Promise((resolve) => {
  localCh.port2.on('close', () => {
    portClosed = true;
    resolve();
  });
});
const localReceived = await new Promise((resolve) => {
  localCh.port2.once('message', (msg) => {
    resolve({
      tag: msg.tag,
      bytes: [...new Uint8Array(msg.ab)],
    });
  });
  localCh.port1.postMessage({ tag: 'local', ab: transferAb }, [transferAb]);
});
const senderDetached = transferAb.byteLength === 0;
let closeWasSync = false;
localCh.port2.on('close', () => {
  closeWasSync = true;
});
localCh.port1.close();
localCh.port2.close();
const closeSyncAfterCall = closeWasSync;
await localClosed;

// 3. Worker file with workerData, SharedArrayBuffer, and transferred MessagePort.
const workerScript = path.join(base, 'worker.cjs');
fs.writeFileSync(
  workerScript,
  `
const { isMainThread, parentPort, threadId, workerData } = require('node:worker_threads');
const view = new Int32Array(workerData.sab);
const prev = Atomics.add(view, 0, 15);
Atomics.store(view, 1, 99);
workerData.port.postMessage({ via: 'port', prev, label: workerData.label, sum: workerData.nums.reduce((a, b) => a + b, 0) });
workerData.port.close();
const replyAb = new Uint8Array([9, 8, 7]).buffer;
parentPort.postMessage({
  via: 'parentPort',
  isMainThread,
  positiveThreadId: threadId > 0,
  replyAb,
}, [replyAb]);
`,
);

const sab = new SharedArrayBuffer(16);
const view = new Int32Array(sab);
Atomics.store(view, 0, 27);

const workerCh = new MessageChannel();
const portMsgPromise = new Promise((resolve) => {
  workerCh.port1.once('message', resolve);
});

const w = new Worker(workerScript, {
  workerData: { label: 'wt-data', nums: [10, 20, 30], sab, port: workerCh.port2 },
  transferList: [workerCh.port2],
});

let sawOnline = false;
w.on('online', () => {
  sawOnline = true;
});

const parentMsgPromise = new Promise((resolve, reject) => {
  w.on('error', reject);
  w.once('message', (msg) => {
    resolve({
      via: msg.via,
      isMainThread: msg.isMainThread,
      positiveThreadId: msg.positiveThreadId,
      replyBytes: [...new Uint8Array(msg.replyAb)],
    });
  });
});

const exitCodePromise = new Promise((resolve, reject) => {
  w.on('error', reject);
  w.on('exit', resolve);
});

const [portMsg, parentMsg, workerExitCode] = await Promise.all([
  portMsgPromise,
  parentMsgPromise,
  exitCodePromise,
]);
workerCh.port1.close();

const sabAfter = [Atomics.load(view, 0), Atomics.load(view, 1)];

// 4. eval: true worker with non-zero exit code.
const evalWorker = new Worker(
  "const { parentPort } = require('node:worker_threads'); parentPort.postMessage('from-eval'); process.exit(7);",
  { eval: true },
);
const evalMsg = await new Promise((resolve, reject) => {
  evalWorker.on('error', reject);
  evalWorker.once('message', resolve);
});
const evalExit = await new Promise((resolve, reject) => {
  evalWorker.on('error', reject);
  evalWorker.on('exit', resolve);
});

// 5. Expanded checks: receiveMessageOnPort, hasRef lifecycle, DataCloneError guards,
// pre-transfer queued messages, nested MessagePort transfer, addEventListener+start,
// empty eval, and ESM eval with transferred ArrayBuffer.
const syncCh = new MessageChannel();
const noop = () => {};
const hasRefStates = [syncCh.port1.hasRef()];
syncCh.port1.on('message', noop);
hasRefStates.push(syncCh.port1.hasRef());
syncCh.port1.off('message', noop);
hasRefStates.push(syncCh.port1.hasRef());
syncCh.port1.on('message', noop);
syncCh.port1.unref();
hasRefStates.push(syncCh.port1.hasRef());
syncCh.port1.ref();
hasRefStates.push(syncCh.port1.hasRef());
syncCh.port1.off('message', noop);

syncCh.port1.postMessage({ k: 'sync-1' });
const syncRecv1 = receiveMessageOnPort(syncCh.port2);
const syncRecv2 = receiveMessageOnPort(syncCh.port2);
syncCh.port1.close();
syncCh.port2.close();

const guardOuter = new MessageChannel();
const guardInner = new MessageChannel();
const cloneErrors = {
  missingTransfer: errName(() => guardOuter.port1.postMessage({ p: guardInner.port2 })),
  duplicateTransfer: errName(() =>
    guardOuter.port1.postMessage({}, [guardInner.port2, guardInner.port2]),
  ),
  selfTransfer: errName(() => guardOuter.port1.postMessage(guardOuter.port1, [guardOuter.port1])),
  invalidTransferList: errName(() => guardOuter.port1.postMessage({}, 'bad')),
  workerMissingTransfer: errName(
    () => new Worker('', { eval: true, workerData: { p: guardInner.port2 } }),
  ),
};
guardInner.port1.postMessage('early-nested');
const nestedMsg = await new Promise((resolve) => {
  guardOuter.port2.once('message', (msg) => {
    msg.p.once('message', (inner) => {
      msg.p.close();
      resolve(inner);
    });
  });
  guardOuter.port1.postMessage({ p: guardInner.port2 }, [guardInner.port2]);
});
cloneErrors.retransfer = errName(() => guardOuter.port1.postMessage({}, [guardInner.port2]));
guardOuter.port1.close();
guardOuter.port2.close();
guardInner.port1.close();

const domCh = new MessageChannel();
const domMsg = await new Promise((resolve) => {
  const onMsg = (ev) => {
    domCh.port2.removeEventListener('message', onMsg);
    resolve(ev.data);
  };
  domCh.port2.addEventListener('message', onMsg);
  domCh.port1.postMessage('via-dom-listener');
  domCh.port2.start();
});
domCh.port1.close();
domCh.port2.close();

const emptyEvalExit = await new Promise((resolve, reject) => {
  const ew = new Worker('', { eval: true });
  ew.on('error', reject);
  ew.on('exit', resolve);
});

const esmAb = new Uint8Array([3, 1, 4]).buffer;
const earlyCh = new MessageChannel();
earlyCh.port1.postMessage('queued-for-worker');
const esmWorker = new Worker(
  "import { parentPort, workerData } from 'node:worker_threads'; const queued = await new Promise((r) => workerData.port.once('message', r)); workerData.port.close(); parentPort.postMessage({ queued, bytes: [...new Uint8Array(workerData.ab)], argv1: process.argv[1] });",
  {
    eval: true,
    workerData: { ab: esmAb, port: earlyCh.port2 },
    transferList: [esmAb, earlyCh.port2],
  },
);
const esmAbDetached = esmAb.byteLength === 0;
const esmMsg = await new Promise((resolve, reject) => {
  esmWorker.on('error', reject);
  esmWorker.once('message', resolve);
});
const esmExit = await new Promise((resolve, reject) => {
  esmWorker.on('error', reject);
  esmWorker.on('exit', resolve);
});
earlyCh.port1.close();

// 6. Node 24 threadName, Worker options.name, Worker.prototype.threadName, locks,
// Float16Array in workerData/postMessage, and sync receiveMessageOnPort with transferList.
const namedW = new Worker(
  "import { parentPort, threadName, workerData } from 'node:worker_threads'; parentPort.postMessage({ threadName, isF16: workerData.f16 instanceof Float16Array, f16Vals: [...workerData.f16], f16SabVals: [...workerData.f16Sab] });",
  {
    eval: true,
    name: 'worker-alpha',
    workerData: {
      f16: new Float16Array([0, 1.5, -2.5, 4.0]).subarray(1, 3),
      f16Sab: new Float16Array(new SharedArrayBuffer(4)).fill(3.5),
    },
  },
);
const namedBeforeExit = namedW.threadName;
const namedMsg = await new Promise((resolve, reject) => {
  namedW.on('error', reject);
  namedW.once('message', resolve);
});
await new Promise((resolve) => namedW.once('exit', resolve));
const namedAfterExit = namedW.threadName;

const defNameW = new Worker(
  "import { parentPort, threadName } from 'node:worker_threads'; parentPort.postMessage(threadName);",
  { eval: true, name: '' },
);
const defWorkerName = await new Promise((resolve, reject) => {
  defNameW.on('error', reject);
  defNameW.once('message', resolve);
});
await new Promise((resolve) => defNameW.once('exit', resolve));

const nullNameW = new Worker(
  "import { parentPort, threadName } from 'node:worker_threads'; parentPort.postMessage(threadName);",
  { eval: true, name: null },
);
const nullWorkerName = await new Promise((resolve, reject) => {
  nullNameW.on('error', reject);
  nullNameW.once('message', resolve);
});
await new Promise((resolve) => nullNameW.once('exit', resolve));

let badNameCode = null;
try {
  new Worker('', { eval: true, name: 123 });
} catch (err) {
  badNameCode = err && typeof err === 'object' ? err.code || err.name : String(err);
}

let badBoolNameCode = null;
try {
  new Worker('', { eval: true, name: true });
} catch (err) {
  badBoolNameCode = err && typeof err === 'object' ? err.code || err.name : String(err);
}

async function readWorkerName(name) {
  const w = new Worker(
    "import { parentPort, threadName } from 'node:worker_threads'; parentPort.postMessage(threadName);",
    { eval: true, name },
  );
  const prop = w.threadName;
  const inside = await new Promise((resolve, reject) => {
    w.on('error', reject);
    w.once('message', resolve);
  });
  await new Promise((resolve) => w.once('exit', resolve));
  return { prop, inside };
}

const trimmedWorkerName = await readWorkerName('  padded-worker  ');
const blankWorkerName = await readWorkerName('   ');
const falseWorkerName = await readWorkerName(false);
const zeroWorkerName = await readWorkerName(0);

const lockWorker = new Worker(
  "import { locks, parentPort } from 'node:worker_threads'; parentPort.unref(); const res = await locks.request('wt-probe-lock', async (lock) => { const snap = await locks.query(); return { name: lock?.name ?? null, held: Boolean(snap.held?.some((e) => e.name === 'wt-probe-lock')) }; }); parentPort.postMessage(res);",
  { eval: true },
);
const lockWorkerMsg = await new Promise((resolve, reject) => {
  lockWorker.on('error', reject);
  lockWorker.once('message', resolve);
});
const lockWorkerExit = await new Promise((resolve) => lockWorker.once('exit', resolve));

const syncXferCh = new MessageChannel();
const syncInnerCh = new MessageChannel();
const syncAb = new Uint8Array([11, 22, 33, 44]).buffer;
const syncView = new Uint8Array(syncAb, 1, 2);
syncInnerCh.port1.postMessage('before-move');
syncXferCh.port1.postMessage({ ab: syncAb, view: syncView, p: syncInnerCh.port2 }, [
  syncAb,
  syncInnerCh.port2,
]);
const syncAbDetached = syncAb.byteLength === 0;
syncInnerCh.port1.postMessage('between-move-and-recv');
const syncXferRec = receiveMessageOnPort(syncXferCh.port2);
syncInnerCh.port1.postMessage('after-recv');
const syncMovedMsgs = [
  receiveMessageOnPort(syncXferRec.message.p),
  receiveMessageOnPort(syncXferRec.message.p),
  receiveMessageOnPort(syncXferRec.message.p),
  receiveMessageOnPort(syncXferRec.message.p) ?? null,
];
const syncXferSummary = {
  syncAbDetached,
  abBytes: [...new Uint8Array(syncXferRec.message.ab)],
  viewBytes: [...syncXferRec.message.view],
  sameBuf: syncXferRec.message.view.buffer === syncXferRec.message.ab,
  syncMovedMsgs,
};
syncXferCh.port1.close();
syncXferCh.port2.close();
syncInnerCh.port1.close();
syncXferRec.message.p.close();

console.log(
  JSON.stringify({
    mainInfo,
    portInstances,
    localReceived,
    senderDetached,
    closeSyncAfterCall,
    portClosed,
    sawOnline,
    portMsg,
    parentMsg,
    workerExitCode,
    sabAfter,
    evalMsg,
    evalExit,
    hasRefStates,
    syncRecv1,
    syncRecv2: syncRecv2 ?? null,
    cloneErrors,
    nestedMsg,
    domMsg,
    emptyEvalExit,
    esmAbDetached,
    esmMsg,
    esmExit,
    mainThreadName: threadName,
    workerThreadNameGetter: Boolean(
      Object.getOwnPropertyDescriptor(Worker.prototype, 'threadName')?.get,
    ),
    namedBeforeExit,
    namedMsg,
    namedAfterExit,
    defWorkerName,
    nullWorkerName,
    badNameCode,
    badBoolNameCode,
    trimmedWorkerName,
    blankWorkerName,
    falseWorkerName,
    zeroWorkerName,
    lockWorkerMsg,
    lockWorkerExit,
    locksMatchesNavigator: locks === globalThis.navigator?.locks,
    syncXferSummary,
  }),
);
