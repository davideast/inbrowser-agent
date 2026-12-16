// Quantile-Reweighted Density Estimation (QRDE) for perf_hooks Histogram.
import {
  invalidArgType,
  nodeError,
  outOfRange,
  validateInteger,
  validateObject,
} from './node-errors';

export type QrdeDequantize = 'none' | 'hdr' | 'all';

export interface QrdeBucket {
  readonly low: number;
  readonly high: number;
  readonly point: number;
  readonly count: bigint;
  readonly cumEnd: bigint;
}

export interface QrdePreparedSnapshot {
  readonly totalCount: bigint;
  readonly buckets: readonly QrdeBucket[];
  readonly version: number;
}

export interface QrdeOptions {
  readonly probabilities: Float64Array;
  readonly dequantize: QrdeDequantize;
  readonly cache: boolean;
}

export interface QrdeResult {
  probabilities: Float64Array;
  quantiles: Float64Array;
  densities: Float64Array;
  count: bigint;
  bucketCount: number;
  corrections: number;
  dequantize: QrdeDequantize;
}

const MAX_BINS = 1000;
const ASYMPTOTIC_THRESHOLD = 100_000;
const SQRT_2 = Math.SQRT2;
const SQRT_2PI = Math.sqrt(2 * Math.PI);

const invalidValue = (message: string) => nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', message);

export function validateQrdeOptions(rawOptions: unknown = {}): QrdeOptions {
  validateObject(rawOptions, 'options');
  const { bins, probabilities, dequantize = 'hdr', cache = false } = rawOptions;

  if (typeof cache !== 'boolean') {
    throw invalidArgType('options.cache', 'boolean', cache);
  }
  if (dequantize !== 'none' && dequantize !== 'hdr' && dequantize !== 'all') {
    throw invalidValue(
      `The argument 'options.dequantize' must be one of 'none', 'hdr', or 'all'. Received ${String(dequantize)}`,
    );
  }
  if (bins !== undefined && probabilities !== undefined) {
    throw invalidValue(
      "The argument 'options.bins' cannot be used together with 'options.probabilities'",
    );
  }

  let probs: Float64Array;
  if (probabilities !== undefined) {
    if (
      probabilities === null ||
      typeof probabilities !== 'object' ||
      !('length' in probabilities) ||
      typeof probabilities.length !== 'number'
    ) {
      throw invalidArgType('options.probabilities', 'Array', probabilities);
    }
    const len = probabilities.length;
    if (!Number.isInteger(len) || len < 0 || len > MAX_BINS + 1) {
      throw outOfRange('options.probabilities.length', `>= 2 && <= ${MAX_BINS + 1}`, len);
    }
    if (len < 2) {
      throw invalidValue("The argument 'options.probabilities' must contain at least 2 values");
    }
    probs = new Float64Array(len);
    const list = probabilities as ArrayLike<unknown>;
    let prev = -1;
    for (let i = 0; i < len; i++) {
      const value = list[i];
      if (typeof value !== 'number') {
        throw invalidArgType(`options.probabilities[${i}]`, 'number', value);
      }
      if (Number.isNaN(value) || value < 0 || value > 1) {
        throw outOfRange(`options.probabilities[${i}]`, '>= 0 && <= 1', value);
      }
      if (i === 0 && value !== 0) {
        throw invalidValue('The first value of options.probabilities must be 0');
      }
      if (i === len - 1 && value !== 1) {
        throw invalidValue('The last value of options.probabilities must be 1');
      }
      if (value <= prev) {
        throw invalidValue('options.probabilities must be strictly increasing');
      }
      probs[i] = value;
      prev = value;
    }
  } else {
    const binCount = bins === undefined ? 100 : bins;
    validateInteger(binCount, 'options.bins', 1, MAX_BINS);
    const count = binCount as number;
    probs = new Float64Array(count + 1);
    for (let i = 0; i <= count; i++) probs[i] = i / count;
  }

  return { probabilities: probs, dequantize, cache };
}

// Lanczos approximation for ln(Gamma(z)), accurate to ~15 digits for z > 0.
const LANCZOS_COEFFS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
];

