// perf_hooks for Node 22.18.0: PerformanceObserver, PerformanceObserverEntryList,
// performance.timerify, perf_hooks.constants, and createHistogram / Histogram /
// RecordableHistogram.
//
// Derivative work of Node.js lib/perf_hooks.js, lib/internal/perf/observe.js,
// lib/internal/perf/timerify.js, lib/internal/perf/performance_entry.js, and
// lib/internal/histogram.js, and HdrHistogram's bucket/percentile indexing
// (deps/histogram), retained under their respective licenses
// (also vendor/node-v22.18.0/LICENSE):
//
//   Copyright Node.js contributors. All rights reserved.
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to
//   deal in the Software without restriction, including without limitation the
//   rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
//   sell copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in
//   all copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
//   FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
//   IN THE SOFTWARE.
//
// HdrHistogram (public domain under CC0-1.0, and additionally BSD-2-Clause):
//
//   Copyright (c) 2012, 2013, 2014 Gil Tene
//   Copyright (c) 2014 Michael Barker
//   Copyright (c) 2014 Matt Warren
//   All rights reserved.
//
//   Redistribution and use in source and binary forms, with or without
//   modification, are permitted provided that the following conditions are met:
//
//   1. Redistributions of source code must retain the above copyright notice,
//      this list of conditions and the following disclaimer.
//   2. Redistributions in binary form must reproduce the above copyright notice,
//      this list of conditions and the following disclaimer in the documentation
//      and/or other materials provided with the distribution.
//
//   THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
//   AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
//   IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
//   ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
//   LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
//   CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
//   SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
//   INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
//   CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
//   ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
//   POSSIBILITY OF SUCH DAMAGE.
import {
  invalidArgType,
  nodeError,
  outOfRange,
  validateInteger,
  validateNumber,
  validateObject,
} from './node-errors';
import {
  type EwmaState,
  decodeHistogramCbor,
  encodeHistogramCbor,
} from './perf-hooks-histogram-codec';
import {
  type QrdeBucket,
  type QrdePreparedSnapshot,
  computeQrde,
  validateQrdeOptions,
} from './perf-hooks-qrde';
import { record } from './protocol';
import {
  markAsUncloneable,
  markAsUntransferable,
  registerCustomCloneHook,
} from './worker-threads-marks';

// Other standard Node entry types (dns/gc/http/http2/net/quic) have no source
// in this runtime; they are omitted from supportedEntryTypes and ignored by
// observe() the same way Node ignores unrecognized types. Resource entries are
// produced synthetically by markResourceTiming and buffered below so native
// worker fetch/module-load noise does not leak into the guest timeline.
const SUPPORTED = Object.freeze(['function', 'mark', 'measure', 'resource']);

const INT64_MAX = 9223372036854775807n;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_RESOURCE_BUFFER_SIZE = 250;

interface NativePerfMethods {
  mark: (...args: unknown[]) => PerformanceEntry;
  measure: (...args: unknown[]) => PerformanceEntry;
  getEntries: (...args: unknown[]) => PerformanceEntry[];
  getEntriesByType: (...args: unknown[]) => PerformanceEntry[];
  getEntriesByName: (...args: unknown[]) => PerformanceEntry[];
  clearResourceTimings: (...args: unknown[]) => void;
  toJSON?: () => unknown;
}

const nativePerfCache = new WeakMap<Performance, NativePerfMethods>();

function getNativePerf(timeline: Performance): NativePerfMethods {
  const existing = nativePerfCache.get(timeline);
  if (existing) return existing;
  const host = timeline as unknown as Record<string, unknown>;
  const proto = Object.getPrototypeOf(timeline) as Record<string, unknown> | null;
  const pick = (key: keyof NativePerfMethods) => {
    const fromProto = proto?.[key];
    if (typeof fromProto === 'function') return fromProto as (...args: unknown[]) => unknown;
    const own = host[key];
    if (typeof own === 'function') return own as (...args: unknown[]) => unknown;
    return () => (key === 'clearResourceTimings' ? undefined : []);
  };
  const bag: NativePerfMethods = {
    mark: pick('mark') as NativePerfMethods['mark'],
    measure: pick('measure') as NativePerfMethods['measure'],
    getEntries: pick('getEntries') as NativePerfMethods['getEntries'],
    getEntriesByType: pick('getEntriesByType') as NativePerfMethods['getEntriesByType'],
    getEntriesByName: pick('getEntriesByName') as NativePerfMethods['getEntriesByName'],
    clearResourceTimings: pick('clearResourceTimings') as NativePerfMethods['clearResourceTimings'],
    ...(typeof (proto?.toJSON ?? host.toJSON) === 'function'
      ? { toJSON: pick('toJSON') as () => unknown }
      : {}),
  };
  nativePerfCache.set(timeline, bag);
  return bag;
}

function toDomString(value: unknown): string {
  if (typeof value === 'symbol')
    throw typeError('ERR_INVALID_ARG_TYPE', 'Cannot convert a Symbol value to a string');
  return String(value);
}

const typeError = (code: string, message: string) => nodeError(TypeError, code, message);

const byStartTime = (first: PerformanceEntry, second: PerformanceEntry) =>
  first.startTime - second.startTime;

function bitLength(value: bigint): number {
  let remaining = value;
  let bits = 0;
  while (remaining > 0n) {
    remaining >>= 1n;
    bits++;
  }
  return bits;
}

interface HdrState {
  readonly lowestTrackable: bigint;
  readonly highestTrackable: bigint;
  readonly figures: number;
  readonly unitMagnitude: number;
  readonly subBucketHalfCountMagnitude: number;
  readonly subBucketCount: number;
  readonly subBucketHalfCount: number;
  readonly countsLen: number;
  normalizingIndexOffset: number;
  conversionRatio: number;
  counts: BigInt64Array;
  hdrTotalCount: bigint;
  exceeds: bigint;
  minValue: bigint;
  maxValue: bigint;
  lastDeltaNs: bigint | undefined;
  resetCount: number;
  ewma: EwmaState | undefined;
  version: number;
  qrdeCache: QrdePreparedSnapshot | undefined;
}

function createHdrState(
  lowest: bigint,
  highest: bigint,
  figures: number,
  ewma?: EwmaState,
): HdrState {
  const unitMagnitude = Math.max(0, bitLength(lowest) - 1);
  const largestSingleUnit = 2n * 10n ** BigInt(figures);
  const subBucketCountMagnitude = Math.max(1, bitLength(largestSingleUnit - 1n));
  if (unitMagnitude + subBucketCountMagnitude > 62)
    throw typeError('ERR_INVALID_ARG_VALUE', 'Invalid histogram options');
  const subBucketHalfCountMagnitude = subBucketCountMagnitude - 1;
  const subBucketCount = 1 << subBucketCountMagnitude;
  const subBucketHalfCount = subBucketCount >> 1;

  let smallestUntrackable = BigInt(subBucketCount) << BigInt(unitMagnitude);
  let bucketsNeeded = 1;
  while (smallestUntrackable <= highest) {
    smallestUntrackable <<= 1n;
    bucketsNeeded++;
  }
  const countsLen = (bucketsNeeded + 1) * subBucketHalfCount;

  return {
    lowestTrackable: lowest,
    highestTrackable: highest,
    figures,
    unitMagnitude,
    subBucketHalfCountMagnitude,
    subBucketCount,
    subBucketHalfCount,
    countsLen,
    normalizingIndexOffset: 0,
    conversionRatio: 1,
    counts: new BigInt64Array(countsLen),
    hdrTotalCount: 0n,
    exceeds: 0n,
    minValue: INT64_MAX,
    maxValue: 0n,
    lastDeltaNs: undefined,
    resetCount: 0,
    ewma: ewma ? { ...ewma } : undefined,
    version: 0,
    qrdeCache: undefined,
  };
}

function cloneHdrState(src: HdrState, includeEwma = true): HdrState {
  return {
    lowestTrackable: src.lowestTrackable,
    highestTrackable: src.highestTrackable,
    figures: src.figures,
    unitMagnitude: src.unitMagnitude,
    subBucketHalfCountMagnitude: src.subBucketHalfCountMagnitude,
    subBucketCount: src.subBucketCount,
    subBucketHalfCount: src.subBucketHalfCount,
    countsLen: src.countsLen,
    normalizingIndexOffset: src.normalizingIndexOffset,
    conversionRatio: src.conversionRatio,
    counts: src.counts.slice(),
    hdrTotalCount: src.hdrTotalCount,
    exceeds: src.exceeds,
    minValue: src.minValue,
    maxValue: src.maxValue,
    lastDeltaNs: src.lastDeltaNs,
    resetCount: src.resetCount,
    ewma: includeEwma && src.ewma ? { ...src.ewma } : undefined,
    version: src.version,
    qrdeCache: undefined,
  };
}

function bumpHdrVersion(state: HdrState): void {
  state.version++;
  state.qrdeCache = undefined;
}

function ewmaUpdate(state: HdrState, value: bigint): void {
  const ewma = state.ewma;
  if (!ewma) return;
  const v = Number(value);
  const { alpha, threshold } = ewma;
  if (state.hdrTotalCount === 1n) {
    ewma.mean = v;
    ewma.variance = 0;
    ewma.errorRate = v > threshold ? alpha : 0;
    return;
  }
  const diff = v - ewma.mean;
  const incr = alpha * diff;
  ewma.mean += incr;
  ewma.variance = (1 - alpha) * (ewma.variance + diff * incr);
  ewma.errorRate = (1 - alpha) * ewma.errorRate + alpha * (v > threshold ? 1 : 0);
}

function recomputeHdrBounds(state: HdrState): void {
  let total = 0n;
  let minVal = INT64_MAX;
  let maxVal = 0n;
  for (let i = 0; i < state.countsLen; i++) {
    const c = state.counts[i]!;
    if (c === 0n) continue;
    total += c;
    const { lowest, size } = hdrRangeAtIndex(state, i);
    if (lowest < minVal) minVal = lowest;
    const high = lowest + size - 1n;
    if (high > maxVal) maxVal = high;
  }
  state.hdrTotalCount = total;
  state.minValue = total === 0n ? INT64_MAX : minVal;
  state.maxValue = total === 0n ? 0n : maxVal;
}

function hdrResetState(state: HdrState, incrementResetCount: boolean): void {
  state.counts.fill(0n);
  state.hdrTotalCount = 0n;
  state.exceeds = 0n;
  state.minValue = INT64_MAX;
  state.maxValue = 0n;
  state.lastDeltaNs = undefined;
  if (state.ewma) {
    state.ewma.mean = 0;
    state.ewma.variance = 0;
    state.ewma.errorRate = 0;
  }
  if (incrementResetCount) state.resetCount++;
  bumpHdrVersion(state);
}

