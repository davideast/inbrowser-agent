// RFC 8949 CBOR codec for Histogram.export() and importHistogram().
import { invalidArgType, nodeError } from './node-errors';

const INT64_MAX = 9223372036854775807n;
const UINT32_MAX = 0xffffffffn;
const INT32_MAX = 0x7fffffffn;

export interface EwmaState {
  alpha: number;
  mean: number;
  variance: number;
  errorRate: number;
  threshold: number;
}

export interface EncodedHistogramData {
  lowest: bigint;
  highest: bigint;
  figures: number;
  totalCount: bigint;
  rawMinValue: bigint;
  rawMaxValue: bigint;
  normalizingIndexOffset: number;
  conversionRatio: number;
  countsLen: number;
  counts: BigInt64Array;
  ewma?: EwmaState;
}

export interface DecodedHistogramData {
  lowest: bigint;
  highest: bigint;
  figures: number;
  hasTotalCount: boolean;
  totalCount: bigint;
  hasRawMin: boolean;
  rawMinValue: bigint;
  hasRawMax: boolean;
  rawMaxValue: bigint;
  normalizingIndexOffset: number;
  conversionRatio: number;
  countsLen: number;
  sparseCounts: Array<{ index: number; count: bigint }>;
  ewma?: EwmaState;
}

const invalidValue = (message: string) => nodeError(RangeError, 'ERR_INVALID_ARG_VALUE', message);

function writeHead(out: number[], major: number, value: bigint): void {
  const m = major << 5;
  if (value < 24n) {
    out.push(m | Number(value));
    return;
  }
  if (value <= 0xffn) {
    out.push(m | 24, Number(value));
    return;
  }
  if (value <= 0xffffn) {
    out.push(m | 25, Number((value >> 8n) & 0xffn), Number(value & 0xffn));
    return;
  }
  if (value <= 0xffffffffn) {
    out.push(
      m | 26,
      Number((value >> 24n) & 0xffn),
      Number((value >> 16n) & 0xffn),
      Number((value >> 8n) & 0xffn),
      Number(value & 0xffn),
    );
    return;
  }
  out.push(m | 27);
  for (let shift = 56n; shift >= 0n; shift -= 8n) {
    out.push(Number((value >> shift) & 0xffn));
  }
}

function writeFloat64(out: number[], value: number): void {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, false);
  const bytes = new Uint8Array(buf);
  out.push(0xfb);
  for (let i = 0; i < 8; i++) out.push(bytes[i]!);
}

export function encodeHistogramCbor(data: EncodedHistogramData): Uint8Array {
  const out: number[] = [];
  const hasEwma = data.ewma !== undefined;
  writeHead(out, 5, hasEwma ? 12n : 11n);

  writeHead(out, 0, 0n);
  writeHead(out, 0, 1n);

  writeHead(out, 0, 1n);
  writeHead(out, 0, data.lowest);

  writeHead(out, 0, 2n);
  writeHead(out, 0, data.highest);

  writeHead(out, 0, 3n);
  writeHead(out, 0, BigInt(data.figures));

  writeHead(out, 0, 4n);
  writeHead(out, 0, data.totalCount);

  writeHead(out, 0, 5n);
  writeHead(out, 0, data.rawMinValue);

  writeHead(out, 0, 6n);
  writeHead(out, 0, data.rawMaxValue);

  writeHead(out, 0, 7n);
  writeHead(out, 0, BigInt(data.normalizingIndexOffset));

  writeHead(out, 0, 8n);
  writeFloat64(out, data.conversionRatio);

  writeHead(out, 0, 9n);
  writeHead(out, 0, BigInt(data.countsLen));

  const pairs: bigint[] = [];
  let prevIdx = 0;
  let first = true;
  for (let i = 0; i < data.countsLen; i++) {
    const c = data.counts[i]!;
    if (c === 0n) continue;
    if (first) {
      pairs.push(BigInt(i), c);
      first = false;
    } else {
      pairs.push(BigInt(i - prevIdx), c);
    }
    prevIdx = i;
  }
  writeHead(out, 0, 10n);
  writeHead(out, 4, BigInt(pairs.length));
  for (const item of pairs) writeHead(out, 0, item);

  if (data.ewma) {
    writeHead(out, 0, 11n);
    writeHead(out, 5, 5n);
    writeHead(out, 0, 0n);
    writeFloat64(out, data.ewma.alpha);
    writeHead(out, 0, 1n);
    writeFloat64(out, data.ewma.mean);
    writeHead(out, 0, 2n);
    writeFloat64(out, data.ewma.variance);
    writeHead(out, 0, 3n);
    writeFloat64(out, data.ewma.errorRate);
    writeHead(out, 0, 4n);
    writeFloat64(out, data.ewma.threshold);
  }

  return new Uint8Array(out);
}

class CborReader {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  private offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get done(): boolean {
    return this.offset === this.bytes.byteLength;
  }

