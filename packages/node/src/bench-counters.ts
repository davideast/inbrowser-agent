// Shared, lock-free work counters for instrumented benchmark builds only.
// Keep this module strictly free of imports and top-level side effects so
// esbuild drops it completely when __INBROWSER_BENCH_COUNTERS__ is false.

export const BENCH_COUNTERS_VERSION = 2;
export const BENCH_COUNTERS_GLOBAL = '__inbrowserBenchCounters';

export const BENCH_CONTEXT_REWRITE_SOURCES = 0;
export const BENCH_CONTEXT_REWRITE_PARSED = 1;
export const BENCH_CONTEXT_REWRITE_REWRITTEN = 2;
export const BENCH_CONTEXT_REWRITE_BYTES_IN = 3;
export const BENCH_CONTEXT_REWRITE_BYTES_OUT = 4;
export const BENCH_GUEST_PROCESSES_STARTED = 5;
export const BENCH_GUEST_THREADS_STARTED = 6;
export const BENCH_MODULES_SERVED = 7;
const BENCH_PATH_TABLE_OVERFLOW = 8;
const SCALAR_SLOT_COUNT = 9;

export const BENCH_SCALAR_NAMES = [
  'context_rewrite_sources',
  'context_rewrite_parsed',
  'context_rewrite_rewritten',
  'context_rewrite_bytes_in',
  'context_rewrite_bytes_out',
  'guest_processes_started',
  'guest_threads_started',
  'modules_served',
] as const;

export type BenchScalarName = (typeof BENCH_SCALAR_NAMES)[number];

// Every blocking kernel syscall op (kernel.ts) plus the two blocking host-page
// queries and a trailing `other` bucket. Must stay <= 64 (6-bit packed index).
export const BENCH_SYSCALL_OPS = [
  'fs.constants',
  'fs.accessSync',
  'fs.readFileSync',
  'fs.writeFileSync',
  'fs.appendFileSync',
  'fs.copyFileSync',
  'fs.chmodSync',
  'fs.fchmodSync',
  'fs.statSync',
  'fs.statfsSync',
  'fs.lstatSync',
  'fs.mkdirSync',
  'fs.readdirSync',
  'fs.renameSync',
  'fs.unlinkSync',
  'fs.rmdirSync',
  'fs.rmSync',
  'fs.existsSync',
  'fs.realpathSync',
  'fs.readlinkSync',
  'fs.symlinkSync',
  'fs.openSync',
  'fs.closeSync',
  'fs.readSync',
  'fs.writeSync',
  'fs.fstatSync',
  'fs.ftruncateSync',
  'fs.lseekSync',
  'fs.linkSync',
  'fs.utimesSync',
  'fs.lutimesSync',
  'fs.futimesSync',
  'stdin.rawMode',
  'stdin.close',
  'stdin.write',
  'stdin.read',
  'lseek',
  'fd.getAppend',
  'fd.pollRead',
  'wasi.validateMoved',
  'stdio.prepare',
  'watch.ack',
  'watch',
  'unwatch',
  'listen',
  'proc.allocPid',
  'closeServer',
  'host.pageMemory',
  'host.processKill',
  'other',
] as const;

const OTHER_OP_INDEX = 49;

const META_EPOCH = 0;
const META_NEXT_EPOCH = 1;
const META_EPOCH_OVERFLOW = 2;
const META_TABLE_SLOTS = 3;
const META_SLOTS = 4;

export const BENCH_MAX_EPOCH = 63;
const EPOCH_COUNT = 64;
const EPOCH_STRIDE = 64;
const TABLE_OFFSET = META_SLOTS + EPOCH_COUNT * EPOCH_STRIDE;
export const DEFAULT_BENCH_PATH_TABLE_SLOTS = 1 << 18;
const MAX_PROBE = 256;

const OP_MASK = 0x3fn;
const HASH_MASK = 0xfffffffffffffn;

export interface BenchPhaseCounts {
  scalars: Record<BenchScalarName, number>;
  syscalls: Record<string, number>;
  syscallsTotal: number;
  distinctPaths: Record<string, number>;
  pathTableOverflow: number;
  epochOverflow: number;
}

