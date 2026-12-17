import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { registerExtraLibBuiltins } from '../../src/builtins/extra-lib';
import { defineLazyProperties, defineLazyProperty, memoizeOnce } from '../../src/builtins/lazy';
import { createPerfHooksBuiltin } from '../../src/builtins/perf-hooks';
import { registerTestRunnerBuiltins } from '../../src/builtins/test-runner';

describe('lazy builtin registration', () => {
  it('memoizeOnce defers execution, caches undefined, and retries after a throw', () => {
    let calls = 0;
    const obj = { ok: true };
    const getObj = memoizeOnce(() => {
      calls++;
      return obj;
    });
    expect(calls).toBe(0);
    expect(getObj()).toBe(obj);
    expect(getObj()).toBe(obj);
    expect(calls).toBe(1);

    let undefCalls = 0;
    const getUndef = memoizeOnce(() => {
      undefCalls++;
      return undefined;
    });
    expect(getUndef()).toBeUndefined();
    expect(getUndef()).toBeUndefined();
    expect(undefCalls).toBe(1);

    let flakyCalls = 0;
    const getFlaky = memoizeOnce(() => {
      flakyCalls++;
      if (flakyCalls === 1) throw new Error('transient');
      return 'recovered';
    });
    expect(() => getFlaky()).toThrow('transient');
    expect(getFlaky()).toBe('recovered');
    expect(getFlaky()).toBe('recovered');
    expect(flakyCalls).toBe(2);
  });

  it('keeps Object.hasOwn, in, and Object.keys intact without invoking getters', () => {
    const invoked: string[] = [];
    const target: Record<string, unknown> = { eager: 1 };
    let pairCalls = 0;
    const getPair = memoizeOnce(() => {
      pairCalls++;
      invoked.push('pair');
      return { main: { id: 'util' }, sub: { id: 'util/types' } };
    });

    defineLazyProperty(target, 'single', () => {
      invoked.push('single');
      return { id: 'single' };
    });
    defineLazyProperties(target, {
      util: () => getPair().main,
      'util/types': () => getPair().sub,
      untouched: () => {
        invoked.push('untouched');
        return { id: 'untouched' };
      },
    });

    expect(Object.hasOwn(target, 'single')).toBe(true);
    expect('util/types' in target).toBe(true);
    expect(Object.keys(target)).toEqual(['eager', 'single', 'util', 'util/types', 'untouched']);
    expect(invoked).toEqual([]);

    const firstUtil = target.util;
    const secondUtil = target.util;
    const utilTypes = target['util/types'];
    expect(firstUtil).toBe(secondUtil);
    expect(utilTypes).toEqual({ id: 'util/types' });
    expect(pairCalls).toBe(1);
    expect(invoked).toEqual(['pair']);
  });

  it('keeps getter-backed extra-lib and test-runner deps uninvoked on registration', () => {
    const accessed: string[] = [];
    const proc = new EventEmitter();
    const target: Record<string, unknown> = {};
    const noop = () => {};
    const stubUtil = { format: () => '', inspect: () => '' };

    registerExtraLibBuiltins(target, {
      process: proc,
      fs: {},
      cwd: () => '/',
      setTimeout: () => 0,
      clearTimeout: noop,
      setImmediate: () => 0,
      retain: noop,
      release: noop,
      get util() {
        accessed.push('extra.util');
        return stubUtil;
      },
      events: EventEmitter,
      get readline() {
        accessed.push('extra.readline');
        return {};
      },
      stream: {},
      get tty() {
        accessed.push('extra.tty');
        return {};
      },
      console: {},
      asyncHooks: {},
      get vm() {
        accessed.push('extra.vm');
        return {};
      },
      module: {},
    });

    registerTestRunnerBuiltins(target, {
      process: proc,
      fs: {},
      cwd: () => '/',
      setTimeout: () => 0,
      clearTimeout: noop,
      setInterval: () => 0,
      clearInterval: noop,
      setImmediate: () => 0,
      clearImmediate: noop,
      hrtimeNs: () => 0n,
      retain: noop,
      release: noop,
      loadModule: () => ({}),
      importModule: async () => ({}),
      events: EventEmitter,
      stream: {},
      get util() {
        accessed.push('test.util');
        return stubUtil;
      },
      asyncHooks: {},
    });

    expect(Object.hasOwn(target, 'sys')).toBe(true);
    expect(Object.hasOwn(target, 'repl')).toBe(true);
    expect(Object.hasOwn(target, 'test')).toBe(true);
    expect(Object.hasOwn(target, 'test/reporters')).toBe(true);
    expect(accessed).toEqual([]);

    expect(target.sys).toBe(stubUtil);
    expect(accessed).toEqual(['extra.util']);
  });

  it('preserves eagerly captured bootNow in createPerfHooksBuiltin', () => {
    const fixedBootNow = 12.5;
    const perfHooks = createPerfHooksBuiltin({
      setImmediate: (cb) => setTimeout(cb, 0),
      hrtimeNs: () => 0n,
      bootNow: fixedBootNow,
    });
    const timing = Reflect.get(perfHooks.performance, 'nodeTiming') as Record<string, number>;
    expect(timing.nodeStart).toBe(0);
    expect(timing.v8Start).toBeGreaterThan(timing.nodeStart);
    expect(timing.environment).toBeGreaterThan(timing.v8Start);
    expect(timing.environment).toBeLessThan(timing.bootstrapComplete);
    expect(timing.loopStart).toBe(fixedBootNow);
    expect(timing.bootstrapComplete).toBe(fixedBootNow);
  });
});
