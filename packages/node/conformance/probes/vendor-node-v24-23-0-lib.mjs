import assert from 'node:assert';
import { createSecretKey, webcrypto } from 'node:crypto';
import dc from 'node:diagnostics_channel';
import { addAbortListener } from 'node:events';
import path from 'node:path';
import querystring from 'node:querystring';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import util from 'node:util';

// 1. assert.Assert (added in Node v24 lib/assert.js)
const customAssert = new assert.Assert({ diff: 'simple', skipPrototype: true });
class BoxA {
  constructor(v) {
    this.v = v;
  }
}
class BoxB {
  constructor(v) {
    this.v = v;
  }
}
let skipProtoPassed = false;
try {
  customAssert.deepStrictEqual(new BoxA(1), new BoxB(1));
  skipProtoPassed = true;
} catch {
  skipProtoPassed = false;
}
let defaultStrictFailed = false;
try {
  assert.deepStrictEqual(new BoxA(1), new BoxB(1));
} catch (err) {
  defaultStrictFailed = err?.code === 'ERR_ASSERTION';
}
let partialPassed = false;
try {
  customAssert.partialDeepStrictEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 2 } });
  partialPassed = true;
} catch {
  partialPassed = false;
}

// 2. diagnostics_channel (exercises internalBinding('diagnostics_channel'))
const ch = dc.channel('conformance.vendor.probe');
const dcBefore = ch.hasSubscribers;
const received = [];
const onMsg = (msg) => received.push(msg.n);
ch.subscribe(onMsg);
const dcDuring = ch.hasSubscribers;
ch.publish({ n: 7 });
const unsubscribed = ch.unsubscribe(onMsg);
const dcAfter = ch.hasSubscribers;
const tc = dc.tracingChannel('conformance.vendor.trace');
const traceEvents = [];
const traceSubs = {
  start(ctx) {
    traceEvents.push(`start:${ctx.id}`);
  },
  end(ctx) {
    traceEvents.push(`end:${ctx.result}`);
  },
};
tc.subscribe(traceSubs);
const traceResult = tc.traceSync(() => 21 * 2, { id: 't1' });
tc.unsubscribe(traceSubs);

// 3. path.matchesGlob (exercises internal/fs/glob)
const globPosixHit = path.posix.matchesGlob('/a/b/c.js', '/a/**/*.js');
const globPosixMiss = path.posix.matchesGlob('/a/b/c.ts', '/a/**/*.js');
const globWinHit = path.win32.matchesGlob('C:\\src\\app.mjs', 'C:\\src\\*.mjs');
let globErrCode = null;
try {
  path.posix.matchesGlob(123, '*.js');
} catch (err) {
  globErrCode = err?.code ?? null;
}

// 4. util.isDeepStrictEqual on KeyObject & CryptoKey (exercises internal/crypto/keys)
const rawA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const rawB = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const rawC = new Uint8Array([16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
const koA = createSecretKey(rawA);
const koB = createSecretKey(rawB);
const koC = createSecretKey(rawC);
const ckA = await webcrypto.subtle.importKey('raw', rawA, { name: 'HMAC', hash: 'SHA-256' }, true, [
  'sign',
  'verify',
]);
const ckB = await webcrypto.subtle.importKey('raw', rawB, { name: 'HMAC', hash: 'SHA-256' }, true, [
  'verify',
  'sign',
]);
const ckC = await webcrypto.subtle.importKey('raw', rawA, { name: 'HMAC', hash: 'SHA-256' }, true, [
  'sign',
]);
const ckD = await webcrypto.subtle.importKey('raw', rawC, { name: 'HMAC', hash: 'SHA-256' }, true, [
  'sign',
  'verify',
]);

// 5. util.parseArgs default args (exercises internal/options getOptionValue('--eval'))
const defaultParsed = util.parseArgs({ allowPositionals: true });
const negParsed = util.parseArgs({
  args: ['--no-color', 'item'],
  options: { color: { type: 'boolean', default: true } },
  allowNegative: true,
  allowPositionals: true,
});

// 6. readline history manager + Symbol.dispose (exercises internal/repl/history)
const input = new PassThrough();
const output = new PassThrough();
const historySnapshots = [];
const rl = readline.createInterface({
  input,
  output,
  terminal: true,
  history: ['seed'],
  historySize: 3,
  removeHistoryDuplicates: true,
});
rl.on('history', (h) => historySnapshots.push([...h]));
input.write('first\n');
input.write('second\n');
input.write('first\n');
const rlHistory = [...rl.history];
const rlHistorySize = rl.historySize;
const rlHasDispose = typeof rl[Symbol.dispose] === 'function';
rl[Symbol.dispose]();

// 7. events.addAbortListener Symbol.dispose + querystring + string_decoder
const ac = new AbortController();
let abortedFired = false;
const disposable = addAbortListener(ac.signal, () => {
  abortedFired = true;
});
const abortHasDispose = typeof disposable[Symbol.dispose] === 'function';
disposable[Symbol.dispose]();
ac.abort();

const qs = querystring.stringify({ a: '1', b: ['x', 'y'] });
const decoder = new StringDecoder('utf8');
const decoded = decoder.write(Buffer.from([0xe2, 0x82])) + decoder.end(Buffer.from([0xac]));

console.log(
  JSON.stringify({
    assertCtor: typeof assert.Assert,
    strictAssertCtor: typeof assert.strict.Assert,
    skipProtoPassed,
    defaultStrictFailed,
    partialPassed,
    dcBefore,
    dcDuring,
    received,
    unsubscribed,
    dcAfter,
    traceResult,
    traceEvents,
    globPosixHit,
    globPosixMiss,
    globWinHit,
    globErrCode,
    koEqSame: util.isDeepStrictEqual(koA, koB),
    koEqDiff: util.isDeepStrictEqual(koA, koC),
    deepStrictLen: util.isDeepStrictEqual.length,
    deepSkipProtoFalse: util.isDeepStrictEqual(new BoxA(1), new BoxB(1)),
    deepSkipProtoTrue: util.isDeepStrictEqual(new BoxA(1), new BoxB(1), true),
    partialStrictLen: util.isPartialDeepStrictEqual.length,
    partialStrictHit: util.isPartialDeepStrictEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 2 } }),
    partialStrictMiss: util.isPartialDeepStrictEqual({ a: 1 }, { a: 1, b: 2 }),
    ckEqSame: util.isDeepStrictEqual(ckA, ckB),
    ckEqDiffUsage: util.isDeepStrictEqual(ckA, ckC),
    ckEqDiffKey: util.isDeepStrictEqual(ckA, ckD),
    defaultPositionals: defaultParsed.positionals,
    negColor: negParsed.values.color,
    negPos: negParsed.positionals,
    rlHistory,
    rlHistorySize,
    rlHistoryEvents: historySnapshots.length,
    rlHasDispose,
    abortHasDispose,
    abortedFired,
    qs,
    decoded,
  }),
);
