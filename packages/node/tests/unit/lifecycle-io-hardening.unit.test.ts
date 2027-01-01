import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { Console } from '../../src/console';
import { attachIpc } from '../../src/ipc';
import { decodeAdvanced, encodeAdvanced } from '../../src/ipc-codec';
import { TailCapture } from '../../src/output-capture';
import { OutputChannel } from '../../src/output-channel';
import { outputCost } from '../../src/output-pipe';
import { createLifecycle, formatErrorStack } from '../../src/process-lifecycle';
import { createWarnings } from '../../src/process-warning';
import {
  VERSION,
  asCloneFault,
  errorRecord,
  fault,
  isUnsharedUint8Array,
  reviveError,
  sliceBytes,
  tightBytes,
} from '../../src/protocol';
import { prepareThreadTransfer } from '../../src/thread-port';

describe('lifecycle/io/ipc hardening regressions', () => {
  it('TailCapture drops empties, trims broken multibyte correctly, and bounds chunks', () => {
    const cap = new TailCapture(4);
    cap.push(new Uint8Array([0x41, 0xe2]));
    cap.push(new Uint8Array(0));
    cap.push(new Uint8Array([0x82, 0xac, 0x42, 0x43]));
    expect(cap.text(true)).toBe('BC');
    expect(cap.truncatedBytes).toBe(4);

    const tiny = new TailCapture(1024);
    for (let i = 0; i < 5000; i++) tiny.push(new Uint8Array([97]));
    for (let i = 0; i < 5000; i++) tiny.push(new Uint8Array(0));
    expect(tiny.chunks.length).toBeLessThan(10);
    expect(tiny.text(true).length).toBe(1024);
    expect(tiny.truncatedBytes).toBe(5000 - 1024);
  });

  it('OutputChannel ignores empties and waitForRoom resolves on timeout or close', async () => {
    const ch = new OutputChannel(128);
    ch.push(new Uint8Array(0));
    expect(ch.waitForRoom()).toBeUndefined();
    ch.push(new Uint8Array(96));
    expect(ch.pressured).toBe(true);
    await ch.waitForRoom(1);
    const p = ch.waitForRoom(5000);
    expect(p).toBeDefined();
    ch.close();
    await p;
  });

  it('decodeAdvanced rejects malformed payloads and sparse-bomb out-of-range array indices', () => {
    expect(() => decodeAdvanced('{')).toThrow(/Invalid advanced IPC/);
    const ok = encodeAdvanced([1, 2]);
    expect(decodeAdvanced(ok)).toEqual([1, 2]);
    const parsed = JSON.parse(ok);
    const text = JSON.stringify(parsed).replace('"0"', '"100000000"');
    expect(() => decodeAdvanced(text)).toThrow(/Invalid advanced IPC/);
  });

  it('IPC drain bad payload stops channel without crashing, and whenDrained fires on stop', async () => {
    const ch = new MessageChannel();
    const ee = new EventEmitter();
    const ipc = attachIpc(
      ee,
      ch.port1,
      () => {},
      () => {},
    );
    let drained = false;
    expect(
      ipc.whenDrained(2, () => {
        drained = true;
      }),
    ).toBe(false);
    ch.port2.postMessage({ version: VERSION, type: 'message', id: 1, text: '{bad' });
    await new Promise((r) => setTimeout(r, 20));
    expect(drained).toBe(true);
    expect(ipc.isOpen()).toBe(false);
    ch.port2.close();
  });

  it('tightBytes rejects SAB and unaliases subarrays; asCloneFault/errorRecord/reviveError are clean', () => {
    const big = new Uint8Array(1024);
    const sub = big.subarray(10, 20);
    const tight = tightBytes(sub);
    expect(tight.byteLength).toBe(10);
    expect(tight.buffer.byteLength).toBe(10);
    expect(tightBytes(big)).toBe(big);
    expect(() => tightBytes(new Uint8Array(new SharedArrayBuffer(4)))).toThrow(
      expect.objectContaining({ code: 'EINVAL' }),
    );

    const dce = new DOMException('bad clone', 'DataCloneError');
    expect(asCloneFault(dce)).toMatchObject({ code: 'EINVAL', name: 'Error' });
    const rec = errorRecord(dce);
    expect(rec.code).toBe('EINVAL');
    expect('errno' in rec).toBe(false);
    expect('path' in errorRecord(fault('EINVAL', 'x'))).toBe(false);

    const te = Object.assign(new TypeError('bad arg'), { code: 'ERR_INVALID_ARG_TYPE' });
    const revived = reviveError({ ...errorRecord(te) });
    expect(revived).toBeInstanceOf(TypeError);
    expect((revived as NodeJS.ErrnoException).code).toBe('ERR_INVALID_ARG_TYPE');
  });

  it('prepareThreadTransfer allows a >1 MiB transfer within threadTransferBytes but rejects un-transferred oversize', () => {
    const ab = new ArrayBuffer(2 * 1024 * 1024);
    expect(() => prepareThreadTransfer({ ab }, [])).toThrow(
      expect.objectContaining({ code: 'E2BIG' }),
    );
    const prep = prepareThreadTransfer({ ab }, [ab]);
    expect(prep.transferSize).toBe(2 * 1024 * 1024);
    expect(prep.size).toBeLessThan(1024);
    const committed = prep.commit();
    expect(committed.transferBuffers).toEqual([ab]);

    const huge = new ArrayBuffer(33 * 1024 * 1024);
    expect(() => prepareThreadTransfer(huge, [huge])).toThrow(/Thread transfer exceeds/);
  });

  it('floors tiny output costs and rejects spoofed or detached Uint8Array views via internal slots', () => {
    expect(outputCost(1, 512 * 1024)).toBe(512);
    expect(outputCost(65536, 512 * 1024)).toBe(65536);
    expect(outputCost(1, 64)).toBe(64);
    expect(outputCost(100, 64)).toBe(100);

    const sabView = new Uint8Array(new SharedArrayBuffer(4));
    const fakeAb = new ArrayBuffer(4);
    Object.defineProperty(sabView, 'buffer', { get: () => fakeAb });
    expect(isUnsharedUint8Array(sabView)).toBe(false);
    expect(() => tightBytes(sabView)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    expect(() => sliceBytes(sabView, 0, 2)).toThrow(expect.objectContaining({ code: 'EINVAL' }));

    const ab = new ArrayBuffer(4);
    const view = new Uint8Array(ab);
    structuredClone(ab, { transfer: [ab] });
    expect(isUnsharedUint8Array(view)).toBe(false);
    expect(() => tightBytes(view)).toThrow(expect.objectContaining({ code: 'EINVAL' }));

    // Cross-realm-shaped DataCloneError carrying legacy code 25 still unwraps cleanly.
    const xrealmLike = { name: 'DataCloneError', message: 'nope', code: 25 };
    expect(asCloneFault(xrealmLike)).toMatchObject({ code: 'EINVAL', message: 'nope' });
  });

  it('defers whenDrained until queued disconnect from a message listener has fired', async () => {
    const ch = new MessageChannel();
    const ee = new EventEmitter() as EventEmitter & { disconnect?: () => void };
    const order: string[] = [];
    const ipc = attachIpc(
      ee,
      ch.port1,
      () => {},
      () => {},
    );
    ee.on('message', () => {
      order.push('message');
      ee.disconnect!();
    });
    ee.on('disconnect', () => order.push('disconnect'));
    expect(
      ipc.whenDrained(1, () => {
        order.push('exit');
        ipc.stop();
      }),
    ).toBe(false);
    ch.port2.postMessage({ version: VERSION, type: 'message', id: 1, text: '{"ok":true}' });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['message', 'disconnect', 'exit']);
    ch.port2.close();
  });
});

