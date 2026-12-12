import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { attachIpc } from '../../src/ipc';
import { decodeAdvanced, encodeAdvanced } from '../../src/ipc-codec';
import { TailCapture } from '../../src/output-capture';
import { OutputChannel } from '../../src/output-channel';
import { outputCost } from '../../src/output-pipe';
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