  private need(count: number): void {
    if (this.offset + count > this.bytes.byteLength) {
      throw invalidValue('Invalid serialized histogram: unexpected end of CBOR payload');
    }
  }

  readHead(): { major: number; info: number; value: bigint } {
    this.need(1);
    const initial = this.bytes[this.offset++]!;
    const major = initial >> 5;
    const info = initial & 0x1f;
    if (info < 24) return { major, info, value: BigInt(info) };
    if (info === 24) {
      this.need(1);
      return { major, info, value: BigInt(this.bytes[this.offset++]!) };
    }
    if (info === 25) {
      this.need(2);
      const val = this.view.getUint16(this.offset, false);
      this.offset += 2;
      return { major, info, value: BigInt(val) };
    }
    if (info === 26) {
      this.need(4);
      const val = this.view.getUint32(this.offset, false);
      this.offset += 4;
      return { major, info, value: BigInt(val) };
    }
    if (info === 27) {
      this.need(8);
      const val = this.view.getBigUint64(this.offset, false);
      this.offset += 8;
      return { major, info, value: val };
    }
    throw invalidValue('Invalid serialized histogram: unsupported CBOR additional info');
  }

  readUint(): bigint {
    const head = this.readHead();
    if (head.major !== 0) {
      throw invalidValue('Invalid serialized histogram: expected unsigned integer');
    }
    return head.value;
  }

  readFloat(): number {
    this.need(1);
    const initial = this.bytes[this.offset++]!;
    if (initial === 0xfb) {
      this.need(8);
      const val = this.view.getFloat64(this.offset, false);
      this.offset += 8;
      return val;
    }
    if (initial === 0xfa) {
      this.need(4);
      const val = this.view.getFloat32(this.offset, false);
      this.offset += 4;
      return val;
    }
    if (initial === 0xf9) {
      this.need(2);
      const half = this.view.getUint16(this.offset, false);
      this.offset += 2;
      return decodeFloat16(half);
    }
    if (initial >> 5 === 0) {
      this.offset -= 1;
      const u = this.readUint();
      return Number(u);
    }
    throw invalidValue('Invalid serialized histogram: expected floating-point number');
  }
}

function decodeFloat16(half: number): number {
  const sign = (half & 0x8000) !== 0 ? -1 : 1;
  const exp = (half >> 10) & 0x1f;
  const frac = half & 0x03ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 0x1f) return frac === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

function requireU32(val: bigint, label: string): number {
  if (val > UINT32_MAX) {
    throw invalidValue(`Invalid serialized histogram: ${label} out of uint32 range`);
  }
  return Number(val);
}

function requireI32(val: bigint, label: string): number {
  if (val > INT32_MAX) {
    throw invalidValue(`Invalid serialized histogram: ${label} out of int32 range`);
  }
  return Number(val);
}

function requireI64(val: bigint, label: string): bigint {
  if (val > INT64_MAX) {
    throw invalidValue(`Invalid serialized histogram: ${label} out of int64 range`);
  }
  return val;
}