describe('formatErrorStack across V8, WebKit, and Firefox stacks', () => {
  it('preserves V8 stacks without duplicating headers (including multiline, empty, coded, and vm caret)', () => {
    const plain = new Error('x');
    plain.stack = 'Error: x\n    at main (a.js:1:7)';
    expect(formatErrorStack(plain)).toBe(plain.stack);

    const multiline = new Error('line 1\nline 2');
    multiline.stack = 'Error: line 1\nline 2\n    at main (a.js:1:7)';
    expect(formatErrorStack(multiline)).toBe(multiline.stack);

    const caretLikeMsg = new Error('a:1\nb\n^\n\nc');
    caretLikeMsg.stack = 'Error: a:1\nb\n^\n\nc\n    at main (a.js:1:7)';
    expect(formatErrorStack(caretLikeMsg)).toBe(caretLikeMsg.stack);

    const emptyMsg = new Error('');
    emptyMsg.stack = 'Error\n    at main (a.js:1:7)';
    expect(formatErrorStack(emptyMsg)).toBe(emptyMsg.stack);
    emptyMsg.stack = 'Error';
    expect(formatErrorStack(emptyMsg)).toBe('Error');

    const emptyName = new Error('only-msg');
    emptyName.name = '';
    emptyName.stack = 'only-msg\n    at main (a.js:1:7)';
    expect(formatErrorStack(emptyName)).toBe(emptyName.stack);

    const emptyBoth = new Error('');
    emptyBoth.name = '';
    emptyBoth.stack = '\n    at main (a.js:1:7)';
    expect(formatErrorStack(emptyBoth)).toBe(emptyBoth.stack);

    const coded = Object.assign(new TypeError('bad arg'), { code: 'ERR_INVALID_ARG_TYPE' });
    coded.stack = 'TypeError [ERR_INVALID_ARG_TYPE]: bad arg\n    at fn (a.js:2:3)';
    expect(formatErrorStack(coded)).toBe(coded.stack);

    const assertion = Object.assign(new Error('Expected:\n\n1 !== 2\n'), {
      name: 'AssertionError',
      code: 'ERR_ASSERTION',
    });
    assertion.stack =
      'AssertionError [ERR_ASSERTION]: Expected:\n\n1 !== 2\n\n    at fn (a.js:2:3)';
    expect(formatErrorStack(assertion)).toBe(assertion.stack);

    const vmErr = new Error('boom');
    vmErr.stack = 'script.js:1\nthrow new Error("boom")\n^\n\nError: boom\n    at script.js:1:7';
    expect(formatErrorStack(vmErr)).toBe(vmErr.stack);
  });

  it('prepends Name: message for WebKit and Firefox frame-only stacks', () => {
    const wk = new TypeError("undefined is not an object (evaluating 'e.description')");
    wk.stack = 'fn@http://127.0.0.1:4173/process.js:8:10\n@http://127.0.0.1:4173/process.js:12:4';
    expect(formatErrorStack(wk)).toBe(
      "TypeError: undefined is not an object (evaluating 'e.description')\n" + wk.stack,
    );

    const ff = new Error('x');
    ff.stack = '@http://127.0.0.1:4173/a.js:1:7\nrun@http://127.0.0.1:4173/a.js:2:3\n';
    expect(formatErrorStack(ff)).toBe(`Error: x\n${ff.stack}`);

    const syntax = new SyntaxError('Unexpected token');
    syntax.stack = 'module code@http://127.0.0.1:4173/a.mjs:1:1';
    expect(formatErrorStack(syntax)).toBe(`SyntaxError: Unexpected token\n${syntax.stack}`);

    const custom = new Error('failed');
    custom.name = 'CustomError';
    custom.stack = 'run@a.js:3:5';
    expect(formatErrorStack(custom)).toBe('CustomError: failed\nrun@a.js:3:5');

    const agg = new AggregateError([new Error('inner')], 'multiple');
    agg.stack = 'run@a.js:4:1';
    expect(formatErrorStack(agg)).toBe('AggregateError: multiple\nrun@a.js:4:1');

    const multiline = new Error('first\nsecond');
    multiline.stack = 'run@a.js:1:1';
    expect(formatErrorStack(multiline)).toBe('Error: first\nsecond\nrun@a.js:1:1');

    // A frame function starting with `Error` must not be mistaken for an empty-message header.
    const emptyMsg = new Error('');
    emptyMsg.stack = 'ErrorHandler@a.js:1:1';
    expect(formatErrorStack(emptyMsg)).toBe('Error\nErrorHandler@a.js:1:1');

    const vmWk = new Error('boom');
    vmWk.stack = 'script.js:1\nthrow new Error("boom")\n^\n\n@script.js:1:7';
    expect(formatErrorStack(vmWk)).toBe(
      'script.js:1\nthrow new Error("boom")\n^\n\nError: boom\n@script.js:1:7',
    );

    const xrealm = vm.runInNewContext(
      'const e = new RangeError("out"); e.stack = "fn@a.js:1:1"; e;',
    );
    expect(formatErrorStack(xrealm)).toBe('RangeError: out\nfn@a.js:1:1');
  });

  it('handles empty, missing, non-string stacks, throwing getters, error-like objects, and non-Errors', () => {
    const emptyStack = new Error('x');
    emptyStack.stack = '';
    expect(formatErrorStack(emptyStack)).toBe('Error: x');

    const missingStack = new Error('');
    missingStack.stack = undefined;
    expect(formatErrorStack(missingStack)).toBe('Error');

    const numericStack = new Error('num');
    Object.defineProperty(numericStack, 'stack', { value: 42, configurable: true });
    expect(formatErrorStack(numericStack)).toBe('Error: num');

    const throwingStack = new Error('ok');
    Object.defineProperty(throwingStack, 'stack', {
      get() {
        throw new Error('bad stack');
      },
    });
    expect(formatErrorStack(throwingStack)).toBe('Error: ok');

    const throwingName = new Error('kept');
    throwingName.stack = 'fn@a.js:1:1';
    Object.defineProperty(throwingName, 'name', {
      get() {
        throw new Error('bad name');
      },
    });
    expect(formatErrorStack(throwingName)).toBe('Error: kept\nfn@a.js:1:1');

    const throwingMsg = new TypeError('hidden');
    throwingMsg.stack = 'fn@a.js:1:1';
    Object.defineProperty(throwingMsg, 'message', {
      get() {
        throw new Error('bad message');
      },
    });
    Object.defineProperty(throwingMsg, 'code', {
      get() {
        throw new Error('bad code');
      },
    });
    expect(formatErrorStack(throwingMsg)).toBe('TypeError\nfn@a.js:1:1');

    expect(formatErrorStack({ name: 'LikeError', message: 'hi', stack: 'fn@a.js:1:1' })).toBe(
      'LikeError: hi\nfn@a.js:1:1',
    );
    expect(formatErrorStack({ name: 'LikeError', message: 'hi', stack: '' })).toBe('LikeError: hi');
    expect(formatErrorStack({ message: 'only', stack: 'fn@a.js:1:1' })).toBe(
      'Error: only\nfn@a.js:1:1',
    );
    expect(formatErrorStack({ stack: 'raw stack' })).toBe('raw stack');
    expect(formatErrorStack({ name: 'Plain', message: 'no stack' })).toBe('[object Object]');

    expect(formatErrorStack('boom')).toBe('boom');
    expect(formatErrorStack(123)).toBe('123');
    expect(formatErrorStack(false)).toBe('false');
    expect(formatErrorStack(null)).toBe('null');
    expect(formatErrorStack(undefined)).toBe('undefined');
    expect(formatErrorStack(Symbol('s'))).toBe('Symbol(s)');
    expect(formatErrorStack(7n)).toBe('7');
    expect(formatErrorStack({ a: 1 })).toBe('[object Object]');
    expect(formatErrorStack(Object.create(null))).toBe('[object Object]');
    expect(
      formatErrorStack({
        toString() {
          throw new Error('nope');
        },
      }),
    ).toBe('[object Object]');
  });

  it('includes headers in lifecycle fatal diagnostics, unhandled rejection warnings, traced warnings, and console.trace', () => {
    const proc = Object.assign(new EventEmitter(), {
      exitCode: undefined as number | undefined,
      pid: 9,
      _exiting: false,
      _fatalException: undefined as unknown,
      traceProcessWarnings: true,
      nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
    });
    const diagnostics: string[] = [];
    const warnings: Error[] = [];
    const sentinel = new Error('TERM');
    const lifecycle = createLifecycle({
      process: proc,
      mode: () => 'warn',
      terminate(): never {
        throw sentinel;
      },
      report: () => {},
      diagnostic: (text) => diagnostics.push(text),
      unsettled: () => {},
      alive: () => false,
      evaluating: () => false,
      recheck: () => {},
      later: (fn) => fn(),
      microtask: (fn) => fn(),
      tick: (fn) => fn(),
    });
    createWarnings({
      process: proc,
      print: true,
      diagnostic: (text) => diagnostics.push(text),
    });
    proc.on('warning', (w: Error) => warnings.push(w));

    const rejectedErr = new Error('rej-msg');
    rejectedErr.stack = 'rejectFn@a.js:1:2';
    lifecycle.rejected(rejectedErr, {});
    expect(warnings[0]?.message).toBe('Error: rej-msg\nrejectFn@a.js:1:2');

    const traced = Object.assign(new Error('watch out'), { name: 'CustomWarning' });
    traced.stack = 'warnFn@a.js:5:1';
    diagnostics.length = 0;
    proc.emit('warning', traced);
    expect(diagnostics.join('')).toBe('(node:9) CustomWarning: watch out\nwarnFn@a.js:5:1\n');

    const fatalErr = new Error('fatal-msg');
    fatalErr.stack = 'fatalFn@a.js:9:1';
    diagnostics.length = 0;
    expect(() => lifecycle.uncaught(fatalErr, 'uncaughtException')).toThrow(sentinel);
    expect(diagnostics.join('')).toBe('Error: fatal-msg\nfatalFn@a.js:9:1\n');

    let errOut = '';
    const sink = new Writable({
      write(chunk, _enc, cb) {
        errOut += String(chunk);
        cb();
      },
    });
    const c = new Console({ stdout: sink, stderr: sink, colorMode: false });
    const origCapture = Error.captureStackTrace;
    Error.captureStackTrace = (target: object) => {
      Object.defineProperty(target, 'stack', {
        value: 'traceFn@a.js:3:4\n',
        writable: true,
        configurable: true,
      });
    };
    try {
      c.trace('hello');
    } finally {
      Error.captureStackTrace = origCapture;
    }
    expect(errOut).toBe('Trace: hello\ntraceFn@a.js:3:4\n\n');
  });
});

