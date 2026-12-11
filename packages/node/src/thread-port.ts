import { EventEmitter } from 'events';
import { captured } from './context-hook';
import { invalidArgType } from './node-errors';
import { VERSION, fault, record } from './protocol';
import { resourceLimits } from './resource-policy';
import { snapshotThreadValue } from './thread-clone';
import {
  NativeMessageChannel,
  assertTransferableAllowed,
  isNativeMessagePort,
  isThreadPort,
  registerThreadPortReceiver,
} from './worker-threads-marks';

interface MovedThreadPort {
  api: object;
  control: ThreadPortControl;
  stop: () => void;
}

interface StagedLocalMessage {
  id: number;
  value: unknown;
  movedBuffers: ArrayBuffer[];
  movedControls: MovedThreadPort[];
  rawNativePorts: MessagePort[];
  ack: () => void;
}

interface ThreadPortControl {
  readonly transferable: boolean;
  isSamePort(other: MessagePort): boolean;
  isDetachedOrClosed(): boolean;
  detachForTransfer(): MessagePort;
  relocateLocal(retain: () => void, release: () => void): MovedThreadPort;
  enqueueStaged(entry: StagedLocalMessage): void;
  adoptStaged(entries: StagedLocalMessage[]): void;
  takeStaged(): StagedLocalMessage[];
  flushStagedToNative(entries: StagedLocalMessage[]): void;
  attachForNative(): void;
  notifyPeerClose(): void;
  setPeer(peer: ThreadPortControl): void;
  clearPeer(): void;
}

export interface ThreadPortOptions {
  lazy?: boolean;
  transferable?: boolean;
  initialId?: number;
  initialLastId?: number;
}

export interface PreparedThreadTransfer {
  readonly size: number;
  readonly transferSize: number;
  commit(): {
    wireValue: unknown;
    nativeTransfer: Transferable[];
    threadPorts: MessagePort[];
    transferBuffers: ArrayBuffer[];
  };
  commitLocal(
    retain: () => void,
    release: () => void,
  ): {
    value: unknown;
    movedBuffers: ArrayBuffer[];
    movedControls: MovedThreadPort[];
    rawNativePorts: MessagePort[];
  };
}

const threadPortControls = new WeakMap<object, ThreadPortControl>();
const PORT_TOKEN_KEY = `__inbrowserPortToken_${Math.random().toString(36).slice(2)}`;