function logGamma(z: number): number {
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = LANCZOS_COEFFS[0]!;
  for (let i = 1; i < LANCZOS_COEFFS.length; i++) {
    x += LANCZOS_COEFFS[i]! / (zm + i);
  }
  const t = zm + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

function betacf(x: number, a: number, b: number): number {
  const maxIter = 500;
  const eps = 3e-16;
  const fpMin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) <= eps) break;
  }
  return h;
}

function betaIncExact(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lnBt = logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  const bt = lnBt < -745 ? 0 : Math.exp(lnBt);
  if (x < (a + 1) / (a + b + 2)) {
    return Math.min(1, Math.max(0, (bt * betacf(x, a, b)) / a));
  }
  return Math.min(1, Math.max(0, 1 - (bt * betacf(1 - x, b, a)) / b));
}

// Abramowitz-Stegun 7.1.26 erf approximation (max error ~1.5e-7) upgraded with Halley/series for tails.
function erfcApprox(z: number): number {
  const x = Math.abs(z);
  let res: number;
  if (x < 3.5) {
    // Power series for erf(x) gives full float64 precision near 0.
    const x2 = x * x;
    let term = x;
    let sum = x;
    for (let k = 1; k < 80; k++) {
      term *= -x2 / k;
      const next = sum + term / (2 * k + 1);
      if (next === sum) break;
      sum = next;
    }
    res = Math.max(0, 1 - (2 / Math.sqrt(Math.PI)) * sum);
  } else {
    // Laplace continued fraction for erfc(x) in the tails.
    let f = 0;
    for (let k = 80; k >= 1; k--) {
      f = (k * 0.5) / (x + f);
    }
    res = Math.exp(-x * x) / (Math.sqrt(Math.PI) * (x + f));
  }
  return z >= 0 ? res : 2 - res;
}

function normalCdf(z: number): number {
  return 0.5 * erfcApprox(-z / SQRT_2);
}

function normalPdf(z: number): number {
  return Math.exp(-0.5 * z * z) / SQRT_2PI;
}

function betaIncPair(
  x: number,
  a: number,
  b: number,
  asymptotic: boolean,
): { f0: number; f1: number; t0: number; t1: number } {
  if (x <= 0) return { f0: 0, f1: 0, t0: 1, t1: 1 };
  if (x >= 1) return { f0: 1, f1: 1, t0: 0, t1: 0 };
  if (!asymptotic) {
    const useTail = x > 0.5;
    if (useTail) {
      const t0 = betaIncExact(1 - x, b, a);
      const t1 = betaIncExact(1 - x, b, a + 1);
      return { f0: 1 - t0, f1: 1 - t1, t0, t1 };
    }
    const f0 = betaIncExact(x, a, b);
    const f1 = betaIncExact(x, a + 1, b);
    return { f0, f1, t0: 1 - f0, t1: 1 - f1 };
  }
  const ab = a + b;
  const mu = a / ab;
  const sigma = Math.sqrt((a * b) / (ab * ab * (ab + 1)));
  const z = (x - mu) / sigma;
  const f0 = normalCdf(z);
  const f1 = Math.min(1, Math.max(0, f0 - (sigma * normalPdf(z)) / mu));
  const t0 = normalCdf(-z);
  const t1 = Math.min(1, Math.max(0, t0 + (sigma * normalPdf(z)) / mu));
  return { f0, f1, t0, t1 };
}

function bigIntRatio(num: bigint, den: bigint): number {
  if (num <= 0n) return 0;
  if (num >= den) return 1;
  const scaled = (num << 60n) / den;
  const rem = (num << 60n) % den;
  const rounded = rem * 2n >= den ? scaled + 1n : scaled;
  return Number(rounded) / 2 ** 60;
}

