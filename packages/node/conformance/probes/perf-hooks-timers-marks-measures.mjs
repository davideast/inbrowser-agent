import { constants, PerformanceObserver, performance } from 'node:perf_hooks';

performance.clearMarks();
performance.clearMeasures();

const observed = [];
const obs = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    observed.push({
      name: entry.name,
      entryType: entry.entryType,
      duration: entry.entryType === 'measure' ? entry.duration : 0,
      detail: entry.detail ?? null,
    });
  }
});
obs.observe({ entryTypes: ['mark', 'measure'] });

const m1 = performance.mark('start-op', { startTime: 100, detail: { step: 1 } });
const m2 = performance.mark('end-op', { startTime: 145, detail: { step: 2 } });
const meas = performance.measure('total-op', {
  start: 'start-op',
  end: 'end-op',
  detail: { ok: true },
});

await new Promise((r) => setTimeout(r, 20));
obs.disconnect();

const buffered = [];
const bufObs = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    buffered.push(entry.name);
  }
});
bufObs.observe({ type: 'mark', buffered: true });
await new Promise((r) => setTimeout(r, 20));
bufObs.disconnect();

const marksByName = performance.getEntriesByName('start-op', 'mark').length;
const measuresByType = performance.getEntriesByType('measure').map((e) => ({
  name: e.name,
  startTime: e.startTime,
  duration: e.duration,
  detail: e.detail,
}));

performance.clearMarks('start-op');
const afterClearOne = performance.getEntriesByType('mark').map((e) => e.name);
performance.clearMarks();
performance.clearMeasures();

const wrapped = performance.timerify(function compute(x) {
  return x * 3;
});
const wrappedResult = wrapped(14);

console.log(
  JSON.stringify({
    nowType: typeof performance.now,
    originType: typeof performance.timeOrigin,
    gcMajorType: typeof constants.NODE_PERFORMANCE_GC_MAJOR,
    m1: { name: m1.name, entryType: m1.entryType, startTime: m1.startTime, detail: m1.detail },
    m2: { name: m2.name, startTime: m2.startTime },
    meas: {
      name: meas.name,
      startTime: meas.startTime,
      duration: meas.duration,
      detail: meas.detail,
    },
    observed,
    buffered,
    marksByName,
    measuresByType,
    afterClearOne,
    afterClearAll: {
      marks: performance.getEntriesByType('mark').length,
      measures: performance.getEntriesByType('measure').length,
    },
    wrappedResult,
    wrappedName: wrapped.name,
  }),
);
