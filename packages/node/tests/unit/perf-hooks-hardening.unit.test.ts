import { afterEach, describe, expect, it } from 'vitest';
import { createPerfHooksBuiltin } from '../../src/builtins/perf-hooks';

interface EntryListLike {
  getEntries(): PerformanceEntry[];
  getEntriesByType(type: string): PerformanceEntry[];
}

function makeHarness() {
  const queue = new Map<number, () => void>();
  let nextId = 1;
  let cleared = 0;
  const intervals: Array<{ fn: () => void; delay: unknown; cleared: boolean; unrefed: boolean }> =
    [];
  let hr = 1_000_000_000n;
  const ph = createPerfHooksBuiltin({
    setImmediate: (cb) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
    clearImmediate: (id) => {
      if (typeof id === 'number' && queue.delete(id)) cleared++;
    },
    hrtimeNs: () => hr,
    setInterval: (fn, delay) => {
      const rec = {
        fn: () => fn(),
        delay,
        cleared: false,
        unrefed: false,
        unref() {
          rec.unrefed = true;
          return rec;
        },
      };
      intervals.push(rec);
      return rec;
    },
    clearInterval: (timer) => {
      if (timer && typeof timer === 'object' && 'cleared' in timer) {
        (timer as { cleared: boolean }).cleared = true;
      }
    },
    bootNow: 0,
  });
  const drainOne = () => {
    const first = queue.entries().next();
    if (first.done) return false;
    const [id, cb] = first.value;
    queue.delete(id);
    cb();
    return true;
  };
  return {
    ph,
    queue,
    intervals,
    drainOne,
    getCleared: () => cleared,
    advanceHr: (ns: bigint) => {
      hr += ns;
    },
  };
}

afterEach(() => {
  globalThis.performance.clearMarks();
  globalThis.performance.clearMeasures();
  globalThis.performance.clearResourceTimings();
});