function rewriteGraph(root: unknown, resolve: (node: object) => object | undefined): unknown {
  const seen = new Map<object, unknown>();
  const walk = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    const replaced = resolve(value);
    if (replaced !== undefined) return replaced;
    if (seen.has(value)) return seen.get(value);
    if (
      value instanceof ArrayBuffer ||
      value instanceof SharedArrayBuffer ||
      ArrayBuffer.isView(value) ||
      value instanceof Date ||
      value instanceof RegExp ||
      isNativeMessagePort(value) ||
      isThreadPort(value)
    ) {
      return value;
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
    if (proto === Object.prototype || proto === null) {
      const out: object = proto === null ? Object.create(null) : {};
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
    return value;
  };
  return walk(root);
}

/** Validate and snapshot a message plus its transferList without detaching ports yet. */
export function prepareThreadTransfer(
  value: unknown,
  transfer: unknown = [],
  sourcePort?: MessagePort,
): PreparedThreadTransfer {
  const list = transfer === undefined ? [] : transfer;
  if (!Array.isArray(list)) {
    if (sourcePort !== undefined) {
      throw invalidArgType('transferList', 'Array', list);
    }
    throw new DOMException('Found invalid value in transferList.', 'DataCloneError');
  }
  assertTransferableAllowed(list);
  const transferLimit = resourceLimits().child.threadTransferBytes;
  let transferBytesTotal = 0;
  const seen = new Set<object>();
  for (const item of list) {
    if (item === null || typeof item !== 'object') {
      throw new DOMException('Found invalid value in transferList.', 'DataCloneError');
    }
    if (seen.has(item)) {
      throw new DOMException('Transfer list contains duplicate entry.', 'DataCloneError');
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
        throw new DOMException('Transfer list contains source port.', 'DataCloneError');
      }
      if (control.isDetachedOrClosed()) {
        throw new DOMException(
          'MessagePort in transfer list is already detached.',
          'DataCloneError',
        );
      }
    } else if (isNativeMessagePort(item)) {
      if (sourcePort && item === sourcePort) {
        throw new DOMException('Transfer list contains source port.', 'DataCloneError');
      }
    } else {
      throw new DOMException('Found invalid value in transferList.', 'DataCloneError');
    }
  }
  const snapshot = snapshotThreadValue(value, list);
  const measured = measureThreadValue(snapshot, seen, list);
  return {
    size: measured.bytes,
    transferSize: measured.transferBytes,
    commit() {
      const portMap = new Map<object, MessagePort>();
      const nativeTransfer: Transferable[] = [];
      const threadPorts: MessagePort[] = [];
      const transferBuffers: ArrayBuffer[] = [];
      for (const item of list) {
        if (item instanceof ArrayBuffer) {
          nativeTransfer.push(item);
          transferBuffers.push(item);
        } else if (isThreadPort(item)) {
          const control = threadPortControls.get(item)!;
          const nativePort = control.detachForTransfer();
          portMap.set(item, nativePort);
          nativeTransfer.push(nativePort);
          threadPorts.push(nativePort);
        } else if (isNativeMessagePort(item)) {
          nativeTransfer.push(item);
        }
      }
      const wireValue =
        portMap.size > 0 ? rewriteGraph(snapshot, (node) => portMap.get(node)) : snapshot;
      return { wireValue, nativeTransfer, threadPorts, transferBuffers };
    },
    commitLocal(retain, release) {
      const arrayBuffers: ArrayBuffer[] = [];
      const portMap = new Map<object, object>();
      const allMoved: MovedThreadPort[] = [];
      const rawNativePorts: MessagePort[] = [];
      for (const item of list) {
        if (item instanceof ArrayBuffer) {
          arrayBuffers.push(item);
        } else if (isThreadPort(item)) {
          const moved = threadPortControls.get(item)!.relocateLocal(retain, release);
          portMap.set(item, moved.api);
          allMoved.push(moved);
        } else if (isNativeMessagePort(item)) {
          rawNativePorts.push(item);
        }
      }
      const usedMoved = new Set<object>();
      let localValue =
        portMap.size > 0
          ? rewriteGraph(snapshot, (node) => {
              const replacement = portMap.get(node);
              if (replacement !== undefined) usedMoved.add(replacement);
              return replacement;
            })
          : snapshot;
      const movedControls: MovedThreadPort[] = [];
      for (const moved of allMoved) {
        if (usedMoved.has(moved.api)) movedControls.push(moved);
        else moved.stop();
      }
      let movedBuffers: ArrayBuffer[] = [];
      if (arrayBuffers.length > 0) {
        const portSlots: object[] = [];
        const portToIdx = new Map<object, number>();
        const withTokens =
          movedControls.length > 0 || rawNativePorts.length > 0
            ? rewriteGraph(localValue, (node) => {
                if (!isThreadPort(node) && !isNativeMessagePort(node)) return undefined;
                let idx = portToIdx.get(node);
                if (idx === undefined) {
                  idx = portSlots.length;
                  portSlots.push(node);
                  portToIdx.set(node, idx);
                }
                return { [PORT_TOKEN_KEY]: idx };
              })
            : localValue;
        const cloned = structuredClone([withTokens, arrayBuffers], {
          transfer: arrayBuffers,
        }) as [unknown, ArrayBuffer[]];
        movedBuffers = cloned[1];
        localValue =
          portSlots.length > 0
            ? rewriteGraph(cloned[0], (node) => {
                if (
                  Object.getPrototypeOf(node) === Object.prototype &&
                  Object.hasOwn(node, PORT_TOKEN_KEY)
                ) {
                  const idx = Reflect.get(node, PORT_TOKEN_KEY);
                  if (typeof idx === 'number' && idx >= 0 && idx < portSlots.length) {
                    return portSlots[idx];
                  }
                }
                return undefined;
              })
            : cloned[0];
      }
      return { value: localValue, movedBuffers, movedControls, rawNativePorts };
    },
  };
}

