import { describe, expect, it } from 'vitest';
import { decodeAdvanced, encodeAdvanced } from '../../src/ipc-codec';
import {
  DEFAULT_RESOURCE_POLICY,
  installResourcePolicy,
  resolveResourcePolicy,
} from '../../src/resource-policy';
import { snapshotThreadValue } from '../../src/thread-clone';
import {
  createThreadMessageChannel,
  prepareThreadTransfer,
  wrapReceivedThreadPorts,
} from '../../src/thread-port';
import { markAsUncloneable, receiveMessageOnPort } from '../../src/worker-threads-marks';

const noop = () => {};

describe('thread-port, clone, and ipc hardening', () => {
  it('unref-then-on re-refs; off-all unrefs; postMessage does not ref or block close', async () => {
    let held = 0;
    const ch = createThreadMessageChannel(
      () => {
        held++;
      },
      () => {
        held--;
      },
    );
    expect(held).toBe(0);
    ch.port1.postMessage('unacked');
    expect(held).toBe(0);
    expect(ch.port1.hasRef()).toBe(false);

    ch.port2.unref();
    const fn = () => {};
    ch.port2.on('message', fn);
    expect(ch.port2.hasRef()).toBe(true);
    expect(held).toBe(1);
    ch.port2.unref();
    expect(held).toBe(0);
    const fn2 = () => {};
    ch.port2.on('message', fn2);
    // 1 -> 2 listeners after unref does not re-ref per Node setupPortReferencing.
    expect(ch.port2.hasRef()).toBe(false);
    ch.port2.ref();
    expect(held).toBe(1);
    ch.port2.off('message', fn);
    ch.port2.off('message', fn2);
    expect(ch.port2.hasRef()).toBe(false);
    expect(held).toBe(0);

    let closed = false;
    ch.port1.close(() => {
      closed = true;
    });
    // Second close callback on already-closed port is ignored.
    let secondFired = false;
    ch.port1.close(() => {
      secondFired = true;
    });
    await new Promise<void>((r) => queueMicrotask(r));
    expect(closed).toBe(true);
    expect(secondFired).toBe(false);
    ch.port2.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(held).toBe(0);
  });

  it('once listener leaves second message buffered and deduplicates addEventListener', async () => {
    const ch = createThreadMessageChannel(noop, noop);
    const seen: unknown[] = [];
    ch.port2.once('message', (v: unknown) => {
      seen.push([v, ch.port2.hasRef()]);
    });
    ch.port1.postMessage('a');
    ch.port1.postMessage('b');
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([['a', false]]);
    expect(receiveMessageOnPort(ch.port2)).toEqual({ message: 'b' });

    let hits = 0;
    const domFn = (ev: unknown) => {
      hits++;
      expect(ev).toBeInstanceOf(MessageEvent);
      expect((ev as MessageEvent).data).toBe('once-dom');
    };
    ch.port2.addEventListener('message', domFn);
    ch.port2.addEventListener('message', domFn);
    ch.port1.postMessage('once-dom');
    await new Promise((r) => setTimeout(r, 10));
    expect(hits).toBe(1);
    ch.port2.removeEventListener('message', domFn);
    expect(ch.port2.hasRef()).toBe(false);

    // onmessage IDL setter wires auto-start and nulling unrefs.
    let viaOnMsg: unknown;
    (ch.port2 as unknown as { onmessage: ((ev: MessageEvent) => void) | null }).onmessage = (
      ev,
    ) => {
      viaOnMsg = ev.data;
    };
    expect(ch.port2.hasRef()).toBe(true);
    ch.port1.postMessage('idl');
    await new Promise((r) => setTimeout(r, 10));
    expect(viaOnMsg).toBe('idl');
    (ch.port2 as unknown as { onmessage: null }).onmessage = null;
    expect(ch.port2.hasRef()).toBe(false);

    ch.port1.close();
    ch.port2.close();
  });

  it('accepts options-object and null transferList and preserves post-transfer ids + queued incoming', async () => {
    const ch = createThreadMessageChannel(noop, noop);
    const ab = new ArrayBuffer(4);
    ch.port1.postMessage({ a: 1 }, {});
    ch.port1.postMessage({ a: 2 }, null);
    ch.port1.postMessage({ a: 3 }, { transfer: undefined });
    ch.port1.postMessage({ ab }, { transfer: [ab] });
    expect(ab.byteLength).toBe(0);
    expect(() => ch.port1.postMessage({}, { transfer: 'bad' })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => (ch.port1.postMessage as () => void)()).toThrow(TypeError);

    expect(receiveMessageOnPort(ch.port2)).toEqual({ message: { a: 1 } });
    // Detach port2 while 3 messages are still queued and port1 has sent up to id 4.
    const prepared = prepareThreadTransfer({ p: ch.port2 }, [ch.port2]);
    const committed = prepared.commit();
    const unwrapped = wrapReceivedThreadPorts(
      committed.wireValue,
      committed.threadPorts,
      noop,
      noop,
      committed.portStates,
    ) as { p: typeof ch.port2 };
    expect(receiveMessageOnPort(unwrapped.p)).toEqual({ message: { a: 2 } });
    expect(receiveMessageOnPort(unwrapped.p)).toEqual({ message: { a: 3 } });
    const fourth = receiveMessageOnPort(unwrapped.p) as { message: { ab: ArrayBuffer } };
    expect(fourth.message.ab.byteLength).toBe(4);

    // Further messages over native link in both directions succeed without id rejection.
    const back = new Promise<unknown>((r) => ch.port1.once('message', r));
    unwrapped.p.postMessage('from-wrapped');
    expect(await back).toBe('from-wrapped');
    const fwd = new Promise<unknown>((r) => unwrapped.p.once('message', r));
    ch.port1.postMessage('fifth');
    expect(await fwd).toBe('fifth');

    // Orphan dropped moved port notifies its peer close.
    const orphan = createThreadMessageChannel(noop, noop);
    const orphanClosed = new Promise<void>((r) => orphan.port1.once('close', r));
    const sink = createThreadMessageChannel(noop, noop);
    sink.port1.postMessage({}, [orphan.port2]);
    await orphanClosed;

    sink.port1.close();
    sink.port2.close();
    ch.port1.close();
    unwrapped.p.close();
  });

  it('snapshotThreadValue clones errors/classes/boxed/blob and rejects detached or exotic values', () => {
    class MyErr extends RangeError {
      extra = 99;
    }
    const circ = new Error('loop');
    circ.cause = circ;
    class Plain {
      x = 1;
    }
    const out = snapshotThreadValue({
      me: new MyErr('bad'),
      agg: new AggregateError([new Error('inner')], 'agg'),
      circ,
      plain: new Plain(),
      bool: new Boolean(false),
      bi: Object(12n),
      blob: new Blob(['hi'], { type: 'text/plain' }),
    }) as Record<string, unknown>;
    expect(out.me).toBeInstanceOf(RangeError);
    expect((out.me as { extra?: unknown }).extra).toBeUndefined();
    expect((out.agg as Error).constructor).toBe(Error);
    expect((out.circ as Error).cause).toBe(out.circ);
    expect(Object.getPrototypeOf(out.plain)).toBe(Object.prototype);
    expect((out.bool as boolean).valueOf()).toBe(false);
    expect((out.bi as bigint).valueOf()).toBe(12n);
    expect(out.blob).toBeInstanceOf(Blob);

    const detached = new ArrayBuffer(8);
    const view = new Uint8Array(detached);
    const dv = new DataView(detached);
    structuredClone(null, { transfer: [detached] });
    for (const bad of [
      detached,
      view,
      dv,
      new URL('http://x/'),
      Promise.resolve(),
      (function* () {})(),
    ]) {
      expect(() => snapshotThreadValue(bad)).toThrowError(
        expect.objectContaining({ name: 'DataCloneError' }),
      );
    }

    const ignored = new Uint8Array([1, 2]);
    markAsUncloneable(ignored);
    expect(snapshotThreadValue(ignored)).toBeInstanceOf(Uint8Array);
    const blocked = new Error('no');
    markAsUncloneable(blocked);
    expect(() => snapshotThreadValue(blocked)).toThrowError(/Cannot clone/);
  });

  it('encodeAdvanced rejects detached buffers/views and roundtrips boxed values', () => {
    const ab = new ArrayBuffer(4);
    const u8 = new Uint8Array(ab);
    const dv = new DataView(ab);
    structuredClone(null, { transfer: [ab] });
    expect(() => encodeAdvanced(ab)).toThrow(/detached/);
    expect(() => encodeAdvanced(u8)).toThrow(/detached/);
    expect(() => encodeAdvanced(dv)).toThrow(/detached/);

    const rt = decodeAdvanced(
      encodeAdvanced({
        b: new Boolean(true),
        n: new Number(-0),
        inf: new Number(Number.POSITIVE_INFINITY),
        s: new String('yo'),
        bi: Object(-3n),
      }),
    ) as Record<string, { valueOf(): unknown }>;
    expect(typeof rt.b).toBe('object');
    expect(rt.b.valueOf()).toBe(true);
    expect(Object.is(rt.n.valueOf(), -0)).toBe(true);
    expect(rt.inf.valueOf()).toBe(Number.POSITIVE_INFINITY);
    expect(rt.s.valueOf()).toBe('yo');
    expect(() => encodeAdvanced(Object(Symbol('s')))).toThrow(/could not be cloned/);
    expect(() => snapshotThreadValue(Object(Symbol('s')))).toThrowError(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
    expect(rt.bi.valueOf()).toBe(-3n);
  });

  it('keeps peerTid paired/confirmed across both-end detach and rolls back on getter or bad raw transfer', async () => {
    const ch = createThreadMessageChannel(noop, noop);
    const closed = { p1: false, p2: false };
    ch.port1.on('close', () => {
      closed.p1 = true;
    });
    ch.port2.on('close', () => {
      closed.p2 = true;
    });
    const prep = prepareThreadTransfer({ a: ch.port1, b: ch.port2 }, [ch.port1, ch.port2]);
    const committed = prep.commit(7, false);
    expect(committed.portStates[0].peerTid).toBe(7);
    expect(committed.portStates[0].peerTidConfirmed).toBe(false);
    expect(committed.portStates[1].peerTid).toBe(7);
    expect(committed.portStates[1].peerTidConfirmed).toBe(false);
    expect(closed).toEqual({ p1: false, p2: false });
    await new Promise<void>((r) => queueMicrotask(r));
    expect(closed).toEqual({ p1: true, p2: true });
    for (const tp of committed.threadPorts) tp.close();

    // Getter detaching a listed AB during snapshot leaves thread port un-detached.
    const outer = createThreadMessageChannel(noop, noop);
    const inner = createThreadMessageChannel(noop, noop);
    const buf = new ArrayBuffer(4);
    const hostile = {
      p: inner.port2,
      get boom() {
        structuredClone(null, { transfer: [buf] });
        return 1;
      },
    };
    expect(() => outer.port1.postMessage(hostile, [inner.port2, buf])).toThrowError(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
    inner.port2.postMessage('still-alive');
    expect(receiveMessageOnPort(inner.port1)).toEqual({ message: 'still-alive' });

    // Detached raw native port in commitLocal also leaves thread port intact.
    const raw = new MessageChannel();
    const movedRaw = structuredClone(raw.port1, { transfer: [raw.port1] });
    expect(() =>
      outer.port1.postMessage({ p: inner.port2, r: raw.port1 }, [inner.port2, raw.port1]),
    ).toThrowError(expect.objectContaining({ name: 'DataCloneError' }));
    inner.port2.postMessage('still-alive-2');
    expect(receiveMessageOnPort(inner.port1)).toEqual({ message: 'still-alive-2' });
    movedRaw.close();
    raw.port2.close();

    // Callable treated as empty options bag for postMessage.
    outer.port1.postMessage('ok', () => {});
    expect(receiveMessageOnPort(outer.port2)).toEqual({ message: 'ok' });

    outer.port1.close();
    outer.port2.close();
    inner.port1.close();
    inner.port2.close();
  });

  it('drains already-queued messages if closed inside a message listener and drops later posts', async () => {
    const ch = createThreadMessageChannel(noop, noop);
    const seen: unknown[] = [];
    ch.port1.on('message', (msg: unknown) => {
      seen.push(msg);
      ch.port1.close();
      ch.port2.postMessage('after-close');
    });
    ch.port2.postMessage('foo');
    ch.port2.postMessage('bar');
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual(['foo', 'bar']);
    ch.port2.close();
  });

  it('passes shared WebAssembly.Memory and Module as fixed-cost handles and rejects unshared memory', () => {
    const emptyWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const mod = new WebAssembly.Module(emptyWasm);
    const shared = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    const unshared = new WebAssembly.Memory({ initial: 1, maximum: 2 });

    // Unshared memory and spoofed buffer getters still throw DataCloneError.
    expect(() => snapshotThreadValue(unshared)).toThrowError(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
    const spoofed = new WebAssembly.Memory({ initial: 1, maximum: 2 });
    Object.defineProperty(spoofed, 'buffer', { get: () => new SharedArrayBuffer(65536) });
    expect(() => snapshotThreadValue(spoofed)).toThrowError(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
    const fakeMem = Object.create(WebAssembly.Memory.prototype) as object;
    Object.defineProperty(fakeMem, 'buffer', { value: new SharedArrayBuffer(65536) });
    expect(() => snapshotThreadValue(fakeMem)).toThrowError(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
    const fakeMod = Object.create(WebAssembly.Module.prototype) as object;
    expect(() => snapshotThreadValue(fakeMod)).toThrowError(
      expect.objectContaining({ name: 'DataCloneError' }),
    );

    // Neither is valid in transferList, and cross-process advanced IPC still rejects both.
    expect(() => prepareThreadTransfer(shared, [shared])).toThrowError(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
    expect(() => prepareThreadTransfer(mod, [mod])).toThrowError(
      expect.objectContaining({ name: 'DataCloneError' }),
    );
    expect(() => encodeAdvanced(shared)).toThrow(/could not be cloned/);
    expect(() => encodeAdvanced(mod)).toThrow(/could not be cloned/);

    // Node ignores markAsUncloneable on WebAssembly.Memory and WebAssembly.Module.
    const markedShared = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const markedMod = new WebAssembly.Module(emptyWasm);
    const markedUnshared = new WebAssembly.Memory({ initial: 1, maximum: 1 });
    markAsUncloneable(markedShared);
    markAsUncloneable(markedMod);
    markAsUncloneable(markedUnshared);
    expect(snapshotThreadValue(markedShared)).toBe(markedShared);
    expect(snapshotThreadValue(markedMod)).toBe(markedMod);
    expect(() => snapshotThreadValue(markedUnshared)).toThrowError(
      expect.objectContaining({
        name: 'DataCloneError',
        message: '#<Memory> could not be cloned.',
      }),
    );

    // Local MessageChannel produces fresh wrappers, preserves mem.buffer === buf,
    // strips expandos, and survives rewriting alongside a transferred MessagePort.
    const badExpando = { x: 1 };
    markAsUncloneable(badExpando);
    Object.assign(shared, { extra: badExpando });
    new Int32Array(shared.buffer)[0] = 19;
    const outer = createThreadMessageChannel(noop, noop);
    const inner = createThreadMessageChannel(noop, noop);
    outer.port1.postMessage({ mem: shared, buf: shared.buffer, mod, port: inner.port2 }, [
      inner.port2,
    ]);
    const rec = receiveMessageOnPort(outer.port2)?.message as {
      mem: WebAssembly.Memory;
      buf: SharedArrayBuffer;
      mod: WebAssembly.Module;
      port: typeof inner.port2;
    };
    expect(rec.mem).toBeInstanceOf(WebAssembly.Memory);
    expect(rec.mem).not.toBe(shared);
    expect(rec.mem.buffer).toBe(rec.buf);
    expect('extra' in rec.mem).toBe(false);
    expect(new Int32Array(rec.mem.buffer)[0]).toBe(19);
    expect(rec.mod).toBeInstanceOf(WebAssembly.Module);
    expect(rec.mod).not.toBe(mod);
    rec.port.postMessage('ok');
    expect(receiveMessageOnPort(inner.port1)).toEqual({ message: 'ok' });
    rec.port.close();
    inner.port1.close();
    outer.port1.close();
    outer.port2.close();

    // Shared memory (including a 64 MiB SAB and a 4-byte view over >1 GiB shared
    // Wasm memory) does not count toward threadTransferBytes or threadMessageBytes.
    const sab64 = new SharedArrayBuffer(64 * 1024 * 1024);
    const prep64 = prepareThreadTransfer({ sab64, shared, mod }, []);
    expect(prep64.transferSize).toBe(0);
    expect(prep64.size).toBeLessThan(1024);

    const over1GiB = new WebAssembly.Memory({ initial: 16385, maximum: 65536, shared: true });
    const tinyView = new Int32Array(over1GiB.buffer, 0, 1);
    const prepHuge = prepareThreadTransfer({ over1GiB, tinyView }, []);
    expect(prepHuge.transferSize).toBe(0);
    expect(prepHuge.size).toBeLessThan(1024);

    // Also stays a fixed handle cost when threadTransferBytes <= threadMessageBytes.
    installResourcePolicy(
      resolveResourcePolicy({
        child: { threadMessageBytes: 1024 * 1024, threadTransferBytes: 512 * 1024 },
      }),
    );
    try {
      const prepLow = prepareThreadTransfer({ sab64, tinyView }, []);
      expect(prepLow.transferSize).toBe(0);
      expect(prepLow.size).toBeLessThan(1024);
      const bigAb = new ArrayBuffer(600 * 1024);
      expect(() => prepareThreadTransfer(bigAb, [bigAb])).toThrow(/Thread transfer exceeds/);
    } finally {
      installResourcePolicy(DEFAULT_RESOURCE_POLICY);
    }
  });

  it('queues bursts past 64 small messages and tracks running queued byte totals across acks', () => {
    const ch = createThreadMessageChannel(noop, noop);
    for (let i = 0; i < 512; i++) {
      ch.port1.postMessage({ type: 'async-send', payload: { type: 1, callback: i, data: i } });
    }
    for (let i = 0; i < 512; i++) {
      const received = receiveMessageOnPort(ch.port2) as {
        message: { payload: { callback: number } };
      };
      expect(received.message.payload.callback).toBe(i);
    }
    expect(receiveMessageOnPort(ch.port2)).toBeUndefined();
    ch.port1.close();
    ch.port2.close();

    // Custom count and byte bounds stay enforced and reclaim accurately on receive/ack.
    installResourcePolicy(
      resolveResourcePolicy({
        child: { threadQueuedMessages: 3, threadMessageBytes: 1024, threadQueuedBytes: 1500 },
      }),
    );
    try {
      const bounded = createThreadMessageChannel(noop, noop);
      bounded.port1.postMessage(1);
      bounded.port1.postMessage(2);
      bounded.port1.postMessage(3);
      expect(() => bounded.port1.postMessage(4)).toThrow(/Thread delivery queue exceeds limit/);
      expect(receiveMessageOnPort(bounded.port2)?.message).toBe(1);
      bounded.port1.postMessage(4);
      expect(receiveMessageOnPort(bounded.port2)?.message).toBe(2);
      expect(receiveMessageOnPort(bounded.port2)?.message).toBe(3);
      expect(receiveMessageOnPort(bounded.port2)?.message).toBe(4);

      const chunk = new Uint8Array(900);
      bounded.port1.postMessage(chunk);
      expect(() => bounded.port1.postMessage(chunk)).toThrow(/Thread delivery queue exceeds limit/);
      expect(receiveMessageOnPort(bounded.port2)).toBeDefined();
      // Byte budget was released by the ack so a second 900-byte message fits.
      bounded.port1.postMessage(chunk);
      expect(receiveMessageOnPort(bounded.port2)).toBeDefined();
      bounded.port1.close();
      bounded.port2.close();
    } finally {
      installResourcePolicy(DEFAULT_RESOURCE_POLICY);
    }
  });
});