describe('perf_hooks exports, observe semantics, resource timing, and elu', () => {
  it('exports timerify and eventLoopUtilization as top-level named fns matching performance.*', () => {
    const { ph } = makeHarness();
    const perf = ph.performance as Performance & {
      timerify: unknown;
      eventLoopUtilization: unknown;
    };
    expect(typeof ph.timerify).toBe('function');
    expect(typeof ph.eventLoopUtilization).toBe('function');
    expect(ph.timerify).toBe(perf.timerify);
    expect(ph.eventLoopUtilization).toBe(perf.eventLoopUtilization);

    const hist = ph.createHistogram();
    const wrapped = ph.timerify<(x: number) => number>((x: number) => x + 1, { histogram: hist });
    expect(wrapped(4)).toBe(5);
    expect(hist.count).toBe(1);
    expect(hist.exceeds).toBe(0);
  });

  it('ignores unsupported node entry types alongside mark/resource and delivers buffered/live resource entries', () => {
    const { ph, queue, drainOne } = makeHarness();
    const perf = ph.performance as Performance & {
      markResourceTiming: (...args: unknown[]) => PerformanceResourceTiming;
    };
    const seen: string[] = [];
    const obs = new ph.PerformanceObserver((list: EntryListLike) => {
      for (const e of list.getEntries()) seen.push(`${e.entryType}:${e.name}`);
    });
    obs.observe({ entryTypes: ['mark', 'gc', 'http', 'resource', 'quic'] });
    perf.mark('alpha', { startTime: 2 });
    const r = perf.markResourceTiming(
      { startTime: 5, endTime: 9 },
      'https://example.test/a',
      'fetch',
      globalThis,
      '',
      { encodedSize: 10, decodedSize: 20 },
      200,
    );
    expect(perf.getEntriesByType('resource')).toEqual([r]);
    expect(perf.getEntriesByName('https://example.test/a')).toEqual([r]);
    expect(perf.getEntriesByName('https://example.test/a', 'mark')).toEqual([]);
    expect(perf.getEntries().map((e) => e.name)).toEqual(['alpha', 'https://example.test/a']);
    expect(queue.size).toBe(1);
    drainOne();
    expect(seen).toEqual(['mark:alpha', 'resource:https://example.test/a']);
    obs.disconnect();

    const buffered: string[] = [];
    const obs2 = new ph.PerformanceObserver((list: EntryListLike) => {
      for (const e of list.getEntriesByType('resource')) buffered.push(e.name);
    });
    obs2.observe({ type: 'resource', buffered: true });
    drainOne();
    expect(buffered).toEqual(['https://example.test/a']);
    obs2.disconnect();

    // Unsupported-only multi array disconnects so a later single observe succeeds.
    const obs3 = new ph.PerformanceObserver(() => {});
    obs3.observe({ entryTypes: ['gc', 123] as unknown as string[] });
    obs3.observe({ type: 'mark' });
    obs3.disconnect();

    // Unsupported single observe latches single mode per v24 ordering.
    const obs4 = new ph.PerformanceObserver(() => {});
    obs4.observe({ type: 'gc' });
    expect(() => obs4.observe({ entryTypes: ['mark'] })).toThrow(DOMException);
    obs4.disconnect();

    // v24 null/`!== undefined` and truthy buffered handling.
    const obs5 = new ph.PerformanceObserver(() => {});
    obs5.observe({ entryTypes: ['mark'], type: null } as unknown as PerformanceObserverInit);
    obs5.disconnect();
    expect(() => obs5.observe({ entryTypes: null } as unknown as PerformanceObserverInit)).toThrow(
      TypeError,
    );
    obs5.disconnect();
    obs5.observe({ type: 'measure', buffered: 'yes' } as unknown as PerformanceObserverInit);
    expect(queue.size).toBe(1);
    drainOne();
    obs5.disconnect();

    (perf.clearResourceTimings as (name?: string) => void)('https://example.test/other');
    expect(perf.getEntriesByType('resource').length).toBe(1);
    perf.clearResourceTimings();
    expect(perf.getEntriesByType('resource')).toEqual([]);
  });

  it('buffers overflow into resourcetimingbufferfull while still enqueuing to observers', () => {
    const { ph, drainOne } = makeHarness();
    const perf = ph.performance as Performance & {
      markResourceTiming: (...args: unknown[]) => PerformanceResourceTiming;
    };
    expect(() => (perf.setResourceTimingBufferSize as (...a: unknown[]) => void)()).toThrow(
      /maxSize/,
    );
    expect(() => (perf.setResourceTimingBufferSize as (v: unknown) => void)(1n)).toThrow(TypeError);
    perf.setResourceTimingBufferSize(1);

    const observed: string[] = [];
    const obs = new ph.PerformanceObserver((list: EntryListLike) => {
      for (const e of list.getEntries()) observed.push(e.name);
    });
    obs.observe({ type: 'resource' });

    let fullCount = 0;
    const onFull = () => {
      fullCount++;
      perf.setResourceTimingBufferSize(10);
    };
    perf.addEventListener('resourcetimingbufferfull', onFull);
    try {
      const mk = (url: string, t: number) =>
        perf.markResourceTiming(
          { startTime: t, endTime: t + 1 },
          url,
          'fetch',
          globalThis,
          '',
          {},
          200,
        );
      mk('u1', 1);
      mk('u2', 2);
      mk('u3', 3);
      expect(perf.getEntriesByType('resource').map((e) => e.name)).toEqual(['u1']);
      while (drainOne()) {
        // flush observe + buffer-full immediates
      }
      expect(observed).toEqual(['u1', 'u2', 'u3']);
      expect(fullCount).toBe(1);
      expect(perf.getEntriesByType('resource').map((e) => e.name)).toEqual(['u1', 'u2', 'u3']);
    } finally {
      perf.removeEventListener('resourcetimingbufferfull', onFull);
      obs.disconnect();
      perf.setResourceTimingBufferSize(250);
    }
  });

  it('cancels queued immediate on disconnect, skips mid-dispatch disconnects, and delivers after throw', () => {
    const { ph, queue, drainOne, getCleared } = makeHarness();
    const o0 = new ph.PerformanceObserver(() => {});
    o0.observe({ entryTypes: ['mark'] });
    ph.performance.mark('gone');
    expect(queue.size).toBe(1);
    o0.disconnect();
    expect(queue.size).toBe(0);
    expect(getCleared()).toBe(1);

    const calls: string[] = [];
    const boom = new Error('observer-boom');
    const o3 = new ph.PerformanceObserver(() => {
      calls.push('o3');
    });
    const o1 = new ph.PerformanceObserver(() => {
      calls.push('o1');
      o3.disconnect();
      throw boom;
    });
    const o2 = new ph.PerformanceObserver((list: EntryListLike) => {
      calls.push(`o2:${list.getEntries().length}`);
    });
    o1.observe({ entryTypes: ['mark'] });
    o2.observe({ entryTypes: ['mark'] });
    o3.observe({ entryTypes: ['mark'] });
    ph.performance.mark('dispatch');
    expect(() => drainOne()).toThrow(boom);
    expect(calls).toEqual(['o1', 'o2:1']);
    o1.disconnect();
    o2.disconnect();
  });

  it('handles large buffered mark snapshots without spread overflow', () => {
    const { ph, drainOne } = makeHarness();
    const count = 130_000;
    for (let i = 0; i < count; i++) ph.performance.mark('bulk');
    let received = 0;
    const obs = new ph.PerformanceObserver((list: EntryListLike) => {
      received = list.getEntries().length;
    });
    obs.observe({ type: 'mark', buffered: true });
    drainOne();
    expect(received).toBe(count);
    obs.disconnect();
    ph.performance.clearMarks();
  }, 30_000);

  it('computes eventLoopUtilization diffs including idle-only, negative/negative, null and 0/0', () => {
    const { ph } = makeHarness();
    expect(ph.eventLoopUtilization({ idle: 1, active: 0 }, { idle: 0, active: 0 })).toEqual({
      idle: 1,
      active: 0,
      utilization: 0,
    });
    const neg = ph.eventLoopUtilization({ idle: 1, active: 2 }, { idle: 2, active: 7 });
    expect(neg.idle).toBe(-1);
    expect(neg.active).toBe(-5);
    expect(neg.utilization).toBeCloseTo(5 / 6, 10);

    expect(ph.eventLoopUtilization({ idle: 3, active: 4 }, { idle: 3, active: 4 })).toEqual({
      idle: 0,
      active: 0,
      utilization: 0,
    });

    // Falsy util1/util2 treated as absent per v24.
    const viaNull = ph.eventLoopUtilization(null, null);
    expect(viaNull.idle).toBe(0);
    expect(viaNull.active).toBeGreaterThanOrEqual(0);

    const negOne = ph.eventLoopUtilization({ idle: 10, active: 1e12 });
    expect(negOne.idle).toBe(-10);
    expect(negOne.active).toBeLessThan(0);
    expect(negOne.utilization).toBeGreaterThan(0);

    expect(() => ph.eventLoopUtilization('bad')).toThrow(TypeError);
  });
});