function hdrBuildQrdeSnapshot(state: HdrState): QrdePreparedSnapshot {
  const buckets: QrdeBucket[] = [];
  let cum = 0n;
  for (let i = 0; i < state.countsLen; i++) {
    const c = state.counts[i]!;
    if (c === 0n) continue;
    cum += c;
    const { lowest, size } = hdrRangeAtIndex(state, i);
    const low = Number(lowest);
    const high = Number(lowest + size);
    const point = size > 1n ? Number(lowest + (size >> 1n)) : low;
    buckets.push({ low, high, point, count: c, cumEnd: cum });
  }
  return { totalCount: cum, buckets, version: state.version };
}

function hdrSkewness(state: HdrState): number {
  if (state.hdrTotalCount < 3n) return 0;
  const mean = hdrMean(state);
  const stddev = hdrStddev(state);
  if (!Number.isFinite(stddev) || stddev === 0) return 0;
  let total = 0;
  for (let i = 0; i < state.countsLen; i++) {
    const c = state.counts[i]!;
    if (c === 0n) continue;
    const { lowest, size } = hdrRangeAtIndex(state, i);
    const z = (Number(lowest + (size >> 1n)) - mean) / stddev;
    total += z * z * z * Number(c);
  }
  return total / Number(state.hdrTotalCount);
}

function hdrKurtosis(state: HdrState): number {
  if (state.hdrTotalCount < 4n) return 0;
  const mean = hdrMean(state);
  const stddev = hdrStddev(state);
  if (!Number.isFinite(stddev) || stddev === 0) return 0;
  let total = 0;
  for (let i = 0; i < state.countsLen; i++) {
    const c = state.counts[i]!;
    if (c === 0n) continue;
    const { lowest, size } = hdrRangeAtIndex(state, i);
    const z = (Number(lowest + (size >> 1n)) - mean) / stddev;
    const z2 = z * z;
    total += z2 * z2 * Number(c);
  }
  return total / Number(state.hdrTotalCount) - 3;
}

function hdrKsTest(a: HdrState, b: HdrState): number {
  if (a.hdrTotalCount === 0n || b.hdrTotalCount === 0n) return 0;
  const na = Number(a.hdrTotalCount);
  const nb = Number(b.hdrTotalCount);
  let ia = 0;
  let ib = 0;
  let cumA = 0;
  let cumB = 0;
  let maxDiff = 0;
  const nextNonZero = (state: HdrState, start: number): number => {
    let i = start;
    while (i < state.countsLen && state.counts[i] === 0n) i++;
    return i;
  };
  ia = nextNonZero(a, 0);
  ib = nextNonZero(b, 0);
  while (ia < a.countsLen || ib < b.countsLen) {
    const valA = ia < a.countsLen ? hdrRangeAtIndex(a, ia).lowest : null;
    const valB = ib < b.countsLen ? hdrRangeAtIndex(b, ib).lowest : null;
    if (valA !== null && (valB === null || valA <= valB)) {
      cumA += Number(a.counts[ia]!);
      ia = nextNonZero(a, ia + 1);
    }
    if (valB !== null && (valA === null || valB <= valA)) {
      cumB += Number(b.counts[ib]!);
      ib = nextNonZero(b, ib + 1);
    }
    const diff = Math.abs(cumA / na - cumB / nb);
    if (diff > maxDiff) maxDiff = diff;
  }
  return maxDiff;
}

function hdrCountsIndex(state: HdrState, value: bigint): number {
  const singleBucketLimit = BigInt(state.subBucketCount) << BigInt(state.unitMagnitude);
  const bucketIndex =
    value < singleBucketLimit
      ? 0
      : bitLength(value) - state.unitMagnitude - state.subBucketHalfCountMagnitude - 1;
  const subBucketIndex = Number(value >> BigInt(bucketIndex + state.unitMagnitude));
  return (
    ((bucketIndex + 1) << state.subBucketHalfCountMagnitude) +
    subBucketIndex -
    state.subBucketHalfCount
  );
}

function hdrRangeAtIndex(state: HdrState, index: number): { lowest: bigint; size: bigint } {
  let bucketIdx: number;
  let subBucketIdx: number;
  if (index < state.subBucketCount) {
    bucketIdx = 0;
    subBucketIdx = index;
  } else {
    bucketIdx = (index >> state.subBucketHalfCountMagnitude) - 1;
    subBucketIdx = (index & (state.subBucketHalfCount - 1)) + state.subBucketHalfCount;
  }
  const shift = BigInt(bucketIdx + state.unitMagnitude);
  return {
    lowest: BigInt(subBucketIdx) << shift,
    size: 1n << shift,
  };
}

function hdrLowestEquivalent(state: HdrState, value: bigint): bigint {
  return hdrRangeAtIndex(state, hdrCountsIndex(state, value)).lowest;
}

function hdrHighestEquivalent(state: HdrState, value: bigint): bigint {
  const { lowest, size } = hdrRangeAtIndex(state, hdrCountsIndex(state, value));
  return lowest + size - 1n;
}

function hdrRecordValues(state: HdrState, value: bigint, count: bigint): boolean {
  if (value < 0n || value > state.highestTrackable || value > INT64_MAX) return false;
  if (count <= 0n || state.hdrTotalCount > INT64_MAX - count) return false;
  const index = hdrCountsIndex(state, value);
  if (index < 0 || index >= state.countsLen) return false;
  state.counts[index] += count;
  state.hdrTotalCount += count;
  if (value < state.minValue) state.minValue = value;
  if (value > state.maxValue) state.maxValue = value;
  bumpHdrVersion(state);
  return true;
}

function hdrMean(state: HdrState): number {
  if (state.hdrTotalCount === 0n) return Number.NaN;
  let total = 0;
  for (let i = 0; i < state.countsLen; i++) {
    const c = state.counts[i];
    if (c === 0n) continue;
    const { lowest, size } = hdrRangeAtIndex(state, i);
    const median = lowest + (size >> 1n);
    total += Number(c) * Number(median);
  }
  return total / Number(state.hdrTotalCount);
}

function hdrStddev(state: HdrState): number {
  if (state.hdrTotalCount === 0n) return Number.NaN;
  const mean = hdrMean(state);
  let geometricDevTotal = 0;
  for (let i = 0; i < state.countsLen; i++) {
    const c = state.counts[i];
    if (c === 0n) continue;
    const { lowest, size } = hdrRangeAtIndex(state, i);
    const dev = Number(lowest + (size >> 1n)) - mean;
    geometricDevTotal += dev * dev * Number(c);
  }
  return Math.sqrt(geometricDevTotal / Number(state.hdrTotalCount));
}

function hdrValueAtPercentile(state: HdrState, percentile: number): bigint {
  if (state.hdrTotalCount === 0n) return 0n;
  let target = BigInt(
    Math.max(1, Math.floor((percentile / 100) * Number(state.hdrTotalCount) + 0.5)),
  );
  if (target > state.hdrTotalCount) target = state.hdrTotalCount;
  let cumulative = 0n;
  for (let i = 0; i < state.countsLen; i++) {
    const c = state.counts[i];
    if (c === 0n) continue;
    cumulative += c;
    if (cumulative >= target) {
      const { lowest, size } = hdrRangeAtIndex(state, i);
      return lowest + size - 1n;
    }
  }
  return 0n;
}

function hdrFillPercentiles<V extends number | bigint>(
  state: HdrState,
  map: Map<number, V>,
  convert: (value: bigint) => V,
): void {
  map.clear();
  if (state.hdrTotalCount === 0n) {
    map.set(100, convert(0n));
    return;
  }
  const nonZero: { index: number; count: bigint }[] = [];
  for (let i = 0; i < state.countsLen; i++) {
    const c = state.counts[i];
    if (c > 0n) nonZero.push({ index: i, count: c });
  }
  if (nonZero.length === 0) {
    map.set(100, convert(0n));
    return;
  }
  let cursor = 0;
  let cumulative = nonZero[0].count;
  let percentileToIterateTo = 0;
  const total = Number(state.hdrTotalCount);

  for (;;) {
    const required =
      percentileToIterateTo >= 100
        ? state.hdrTotalCount
        : BigInt(Math.max(1, Math.ceil((percentileToIterateTo / 100) * total)));
    while (cumulative < required && cursor + 1 < nonZero.length) {
      cursor++;
      cumulative += nonZero[cursor].count;
    }
    const bucketLowest = hdrRangeAtIndex(state, nonZero[cursor].index).lowest;
    const key = Math.min(percentileToIterateTo, 100);
    map.set(key, convert(bucketLowest));
    if (cumulative >= state.hdrTotalCount) {
      if (key < 100) map.set(100, convert(bucketLowest));
      break;
    }
    const halfDistance = 2 ** (Math.floor(Math.log2(100 / (100 - percentileToIterateTo))) + 1);
    percentileToIterateTo += 100 / halfDistance;
  }
}