function lowerBoundCum(buckets: readonly QrdeBucket[], target: number, total: bigint): number {
  let lo = 0;
  let hi = buckets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bigIntRatio(buckets[mid]!.cumEnd, total) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function evalQuantileAtP(
  snapshot: QrdePreparedSnapshot,
  p: number,
  dequantize: QrdeDequantize,
): number {
  const buckets = snapshot.buckets;
  const totalBig = snapshot.totalCount;
  const total = Number(totalBig);
  const first = buckets[0]!;
  const last = buckets[buckets.length - 1]!;

  const bucketBounds = (bucket: QrdeBucket): { lo: number; hi: number; continuous: boolean } => {
    const width = bucket.high - bucket.low;
    if (dequantize === 'none') {
      return { lo: bucket.point, hi: bucket.point, continuous: false };
    }
    if (width > 1) {
      return { lo: bucket.low, hi: bucket.high, continuous: true };
    }
    if (dequantize === 'all' && totalBig > 1n && buckets.length === 1) {
      return { lo: bucket.low - 0.5, hi: bucket.low + 0.5, continuous: true };
    }
    return { lo: bucket.point, hi: bucket.point, continuous: false };
  };

  if (p <= 0) return bucketBounds(first).lo;
  if (p >= 1) return bucketBounds(last).hi;

  const np1 = total + 1;
  const a = np1 * p;
  const b = np1 * (1 - p);
  const asymptotic = np1 * 4 * p * (1 - p) >= ASYMPTOTIC_THRESHOLD;
  const sigma = Math.sqrt((p * (1 - p)) / np1);
  // Skip buckets more than 12 sigma from p when n is huge; weights are < 1e-30.
  const uMin = asymptotic ? Math.max(0, p - 12 * sigma) : 0;
  const uMax = asymptotic ? Math.min(1, p + 12 * sigma) : 1;
  const startIdx = asymptotic ? Math.max(0, lowerBoundCum(buckets, uMin, totalBig) - 1) : 0;
  const endIdx = asymptotic
    ? Math.min(buckets.length - 1, lowerBoundCum(buckets, uMax, totalBig) + 1)
    : buckets.length - 1;

  let prevU = startIdx > 0 ? bigIntRatio(buckets[startIdx - 1]!.cumEnd, totalBig) : 0;
  let prev = betaIncPair(prevU, a, b, asymptotic);
  let sum = 0;

  for (let i = startIdx; i <= endIdx; i++) {
    const bucket = buckets[i]!;
    const nextU = i === buckets.length - 1 ? 1 : bigIntRatio(bucket.cumEnd, totalBig);
    const next = nextU >= 1 ? { f0: 1, f1: 1, t0: 0, t1: 0 } : betaIncPair(nextU, a, b, asymptotic);
    const useTail = prevU >= 0.5;
    const dw0 = useTail ? prev.t0 - next.t0 : next.f0 - prev.f0;
    const bounds = bucketBounds(bucket);
    if (!bounds.continuous || nextU <= prevU) {
      sum += bounds.lo * dw0;
    } else {
      const dw1 = useTail ? prev.t1 - next.t1 : next.f1 - prev.f1;
      const span = bounds.hi - bounds.lo;
      const uSpan = nextU - prevU;
      const meanScale = a / (a + b);
      sum += (bounds.lo - (span * prevU) / uSpan) * dw0 + (span / uSpan) * meanScale * dw1;
    }
    prevU = nextU;
    prev = next;
  }
  return sum;
}

export function computeQrde(snapshot: QrdePreparedSnapshot, options: QrdeOptions): QrdeResult {
  const { probabilities, dequantize } = options;
  const result = Object.create(null) as QrdeResult;
  result.probabilities = probabilities.slice();
  result.count = snapshot.totalCount;
  result.bucketCount = snapshot.buckets.length;
  result.corrections = 0;
  result.dequantize = dequantize;

  if (snapshot.totalCount === 0n || snapshot.buckets.length === 0) {
    result.quantiles = new Float64Array();
    result.densities = new Float64Array();
    return result;
  }

  const len = probabilities.length;
  const quantiles = new Float64Array(len);
  let corrections = 0;
  for (let i = 0; i < len; i++) {
    const q = evalQuantileAtP(snapshot, probabilities[i]!, dequantize);
    if (i > 0 && q < quantiles[i - 1]!) {
      quantiles[i] = quantiles[i - 1]!;
      corrections++;
    } else {
      quantiles[i] = q;
    }
  }

  const densities = new Float64Array(len - 1);
  for (let i = 0; i < len - 1; i++) {
    const width = quantiles[i + 1]! - quantiles[i]!;
    const mass = probabilities[i + 1]! - probabilities[i]!;
    densities[i] = width > 0 ? mass / width : Number.POSITIVE_INFINITY;
  }

  result.quantiles = quantiles;
  result.densities = densities;
  result.corrections = corrections;
  return result;
}