describe('histogram bounds, add invariants, validation, and eld overflow guard', () => {
  it('increments exceeds for values above highest inside bucket-0 range', () => {
    const { ph } = makeHarness();
    const h = ph.createHistogram({ lowest: 10, highest: 20 });
    h.record(10);
    h.record(20);
    h.record(21);
    expect(h.count).toBe(2);
    expect(h.exceeds).toBe(1);
    expect(h.min).toBe(8);
    expect(h.max).toBe(23);
    expect([...h.percentiles.entries()]).toEqual([
      [0, 8],
      [50, 8],
      [75, 16],
      [100, 16],
    ]);
    expect(h.percentile(50)).toBe(15);

    const d = ph.createHistogram({ lowest: 1000, highest: 2000 });
    d.record(1);
    d.record(2000);
    d.record(2001);
    expect(d.count).toBe(2);
    expect(d.exceeds).toBe(1);
    expect(d.min).toBe(0);
    expect(d.max).toBe(2047);
  });

  it('drops unrepresentable add() buckets without corrupting count vs stats, propagates exceeds, supports self-add', () => {
    const { ph } = makeHarness();
    const a = ph.createHistogram({ highest: 100 });
    const b = ph.createHistogram({ highest: 1_000_000 });
    b.record(500_000);
    b.record(2_000_000);
    a.add(b);
    expect(a.count).toBe(0);
    expect(a.countBigInt).toBe(0n);
    expect(a.exceeds).toBe(1);
    expect(a.max).toBe(0);
    expect(Number.isNaN(a.mean)).toBe(true);
    expect([...a.percentiles.entries()]).toEqual([[100, 0]]);

    b.record(50);
    a.add(b);
    expect(a.count).toBe(1);
    expect(a.exceeds).toBe(2);
    expect(a.mean).toBe(50);

    a.add(a);
    expect(a.count).toBe(2);
    expect(a.exceeds).toBe(4);
    expect(a.percentile(100)).toBe(50);

    // Source bucket whose lowest <= dest highest is accepted (matches Node hdr_add).
    const small = ph.createHistogram({ lowest: 10, highest: 20 });
    const mid = ph.createHistogram({ lowest: 10, highest: 100 });
    mid.record(22);
    mid.record(25);
    small.add(mid);
    expect(small.count).toBe(1);
    expect(small.exceeds).toBe(0);
    expect(small.min).toBe(16);
    expect(small.max).toBe(23);
  });

  it('validates mixed bigint/number lowest and highest with ERR_OUT_OF_RANGE', () => {
    const { ph } = makeHarness();
    const expectCode = (opts: unknown, code: string, pattern?: RegExp) => {
      let caught: unknown;
      try {
        ph.createHistogram(opts);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { code?: string }).code).toBe(code);
      if (pattern) expect((caught as Error).message).toMatch(pattern);
    };
    expectCode({ lowest: 5, highest: 9 }, 'ERR_OUT_OF_RANGE', /2 \* options\.lowest \(10n\)/);
    expectCode({ lowest: 5, highest: 9n }, 'ERR_OUT_OF_RANGE', /2 \* options\.lowest \(10n\)/);
    expectCode(
      { lowest: 9007199254740991n, highest: 9007199254740991 },
      'ERR_OUT_OF_RANGE',
      /18014398509481982n/,
    );
    expectCode(
      { lowest: 2n ** 52n + 1n, highest: Number.MAX_SAFE_INTEGER },
      'ERR_OUT_OF_RANGE',
      /9007199254740994n/,
    );
    expectCode({ lowest: 0n }, 'ERR_OUT_OF_RANGE');
    expectCode({ highest: 9223372036854775808n }, 'ERR_OUT_OF_RANGE');
    expectCode({ lowest: 2n ** 52n, highest: 2n ** 53n }, 'ERR_INVALID_ARG_VALUE');
    expect(ph.createHistogram({ highest: 9223372036854775807n }).count).toBe(0);
  });

  it('accepts >32-bit eld resolution per v24 without falling into a 1 ms overflow busy loop', () => {
    const { ph, intervals, advanceHr } = makeHarness();
    const eld = ph.monitorEventLoopDelay({ resolution: 3_000_000_000 });
    expect(eld.enable()).toBe(true);
    expect(intervals.length).toBe(1);
    expect(intervals[0].delay).toBe(2_147_483_647);
    expect(intervals[0].unrefed).toBe(true);

    // Spurious early tick must not rebase or record/exceed.
    advanceHr(1_000_000n);
    intervals[0].fn();
    expect(eld.count).toBe(0);
    expect(eld.exceeds).toBe(0);

    // Once full resolution has elapsed, sample > 1 hr goes to exceeds as usual.
    advanceHr(3_000_000_000n * 1_000_000n);
    intervals[0].fn();
    expect(eld.exceeds).toBe(1);
    expect(eld.disable()).toBe(true);
    expect(intervals[0].cleared).toBe(true);

    expect(() => eld.enable.call({})).toThrow(/ELDHistogram/);
  });
});
