import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'fork-json');
fs.mkdirSync(base, { recursive: true });

const childScript = path.join(base, 'child.cjs');
fs.writeFileSync(
  childScript,
  `
const seenSeq = [];
let childSendCbErr = 'unset';
let childDisconnected = false;

process.on('disconnect', () => {
  childDisconnected = true;
  process.stdout.write(JSON.stringify({ childDisconnected, connectedAfter: process.connected, childSendCbErr }));
});

process.on('message', (msg) => {
  if (msg.type === 'echo') {
    process.send(
      {
        type: 'echo-reply',
        argv: process.argv.slice(2),
        tag: process.env.IPC_TAG || '',
        hasUndefKey: Object.prototype.hasOwnProperty.call(msg.payload, 'drop'),
        payload: msg.payload,
        connected: process.connected,
      },
      (err) => {
        childSendCbErr = err === null ? null : (err.code || err.name);
      },
    );
  } else if (msg.type === 'seq') {
    seenSeq.push(msg.n);
    if (seenSeq.length === 20) {
      process.send({ type: 'seq-done', seenSeq });
    }
  }
});
`,
);

const child = fork(childScript, ['alpha', 'beta'], {
  silent: true,
  serialization: 'json',
  env: { ...process.env, IPC_TAG: 'json-tag' },
});

const connectedInitial = child.connected;
const stdoutChunks = [];
const stdoutEnded = new Promise((resolve) => {
  child.stdout.on('end', resolve);
});
child.stdout.on('data', (c) => stdoutChunks.push(c));
child.stderr.resume();
child.stdin.end();

let echoReply = null;
let seqReply = null;
let parentDisconnectCount = 0;

const gotEcho = new Promise((resolve) => {
  child.on('message', (msg) => {
    if (msg.type === 'echo-reply') {
      echoReply = msg;
      resolve();
    }
  });
});

const gotSeq = new Promise((resolve) => {
  child.on('message', (msg) => {
    if (msg.type === 'seq-done') {
      seqReply = msg.seenSeq;
      resolve();
    }
  });
});

const disconnected = new Promise((resolve) => {
  child.on('disconnect', () => {
    parentDisconnectCount++;
    resolve();
  });
});

const exited = new Promise((resolve, reject) => {
  child.on('error', reject);
  child.on('exit', (code, signal) => resolve({ code, signal }));
});

let parentSendCbErr = 'unset';
const sendRet = child.send(
  {
    type: 'echo',
    payload: {
      str: 'hello',
      num: 123.5,
      bool: true,
      nil: null,
      arr: [1, 'two', false],
      nested: { ok: true },
      drop: undefined,
      custom: {
        toJSON() {
          return 'from-toJSON';
        },
      },
    },
  },
  (err) => {
    parentSendCbErr = err === null ? null : err.code || err.name;
  },
);

await gotEcho;

for (let i = 0; i < 20; i++) {
  child.send({ type: 'seq', n: i });
}
await gotSeq;

child.disconnect();
await disconnected;
const connectedAfterDisconnect = child.connected;

const sendAfterDisconnectErr = await new Promise((resolve) => {
  const onErr = (err) => resolve(err.code || err.name);
  child.once('error', onErr);
  child.send({ type: 'late' }, (err) => {
    child.removeListener('error', onErr);
    resolve(err ? err.code || err.name : null);
  });
});

const [exitInfo] = await Promise.all([exited, stdoutEnded]);
const childStdout = JSON.parse(Buffer.concat(stdoutChunks).toString('utf8'));

console.log(
  JSON.stringify({
    connectedInitial,
    sendRet: typeof sendRet === 'boolean',
    parentSendCbErr,
    echoReply,
    seqInOrder:
      Array.isArray(seqReply) && seqReply.length === 20 && seqReply.every((v, i) => v === i),
    parentDisconnectCount,
    connectedAfterDisconnect,
    sendAfterDisconnectErr,
    exitInfo,
    childStdout,
  }),
);
