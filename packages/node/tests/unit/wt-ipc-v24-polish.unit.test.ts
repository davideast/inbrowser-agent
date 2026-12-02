import { describe, expect, it } from 'vitest';
import { createWorkerThreadsBuiltin } from '../../src/builtins/worker-threads';
import { decodeAdvanced, encodeAdvanced } from '../../src/ipc-codec';
import { VERSION } from '../../src/protocol';
import { snapshotThreadValue } from '../../src/thread-clone';

function makeThreads(context?: {
  port: MessagePort;
  data: unknown;
  id: number;
  name?: string;
  threadPorts?: MessagePort[];
}) {
  let retained = 0;
  const built = createWorkerThreadsBuiltin({
    defaults: () => ({ cwd: '/work', env: {}, pid: 10, execArgv: [] }),
    retain: () => {
      retained++;
    },
    release: () => {
      retained--;
    },
    output: () => {},
    context,
  });
  return { ...built, getRetained: () => retained };
}

describe('Node v24.23.0 Float16Array, threadName/locks, and sync transfer receiveMessageOnPort', () => {
  it('round-trips Float16Array (including subarray offset) in advanced IPC and snapshotThreadValue', () => {
    const Float16Ctor = Reflect.get(globalThis, 'Float16Array') as
      | (new (
          input: number[],
        ) => ArrayBufferView & {
          subarray(start: number, end: number): ArrayBufferView;
          [Symbol.iterator](): Iterator<number>;
        })
      | undefined;
    if (typeof Float16Ctor !== 'function') return;

    const src = new Float16Ctor([0, 1.5, -2.5, 8]).subarray(1, 3);
    const decoded = decodeAdvanced(encodeAdvanced({ f16: src })) as {
      f16: Iterable<number>;
    };
    expect(decoded.f16).toBeInstanceOf(Float16Ctor);
    expect([...decoded.f16]).toEqual([1.5, -2.5]);

    const cloned = snapshotThreadValue({ f16: src }) as {
      f16: ArrayBufferView & Iterable<number>;
    };
    expect(cloned.f16).toBeInstanceOf(Float16Ctor);
    expect(cloned.f16.buffer).not.toBe(src.buffer);
    expect([...cloned.f16]).toEqual([1.5, -2.5]);
  });

  it('exposes threadName, Worker options.name validation, Worker.prototype.threadName, and locks', async () => {
    const main = makeThreads();
    expect(main.module.threadName).toBe('');
    expect(main.module.locks).toBe(Reflect.get(globalThis, 'navigator')?.locks);
    expect(() => new main.module.Worker('', { eval: true, name: 123 })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(
      Object.getOwnPropertyDescriptor(main.module.Worker.prototype, 'threadName')?.get,
    ).toBeTypeOf('function');

    const ch = new globalThis.MessageChannel();
    try {
      const childDefault = makeThreads({ port: ch.port2, data: null, id: 2 });
      expect(childDefault.module.threadName).toBe('WorkerThread');
      const childNamed = makeThreads({ port: ch.port1, data: null, id: 3, name: 'pool-1' });
      expect(childNamed.module.threadName).toBe('pool-1');
    } finally {
      ch.port1.close();
      ch.port2.close();
    }

    const prevSelf = Reflect.get(globalThis, 'self');
    let posted: Record<string, unknown> | undefined;
    Object.defineProperty(globalThis, 'self', {
      configurable: true,
      writable: true,
      value: {
        postMessage(msg: Record<string, unknown>) {
          posted = msg;
        },
      },
    });
    try {
      const w = new main.module.Worker('', { eval: true, name: 'job-runner' });
      expect(w.threadName).toBe('job-runner');
      expect((posted?.thread as { name?: string })?.name).toBe('job-runner');
      const control = posted?.port as MessagePort;
      const exitP = new Promise<number>((r) => w.once('exit', r));
      control.postMessage({ type: 'exit', version: VERSION, code: 0 });
      await exitP;
      expect(w.threadName).toBeNull();
      control.close();
      (posted?.thread as { port: MessagePort }).port.close();
    } finally {
      Object.defineProperty(globalThis, 'self', {
        configurable: true,
        writable: true,
        value: prevSelf,
      });
    }
  });

  it('supports synchronous receiveMessageOnPort with ArrayBuffer and MessagePort transfers and preserves FIFO order', async () => {
    const { module: wt, getRetained } = makeThreads();
    const outer = new wt.MessageChannel();
    const inner = new wt.MessageChannel();

    const ab = new Uint8Array([1, 2, 3, 4]).buffer;
    const view = new Uint8Array(ab, 1, 2);
    inner.port1.postMessage('early');
    outer.port1.postMessage('plain-first');
    outer.port1.postMessage({ ab, view, port: inner.port2 }, [ab, inner.port2]);
    expect(ab.byteLength).toBe(0);
    inner.port1.postMessage('mid');

    expect(wt.receiveMessageOnPort(outer.port2)).toEqual({ message: 'plain-first' });
    const rec = wt.receiveMessageOnPort(outer.port2) as {
      message: { ab: ArrayBuffer; view: Uint8Array; port: typeof inner.port2 };
    };
    expect([...new Uint8Array(rec.message.ab)]).toEqual([1, 2, 3, 4]);
    expect([...rec.message.view]).toEqual([2, 3]);
    expect(rec.message.view.buffer).toBe(rec.message.ab);

    inner.port1.postMessage('late');
    expect(wt.receiveMessageOnPort(rec.message.port)).toEqual({ message: 'early' });
    expect(wt.receiveMessageOnPort(rec.message.port)).toEqual({ message: 'mid' });
    expect(wt.receiveMessageOnPort(rec.message.port)).toEqual({ message: 'late' });
    expect(wt.receiveMessageOnPort(rec.message.port)).toBeUndefined();

    // Unreferenced port in transferList is cleanly closed without leaking.
    const orphan = new wt.MessageChannel();
    outer.port1.postMessage({ ok: true }, [orphan.port2]);
    expect(wt.receiveMessageOnPort(outer.port2)).toEqual({ message: { ok: true } });

    outer.port1.close();
    outer.port2.close();
    inner.port1.close();
    rec.message.port.close();
    orphan.port1.close();
    await new Promise((r) => setTimeout(r, 15));
    expect(getRetained()).toBe(0);
  });
});
