import type { EventEmitter } from 'events';
import { createPerfHooks } from '../perf-hooks';

export interface PerfHooksBuiltinDeps {
  setImmediate: (callback: () => void) => unknown;
  clearImmediate?: (timer: unknown) => void;
  hrtimeNs: () => bigint;
  setTimeout?: (fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => unknown;
  clearTimeout?: (timer: unknown) => void;
  setInterval?: (fn: (...args: unknown[]) => void, delay?: unknown, ...args: unknown[]) => unknown;
  clearInterval?: (timer: unknown) => void;
  process?: EventEmitter;
  getLoopExit?: () => number;
  getLoopStart?: () => number;
  getIdleTime?: () => number;
  getUvMetricsInfo?: () => { loopCount: number; events: number; eventsWaiting: number };
  bootNow?: number;
}

export function createPerfHooksBuiltin({
  setImmediate,
  clearImmediate,
  hrtimeNs,
  setInterval,
  clearInterval,
  getLoopExit,
  getLoopStart,
  getIdleTime,
  getUvMetricsInfo,
  bootNow,
}: PerfHooksBuiltinDeps) {
  return createPerfHooks(setImmediate, {
    clearImmediate,
    hrtimeNs,
    setInterval,
    clearInterval,
    getLoopExit,
    getLoopStart,
    getIdleTime,
    getUvMetricsInfo,
    bootNow,
  });
}