/** Wrap transferred worker_threads MessagePorts received inside a deserialized value graph. */
export function wrapReceivedThreadPorts(
  value: unknown,
  threadPorts: readonly MessagePort[] | undefined,
  retain: () => void,
  release: () => void,
): unknown {
  if (!threadPorts || threadPorts.length === 0) return value;
  const allowed = new Set<MessagePort>();
  for (const port of threadPorts) {
    if (isNativeMessagePort(port)) allowed.add(port);
  }
  if (allowed.size === 0) return value;
  const wrapped = new Map<MessagePort, object>();
  const result = rewriteGraph(value, (node) => {
    if (!isNativeMessagePort(node) || !allowed.has(node)) return undefined;
    let api = wrapped.get(node);
    if (!api) {
      api = createThreadPort(node, retain, release, false, {
        lazy: true,
        transferable: true,
      }).api;
      wrapped.set(node, api);
    }
    return api;
  });
  for (const port of allowed) {
    if (!wrapped.has(port)) port.close();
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
): { bytes: number; transferBytes: number } {
  const {
    threadMessageBytes: LIMIT,
    threadTransferBytes: TRANSFER,
    threadGraphNodes: NODES,
    threadGraphEdges: EDGES,
    threadGraphDepth: DEPTH,
  } = resourceLimits().child;
  // Shared memory is referenced, not deep-copied, so accept it under whichever
  // bound is larger. Non-transferred ArrayBuffers are capped by message bytes;
  // transferred ArrayBuffers are capped by transfer bytes exclusively.
  const sabInTransfer = TRANSFER > LIMIT;
  const seen = new Set<object>();
  const buffers = new Set<ArrayBufferLike>();
  let bytes = 0;
  let transferBytes = 0;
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
    if (isThreadPort(value) || isNativeMessagePort(value)) {
      bytes += 64;
    } else if (
      value instanceof ArrayBuffer ||
      value instanceof SharedArrayBuffer ||
      ArrayBuffer.isView(value)
    ) {
      const buffer = ArrayBuffer.isView(value) ? value.buffer : value;
      if (!buffers.has(buffer)) {
        buffers.add(buffer);
        const isXfer =
          (buffer instanceof ArrayBuffer && transferred?.has(buffer) === true) ||
          (sabInTransfer && buffer instanceof SharedArrayBuffer);
        if (isXfer) {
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
    } else if (value instanceof Date || value instanceof RegExp) bytes += String(value).length * 2;
    else if (value instanceof Map)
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
  return { bytes, transferBytes };
}

type EventListenerInput = ((event: unknown) => void) | { handleEvent(event: unknown): void };

/**
 * One end of a worker_threads message channel between two guest Workers (or within one).
 *
 * As in Node, a busy peer never ends the port: postMessage queues the message and
 * the peer reads it when its event loop turns. The receiver acknowledges each
 * message when it reads it; acknowledgements only bound memory (unread messages
 * and bytes per direction; a postMessage past either throws E2BIG) and let close()
 * wait until the peer has everything sent. Untransferred local channel pairs stage
 * messages in a unified FIFO queue so receiveMessageOnPort() works synchronously even
 * with ArrayBuffer and MessagePort transfers, flushing atomically onto the underlying
 * native MessagePort if either end is transferred across a Worker boundary.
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
  const target = new EventEmitter();
  let ready = initiallyReady;
  let attached = false;
  let closed = false;
  let closing = false;
  let detached = false;
  let held = false;
  let explicitRef: boolean | undefined;
  let suppressAutoStart = false;
  let stagedDrainScheduled = false;
  let localPeer: ThreadPortControl | undefined;
  let id = options.initialId ?? 0;
  let lastId = options.initialLastId ?? 0;
  // Received via MessagePort.onmessage, not yet emitted or drained.
  const incoming: Array<{ id: number; value: unknown; size: number; transferSize: number }> = [];
  // Staged FIFO queue for untransferred local MessageChannel peers.
  const localStaged: StagedLocalMessage[] = [];
  // Sent but not yet read by the peer: message id to its counted sizes.
  const pending = new Map<number, { size: number; transferSize: number }>();
  const totals = (iterable: Iterable<{ size: number; transferSize: number }>) => {
    let tb = 0;
    let tx = 0;
    for (const entry of iterable) {
      tb += entry.size;
      tx += entry.transferSize;
    }
    return { bytes: tb, transferBytes: tx };
  };
  const domListeners = new WeakMap<
    object,
    Array<{ type: string; wrapper: (...args: unknown[]) => void }>
  >();

  const discardStaged = () => {
    while (localStaged.length > 0) {
      const entry = localStaged.shift();
      if (!entry) break;
      for (const moved of entry.movedControls) moved.stop();
      for (const raw of entry.rawNativePorts) raw.close();
      entry.ack();
    }
  };

  const sync = () => {
    const listenerRef = target.listenerCount('message') > 0 && explicitRef !== false;
    const needed = !closed && (pending.size > 0 || listenerRef);
    if (needed === held) return;
    held = needed;
    if (held) retain();
    else release();
  };

  const emitCloseAsync = () => {
    if (target.listenerCount('close') > 0) {
      retain();
      queueMicrotask(() => {
        try {
          target.emit('close');
        } finally {
          release();
        }
      });
    } else {
      queueMicrotask(() => {
        target.emit('close');
      });
    }
  };

  const ackSent = (msgId: number) => {
    if (!pending.delete(msgId)) return;
    finishClose();
    sync();
  };

  const stop = () => {
    if (closed) return;
    closed = true;
    const peer = localPeer;
    localPeer = undefined;
    peer?.clearPeer();
    discardStaged();
    port.onmessage = null;
    port.close();
    pending.clear();
    incoming.length = 0;
    target.removeListener('newListener', changed);
    target.removeListener('removeListener', changed);
    sync();
    emitCloseAsync();
  };

  const finishClose = () => {
    if (!closed && closing && pending.size === 0) {
      const peer = localPeer;
      port.postMessage({ version: VERSION, type: 'close' });
      peer?.notifyPeerClose();
      stop();
    }
  };

  // Delivery belongs to the port, which the constructing context created.
  // A message is acknowledged when it is read here, so the sender's bound counts
  // what this side has not read yet.
  const drain = captured(() => {
    if (!ready || closed) return;
    while ((incoming.length > 0 || localStaged.length > 0) && !closed) {
      if (incoming.length > 0) {
        const next = incoming.shift();
        if (!next) break;
        port.postMessage({ version: VERSION, type: 'ack', id: next.id });
        target.emit('message', next.value);
      } else {
        const next = localStaged.shift();
        if (!next) break;
        lastId = Math.max(lastId, next.id);
        next.ack();
        target.emit('message', next.value);
      }
    }
  });

  const scheduleStagedDrain = () => {
    if (stagedDrainScheduled || closed || !ready) return;
    stagedDrainScheduled = true;
    setTimeout(() => {
      stagedDrainScheduled = false;
      drain();
    }, 0);
  };

  const flushEntriesToNative = (entries: StagedLocalMessage[]) => {
    for (const entry of entries) {
      const nativeMap = new Map<object, MessagePort>();
      const nativeTransfer: Transferable[] = [...entry.movedBuffers, ...entry.rawNativePorts];
      const threadPorts: MessagePort[] = [];
      for (const moved of entry.movedControls) {
        const np = moved.control.detachForTransfer();
        nativeMap.set(moved.api, np);
        nativeTransfer.push(np);
        threadPorts.push(np);
      }
      const wireValue =
        nativeMap.size > 0 ? rewriteGraph(entry.value, (node) => nativeMap.get(node)) : entry.value;
      port.postMessage(
        {
          version: VERSION,
          type: 'message',
          id: entry.id,
          value: wireValue,
          ...(threadPorts.length ? { threadPorts } : {}),
          ...(entry.movedBuffers.length ? { transferBuffers: entry.movedBuffers } : {}),
        },
        nativeTransfer,
      );
    }
  };

  const handleMessage = captured((event: MessageEvent<unknown>) => {
    const message = event.data;
    if (closed || !record(message) || message.version !== VERSION) return;
    if (message.type === 'message') {
      const rawThreadPorts = Array.isArray(message.threadPorts)
        ? message.threadPorts.filter(isNativeMessagePort)
        : undefined;
      const closeRawPorts = () => {
        if (!rawThreadPorts) return;
        for (const item of rawThreadPorts) item.close();
      };
      if (
        !Number.isSafeInteger(message.id) ||
        typeof message.id !== 'number' ||
        message.id <= lastId
      ) {
        closeRawPorts();
        stop();
        return;
      }
      lastId = message.id;
      let measured: { bytes: number; transferBytes: number };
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
          }
        }
        measured = measureThreadValue(message.value, xferSet, xferSet ? [...xferSet] : []);
      } catch {
        closeRawPorts();
        stop();
        return;
      }
      const inc = totals(incoming);
      if (
        incoming.length >= MESSAGES ||
        inc.bytes + measured.bytes > QUEUED ||
        inc.transferBytes + measured.transferBytes > TRANSFER_QUEUED
      ) {
        closeRawPorts();
        stop();
        return;
      }
      const value = wrapReceivedThreadPorts(message.value, rawThreadPorts, retain, release);
      incoming.push({
        id: message.id,
        value,
        size: measured.bytes,
        transferSize: measured.transferBytes,
      });
      drain();
    } else if (message.type === 'ack' && typeof message.id === 'number') {
      ackSent(message.id);
    } else if (message.type === 'close') {
      ready = true;
      drain();
      stop();
    }
  });

  const attach = () => {
    if (attached || closed) return;
    attached = true;
    port.onmessage = handleMessage;
  };

  const changed = (name: string | symbol) => {
    if (name === 'close') {
      if (!localPeer) attach();
      return;
    }
    if (name !== 'message') return;
    const autoStart = !suppressAutoStart;
    queueMicrotask(() => {
      if (closed) return;
      if (autoStart && target.listenerCount('message') > 0) {
        ready = true;
        attach();
      }
      sync();
      drain();
    });
  };
  target.on('newListener', changed);
  target.on('removeListener', changed);
  if (!lazy) attach();

  const api = Object.assign(target, {
    postMessage(value: unknown, transfer: unknown = []) {
      if (closed || closing) return;
      const prepared = prepareThreadTransfer(value, transfer, port);
      const out = totals(pending.values());
      if (
        prepared.size > LIMIT ||
        pending.size >= MESSAGES ||
        out.bytes + prepared.size > QUEUED ||
        out.transferBytes + prepared.transferSize > TRANSFER_QUEUED
      )
        throw fault('E2BIG', 'Thread delivery queue exceeds limit');
      const next = id + 1;
      if (localPeer) {
        const peer = localPeer;
        const staged = prepared.commitLocal(retain, release);
        id = next;
        pending.set(next, { size: prepared.size, transferSize: prepared.transferSize });
        peer.enqueueStaged({
          id: next,
          value: staged.value,
          movedBuffers: staged.movedBuffers,
          movedControls: staged.movedControls,
          rawNativePorts: staged.rawNativePorts,
          ack: () => ackSent(next),
        });
        sync();
        return;
      }
      const { wireValue, nativeTransfer, threadPorts, transferBuffers } = prepared.commit();
      attach();
      try {
        port.postMessage(
          {
            version: VERSION,
            type: 'message',
            id: next,
            value: wireValue,
            ...(threadPorts.length ? { threadPorts } : {}),
            ...(transferBuffers.length ? { transferBuffers } : {}),
          },
          nativeTransfer,
        );
      } catch (error) {
        for (const item of nativeTransfer) {
          if (isNativeMessagePort(item)) item.close();
        }
        throw error;
      }
      id = next;
      pending.set(next, { size: prepared.size, transferSize: prepared.transferSize });
      sync();
    },
    start() {
      if (closed) return;
      ready = true;
      attach();
      drain();
    },
    close(callback?: unknown) {
      if (typeof callback === 'function') {
        if (closed) {
          queueMicrotask(() => (callback as () => void)());
        } else {
          target.once('close', callback as () => void);
        }
      }
      if (closed || closing) return;
      closing = true;
      finishClose();
    },
    ref() {
      explicitRef = true;
      sync();
    },
    unref() {
      explicitRef = false;
      sync();
    },
    hasRef(): boolean {
      return explicitRef !== undefined ? explicitRef : target.listenerCount('message') > 0;
    },
    addEventListener(
      type: string,
      listener: EventListenerInput | null | undefined,
      listenerOptions?: boolean | { once?: boolean },
    ) {
      if (
        listener === null ||
        listener === undefined ||
        (typeof listener !== 'function' && typeof listener !== 'object')
      ) {
        return;
      }
      const once =
        typeof listenerOptions === 'object' &&
        listenerOptions !== null &&
        Boolean(listenerOptions.once);
      const invoke = (eventObj: unknown) => {
        if (typeof listener === 'function') listener.call(api, eventObj);
        else if (typeof listener.handleEvent === 'function') listener.handleEvent(eventObj);
      };
      const wrapper = (...args: unknown[]) => {
        if (once) api.removeEventListener(type, listener);
        if (type === 'message') {
          invoke({ type: 'message', data: args[0], target: api, currentTarget: api });
        } else {
          invoke({ type, target: api, currentTarget: api });
        }
      };
      let list = domListeners.get(listener);
      if (!list) {
        list = [];
        domListeners.set(listener, list);
      }
      list.push({ type, wrapper });
      if (type === 'message') {
        suppressAutoStart = true;
        try {
          target.on(type, wrapper);
        } finally {
          suppressAutoStart = false;
        }
      } else {
        target.on(type, wrapper);
      }
    },
    removeEventListener(type: string, listener: EventListenerInput | null | undefined) {
      if (
        listener === null ||
        listener === undefined ||
        (typeof listener !== 'function' && typeof listener !== 'object')
      ) {
        return;
      }
      const list = domListeners.get(listener);
      if (!list) return;
      const idx = list.findIndex((entry) => entry.type === type);
      if (idx < 0) return;
      const [removed] = list.splice(idx, 1);
      if (removed) target.removeListener(type, removed.wrapper);
    },
  });

  const control: ThreadPortControl = {
    transferable,
    isSamePort: (other) => other === port,
    isDetachedOrClosed: () => closed || closing || detached,
    detachForTransfer() {
      if (closed || closing || detached) {
        throw new DOMException(
          'MessagePort in transfer list is already detached.',
          'DataCloneError',
        );
      }
      const peer = localPeer;
      const ownStaged = localStaged.splice(0);
      localPeer = undefined;
      if (peer) {
        const peerStaged = peer.takeStaged();
        peer.clearPeer();
        if (ownStaged.length > 0) {
          peer.attachForNative();
          peer.flushStagedToNative(ownStaged);
        }
        if (peerStaged.length > 0) {
          flushEntriesToNative(peerStaged);
        }
      }
      detached = true;
      closed = true;
      port.onmessage = null;
      attached = false;
      pending.clear();
      incoming.length = 0;
      target.removeListener('newListener', changed);
      target.removeListener('removeListener', changed);
      sync();
      return port;
    },
    relocateLocal(nextRetain, nextRelease) {
      if (closed || closing || detached) {
        throw new DOMException(
          'MessagePort in transfer list is already detached.',
          'DataCloneError',
        );
      }
      const savedPeer = localPeer;
      const savedStaged = localStaged.splice(0);
      localPeer = undefined;
      detached = true;
      closed = true;
      port.onmessage = null;
      attached = false;
      pending.clear();
      incoming.length = 0;
      target.removeListener('newListener', changed);
      target.removeListener('removeListener', changed);
      sync();
      const savedId = id;
      const savedLastId = lastId;
      const moved = createThreadPort(port, nextRetain, nextRelease, false, {
        lazy: true,
        transferable: true,
        initialId: savedId,
        initialLastId: savedLastId,
      });
      if (savedPeer) {
        moved.control.setPeer(savedPeer);
        savedPeer.setPeer(moved.control);
      }
      if (savedStaged.length > 0) {
        moved.control.adoptStaged(savedStaged);
      }
      return { api: moved.api, control: moved.control, stop: moved.stop };
    },
    enqueueStaged(entry) {
      if (closed) {
        for (const moved of entry.movedControls) moved.stop();
        for (const raw of entry.rawNativePorts) raw.close();
        entry.ack();
        return;
      }
      localStaged.push(entry);
      scheduleStagedDrain();
    },
    adoptStaged(entries) {
      if (closed) return;
      localStaged.push(...entries);
      scheduleStagedDrain();
    },
    takeStaged() {
      return localStaged.splice(0);
    },
    flushStagedToNative(entries) {
      if (!closed) flushEntriesToNative(entries);
    },
    attachForNative() {
      attach();
    },
    notifyPeerClose() {
      if (!closed) attach();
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
    if (closed) return undefined;
    if (incoming.length > 0) {
      const next = incoming.shift();
      if (!next) return undefined;
      port.postMessage({ version: VERSION, type: 'ack', id: next.id });
      return { message: next.value };
    }
    if (localStaged.length > 0) {
      const next = localStaged.shift();
      if (!next) return undefined;
      lastId = Math.max(lastId, next.id);
      next.ack();
      return { message: next.value };
    }
    return undefined;
  });

  return {
    api,
    control,
    stop,
    ready() {
      ready = true;
      attach();
      drain();
      sync();
    },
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
