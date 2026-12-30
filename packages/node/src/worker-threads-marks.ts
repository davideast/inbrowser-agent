import { inspect } from 'util/';
import { captured } from './context-hook';
import { nodeError } from './node-errors';
import { record } from './protocol';

const untransferables = new WeakSet<object>();
const uncloneables = new WeakSet<object>();
const refedNativePorts = new WeakSet<MessagePort>();
const movedThreadPorts = new WeakSet<object>();
const threadPortReceivers = new WeakMap<object, () => { message: unknown } | undefined>();
const broadcastChannelReceivers = new WeakMap<object, () => { message: unknown } | undefined>();
const threadPortClosedChecks = new WeakMap<object, () => boolean>();
const hostSetTimeout = globalThis.setTimeout.bind(globalThis);

let anyUntransferable = false;
let anyUncloneable = false;

export const NativeMessageChannel: typeof MessageChannel = globalThis.MessageChannel;
export const NativeBroadcastChannel: typeof BroadcastChannel | undefined =
  typeof globalThis.BroadcastChannel === 'function' ? globalThis.BroadcastChannel : undefined;
const NativeMessagePortProto: object | null =
  typeof globalThis.MessagePort === 'function' ? globalThis.MessagePort.prototype : null;
const NativeWasmMemoryProto: object | null =
  typeof WebAssembly === 'object' && typeof WebAssembly.Memory === 'function'
    ? WebAssembly.Memory.prototype
    : null;
const NativeWasmModuleProto: object | null =
  typeof WebAssembly === 'object' && typeof WebAssembly.Module === 'function'
    ? WebAssembly.Module.prototype
    : null;
const wasmMemoryBufferGetter = NativeWasmMemoryProto
  ? Object.getOwnPropertyDescriptor(NativeWasmMemoryProto, 'buffer')?.get
  : undefined;
const wasmModuleCustomSections =
  typeof WebAssembly === 'object' && typeof WebAssembly.Module === 'function'
    ? WebAssembly.Module.customSections
    : undefined;
const hostStructuredClone = globalThis.structuredClone.bind(globalThis);

export function isWasmMemory(value: unknown): value is WebAssembly.Memory {
  if (
    NativeWasmMemoryProto === null ||
    typeof wasmMemoryBufferGetter !== 'function' ||
    typeof value !== 'object' ||
    value === null ||
    !Object.prototype.isPrototypeOf.call(NativeWasmMemoryProto, value)
  ) {
    return false;
  }
  try {
    Reflect.apply(wasmMemoryBufferGetter, value, []);
    return true;
  } catch {
    return false;
  }
}

export function isSharedWasmMemory(value: unknown): value is WebAssembly.Memory {
  if (
    NativeWasmMemoryProto === null ||
    typeof wasmMemoryBufferGetter !== 'function' ||
    typeof SharedArrayBuffer !== 'function' ||
    typeof value !== 'object' ||
    value === null ||
    !Object.prototype.isPrototypeOf.call(NativeWasmMemoryProto, value)
  ) {
    return false;
  }
  try {
    return Reflect.apply(wasmMemoryBufferGetter, value, []) instanceof SharedArrayBuffer;
  } catch {
    return false;
  }
}

export function isWasmModule(value: unknown): boolean {
  if (
    NativeWasmModuleProto === null ||
    typeof value !== 'object' ||
    value === null ||
    !Object.prototype.isPrototypeOf.call(NativeWasmModuleProto, value)
  ) {
    return false;
  }
  if (typeof wasmModuleCustomSections !== 'function') return true;
  try {
    Reflect.apply(wasmModuleCustomSections, WebAssembly.Module, [value, '']);
    return true;
  } catch {
    return false;
  }
}

export function isNativeMessagePort(value: unknown): value is MessagePort {
  return (
    NativeMessagePortProto !== null &&
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.isPrototypeOf.call(NativeMessagePortProto, value)
  );
}

export function isThreadPort(value: unknown): boolean {
  return typeof value === 'object' && value !== null && threadPortReceivers.has(value);
}

export function markMovedThreadPort(port: object): void {
  movedThreadPorts.add(port);
}

export function isMovedThreadPort(value: unknown): boolean {
  return typeof value === 'object' && value !== null && movedThreadPorts.has(value);
}

type ThreadPortMover = (port: object) => object;
let threadPortMover: ThreadPortMover | undefined;