export interface BenchCountersMeta {
  currentEpoch: number;
  nextEpoch: number;
  maxEpoch: number;
  epochOverflow: number;
  pathTableSlots: number;
  pathTableUsed: number;
}

export interface BenchCountersHandle {
  readonly version: number;
  currentEpoch(): number;
  advanceEpoch(): number;
  setIdle(): void;
  readEpochs(epochs: readonly number[]): BenchPhaseCounts;
  readMeta(): BenchCountersMeta;
}

interface InstalledState {
  buffer: SharedArrayBuffer;
  view: BigUint64Array;
  tableSlots: number;
  tableMask: number;
  maxProbe: number;
  opIndex: Map<string, number>;
  add: typeof Atomics.add;
  load: typeof Atomics.load;
  store: typeof Atomics.store;
  compareExchange: typeof Atomics.compareExchange;
}

let active: InstalledState | null = null;
let cachedOpIndex: Map<string, number> | null = null;
let cachedEncoder: TextEncoder | null = null;

function getOpIndex(): Map<string, number> {
  if (cachedOpIndex !== null) return cachedOpIndex;
  const map = new Map<string, number>();
  for (let i = 0; i < BENCH_SYSCALL_OPS.length; i++) {
    map.set(BENCH_SYSCALL_OPS[i]!, i);
  }
  cachedOpIndex = map;
  return map;
}

function isPowerOfTwo(value: number): boolean {
  return Number.isInteger(value) && value >= 4 && (value & (value - 1)) === 0;
}

export function createBenchCountersBuffer(
  pathTableSlots = DEFAULT_BENCH_PATH_TABLE_SLOTS,
): SharedArrayBuffer {
  if (!isPowerOfTwo(pathTableSlots)) {
    throw new RangeError(`pathTableSlots must be a power of two >= 4 (got ${pathTableSlots})`);
  }
  if (
    BENCH_SCALAR_NAMES.length + 1 !== SCALAR_SLOT_COUNT ||
    BENCH_SYSCALL_OPS.length !== OTHER_OP_INDEX + 1 ||
    SCALAR_SLOT_COUNT + BENCH_SYSCALL_OPS.length > EPOCH_STRIDE
  ) {
    throw new RangeError('Bench counter slot layout mismatch');
  }
  const buffer = new SharedArrayBuffer((TABLE_OFFSET + pathTableSlots) * 8);
  const view = new BigUint64Array(buffer);
  Atomics.store(view, META_TABLE_SLOTS, BigInt(pathTableSlots));
  return buffer;
}

export function installBenchCounters(buffer: unknown): boolean {
  if (typeof SharedArrayBuffer !== 'function' || !(buffer instanceof SharedArrayBuffer)) {
    return false;
  }
  if (buffer.byteLength < (TABLE_OFFSET + 4) * 8 || buffer.byteLength % 8 !== 0) {
    return false;
  }
  const view = new BigUint64Array(buffer);
  const tableSlots = Number(Atomics.load(view, META_TABLE_SLOTS));
  if (!isPowerOfTwo(tableSlots) || view.length < TABLE_OFFSET + tableSlots) {
    return false;
  }
  // Capture Atomics methods before any guest code runs in this realm.
  active = {
    buffer,
    view,
    tableSlots,
    tableMask: tableSlots - 1,
    maxProbe: Math.min(MAX_PROBE, tableSlots),
    opIndex: getOpIndex(),
    add: Atomics.add,
    load: Atomics.load,
    store: Atomics.store,
    compareExchange: Atomics.compareExchange,
  };
  return true;
}

export function getBenchCountersBuffer(): SharedArrayBuffer | undefined {
  return active?.buffer;
}

