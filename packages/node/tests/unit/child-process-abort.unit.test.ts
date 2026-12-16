import { describe, expect, it } from 'vitest';
import {
  ChildProcess,
  normalizeSpawnSpec,
  sanitizeKillSignal,
  validateKillSignal,
} from '../../src/child-process';

const defaults = () => ({ cwd: '/app', env: { PATH: '/bin' }, execArgv: [] as string[] });

describe('child-process AbortSignal and option validation', () => {
  it('accepts valid AbortSignal instances and forwards signal on normalized spawn specs', () => {
    const controller = new AbortController();
    const { spec } = normalizeSpawnSpec('echo', ['hi'], { signal: controller.signal }, defaults);
    expect(spec.signal).toBe(controller.signal);

    const { spec: omitted } = normalizeSpawnSpec('echo', ['hi'], { signal: undefined }, defaults);
    expect(omitted.signal).toBeUndefined();
  });

  it('rejects non-AbortSignal values with ERR_INVALID_ARG_TYPE', () => {
    for (const bad of [{}, () => {}, 'abort', 123, null]) {
      let caught: unknown;
      try {
        normalizeSpawnSpec('echo', ['hi'], { signal: bad }, defaults);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error & { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
    }
  });

  it('validates killSignal names/numbers and rejects invalid detached/windowsHide/uid types', () => {
    expect(validateKillSignal('sigkill')).toBe('SIGKILL');
    expect(validateKillSignal(1)).toBe('SIGHUP');
    expect(validateKillSignal('SIGIOT')).toBe('SIGIOT');
    expect(sanitizeKillSignal('sigterm')).toBe('SIGTERM');
    expect(() => validateKillSignal(0)).toThrow(/Unknown signal/);
    expect(() => validateKillSignal(Number.NaN)).toThrow(/Unknown signal/);
    expect(() => validateKillSignal('SIGNOTREAL')).toThrow(/Unknown signal/);

    expect(
      normalizeSpawnSpec('echo', [], { detached: null, windowsHide: null }, defaults).spec.detached,
    ).toBe(false);
    expect(() => normalizeSpawnSpec('echo', [], { windowsHide: 'no' }, defaults)).toThrowError(
      TypeError,
    );
    for (const badId of [Number.NaN, 1.5, 2 ** 31, '1000']) {
      let err: unknown;
      try {
        normalizeSpawnSpec('echo', [], { uid: badId }, defaults);
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error & { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
    }

    const cp = new ChildProcess();
    expect(cp.pid).toBeUndefined();
    expect(() => cp.spawn(null)).toThrow(/must be of type object/);
    expect(() =>
      cp.spawn({ envPairs: null, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }),
    ).toThrow(/options\.envPairs/);
    expect(() => cp.spawn({ args: 'bad', file: '/bin/node' })).toThrow(/options\.args/);
  });
});