function buildPerfConstants(): Record<string, number> {
  const entries: [string, number][] = [
    ['NODE_PERFORMANCE_GC_MAJOR', 4],
    ['NODE_PERFORMANCE_GC_MINOR', 1],
    ['NODE_PERFORMANCE_GC_INCREMENTAL', 8],
    ['NODE_PERFORMANCE_GC_WEAKCB', 16],
    ['NODE_PERFORMANCE_GC_FLAGS_NO', 0],
    ['NODE_PERFORMANCE_GC_FLAGS_CONSTRUCT_RETAINED', 2],
    ['NODE_PERFORMANCE_GC_FLAGS_FORCED', 4],
    ['NODE_PERFORMANCE_GC_FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING', 8],
    ['NODE_PERFORMANCE_GC_FLAGS_ALL_AVAILABLE_GARBAGE', 16],
    ['NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY', 32],
    ['NODE_PERFORMANCE_GC_FLAGS_SCHEDULE_IDLE', 64],
  ];
  // Node's perf_hooks.constants inherits from a null-prototype object and defines numeric flags.
  const target = Object.create(Object.create(null)) as Record<string, number>;
  for (const [key, value] of entries) {
    Object.defineProperty(target, key, {
      value,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }
  return target;
}

interface HistogramSlot {
  hdr: HdrState;
  recordable: boolean;
  numberMap: Map<number, number>;
  bigintMap: Map<number, bigint>;
}

const kHistogramToken = Symbol('kHistogramToken');
const histogramStates = new WeakMap<object, HistogramSlot>();

function wrapHistogramSlot(hdr: HdrState, recordable: boolean): Histogram {
  const instance = recordable
    ? new RecordableHistogram(kHistogramToken)
    : new Histogram(kHistogramToken);
  histogramStates.set(instance, {
    hdr,
    recordable,
    numberMap: new Map(),
    bigintMap: new Map(),
  });
  return instance;
}

registerCustomCloneHook((value) => {
  if (typeof value !== 'object' || value === null) return undefined;
  const slot = histogramStates.get(value);
  if (!slot) return undefined;
  return {
    sizeBytes: Math.max(64, slot.hdr.counts.byteLength),
    clone: () => wrapHistogramSlot(slot.hdr, slot.recordable),
  };
});

function parseHistogramValue(val: unknown, name = 'val'): bigint {
  if (typeof val === 'bigint') {
    if (val < 1n || val > INT64_MAX) {
      throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', 'value is out of range');
    }
    return val;
  }
  validateInteger(val, name, 1, Number.MAX_SAFE_INTEGER);
  return BigInt(val as number);
}

function parseHistogramBounds(options: Record<string, unknown>): {
  lowest: bigint;
  highest: bigint;
  figures: number;
} {
  const { lowest = 1, highest = Number.MAX_SAFE_INTEGER, figures = 3 } = options;

  let lowestBig: bigint;
  if (typeof lowest === 'bigint') {
    if (lowest < 1n || lowest > INT64_MAX)
      throw outOfRange('options.lowest', `>= 1n && <= ${INT64_MAX}n`, lowest);
    lowestBig = lowest;
  } else {
    validateInteger(lowest, 'options.lowest', 1, Number.MAX_SAFE_INTEGER);
    lowestBig = BigInt(lowest as number);
  }

  let highestBig: bigint;
  if (typeof highest === 'bigint') {
    if (highest < 1n || highest > INT64_MAX)
      throw outOfRange('options.highest', `>= 1n && <= ${INT64_MAX}n`, highest);
    highestBig = highest;
  } else {
    validateInteger(highest, 'options.highest', 1, Number.MAX_SAFE_INTEGER);
    highestBig = BigInt(highest as number);
  }
  const minHighest = 2n * lowestBig;
  if (highestBig < minHighest)
    throw outOfRange('options.highest', `>= 2 * options.lowest (${minHighest}n)`, highest);

  validateInteger(figures, 'options.figures', 1, 5);
  return { lowest: lowestBig, highest: highestBig, figures: figures as number };
}

function requireHistogram(self: unknown) {
  const slot = typeof self === 'object' && self !== null ? histogramStates.get(self) : undefined;
  if (!slot) throw typeError('ERR_INVALID_THIS', 'Value of "this" must be of type Histogram');
  return slot;
}

function requireRecordableHistogram(self: unknown) {
  const slot = typeof self === 'object' && self !== null ? histogramStates.get(self) : undefined;
  if (!slot || !slot.recordable)
    throw typeError('ERR_INVALID_THIS', 'Value of "this" must be of type RecordableHistogram');
  return slot;
}

class Histogram {
  constructor(token?: unknown) {
    if (token !== kHistogramToken)
      throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
  }

  get count(): number {
    return Number(requireHistogram(this).hdr.hdrTotalCount);
  }

  get countBigInt(): bigint {
    return requireHistogram(this).hdr.hdrTotalCount;
  }

  get min(): number {
    const { hdr } = requireHistogram(this);
    return hdr.hdrTotalCount === 0n
      ? Number(INT64_MAX)
      : Number(hdrLowestEquivalent(hdr, hdr.minValue));
  }

  get minBigInt(): bigint {
    const { hdr } = requireHistogram(this);
    return hdr.hdrTotalCount === 0n ? INT64_MAX : hdrLowestEquivalent(hdr, hdr.minValue);
  }

  get max(): number {
    const { hdr } = requireHistogram(this);
    return hdr.hdrTotalCount === 0n ? 0 : Number(hdrHighestEquivalent(hdr, hdr.maxValue));
  }

  get maxBigInt(): bigint {
    const { hdr } = requireHistogram(this);
    return hdr.hdrTotalCount === 0n ? 0n : hdrHighestEquivalent(hdr, hdr.maxValue);
  }

  get mean(): number {
    return hdrMean(requireHistogram(this).hdr);
  }

  get exceeds(): number {
    return Number(requireHistogram(this).hdr.exceeds);
  }

  get exceedsBigInt(): bigint {
    return requireHistogram(this).hdr.exceeds;
  }

  get stddev(): number {
    return hdrStddev(requireHistogram(this).hdr);
  }

  get skewness(): number {
    return hdrSkewness(requireHistogram(this).hdr);
  }

  get kurtosis(): number {
    return hdrKurtosis(requireHistogram(this).hdr);
  }

  get ewmaMean(): number {
    return requireHistogram(this).hdr.ewma?.mean ?? 0;
  }

  get ewmaStddev(): number {
    const ewma = requireHistogram(this).hdr.ewma;
    return ewma ? Math.sqrt(Math.max(0, ewma.variance)) : 0;
  }

  get ewmaErrorRate(): number {
    return requireHistogram(this).hdr.ewma?.errorRate ?? 0;
  }

  burnRate(budget?: unknown): number {
    const { hdr } = requireHistogram(this);
    if (budget !== undefined) validateNumber(budget, 'budget');
    const target = typeof budget === 'number' ? budget : 0;
    if (target <= 0 || !hdr.ewma) return 0;
    return hdr.ewma.errorRate / target;
  }

  get resetCount(): number {
    return requireHistogram(this).hdr.resetCount;
  }

  percentile(percentile: unknown): number {
    const { hdr } = requireHistogram(this);
    validateNumber(percentile, 'percentile');
    const p = percentile as number;
    if (Number.isNaN(p) || p <= 0 || p > 100) throw outOfRange('percentile', '> 0 && <= 100', p);
    return Number(hdrValueAtPercentile(hdr, p));
  }

  percentileBigInt(percentile: unknown): bigint {
    const { hdr } = requireHistogram(this);
    validateNumber(percentile, 'percentile');
    const p = percentile as number;
    if (Number.isNaN(p) || p <= 0 || p > 100) throw outOfRange('percentile', '> 0 && <= 100', p);
    return hdrValueAtPercentile(hdr, p);
  }

  get percentiles(): Map<number, number> {
    const slot = requireHistogram(this);
    hdrFillPercentiles(slot.hdr, slot.numberMap, (value) => Number(value));
    return slot.numberMap;
  }

  get percentilesBigInt(): Map<number, bigint> {
    const slot = requireHistogram(this);
    hdrFillPercentiles(slot.hdr, slot.bigintMap, (value) => value);
    return slot.bigintMap;
  }

  export(): Uint8Array {
    const { hdr } = requireHistogram(this);
    return encodeHistogramCbor({
      lowest: hdr.lowestTrackable,
      highest: hdr.highestTrackable,
      figures: hdr.figures,
      totalCount: hdr.hdrTotalCount,
      rawMinValue: hdr.minValue,
      rawMaxValue: hdr.maxValue,
      normalizingIndexOffset: hdr.normalizingIndexOffset,
      conversionRatio: hdr.conversionRatio,
      countsLen: hdr.countsLen,
      counts: hdr.counts,
      ewma: hdr.ewma,
    });
  }

  snapshot(): Histogram {
    const { hdr } = requireHistogram(this);
    return wrapHistogramSlot(cloneHdrState(hdr, true), false);
  }

  diff(other: unknown): Histogram {
    const current = requireHistogram(this).hdr;
    const prevSlot =
      typeof other === 'object' && other !== null ? histogramStates.get(other) : undefined;
    if (!prevSlot) throw invalidArgType('other', 'Histogram', other);
    const previous = prevSlot.hdr;
    if (current.resetCount !== previous.resetCount) {
      throw nodeError(
        Error,
        'ERR_INVALID_STATE',
        'Cannot diff histograms after reset() or subtract()',
      );
    }
    if (
      current.lowestTrackable !== previous.lowestTrackable ||
      current.highestTrackable !== previous.highestTrackable ||
      current.figures !== previous.figures ||
      current.normalizingIndexOffset !== previous.normalizingIndexOffset ||
      current.countsLen !== previous.countsLen ||
      current.conversionRatio !== previous.conversionRatio
    ) {
      throw nodeError(
        RangeError,
        'ERR_INVALID_ARG_VALUE',
        'Histograms must have matching configurations to compute diff()',
      );
    }
    if (current.exceeds < previous.exceeds) {
      throw nodeError(
        RangeError,
        'ERR_INVALID_ARG_VALUE',
        'Previous histogram exceeds count is greater than current histogram',
      );
    }
    const delta = createHdrState(
      current.lowestTrackable,
      current.highestTrackable,
      current.figures,
    );
    delta.normalizingIndexOffset = current.normalizingIndexOffset;
    delta.conversionRatio = current.conversionRatio;
    delta.exceeds = current.exceeds - previous.exceeds;
    for (let i = 0; i < current.countsLen; i++) {
      const diffCount = current.counts[i]! - previous.counts[i]!;
      if (diffCount < 0n) {
        throw nodeError(
          RangeError,
          'ERR_INVALID_ARG_VALUE',
          'Previous histogram has counts greater than current histogram',
        );
      }
      delta.counts[i] = diffCount;
    }
    recomputeHdrBounds(delta);
    return wrapHistogramSlot(delta, false);
  }

  ksTest(other: unknown): number {
    const a = requireHistogram(this).hdr;
    const otherSlot =
      typeof other === 'object' && other !== null ? histogramStates.get(other) : undefined;
    if (!otherSlot) throw invalidArgType('other', 'Histogram', other);
    return hdrKsTest(a, otherSlot.hdr);
  }

  qrde(options?: unknown): Promise<ReturnType<typeof computeQrde>> {
    const { hdr } = requireHistogram(this);
    const parsed = validateQrdeOptions(options);
    let prepared: QrdePreparedSnapshot;
    if (parsed.cache && hdr.qrdeCache && hdr.qrdeCache.version === hdr.version) {
      prepared = hdr.qrdeCache;
    } else {
      prepared = hdrBuildQrdeSnapshot(hdr);
      if (parsed.cache) hdr.qrdeCache = prepared;
    }
    return Promise.resolve().then(() => computeQrde(prepared, parsed));
  }

  reset(): void {
    hdrResetState(requireHistogram(this).hdr, true);
  }

  toJSON() {
    return {
      count: this.count,
      min: this.min,
      max: this.max,
      mean: this.mean,
      exceeds: this.exceeds,
      stddev: this.stddev,
      percentiles: Object.fromEntries(this.percentiles.entries()),
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')](
    depth: number | null,
    opts: Record<string, unknown>,
    inspect: (val: unknown, options?: unknown) => string,
  ): string {
    const name = this.constructor?.name || 'Histogram';
    if (typeof depth === 'number' && depth < 0) return `[${name}]`;
    const slot = histogramStates.get(this);
    if (!slot) return `[${name}]`;
    const summary = {
      min: this.min,
      max: this.max,
      mean: this.mean,
      exceeds: this.exceeds,
      stddev: this.stddev,
      skewness: this.skewness,
      kurtosis: this.kurtosis,
      count: this.count,
      percentiles: this.percentiles,
    };
    return `Histogram ${inspect(summary, opts)}`;
  }
}

class RecordableHistogram extends Histogram {
  constructor(token?: unknown) {
    if (token !== kHistogramToken)
      throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
    super(token);
  }

  record(val: unknown): void {
    const { hdr } = requireRecordableHistogram(this);
    const amount = parseHistogramValue(val, 'val');
    if (hdrRecordValues(hdr, amount, 1n)) {
      ewmaUpdate(hdr, amount);
    } else {
      hdr.exceeds += 1n;
      bumpHdrVersion(hdr);
    }
  }

  recordCorrected(val: unknown, expectedInterval: unknown): void {
    const { hdr } = requireRecordableHistogram(this);
    const amount = parseHistogramValue(val, 'val');
    const interval = parseHistogramValue(expectedInterval, 'expectedInterval');
    if (hdrRecordValues(hdr, amount, 1n)) {
      ewmaUpdate(hdr, amount);
    } else {
      hdr.exceeds += 1n;
      bumpHdrVersion(hdr);
    }
    if (amount > interval) {
      for (let missing = amount - interval; missing >= interval; missing -= interval) {
        if (hdrRecordValues(hdr, missing, 1n)) {
          ewmaUpdate(hdr, missing);
        } else {
          hdr.exceeds += 1n;
          bumpHdrVersion(hdr);
        }
      }
    }
  }

  recordDelta(): void {
    const { hdr } = requireRecordableHistogram(this);
    const nowNs = BigInt(Math.round(globalThis.performance.now() * 1e6));
    const prev = hdr.lastDeltaNs;
    hdr.lastDeltaNs = nowNs;
    if (prev === undefined) return;
    const rawDelta = nowNs - prev;
    // Browser performance.now() is coarsened; clamp consecutive samples to >= 1 ns.
    const delta = rawDelta >= 1n ? rawDelta : 1n;
    if (hdrRecordValues(hdr, delta, 1n)) {
      ewmaUpdate(hdr, delta);
    } else {
      hdr.exceeds += 1n;
      bumpHdrVersion(hdr);
    }
  }

  add(other: unknown): void {
    const dest = requireRecordableHistogram(this);
    const src =
      typeof other === 'object' && other !== null ? histogramStates.get(other) : undefined;
    if (!src || !src.recordable) throw invalidArgType('other', 'RecordableHistogram', other);
    for (let i = 0; i < src.hdr.countsLen; i++) {
      const c = src.hdr.counts[i]!;
      if (c === 0n) continue;
      const { lowest } = hdrRangeAtIndex(src.hdr, i);
      // Dropped unrepresentable buckets are neither counted nor exceeded in Node.
      hdrRecordValues(dest.hdr, lowest, c);
    }
    dest.hdr.exceeds += src.hdr.exceeds;
    bumpHdrVersion(dest.hdr);
  }

  subtract(other: unknown): void {
    const dest = requireRecordableHistogram(this);
    const src =
      typeof other === 'object' && other !== null ? histogramStates.get(other) : undefined;
    if (!src) throw invalidArgType('other', 'Histogram', other);
    dest.hdr.resetCount++;
    for (let i = 0; i < src.hdr.countsLen; i++) {
      const c = src.hdr.counts[i]!;
      if (c === 0n) continue;
      const { lowest } = hdrRangeAtIndex(src.hdr, i);
      if (lowest > dest.hdr.highestTrackable || lowest > INT64_MAX) continue;
      const idx = hdrCountsIndex(dest.hdr, lowest);
      if (idx < 0 || idx >= dest.hdr.countsLen) continue;
      const cur = dest.hdr.counts[idx]!;
      dest.hdr.counts[idx] = cur > c ? cur - c : 0n;
    }
    dest.hdr.exceeds = dest.hdr.exceeds > src.hdr.exceeds ? dest.hdr.exceeds - src.hdr.exceeds : 0n;
    recomputeHdrBounds(dest.hdr);
    bumpHdrVersion(dest.hdr);
  }
}

export function createHistogram(options: unknown = {}): RecordableHistogram {
  validateObject(options, 'options');
  const { lowest, highest, figures } = parseHistogramBounds(options);
  let ewma: EwmaState | undefined;
  const rawHalfLife = options.halfLife;
  const rawThreshold = options.threshold;
  if (rawHalfLife !== undefined) {
    validateNumber(rawHalfLife, 'options.halfLife');
    const halfLife = rawHalfLife as number;
    if (!Number.isFinite(halfLife) || halfLife <= 0) {
      throw outOfRange('options.halfLife', '> 0', halfLife);
    }
    let threshold = 0;
    if (rawThreshold !== undefined) {
      validateNumber(rawThreshold, 'options.threshold');
      threshold = rawThreshold as number;
    }
    ewma = {
      alpha: 1 - Math.exp(-Math.LN2 / halfLife),
      mean: 0,
      variance: 0,
      errorRate: 0,
      threshold,
    };
  }
  return wrapHistogramSlot(
    createHdrState(lowest, highest, figures, ewma),
    true,
  ) as RecordableHistogram;
}

export function importHistogram(data: unknown): RecordableHistogram {
  const decoded = decodeHistogramCbor(data);
  const hdr = createHdrState(decoded.lowest, decoded.highest, decoded.figures, decoded.ewma);
  if (decoded.countsLen !== hdr.countsLen) {
    throw nodeError(
      RangeError,
      'ERR_INVALID_ARG_VALUE',
      'Invalid serialized histogram: countsLen does not match layout',
    );
  }
  hdr.normalizingIndexOffset = decoded.normalizingIndexOffset;
  hdr.conversionRatio = decoded.conversionRatio;
  for (const entry of decoded.sparseCounts) {
    hdr.counts[entry.index] = entry.count;
  }
  recomputeHdrBounds(hdr);
  if (decoded.hasRawMin) hdr.minValue = decoded.rawMinValue;
  if (decoded.hasRawMax) hdr.maxValue = decoded.rawMaxValue;
  return wrapHistogramSlot(hdr, true) as RecordableHistogram;
}

const kSlidingWindowState = new WeakMap<
  object,
  {
    chunks: HdrState[];
    head: number;
    recordsPerChunk: number | undefined;
    currentRecords: number;
    lowest: bigint;
    highest: bigint;
    figures: number;
    timer: unknown;
  }
>();

function requireSlidingWindow(self: unknown) {
  const state =
    typeof self === 'object' && self !== null ? kSlidingWindowState.get(self) : undefined;
  if (!state) {
    throw typeError('ERR_INVALID_THIS', 'Value of "this" must be of type SlidingWindowHistogram');
  }
  return state;
}

class SlidingWindowHistogram {
  constructor(token?: unknown) {
    if (token !== kHistogramToken)
      throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
  }

  record(val: unknown): void {
    const state = requireSlidingWindow(this);
    const amount = parseHistogramValue(val, 'val');
    if (state.recordsPerChunk !== undefined) {
      if (state.currentRecords >= state.recordsPerChunk) {
        state.head = (state.head + 1) % state.chunks.length;
        hdrResetState(state.chunks[state.head]!, false);
        state.currentRecords = 0;
      }
      state.currentRecords++;
    }
    const current = state.chunks[state.head]!;
    if (!hdrRecordValues(current, amount, 1n)) {
      current.exceeds += 1n;
      bumpHdrVersion(current);
    }
  }

  snapshot(): Histogram {
    const state = requireSlidingWindow(this);
    const merged = createHdrState(state.lowest, state.highest, state.figures);
    for (const chunk of state.chunks) {
      for (let i = 0; i < chunk.countsLen; i++) {
        const c = chunk.counts[i]!;
        if (c !== 0n) merged.counts[i] += c;
      }
      merged.exceeds += chunk.exceeds;
    }
    recomputeHdrBounds(merged);
    return wrapHistogramSlot(merged, false);
  }

  reset(): void {
    const state = requireSlidingWindow(this);
    for (const chunk of state.chunks) hdrResetState(chunk, false);
    state.head = 0;
    state.currentRecords = 0;
  }
}

Object.defineProperty(SlidingWindowHistogram, 'name', {
  value: 'SlidingWindowHistogram',
  configurable: true,
});

const kNodeEntryFields = new WeakMap<
  object,
  { name: string; entryType: string; startTime: number; duration: number; detail: unknown }
>();

function requireNodeEntry(self: unknown, typeName: string) {
  const fields = typeof self === 'object' && self !== null ? kNodeEntryFields.get(self) : undefined;
  if (!fields) throw typeError('ERR_INVALID_THIS', `Value of "this" must be of type ${typeName}`);
  return fields;
}

// Non-constructible subclass prototype carrier linked to globalThis.PerformanceEntry below.
const PerformanceNodeEntry = function PerformanceNodeEntry() {
  throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
} as unknown as { new (): PerformanceEntry; prototype: Record<string | symbol, unknown> };
Object.defineProperty(PerformanceNodeEntry, 'name', {
  value: 'PerformanceNodeEntry',
  configurable: true,
});
Object.defineProperty(Histogram, 'name', { value: 'Histogram', configurable: true });
Object.defineProperty(RecordableHistogram, 'name', {
  value: 'RecordableHistogram',
  configurable: true,
});
Object.setPrototypeOf(PerformanceNodeEntry.prototype, globalThis.PerformanceEntry.prototype);
Object.setPrototypeOf(PerformanceNodeEntry, globalThis.PerformanceEntry);
Object.defineProperties(PerformanceNodeEntry.prototype, {
  [Symbol.toStringTag]: { value: undefined, configurable: true },
  name: {
    enumerable: true,
    configurable: true,
    get() {
      return requireNodeEntry(this, 'PerformanceEntry').name;
    },
  },
  entryType: {
    enumerable: true,
    configurable: true,
    get() {
      return requireNodeEntry(this, 'PerformanceEntry').entryType;
    },
  },
  startTime: {
    enumerable: true,
    configurable: true,
    get() {
      return requireNodeEntry(this, 'PerformanceEntry').startTime;
    },
  },
  duration: {
    enumerable: true,
    configurable: true,
    get() {
      return requireNodeEntry(this, 'PerformanceEntry').duration;
    },
  },
  detail: {
    enumerable: false,
    configurable: true,
    get() {
      return requireNodeEntry(this, 'NodePerformanceEntry').detail;
    },
  },
  toJSON: {
    enumerable: true,
    writable: true,
    configurable: true,
    value: function toJSON(this: unknown) {
      const fields = requireNodeEntry(this, 'PerformanceEntry');
      return {
        name: fields.name,
        entryType: fields.entryType,
        startTime: fields.startTime,
        duration: fields.duration,
        detail: fields.detail,
      };
    },
  },
});

function createPerformanceNodeEntry(
  name: string,
  entryType: string,
  startTime: number,
  duration: number,
  detail: unknown[],
): PerformanceEntry {
  // Inherits from globalThis.PerformanceEntry.prototype without invoking the illegal native constructor.
  const entry = Object.create(PerformanceNodeEntry.prototype) as PerformanceEntry &
    Record<number, unknown>;
  kNodeEntryFields.set(entry, { name, entryType, startTime, duration, detail });
  for (let i = 0; i < detail.length; i++) {
    entry[i] = detail[i];
  }
  return entry;
}

export interface PerfHooksRuntimeDeps {
  hrtimeNs?: () => bigint;
  clearImmediate?: (timer: unknown) => void;
  setInterval?: (fn: (...args: unknown[]) => void, delay?: unknown, ...args: unknown[]) => unknown;
  clearInterval?: (timer: unknown) => void;
  getLoopExit?: () => number;
  getLoopStart?: () => number;
  getIdleTime?: () => number;
  getUvMetricsInfo?: () => { loopCount: number; events: number; eventsWaiting: number };
  bootNow?: number;
}

const PerformanceNodeTiming = function PerformanceNodeTiming() {
  throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
} as unknown as { new (): PerformanceEntry; prototype: Record<string | symbol, unknown> };
Object.defineProperty(PerformanceNodeTiming, 'name', {
  value: 'PerformanceNodeTiming',
  configurable: true,
});
Object.setPrototypeOf(PerformanceNodeTiming.prototype, globalThis.PerformanceEntry.prototype);
Object.setPrototypeOf(PerformanceNodeTiming, globalThis.PerformanceEntry);
Object.defineProperties(PerformanceNodeTiming.prototype, {
  [Symbol.toStringTag]: { value: 'PerformanceNodeTiming', configurable: true },
  toJSON: {
    enumerable: false,
    writable: true,
    configurable: true,
    value: function toJSON(this: Record<string, unknown>) {
      return {
        name: this.name,
        entryType: this.entryType,
        startTime: this.startTime,
        duration: this.duration,
        nodeStart: this.nodeStart,
        v8Start: this.v8Start,
        bootstrapComplete: this.bootstrapComplete,
        environment: this.environment,
        loopStart: this.loopStart,
        loopExit: this.loopExit,
        idleTime: this.idleTime,
      };
    },
  },
});

interface EluSnapshot {
  idle: number;
  active: number;
  utilization: number;
}

function isEluObject(val: unknown): val is { idle: number; active: number } {
  return record(val) && typeof val.idle === 'number' && typeof val.active === 'number';
}

/**
 * perf_hooks' PerformanceObserver, timerify, constants, createHistogram,
 * monitorEventLoopDelay, eventLoopUtilization, nodeTiming, and markResourceTiming,
 * after Node's lib/perf_hooks.js, lib/internal/perf/observe.js,
 * lib/internal/perf/timerify.js, and lib/internal/histogram.js.
 */
const NativePerformanceEntry = globalThis.PerformanceEntry;
const NodePerformanceEntry = function PerformanceEntry() {
  throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
} as unknown as {
  new (): PerformanceEntry;
  prototype: Record<string | symbol, unknown>;
};
Object.defineProperty(NodePerformanceEntry, 'name', {
  value: 'PerformanceEntry',
  configurable: true,
});
Object.defineProperty(NodePerformanceEntry, 'prototype', {
  value: NativePerformanceEntry.prototype,
  writable: false,
  enumerable: false,
  configurable: false,
});
Object.setPrototypeOf(NodePerformanceEntry, NativePerformanceEntry);
Object.defineProperty(NodePerformanceEntry, Symbol.hasInstance, {
  configurable: true,
  value(instance: unknown): boolean {
    return (
      typeof instance === 'object' &&
      instance !== null &&
      Object.prototype.isPrototypeOf.call(NativePerformanceEntry.prototype, instance)
    );
  },
});

const kResourceTimingFields = new WeakMap<object, Record<string, unknown>>();
const RESOURCE_TIMING_ATTRS = [
  'name',
  'entryType',
  'startTime',
  'duration',
  'initiatorType',
  'workerStart',
  'redirectStart',
  'redirectEnd',
  'fetchStart',
  'domainLookupStart',
  'domainLookupEnd',
  'connectStart',
  'connectEnd',
  'secureConnectionStart',
  'nextHopProtocol',
  'requestStart',
  'finalResponseHeadersStart',
  'firstInterimResponseStart',
  'responseStart',
  'responseEnd',
  'encodedBodySize',
  'decodedBodySize',
  'transferSize',
  'deliveryType',
  'responseStatus',
  'renderBlockingStatus',
  'contentType',
  'contentEncoding',
] as const;

const RESOURCE_TIMING_INSPECT_ORDER = [
  'name',
  'entryType',
  'startTime',
  'duration',
  'initiatorType',
  'nextHopProtocol',
  'workerStart',
  'redirectStart',
  'redirectEnd',
  'fetchStart',
  'domainLookupStart',
  'domainLookupEnd',
  'connectStart',
  'connectEnd',
  'secureConnectionStart',
  'requestStart',
  'finalResponseHeadersStart',
  'firstInterimResponseStart',
  'responseStart',
  'responseEnd',
  'transferSize',
  'encodedBodySize',
  'decodedBodySize',
  'deliveryType',
  'responseStatus',
  'renderBlockingStatus',
  'contentType',
  'contentEncoding',
] as const;

function requireResourceTiming(self: unknown): Record<string, unknown> {
  const fields =
    typeof self === 'object' && self !== null ? kResourceTimingFields.get(self) : undefined;
  if (!fields) {
    throw typeError(
      'ERR_INVALID_THIS',
      'Value of "this" must be of type PerformanceResourceTiming',
    );
  }
  return fields;
}

const NodePerformanceResourceTiming = function PerformanceResourceTiming() {
  throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
} as unknown as {
  new (): PerformanceResourceTiming;
  prototype: Record<string | symbol, unknown>;
};
Object.defineProperty(NodePerformanceResourceTiming, 'name', {
  value: 'PerformanceResourceTiming',
  configurable: true,
});
if (typeof globalThis.PerformanceResourceTiming === 'function') {
  Object.setPrototypeOf(
    NodePerformanceResourceTiming.prototype,
    globalThis.PerformanceResourceTiming.prototype,
  );
  Object.setPrototypeOf(NodePerformanceResourceTiming, globalThis.PerformanceResourceTiming);
} else {
  Object.setPrototypeOf(
    NodePerformanceResourceTiming.prototype,
    globalThis.PerformanceEntry.prototype,
  );
  Object.setPrototypeOf(NodePerformanceResourceTiming, globalThis.PerformanceEntry);
}
Object.defineProperty(NodePerformanceResourceTiming.prototype, Symbol.toStringTag, {
  configurable: true,
  enumerable: false,
  value: 'PerformanceResourceTiming',
  writable: false,
});
for (const attr of RESOURCE_TIMING_ATTRS) {
  Object.defineProperty(NodePerformanceResourceTiming.prototype, attr, {
    enumerable: true,
    configurable: true,
    get() {
      return requireResourceTiming(this)[attr];
    },
  });
}
Object.defineProperties(NodePerformanceResourceTiming.prototype, {
  toJSON: {
    enumerable: true,
    writable: true,
    configurable: true,
    value: function toJSON(this: unknown) {
      return { ...requireResourceTiming(this) };
    },
  },
  [Symbol.for('nodejs.util.inspect.custom')]: {
    configurable: true,
    writable: true,
    value: function inspectResourceTiming(
      this: unknown,
      _depth: number,
      opts: Record<string, unknown>,
      inspect: (val: unknown, options?: unknown) => string,
    ) {
      const fields = requireResourceTiming(this);
      const summary: Record<string, unknown> = {};
      for (const key of RESOURCE_TIMING_INSPECT_ORDER) {
        summary[key] = fields[key];
      }
      return `PerformanceResourceTiming ${inspect(summary, opts)}`;
    },
  },
});

const MAX_CHUNK_DURATION_MS = 18_446_744_073_709;
const MAX_SWH_CHUNKS = 1024;

export function createPerfHooks(
  setImmediate: (callback: () => void) => unknown,
  runtimeDeps: PerfHooksRuntimeDeps = {},
) {
  const timeline = globalThis.performance;
  const bootNow = Math.max(0.004, runtimeDeps.bootNow ?? timeline.now());
  const nodeStartVal = 0;
  const v8StartVal = Math.max(nodeStartVal + 0.001, bootNow * 0.25);
  const environmentVal = Math.max(v8StartVal + 0.001, bootNow * 0.6);
  const bootstrapCompleteVal = Math.max(environmentVal + 0.001, bootNow);
  let loopTurns = 0;
  const sampleHrNs = runtimeDeps.hrtimeNs ?? (() => BigInt(Math.round(timeline.now() * 1_000_000)));
  const startInterval =
    runtimeDeps.setInterval ?? ((fn, delay) => globalThis.setInterval(fn, Number(delay)));
  const stopInterval =
    runtimeDeps.clearInterval ??
    ((timer) => globalThis.clearInterval(timer as ReturnType<typeof setInterval>));

  const observers = new Set<PerformanceObserver>();
  const pending = new Set<PerformanceObserver>();
  let scheduled = false;
  let scheduledHandle: unknown;
  let activeReady: Set<PerformanceObserver> | undefined;
  const clearImmediateFn = runtimeDeps.clearImmediate;
  const dispatchers = new WeakMap<PerformanceObserver, () => void>();
  const buffers = new WeakMap<PerformanceObserver, (entry: PerformanceEntry) => void>();

  function queuePending() {
    if (scheduled) return;
    scheduled = true;
    const handle = setImmediate(() => {
      loopTurns++;
      scheduled = false;
      scheduledHandle = undefined;
      if (pending.size === 0) return;
      const ready = [...pending];
      pending.clear();
      activeReady = new Set(ready);
      const thrown: unknown[] = [];
      try {
        for (const observer of ready) {
          if (!activeReady.has(observer)) continue;
          activeReady.delete(observer);
          try {
            dispatchers.get(observer)?.();
          } catch (err) {
            thrown.push(err);
          }
        }
      } finally {
        activeReady = undefined;
      }
      for (let i = 1; i < thrown.length; i++) {
        const err = thrown[i];
        setImmediate(() => {
          throw err;
        });
      }
      if (thrown.length > 0) throw thrown[0];
    });
    if (scheduled) scheduledHandle = handle;
  }

  function enqueue(entry: PerformanceEntry) {
    for (const observer of observers) buffers.get(observer)?.(entry);
  }

  const native = getNativePerf(timeline);
  let resourceBuffer: PerformanceResourceTiming[] = [];
  let resourceSecondary: PerformanceResourceTiming[] = [];
  let resourceBufferLimit = DEFAULT_RESOURCE_BUFFER_SIZE;
  let resourceFullPending = false;
  try {
    Reflect.apply(native.clearResourceTimings, timeline, []);
  } catch {
    // Best-effort flush of pre-bootstrap native resource entries.
  }

  function bufferResourceTiming(entry: PerformanceResourceTiming) {
    if (resourceBuffer.length < resourceBufferLimit && !resourceFullPending) {
      resourceBuffer.push(entry);
      return;
    }
    if (!resourceFullPending) {
      resourceFullPending = true;
      setImmediate(() => {
        while (resourceSecondary.length > 0) {
          const excessBefore = resourceSecondary.length;
          try {
            timeline.dispatchEvent(new Event('resourcetimingbufferfull'));
          } catch (err) {
            setImmediate(() => {
              throw err;
            });
          }
          const preserve = Math.max(
            Math.min(resourceBufferLimit - resourceBuffer.length, resourceSecondary.length),
            0,
          );
          const excessAfter = resourceSecondary.length - preserve;
          for (let idx = 0; idx < preserve; idx++) resourceBuffer.push(resourceSecondary[idx]);
          if (excessBefore <= excessAfter) resourceSecondary = [];
          else resourceSecondary.splice(0, preserve);
        }
        resourceFullPending = false;
      });
    }
    resourceSecondary.push(entry);
  }

  const requireTimeline = (self: unknown) => {
    if (self !== timeline)
      throw typeError('ERR_INVALID_THIS', 'Value of "this" must be of type Performance');
  };

  // Interpose on this Worker's own timeline, which is also the guest's global
  // `performance`, so entries from either reach observers. Look up unwrapped
  // native methods so repeated installs do not nest wrappers.
  const timelineOverrides: Record<string, (...args: unknown[]) => unknown> = {
    mark(this: unknown, ...args: unknown[]) {
      const opts = args[1];
      if (record(opts) && Object.hasOwn(opts, 'startTime') && opts.startTime !== undefined) {
        if (typeof opts.startTime !== 'number') {
          throw invalidArgType('startTime', 'number', opts.startTime);
        }
      }
      const entry = Reflect.apply(native.mark, this, args) as PerformanceEntry;
      enqueue(entry);
      return entry;
    },
    measure(this: unknown, ...args: unknown[]) {
      const normalized = [...args];
      const resolveMilestone = (val: unknown): unknown => {
        if (typeof val !== 'string') return val;
        if (
          val === 'nodeStart' ||
          val === 'v8Start' ||
          val === 'environment' ||
          val === 'loopStart' ||
          val === 'bootstrapComplete' ||
          val === 'loopExit' ||
          val === 'idleTime'
        ) {
          if (Reflect.apply(native.getEntriesByName, timeline, [val, 'mark']).length === 0) {
            return Reflect.get(nodeTiming, val);
          }
        }
        return val;
      };
      if (record(normalized[1]) && !Array.isArray(normalized[1])) {
        const opts: Record<string, unknown> = { ...normalized[1] };
        if (opts.start === undefined && opts.end === undefined && opts.duration === undefined) {
          opts.start = 0;
        }
        if (opts.start !== undefined) opts.start = resolveMilestone(opts.start);
        if (opts.end !== undefined) opts.end = resolveMilestone(opts.end);
        normalized[1] = opts;
      } else {
        const startVal = normalized[1] !== undefined ? resolveMilestone(normalized[1]) : undefined;
        const endVal = normalized[2] !== undefined ? resolveMilestone(normalized[2]) : undefined;
        if (typeof startVal === 'number' || typeof endVal === 'number') {
          const opts: Record<string, unknown> = {};
          if (startVal !== undefined) opts.start = startVal;
          if (endVal !== undefined) opts.end = endVal;
          normalized.splice(1, 2, opts);
        } else {
          if (startVal !== undefined) normalized[1] = startVal;
          if (endVal !== undefined) normalized[2] = endVal;
        }
      }
      const entry = Reflect.apply(native.measure, this, normalized) as PerformanceEntry;
      enqueue(entry);
      return entry;
    },
    getEntries(this: unknown) {
      requireTimeline(this);
      const list = (Reflect.apply(native.getEntries, timeline, []) as PerformanceEntry[]).filter(
        (entry) => entry.entryType !== 'resource',
      );
      for (const entry of resourceBuffer) list.push(entry);
      return list.sort(byStartTime);
    },
    getEntriesByType(this: unknown, ...args: unknown[]) {
      requireTimeline(this);
      if (args.length === 0)
        throw typeError('ERR_MISSING_ARGS', 'The "type" argument must be specified');
      const type = toDomString(args[0]);
      if (type === 'resource') return resourceBuffer.slice().sort(byStartTime);
      return (
        Reflect.apply(native.getEntriesByType, timeline, [type]) as PerformanceEntry[]
      ).filter((entry) => entry.entryType !== 'resource');
    },
    getEntriesByName(this: unknown, ...args: unknown[]) {
      requireTimeline(this);
      if (args.length === 0)
        throw typeError('ERR_MISSING_ARGS', 'The "name" argument must be specified');
      const name = toDomString(args[0]);
      const rawType = args[1];
      if (rawType === undefined) {
        const list = (
          Reflect.apply(native.getEntriesByName, timeline, [name]) as PerformanceEntry[]
        ).filter((entry) => entry.entryType !== 'resource');
        for (const entry of resourceBuffer) if (entry.name === name) list.push(entry);
        return list.sort(byStartTime);
      }
      const type = toDomString(rawType);
      if (type === 'resource')
        return resourceBuffer.filter((entry) => entry.name === name).sort(byStartTime);
      return (
        Reflect.apply(native.getEntriesByName, timeline, [name, type]) as PerformanceEntry[]
      ).filter((entry) => entry.entryType !== 'resource');
    },
    clearResourceTimings(this: unknown, name?: unknown) {
      requireTimeline(this);
      if (name === undefined) {
        resourceBuffer = [];
      } else {
        const wanted = toDomString(name);
        resourceBuffer = resourceBuffer.filter((entry) => entry.name !== wanted);
      }
      try {
        Reflect.apply(native.clearResourceTimings, timeline, []);
      } catch {
        // Ignore if native clear fails under partial stubs.
      }
    },
    setResourceTimingBufferSize(this: unknown, ...args: unknown[]) {
      requireTimeline(this);
      if (args.length === 0)
        throw typeError('ERR_MISSING_ARGS', 'The "maxSize" argument must be specified');
      const maxSize = args[0];
      if (typeof maxSize === 'bigint')
        throw typeError(
          'ERR_INVALID_ARG_TYPE',
          'maxSize is a BigInt and cannot be converted to a number.',
        );
      if (typeof maxSize === 'symbol')
        throw typeError(
          'ERR_INVALID_ARG_TYPE',
          'maxSize is a Symbol and cannot be converted to a number.',
        );
      resourceBufferLimit = Number(maxSize) >>> 0;
    },
    toJSON(this: unknown) {
      requireTimeline(this);
      const base = native.toJSON ? Reflect.apply(native.toJSON, this, []) : {};
      return Object.assign(record(base) ? { ...base } : {}, { nodeTiming });
    },
  };
  for (const [name, fn] of Object.entries(timelineOverrides)) {
    Object.defineProperty(timeline, name, {
      configurable: true,
      writable: true,
      enumerable: true,
      value: fn,
    });
  }

  function processComplete(
    name: string,
    start: number,
    args: unknown[],
    histogram: RecordableHistogram | undefined,
  ): void {
    const duration = timeline.now() - start;
    if (histogram !== undefined) {
      // Coarsened browser clocks can report duration === 0 for sub-microsecond calls; clamp >= 1 ns.
      const slot = histogramStates.get(histogram);
      if (slot) {
        const ns = Math.ceil(duration * 1e6);
        const big = !Number.isFinite(ns) || ns < 1 ? 1n : BigInt(ns);
        if (!hdrRecordValues(slot.hdr, big, 1n)) slot.hdr.exceeds += 1n;
      }
    }
    if (observers.size === 0) return;
    const entry = createPerformanceNodeEntry(name, 'function', start, duration, args);
    enqueue(entry);
  }

  function timerify<Fn extends (...args: never[]) => unknown>(
    fn: unknown,
    options: unknown = {},
  ): Fn {
    if (typeof fn !== 'function') throw invalidArgType('fn', 'function', fn);
    validateObject(options, 'options');
    const { histogram } = options;
    if (histogram !== undefined) {
      const slot =
        typeof histogram === 'object' && histogram !== null
          ? histogramStates.get(histogram)
          : undefined;
      if (
        !slot ||
        !slot.recordable ||
        // histogram was narrowed to non-null object via `slot` lookup above.
        typeof (histogram as { record?: unknown }).record !== 'function'
      ) {
        throw invalidArgType('options.histogram', 'RecordableHistogram', histogram);
      }
    }
    // Validated above as either undefined or a RecordableHistogram registered in histogramStates.
    const recordable = histogram as RecordableHistogram | undefined;
    // Checked `typeof fn === 'function'` above.
    const callable = fn as (...args: unknown[]) => unknown;

    function timerified(this: unknown, ...args: unknown[]): unknown {
      const isConstructorCall = new.target !== undefined;
      const start = timeline.now();
      const result: unknown = isConstructorCall
        ? // Invoked with `new`, so Reflect.construct delegates construction (or throws if non-constructor).
          Reflect.construct(callable as unknown as new (...a: unknown[]) => object, args, callable)
        : Reflect.apply(callable, this, args);
      if (
        !isConstructorCall &&
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        // Narrowed `result` to non-null object/function before probing `.finally`.
        typeof (result as { finally?: unknown }).finally === 'function'
      ) {
        return Reflect.apply(
          // Verified `result.finally` is a function just above.
          (result as { finally: (...a: unknown[]) => unknown }).finally,
          result,
          [() => processComplete(callable.name, start, args, recordable)],
        );
      }
      processComplete(callable.name, start, args, recordable);
      return result;
    }

    Object.defineProperties(timerified, {
      length: {
        configurable: false,
        enumerable: true,
        writable: false,
        value: callable.length,
      },
      name: {
        configurable: false,
        enumerable: true,
        writable: false,
        value: `timerified ${callable.name}`,
      },
    });
    // `timerified` forwards construct/apply with identical arguments and return value.
    return timerified as unknown as Fn;
  }

  function getEffectiveLoopStart(): number {
    if (!runtimeDeps.getLoopStart) return bootNow;
    const raw = runtimeDeps.getLoopStart();
    if (raw < 0) return -1;
    return Math.max(bootstrapCompleteVal, raw);
  }

  function eventLoopUtilization(util1?: unknown, util2?: unknown): EluSnapshot {
    if (util2) {
      if (!isEluObject(util1)) throw invalidArgType('utilization1', 'Object', util1);
      if (!isEluObject(util2)) throw invalidArgType('utilization2', 'Object', util2);
      const idle = util1.idle - util2.idle;
      const active = util1.active - util2.active;
      const total = idle + active;
      return { idle, active, utilization: active === 0 && total === 0 ? 0 : active / total };
    }
    const effectiveLoopStart = getEffectiveLoopStart();
    let idle: number;
    let active: number;
    if (effectiveLoopStart < 0) {
      idle = 0;
      active = 0;
    } else {
      idle = Math.max(0, runtimeDeps.getIdleTime?.() ?? 0);
      const elapsed = Math.max(idle, timeline.now() - effectiveLoopStart);
      active = elapsed - idle;
    }
    if (util1) {
      if (!isEluObject(util1)) throw invalidArgType('utilization1', 'Object', util1);
      const dIdle = idle - util1.idle;
      const dActive = active - util1.active;
      const total = dIdle + dActive;
      return {
        idle: dIdle,
        active: dActive,
        utilization: dActive === 0 && total === 0 ? 0 : dActive / total,
      };
    }
    const total = idle + active;
    return { idle, active, utilization: active === 0 && total === 0 ? 0 : active / total };
  }

  const readUvMetrics = () =>
    runtimeDeps.getUvMetricsInfo?.() ?? {
      loopCount: loopTurns,
      events: loopTurns,
      eventsWaiting: 0,
    };

  const nodeTiming = Object.create(PerformanceNodeTiming.prototype) as PerformanceEntry;
  Object.defineProperties(nodeTiming, {
    name: { value: 'node', enumerable: true, configurable: true, writable: false },
    entryType: { value: 'node', enumerable: true, configurable: true, writable: false },
    startTime: { value: 0, enumerable: true, configurable: true, writable: false },
    duration: {
      enumerable: true,
      configurable: true,
      get: () => Math.max(bootstrapCompleteVal, timeline.now()),
    },
    nodeStart: {
      enumerable: true,
      configurable: true,
      get: () => nodeStartVal,
    },
    v8Start: {
      enumerable: true,
      configurable: true,
      get: () => v8StartVal,
    },
    environment: {
      enumerable: true,
      configurable: true,
      get: () => environmentVal,
    },
    loopStart: {
      enumerable: true,
      configurable: true,
      get: () => getEffectiveLoopStart(),
    },
    bootstrapComplete: {
      enumerable: true,
      configurable: true,
      get: () => bootstrapCompleteVal,
    },
    loopExit: {
      enumerable: true,
      configurable: true,
      get: () => runtimeDeps.getLoopExit?.() ?? -1,
    },
    idleTime: {
      enumerable: true,
      configurable: true,
      get: () => Math.max(0, runtimeDeps.getIdleTime?.() ?? 0),
    },
    uvMetricsInfo: {
      enumerable: true,
      configurable: true,
      get: () => readUvMetrics(),
    },
    uvMetricsInfoBigInt: {
      enumerable: false,
      configurable: true,
      get: () => {
        const info = readUvMetrics();
        return {
          loopCount: BigInt(info.loopCount),
          events: BigInt(info.events),
          eventsWaiting: BigInt(info.eventsWaiting),
        };
      },
    },
  });

  function markResourceTiming(
    timingInfo: unknown,
    requestedUrl: unknown,
    initiatorType: unknown,
    _global: unknown,
    cacheMode: unknown,
    bodyInfo: unknown,
    responseStatus: unknown,
    deliveryType: unknown = '',
  ): PerformanceResourceTiming {
    validateObject(timingInfo, 'timingInfo');
    const name = String(requestedUrl);
    const initType = String(initiatorType);
    const startTime = typeof timingInfo.startTime === 'number' ? timingInfo.startTime : 0;
    const endTime = typeof timingInfo.endTime === 'number' ? timingInfo.endTime : startTime;
    const duration = endTime - startTime;
    const redirectStart =
      typeof timingInfo.redirectStartTime === 'number' ? timingInfo.redirectStartTime : 0;
    const redirectEnd =
      typeof timingInfo.redirectEndTime === 'number' ? timingInfo.redirectEndTime : 0;
    const fetchStart =
      typeof timingInfo.postRedirectStartTime === 'number'
        ? timingInfo.postRedirectStartTime
        : startTime;
    const workerStart =
      typeof timingInfo.finalServiceWorkerStartTime === 'number'
        ? timingInfo.finalServiceWorkerStartTime
        : 0;
    const requestStart =
      typeof timingInfo.finalNetworkRequestStartTime === 'number'
        ? timingInfo.finalNetworkRequestStartTime
        : fetchStart;
    const finalResponseHeadersStart =
      typeof timingInfo.finalNetworkResponseStartTime === 'number'
        ? timingInfo.finalNetworkResponseStartTime
        : requestStart;
    const firstInterimResponseStart =
      typeof timingInfo.firstInterimNetworkResponseStartTime === 'number'
        ? timingInfo.firstInterimNetworkResponseStartTime
        : 0;
    const responseStart =
      firstInterimResponseStart !== 0 ? firstInterimResponseStart : finalResponseHeadersStart;
    const conn = record(timingInfo.finalConnectionTimingInfo)
      ? timingInfo.finalConnectionTimingInfo
      : undefined;
    const domainLookupStart =
      conn && typeof conn.domainLookupStartTime === 'number'
        ? conn.domainLookupStartTime
        : fetchStart;
    const domainLookupEnd =
      conn && typeof conn.domainLookupEndTime === 'number'
        ? conn.domainLookupEndTime
        : domainLookupStart;
    const connectStart =
      conn && typeof conn.connectionStartTime === 'number'
        ? conn.connectionStartTime
        : domainLookupEnd;
    const connectEnd =
      conn && typeof conn.connectionEndTime === 'number' ? conn.connectionEndTime : connectStart;
    const secureConnectionStart =
      conn && typeof conn.secureConnectionStartTime === 'number'
        ? conn.secureConnectionStartTime
        : 0;
    const nextHopProtocol = conn
      ? 'ALPNNegotiatedProtocol' in conn
        ? conn.ALPNNegotiatedProtocol
        : typeof conn.alpnNegotiatedProtocol === 'string'
          ? conn.alpnNegotiatedProtocol
          : undefined
      : undefined;

    const body = record(bodyInfo) ? bodyInfo : undefined;
    const encodedBodySize =
      body && typeof body.encodedSize === 'number'
        ? body.encodedSize
        : typeof timingInfo.encodedBodySize === 'number'
          ? timingInfo.encodedBodySize
          : 0;
    const decodedBodySize =
      body && typeof body.decodedSize === 'number'
        ? body.decodedSize
        : typeof timingInfo.decodedBodySize === 'number'
          ? timingInfo.decodedBodySize
          : 0;
    const transferSize =
      cacheMode === 'local' ? 0 : cacheMode === 'validated' ? 300 : encodedBodySize + 300;
    const status = typeof responseStatus === 'number' ? responseStatus : 0;
    const delivery = typeof deliveryType === 'string' ? deliveryType : '';
    const renderBlockingStatus = timingInfo.renderBlocking ? 'blocking' : 'non-blocking';
    const contentType = body && typeof body.contentType === 'string' ? body.contentType : '';
    const contentEncoding =
      body && typeof body.contentEncoding === 'string' ? body.contentEncoding : '';

    const entry = Object.create(
      NodePerformanceResourceTiming.prototype,
    ) as PerformanceResourceTiming;
    const fields: Record<string, unknown> = {
      name,
      entryType: 'resource',
      startTime,
      duration,
      initiatorType: initType,
      nextHopProtocol,
      workerStart,
      redirectStart,
      redirectEnd,
      fetchStart,
      domainLookupStart,
      domainLookupEnd,
      connectStart,
      connectEnd,
      secureConnectionStart,
      requestStart,
      finalResponseHeadersStart,
      firstInterimResponseStart,
      responseStart,
      responseEnd: endTime,
      transferSize,
      encodedBodySize,
      decodedBodySize,
      responseStatus: status,
      deliveryType: delivery,
      renderBlockingStatus,
      contentType,
      contentEncoding,
    };
    kResourceTimingFields.set(entry, fields);
    enqueue(entry);
    bufferResourceTiming(entry);
    return entry;
  }

  class IntervalHistogram extends Histogram {
    #resolutionMs: number;
    #enabled = false;
    #timer: unknown = undefined;
    #lastNs = 0n;

    constructor(token: unknown, resolutionMs: number) {
      if (token !== kHistogramToken)
        throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
      super(token);
      this.#resolutionMs = resolutionMs;
    }

    enable(): boolean {
      if (typeof this !== 'object' || this === null || !(#enabled in this))
        throw typeError('ERR_INVALID_THIS', 'Value of "this" must be of type ELDHistogram');
      if (this.#enabled) return false;
      this.#enabled = true;
      this.#lastNs = sampleHrNs();
      const expectedNs = BigInt(this.#resolutionMs) * 1_000_000n;
      // Node accepts resolutions up to MAX_SAFE_INTEGER on a uint64 uv timer;
      // clamp the JS interval so overflowed delays do not fall back to a 1 ms busy loop.
      const overflow = this.#resolutionMs > MAX_TIMER_DELAY_MS;
      const delay = overflow ? MAX_TIMER_DELAY_MS : this.#resolutionMs;
      const slot = requireHistogram(this);
      const timer = startInterval(() => {
        if (!this.#enabled) return;
        const nowNs = sampleHrNs();
        const rawElapsed = nowNs - this.#lastNs;
        if (overflow && rawElapsed < expectedNs) return;
        this.#lastNs = nowNs;
        const sample = rawElapsed >= expectedNs ? rawElapsed : expectedNs;
        if (!hdrRecordValues(slot.hdr, sample, 1n)) slot.hdr.exceeds += 1n;
      }, delay);
      if (record(timer) && typeof timer.unref === 'function') {
        timer.unref();
      }
      this.#timer = timer;
      return true;
    }

    disable(): boolean {
      if (typeof this !== 'object' || this === null || !(#enabled in this))
        throw typeError('ERR_INVALID_THIS', 'Value of "this" must be of type ELDHistogram');
      if (!this.#enabled) return false;
      this.#enabled = false;
      if (this.#timer !== undefined) {
        stopInterval(this.#timer);
        this.#timer = undefined;
      }
      return true;
    }

    [Symbol.dispose](): void {
      this.disable();
    }
  }

  function monitorEventLoopDelay(options: unknown = {}): IntervalHistogram {
    validateObject(options, 'options');
    const { resolution = 10, samplePerIteration = false } = options;
    if (typeof samplePerIteration !== 'boolean') {
      throw invalidArgType('options.samplePerIteration', 'boolean', samplePerIteration);
    }
    const effectiveResolution = samplePerIteration ? 1 : resolution;
    validateInteger(effectiveResolution, 'options.resolution', 1, Number.MAX_SAFE_INTEGER);
    const resMs = effectiveResolution as number;
    const instance = new IntervalHistogram(kHistogramToken, resMs);
    histogramStates.set(instance, {
      hdr: createHdrState(1n, 3_600_000_000_000n, 3),
      recordable: false,
      numberMap: new Map(),
      bigintMap: new Map(),
    });
    return instance;
  }

  function createSlidingWindowHistogram(options?: unknown): SlidingWindowHistogram {
    validateObject(options, 'options');
    const { chunks, chunkDuration, recordsPerChunk } = options;
    validateInteger(chunks, 'options.chunks', 1, MAX_SWH_CHUNKS);
    const chunkCount = chunks as number;
    const hasDuration = chunkDuration !== undefined;
    const hasRecords = recordsPerChunk !== undefined;
    if (hasDuration === hasRecords) {
      throw nodeError(
        RangeError,
        'ERR_INVALID_ARG_VALUE',
        'The argument \'options\' must specify exactly one of "chunkDuration" or "recordsPerChunk".',
      );
    }
    let durationMs: number | undefined;
    let maxRecords: number | undefined;
    if (hasDuration) {
      validateInteger(chunkDuration, 'options.chunkDuration', 1, MAX_CHUNK_DURATION_MS);
      durationMs = chunkDuration as number;
    } else {
      validateInteger(recordsPerChunk, 'options.recordsPerChunk', 1, Number.MAX_SAFE_INTEGER);
      maxRecords = recordsPerChunk as number;
    }
    const { lowest, highest, figures } = parseHistogramBounds(options);
    const ring: HdrState[] = [];
    for (let i = 0; i < chunkCount; i++) {
      ring.push(createHdrState(lowest, highest, figures));
    }
    const instance = new SlidingWindowHistogram(kHistogramToken);
    const state = {
      chunks: ring,
      head: 0,
      recordsPerChunk: maxRecords,
      currentRecords: 0,
      lowest,
      highest,
      figures,
      timer: undefined as unknown,
    };
    if (durationMs !== undefined) {
      const delay = Math.min(durationMs, MAX_TIMER_DELAY_MS);
      const timer = startInterval(() => {
        state.head = (state.head + 1) % state.chunks.length;
        hdrResetState(state.chunks[state.head]!, false);
      }, delay);
      if (record(timer) && typeof timer.unref === 'function') timer.unref();
      state.timer = timer;
    }
    kSlidingWindowState.set(instance, state);
    markAsUncloneable(instance);
    markAsUntransferable(instance);
    return instance;
  }

  const perfProto: unknown = Object.getPrototypeOf(timeline);
  if (typeof perfProto === 'object' && perfProto !== null) {
    Object.defineProperties(perfProto, {
      timerify: {
        value: timerify,
        writable: true,
        enumerable: false,
        configurable: true,
      },
      eventLoopUtilization: {
        value: eventLoopUtilization,
        writable: true,
        enumerable: false,
        configurable: true,
      },
      markResourceTiming: {
        value: markResourceTiming,
        writable: true,
        enumerable: false,
        configurable: true,
      },
      nodeTiming: {
        value: nodeTiming,
        writable: true,
        enumerable: false,
        configurable: true,
      },
    });
  }

  const listToken = Symbol('PerformanceObserverEntryList');
  const listEntries = new WeakMap<object, PerformanceEntry[]>();
  const entriesOf = (list: unknown) => {
    const entries = typeof list === 'object' && list !== null ? listEntries.get(list) : undefined;
    if (!entries)
      throw typeError(
        'ERR_INVALID_THIS',
        'Value of "this" must be of type PerformanceObserverEntryList',
      );
    return entries;
  };

  class PerformanceObserverEntryList {
    constructor(token?: unknown, entries: PerformanceEntry[] = []) {
      if (token !== listToken) throw typeError('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
      listEntries.set(this, entries.sort(byStartTime));
    }

    getEntries() {
      return entriesOf(this).slice();
    }

    getEntriesByType(type: unknown) {
      const entries = entriesOf(this);
      if (arguments.length === 0)
        throw typeError('ERR_MISSING_ARGS', 'The "type" argument must be specified');
      const wanted = `${String(type)}`;
      return entries.filter((entry) => entry.entryType === wanted);
    }

    getEntriesByName(name: unknown, type?: unknown) {
      const entries = entriesOf(this);
      if (arguments.length === 0)
        throw typeError('ERR_MISSING_ARGS', 'The "name" argument must be specified');
      const wanted = `${String(name)}`;
      return entries.filter(
        (entry) => entry.name === wanted && (type == null || entry.entryType === type),
      );
    }
  }

  type ObserverCallback = (
    list: PerformanceObserverEntryList,
    observer: PerformanceObserver,
  ) => void;

  class PerformanceObserver {
    #buffer: PerformanceEntry[] = [];
    #entryTypes = new Set<string>();
    #mode: 'single' | 'multiple' | undefined;
    #callback: ObserverCallback;

    constructor(callback: unknown) {
      if (typeof callback !== 'function')
        throw typeError(
          'ERR_INVALID_ARG_TYPE',
          `The "callback" argument must be of type function. Received ${describe(callback)}`,
        );
      // Checked to be a function just above.
      this.#callback = callback as ObserverCallback;
      dispatchers.set(this, () => {
        const list = new PerformanceObserverEntryList(listToken, this.takeRecords());
        Reflect.apply(this.#callback, undefined, [list, this]);
      });
      buffers.set(this, (entry) => {
        if (!this.#entryTypes.has(entry.entryType)) return;
        this.#buffer.push(entry);
        pending.add(this);
        queuePending();
      });
    }

    observe(options: unknown = {}) {
      if (!record(options) || Array.isArray(options))
        throw typeError(
          'ERR_INVALID_ARG_TYPE',
          `The "options" argument must be of type object. Received ${describe(options)}`,
        );
      const { entryTypes, type, buffered } = { ...options };
      if (entryTypes === undefined && type === undefined)
        throw typeError(
          'ERR_MISSING_ARGS',
          'The "options.entryTypes" and "options.type" arguments must be specified',
        );
      if (entryTypes != null && type != null)
        throw typeError(
          'ERR_INVALID_ARG_VALUE',
          "The property 'options.entryTypes' options.entryTypes can not set with options.type together.",
        );
      if (this.#mode === 'single' && entryTypes !== undefined)
        throw new DOMException(
          'PerformanceObserver can not change to multiple observations',
          'InvalidModificationError',
        );
      if (this.#mode === 'multiple' && type !== undefined)
        throw new DOMException(
          'PerformanceObserver can not change to single observation',
          'InvalidModificationError',
        );
      // As in Node, the mode is fixed before the remaining options are validated.
      if (this.#mode === undefined) {
        if (entryTypes !== undefined) this.#mode = 'multiple';
        if (type !== undefined) this.#mode = 'single';
      }
      if (this.#mode === 'multiple') {
        if (!Array.isArray(entryTypes))
          throw typeError(
            'ERR_INVALID_ARG_TYPE',
            `The "options.entryTypes" property must be string[]. Received ${describe(entryTypes)}`,
          );
        this.#entryTypes.clear();
        for (const entryType of entryTypes) {
          if (typeof entryType === 'string' && SUPPORTED.includes(entryType)) {
            this.#entryTypes.add(entryType);
          }
        }
      } else {
        // Node ignores unsupported or non-string types in single mode.
        if (typeof type !== 'string' || !SUPPORTED.includes(type)) return;
        this.#entryTypes.add(type);
        if (buffered) {
          if (type !== 'function') {
            const past = (
              type === 'resource'
                ? resourceBuffer.slice()
                : (Reflect.apply(native.getEntriesByType, timeline, [type]) as PerformanceEntry[])
            ).sort(byStartTime);
            for (const entry of past) this.#buffer.push(entry);
          }
          // observe.js unconditionally queues an observer notification when buffered is truthy.
          pending.add(this);
          queuePending();
        }
      }
      if (this.#entryTypes.size) observers.add(this);
      else this.disconnect();
    }

    disconnect() {
      observers.delete(this);
      pending.delete(this);
      activeReady?.delete(this);
      if (scheduled && pending.size === 0 && clearImmediateFn) {
        const handle = scheduledHandle;
        scheduled = false;
        scheduledHandle = undefined;
        clearImmediateFn(handle);
      }
      this.#buffer = [];
      this.#entryTypes.clear();
      this.#mode = undefined;
    }

    takeRecords() {
      const list = this.#buffer;
      this.#buffer = [];
      return list;
    }

    static get supportedEntryTypes() {
      return SUPPORTED;
    }
  }

  for (const [target, tag, methods] of [
    [
      PerformanceObserver.prototype,
      'PerformanceObserver',
      ['observe', 'disconnect', 'takeRecords'],
    ],
    [
      PerformanceObserverEntryList.prototype,
      'PerformanceObserverEntryList',
      ['getEntries', 'getEntriesByType', 'getEntriesByName'],
    ],
  ] as const) {
    for (const method of methods) Object.defineProperty(target, method, { enumerable: true });
    Object.defineProperty(target, Symbol.toStringTag, {
      configurable: true,
      enumerable: false,
      writable: false,
      value: tag,
    });
  }

  if (
    typeof globalThis.PerformanceEntry?.prototype === 'object' &&
    globalThis.PerformanceEntry.prototype !== null
  ) {
    Object.defineProperty(
      globalThis.PerformanceEntry.prototype,
      Symbol.for('nodejs.util.inspect.custom'),
      {
        configurable: true,
        writable: true,
        value(
          this: PerformanceEntry & { detail?: unknown },
          _depth: number,
          opts: Record<string, unknown>,
          inspect: (val: unknown, options?: unknown) => string,
        ) {
          const tag = this.constructor?.name || 'PerformanceEntry';
          const summary: Record<string, unknown> = {
            name: this.name,
            entryType: this.entryType,
            startTime: this.startTime,
            duration: this.duration,
          };
          if ('detail' in this) summary.detail = this.detail;
          return `${tag} ${inspect(summary, opts)}`;
        },
      },
    );
  }

  Object.defineProperty(IntervalHistogram, 'name', {
    value: 'IntervalHistogram',
    configurable: true,
  });
  Object.defineProperty(PerformanceObserver, 'name', {
    value: 'PerformanceObserver',
    configurable: true,
  });
  Object.defineProperty(PerformanceObserverEntryList, 'name', {
    value: 'PerformanceObserverEntryList',
    configurable: true,
  });

  const moduleExports = {
    Performance: globalThis.Performance,
    PerformanceEntry: NodePerformanceEntry,
    PerformanceMark: globalThis.PerformanceMark,
    PerformanceMeasure: globalThis.PerformanceMeasure,
    PerformanceObserver,
    PerformanceObserverEntryList,
    PerformanceResourceTiming: NodePerformanceResourceTiming,
    monitorEventLoopDelay,
    eventLoopUtilization,
    timerify,
    createHistogram,
    createSlidingWindowHistogram,
    importHistogram,
    performance: timeline,
  };
  Object.defineProperty(moduleExports, 'constants', {
    value: buildPerfConstants(),
    writable: false,
    enumerable: true,
    configurable: false,
  });
  return moduleExports;
}

/** The "Received ..." suffix of Node's argument errors, for the common cases. */
function describe(value: unknown) {
  if (value == null) return String(value);
  if (typeof value === 'function') return `function ${value.name}`;
  if (typeof value === 'object') return 'an instance of ' + (value.constructor?.name ?? 'Object');
  const shown = typeof value === 'string' ? `'${value}'` : String(value);
  return `type ${typeof value} (${shown})`;
}