function fmix32(value: number): number {
  let h = value | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function recordDistinctPath(
  state: InstalledState,
  epoch: number,
  opIdx: number,
  path: string,
): void {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca77);
  }
  h1 = fmix32(h1 ^ path.length);
  h2 = fmix32(h2 ^ Math.imul(path.length, 0x27d4eb2d));
  const hash52 = (BigInt(h1 & 0xfffff) << 32n) | BigInt(h2);
  // epoch is 1..63 (6 bits), opIdx is 0..63 (6 bits), so key is never 0n.
  const key = (BigInt(epoch) << 58n) | (BigInt(opIdx) << 52n) | hash52;
  const seed = fmix32(h1 ^ h2 ^ Math.imul(epoch, 0x9e3779b1) ^ Math.imul(opIdx + 1, 0x85ebca6b));
  const { view, tableMask, maxProbe, load, compareExchange, add } = state;
  for (let probe = 0; probe < maxProbe; probe++) {
    const slot = TABLE_OFFSET + ((seed + probe) & tableMask);
    const existing = load(view, slot);
    if (existing === key) return;
    if (existing === 0n) {
      const prev = compareExchange(view, slot, 0n, key);
      if (prev === 0n || prev === key) return;
    }
  }
  add(view, META_SLOTS + epoch * EPOCH_STRIDE + BENCH_PATH_TABLE_OVERFLOW, 1n);
}

export function recordBenchCounter(slot: number, delta = 1): void {
  const state = active;
  if (state === null || delta <= 0) return;
  const epoch = Number(state.load(state.view, META_EPOCH));
  state.add(state.view, META_SLOTS + epoch * EPOCH_STRIDE + slot, BigInt(delta));
}

export function recordBenchUtf8Bytes(slot: number, text: string): void {
  const state = active;
  if (state === null || text.length === 0) return;
  if (cachedEncoder === null) cachedEncoder = new TextEncoder();
  const bytes = cachedEncoder.encode(text).length;
  if (bytes <= 0) return;
  const epoch = Number(state.load(state.view, META_EPOCH));
  state.add(state.view, META_SLOTS + epoch * EPOCH_STRIDE + slot, BigInt(bytes));
}

export function recordBenchSyscall(op: string, args?: readonly unknown[]): void {
  const state = active;
  if (state === null) return;
  const opIdx = state.opIndex.get(op) ?? OTHER_OP_INDEX;
  const epoch = Number(state.load(state.view, META_EPOCH));
  state.add(state.view, META_SLOTS + epoch * EPOCH_STRIDE + SCALAR_SLOT_COUNT + opIdx, 1n);
  if (epoch === 0 || !args) return;
  const candidate = op === 'watch' ? args[1] : args[0];
  if (
    typeof candidate === 'string' &&
    (op.startsWith('fs.') || op === 'watch' || op === 'wasi.validateMoved')
  ) {
    recordDistinctPath(state, epoch, opIdx, candidate);
  }
}

