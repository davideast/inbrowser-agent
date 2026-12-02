import { describe, expect, it } from 'vitest';
import { createWorkerThreadsBuiltin } from '../../src/builtins/worker-threads';
import { VERSION } from '../../src/protocol';

function makeThreads(context?: {
  port: MessagePort;
  data: unknown;
  id: number;
  threadPorts?: MessagePort[];
}) {
  let retained = 0;
  const built = createWorkerThreadsBuiltin({
    defaults: () => ({ cwd: '/work', env: { NODE_ENV: 'test' }, pid: 42, execArgv: [] }),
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

describe('worker_threads MessageChannel, transferList, and eval: true', () => {
  it('supports paired MessageChannel messaging, ArrayBuffer transfer, synchronous receiveMessageOnPort, and async close', async () => {
    const { module: wt, getRetained } = makeThreads();
    const ch = new wt.MessageChannel();
    expect(ch.port1).toBeInstanceOf(wt.MessagePort);
    expect(ch.port2).toBeInstanceOf(wt.MessagePort);

    expect(ch.port1.hasRef()).toBe(false);
    const noop = () => {};
    ch.port1.on('message', noop);
    expect(ch.port1.hasRef()).toBe(true);
    ch.port1.off('message', noop);
    expect(ch.port1.hasRef()).toBe(false);
    ch.port1.on('message', noop);
    ch.port1.unref();
    expect(ch.port1.hasRef()).toBe(false);
    ch.port1.ref();
    expect(ch.port1.hasRef()).toBe(true);
    ch.port1.off('message', noop);

    ch.port1.postMessage({ seq: 1 });
    expect(wt.receiveMessageOnPort(ch.port2)).toEqual({ message: { seq: 1 } });
    expect(wt.receiveMessageOnPort(ch.port2)).toBeUndefined();

    const ab = new Uint8Array([10, 20, 30]).buffer;
    const received = await new Promise<{ bytes: number[] }>((resolve) => {
      ch.port2.once('message', (msg: { ab: ArrayBuffer }) => {
        resolve({ bytes: [...new Uint8Array(msg.ab)] });
      });
      ch.port1.postMessage({ ab }, [ab]);
    });
    expect(ab.byteLength).toBe(0);
    expect(received).toEqual({ bytes: [10, 20, 30] });

    let syncClosed = false;
    const closedP = new Promise<void>((resolve) => {
      ch.port2.on('close', () => {
        syncClosed = true;
        resolve();
      });
    });
    ch.port1.close();
    ch.port2.close();
    expect(syncClosed).toBe(false);
    await closedP;
    expect(syncClosed).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(getRetained()).toBe(0);
  });

  it('transfers nested MessagePorts across postMessage and enforces DataCloneError guards atomically', async () => {
    const { module: wt } = makeThreads();
    const outer = new wt.MessageChannel();
    const inner = new wt.MessageChannel();
    try {
      expect(() => outer.port1.postMessage({ p: inner.port2 })).toThrowError(
        expect.objectContaining({ name: 'DataCloneError' }),
      );
      expect(() => outer.port1.postMessage({}, [inner.port2, inner.port2])).toThrowError(
        expect.objectContaining({ name: 'DataCloneError' }),
      );
      expect(() => outer.port1.postMessage(outer.port1, [outer.port1])).toThrowError(
        expect.objectContaining({ name: 'DataCloneError' }),
      );
      expect(() => outer.port1.postMessage({}, 'not-array')).toThrowError(TypeError);
      expect(() => outer.port1.postMessage({}, [123])).toThrowError(
        expect.objectContaining({ name: 'DataCloneError' }),
      );

      // Failed attempts above must leave inner.port2 intact and transferable.
      inner.port1.postMessage('queued-before-transfer');
      const got = await new Promise<unknown>((resolve) => {
        outer.port2.once('message', (msg: { p: typeof inner.port2 }) => {
          msg.p.once('message', (payload: unknown) => {
            msg.p.close();
            resolve(payload);
          });
        });
        outer.port1.postMessage({ p: inner.port2 }, [inner.port2]);
      });
      expect(got).toBe('queued-before-transfer');

      // Re-transferring a detached port throws DataCloneError; postMessage is a no-op.
      expect(() => outer.port1.postMessage({}, [inner.port2])).toThrowError(
        expect.objectContaining({ name: 'DataCloneError' }),
      );
      expect(() => inner.port2.postMessage('ignored')).not.toThrow();
    } finally {
      outer.port1.close();
      outer.port2.close();
      inner.port1.close();
    }
  });

  it('forwards transferList, threadPorts, and evalSource from GuestWorker and wraps workerData ports on receive', async () => {
    const { module: mainWt } = makeThreads();
    const ch = new mainWt.MessageChannel();
    const prevSelf = Reflect.get(globalThis, 'self');
    let postedMsg: Record<string, unknown> | undefined;
    let postedTransfer: Transferable[] | undefined;
    Object.defineProperty(globalThis, 'self', {
      configurable: true,
      writable: true,
      value: {
        postMessage(msg: Record<string, unknown>, transfer?: Transferable[]) {
          postedMsg = msg;
          postedTransfer = transfer;
        },
      },
    });
    try {
      const ab = new Uint8Array([5, 6]).buffer;
      const w = new mainWt.Worker("require('node:worker_threads');", {
        eval: true,
        workerData: { ab, port: ch.port2 },
        transferList: [ab, ch.port2],
      });
      expect(postedMsg?.args).toEqual(['[worker eval]']);
      const thread = postedMsg?.thread as {
        port: MessagePort;
        data: { ab: ArrayBuffer; port: MessagePort };
        evalSource?: string;
        threadPorts?: MessagePort[];
        transfer?: Transferable[];
      };
      expect(thread.evalSource).toBe("require('node:worker_threads');");
      expect(thread.threadPorts).toHaveLength(1);
      expect(thread.transfer).toHaveLength(2);
      expect(postedTransfer).toHaveLength(4);

      const child = makeThreads({
        port: thread.port,
        data: thread.data,
        id: 9,
        threadPorts: thread.threadPorts,
      });
      const childData = child.module.workerData as {
        port: typeof ch.port2;
      };
      expect(childData.port).toBeInstanceOf(child.module.MessagePort);
      const replyP = new Promise<unknown>((resolve) => {
        ch.port1.once('message', resolve);
      });
      childData.port.postMessage('pong-from-child');
      expect(await replyP).toBe('pong-from-child');
      childData.port.close();

      const control = postedMsg?.port as MessagePort;
      const exitP = new Promise<number>((resolve) => {
        w.once('exit', resolve);
      });
      control.postMessage({ type: 'exit', version: VERSION, code: 0 });
      expect(await exitP).toBe(0);
      control.close();
      thread.port.close();
    } finally {
      ch.port1.close();
      Object.defineProperty(globalThis, 'self', {
        configurable: true,
        writable: true,
        value: prevSelf,
      });
    }
  });
});
