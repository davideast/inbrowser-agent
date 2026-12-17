import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import { createLifecycle } from '../../src/process-lifecycle';
import { VERSION } from '../../src/protocol';
import { createWorkerThreads, serializeThreadError } from '../../src/worker-threads';

function makeThreads(extras: Parameters<typeof createWorkerThreads>[5] = {}) {
  let retained = 0;
  const warnings: Array<{ msg: string; type?: string; code?: string }> = [];
  const emittedWorkers: unknown[] = [];
  const api = createWorkerThreads(
    () => ({ cwd: '/work', env: { NODE_OPTIONS: '' }, pid: 100, execArgv: [] }),
    () => {
      retained++;
    },
    () => {
      retained--;
    },
    () => {},
    undefined,
    {
      ...extras,
      emitWarning: (msg, type, code) => {
        warnings.push({ msg, type, code });
      },
      emitWorker: (w) => {
        emittedWorkers.push(w);
      },
    },
  );
  return { wt: api.module, warnings, emittedWorkers, getRetained: () => retained };
}

describe('worker parity unit tests', () => {
  it('enforces MessagePort/MessageChannel constructor errors and receiveMessageOnPort wording', () => {
    const { wt } = makeThreads();
    const MessagePortCtor = wt.MessagePort as unknown as {
      (): never;
      new (): never;
    };
    const MessageChannelCtor = wt.MessageChannel as unknown as {
      (): unknown;
      new (): {
        port1: EventEmitter & { close(): void; postMessage(v: unknown, t?: unknown): void };
        port2: EventEmitter & { close(): void };
      };
    };

    expect(() => MessagePortCtor()).toThrow(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_CONSTRUCT_CALL_INVALID' }),
    );
    expect(() => new MessagePortCtor()).toThrow(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_CONSTRUCT_CALL_INVALID' }),
    );
    expect(() => MessageChannelCtor()).toThrow(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_CONSTRUCT_CALL_REQUIRED' }),
    );
    expect(() => wt.receiveMessageOnPort({})).toThrow(
      expect.objectContaining({
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_TYPE',
        message: 'The "port" argument must be a MessagePort instance',
      }),
    );

    const ch = new MessageChannelCtor();
    expect(ch.port1).toBeInstanceOf(MessagePortCtor);
    expect(ch.port1.constructor).toBe(MessagePortCtor);
    expect(() => ch.port1.postMessage(1, { transfer: null })).toThrow(
      expect.objectContaining({
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_TYPE',
        message: 'Optional options.transfer argument must be an iterable',
      }),
    );
    expect(() => ch.port1.postMessage(1, { transfer: { [Symbol.iterator]: () => ({}) } })).toThrow(
      expect.objectContaining({
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_TYPE',
        message: 'Optional options.transfer argument must be an iterable',
      }),
    );
    ch.port1.close();
    ch.port2.close();
  });

  it('validates ERR_WORKER_PATH hints and ERR_WORKER_INVALID_EXEC_ARGV including NODE_OPTIONS', () => {
    const { wt } = makeThreads();
    const WorkerCtor = wt.Worker as new (
      filename: string,
      options?: Record<string, unknown>,
    ) => unknown;

    expect(() => new WorkerCtor('file:///tmp/a.js')).toThrow(/Wrap file:\/\/ URLs with `new URL`/);
    expect(() => new WorkerCtor('data:text/javascript,')).toThrow(/Wrap data: URLs with `new URL`/);
    expect(() => new WorkerCtor('./w.js', { execArgv: ['--not-a-real-flag'] })).toThrow(
      expect.objectContaining({ name: 'Error', code: 'ERR_WORKER_INVALID_EXEC_ARGV' }),
    );
    expect(
      () => new WorkerCtor('./w.js', { env: { NODE_OPTIONS: '--nonexistent-option' } }),
    ).toThrow(expect.objectContaining({ name: 'Error', code: 'ERR_WORKER_INVALID_EXEC_ARGV' }));
  });

  it('preserves Symbol.for in serializeThreadError and handles throwing stack getters', () => {
    const encodedSym = serializeThreadError(Symbol.for('worker.parity.test'));
    expect(encodedSym).toBeDefined();
    expect(JSON.parse(encodedSym as string)).toEqual({
      r: ['symf', 'worker.parity.test'],
      n: [],
    });

    const err = new Error('boom');
    Object.defineProperty(err, 'stack', {
      get() {
        throw new Error('stack getter failed');
      },
    });
    const encodedErr = serializeThreadError(err);
    expect(encodedErr).toBeDefined();
    const parsed = JSON.parse(encodedErr as string) as { n: unknown[][] };
    expect(parsed.n[0]?.[4]).toBeNull();
  });

  it('emits worker event, DEP0132 warning on terminate callback, and cleans message listeners before exit', async () => {
    const { wt, warnings, emittedWorkers } = makeThreads();
    const WorkerCtor = wt.Worker as new (
      filename: string,
      options?: Record<string, unknown>,
    ) => EventEmitter & {
      terminate(cb?: (err: null, code: number | undefined) => void): Promise<number | undefined>;
    };

    const prevSelf = Reflect.get(globalThis, 'self');
    Object.defineProperty(globalThis, 'self', {
      configurable: true,
      writable: true,
      value: {
        postMessage(msg: Record<string, unknown>, transfer?: Transferable[]) {
          const controlPort = msg.port as MessagePort;
          controlPort.onmessage = (ev: MessageEvent<Record<string, unknown>>) => {
            if (ev.data?.type === 'kill') {
              controlPort.postMessage({ type: 'exit', version: VERSION, code: 0 });
              controlPort.close();
            }
          };
          controlPort.postMessage({ type: 'spawned', version: VERSION, pid: 77 });
          if (Array.isArray(transfer) && transfer[1] instanceof MessagePort) {
            transfer[1].close();
          }
        },
      },
    });

    try {
      const w = new WorkerCtor('./worker.cjs');
      expect(emittedWorkers).toEqual([w]);
      w.on('message', () => {});
      w.on('messageerror', () => {});

      let countsInExit: [number, number] | undefined;
      w.on('exit', () => {
        countsInExit = [w.listenerCount('message'), w.listenerCount('messageerror')];
      });

      const cbCode = await new Promise<number | undefined>((resolve) => {
        void w.terminate((_err, code) => resolve(code));
      });
      expect(cbCode).toBe(0);
      expect(countsInExit).toEqual([0, 0]);
      expect(warnings.some((entry) => entry.code === 'DEP0132')).toBe(true);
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

  it('supports lifecycle fatalException and exits 6 via diagnostic when _fatalException is cleared', () => {
    const proc = Object.assign(new EventEmitter(), {
      exitCode: undefined as number | undefined,
      pid: 1,
      _exiting: false,
      _fatalException: undefined as unknown,
    });
    const diagnostics: string[] = [];
    const reports: unknown[] = [];
    const terminated: number[] = [];
    const sentinel = new Error('SENTINEL_TERM');
    const lifecycle = createLifecycle({
      process: proc,
      mode: () => 'throw',
      terminate(code: number): never {
        terminated.push(code);
        throw sentinel;
      },
      report: (err) => reports.push(err),
      diagnostic: (text) => diagnostics.push(text),
      unsettled: () => {},
      alive: () => false,
      evaluating: () => false,
      recheck: () => {},
      later: () => {},
      microtask: () => {},
      tick: () => {},
      isThread: true,
    });
    proc._fatalException = (err: unknown, fromPromise?: unknown) =>
      lifecycle.fatalException(err, fromPromise);

    proc.once('uncaughtException', () => {});
    expect(lifecycle.fatalException(new Error('handled'))).toBe(true);

    proc._fatalException = undefined;
    expect(() => lifecycle.uncaught(new Error('fatal-no-handler'), 'uncaughtException')).toThrow(
      sentinel,
    );
    expect(terminated).toEqual([6]);
    expect(reports).toEqual([]);
    expect(diagnostics.join('')).toContain('fatal-no-handler');
  });
});