export function registerThreadPortMover(mover: ThreadPortMover): void {
  threadPortMover = mover;
}

type StructuredClonePortHandler = (
  value: unknown,
  transfer: unknown[],
  delegate: (nextValue: unknown, nextTransfer: Transferable[]) => unknown,
) => unknown;
let structuredClonePortHandler: StructuredClonePortHandler | undefined;

export function registerStructuredClonePortHandler(handler: StructuredClonePortHandler): void {
  structuredClonePortHandler = handler;
}

export interface CustomCloneEntry {
  clone: () => unknown;
  sizeBytes: number;
}
type CustomCloneHook = (value: unknown) => CustomCloneEntry | undefined;
const customCloneHooks: CustomCloneHook[] = [];

export function registerCustomCloneHook(hook: CustomCloneHook): void {
  if (!customCloneHooks.includes(hook)) customCloneHooks.push(hook);
}

export function matchCustomClone(value: unknown): CustomCloneEntry | undefined {
  const len = customCloneHooks.length;
  if (len === 0 || value === null || typeof value !== 'object') {
    return undefined;
  }
  for (let i = 0; i < len; i++) {
    const entry = customCloneHooks[i](value);
    if (entry) return entry;
  }
  return undefined;
}

function isCustomCloneLeaf(value: object): boolean {
  return (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof Date ||
    value instanceof RegExp ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) ||
    isWasmMemory(value) ||
    isWasmModule(value)
  );
}

interface ExtractedCustomClones {
  value: unknown;
  clones: Map<number, CustomCloneEntry> | null;
  markerKey: string;
}