export function createBenchCountersHandle(buffer: SharedArrayBuffer): BenchCountersHandle {
  const view = new BigUint64Array(buffer);
  const tableSlots = Number(Atomics.load(view, META_TABLE_SLOTS));
  if (!isPowerOfTwo(tableSlots) || view.length < TABLE_OFFSET + tableSlots) {
    throw new RangeError('Invalid bench counters SharedArrayBuffer');
  }
  return {
    version: BENCH_COUNTERS_VERSION,
    currentEpoch(): number {
      return Number(Atomics.load(view, META_EPOCH));
    },
    advanceEpoch(): number {
      const next = Number(Atomics.add(view, META_NEXT_EPOCH, 1n)) + 1;
      if (next > BENCH_MAX_EPOCH) {
        Atomics.add(view, META_EPOCH_OVERFLOW, 1n);
        Atomics.store(view, META_EPOCH, BigInt(BENCH_MAX_EPOCH));
        return BENCH_MAX_EPOCH;
      }
      Atomics.store(view, META_EPOCH, BigInt(next));
      return next;
    },
    setIdle(): void {
      Atomics.store(view, META_EPOCH, 0n);
    },
    readEpochs(epochs: readonly number[]): BenchPhaseCounts {
      const unique: number[] = [];
      const wanted = new Uint8Array(EPOCH_COUNT);
      for (const raw of epochs) {
        if (Number.isInteger(raw) && raw >= 0 && raw <= BENCH_MAX_EPOCH && wanted[raw] === 0) {
          wanted[raw] = 1;
          unique.push(raw);
        }
      }
      const scalars = {} as Record<BenchScalarName, number>;
      for (let i = 0; i < BENCH_SCALAR_NAMES.length; i++) {
        let sum = 0n;
        for (const epoch of unique) {
          sum += Atomics.load(view, META_SLOTS + epoch * EPOCH_STRIDE + i);
        }
        scalars[BENCH_SCALAR_NAMES[i]!] = Number(sum);
      }
      let overflow = 0n;
      for (const epoch of unique) {
        overflow += Atomics.load(
          view,
          META_SLOTS + epoch * EPOCH_STRIDE + BENCH_PATH_TABLE_OVERFLOW,
        );
      }
      const syscalls: Record<string, number> = {};
      let syscallsTotal = 0;
      for (let i = 0; i < BENCH_SYSCALL_OPS.length; i++) {
        let sum = 0n;
        for (const epoch of unique) {
          sum += Atomics.load(view, META_SLOTS + epoch * EPOCH_STRIDE + SCALAR_SLOT_COUNT + i);
        }
        if (sum > 0n) {
          const count = Number(sum);
          syscalls[BENCH_SYSCALL_OPS[i]!] = count;
          syscallsTotal += count;
        }
      }
      const distinctPaths: Record<string, number> = {};
      const activeEpochs = unique.filter((epoch) => epoch > 0);
      if (activeEpochs.length === 1) {
        const target = BigInt(activeEpochs[0]!);
        const counts = new Uint32Array(BENCH_SYSCALL_OPS.length);
        for (let i = 0; i < tableSlots; i++) {
          const key = Atomics.load(view, TABLE_OFFSET + i);
          if (key === 0n || key >> 58n !== target) continue;
          const opIdx = Number((key >> 52n) & OP_MASK);
          if (opIdx < counts.length) counts[opIdx]!++;
        }
        for (let i = 0; i < counts.length; i++) {
          if (counts[i]! > 0) distinctPaths[BENCH_SYSCALL_OPS[i]!] = counts[i]!;
        }
      } else if (activeEpochs.length > 1) {
        const sets: Array<Set<bigint> | undefined> = new Array(BENCH_SYSCALL_OPS.length);
        for (let i = 0; i < tableSlots; i++) {
          const key = Atomics.load(view, TABLE_OFFSET + i);
          if (key === 0n) continue;
          const epoch = Number(key >> 58n);
          if (wanted[epoch] === 0) continue;
          const opIdx = Number((key >> 52n) & OP_MASK);
          if (opIdx >= sets.length) continue;
          let set = sets[opIdx];
          if (!set) {
            set = new Set<bigint>();
            sets[opIdx] = set;
          }
          set.add(key & HASH_MASK);
        }
        for (let i = 0; i < sets.length; i++) {
          const set = sets[i];
          if (set && set.size > 0) distinctPaths[BENCH_SYSCALL_OPS[i]!] = set.size;
        }
      }
      return {
        scalars,
        syscalls,
        syscallsTotal,
        distinctPaths,
        pathTableOverflow: Number(overflow),
        epochOverflow: Number(Atomics.load(view, META_EPOCH_OVERFLOW)),
      };
    },
    readMeta(): BenchCountersMeta {
      let used = 0;
      for (let i = 0; i < tableSlots; i++) {
        if (Atomics.load(view, TABLE_OFFSET + i) !== 0n) used++;
      }
      return {
        currentEpoch: Number(Atomics.load(view, META_EPOCH)),
        nextEpoch: Number(Atomics.load(view, META_NEXT_EPOCH)),
        maxEpoch: BENCH_MAX_EPOCH,
        epochOverflow: Number(Atomics.load(view, META_EPOCH_OVERFLOW)),
        pathTableSlots: tableSlots,
        pathTableUsed: used,
      };
    },
  };
}

export function exposeHostBenchCounters(): void {
  if (typeof SharedArrayBuffer !== 'function') return;
  const host = globalThis as Record<string, unknown>;
  if (active === null) {
    const buffer = createBenchCountersBuffer();
    installBenchCounters(buffer);
  }
  if (active !== null && host[BENCH_COUNTERS_GLOBAL] === undefined) {
    Object.defineProperty(host, BENCH_COUNTERS_GLOBAL, {
      value: createBenchCountersHandle(active.buffer),
      configurable: false,
      enumerable: false,
      writable: false,
    });
  }
}
