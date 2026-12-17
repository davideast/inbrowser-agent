import { describe, expect, it, vi } from 'vitest';
import { answerProcessKill } from '../../src/process-kill';
import { parseKillPid, parseKillSignal } from '../../src/process-kill-args';
import { VERSION } from '../../src/protocol';

describe('process.kill parsing and host handling', () => {
  it('validates and coerces pid arguments like Node 24', () => {
    expect(parseKillPid(0)).toBe(0);
    expect(parseKillPid('0')).toBe(0);
    expect(parseKillPid('-1')).toBe(-1);
    expect(parseKillPid(42)).toBe(42);
    expect(parseKillPid('')).toBe(0);
    expect(parseKillPid(' ')).toBe(0);

    for (const invalid of [
      'SIGTERM',
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      '1.5',
      {},
    ]) {
      expect(() => parseKillPid(invalid)).toThrowError(TypeError);
      try {
        parseKillPid(invalid);
      } catch (err) {
        expect((err as { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
      }
    }
  });

  it('validates and resolves signal names and numbers', () => {
    expect(parseKillSignal(undefined)).toBe(15);
    expect(parseKillSignal('SIGHUP')).toBe(1);
    expect(parseKillSignal('SIGINT')).toBe(2);
    expect(parseKillSignal('SIGKILL')).toBe(9);
    expect(parseKillSignal('SIGTERM')).toBe(15);
    expect(parseKillSignal(0)).toBe(0);
    expect(parseKillSignal(1)).toBe(1);

    try {
      parseKillSignal('test');
      expect.unreachable('should reject unknown signal name');
    } catch (err) {
      expect(err).toBeInstanceOf(TypeError);
      expect((err as { code?: string; message?: string }).code).toBe('ERR_UNKNOWN_SIGNAL');
      expect((err as { message?: string }).message).toBe('Unknown signal: test');
    }

    try {
      parseKillSignal(987);
      expect.unreachable('should reject invalid signal number');
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as { code?: string; message?: string }).code).toBe('EINVAL');
      expect((err as { message?: string }).message).toBe('kill EINVAL');
    }
  });

  it('answers process-kill host queries for live, thread, missing, SIGKILL, and SIGTERM targets', () => {
    const flow = new Int32Array(new SharedArrayBuffer(32));
    const posted: unknown[] = [];
    const onSigkill = vi.fn();
    const processes = new Map([
      [2, { flow, worker: { postMessage: (msg: unknown) => posted.push(msg) } }],
      [
        3,
        {
          flow: new Int32Array(new SharedArrayBuffer(32)),
          worker: { postMessage: () => {} },
          threadScope: 'worker-1',
        },
      ],
    ]);

    const probe = (targetPid: number, signal: number): number => {
      const shared = new SharedArrayBuffer(8);
      answerProcessKill(targetPid, signal, shared, processes, onSigkill);
      const view = new Int32Array(shared, 0, 2);
      expect(view[0]).toBe(1);
      return view[1];
    };

    expect(probe(2, 0)).toBe(0);
    expect(probe(99, 0)).toBe(-3);
    expect(probe(0, 0)).toBe(-3);
    expect(probe(-1, 15)).toBe(-3);
    expect(probe(3, 15)).toBe(-3);
    expect(probe(2, 1)).toBe(-38);

    expect(probe(2, 2)).toBe(0);
    expect(Atomics.load(flow, 4)).toBe(1);
    expect(posted).toEqual([{ type: 'signal', version: VERSION, signal: 'SIGINT' }]);

    expect(probe(2, 9)).toBe(0);
    expect(onSigkill).toHaveBeenCalledWith(2);
  });

  it('delegates missing targets to onPending while keeping live thread targets as ESRCH', () => {
    const onSigkill = vi.fn();
    const onPending = vi.fn((pid: number, sig: number) => {
      if (pid === 77) return sig === 0 || sig === 9 || sig === 2 || sig === 15 ? 0 : -38;
      return undefined;
    });
    const processes = new Map([
      [
        3,
        {
          flow: new Int32Array(new SharedArrayBuffer(32)),
          worker: { postMessage: () => {} },
          threadScope: 'worker-1',
        },
      ],
    ]);

    const probe = (targetPid: number, signal: number): number => {
      const shared = new SharedArrayBuffer(8);
      answerProcessKill(targetPid, signal, shared, processes, onSigkill, onPending);
      const view = new Int32Array(shared, 0, 2);
      expect(view[0]).toBe(1);
      return view[1];
    };

    expect(probe(77, 0)).toBe(0);
    expect(probe(77, 2)).toBe(0);
    expect(probe(77, 9)).toBe(0);
    expect(probe(77, 1)).toBe(-38);
    expect(probe(88, 0)).toBe(-3);
    expect(probe(3, 0)).toBe(-3);
    expect(onPending).toHaveBeenCalledTimes(5);
    expect(onPending).not.toHaveBeenCalledWith(3, expect.anything());
    expect(onSigkill).not.toHaveBeenCalled();
  });
});