function extractCustomClones(root: unknown): ExtractedCustomClones {
  if (customCloneHooks.length === 0 || root === null || typeof root !== 'object') {
    return { value: root, clones: null, markerKey: '' };
  }
  if (isCustomCloneLeaf(root)) {
    return { value: root, clones: null, markerKey: '' };
  }
  let clones: Map<number, CustomCloneEntry> | null = null;
  let markerKey = '';
  let nextId = 0;
  const recordClone = (entry: CustomCloneEntry): Record<string, number> => {
    if (clones === null) {
      clones = new Map<number, CustomCloneEntry>();
      markerKey = `__ibClone_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
    }
    const id = nextId++;
    clones.set(id, entry);
    return { [markerKey]: id };
  };
  const direct = matchCustomClone(root);
  if (direct) {
    return { value: recordClone(direct), clones, markerKey };
  }
  let seen: Set<object> | null = null;
  const walk = (node: unknown): unknown => {
    if (node === null || typeof node !== 'object') return node;
    if (isCustomCloneLeaf(node)) return node;
    const matched = matchCustomClone(node);
    if (matched) return recordClone(matched);
    if (seen === null) {
      seen = new Set<object>();
    } else if (seen.has(node)) {
      return node;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      let out: unknown[] | null = null;
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        const next = walk(item);
        if (next !== item) {
          if (out === null) out = node.slice();
          out[i] = next;
        }
      }
      return out ?? node;
    }
    if (Object.getPrototypeOf(node) === Object.prototype) {
      let out: Record<string, unknown> | null = null;
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const val = (node as Record<string, unknown>)[key];
        const next = walk(val);
        if (next !== val) {
          if (out === null) out = { ...(node as Record<string, unknown>) };
          out[key] = next;
        }
      }
      return out ?? node;
    }
    return node;
  };
  const rewritten = walk(root);
  return { value: clones !== null ? rewritten : root, clones, markerKey };
}

function restoreCustomClones(
  root: unknown,
  clones: Map<number, CustomCloneEntry> | null,
  markerKey: string,
): unknown {
  if (clones === null || clones.size === 0) return root;
  const seen = new Set<object>();
  const walk = (node: unknown): unknown => {
    if (node === null || typeof node !== 'object') return node;
    if (
      Object.getPrototypeOf(node) === Object.prototype &&
      Object.keys(node).length === 1 &&
      Object.hasOwn(node, markerKey)
    ) {
      const id = Reflect.get(node, markerKey);
      if (typeof id === 'number') {
        const entry = clones.get(id);
        if (entry) return entry.clone();
      }
    }
    if (seen.has(node)) return node;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) node[i] = walk(node[i]);
      return node;
    }
    if (Object.getPrototypeOf(node) === Object.prototype) {
      for (const key of Object.keys(node)) {
        Reflect.set(node, key, walk(Reflect.get(node, key)));
      }
    }
    return node;
  };
  return walk(root);
}

let channelSupportInstalled = false;
let structuredCloneWrapped = false;

export function markAsUntransferable(object: unknown): void {
  if ((typeof object === 'object' && object !== null) || typeof object === 'function') {
    untransferables.add(object);
    anyUntransferable = true;
  }
}

export function isMarkedAsUntransferable(object: unknown): boolean {
  if (!anyUntransferable) return false;
  if ((typeof object !== 'object' || object === null) && typeof object !== 'function') {
    return false;
  }
  return untransferables.has(object);
}

export function markAsUncloneable(object: unknown): void {
  if ((typeof object === 'object' && object !== null) || typeof object === 'function') {
    uncloneables.add(object);
    anyUncloneable = true;
  }
}

export function isMarkedAsUncloneable(object: unknown): boolean {
  if (!anyUncloneable) return false;
  if ((typeof object !== 'object' || object === null) && typeof object !== 'function') {
    return false;
  }
  return uncloneables.has(object);
}

export function hasAnyUncloneable(): boolean {
  return anyUncloneable;
}

/**
 * Node's v8 serializer ignores the uncloneable bit on JS built-in value types
 * (arrays, ArrayBuffers/views, Map/Set, Date/RegExp, boxed primitives) and only
 * consults it for ordinary/host objects, errors and blobs.
 */
export function isEffectiveUncloneable(value: unknown): boolean {
  if (!isMarkedAsUncloneable(value)) return false;
  if (typeof value === 'function') return true;
  if (typeof value !== 'object' || value === null) return false;
  if (
    Array.isArray(value) ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value) ||
    value instanceof Map ||
    value instanceof Set ||
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Boolean ||
    value instanceof Number ||
    value instanceof String ||
    (typeof BigInt === 'function' && value instanceof BigInt) ||
    isWasmMemory(value) ||
    isWasmModule(value)
  ) {
    return false;
  }
  return true;
}

export function assertTransferableAllowed(transfer: readonly unknown[]): void {
  if (!anyUntransferable) return;
  for (const item of transfer) {
    if (isMarkedAsUntransferable(item)) {
      throw new DOMException('Cannot transfer object of unsupported type.', 'DataCloneError');
    }
  }
}

export function assertCloneableGraph(root: unknown): void {
  if (!anyUncloneable) return;
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  let steps = 0;
  while (stack.length > 0) {
    if (++steps > 2_000_000) {
      throw new DOMException('Cannot clone object of unsupported type.', 'DataCloneError');
    }
    const cur = stack.pop();
    if (cur === null || (typeof cur !== 'object' && typeof cur !== 'function')) continue;
    if (isEffectiveUncloneable(cur)) {
      throw new DOMException('Cannot clone object of unsupported type.', 'DataCloneError');
    }
    if (typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (
      cur instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer === 'function' && cur instanceof SharedArrayBuffer) ||
      ArrayBuffer.isView(cur) ||
      cur instanceof Date ||
      cur instanceof RegExp ||
      cur instanceof Boolean ||
      cur instanceof Number ||
      cur instanceof String ||
      (typeof BigInt === 'function' && cur instanceof BigInt) ||
      (typeof Blob === 'function' && cur instanceof Blob) ||
      isWasmMemory(cur) ||
      isWasmModule(cur) ||
      isNativeMessagePort(cur) ||
      isThreadPort(cur)
    ) {
      continue;
    }
    if (cur instanceof Map) {
      for (const [k, v] of cur.entries()) stack.push(k, v);
    } else if (cur instanceof Set) {
      for (const item of cur.values()) stack.push(item);
    } else if (cur instanceof Error) {
      if (Object.hasOwn(cur, 'cause')) stack.push(Reflect.get(cur, 'cause'));
    } else {
      for (const key of Object.keys(cur)) {
        stack.push(Reflect.get(cur, key));
      }
    }
  }
}

export function registerThreadPortReceiver(
  portApi: object,
  receiver: () => { message: unknown } | undefined,
): void {
  threadPortReceivers.set(portApi, receiver);
}

export function registerThreadPortClosedCheck(portApi: object, isClosed: () => boolean): void {
  threadPortClosedChecks.set(portApi, isClosed);
}

let messageEventWrapped = false;

function formatEventValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'symbol'
  ) {
    return String(value);
  }
  return inspect(value);
}

function isValidEventSource(value: unknown): boolean {
  if (isThreadPort(value) || isNativeMessagePort(value)) return true;
  if (typeof Window === 'function' && value instanceof Window) return true;
  if (typeof ServiceWorker === 'function' && value instanceof ServiceWorker) return true;
  return false;
}

export function installGlobalMessageEvent(): void {
  if (messageEventWrapped) return;
  const NativeMessageEvent = globalThis.MessageEvent;
  if (typeof NativeMessageEvent !== 'function') return;
  messageEventWrapped = true;

  class NodeMessageEvent<T = unknown> extends NativeMessageEvent<T> {
    constructor(type: string, eventInitDict?: unknown) {
      if (arguments.length === 0) {
        super(...(arguments as unknown as [string]));
        return;
      }
      if (eventInitDict === undefined || eventInitDict === null) {
        super(type);
        return;
      }
      if (typeof eventInitDict !== 'object') {
        super(type, eventInitDict as MessageEventInit<T>);
        return;
      }
      const dict = eventInitDict as Record<string, unknown>;
      let hasCustomSource = false;
      let rawSource: unknown = null;
      if ('source' in dict && dict.source !== undefined && dict.source !== null) {
        if (!isValidEventSource(dict.source)) {
          throw new TypeError(
            `MessageEvent constructor: Expected eventInitDict.source ("${formatEventValue(dict.source)}") to be an instance of MessagePort.`,
          );
        }
        rawSource = dict.source;
        if (isThreadPort(rawSource)) {
          hasCustomSource = true;
        }
      }

      let hasCustomPorts = false;
      let normalizedPorts: unknown[] = [];
      if ('ports' in dict && dict.ports !== undefined) {
        const rawPorts = dict.ports;
        if (
          rawPorts === null ||
          typeof rawPorts !== 'object' ||
          typeof Reflect.get(rawPorts, Symbol.iterator) !== 'function'
        ) {
          throw new TypeError(
            `MessageEvent constructor: eventInitDict.ports (${formatEventValue(rawPorts)}) is not iterable.`,
          );
        }
        normalizedPorts = Array.from(rawPorts as Iterable<unknown>);
        for (let i = 0; i < normalizedPorts.length; i++) {
          const item = normalizedPorts[i];
          if (!isThreadPort(item) && !isNativeMessagePort(item)) {
            throw new TypeError(
              `MessageEvent constructor: Expected eventInitDict.ports[${i}] ("${formatEventValue(item)}") to be an instance of MessagePort.`,
            );
          }
          if (isThreadPort(item)) {
            hasCustomPorts = true;
          }
        }
      }

      const nativeInit: MessageEventInit<T> = {};
      if ('data' in dict) nativeInit.data = dict.data as T;
      if ('origin' in dict && dict.origin !== undefined) nativeInit.origin = String(dict.origin);
      if ('lastEventId' in dict && dict.lastEventId !== undefined)
        nativeInit.lastEventId = String(dict.lastEventId);
      if ('bubbles' in dict) nativeInit.bubbles = Boolean(dict.bubbles);
      if ('cancelable' in dict) nativeInit.cancelable = Boolean(dict.cancelable);
      if ('composed' in dict) nativeInit.composed = Boolean(dict.composed);
      if (!hasCustomSource && rawSource !== null) {
        nativeInit.source = rawSource as MessageEventSource;
      }
      if (!hasCustomPorts && normalizedPorts.length > 0) {
        nativeInit.ports = normalizedPorts as MessagePort[];
      }

      super(type, nativeInit);

      if (hasCustomSource) {
        Object.defineProperty(this, 'source', {
          configurable: true,
          enumerable: true,
          get: () => rawSource,
        });
      }
      if (hasCustomPorts) {
        const frozenPorts = Object.freeze([...normalizedPorts]);
        Object.defineProperty(this, 'ports', {
          configurable: true,
          enumerable: true,
          get: () => frozenPorts,
        });
      }
    }
  }
  Object.defineProperty(NodeMessageEvent, 'name', {
    configurable: true,
    value: 'MessageEvent',
  });
  Object.defineProperty(globalThis, 'MessageEvent', {
    configurable: true,
    writable: true,
    value: NodeMessageEvent,
  });
}

export function ensureChannelPrototypes(): void {
  if (NativeBroadcastChannel) {
    const bcProto = NativeBroadcastChannel.prototype;
    if (typeof Reflect.get(bcProto, 'ref', bcProto) !== 'function') {
      Object.defineProperties(bcProto, {
        ref: {
          value: function ref(this: BroadcastChannel) {
            return this;
          },
          writable: true,
          enumerable: false,
          configurable: true,
        },
        unref: {
          value: function unref(this: BroadcastChannel) {
            return this;
          },
          writable: true,
          enumerable: false,
          configurable: true,
        },
      });
    }
  }

  if (typeof globalThis.MessagePort === 'function') {
    const mpProto = globalThis.MessagePort.prototype;
    if (typeof Reflect.get(mpProto, 'ref', mpProto) !== 'function') {
      Object.defineProperties(mpProto, {
        ref: {
          value: function ref(this: MessagePort) {
            refedNativePorts.add(this);
            return this;
          },
          writable: true,
          enumerable: true,
          configurable: true,
        },
        unref: {
          value: function unref(this: MessagePort) {
            refedNativePorts.delete(this);
            return this;
          },
          writable: true,
          enumerable: true,
          configurable: true,
        },
        hasRef: {
          value: function hasRef(this: MessagePort) {
            return refedNativePorts.has(this);
          },
          writable: true,
          enumerable: true,
          configurable: true,
        },
      });
    }
  }

  for (const [ctor, tag] of [
    [globalThis.MessageChannel, 'MessageChannel'],
    [globalThis.MessagePort, 'MessagePort'],
    [NativeBroadcastChannel, 'BroadcastChannel'],
  ] as const) {
    if (typeof ctor !== 'function') continue;
    const proto = ctor.prototype as object | undefined;
    if (!proto) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag);
    if (
      !desc ||
      desc.value !== tag ||
      desc.writable !== false ||
      desc.enumerable !== false ||
      desc.configurable !== true
    ) {
      Object.defineProperty(proto, Symbol.toStringTag, {
        value: tag,
        writable: false,
        enumerable: false,
        configurable: true,
      });
    }
  }

  if (channelSupportInstalled) return;
  channelSupportInstalled = true;

  if (typeof globalThis.MessagePort === 'function') {
    Object.defineProperty(globalThis.MessagePort, Symbol.hasInstance, {
      configurable: true,
      value(value: unknown): boolean {
        return isNativeMessagePort(value) || isThreadPort(value);
      },
    });
  }
}

export function installStructuredCloneMarks(): void {
  if (structuredCloneWrapped) return;
  let owner: object | null = globalThis;
  let desc: PropertyDescriptor | undefined;
  while (owner && !(desc = Object.getOwnPropertyDescriptor(owner, 'structuredClone'))) {
    owner = Object.getPrototypeOf(owner);
  }
  if (!owner || typeof desc?.value !== 'function') return;
  structuredCloneWrapped = true;
  // Invariant: desc.value narrowed callable above.
  const baseClone = desc.value as (this: unknown, ...args: unknown[]) => unknown;
  const wrapped = {
    structuredClone(this: unknown, value: unknown, options?: unknown): unknown {
      if (arguments.length === 0) {
        throw nodeError(TypeError, 'ERR_MISSING_ARGS', 'The "value" argument must be specified');
      }
      if (
        options !== undefined &&
        options !== null &&
        typeof options !== 'object' &&
        typeof options !== 'function'
      ) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_ARG_TYPE',
          "Failed to execute 'structuredClone': Options cannot be converted to a dictionary",
        );
      }
      let transfer: unknown[] | undefined;
      let nextOptions = options;
      if (record(options) && 'transfer' in options) {
        const raw = options.transfer;
        if (raw !== undefined) {
          if (
            raw !== null &&
            (typeof raw === 'object' || typeof raw === 'function') &&
            typeof Reflect.get(raw, Symbol.iterator) === 'function'
          ) {
            // Invariant: narrowed to iterable object above.
            transfer = Array.from(raw as Iterable<unknown>);
            nextOptions = { transfer };
          } else {
            throw nodeError(
              TypeError,
              'ERR_INVALID_ARG_TYPE',
              "Failed to execute 'structuredClone': transfer in Options cannot be converted to sequence.",
            );
          }
        }
      }
      if (transfer) assertTransferableAllowed(transfer);
      assertCloneableGraph(value);
      const { value: preparedValue, clones, markerKey } = extractCustomClones(value);
      if (transfer && structuredClonePortHandler && transfer.some(isThreadPort)) {
        const cloned = structuredClonePortHandler(preparedValue, transfer, (nv, nt) =>
          Reflect.apply(baseClone, this, [nv, { transfer: nt }]),
        );
        return restoreCustomClones(cloned, clones, markerKey);
      }
      const cloned =
        arguments.length === 1
          ? Reflect.apply(baseClone, this, [preparedValue])
          : Reflect.apply(baseClone, this, [preparedValue, nextOptions]);
      return restoreCustomClones(cloned, clones, markerKey);
    },
  }.structuredClone;
  Object.defineProperty(wrapped, 'length', {
    configurable: true,
    value: baseClone.length,
  });
  Object.defineProperty(owner, 'structuredClone', { ...desc, value: wrapped });
}

export function receiveMessageOnPort(port: unknown): { message: unknown } | undefined {
  if (typeof port === 'object' && port !== null) {
    const threadReceiver = threadPortReceivers.get(port);
    if (threadReceiver) {
      return threadReceiver();
    }
    const bcReceiver = broadcastChannelReceivers.get(port);
    if (bcReceiver) {
      return bcReceiver();
    }
  }
  if (isNativeMessagePort(port)) {
    return undefined;
  }
  throw nodeError(
    TypeError,
    'ERR_INVALID_ARG_TYPE',
    'The "port" argument must be a MessagePort instance',
  );
}

export function moveMessagePortToContext<T>(
  port: T,
  contextifiedSandbox: unknown,
  isVmContext?: (obj: object) => boolean,
): T {
  const isThread = isThreadPort(port);
  if (!isThread && !isNativeMessagePort(port)) {
    throw nodeError(
      TypeError,
      'ERR_INVALID_ARG_TYPE',
      'The "port" argument must be an instance of MessagePort.',
    );
  }
  if (typeof contextifiedSandbox !== 'object' || contextifiedSandbox === null) {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'Invalid context argument');
  }
  if (
    isThread &&
    typeof port === 'object' &&
    port !== null &&
    threadPortClosedChecks.get(port)?.()
  ) {
    throw nodeError(Error, 'ERR_CLOSED_MESSAGE_PORT', 'Cannot send data on closed MessagePort');
  }
  if (isVmContext && !isVmContext(contextifiedSandbox)) {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'Invalid context argument');
  }
  if (isThread && threadPortMover && typeof port === 'object' && port !== null) {
    // Invariant: mover returns an equivalent MessagePort wrapper instance.
    return threadPortMover(port) as T;
  }
  if (isNativeMessagePort(port)) {
    try {
      // Invariant: cloning a native MessagePort with transfer returns a MessagePort.
      return hostStructuredClone(port, { transfer: [port] }) as unknown as T;
    } catch {
      const inert = new NativeMessageChannel();
      inert.port1.close();
      inert.port2.close();
      return inert.port1 as unknown as T;
    }
  }
  return port;
}

type BcHandler = ((this: BroadcastChannel, ev: MessageEvent) => unknown) | null;

const BC_ENVELOPE_KEY = '__ibbcOrigin';

function assertBroadcastCloneable(root: unknown): void {
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  let steps = 0;
  while (stack.length > 0) {
    if (++steps > 2_000_000) return;
    const cur = stack.pop();
    if (cur === null || typeof cur !== 'object') continue;
    if (isNativeMessagePort(cur) || isThreadPort(cur)) {
      throw new DOMException(
        'Object that needs transfer was found in message but not listed in transferList',
        'DataCloneError',
      );
    }
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (
      cur instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer === 'function' && cur instanceof SharedArrayBuffer) ||
      ArrayBuffer.isView(cur) ||
      cur instanceof Date ||
      cur instanceof RegExp ||
      cur instanceof Boolean ||
      cur instanceof Number ||
      cur instanceof String ||
      (typeof BigInt === 'function' && cur instanceof BigInt) ||
      (typeof Blob === 'function' && cur instanceof Blob) ||
      isWasmMemory(cur) ||
      isWasmModule(cur)
    ) {
      continue;
    }
    if (cur instanceof Map) {
      for (const [k, v] of cur.entries()) stack.push(k, v);
    } else if (cur instanceof Set) {
      for (const item of cur.values()) stack.push(item);
    } else if (cur instanceof Error) {
      if (Object.hasOwn(cur, 'cause')) stack.push(Reflect.get(cur, 'cause'));
    } else {
      for (const key of Object.keys(cur)) {
        stack.push(Reflect.get(cur, key));
      }
    }
  }
}

export function createScopedBroadcastChannel(
  retain: () => void,
  release: () => void,
  prefix: string,
): typeof BroadcastChannel {
  const Native = NativeBroadcastChannel;
  const threadOrigin = `${Math.random().toString(36).slice(2)}:${Date.now().toString(36)}`;
  const allChannels: ScopedBroadcastChannel[] = [];
  const byName = new Map<string, Set<ScopedBroadcastChannel>>();
  let flushScheduled = false;

  const scheduleFlush = () => {
    if (flushScheduled) return;
    flushScheduled = true;
    hostSetTimeout(() => {
      flushScheduled = false;
      const snapshot = allChannels.slice();
      for (const ch of snapshot) {
        ch._flushQueue();
      }
    }, 0);
  };

  class ScopedBroadcastChannel extends EventTarget {
    readonly #name: string;
    #native: BroadcastChannel | undefined;
    #closed = false;
    #held = false;
    #onmessage: BcHandler = null;
    #onmessageerror: BcHandler = null;
    #msgListenerCount = 0;
    readonly #queue: Array<{ type: 'message' | 'messageerror'; data: unknown }> = [];
    readonly #onMsgBound: EventListener;
    readonly #onErrBound: EventListener;
    readonly #dispatchScoped: (type: 'message' | 'messageerror', data: unknown) => void;

    constructor(name: string) {
      if (arguments.length === 0) {
        throw nodeError(TypeError, 'ERR_MISSING_ARGS', 'The "name" argument must be specified');
      }
      super();
      this.#name = `${name}`;
      if (!Native) {
        throw new ReferenceError('BroadcastChannel is not defined');
      }
      this.#onMsgBound = (ev: Event) => {
        if (typeof this.#onmessage === 'function') {
          Reflect.apply(this.#onmessage, this, [ev]);
        }
      };
      this.#onErrBound = (ev: Event) => {
        if (typeof this.#onmessageerror === 'function') {
          Reflect.apply(this.#onmessageerror, this, [ev]);
        }
      };
      this.#dispatchScoped = captured((type: 'message' | 'messageerror', data: unknown) => {
        if (this.#closed) return;
        this.dispatchEvent(new MessageEvent(type, { data }));
      });
      const native = new Native(`${prefix}${this.#name}`);
      native.onmessage = (ev: MessageEvent) => {
        const raw: unknown = ev.data;
        if (record(raw) && Reflect.get(raw, BC_ENVELOPE_KEY) === threadOrigin) return;
        const payload =
          record(raw) && typeof Reflect.get(raw, BC_ENVELOPE_KEY) === 'string'
            ? Reflect.get(raw, 'data')
            : raw;
        this._enqueue('message', payload);
      };
      native.onmessageerror = (ev: MessageEvent) => {
        this._enqueue('messageerror', ev.data);
      };
      this.#native = native;
      this.#held = true;
      allChannels.push(this);
      let group = byName.get(this.#name);
      if (!group) {
        group = new Set();
        byName.set(this.#name, group);
      }
      group.add(this);
      broadcastChannelReceivers.set(this, () => {
        if (this.#closed) return undefined;
        const idx = this.#queue.findIndex((item) => item.type === 'message');
        if (idx < 0) return undefined;
        const [item] = this.#queue.splice(idx, 1);
        return { message: item.data };
      });
      retain();
    }

    _enqueue(type: 'message' | 'messageerror', data: unknown): void {
      if (this.#closed) return;
      this.#queue.push({ type, data });
      if (
        this.#msgListenerCount > 0 ||
        (type === 'messageerror' && this.#onmessageerror !== null)
      ) {
        scheduleFlush();
      }
    }

    _flushQueue(): void {
      if (this.#closed || this.#queue.length === 0) return;
      if (this.#msgListenerCount === 0 && this.#onmessageerror === null) return;
      let remaining = this.#queue.length;
      while (!this.#closed && remaining-- > 0 && this.#queue.length > 0) {
        const next = this.#queue[0];
        if (next.type === 'message' && this.#msgListenerCount === 0) break;
        this.#queue.shift();
        this.#dispatchScoped(next.type, next.data);
      }
      if (
        !this.#closed &&
        this.#queue.length > 0 &&
        (this.#msgListenerCount > 0 || this.#onmessageerror !== null)
      ) {
        scheduleFlush();
      }
    }

    override addEventListener(
      type: string,
      callback: EventListenerOrEventListenerObject | null,
      options?: AddEventListenerOptions | boolean,
    ): void {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      super.addEventListener(type, callback, options);
      if (type === 'message' && callback !== null) {
        this.#msgListenerCount++;
        if (this.#queue.length > 0) scheduleFlush();
      }
    }

    override removeEventListener(
      type: string,
      callback: EventListenerOrEventListenerObject | null,
      options?: EventListenerOptions | boolean,
    ): void {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      super.removeEventListener(type, callback, options);
      if (type === 'message' && callback !== null && this.#msgListenerCount > 0) {
        this.#msgListenerCount--;
      }
    }

    get name(): string {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      return this.#name;
    }

    get onmessage(): BcHandler {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      return this.#onmessage;
    }

    set onmessage(value: unknown) {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      const next = typeof value === 'function' ? (value as BcHandler) : null;
      if (next === null && this.#onmessage !== null) {
        this.removeEventListener('message', this.#onMsgBound);
      } else if (next !== null && this.#onmessage === null) {
        this.addEventListener('message', this.#onMsgBound);
      }
      this.#onmessage = next;
    }

    get onmessageerror(): BcHandler {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      return this.#onmessageerror;
    }

    set onmessageerror(value: unknown) {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      const next = typeof value === 'function' ? (value as BcHandler) : null;
      if (next === null && this.#onmessageerror !== null) {
        this.removeEventListener('messageerror', this.#onErrBound);
      } else if (next !== null && this.#onmessageerror === null) {
        this.addEventListener('messageerror', this.#onErrBound);
      }
      this.#onmessageerror = next;
    }

    postMessage(message: unknown): void {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      if (arguments.length === 0) {
        throw nodeError(TypeError, 'ERR_MISSING_ARGS', 'The "message" argument must be specified');
      }
      if (this.#closed || !this.#native) {
        throw new DOMException('BroadcastChannel is closed.', 'InvalidStateError');
      }
      assertBroadcastCloneable(message);
      assertCloneableGraph(message);
      const cloned: unknown = hostStructuredClone(message);
      this.#native.postMessage({ [BC_ENVELOPE_KEY]: threadOrigin, data: cloned });
      const group = byName.get(this.#name);
      if (group) {
        let first = true;
        for (const peer of group) {
          if (peer === this || peer.#closed) continue;
          const payload = first ? cloned : hostStructuredClone(cloned);
          first = false;
          peer._enqueue('message', payload);
        }
      }
    }

    close(): void {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      if (this.#closed) return;
      this.#closed = true;
      this.#queue.length = 0;
      const idx = allChannels.indexOf(this);
      if (idx >= 0) allChannels.splice(idx, 1);
      const group = byName.get(this.#name);
      if (group) {
        group.delete(this);
        if (group.size === 0) byName.delete(this.#name);
      }
      if (this.#native) {
        this.#native.onmessage = null;
        this.#native.onmessageerror = null;
        this.#native.close();
        this.#native = undefined;
      }
      if (this.#held) {
        this.#held = false;
        release();
      }
    }

    ref(): this {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      if (!this.#closed && !this.#held) {
        this.#held = true;
        retain();
      }
      return this;
    }

    unref(): this {
      if (!(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      if (!this.#closed && this.#held) {
        this.#held = false;
        release();
      }
      return this;
    }

    [Symbol.for('nodejs.util.inspect.custom')](
      depth: number | null,
      opts: Record<string, unknown>,
      customInspect: (val: unknown, options?: unknown) => string,
    ): string {
      if (!this || typeof this !== 'object' || !(#name in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type BroadcastChannel',
        );
      }
      if (depth !== null && depth < 0) return 'BroadcastChannel';
      return `BroadcastChannel ${customInspect({ name: this.#name, active: !this.#closed }, opts)}`;
    }
  }
  Object.defineProperty(ScopedBroadcastChannel, 'name', {
    configurable: true,
    value: 'BroadcastChannel',
  });
  Object.defineProperty(ScopedBroadcastChannel.prototype, Symbol.toStringTag, {
    configurable: true,
    value: 'BroadcastChannel',
  });
  // Invariant: ScopedBroadcastChannel implements the BroadcastChannel Web API shape plus ref/unref.
  return ScopedBroadcastChannel as unknown as typeof BroadcastChannel;
}
