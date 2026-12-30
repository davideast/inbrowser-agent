import {
  MessageChannel,
  Worker,
  markAsUncloneable,
  receiveMessageOnPort,
} from 'node:worker_threads';

function errName(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.name || err.code : String(err);
  }
}

// (module
//   (import "e" "m" (memory 1 2 shared))
//   (func (export "add") (param i32) (result i32)
//     (i32.atomic.rmw.add (i32.const 0) (local.get 0))))
const wasmBytes = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f,
  0x02, 0x09, 0x01, 0x01, 0x65, 0x01, 0x6d, 0x02, 0x03, 0x01, 0x02, 0x03, 0x02, 0x01, 0x00, 0x07,
  0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x0c, 0x01, 0x0a, 0x00, 0x41, 0x00, 0x20,
  0x00, 0xfe, 0x1e, 0x02, 0x00, 0x0b,
]);

const mod = new WebAssembly.Module(wasmBytes);
const shared = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
const unshared = new WebAssembly.Memory({ initial: 1, maximum: 2 });
Atomics.store(new Int32Array(shared.buffer), 0, 10);

// 1. Local MessageChannel identity, expando stripping, and error guards.
const localCh = new MessageChannel();
const badExpando = { nope: true };
markAsUncloneable(badExpando);
shared.extra = badExpando;
localCh.port1.postMessage({ mem: shared, buf: shared.buffer, mod });
const localMsg = receiveMessageOnPort(localCh.port2).message;
const localInfo = {
  isMem: localMsg.mem instanceof WebAssembly.Memory,
  sameMem: localMsg.mem === shared,
  sameMemBuf: localMsg.mem.buffer === localMsg.buf,
  hasExtra: 'extra' in localMsg.mem,
  isMod: localMsg.mod instanceof WebAssembly.Module,
  sameMod: localMsg.mod === mod,
};

const markedShared = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
const markedMod = new WebAssembly.Module(wasmBytes);
const markedUnshared = new WebAssembly.Memory({ initial: 1, maximum: 1 });
markAsUncloneable(markedShared);
markAsUncloneable(markedMod);
markAsUncloneable(markedUnshared);

const errors = {
  unsharedPost: errName(() => localCh.port1.postMessage(unshared)),
  unsharedWorkerData: errName(() => new Worker('', { eval: true, workerData: unshared })),
  transferShared: errName(() => localCh.port1.postMessage(shared, [shared])),
  transferMod: errName(() => localCh.port1.postMessage(mod, [mod])),
  markedShared: errName(() => localCh.port1.postMessage(markedShared)),
  markedMod: errName(() => localCh.port1.postMessage(markedMod)),
  markedUnshared: errName(() => localCh.port1.postMessage(markedUnshared)),
};
localCh.port1.close();
localCh.port2.close();

// 2. Two threads mutating the same shared WebAssembly.Memory via workerData and postMessage.
const sab64 = new SharedArrayBuffer(64 * 1024 * 1024);
const sabView = new Int32Array(sab64, 0, 1);
Atomics.store(sabView, 0, 50);

const w1 = new Worker(
  `
  const { parentPort, workerData } = require('node:worker_threads');
  const inst = new WebAssembly.Instance(workerData.mod, { e: { m: workerData.mem } });
  inst.exports.add(12);
  Atomics.add(new Int32Array(workerData.sab64, 0, 1), 0, 8);
  parentPort.postMessage({
    memTag: Object.prototype.toString.call(workerData.mem),
    modTag: Object.prototype.toString.call(workerData.mod),
    sabLen: workerData.sab64.byteLength,
  });
  `,
  { eval: true, workerData: { mem: shared, mod, sab64 } },
);

const replyCh = new MessageChannel();
const w2 = new Worker(
  `
  const { parentPort } = require('node:worker_threads');
  parentPort.once('message', ({ mem, mod, port, sabView }) => {
    const inst = new WebAssembly.Instance(mod, { e: { m: mem } });
    inst.exports.add(20);
    mem.grow(1);
    Atomics.add(sabView, 0, 4);
    port.postMessage({
      memTag: Object.prototype.toString.call(mem),
      modTag: Object.prototype.toString.call(mod),
      viewLen: sabView.length,
      viewBufLen: sabView.buffer.byteLength,
    });
    port.close();
  });
  `,
  { eval: true },
);
w2.postMessage({ mem: shared, mod, port: replyCh.port2, sabView }, [replyCh.port2]);

const [r1, r2, e1, e2] = await Promise.all([
  new Promise((resolve, reject) => {
    w1.once('error', reject);
    w1.once('message', resolve);
  }),
  new Promise((resolve, reject) => {
    w2.once('error', reject);
    replyCh.port1.once('message', resolve);
  }),
  new Promise((resolve, reject) => {
    w1.once('error', reject);
    w1.once('exit', resolve);
  }),
  new Promise((resolve, reject) => {
    w2.once('error', reject);
    w2.once('exit', resolve);
  }),
]);
replyCh.port1.close();

// 3. WASI worker shim pattern: assigning self, Worker, importScripts, postMessage,
// and onmessage on globalThis inside a strict ESM worker must not throw or hijack
// host output/exit/messaging channels.
const shimWorker = new Worker(
  `
  import { Worker, parentPort } from 'node:worker_threads';
  const seen = [];
  parentPort.once('message', (data) => {
    globalThis.onmessage({ data });
  });
  Object.assign(globalThis, {
    self: globalThis,
    Worker,
    importScripts() {},
    postMessage(msg) {
      parentPort.postMessage(msg);
    },
  });
  globalThis.onmessage = (e) => {
    seen.push(e.data);
    console.log('shim-stdout-ok');
    globalThis.postMessage({ selfIsGlobal: globalThis.self === globalThis, seen });
  };
  `,
  { eval: true, stdout: true },
);
let shimStdout = '';
shimWorker.stdout.on('data', (chunk) => {
  shimStdout += chunk.toString('utf8');
});
const shimStdoutDone = new Promise((resolve) => {
  shimWorker.stdout.once('end', resolve);
});
const shimMsgs = [];
shimWorker.on('message', (m) => shimMsgs.push(m));
shimWorker.postMessage('hello-shim');
const [shimExit] = await Promise.all([
  new Promise((resolve, reject) => {
    shimWorker.once('error', reject);
    shimWorker.once('exit', resolve);
  }),
  shimStdoutDone,
]);

console.log(
  JSON.stringify({
    localInfo,
    errors,
    r1,
    r2,
    e1,
    e2,
    finalMemValue: Atomics.load(new Int32Array(shared.buffer), 0),
    finalMemBytes: shared.buffer.byteLength,
    finalSabValue: Atomics.load(sabView, 0),
    shimMsgs,
    shimStdout: shimStdout.trim(),
    shimExit,
  }),
);
