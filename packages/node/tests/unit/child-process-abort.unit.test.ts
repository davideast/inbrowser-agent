import { describe, expect, it } from 'vitest';
import { normalizeSpawnSpec } from '../../src/child-process';

const defaults = () => ({ cwd: '/app', env: { PATH: '/bin' }, execArgv: [] as string[] });

describe('child-process AbortSignal validation', () => {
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
});
