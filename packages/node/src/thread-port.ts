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

interface ThreadPortControl {
  readonly transferable: boolean;
  isSamePort(other: MessagePort): boolean;
  isDetachedOrClosed(): boolean;
  detachForTransfer(): MessagePort;
  enqueueLocal(id: number, value: unknown): void;
  notifyPeerClose(): void;
  setPeer(peer: ThreadPortControl): void;
  clearPeer(): void;
}

export interface ThreadPortOptions {
  lazy?: boolean;
  transferable?: boolean;
}

export interface PreparedThreadTransfer {
  readonly size: number;
  commit(): {
    wireValue: unknown;
    nativeTransfer: Transferable[];
    threadPorts: MessagePort[];
  };
}

const threadPortControls = new WeakMap<object, ThreadPortControl>();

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
  const size = threadValueSize([snapshot, list]);
  return {
    size,
    commit() {
      const portMap = new Map<object, MessagePort>();
      const nativeTransfer: Transferable[] = [];
      const threadPorts: MessagePort[] = [];
      for (const item of list) {
        if (item instanceof ArrayBuffer) {
          nativeTransfer.push(item);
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
      return { wireValue, nativeTransfer, threadPorts };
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
export function threadValueSize(value: unknown): number {
  const {
    threadMessageBytes: LIMIT,
    threadGraphNodes: NODES,
    threadGraphEdges: EDGES,
    threadGraphDepth: DEPTH,
  } = resourceLimits().child;
  const seen = new Set<object>();
  const buffers = new Set<ArrayBufferLike>();
  let bytes = 0;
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
        bytes += buffer.byteLength;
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
  return bytes;
}

type EventListenerInput = ((event: unknown) => void) | { handleEvent(event: unknown): void };

/**
 * One end of a worker_threads message channel between two guest Workers (or within one).
 *
 * As in Node, a busy peer never ends the port: postMessage queues the message and
 * the peer reads it when its event loop turns. The receiver acknowledges each
 * message when it reads it; acknowledgements only bound memory (unread messages
 * and bytes per direction; a postMessage past either throws E2BIG) and let close()
 * wait until the peer has everything sent. Nothing here has a deadline. The port
 * ends when either side closes it, when the owner of the thread's record reports
 * its termination (`stop`), when transferred, or when the peer violates the protocol.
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
  const QUEUED = resourceLimits().child.threadQueuedBytes;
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
  let localPeer: ThreadPortControl | undefined;
  let id = 0;
  let lastId = 0;
  let bytes = 0;
  let incomingBytes = 0;
  // Received via MessagePort.onmessage, not yet emitted or drained.
  const incoming: Array<{ id: number; value: unknown; size: number }> = [];
  // Synchronous shadow queue for untransferred local MessageChannel peers.
  const localSyncQueue: Array<{ id: number; value: unknown }> = [];
  const consumedLocalIds = new Set<number>();
  // Sent but not yet read by the peer: message id to its counted size.
  const pending = new Map<number, number>();
  const domListeners = new WeakMap<
    object,
    Array<{ type: string; wrapper: (...args: unknown[]) => void }>
  >();

  const unlinkPeer = () => {
    const peer = localPeer;
    if (!peer) return;
    localPeer = undefined;
    localSyncQueue.length = 0;
    peer.clearPeer();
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

  const stop = () => {
    if (closed) return;
    closed = true;
    unlinkPeer();
    port.onmessage = null;
    port.close();
    pending.clear();
    incoming.length = 0;
    localSyncQueue.length = 0;
    consumedLocalIds.clear();
    bytes = 0;
    incomingBytes = 0;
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
    while (incoming.length && !closed) {
      const next = incoming.shift();
      if (!next) break;
      incomingBytes -= next.size;
      port.postMessage({ version: VERSION, type: 'ack', id: next.id });
      target.emit('message', next.value);
    }
  });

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
      if (consumedLocalIds.delete(message.id)) {
        closeRawPorts();
        return;
      }
      const shadowIdx = localSyncQueue.findIndex((entry) => entry.id === message.id);
      if (shadowIdx >= 0) localSyncQueue.splice(shadowIdx, 1);
      let size: number;
      try {
        size = threadValueSize(message.value);
      } catch {
        closeRawPorts();
        stop();
        return;
      }
      if (incoming.length >= MESSAGES || incomingBytes + size > QUEUED) {
        closeRawPorts();
        stop();
        return;
      }
      const value = wrapReceivedThreadPorts(message.value, rawThreadPorts, retain, release);
      incomingBytes += size;
      incoming.push({ id: message.id, value, size });
      drain();
    } else if (message.type === 'ack' && typeof message.id === 'number') {
      const size = pending.get(message.id);
      if (size === undefined) return;
      pending.delete(message.id);
      bytes -= size;
      finishClose();
      sync();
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
      if (prepared.size > LIMIT || pending.size >= MESSAGES || bytes + prepared.size > QUEUED)
        throw fault('E2BIG', 'Thread delivery queue exceeds limit');
      const { wireValue, nativeTransfer, threadPorts } = prepared.commit();
      attach();
      const next = id + 1;
      try {
        port.postMessage(
          {
            version: VERSION,
            type: 'message',
            id: next,
            value: wireValue,
            ...(threadPorts.length ? { threadPorts } : {}),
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
      pending.set(next, prepared.size);
      bytes += prepared.size;
      if (localPeer && nativeTransfer.length === 0) {
        localPeer.enqueueLocal(next, wireValue);
      }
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
      detached = true;
      closed = true;
      unlinkPeer();
      port.onmessage = null;
      attached = false;
      pending.clear();
      incoming.length = 0;
      localSyncQueue.length = 0;
      consumedLocalIds.clear();
      bytes = 0;
      incomingBytes = 0;
      target.removeListener('newListener', changed);
      target.removeListener('removeListener', changed);
      sync();
      return port;
    },
    enqueueLocal(msgId: number, value: unknown) {
      if (closed || localSyncQueue.length >= MESSAGES) return;
      localSyncQueue.push({ id: msgId, value });
    },
    notifyPeerClose() {
      if (!closed) attach();
    },
    setPeer(peer: ThreadPortControl) {
      localPeer = peer;
    },
    clearPeer() {
      localPeer = undefined;
      localSyncQueue.length = 0;
    },
  };
  threadPortControls.set(api, control);

  registerThreadPortReceiver(api, () => {
    if (closed) return undefined;
    if (incoming.length > 0) {
      const next = incoming.shift();
      if (!next) return undefined;
      incomingBytes -= next.size;
      port.postMessage({ version: VERSION, type: 'ack', id: next.id });
      return { message: next.value };
    }
    if (localSyncQueue.length > 0) {
      const next = localSyncQueue.shift();
      if (!next) return undefined;
      consumedLocalIds.add(next.id);
      port.postMessage({ version: VERSION, type: 'ack', id: next.id });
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
