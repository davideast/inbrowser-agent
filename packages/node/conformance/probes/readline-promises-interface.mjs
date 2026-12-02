import { Readline, createInterface } from 'node:readline/promises';
import { PassThrough } from 'node:stream';

// 1. Line iteration across LF, CRLF, and trailing partial line without newline
const in1 = new PassThrough();
const rl1 = createInterface({ input: in1, crlfDelay: Number.POSITIVE_INFINITY });
let closeCount = 0;
rl1.on('close', () => closeCount++);
in1.write('alpha\nbeta\r\ngamma');
in1.end();
const lines = [];
for await (const line of rl1) {
  lines.push(line);
}
rl1.close();

// 2. question() resolution + AbortSignal rejection
const in2 = new PassThrough();
const out2 = new PassThrough();
const rl2 = createInterface({ input: in2, output: out2 });
const qPromise = rl2.question('name? ');
in2.write('ada\n');
const answer = await qPromise;

const ac = new AbortController();
const abortedQ = rl2.question('wait? ', { signal: ac.signal });
ac.abort();
let abortCode = null;
try {
  await abortedQ;
} catch (err) {
  abortCode = err?.code ?? null;
}

const preAbort = AbortSignal.abort();
let preAbortCode = null;
try {
  await rl2.question('pre? ', { signal: preAbort });
} catch (err) {
  preAbortCode = err?.code ?? null;
}
const hasDispose = typeof rl2[Symbol.dispose] === 'function';
rl2[Symbol.dispose]();

// 3. Readline batch helper commit + rollback
const batchOut = new PassThrough();
const chunks = [];
batchOut.on('data', (c) => chunks.push(c.toString('utf8')));
const writer = new Readline(batchOut);
writer.cursorTo(0, 0).clearLine(0).moveCursor(2, 0).clearScreenDown();
const commitRet = await writer.commit();
writer.cursorTo(5, 5).rollback();
const rollbackRet = await writer.commit();

console.log(
  JSON.stringify({
    lines,
    closeCount,
    answer,
    abortCode,
    preAbortCode,
    hasDispose,
    commitRet,
    rollbackRet,
    ansi: chunks.join(''),
  }),
);
