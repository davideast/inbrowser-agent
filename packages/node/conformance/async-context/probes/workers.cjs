'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const path = require('node:path');
const { MessageChannel, Worker } = require('node:worker_threads');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const out = {};

  // 1. File worker spawned inside als.run('parent-file').
  out.fileWorker = await als.run('parent-file', async () => {
    const w = new Worker(path.join(__dirname, 'worker-child.cjs'));
    const exitP = new Promise((resolve) => w.once('exit', resolve));
    const msg = await new Promise((resolve, reject) => {
      als.run('listener-reg', () => {
        w.once('message', (data) => resolve({ data, onMsgStore: cur() }));
      });
      w.once('error', reject);
    });
    const code = await exitP;
    return { msg, code, after: cur() };
  });

  // 2. Eval worker with concurrent ALS + async/await + AsyncFunction.
  out.evalWorker = await als.run('parent-eval', async () => {
    const w = new Worker(
      `
      const { AsyncLocalStorage } = require('node:async_hooks');
      const { parentPort } = require('node:worker_threads');
      const als = new AsyncLocalStorage();
      const AF = Object.getPrototypeOf(async () => {}).constructor;
      const run = new AF('als', 'await null; return als.getStore();');
      als.run('ew', () => run(als)).then((v) => parentPort.postMessage(v));
      `,
      { eval: true },
    );
    const val = await new Promise((resolve, reject) => {
      w.once('message', resolve);
      w.once('error', reject);
    });
    await w.terminate();
    return { val, after: cur() };
  });

  // 3. MessageChannel created in 'mc-create', listener attached in 'mc-reg', posted in 'mc-post'.
  const ch = als.run('mc-create', () => new MessageChannel());
  const mcPromise = new Promise((resolve) => {
    als.run('mc-reg', () => {
      ch.port1.once('message', (v) => {
        resolve({ v, store: cur() });
        ch.port1.close();
        ch.port2.close();
      });
    });
  });
  als.run('mc-post', () => ch.port2.postMessage('ping'));
  out.messageChannel = await mcPromise;

  console.log(JSON.stringify(out));
}

main();