describe('service-worker /__modules__/ request destination guard', () => {
  it('accepts script and worker+cors descendant module imports while rejecting fetch and worker entry', async () => {
    const prevSelf = Reflect.get(globalThis, 'self');
    const listeners = new Map<string, (event: unknown) => void>();
    Object.defineProperty(globalThis, 'self', {
      configurable: true,
      writable: true,
      value: {
        location: { origin: 'http://127.0.0.1:4173' },
        clients: {
          get: async () => undefined,
          matchAll: async () => [],
        },
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          listeners.set(type, fn);
        },
      },
    });
    try {
      const { installRuntimeServiceWorker } = await import('../../src/service-worker');
      installRuntimeServiceWorker();
      const onFetch = listeners.get('fetch');
      expect(onFetch).toBeTypeOf('function');

      const dispatch = async (destination: string, mode: string, method = 'GET') => {
        let responded: Promise<Response> | undefined;
        onFetch?.({
          request: {
            url: 'http://127.0.0.1:4173/__modules__/00000000-0000-4000-8000-000000000000/1/@start/abc',
            method,
            mode,
            destination,
          },
          respondWith: (p: Response | Promise<Response>) => {
            responded = Promise.resolve(p);
          },
        });
        const res = await responded;
        return res?.status;
      };

      // Accepted requests pass the destination guard and reach owner lookup (503 when unregistered).
      expect(await dispatch('script', 'cors')).toBe(503);
      expect(await dispatch('worker', 'cors')).toBe(503);
      // Plain fetch, top-level new Worker(), SharedWorker, and navigations are rejected with 400.
      expect(await dispatch('', 'cors')).toBe(400);
      expect(await dispatch('worker', 'same-origin')).toBe(400);
      expect(await dispatch('sharedworker', 'cors')).toBe(400);
      expect(await dispatch('script', 'navigate')).toBe(400);
      expect(await dispatch('worker', 'cors', 'POST')).toBe(400);
    } finally {
      if (prevSelf === undefined) Reflect.deleteProperty(globalThis, 'self');
      else {
        Object.defineProperty(globalThis, 'self', {
          configurable: true,
          writable: true,
          value: prevSelf,
        });
      }
    }
  });
});