export function decodeHistogramCbor(input: unknown): DecodedHistogramData {
  if (!ArrayBuffer.isView(input) || input instanceof DataView) {
    throw invalidArgType('data', 'Uint8Array', input);
  }
  const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const reader = new CborReader(bytes);
  const mapHead = reader.readHead();
  if (mapHead.major !== 5) {
    throw invalidValue('Invalid serialized histogram: expected CBOR map');
  }
  const entryCount = requireU32(mapHead.value, 'map length');
  const seenKeys = new Set<bigint>();

  let version = 1;
  let lowest = 1n;
  let hasHighest = false;
  let highest = 0n;
  let hasFigures = false;
  let figures = 0;
  let hasTotalCount = false;
  let totalCount = 0n;
  let hasRawMin = false;
  let rawMinValue = INT64_MAX;
  let hasRawMax = false;
  let rawMaxValue = 0n;
  let normalizingIndexOffset = 0;
  let conversionRatio = 1;
  let hasCountsLen = false;
  let countsLen = 0;
  const sparseCounts: Array<{ index: number; count: bigint }> = [];
  let ewma: EwmaState | undefined;

  for (let i = 0; i < entryCount; i++) {
    const key = reader.readUint();
    if (seenKeys.has(key)) {
      throw invalidValue(`Invalid serialized histogram: duplicate key ${key}`);
    }
    seenKeys.add(key);

    if (key === 0n) {
      version = requireU32(reader.readUint(), 'version');
      if (version !== 1) {
        throw invalidValue(`Invalid serialized histogram: unsupported version ${version}`);
      }
    } else if (key === 1n) {
      lowest = requireI64(reader.readUint(), 'lowest');
    } else if (key === 2n) {
      hasHighest = true;
      highest = requireI64(reader.readUint(), 'highest');
    } else if (key === 3n) {
      hasFigures = true;
      figures = requireU32(reader.readUint(), 'figures');
    } else if (key === 4n) {
      hasTotalCount = true;
      totalCount = requireI64(reader.readUint(), 'totalCount');
    } else if (key === 5n) {
      hasRawMin = true;
      rawMinValue = requireI64(reader.readUint(), 'minValue');
    } else if (key === 6n) {
      hasRawMax = true;
      rawMaxValue = requireI64(reader.readUint(), 'maxValue');
    } else if (key === 7n) {
      normalizingIndexOffset = requireI32(reader.readUint(), 'normalizingIndexOffset');
    } else if (key === 8n) {
      conversionRatio = reader.readFloat();
      if (!Number.isFinite(conversionRatio) || conversionRatio <= 0) {
        throw invalidValue('Invalid serialized histogram: invalid conversionRatio');
      }
    } else if (key === 9n) {
      hasCountsLen = true;
      countsLen = requireI32(reader.readUint(), 'countsLen');
    } else if (key === 10n) {
      const arrHead = reader.readHead();
      if (arrHead.major !== 4) {
        throw invalidValue('Invalid serialized histogram: counts must be an array');
      }
      const len = requireU32(arrHead.value, 'counts length');
      if (len % 2 !== 0) {
        throw invalidValue('Invalid serialized histogram: counts array must have even length');
      }
      let prevIdx = 0;
      let sum = 0n;
      for (let j = 0; j < len; j += 2) {
        const rawDelta = reader.readUint();
        const delta = requireI32(rawDelta, 'count index delta');
        if (j > 0 && delta === 0) {
          throw invalidValue('Invalid serialized histogram: count indexes must strictly increase');
        }
        const absIdx = j === 0 ? delta : prevIdx + delta;
        if (absIdx > 0x7fffffff) {
          throw invalidValue('Invalid serialized histogram: count index overflow');
        }
        const count = requireI64(reader.readUint(), 'count value');
        if (sum > INT64_MAX - count) {
          throw invalidValue('Invalid serialized histogram: total count overflow');
        }
        sum += count;
        sparseCounts.push({ index: absIdx, count });
        prevIdx = absIdx;
      }
    } else if (key === 11n) {
      const ewmaHead = reader.readHead();
      if (ewmaHead.major !== 5) {
        throw invalidValue('Invalid serialized histogram: EWMA state must be a map');
      }
      const ewmaLen = requireU32(ewmaHead.value, 'EWMA map length');
      const seenEwma = new Set<bigint>();
      const state: EwmaState = {
        alpha: 0,
        mean: 0,
        variance: 0,
        errorRate: 0,
        threshold: 0,
      };
      for (let j = 0; j < ewmaLen; j++) {
        const ek = reader.readUint();
        if (seenEwma.has(ek)) {
          throw invalidValue(`Invalid serialized histogram: duplicate EWMA key ${ek}`);
        }
        seenEwma.add(ek);
        const val = reader.readFloat();
        if (ek === 0n) state.alpha = val;
        else if (ek === 1n) state.mean = val;
        else if (ek === 2n) state.variance = val;
        else if (ek === 3n) state.errorRate = val;
        else if (ek === 4n) state.threshold = val;
        else throw invalidValue(`Invalid serialized histogram: unknown EWMA key ${ek}`);
      }
      ewma = state;
    } else {
      throw invalidValue(`Invalid serialized histogram: unknown key ${key}`);
    }
  }

  if (!reader.done) {
    throw invalidValue('Invalid serialized histogram: trailing bytes in CBOR payload');
  }
  if (!hasHighest || !hasFigures || !hasCountsLen) {
    throw invalidValue('Invalid serialized histogram: missing required metadata fields');
  }
  if (figures < 1 || figures > 5) {
    throw invalidValue('Invalid serialized histogram: figures must be between 1 and 5');
  }
  if (lowest < 1n || highest < 2n * lowest) {
    throw invalidValue('Invalid serialized histogram: invalid lowest/highest range');
  }
  if (countsLen <= 0) {
    throw invalidValue('Invalid serialized histogram: countsLen must be positive');
  }

  let computedTotal = 0n;
  for (const entry of sparseCounts) {
    if (entry.index >= countsLen) {
      throw invalidValue('Invalid serialized histogram: count index exceeds countsLen');
    }
    computedTotal += entry.count;
  }
  if (hasTotalCount && totalCount !== computedTotal) {
    throw invalidValue('Invalid serialized histogram: totalCount does not match counts');
  }

  return {
    lowest,
    highest,
    figures,
    hasTotalCount,
    totalCount: hasTotalCount ? totalCount : computedTotal,
    hasRawMin,
    rawMinValue,
    hasRawMax,
    rawMaxValue,
    normalizingIndexOffset,
    conversionRatio,
    countsLen,
    sparseCounts,
    ewma,
  };
}
