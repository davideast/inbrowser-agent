import { EventEmitter } from 'events';
import { captured } from './context-hook';
import { nodeError } from './node-errors';
import { VERSION, fault, record } from './protocol';
import { resourceLimits } from './resource-policy';
import {
  CLONE_ERROR_CTORS,
  isCloneableError,
  isUnsupportedExoticObject,
  snapshotThreadValue,
  unboxPrimitive,
} from './thread-clone';
import { offerUncaught } from './uncaught-hook';
import {
  NativeBroadcastChannel,
  NativeMessageChannel,
  assertTransferableAllowed,
  isNativeMessagePort,
  isSharedWasmMemory,
  isThreadPort,
  isWasmMemory,
  isWasmModule,
  markMovedThreadPort,
  matchCustomClone,
  registerStructuredClonePortHandler,
  registerThreadPortClosedCheck,
  registerThreadPortMover,
  registerThreadPortReceiver,
} from './worker-threads-marks';

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);
const noop = () => {};

// Shared lazy MessageChannel macrotask queue for MessagePort drains so chained
// port deliveries avoid Chromium's 4 ms nested setTimeout(0) clamp while keeping
// per-turn fairness and microtask interleaving.
let drainQueue: Array<() => void> = [];
let drainChannel: MessageChannel | null = null;
let drainPosted = false;

const flushDrainQueue = () => {
  drainPosted = false;
  if (drainQueue.length === 0) return;
  const batch = drainQueue;
  drainQueue = [];
  for (let i = 0; i < batch.length; i++) {
    batch[i]();
  }
};

const enqueueAsyncDrain = (fn: () => void) => {
  drainQueue.push(fn);
  if (drainPosted) return;
  if (drainChannel === null && typeof NativeMessageChannel === 'function') {
    const ch = new NativeMessageChannel();
    ch.port1.onmessage = flushDrainQueue;
    drainChannel = ch;
  }
  drainPosted = true;
  if (drainChannel !== null) {
    drainChannel.port2.postMessage(undefined);
  } else {
    hostSetTimeout(flushDrainQueue, 0);
  }
};

interface MovedThreadPort {
  api: object;
  control: ThreadPortControl;
  stop: () => void;
}

interface PendingEntry {
  size: number;
  transferSize: number;
}

interface IncomingEntry {
  id: number;
  value: unknown;
  size: number;
  transferSize: number;
  needsAck: boolean;
  nestedPorts: object[];
  rawNativePorts: MessagePort[];
  transferBuffers: ArrayBuffer[];
}

export interface SerializedIncoming {
  id: number;
  value: unknown;
  needsAck: boolean;
  transferBuffers: ArrayBuffer[];
  rawNativePorts: MessagePort[];
}

export interface SerializedPortState {
  id: number;
  lastId: number;
  peerClosed: boolean;
  peerTid?: number;
  peerTidConfirmed?: boolean;
  pending: Array<{ id: number; size: number; transferSize: number }>;
  incoming: SerializedIncoming[];
}

interface DetachContext {
  nativeTransfer: Transferable[];
  threadPorts: MessagePort[];
  portStates: SerializedPortState[];
  targetTid?: number;
  targetExact: boolean;
  pairedStates: Map<ThreadPortControl, SerializedPortState>;
}

interface ThreadPortControl {
  readonly transferable: boolean;
  isSamePort(other: MessagePort): boolean;
  isDetachedOrClosed(): boolean;
  detachForTransfer(ctx: DetachContext): MessagePort;
  relocateLocal(retain: () => void, release: () => void, emitClose?: boolean): MovedThreadPort;
  moveLocal(emitClose?: boolean): MovedThreadPort;
  enqueueLocal(entry: IncomingEntry): void;
  pushHydrated(entry: IncomingEntry): void;
  finishHydrate(announceOwner?: boolean): void;
  ackSent(msgId: number): void;
  attachForNative(): void;
  setPeerTid(tid: number | undefined, confirmed: boolean): void;
  notifyPeerClose(): void;
  markInTransit(value: boolean): void;
  closeForDrop(): void;
  setPeer(peer: ThreadPortControl): void;
  clearPeer(): void;
}

export interface ThreadPortOptions {
  lazy?: boolean;
  transferable?: boolean;
  initialId?: number;
  initialLastId?: number;
  initialPeerClosed?: boolean;
  initialPeerTid?: number;
  initialPeerTidConfirmed?: boolean;
  initialPending?: ReadonlyArray<{ id: number; size: number; transferSize: number }>;
  sentCounter?: { value: number };
  wrapRetain?: () => void;
  wrapRelease?: () => void;
}

export interface PreparedThreadTransfer {
  readonly size: number;
  readonly transferSize: number;
  commit(
    targetTid?: number,
    targetExact?: boolean,
  ): {
    wireValue: unknown;
    nativeTransfer: Transferable[];
    threadPorts: MessagePort[];
    transferBuffers: ArrayBuffer[];
    portStates: SerializedPortState[];
  };
  commitLocal(
    retain: () => void,
    release: () => void,
  ): {
    value: unknown;
    transferBuffers: ArrayBuffer[];
    nestedPorts: object[];
    rawNativePorts: MessagePort[];
  };
  discard(): void;
}

const threadPortControls = new WeakMap<object, ThreadPortControl>();
const liveRemotePorts = new Set<() => void>();
const PORT_TOKEN_KEY = `__inbrowserPortToken_${Math.random().toString(36).slice(2)}`;
let threadPortCtor: unknown;
let threadPortWarn: ((message: string) => void) | undefined;

export function setThreadPortConstructor(ctor: unknown): void {
  threadPortCtor = ctor;
}

export function setThreadPortWarn(fn: ((message: string) => void) | undefined): void {
  threadPortWarn = fn;
}

interface PortLiveness {
  readonly scope: string;
  readonly tid: number;
  readonly dead: Set<number>;
  readonly watchers: Set<(deadTid: number) => void>;
  channel: BroadcastChannel | undefined;
  closed: boolean;
}

let currentLiveness: PortLiveness | undefined;

export function ensureLivenessChannel(): void {
  const live = currentLiveness;
  if (!live || live.closed || live.channel || !NativeBroadcastChannel) return;
  try {
    const channel = new NativeBroadcastChannel(`ibdead:${live.scope}`);
    channel.onmessage = (ev: MessageEvent<unknown>) => {
      const data = ev.data;
      if (
        record(data) &&
        typeof data.dead === 'number' &&
        Number.isSafeInteger(data.dead) &&
        data.dead > 0
      ) {
        if (live.dead.has(data.dead)) return;
        live.dead.add(data.dead);
        for (const fn of Array.from(live.watchers)) fn(data.dead);
      }
    };
    live.channel = channel;
  } catch {
    // Best effort.
  }
}

/** Tracks ungracefully terminated peer threads in a process tree for close propagation. */
export function installPortLiveness(scope: string, tid: number): void {
  if (currentLiveness) {
    currentLiveness.closed = true;
    try {
      currentLiveness.channel?.close();
    } catch {
      // Best effort.
    }
  }
  currentLiveness = {
    scope,
    tid,
    dead: new Set<number>(),
    watchers: new Set<(deadTid: number) => void>(),
    channel: undefined,
    closed: false,
  };
  if (tid > 0) ensureLivenessChannel();
}

export function markThreadDead(tid: number, broadcast = true): void {
  if (!currentLiveness || !Number.isSafeInteger(tid) || tid <= 0) return;
  const isNew = !currentLiveness.dead.has(tid);
  if (isNew) currentLiveness.dead.add(tid);
  if (broadcast) ensureLivenessChannel();
  if (broadcast && currentLiveness.channel) {
    try {
      currentLiveness.channel.postMessage({ dead: tid });
    } catch {
      // Channel closed.
    }
  }
  if (isNew) {
    for (const fn of Array.from(currentLiveness.watchers)) fn(tid);
  }
}

/** Best-effort close notification for all live non-local ports during worker exit. */
export function closeAllThreadPortsOnExit(): void {
  const fns = Array.from(liveRemotePorts);
  liveRemotePorts.clear();
  for (const fn of fns) {
    try {
      fn();
    } catch {
      // Ignore failures during teardown.
    }
  }
  if (currentLiveness) {
    currentLiveness.closed = true;
    if (currentLiveness.channel) {
      try {
        currentLiveness.channel.onmessage = null;
        currentLiveness.channel.close();
      } catch {
        // Best effort.
      }
      currentLiveness.channel = undefined;
    }
  }
}

function isLeafCloneObject(value: object): boolean {
  return (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value) ||
    value instanceof Date ||
    value instanceof RegExp ||
    (typeof Blob === 'function' && value instanceof Blob) ||
    (typeof CryptoKey === 'function' && value instanceof CryptoKey) ||
    (typeof DOMException === 'function' && value instanceof DOMException) ||
    isWasmMemory(value) ||
    isWasmModule(value) ||
    unboxPrimitive(value) !== undefined ||
    isNativeMessagePort(value) ||
    isThreadPort(value)
  );
}

