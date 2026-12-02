import fs from 'node:fs';
import path from 'node:path';
import {
  MessageChannel,
  Worker,
  isMainThread,
  parentPort,
  threadId,
  workerData,
} from 'node:worker_threads';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'wt');
fs.mkdirSync(base, { recursive: true });

// 1. Main-thread constants.
const mainInfo = {
  isMainThread,
  threadId,
  parentPortIsNull: parentPort === null,
  workerDataIsNull: workerData === null,
};

// 2. Local MessageChannel with ArrayBuffer transfer and close event.
const localCh = new MessageChannel();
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
localCh.port1.close();
localCh.port2.close();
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

console.log(
  JSON.stringify({
    mainInfo,
    localReceived,
    senderDetached,
    portClosed,
    sawOnline,
    portMsg,
    parentMsg,
    workerExitCode,
    sabAfter,
    evalMsg,
    evalExit,
  }),
);
