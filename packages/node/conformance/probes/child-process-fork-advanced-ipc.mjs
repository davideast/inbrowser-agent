import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'fork-advanced');
fs.mkdirSync(base, { recursive: true });

const childScript = path.join(base, 'child.cjs');
fs.writeFileSync(
  childScript,
  `
process.on('message', (msg) => {
  const summary = {
    bigType: typeof msg.big,
    bigStr: String(msg.big),
    isMap: msg.map instanceof Map,
    mapEntries: [...msg.map.entries()],
    isSet: msg.set instanceof Set,
    setValues: [...msg.set.values()],
    isDate: msg.date instanceof Date,
    dateIso: msg.date.toISOString(),
    isRegExp: msg.re instanceof RegExp,
    reSource: msg.re.source,
    reFlags: msg.re.flags,
    isU8: msg.u8 instanceof Uint8Array,
    u8Bytes: [...msg.u8],
    isF16: msg.f16 instanceof Float16Array,
    f16Vals: [...msg.f16],
    bufIsView: ArrayBuffer.isView(msg.buf),
    bufBytes: [...msg.buf],
    isNaN: Number.isNaN(msg.nanVal),
    isPosInf: msg.posInf === Infinity,
    isNegInf: msg.negInf === -Infinity,
    isNegZero: Object.is(msg.negZero, -0),
    hasUndefKey: Object.prototype.hasOwnProperty.call(msg, 'undefVal'),
    undefIsUndefined: msg.undefVal === undefined,
    isCircular: msg.circ.self === msg.circ && msg.circ.tag === 'loop',
    isError: msg.err instanceof Error,
    isTypeError: msg.err instanceof TypeError,
    errName: msg.err.name,
    errMsg: msg.err.message,
    causeIsRangeError: msg.err.cause instanceof RangeError,
    causeMsg: msg.err.cause?.message ?? null,
  };
  const back = { tag: 'reply' };
  back.self = back;
  process.send({
    summary,
    replyBig: msg.big + 1n,
    replyMap: new Map([['r', 99]]),
    replyCirc: back,
  });
});
`,
);

const child = fork(childScript, [], {
  serialization: 'advanced',
  silent: true,
});
child.stdout.resume();
child.stderr.resume();
child.stdin.end();
const exitCodePromise = new Promise((resolve, reject) => {
  child.on('error', reject);
  child.on('exit', (code) => resolve(code));
});

const circ = { tag: 'loop' };
circ.self = circ;

const reply = await new Promise((resolve, reject) => {
  child.on('error', reject);
  child.once('message', resolve);
  child.send({
    big: 900719925474099312345n,
    map: new Map([
      ['k1', 1],
      ['k2', 2],
    ]),
    set: new Set(['a', 'b', 'c']),
    date: new Date('2026-01-02T03:04:05.678Z'),
    re: /hello-\d+/gi,
    u8: new Uint8Array([0, 1, 127, 255]),
    f16: new Float16Array([0, 1.5, -2.5, 8]).subarray(1, 3),
    buf: Buffer.from([10, 20, 30]),
    nanVal: Number.NaN,
    posInf: Number.POSITIVE_INFINITY,
    negInf: Number.NEGATIVE_INFINITY,
    negZero: -0,
    undefVal: undefined,
    circ,
    err: new TypeError('typed-boom', { cause: new RangeError('inner') }),
  });
});

child.disconnect();
const exitCode = await exitCodePromise;

console.log(
  JSON.stringify({
    summary: reply.summary,
    replyBigStr: String(reply.replyBig),
    replyBigType: typeof reply.replyBig,
    replyMapIsMap: reply.replyMap instanceof Map,
    replyMapEntries: [...reply.replyMap.entries()],
    replyCircOk: reply.replyCirc.self === reply.replyCirc && reply.replyCirc.tag === 'reply',
    exitCode,
  }),
);