function rewriteGraph(
  root: unknown,
  resolve: (node: object) => object | undefined,
  flattenInstances = false,
): unknown {
  const seen = new Map<object, unknown>();
  const walk = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    const replaced = resolve(value);
    if (replaced !== undefined) return replaced;
    if (seen.has(value)) return seen.get(value);
    if (isLeafCloneObject(value)) return value;
    if (isCloneableError(value)) {
      if (!Object.hasOwn(value, 'cause')) {
        seen.set(value, value);
        return value;
      }
      const rawName: unknown = value.name;
      const ctorName =
        typeof rawName === 'string' && Object.hasOwn(CLONE_ERROR_CTORS, rawName)
          ? rawName
          : 'Error';
      const Ctor = CLONE_ERROR_CTORS[ctorName] ?? Error;
      const out = Object.hasOwn(value, 'message') ? new Ctor(String(value.message)) : new Ctor();
      if (typeof value.stack === 'string') out.stack = value.stack;
      seen.set(value, out);
      Object.defineProperty(out, 'cause', {
        value: walk(Reflect.get(value, 'cause')),
        writable: true,
        enumerable: false,
        configurable: true,
      });
      return out;
    }
    if (value instanceof Map) {
      const out = new Map<unknown, unknown>();
      seen.set(value, out);
      for (const [key, item] of value) {
        out.set(walk(key), walk(item));
      }
      return out;
    }
    if (value instanceof Set) {
      const out = new Set<unknown>();
      seen.set(value, out);
      for (const item of value) {
        out.add(walk(item));
      }
      return out;
    }
    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length);
      seen.set(value, out);
      for (const key of Object.keys(value)) {
        Object.defineProperty(out, key, {
          value: walk(Reflect.get(value, key)),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    const proto = Object.getPrototypeOf(value);
    if (
      proto === Object.prototype ||
      proto === null ||
      (flattenInstances && !isUnsupportedExoticObject(value))
    ) {
      const out: object = proto === null ? Object.create(null) : {};
      seen.set(value, out);
      for (const key of Object.keys(value)) {
        if (flattenInstances && !Object.hasOwn(value, key)) continue;
        Object.defineProperty(out, key, {
          value: walk(Reflect.get(value, key)),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    return value;
  };
  return walk(root);
}

function collectIterable(value: Iterable<unknown>): unknown[] {
  const out: unknown[] = [];
  for (const item of value) {
    if (out.length >= 65536) throw fault('E2BIG', 'Transfer list exceeds limit');
    out.push(item);
  }
  return out;
}

function normalizeTransferList(transfer: unknown, forPostMessage: boolean): unknown[] {
  if (transfer === undefined || transfer === null) return [];
  if (forPostMessage) {
    if (typeof transfer !== 'object' && typeof transfer !== 'function') {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'Optional transferList argument must be an iterable',
      );
    }
    if (Array.isArray(transfer)) {
      const out: unknown[] = [];
      for (let i = 0; i < transfer.length; i++) {
        if (out.length >= 65536) throw fault('E2BIG', 'Transfer list exceeds limit');
        out.push(transfer[i]);
      }
      return out;
    }
    if (typeof Reflect.get(transfer, Symbol.iterator) === 'function') {
      // Invariant: iterable protocol checked above.
      return collectIterable(transfer as Iterable<unknown>);
    }
    const inner: unknown = Reflect.get(transfer, 'transfer');
    if (inner === undefined) return [];
    if (Array.isArray(inner)) {
      const out: unknown[] = [];
      for (let i = 0; i < inner.length; i++) {
        if (out.length >= 65536) throw fault('E2BIG', 'Transfer list exceeds limit');
        out.push(inner[i]);
      }
      return out;
    }
    if (typeof inner === 'object' && inner !== null) {
      const iterMethod: unknown = Reflect.get(inner, Symbol.iterator);
      if (typeof iterMethod === 'function') {
        const iterator: unknown = Reflect.apply(iterMethod, inner, []);
        if (
          typeof iterator === 'object' &&
          iterator !== null &&
          typeof Reflect.get(iterator, 'next') === 'function'
        ) {
          const out: unknown[] = [];
          const nextFn = Reflect.get(iterator, 'next') as () => unknown;
          for (;;) {
            const step = Reflect.apply(nextFn, iterator, []);
            if (typeof step !== 'object' || step === null) {
              throw new TypeError('Iterator result is not an object');
            }
            if (Reflect.get(step, 'done')) break;
            if (out.length >= 65536) throw fault('E2BIG', 'Transfer list exceeds limit');
            out.push(Reflect.get(step, 'value'));
          }
          return out;
        }
      }
    }
    throw nodeError(
      TypeError,
      'ERR_INVALID_ARG_TYPE',
      'Optional options.transfer argument must be an iterable',
    );
  }
  if (
    typeof transfer === 'object' &&
    (Array.isArray(transfer) || typeof Reflect.get(transfer, Symbol.iterator) === 'function')
  ) {
    // Invariant: iterable protocol checked above.
    return collectIterable(transfer as Iterable<unknown>);
  }
  throw new DOMException('Found invalid value in transferList.', 'DataCloneError');
}

/** Validate and snapshot a message plus its transferList without detaching ports yet. */
export function prepareThreadTransfer(
  value: unknown,
  transfer: unknown = [],
  sourcePort?: MessagePort,
  forPostMessage = sourcePort !== undefined,
): PreparedThreadTransfer {
  const list = normalizeTransferList(transfer, forPostMessage);
  assertTransferableAllowed(list);
  const transferLimit = resourceLimits().child.threadTransferBytes;
  let transferBytesTotal = 0;
  const seen = new Set<object>();
  for (const item of list) {
    if (item === null || typeof item !== 'object') {
      throw new DOMException('Found invalid value in transferList.', 'DataCloneError');
    }
    if (seen.has(item)) {
      const what =
        isThreadPort(item) || isNativeMessagePort(item)
          ? 'MessagePort'
          : item instanceof ArrayBuffer
            ? 'ArrayBuffer'
            : 'entry.';
      throw new DOMException(`Transfer list contains duplicate ${what}`, 'DataCloneError');
    }
    seen.add(item);
    if (item instanceof ArrayBuffer) {
      if (Reflect.get(item, 'detached') === true) {
        throw new DOMException(
          'ArrayBuffer in transfer list is already detached.',
          'DataCloneError',
        );
      }
      transferBytesTotal += item.byteLength;
      if (item.byteLength > transferLimit || transferBytesTotal > transferLimit)
        throw fault('E2BIG', `Thread transfer exceeds ${transferLimit} byte limit`, {
          limit: transferLimit,
          actual: transferBytesTotal,
        });
    } else if (isThreadPort(item)) {
      const control = threadPortControls.get(item);
      if (!control || !control.transferable) {
        throw new DOMException('Cannot transfer object of unsupported type.', 'DataCloneError');
      }
      if (sourcePort && control.isSamePort(sourcePort)) {
        throw new DOMException('Transfer list contains source port', 'DataCloneError');
      }
      if (control.isDetachedOrClosed()) {
        throw new DOMException(
          'MessagePort in transfer list is already detached',
          'DataCloneError',
        );
      }
    } else if (isNativeMessagePort(item)) {
      if (sourcePort && item === sourcePort) {
        throw new DOMException('Transfer list contains source port', 'DataCloneError');
      }
    } else {
      throw new DOMException('Found invalid value in transferList.', 'DataCloneError');
    }
  }
  const snapshot = snapshotThreadValue(value, list);
  // Accessors invoked during snapshotting may have detached an ArrayBuffer or closed/transferred a port.
  for (const item of seen) {
    if (item instanceof ArrayBuffer) {
      if (Reflect.get(item, 'detached') === true) {
        throw new DOMException(
          'ArrayBuffer in transfer list is already detached.',
          'DataCloneError',
        );
      }
    } else if (isThreadPort(item) && threadPortControls.get(item)?.isDetachedOrClosed()) {
      throw new DOMException('MessagePort in transfer list is already detached', 'DataCloneError');
    }
  }
  const measured = measureThreadValue(snapshot, seen, list);
  return {
    size: measured.bytes,
    transferSize: measured.transferBytes,
    commit(targetTid, targetExact = false) {
      const portMap = new Map<object, MessagePort>();
      const transferBuffers: ArrayBuffer[] = [];
      const ctx: DetachContext = {
        nativeTransfer: [],
        threadPorts: [],
        portStates: [],
        targetTid,
        targetExact,
        pairedStates: new Map(),
      };
      for (const item of seen) {
        if (item instanceof ArrayBuffer) {
          ctx.nativeTransfer.push(item);
          transferBuffers.push(item);
        } else if (isThreadPort(item)) {
          const control = threadPortControls.get(item)!;
          const nativePort = control.detachForTransfer(ctx);
          portMap.set(item, nativePort);
        } else if (isNativeMessagePort(item)) {
          ctx.nativeTransfer.push(item);
        }
      }
      const wireValue =
        portMap.size > 0 ? rewriteGraph(snapshot, (node) => portMap.get(node)) : snapshot;
      return {
        wireValue,
        nativeTransfer: ctx.nativeTransfer,
        threadPorts: ctx.threadPorts,
        transferBuffers,
        portStates: ctx.portStates,
      };
    },
    commitLocal(retain, release) {
      const arrayBuffers: ArrayBuffer[] = [];
      const threadInputs: object[] = [];
      const rawInputs: MessagePort[] = [];
      for (const item of seen) {
        if (item instanceof ArrayBuffer) arrayBuffers.push(item);
        else if (isThreadPort(item)) threadInputs.push(item);
        else if (isNativeMessagePort(item)) rawInputs.push(item);
      }
      // Clone/transfer native payloads before relocating thread ports so a detached
      // raw native port or other clone failure leaves source wrappers intact.
      let baseValue = snapshot;
      let movedBuffers: ArrayBuffer[] = [];
      let rawNativePorts: MessagePort[] = [];
      const needsNativeClone = arrayBuffers.length > 0 || rawInputs.length > 0 || measured.hasWasm;
      const tokenized = needsNativeClone && threadInputs.length > 0;
      if (needsNativeClone) {
        const portToIdx = new Map<object, number>();
        for (let i = 0; i < threadInputs.length; i++) portToIdx.set(threadInputs[i], i);
        const withTokens = tokenized
          ? rewriteGraph(snapshot, (node) => {
              const idx = portToIdx.get(node);
              return idx === undefined ? undefined : { [PORT_TOKEN_KEY]: idx };
            })
          : snapshot;
        const cloned = structuredClone([withTokens, arrayBuffers, rawInputs], {
          transfer: [...arrayBuffers, ...rawInputs],
        }) as [unknown, ArrayBuffer[], MessagePort[]];
        baseValue = cloned[0];
        movedBuffers = cloned[1];
        rawNativePorts = cloned[2];
      }
      const portMap = new Map<object, object>();
      const allMoved: MovedThreadPort[] = [];
      for (const item of threadInputs) {
        const moved = threadPortControls.get(item)!.relocateLocal(retain, release);
        portMap.set(item, moved.api);
        allMoved.push(moved);
      }
      const usedMoved = new Set<object>();
      let localValue = baseValue;
      if (tokenized) {
        localValue = rewriteGraph(baseValue, (node) => {
          if (
            Object.getPrototypeOf(node) === Object.prototype &&
            Object.hasOwn(node, PORT_TOKEN_KEY)
          ) {
            const idx = Reflect.get(node, PORT_TOKEN_KEY);
            if (typeof idx === 'number' && idx >= 0 && idx < allMoved.length) {
              const api = allMoved[idx].api;
              usedMoved.add(api);
              return api;
            }
          }
          return undefined;
        });
      } else if (portMap.size > 0) {
        localValue = rewriteGraph(baseValue, (node) => {
          const replacement = portMap.get(node);
          if (replacement !== undefined) usedMoved.add(replacement);
          return replacement;
        });
      }
      const nestedPorts: object[] = [];
      for (const moved of allMoved) {
        if (usedMoved.has(moved.api)) nestedPorts.push(moved.api);
        else moved.control.closeForDrop();
      }
      return { value: localValue, transferBuffers: movedBuffers, nestedPorts, rawNativePorts };
    },
    discard() {
      const abs: ArrayBuffer[] = [];
      for (const item of seen) {
        if (item instanceof ArrayBuffer) abs.push(item);
        else if (isThreadPort(item)) {
          const ctrl = threadPortControls.get(item);
          if (ctrl && !ctrl.isDetachedOrClosed()) {
            ctrl.relocateLocal(noop, noop).control.closeForDrop();
          }
        } else if (isNativeMessagePort(item)) {
          try {
            const moved = structuredClone(item, { transfer: [item] });
            moved.close();
          } catch {
            try {
              item.close();
            } catch {
              // Best effort.
            }
          }
        }
      }
      if (abs.length > 0) {
        try {
          structuredClone(null, { transfer: abs });
        } catch {
          // Best-effort detach.
        }
      }
    },
  };
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parsePortState(raw: unknown, maxMessages: number): SerializedPortState | undefined {
  if (!record(raw)) return undefined;
  if (!isNonNegSafeInt(raw.id) || !isNonNegSafeInt(raw.lastId)) return undefined;
  if (typeof raw.peerClosed !== 'boolean') return undefined;
  if (raw.peerTid !== undefined && !isNonNegSafeInt(raw.peerTid)) return undefined;
  if (raw.peerTidConfirmed !== undefined && typeof raw.peerTidConfirmed !== 'boolean')
    return undefined;
  if (!Array.isArray(raw.pending) || raw.pending.length > maxMessages) return undefined;
  if (!Array.isArray(raw.incoming) || raw.incoming.length > maxMessages) return undefined;
  const pending: Array<{ id: number; size: number; transferSize: number }> = [];
  for (const entry of raw.pending) {
    if (
      !record(entry) ||
      !isNonNegSafeInt(entry.id) ||
      entry.id <= 0 ||
      entry.id > raw.id ||
      !isNonNegSafeInt(entry.size) ||
      !isNonNegSafeInt(entry.transferSize)
    ) {
      return undefined;
    }
    pending.push({ id: entry.id, size: entry.size, transferSize: entry.transferSize });
  }
  const incoming: SerializedIncoming[] = [];
  let prevIncomingId = 0;
  for (const entry of raw.incoming) {
    if (
      !record(entry) ||
      !isNonNegSafeInt(entry.id) ||
      entry.id <= prevIncomingId ||
      entry.id > raw.lastId ||
      typeof entry.needsAck !== 'boolean' ||
      !Array.isArray(entry.transferBuffers) ||
      entry.transferBuffers.length > 65536 ||
      !Array.isArray(entry.rawNativePorts) ||
      entry.rawNativePorts.length > 65536
    ) {
      return undefined;
    }
    const tb: ArrayBuffer[] = [];
    const tbSeen = new Set<ArrayBuffer>();
    for (const buf of entry.transferBuffers) {
      if (!(buf instanceof ArrayBuffer) || tbSeen.has(buf)) return undefined;
      tbSeen.add(buf);
      tb.push(buf);
    }
    const rp: MessagePort[] = [];
    for (const mp of entry.rawNativePorts) {
      if (!isNativeMessagePort(mp)) return undefined;
      rp.push(mp);
    }
    prevIncomingId = entry.id;
    incoming.push({
      id: entry.id,
      value: entry.value,
      needsAck: entry.needsAck,
      transferBuffers: tb,
      rawNativePorts: rp,
    });
  }
  return {
    id: raw.id,
    lastId: raw.lastId,
    peerClosed: raw.peerClosed,
    ...(typeof raw.peerTid === 'number' ? { peerTid: raw.peerTid } : {}),
    ...(typeof raw.peerTidConfirmed === 'boolean'
      ? { peerTidConfirmed: raw.peerTidConfirmed }
      : {}),
    pending,
    incoming,
  };
}

function closeRawPortsInState(raw: unknown): void {
  if (!record(raw) || !Array.isArray(raw.incoming)) return;
  for (const entry of raw.incoming) {
    if (record(entry) && Array.isArray(entry.rawNativePorts)) {
      for (const mp of entry.rawNativePorts) {
        if (isNativeMessagePort(mp)) {
          try {
            mp.close();
          } catch {
            // Best effort.
          }
        }
      }
    }
  }
}

function sendCloseAndClose(port: MessagePort): void {
  try {
    port.postMessage({ version: VERSION, type: 'close' });
  } catch {
    // Peer gone.
  }
  try {
    port.close();
  } catch {
    // Already closed.
  }
}

/** Wrap transferred worker_threads MessagePorts received inside a deserialized value graph. */
export function wrapReceivedThreadPorts(
  value: unknown,
  threadPorts: readonly MessagePort[] | undefined,
  retain: () => void,
  release: () => void,
  portStates?: unknown,
): unknown {
  if (!threadPorts || threadPorts.length === 0) return value;
  const limits = resourceLimits().child;
  const queuedLimit = Math.max(limits.threadQueuedBytes, limits.threadMessageBytes);
  const transferQueuedLimit = Math.max(queuedLimit, limits.threadTransferBytes * 2);
  const statesArr = Array.isArray(portStates) ? portStates : undefined;
  const allowed = new Set<MessagePort>();
  const stateByPort = new Map<MessagePort, SerializedPortState>();
  const rawStateByPort = new Map<MessagePort, unknown>();
  const badPorts = new Set<MessagePort>();
  for (let i = 0; i < threadPorts.length; i++) {
    const port = threadPorts[i];
    if (!isNativeMessagePort(port) || allowed.has(port)) continue;
    allowed.add(port);
    if (statesArr && i < statesArr.length && statesArr[i] !== undefined) {
      rawStateByPort.set(port, statesArr[i]);
      const parsed = parsePortState(statesArr[i], limits.threadQueuedMessages);
      if (parsed) stateByPort.set(port, parsed);
      else badPorts.add(port);
    }
  }
  if (allowed.size === 0) return value;
  const wrapped = new Map<MessagePort, { api: object; control: ThreadPortControl }>();
  const ensureWrapped = (node: MessagePort): object => {
    const existing = wrapped.get(node);
    if (existing) return existing.api;
    const state = stateByPort.get(node);
    const created = createThreadPort(node, retain, release, false, {
      lazy: true,
      transferable: true,
      initialId: state?.id ?? 0,
      initialLastId: state?.lastId ?? 0,
      initialPeerClosed: state?.peerClosed ?? false,
      initialPeerTid: state?.peerTid,
      initialPeerTidConfirmed: state?.peerTid !== undefined && (state.peerTidConfirmed ?? true),
      initialPending: state?.pending,
    });
    wrapped.set(node, { api: created.api, control: created.control });
    if (badPorts.has(node)) {
      closeRawPortsInState(rawStateByPort.get(node));
      created.control.closeForDrop();
      return created.api;
    }
    if (state && state.incoming.length > 0) {
      let totalBytes = 0;
      let totalTransfer = 0;
      let failed = false;
      for (let i = 0; i < state.incoming.length; i++) {
        const inc = state.incoming[i];
        if (failed) {
          for (const rp of inc.rawNativePorts) {
            try {
              rp.close();
            } catch {
              // Best effort.
            }
          }
          continue;
        }
        let measured: { bytes: number; transferBytes: number };
        try {
          const xferSet =
            inc.transferBuffers.length > 0 ? new Set<object>(inc.transferBuffers) : undefined;
          measured = measureThreadValue(inc.value, xferSet, inc.transferBuffers);
        } catch {
          failed = true;
          for (const rp of inc.rawNativePorts) {
            try {
              rp.close();
            } catch {
              // Best effort.
            }
          }
          continue;
        }
        totalBytes += measured.bytes;
        totalTransfer += measured.transferBytes;
        if (totalBytes > queuedLimit || totalTransfer > transferQueuedLimit) {
          failed = true;
          for (const rp of inc.rawNativePorts) {
            try {
              rp.close();
            } catch {
              // Best effort.
            }
          }
          continue;
        }
        const nestedSet = new Set<object>();
        const rewritten = rewriteGraph(inc.value, (inner) => {
          if (!isNativeMessagePort(inner) || !allowed.has(inner)) return undefined;
          const api = ensureWrapped(inner);
          nestedSet.add(api);
          return api;
        });
        for (const api of nestedSet) threadPortControls.get(api)?.markInTransit(true);
        created.control.pushHydrated({
          id: inc.id,
          value: rewritten,
          size: measured.bytes,
          transferSize: measured.transferBytes,
          needsAck: inc.needsAck,
          nestedPorts: Array.from(nestedSet),
          rawNativePorts: inc.rawNativePorts,
          transferBuffers: inc.transferBuffers,
        });
      }
      if (failed) {
        created.control.closeForDrop();
        return created.api;
      }
    }
    created.control.finishHydrate(true);
    return created.api;
  };
  const result = rewriteGraph(value, (node) => {
    if (!isNativeMessagePort(node) || !allowed.has(node)) return undefined;
    return ensureWrapped(node);
  });
  for (const port of allowed) {
    if (!wrapped.has(port)) {
      closeRawPortsInState(rawStateByPort.get(port));
      sendCloseAndClose(port);
    }
  }
  return result;
}

/** Bound supported structured-clone graphs before handing ownership to the browser. */
export function threadValueSize(value: unknown, transferred?: ReadonlySet<object>): number {
  return measureThreadValue(value, transferred).bytes;
}

function measureThreadValue(
  value: unknown,
  transferred?: ReadonlySet<object>,
  extraRoots: readonly unknown[] = [],
): { bytes: number; transferBytes: number; hasWasm: boolean } {
  const {
    threadMessageBytes: LIMIT,
    threadTransferBytes: TRANSFER,
    threadGraphNodes: NODES,
    threadGraphEdges: EDGES,
    threadGraphDepth: DEPTH,
  } = resourceLimits().child;
  // Shared memory and compiled WebAssembly modules are passed as handles, not
  // deep-copied or detached, so they carry a fixed handle cost rather than
  // charging backing-store bytes. Non-transferred ArrayBuffers are capped by
  // message bytes; transferred ArrayBuffers are capped by transfer bytes.
  const seen = new Set<object>();
  const buffers = new Set<ArrayBufferLike>();
  let bytes = 0;
  let transferBytes = 0;
  let hasWasm = false;
  let visits = 0;
  let slots = 0;
  const visit = (value: unknown, depth: number) => {
    if (++visits > EDGES || depth > DEPTH) throw fault('E2BIG', 'Thread graph exceeds limits');
    bytes += typeof value === 'string' || typeof value === 'bigint' ? String(value).length * 2 : 8;
    if (bytes > LIMIT) throw fault('E2BIG', 'Thread message exceeds limit');
    if (value === null || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (seen.size > NODES) throw fault('E2BIG', 'Thread graph exceeds node limit');
    let boxed: ReturnType<typeof unboxPrimitive>;
    const custom = matchCustomClone(value);
    if (custom) {
      bytes += custom.sizeBytes;
      if (bytes > LIMIT) throw fault('E2BIG', 'Thread message exceeds limit');
      return;
    }
    if (isThreadPort(value) || isNativeMessagePort(value)) {
      bytes += 64;
    } else if (
      value instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) ||
      ArrayBuffer.isView(value)
    ) {
      const buffer = ArrayBuffer.isView(value) ? value.buffer : value;
      if (!buffers.has(buffer)) {
        buffers.add(buffer);
        if (typeof SharedArrayBuffer === 'function' && buffer instanceof SharedArrayBuffer) {
          bytes += 64;
        } else if (buffer instanceof ArrayBuffer && transferred?.has(buffer) === true) {
          transferBytes += buffer.byteLength;
          if (transferBytes > TRANSFER)
            throw fault('E2BIG', `Thread transfer exceeds ${TRANSFER} byte limit`, {
              limit: TRANSFER,
              actual: transferBytes,
            });
        } else {
          bytes += buffer.byteLength;
        }
      }
    } else if (isSharedWasmMemory(value)) {
      bytes += 64;
      hasWasm = true;
    } else if (isWasmModule(value)) {
      bytes += 256;
      hasWasm = true;
    } else if (value instanceof Date || value instanceof RegExp) bytes += String(value).length * 2;
    else if (typeof Blob === 'function' && value instanceof Blob)
      bytes += value.size + value.type.length * 2 + 64;
    else if (typeof CryptoKey === 'function' && value instanceof CryptoKey) bytes += 256;
    else if ((boxed = unboxPrimitive(value)) !== undefined) {
      if (boxed.kind === 'string' || boxed.kind === 'bigint')
        bytes += String(boxed.value).length * 2;
      else bytes += 16;
    } else if (typeof DOMException === 'function' && value instanceof DOMException) {
      bytes += 64 + (value.message.length + value.name.length) * 2;
      if (typeof value.stack === 'string') bytes += value.stack.length * 2;
    } else if (isCloneableError(value)) {
      bytes += 64;
      if (typeof value.name === 'string') bytes += value.name.length * 2;
      if (Object.hasOwn(value, 'message')) bytes += String(value.message).length * 2;
      if (typeof value.stack === 'string') bytes += value.stack.length * 2;
      if (bytes > LIMIT) throw fault('E2BIG', 'Thread message exceeds limit');
      if (Object.hasOwn(value, 'cause')) visit(Reflect.get(value, 'cause'), depth + 1);
    } else if (value instanceof Map)
      for (const [key, item] of value) {
        visit(key, depth + 1);
        visit(item, depth + 1);
      }
    else if (value instanceof Set) for (const item of value) visit(item, depth + 1);
    else if (
      Array.isArray(value) ||
      Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null
    ) {
      if (Array.isArray(value)) {
        slots += value.length;
        if (slots > 1048576) throw fault('E2BIG', 'Thread arrays exceed limit');
      }
      for (const key of Object.keys(value)) {
        bytes += key.length * 2;
        visit(Reflect.get(value, key), depth + 1);
      }
    } else throw fault('ENOSYS', 'Unsupported thread message object');
    if (bytes > LIMIT) throw fault('E2BIG', 'Thread message exceeds limit');
  };
  visit(value, 0);
  // Transfer-list entries also add per-item overhead; unwrapping avoids the extra depth.
  for (const extra of extraRoots) visit(extra, 0);
  return { bytes, transferBytes, hasWasm };
}

type EventListenerInput = ((event: unknown) => void) | { handleEvent(event: unknown): void };

/**
 * One end of a worker_threads message channel between two guest Workers (or within one).
 *
 * Per Node semantics, ports start unref'd; attaching a `message` listener (0 -> 1)
 * starts and refs, removing the last unrefs and stops, and unacknowledged sends do
 * not pin the loop or block close (native MessagePort FIFO orders close after data).
 * Untransferred local pairs enqueue synchronously into the peer's incoming FIFO so
 * receiveMessageOnPort() works immediately; queued state and ids migrate across
 * detach/transfer in portStates so ordering and id monotonicity are preserved.
 */
export function createThreadPort(
  port: MessagePort,
  retain: () => void,
  release: () => void,
  initiallyReady = false,
  options: ThreadPortOptions = {},
) {
  const LIMIT = resourceLimits().child.threadMessageBytes;
  const MESSAGES = resourceLimits().child.threadQueuedMessages;
  const QUEUED = Math.max(resourceLimits().child.threadQueuedBytes, LIMIT);
  const TRANSFER_QUEUED = Math.max(QUEUED, resourceLimits().child.threadTransferBytes * 2);
  const lazy = options.lazy === true;
  const transferable = options.transferable === true;
  const wrapRetain = options.wrapRetain ?? retain;
  const wrapRelease = options.wrapRelease ?? release;
  const target = new EventEmitter();
  let ready = initiallyReady;
  let attached = false;
  let closed = false;
  let detached = false;
  let inTransit = false;
  let peerClosed = options.initialPeerClosed === true;
  let peerTid: number | undefined = options.initialPeerTid;
  let peerTidConfirmed = options.initialPeerTidConfirmed ?? peerTid !== undefined;
  let refed = false;
  let held = false;
  let draining = false;
  let currentMessagePorts: MessagePort[] = [];
  let asyncDrainPending = false;
  let peerCloseTimer: ReturnType<typeof setTimeout> | undefined;
  let peerCloseHeld = false;
  let deadTimer: ReturnType<typeof setTimeout> | undefined;
  let deadHeld = false;
  let deadWatcher: ((deadTid: number) => void) | undefined;
  let liveHook: (() => void) | undefined;
  let localPeer: ThreadPortControl | undefined;
  let id = options.initialId ?? 0;
  let lastId = options.initialLastId ?? 0;
  const sentCounter = options.sentCounter ?? { value: 0 };
  const abortCleanups = new Set<() => void>();
  const clearAbortCleanups = () => {
    for (const fn of Array.from(abortCleanups)) fn();
    abortCleanups.clear();
  };
  const incoming: IncomingEntry[] = [];
  let incomingBytes = 0;
  let incomingTransferBytes = 0;
  const pushIncoming = (entry: IncomingEntry) => {
    incoming.push(entry);
    incomingBytes += entry.size;
    incomingTransferBytes += entry.transferSize;
  };
  const shiftIncoming = (): IncomingEntry | undefined => {
    const next = incoming.shift();
    if (next) {
      incomingBytes -= next.size;
      incomingTransferBytes -= next.transferSize;
    }
    return next;
  };
  const takeIncoming = (): IncomingEntry[] => {
    incomingBytes = 0;
    incomingTransferBytes = 0;
    return incoming.splice(0);
  };
  const pending = new Map<number, PendingEntry>();
  let pendingBytes = 0;
  let pendingTransferBytes = 0;
  const setPending = (msgId: number, size: number, transferSize: number) => {
    const prev = pending.get(msgId);
    if (prev) {
      pendingBytes -= prev.size;
      pendingTransferBytes -= prev.transferSize;
    }
    pending.set(msgId, { size, transferSize });
    pendingBytes += size;
    pendingTransferBytes += transferSize;
  };
  const clearPending = () => {
    pending.clear();
    pendingBytes = 0;
    pendingTransferBytes = 0;
  };
  if (options.initialPending) {
    for (const entry of options.initialPending) {
      setPending(entry.id, entry.size, entry.transferSize);
    }
  }
  const domListeners = new WeakMap<
    object,
    Array<{ type: string; wrapper: (...args: unknown[]) => void; cleanup?: () => void }>
  >();

  // Delivery and close events belong to the constructing async context.
  const inScope = captured((fn: () => void) => fn());

  const unregisterLive = () => {
    if (liveHook) {
      liveRemotePorts.delete(liveHook);
      liveHook = undefined;
    }
  };

  const registerLive = () => {
    if (liveHook || closed || peerClosed) return;
    liveHook = () => {
      liveHook = undefined;
      if (closed || peerClosed) return;
      try {
        port.postMessage({ version: VERSION, type: 'close' });
      } catch {
        // Peer gone.
      }
    };
    liveRemotePorts.add(liveHook);
  };

  const sync = () => {
    const needed = !closed && refed;
    if (needed === held) return;
    held = needed;
    if (held) retain();
    else release();
  };

  const clearPeerCloseTimer = () => {
    if (peerCloseTimer !== undefined) {
      hostClearTimeout(peerCloseTimer);
      peerCloseTimer = undefined;
    }
    if (peerCloseHeld) {
      peerCloseHeld = false;
      release();
    }
  };

  const clearDeadTimer = () => {
    if (deadTimer !== undefined) {
      hostClearTimeout(deadTimer);
      deadTimer = undefined;
    }
    if (deadHeld) {
      deadHeld = false;
      release();
    }
  };

  const unregisterDeadWatcher = () => {
    if (deadWatcher) {
      currentLiveness?.watchers.delete(deadWatcher);
      deadWatcher = undefined;
    }
    clearDeadTimer();
  };

  const checkDead = () => {
    if (closed || peerClosed || !transferable || !currentLiveness || peerTid === undefined) {
      clearDeadTimer();
      return;
    }
    if (!currentLiveness.dead.has(peerTid)) {
      clearDeadTimer();
      return;
    }
    if (deadTimer !== undefined) {
      if (!deadHeld && target.listenerCount('close') > 0) {
        deadHeld = true;
        retain();
      }
      return;
    }
    if (target.listenerCount('close') > 0) {
      deadHeld = true;
      retain();
    }
    deadTimer = hostSetTimeout(
      () => {
        deadTimer = undefined;
        const hadHold = deadHeld;
        deadHeld = false;
        try {
          if (closed || peerClosed || !currentLiveness || peerTid === undefined) return;
          if (!currentLiveness.dead.has(peerTid)) return;
          peerClosed = true;
          clearPending();
          unregisterLive();
          unregisterDeadWatcher();
          maybeFinishPeerClose();
        } finally {
          if (hadHold) release();
        }
      },
      peerTidConfirmed ? 30 : 500,
    );
  };

  const setPeerTidInternal = (tid: number | undefined, confirmed: boolean) => {
    if (closed || peerClosed) return;
    clearDeadTimer();
    peerTid = tid;
    peerTidConfirmed = confirmed;
    if (tid !== undefined && transferable && currentLiveness && !deadWatcher) {
      ensureLivenessChannel();
      deadWatcher = (deadTid) => {
        if (peerTid === deadTid) checkDead();
      };
      currentLiveness.watchers.add(deadWatcher);
    }
    checkDead();
  };

  const emitCloseAsync = () => {
    const closeHeld = target.listenerCount('close') > 0;
    if (closeHeld) retain();
    queueMicrotask(() => {
      try {
        inScope(() => {
          target.emit('close');
        });
      } catch (error) {
        if (!offerUncaught(error)) throw error;
      } finally {
        if (closeHeld) release();
      }
    });
  };

  const ackSent = (msgId: number) => {
    const prev = pending.get(msgId);
    if (!prev) return;
    pending.delete(msgId);
    pendingBytes -= prev.size;
    pendingTransferBytes -= prev.transferSize;
  };

  const onNativeClose = () => {
    if (closed || peerClosed) return;
    peerClosed = true;
    clearPending();
    unregisterLive();
    unregisterDeadWatcher();
    maybeFinishPeerClose();
  };

  const dropIncomingEntries = (dropped: readonly IncomingEntry[], peer?: ThreadPortControl) => {
    if (peer) {
      for (const entry of dropped) {
        if (entry.needsAck) peer.ackSent(entry.id);
      }
      peer.notifyPeerClose();
    }
    for (const entry of dropped) {
      for (const np of entry.nestedPorts) threadPortControls.get(np)?.closeForDrop();
      for (const raw of entry.rawNativePorts) {
        try {
          raw.close();
        } catch {
          // Best effort.
        }
      }
    }
  };

  const stop = () => {
    if (closed) return;
    closed = true;
    unregisterLive();
    unregisterDeadWatcher();
    clearPeerCloseTimer();
    clearAbortCleanups();
    asyncDrainPending = false;
    const peer = localPeer;
    localPeer = undefined;
    if (peer) {
      peer.clearPeer();
    } else if (!peerClosed) {
      try {
        port.postMessage({ version: VERSION, type: 'close' });
      } catch {
        // Peer gone.
      }
    }
    const dropped = draining ? [] : takeIncoming();
    clearPending();
    if (attached) {
      port.onmessage = null;
      try {
        port.removeEventListener('close', onNativeClose);
      } catch {
        // Best effort.
      }
      attached = false;
    }
    try {
      port.close();
    } catch {
      // Already closed.
    }
    target.removeListener('newListener', onNewListener);
    target.removeListener('removeListener', onRemoveListener);
    refed = false;
    sync();
    if (peer && draining) {
      peer.notifyPeerClose();
    }
    dropIncomingEntries(dropped, draining ? undefined : peer);
    emitCloseAsync();
  };

  const maybeFinishPeerClose = () => {
    if (closed || inTransit || !peerClosed || incoming.length > 0) return;
    if (peerCloseTimer !== undefined) {
      if (!peerCloseHeld && (refed || target.listenerCount('close') > 0)) {
        peerCloseHeld = true;
        retain();
      }
      return;
    }
    if (refed || target.listenerCount('close') > 0) {
      peerCloseHeld = true;
      retain();
    }
    peerCloseTimer = hostSetTimeout(() => {
      peerCloseTimer = undefined;
      const hadHold = peerCloseHeld;
      peerCloseHeld = false;
      try {
        if (!closed && !inTransit && peerClosed && incoming.length === 0) stop();
      } finally {
        if (hadHold) release();
      }
    }, 0);
  };

  const deliverNested = (next: IncomingEntry) => {
    for (const np of next.nestedPorts) threadPortControls.get(np)?.markInTransit(false);
  };

  const sendAckFor = (next: IncomingEntry) => {
    if (!next.needsAck) return;
    if (localPeer) {
      localPeer.ackSent(next.id);
    } else if (!peerClosed) {
      try {
        port.postMessage({ version: VERSION, type: 'ack', id: next.id });
      } catch {
        // Peer gone.
      }
    }
  };

  const scheduleAsyncDrain = () => {
    if (asyncDrainPending || closed || !ready || incoming.length === 0) return;
    asyncDrainPending = true;
    enqueueAsyncDrain(() => {
      if (!asyncDrainPending) return;
      asyncDrainPending = false;
      drain();
    });
  };

  const drain = captured(() => {
    if (draining || !ready || closed) return;
    draining = true;
    try {
      let remaining = incoming.length;
      while (ready && remaining-- > 0 && incoming.length > 0) {
        const next = shiftIncoming();
        if (!next) break;
        sendAckFor(next);
        deliverNested(next);
        try {
          currentMessagePorts =
            next.nestedPorts.length > 0 || next.rawNativePorts.length > 0
              ? ([...next.nestedPorts, ...next.rawNativePorts] as MessagePort[])
              : [];
          target.emit('message', next.value);
        } catch (error) {
          if (ready && !closed && incoming.length > 0) scheduleAsyncDrain();
          if (offerUncaught(error)) return;
          throw error;
        } finally {
          currentMessagePorts = [];
        }
      }
      if (ready && !closed && incoming.length > 0) scheduleAsyncDrain();
    } finally {
      draining = false;
      if (closed && incoming.length > 0) {
        dropIncomingEntries(takeIncoming());
      }
      maybeFinishPeerClose();
    }
  });

  const handleMessage = captured((event: MessageEvent<unknown>) => {
    const message = event.data;
    if (closed || !record(message) || message.version !== VERSION) return;
    if (message.type === 'message') {
      const rawTpField = message.threadPorts;
      let rawThreadPorts: MessagePort[] | undefined;
      let badThreadPorts = false;
      if (rawTpField !== undefined) {
        if (!Array.isArray(rawTpField) || rawTpField.length > 65536) {
          badThreadPorts = true;
          rawThreadPorts = Array.isArray(rawTpField)
            ? rawTpField.filter(isNativeMessagePort)
            : undefined;
        } else {
          rawThreadPorts = [];
          const tpSeen = new Set<MessagePort>();
          for (const item of rawTpField) {
            if (!isNativeMessagePort(item) || tpSeen.has(item)) {
              badThreadPorts = true;
            } else {
              tpSeen.add(item);
              rawThreadPorts.push(item);
            }
          }
        }
      }
      const rawStates = Array.isArray(message.portStates) ? message.portStates : undefined;
      const closeRawPorts = () => {
        if (rawStates) for (const st of rawStates) closeRawPortsInState(st);
        if (!rawThreadPorts) return;
        for (const item of rawThreadPorts) sendCloseAndClose(item);
      };
      if (
        badThreadPorts ||
        peerClosed ||
        typeof message.id !== 'number' ||
        !Number.isSafeInteger(message.id) ||
        message.id <= lastId
      ) {
        closeRawPorts();
        stop();
        return;
      }
      lastId = message.id;
      let measured: { bytes: number; transferBytes: number };
      let xferList: ArrayBuffer[] = [];
      try {
        const rawXfer = message.transferBuffers;
        let xferSet: Set<object> | undefined;
        if (rawXfer !== undefined) {
          if (!Array.isArray(rawXfer) || rawXfer.length > 65536)
            throw fault('EPROTO', 'Invalid transferBuffers');
          xferSet = new Set<object>();
          for (const item of rawXfer) {
            if (!(item instanceof ArrayBuffer) || xferSet.has(item))
              throw fault('EPROTO', 'Invalid transferBuffers');
            xferSet.add(item);
            xferList.push(item);
          }
        }
        measured = measureThreadValue(message.value, xferSet, xferList);
      } catch {
        xferList = [];
        closeRawPorts();
        stop();
        return;
      }
      if (
        incoming.length >= MESSAGES ||
        incomingBytes + measured.bytes > QUEUED ||
        incomingTransferBytes + measured.transferBytes > TRANSFER_QUEUED
      ) {
        closeRawPorts();
        stop();
        return;
      }
      const value = wrapReceivedThreadPorts(
        message.value,
        rawThreadPorts,
        wrapRetain,
        wrapRelease,
        rawStates,
      );
      const nestedSet = new Set<object>();
      const rawSet = new Set<MessagePort>();
      if (value !== null && typeof value === 'object') {
        const scanSeen = new Set<object>();
        const stack: unknown[] = [value];
        while (stack.length > 0) {
          const cur = stack.pop();
          if (cur === null || typeof cur !== 'object' || scanSeen.has(cur)) continue;
          scanSeen.add(cur);
          if (isThreadPort(cur)) {
            nestedSet.add(cur);
            continue;
          }
          if (isNativeMessagePort(cur)) {
            rawSet.add(cur);
            continue;
          }
          if (isLeafCloneObject(cur)) continue;
          if (isCloneableError(cur)) {
            if (Object.hasOwn(cur, 'cause')) stack.push(Reflect.get(cur, 'cause'));
          } else if (cur instanceof Map) {
            for (const [k, v] of cur) stack.push(k, v);
          } else if (cur instanceof Set) {
            for (const v of cur) stack.push(v);
          } else if (
            Array.isArray(cur) ||
            Object.getPrototypeOf(cur) === Object.prototype ||
            Object.getPrototypeOf(cur) === null
          ) {
            for (const key of Object.keys(cur)) stack.push(Reflect.get(cur, key));
          }
        }
      }
      for (const np of nestedSet) threadPortControls.get(np)?.markInTransit(true);
      pushIncoming({
        id: message.id,
        value,
        size: measured.bytes,
        transferSize: measured.transferBytes,
        needsAck: true,
        nestedPorts: Array.from(nestedSet),
        rawNativePorts: Array.from(rawSet),
        transferBuffers: xferList,
      });
      drain();
    } else if (message.type === 'ack' && typeof message.id === 'number') {
      ackSent(message.id);
    } else if (
      message.type === 'owner' &&
      typeof message.tid === 'number' &&
      Number.isSafeInteger(message.tid) &&
      message.tid >= 0
    ) {
      setPeerTidInternal(message.tid, message.settled === true);
    } else if (message.type === 'close') {
      peerClosed = true;
      clearPending();
      unregisterLive();
      unregisterDeadWatcher();
      maybeFinishPeerClose();
    }
  });

  const attach = () => {
    if (attached || closed) return;
    attached = true;
    port.onmessage = handleMessage;
    try {
      port.addEventListener('close', onNativeClose);
    } catch {
      // Best effort.
    }
    registerLive();
  };

  const onNewListener = (name: string | symbol) => {
    if (closed) return;
    if (name === 'close') {
      if (peerCloseTimer !== undefined && !peerCloseHeld) {
        peerCloseHeld = true;
        retain();
      }
      if (deadTimer !== undefined && !deadHeld) {
        deadHeld = true;
        retain();
      }
      return;
    }
    if (name !== 'message') return;
    if (target.listenerCount('message') === 0) {
      refed = true;
      ready = true;
      if (!localPeer) attach();
      sync();
      scheduleAsyncDrain();
    }
  };
  const onRemoveListener = (name: string | symbol) => {
    if (closed || name !== 'message') return;
    if (target.listenerCount('message') === 0) {
      ready = false;
      refed = false;
      sync();
    }
  };
  target.on('newListener', onNewListener);
  target.on('removeListener', onRemoveListener);
  Object.defineProperty(target, Symbol.toStringTag, {
    value: 'MessagePort',
    writable: false,
    enumerable: false,
    configurable: true,
  });
  if (!lazy) attach();

  const api = Object.assign(target, {
    postMessage(value: unknown, transfer: unknown = []) {
      if (arguments.length === 0) {
        throw nodeError(TypeError, 'ERR_MISSING_ARGS', 'The "value" argument must be specified');
      }
      const prepared = prepareThreadTransfer(value, transfer, detached ? undefined : port, true);
      if (closed || peerClosed) {
        prepared.discard();
        return;
      }
      if (
        prepared.size > LIMIT ||
        pending.size >= MESSAGES ||
        pendingBytes + prepared.size > QUEUED ||
        pendingTransferBytes + prepared.transferSize > TRANSFER_QUEUED
      )
        throw fault('E2BIG', 'Thread delivery queue exceeds limit');
      const next = id + 1;
      if (localPeer) {
        const hadLocalPeer = true;
        const wasPeerClosed = peerClosed;
        const staged = prepared.commitLocal(wrapRetain, wrapRelease);
        // Re-read localPeer: transferring this channel's own peer into the message
        // relocates or drops the peer control during commitLocal.
        const peer = localPeer;
        if (closed || peerClosed || !peer) {
          if (hadLocalPeer && !wasPeerClosed && (peerClosed || !peer) && threadPortWarn) {
            threadPortWarn(
              'The target port was posted to itself, and the communication channel was lost',
            );
          }
          for (const np of staged.nestedPorts) threadPortControls.get(np)?.closeForDrop();
          for (const raw of staged.rawNativePorts) {
            try {
              raw.close();
            } catch {
              // Best effort.
            }
          }
          return;
        }
        for (const np of staged.nestedPorts) threadPortControls.get(np)?.markInTransit(true);
        id = next;
        sentCounter.value++;
        setPending(next, prepared.size, prepared.transferSize);
        peer.enqueueLocal({
          id: next,
          value: staged.value,
          size: prepared.size,
          transferSize: prepared.transferSize,
          needsAck: true,
          nestedPorts: staged.nestedPorts,
          rawNativePorts: staged.rawNativePorts,
          transferBuffers: staged.transferBuffers,
        });
        return;
      }
      const { wireValue, nativeTransfer, threadPorts, transferBuffers, portStates } =
        prepared.commit(peerTid, !transferable && peerTid !== undefined);
      attach();
      try {
        port.postMessage(
          {
            version: VERSION,
            type: 'message',
            id: next,
            value: wireValue,
            ...(threadPorts.length ? { threadPorts, portStates } : {}),
            ...(transferBuffers.length ? { transferBuffers } : {}),
          },
          nativeTransfer,
        );
      } catch (error) {
        for (const tp of threadPorts) {
          try {
            tp.postMessage({ version: VERSION, type: 'close' });
          } catch {
            // Peer gone.
          }
        }
        for (const item of nativeTransfer) {
          if (isNativeMessagePort(item)) {
            try {
              item.close();
            } catch {
              // Best effort.
            }
          }
        }
        throw error;
      }
      id = next;
      sentCounter.value++;
      setPending(next, prepared.size, prepared.transferSize);
    },
    start() {
      if (closed) return;
      ready = true;
      if (!localPeer) attach();
      scheduleAsyncDrain();
    },
    close(callback?: unknown) {
      if (closed) return;
      if (typeof callback === 'function') {
        target.once('close', callback as () => void);
      }
      stop();
    },
    ref() {
      if (closed) return;
      refed = true;
      sync();
    },
    unref() {
      if (closed) return;
      refed = false;
      sync();
    },
    hasRef(): boolean {
      return !closed && refed;
    },
    addEventListener(
      type: string,
      listener: EventListenerInput | null | undefined,
      listenerOptions?: boolean | { once?: boolean; signal?: AbortSignal },
    ) {
      if (
        listener === null ||
        listener === undefined ||
        (typeof listener !== 'function' && typeof listener !== 'object')
      ) {
        return;
      }
      const eventType = String(type);
      let list = domListeners.get(listener);
      if (list?.some((entry) => entry.type === eventType)) return;
      const once =
        typeof listenerOptions === 'object' &&
        listenerOptions !== null &&
        Boolean(listenerOptions.once);
      const signal =
        typeof listenerOptions === 'object' &&
        listenerOptions !== null &&
        typeof AbortSignal === 'function' &&
        listenerOptions.signal instanceof AbortSignal
          ? listenerOptions.signal
          : undefined;
      if (signal?.aborted) return;
      const invoke = (eventObj: unknown) => {
        if (typeof listener === 'function') listener.call(api, eventObj);
        else if (typeof listener.handleEvent === 'function') listener.handleEvent(eventObj);
      };
      const wrapper = (...args: unknown[]) => {
        if (once) api.removeEventListener(eventType, listener);
        if (eventType === 'message' || eventType === 'messageerror') {
          let ev: unknown;
          if (typeof MessageEvent === 'function') {
            try {
              const msgEv = new MessageEvent(eventType, {
                data: args[0],
                ...(eventType === 'message' && currentMessagePorts.length > 0
                  ? { ports: currentMessagePorts }
                  : {}),
              });
              Object.defineProperties(msgEv, {
                target: { configurable: true, value: api },
                currentTarget: { configurable: true, value: api },
              });
              ev = msgEv;
            } catch {
              ev = undefined;
            }
          }
          invoke(ev ?? { type: eventType, data: args[0], target: api, currentTarget: api });
        } else {
          invoke({ type: eventType, detail: args[0], target: api, currentTarget: api });
        }
      };
      let cleanup: (() => void) | undefined;
      if (signal) {
        const onAbort = () => api.removeEventListener(eventType, listener);
        signal.addEventListener('abort', onAbort, { once: true });
        cleanup = () => {
          if (cleanup) abortCleanups.delete(cleanup);
          signal.removeEventListener('abort', onAbort);
        };
        abortCleanups.add(cleanup);
      }
      if (!list) {
        list = [];
        domListeners.set(listener, list);
      }
      list.push({ type: eventType, wrapper, cleanup });
      target.on(eventType, wrapper);
    },
    removeEventListener(type: string, listener: EventListenerInput | null | undefined) {
      if (
        listener === null ||
        listener === undefined ||
        (typeof listener !== 'function' && typeof listener !== 'object')
      ) {
        return;
      }
      const eventType = String(type);
      const list = domListeners.get(listener);
      if (!list) return;
      const idx = list.findIndex((entry) => entry.type === eventType);
      if (idx < 0) return;
      const [removed] = list.splice(idx, 1);
      if (removed) {
        removed.cleanup?.();
        target.removeListener(eventType, removed.wrapper);
      }
    },
  });

  let onMessageHandler: ((event: unknown) => void) | null = null;
  let onMessageErrorHandler: ((event: unknown) => void) | null = null;
  const onMessageBound = (event: unknown) => {
    if (typeof onMessageHandler === 'function') Reflect.apply(onMessageHandler, api, [event]);
  };
  const onMessageErrorBound = (event: unknown) => {
    if (typeof onMessageErrorHandler === 'function')
      Reflect.apply(onMessageErrorHandler, api, [event]);
  };
  Object.defineProperties(api, {
    ...(threadPortCtor !== undefined
      ? {
          constructor: {
            configurable: true,
            writable: true,
            enumerable: false,
            value: threadPortCtor,
          },
        }
      : {}),
    onmessage: {
      configurable: true,
      enumerable: true,
      get: () => onMessageHandler,
      set(value: unknown) {
        const next = typeof value === 'function' ? (value as (ev: unknown) => void) : null;
        if (next === null && onMessageHandler !== null) {
          onMessageHandler = null;
          api.removeEventListener('message', onMessageBound);
        } else if (next !== null && onMessageHandler === null) {
          onMessageHandler = next;
          api.addEventListener('message', onMessageBound);
        } else {
          onMessageHandler = next;
        }
      },
    },
    onmessageerror: {
      configurable: true,
      enumerable: true,
      get: () => onMessageErrorHandler,
      set(value: unknown) {
        const next = typeof value === 'function' ? (value as (ev: unknown) => void) : null;
        if (next === null && onMessageErrorHandler !== null) {
          onMessageErrorHandler = null;
          api.removeEventListener('messageerror', onMessageErrorBound);
        } else if (next !== null && onMessageErrorHandler === null) {
          onMessageErrorHandler = next;
          api.addEventListener('messageerror', onMessageErrorBound);
        } else {
          onMessageErrorHandler = next;
        }
      },
    },
    [Symbol.for('nodejs.util.inspect.custom')]: {
      configurable: true,
      enumerable: false,
      writable: true,
      value(
        _depth: number,
        opts: Record<string, unknown>,
        inspect: (val: unknown, options?: unknown) => string,
      ) {
        const summary = { active: !closed && !detached, refed };
        return `MessagePort ${inspect(summary, opts)}`;
      },
    },
  });

  const stripForDetach = () => {
    unregisterLive();
    unregisterDeadWatcher();
    clearPeerCloseTimer();
    clearAbortCleanups();
    asyncDrainPending = false;
    detached = true;
    closed = true;
    if (attached) {
      port.onmessage = null;
      try {
        port.removeEventListener('close', onNativeClose);
      } catch {
        // Best effort.
      }
      attached = false;
    }
    target.removeListener('newListener', onNewListener);
    target.removeListener('removeListener', onRemoveListener);
    refed = false;
    sync();
  };

  const control: ThreadPortControl = {
    transferable,
    isSamePort: (other) => other === port,
    isDetachedOrClosed: () => closed || detached,
    detachForTransfer(ctx) {
      if (closed || detached) {
        throw new DOMException(
          'MessagePort in transfer list is already detached',
          'DataCloneError',
        );
      }
      const peer = localPeer;
      localPeer = undefined;
      let statePeerTid: number | undefined;
      let statePeerConfirmed: boolean | undefined;
      const priorPair = peer ? undefined : ctx.pairedStates.get(control);
      if (peer) {
        peer.clearPeer();
        peer.attachForNative();
        if (ctx.targetTid !== undefined) peer.setPeerTid(ctx.targetTid, ctx.targetExact);
        statePeerTid = currentLiveness?.tid;
        statePeerConfirmed = statePeerTid !== undefined ? true : undefined;
      } else if (priorPair) {
        ctx.pairedStates.delete(control);
        if (ctx.targetTid !== undefined) {
          priorPair.peerTid = ctx.targetTid;
          priorPair.peerTidConfirmed = ctx.targetExact;
          statePeerTid = ctx.targetTid;
          statePeerConfirmed = ctx.targetExact;
        } else {
          delete priorPair.peerTid;
          delete priorPair.peerTidConfirmed;
        }
      } else {
        statePeerTid = peerTid;
        statePeerConfirmed = peerTid !== undefined ? peerTidConfirmed : undefined;
        if (ctx.targetTid !== undefined && !peerClosed) {
          try {
            port.postMessage({
              version: VERSION,
              type: 'owner',
              tid: ctx.targetTid,
              settled: ctx.targetExact,
            });
          } catch {
            // Peer gone.
          }
        }
      }
      const savedIncoming = takeIncoming();
      const savedPending: Array<{ id: number; size: number; transferSize: number }> = [];
      for (const [pid, entry] of pending) {
        savedPending.push({ id: pid, size: entry.size, transferSize: entry.transferSize });
      }
      clearPending();
      const state: SerializedPortState = {
        id,
        lastId,
        peerClosed,
        ...(statePeerTid !== undefined ? { peerTid: statePeerTid } : {}),
        ...(statePeerConfirmed !== undefined ? { peerTidConfirmed: statePeerConfirmed } : {}),
        pending: savedPending,
        incoming: [],
      };
      if (peer) ctx.pairedStates.set(peer, state);
      stripForDetach();
      ctx.nativeTransfer.push(port);
      ctx.threadPorts.push(port);
      ctx.portStates.push(state);
      for (const entry of savedIncoming) {
        for (const buf of entry.transferBuffers) ctx.nativeTransfer.push(buf);
        for (const raw of entry.rawNativePorts) ctx.nativeTransfer.push(raw);
        const nestedMap = new Map<object, MessagePort>();
        for (const np of entry.nestedPorts) {
          const nc = threadPortControls.get(np);
          if (nc && !nc.isDetachedOrClosed()) {
            nestedMap.set(np, nc.detachForTransfer(ctx));
          } else {
            const dummy = new NativeMessageChannel();
            dummy.port2.close();
            ctx.nativeTransfer.push(dummy.port1);
            ctx.threadPorts.push(dummy.port1);
            ctx.portStates.push({
              id: 0,
              lastId: 0,
              peerClosed: true,
              pending: [],
              incoming: [],
            });
            nestedMap.set(np, dummy.port1);
          }
        }
        const wireVal =
          nestedMap.size > 0
            ? rewriteGraph(entry.value, (node) => nestedMap.get(node))
            : entry.value;
        state.incoming.push({
          id: entry.id,
          value: wireVal,
          needsAck: entry.needsAck,
          transferBuffers: entry.transferBuffers,
          rawNativePorts: entry.rawNativePorts,
        });
      }
      emitCloseAsync();
      return port;
    },
    relocateLocal(nextRetain, nextRelease, emitClose = true) {
      if (closed || detached) {
        throw new DOMException(
          'MessagePort in transfer list is already detached',
          'DataCloneError',
        );
      }
      const savedPeer = localPeer;
      localPeer = undefined;
      const savedIncoming = takeIncoming();
      const savedPending: Array<{ id: number; size: number; transferSize: number }> = [];
      for (const [pid, entry] of pending) {
        savedPending.push({ id: pid, size: entry.size, transferSize: entry.transferSize });
      }
      clearPending();
      const savedId = id;
      const savedLastId = lastId;
      const savedPeerClosed = peerClosed;
      const savedPeerTid = peerTid;
      const savedPeerTidConfirmed = peerTidConfirmed;
      stripForDetach();
      const moved = createThreadPort(port, nextRetain, nextRelease, false, {
        lazy: true,
        transferable,
        initialId: savedId,
        initialLastId: savedLastId,
        initialPeerClosed: savedPeerClosed,
        initialPeerTid: savedPeerTid,
        initialPeerTidConfirmed: savedPeerTidConfirmed,
        initialPending: savedPending,
        sentCounter,
        wrapRetain: nextRetain,
        wrapRelease: nextRelease,
      });
      if (savedPeer) {
        moved.control.setPeer(savedPeer);
        savedPeer.setPeer(moved.control);
      }
      for (const entry of savedIncoming) moved.control.pushHydrated(entry);
      if (!savedPeer) moved.control.finishHydrate(false);
      if (emitClose) emitCloseAsync();
      return { api: moved.api, control: moved.control, stop: moved.stop };
    },
    moveLocal(emitClose = true) {
      return control.relocateLocal(retain, release, emitClose);
    },
    enqueueLocal(entry) {
      if (closed) {
        for (const np of entry.nestedPorts) threadPortControls.get(np)?.closeForDrop();
        for (const raw of entry.rawNativePorts) {
          try {
            raw.close();
          } catch {
            // Best effort.
          }
        }
        if (entry.needsAck && localPeer) localPeer.ackSent(entry.id);
        return;
      }
      lastId = Math.max(lastId, entry.id);
      pushIncoming(entry);
      scheduleAsyncDrain();
    },
    pushHydrated(entry) {
      if (closed) return;
      lastId = Math.max(lastId, entry.id);
      pushIncoming(entry);
    },
    finishHydrate(announceOwner = false) {
      if (closed) return;
      attach();
      if (peerTid !== undefined && !peerClosed) setPeerTidInternal(peerTid, peerTidConfirmed);
      if (announceOwner && currentLiveness && !peerClosed) {
        try {
          port.postMessage({
            version: VERSION,
            type: 'owner',
            tid: currentLiveness.tid,
            settled: true,
          });
        } catch {
          // Peer gone.
        }
      }
      maybeFinishPeerClose();
    },
    ackSent,
    attachForNative() {
      attach();
    },
    setPeerTid(tid, confirmed) {
      setPeerTidInternal(tid, confirmed);
    },
    notifyPeerClose() {
      if (closed || peerClosed) return;
      peerClosed = true;
      clearPending();
      for (const entry of incoming) entry.needsAck = false;
      unregisterLive();
      unregisterDeadWatcher();
      maybeFinishPeerClose();
    },
    markInTransit(value) {
      if (closed || inTransit === value) return;
      inTransit = value;
      if (value) clearPeerCloseTimer();
      else maybeFinishPeerClose();
    },
    closeForDrop() {
      stop();
    },
    setPeer(peer) {
      localPeer = peer;
    },
    clearPeer() {
      localPeer = undefined;
    },
  };
  threadPortControls.set(api, control);

  registerThreadPortReceiver(api, () => {
    if (closed || incoming.length === 0) return undefined;
    const next = shiftIncoming();
    if (!next) return undefined;
    sendAckFor(next);
    deliverNested(next);
    maybeFinishPeerClose();
    return { message: next.value };
  });
  registerThreadPortClosedCheck(api, () => closed && !detached);

  if (!lazy) {
    if (peerTid !== undefined && !peerClosed) setPeerTidInternal(peerTid, peerTidConfirmed);
    if (peerClosed) maybeFinishPeerClose();
  }

  return {
    api,
    control,
    stop,
    ready() {
      if (closed) return;
      ready = true;
      if (!localPeer) attach();
      drain();
      sync();
    },
    sentCount: () => sentCounter.value,
    isPeerClosed: () => peerClosed || closed,
    hasIncoming: () => incoming.length > 0,
  };
}

/** Create a paired worker_threads MessageChannel backed by native MessagePorts. */
export function createThreadMessageChannel(retain: () => void, release: () => void) {
  const channel = new NativeMessageChannel();
  const first = createThreadPort(channel.port1, retain, release, false, {
    lazy: true,
    transferable: true,
  });
  const second = createThreadPort(channel.port2, retain, release, false, {
    lazy: true,
    transferable: true,
  });
  first.control.setPeer(second.control);
  second.control.setPeer(first.control);
  return { port1: first.api, port2: second.api };
}

function createInertClosedPort(): object {
  const channel = new NativeMessageChannel();
  channel.port2.close();
  const stub = createThreadPort(channel.port1, noop, noop, false, {
    lazy: true,
    transferable: true,
    initialPeerClosed: true,
  });
  stub.stop();
  return stub.api;
}

registerThreadPortMover((portApi) => {
  const control = threadPortControls.get(portApi);
  if (!control || control.isDetachedOrClosed()) {
    const inert = createInertClosedPort();
    markMovedThreadPort(inert);
    return inert;
  }
  const moved = control.moveLocal(false).api;
  markMovedThreadPort(moved);
  return moved;
});

registerStructuredClonePortHandler((value, transfer, delegate) => {
  const seen = new Set<object>();
  const threadItems: object[] = [];
  const otherTransfer: Transferable[] = [];
  for (const item of transfer) {
    if (item === null || typeof item !== 'object') {
      throw new DOMException('Found invalid value in transferList.', 'DataCloneError');
    }
    if (seen.has(item)) {
      const what =
        isThreadPort(item) || isNativeMessagePort(item)
          ? 'MessagePort'
          : item instanceof ArrayBuffer
            ? 'ArrayBuffer'
            : 'entry.';
      throw new DOMException(`Transfer list contains duplicate ${what}`, 'DataCloneError');
    }
    seen.add(item);
    if (isThreadPort(item)) {
      const ctrl = threadPortControls.get(item);
      if (!ctrl || !ctrl.transferable) {
        throw new DOMException('Cannot transfer object of unsupported type.', 'DataCloneError');
      }
      if (ctrl.isDetachedOrClosed()) {
        throw new DOMException(
          'MessagePort in transfer list is already detached',
          'DataCloneError',
        );
      }
      threadItems.push(item);
    } else {
      // Invariant: non-thread-port entries are validated by the underlying structuredClone call.
      otherTransfer.push(item as Transferable);
    }
  }
  const idxMap = new Map<object, number>();
  for (let i = 0; i < threadItems.length; i++) idxMap.set(threadItems[i], i);
  const tokenized = rewriteGraph(
    value,
    (node) => {
      const idx = idxMap.get(node);
      return idx === undefined ? undefined : { [PORT_TOKEN_KEY]: idx };
    },
    true,
  );
  const cloned = delegate(tokenized, otherTransfer);
  const movedApis: object[] = [];
  for (const item of threadItems) {
    movedApis.push(threadPortControls.get(item)!.moveLocal().api);
  }
  const used = new Set<number>();
  const result = rewriteGraph(cloned, (node) => {
    if (Object.getPrototypeOf(node) === Object.prototype && Object.hasOwn(node, PORT_TOKEN_KEY)) {
      const idx = Reflect.get(node, PORT_TOKEN_KEY);
      if (typeof idx === 'number' && idx >= 0 && idx < movedApis.length) {
        used.add(idx);
        return movedApis[idx];
      }
    }
    return undefined;
  });
  for (let i = 0; i < movedApis.length; i++) {
    if (!used.has(i)) threadPortControls.get(movedApis[i])?.closeForDrop();
  }
  return result;
});
