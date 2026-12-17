import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createDomainBuiltin } from '../../src/domain';
import { cliEvalFlags, parseExecArgv, splitNodeCliArgv } from '../../src/exec-argv';
import { createLifecycle } from '../../src/process-lifecycle';

describe('repl CLI flags and domain lifecycle parity', () => {
  it('parses -i and --interactive flags and preserves them across splitNodeCliArgv', () => {
    for (const flag of ['-i', '--interactive']) {
      const split = splitNodeCliArgv([flag, '-e', '42']);
      expect(split.execArgv).toEqual([flag, '-e', '42']);
      expect(split.argv).toEqual([]);
      const parsed = parseExecArgv(split.execArgv);
      const flags = cliEvalFlags(parsed.argv);
      expect(flags.interactive).toBe(true);
      expect(flags.source).toBe('42');
    }
    expect(cliEvalFlags(parseExecArgv(['-e', '1']).argv).interactive).toBe(false);
  });

  it('rejects setUncaughtExceptionCaptureCallback after domain loads and clears domain on uncaughtException', () => {
    const proc = new EventEmitter() as EventEmitter & {
      pid: number;
      _exiting: boolean;
      exitCode: number | undefined;
      domain: unknown;
    };
    proc.pid = 1;
    proc._exiting = false;
    proc.exitCode = undefined;
    proc.domain = null;
    const lifecycle = createLifecycle({
      process: proc,
      mode: () => 'throw',
      terminate: (code) => {
        throw new Error(`terminated:${code}`);
      },
      report: () => {},
      diagnostic: () => {},
      unsettled: () => {},
      alive: () => false,
      evaluating: () => false,
      recheck: () => {},
      wake: () => {},
      loopExit: () => {},
      finish: () => {},
      later: () => {},
      microtask: (fn) => queueMicrotask(fn),
      tick: (fn) => queueMicrotask(fn),
      isThread: false,
    });

    const domMod = createDomainBuiltin({
      process: proc,
      events: EventEmitter,
      markDomainLoaded: (stack, clearFn) => lifecycle.markDomainLoaded(stack, clearFn),
      setDomainCapture: (fn) => lifecycle.setDomainUncaughtExceptionCapture(fn),
    });

    let capturedErr: unknown;
    try {
      lifecycle.setUncaughtExceptionCaptureCallback(() => {});
    } catch (err) {
      capturedErr = err;
    }
    expect(capturedErr).toBeInstanceOf(Error);
    expect((capturedErr as { code?: string }).code).toBe(
      'ERR_DOMAIN_CANNOT_SET_UNCAUGHT_EXCEPTION_CAPTURE',
    );
    expect((capturedErr as Error).stack).toContain('-'.repeat(40));

    let seenDomain: unknown = 'unset';
    proc.once('uncaughtException', () => {
      seenDomain = proc.domain;
    });
    const d = domMod.create();
    d.enter();
    lifecycle.uncaught(new Error('boom'), 'uncaughtException');
    expect(seenDomain).toBeNull();
    expect(proc.domain).toBeNull();
  });

  it('aborts before emitting process uncaughtException when abortOnUncaught is enabled without a domain handler', () => {
    const proc = new EventEmitter() as EventEmitter & {
      pid: number;
      _exiting: boolean;
      exitCode: number | undefined;
    };
    proc.pid = 1;
    proc._exiting = false;
    proc.exitCode = undefined;
    let emitted = false;
    let aborted = false;
    proc.on('uncaughtException', () => {
      emitted = true;
    });
    const lifecycle = createLifecycle({
      process: proc,
      mode: () => 'throw',
      terminate: (code) => {
        throw new Error(`terminated:${code}`);
      },
      abort: () => {
        aborted = true;
        throw new Error('aborted');
      },
      abortOnUncaught: () => true,
      report: () => {},
      diagnostic: () => {},
      unsettled: () => {},
      alive: () => false,
      evaluating: () => false,
      recheck: () => {},
      wake: () => {},
      loopExit: () => {},
      finish: () => {},
      later: () => {},
      microtask: (fn) => queueMicrotask(fn),
      tick: (fn) => queueMicrotask(fn),
      isThread: false,
    });
    expect(() => lifecycle.uncaught(new Error('boom'), 'uncaughtException')).toThrow('aborted');
    expect(aborted).toBe(true);
    expect(emitted).toBe(false);
  });

  it('emits domain events without using Array.prototype[Symbol.iterator]', () => {
    const proc = new EventEmitter();
    const domMod = createDomainBuiltin({ process: proc, events: EventEmitter });
    const d = domMod.create();
    const origIter = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator);
    let received: unknown;
    d.on('ping', (v: unknown) => {
      received = v;
    });
    try {
      Reflect.deleteProperty(Array.prototype, Symbol.iterator);
      d.emit('ping', 42);
    } finally {
      if (origIter) Object.defineProperty(Array.prototype, Symbol.iterator, origIter);
    }
    expect(received).toBe(42);
  });
});
