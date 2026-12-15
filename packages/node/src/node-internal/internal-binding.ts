// Browser-safe implementation of curated C++ `internalBinding(...)` namespaces
// needed by ported Node.js v24.23.0 `lib/` modules.
// Retained/adapted under the Node.js MIT license (vendor/node-v24.23.0/LICENSE).

import {
  canHaveBrand,
  enableReparentTracking,
  markReparented,
  safeGetProto,
} from '../brand-tracking';
import { offerUncaught } from '../uncaught-hook';
import { idnaToASCII } from '../url-domain';
import { formatWhatwgUrl } from '../url-format';
import { stringDecoderBinding } from './string_decoder-binding';
import { OS_SIGNALS, cloneSystemErrorMap } from './uv-errmap';

const ALL_PROPERTIES = 0;
const ONLY_WRITABLE = 1;
const ONLY_ENUMERABLE = 2;
const ONLY_CONFIGURABLE = 4;
const SKIP_STRINGS = 8;
const SKIP_SYMBOLS = 16;

const kPending = 0;
const kFulfilled = 1;
const kRejected = 2;

const canonicalIndexPattern = /^(?:0|[1-9]\d*)$/;
const MAX_ARRAY_INDEX = 4294967294;

function isArrayIndexKey(key: string): boolean {
  if (!canonicalIndexPattern.test(key)) return false;
  const num = Number(key);
  return num >= 0 && num <= MAX_ARRAY_INDEX;
}

const getProto = Object.getPrototypeOf;
const objectToString = Object.prototype.toString;
const nullProtoCtorNames = new WeakMap<object, string>();

function inferCtorName(value: object): string {
  try {
    const proto: unknown = getProto(value);
    if (proto !== null && typeof proto === 'object') {
      const desc = Object.getOwnPropertyDescriptor(proto, 'constructor');
      if (
        typeof desc?.value === 'function' &&
        typeof desc.value.name === 'string' &&
        desc.value.name !== ''
      ) {
        return desc.value.name;
      }
    }
  } catch {
    // Ignore proxy/getter failures.
  }
  return '';
}

const objectProto = Object.prototype;
const functionProto = Function.prototype;
const mapProto = Map.prototype;
const setProto = Set.prototype;
const nativeIsView = ArrayBuffer.isView;
const BRANDED_CTORS = new Set<object>([
  Map,
  Set,
  WeakMap,
  WeakSet,
  ArrayBuffer,
  Date,
  RegExp,
  Boolean,
  Number,
  String,
]);
if (typeof WeakRef === 'function') BRANDED_CTORS.add(WeakRef);
if (typeof FinalizationRegistry === 'function') BRANDED_CTORS.add(FinalizationRegistry);
if (typeof SharedArrayBuffer === 'function') BRANDED_CTORS.add(SharedArrayBuffer);

function hasBrandedCtorInChain(proto: object): boolean {
  let cur: object | null | undefined = proto;
  for (let i = 0; i < 16; i++) {
    if (cur === undefined) return true;
    if (cur === functionProto || cur === objectProto || cur === null) return false;
    if (BRANDED_CTORS.has(cur)) return true;
    cur = safeGetProto(cur);
  }
  return true;
}

function shouldMarkReparented(target: unknown): target is object {
  if (typeof target !== 'object' || target === null || nativeIsView(target)) return false;
  const prev = safeGetProto(target);
  return prev !== objectProto && prev !== null;
}

function markReparentedCtorProto(target: unknown, proto: unknown): void {
  if (typeof target !== 'function' || typeof proto !== 'function' || proto === functionProto) {
    return;
  }
  if (!hasBrandedCtorInChain(proto)) return;
  try {
    const desc = Object.getOwnPropertyDescriptor(target, 'prototype');
    if (
      desc &&
      typeof desc.value === 'object' &&
      desc.value !== null &&
      desc.value !== objectProto
    ) {
      markReparented(desc.value);
    }
  } catch {
    // Ignore throwing Proxy getOwnPropertyDescriptor traps.
  }
}

let protoTrackingInstalled = false;
/**
 * V8's internal getConstructorName sees the constructing function's identity
 * even after `setPrototypeOf(obj, null)` strips `constructor`. Best-effort JS
 * emulation for guest workers: record the pre-mutation name in a WeakMap, and
 * also record reparented objects/constructors for non-throwing brand checks.
 */
export function installNullProtoCtorTracking(): void {
  if (protoTrackingInstalled) return;
  protoTrackingInstalled = true;
  enableReparentTracking();
  const origSet = Object.setPrototypeOf;
  const origReflectSet = Reflect.setPrototypeOf;
  const origReflectConstruct = Reflect.construct;
  const preRecord = (target: unknown, proto: unknown): string => {
    if (proto !== null) return '';
    if ((typeof target !== 'object' && typeof target !== 'function') || target === null) return '';
    if (nullProtoCtorNames.has(target)) return '';
    const name = inferCtorName(target);
    return name === 'Object' ? '' : name;
  };
  Object.defineProperty(Object, 'setPrototypeOf', {
    configurable: true,
    writable: true,
    value: {
      setPrototypeOf(target: object, proto: object | null): object {
        const name = preRecord(target, proto);
        const mark = shouldMarkReparented(target);
        const res = origSet(target, proto);
        if (name) nullProtoCtorNames.set(target, name);
        if (mark) markReparented(target);
        else markReparentedCtorProto(target, proto);
        return res;
      },
    }.setPrototypeOf,
  });
  Object.defineProperty(Reflect, 'setPrototypeOf', {
    configurable: true,
    writable: true,
    value: {
      setPrototypeOf(target: object, proto: object | null): boolean {
        const name = preRecord(target, proto);
        const mark = shouldMarkReparented(target);
        const ok = origReflectSet(target, proto);
        if (ok) {
          if (name) nullProtoCtorNames.set(target, name);
          if (mark) markReparented(target);
          else markReparentedCtorProto(target, proto);
        }
        return ok;
      },
    }.setPrototypeOf,
  });
  Object.defineProperty(Reflect, 'construct', {
    configurable: true,
    writable: true,
    value: {
      construct(
        target: new (...args: unknown[]) => unknown,
        argumentsList: ArrayLike<unknown>,
        ...rest: unknown[]
      ): unknown {
        const hasNewTarget = rest.length > 0;
        const res: unknown = hasNewTarget
          ? origReflectConstruct(
              target,
              argumentsList,
              rest[0] as new (
                ...args: unknown[]
              ) => unknown,
            )
          : origReflectConstruct(target, argumentsList);
        if (
          hasNewTarget &&
          rest[0] !== target &&
          typeof res === 'object' &&
          res !== null &&
          !nativeIsView(res)
        ) {
          markReparented(res);
        }
        return res;
      },
    }.construct,
  });
  const protoDesc = Object.getOwnPropertyDescriptor(Object.prototype, '__proto__');
  const origProtoSet = protoDesc?.set;
  if (protoDesc?.configurable && typeof origProtoSet === 'function') {
    const wrappedSet = {
      set(this: unknown, proto: unknown): void {
        const applies = proto === null || typeof proto === 'object' || typeof proto === 'function';
        const name = preRecord(this, proto);
        const mark = applies && shouldMarkReparented(this);
        Reflect.apply(origProtoSet, this, [proto]);
        if (name && (typeof this === 'object' || typeof this === 'function') && this !== null) {
          nullProtoCtorNames.set(this, name);
        }
        if (mark) markReparented(this);
        else if (applies) markReparentedCtorProto(this, proto);
      },
    }.set;
    Object.defineProperty(wrappedSet, 'name', { value: 'set __proto__', configurable: true });
    Object.defineProperty(Object.prototype, '__proto__', { ...protoDesc, set: wrappedSet });
  }
  installCollectionIteratorTracking();
  installGuestProxyTracking();
}

function installGuestProxyTracking(): void {
  const NativeProxy = globalThis.Proxy;
  if (typeof NativeProxy !== 'function') return;
  const nativeRevocable = NativeProxy.revocable;
  const nativeConstruct = Reflect.construct;
  const trackedRevocable = {
    revocable<T extends object>(
      target: T,
      handler: ProxyHandler<T>,
    ): { proxy: T; revoke: () => void } {
      const res = Reflect.apply(nativeRevocable, NativeProxy, [target, handler]) as {
        proxy: T;
        revoke: () => void;
      };
      guestProxies.add(res.proxy);
      return res;
    },
  }.revocable;
  const WrappedProxy = new NativeProxy(NativeProxy, {
    construct(target, args, newTarget) {
      const created: unknown = nativeConstruct(target, args, newTarget);
      if ((typeof created === 'object' || typeof created === 'function') && created !== null) {
        guestProxies.add(created);
      }
      return created as object;
    },
  });
  Object.defineProperty(WrappedProxy, 'revocable', {
    value: trackedRevocable,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'Proxy', {
    value: WrappedProxy,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

const origMapEntries = Map.prototype.entries;
const origMapKeys = Map.prototype.keys;
const origMapValues = Map.prototype.values;
const origSetEntries = Set.prototype.entries;
const origSetValues = Set.prototype.values;
const mapIterProto = Object.getPrototypeOf(new Map().entries()) as {
  next: () => IteratorResult<unknown>;
};
const setIterProto = Object.getPrototypeOf(new Set().values()) as {
  next: () => IteratorResult<unknown>;
};
const origMapNext = mapIterProto.next;
const origSetNext = setIterProto.next;
const origMapSize = Object.getOwnPropertyDescriptor(Map.prototype, 'size')?.get;
const origSetSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size')?.get;

type CollKind = 'map-entries' | 'map-keys' | 'map-values' | 'set-entries' | 'set-values';
interface CollState {
  target: object;
  kind: CollKind;
  idx: number;
  done: boolean;
}
const collIterStates = new WeakMap<object, CollState>();

function isBrandedMap(v: unknown): v is Map<unknown, unknown> {
  if (typeof v !== 'object' || v === null || !origMapSize || !canHaveBrand(v, mapProto)) {
    return false;
  }
  try {
    Reflect.apply(origMapSize, v, []);
    return true;
  } catch {
    return false;
  }
}

function isBrandedSet(v: unknown): v is Set<unknown> {
  if (typeof v !== 'object' || v === null || !origSetSize || !canHaveBrand(v, setProto)) {
    return false;
  }
  try {
    Reflect.apply(origSetSize, v, []);
    return true;
  } catch {
    return false;
  }
}

function installCollectionIteratorTracking(): void {
  const wrapFactory = (
    proto: object,
    name: string,
    orig: (this: object) => object,
    kind: CollKind,
  ): (() => unknown) => {
    const wrapped = {
      [name](this: object): unknown {
        const it = Reflect.apply(orig, this, []) as object;
        collIterStates.set(it, { target: this, kind, idx: 0, done: false });
        return it;
      },
    }[name];
    Object.defineProperty(proto, name, {
      value: wrapped,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    return wrapped;
  };
  const me = wrapFactory(
    Map.prototype,
    'entries',
    origMapEntries as (this: object) => object,
    'map-entries',
  );
  wrapFactory(Map.prototype, 'keys', origMapKeys as (this: object) => object, 'map-keys');
  wrapFactory(Map.prototype, 'values', origMapValues as (this: object) => object, 'map-values');
  Object.defineProperty(Map.prototype, Symbol.iterator, {
    value: me,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  wrapFactory(Set.prototype, 'entries', origSetEntries as (this: object) => object, 'set-entries');
  const sv = wrapFactory(
    Set.prototype,
    'values',
    origSetValues as (this: object) => object,
    'set-values',
  );
  for (const k of ['keys', Symbol.iterator] as const) {
    Object.defineProperty(Set.prototype, k, {
      value: sv,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  for (const [proto, orig] of [
    [mapIterProto, origMapNext],
    [setIterProto, origSetNext],
  ] as const) {
    Object.defineProperty(proto, 'next', {
      value: {
        next(this: object): IteratorResult<unknown> {
          const res = Reflect.apply(orig, this, []) as IteratorResult<unknown>;
          if (typeof this === 'object' && this !== null) {
            const st = collIterStates.get(this);
            if (st) {
              if (res.done) st.done = true;
              else st.idx++;
            }
          }
          return res;
        },
      }.next,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}

const guestProxies = new WeakSet<object>();

export function isTrackedGuestProxy(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    guestProxies.has(value)
  );
}

// Without an engine/V8 C++ hook, non-revoked proxies are opaque (showProxy and
// isProxy are best-effort false for them; host-side callable proxies such as
// Response shims or vm sandboxes also stay invisible). Revoked proxies are
// detected so inspect/console.log print `<Revoked Proxy>` instead of throwing.
export function getProxyDetails(value: unknown, fullProxy = true): [null, null] | null | undefined {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null)
    return undefined;
  try {
    getProto(value);
  } catch (err) {
    if (err instanceof TypeError && /proxy that has been revoked/.test(err.message)) {
      return fullProxy ? [null, null] : null;
    }
  }
  return undefined;
}

const ATTR_MASK = ONLY_WRITABLE | ONLY_ENUMERABLE | ONLY_CONFIGURABLE;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayTagGet = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)?.get;
const typedArrayLengthGet = Object.getOwnPropertyDescriptor(typedArrayProto, 'length')?.get;

function getOwnNonIndexProperties(obj: object, filter: number): PropertyKey[] {
  const result: PropertyKey[] = [];
  const needsDesc = (filter & ATTR_MASK) !== 0;
  if ((filter & SKIP_STRINGS) === 0) {
    const names = Object.getOwnPropertyNames(obj);
    let startIdx = 0;
    if (
      typedArrayLengthGet &&
      ArrayBuffer.isView(obj) &&
      (typedArrayTagGet ? typeof Reflect.apply(typedArrayTagGet, obj, []) === 'string' : true)
    ) {
      try {
        const len = Reflect.apply(typedArrayLengthGet, obj, []) as number;
        if (typeof len === 'number' && len <= names.length && len <= MAX_ARRAY_INDEX + 1) {
          startIdx = len;
        }
      } catch {
        // Detached or weird view.
      }
    }
    for (let ni = startIdx; ni < names.length; ni++) {
      const key = names[ni];
      if (isArrayIndexKey(key)) continue;
      if (needsDesc) {
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc) continue;
        if ((filter & ONLY_ENUMERABLE) !== 0 && !desc.enumerable) continue;
        if ((filter & ONLY_WRITABLE) !== 0 && !desc.writable) continue;
        if ((filter & ONLY_CONFIGURABLE) !== 0 && !desc.configurable) continue;
      }
      result.push(key);
    }
  }
  if ((filter & SKIP_SYMBOLS) === 0) {
    for (const sym of Object.getOwnPropertySymbols(obj)) {
      if (needsDesc) {
        const desc = Object.getOwnPropertyDescriptor(obj, sym);
        if (!desc) continue;
        if ((filter & ONLY_ENUMERABLE) !== 0 && !desc.enumerable) continue;
        if ((filter & ONLY_WRITABLE) !== 0 && !desc.writable) continue;
        if ((filter & ONLY_CONFIGURABLE) !== 0 && !desc.configurable) continue;
      }
      result.push(sym);
    }
  }
  return result;
}

export function previewEntries(
  value: unknown,
  slowPath?: boolean,
): unknown[] | [unknown[], boolean] {
  if (typeof value === 'object' && value !== null) {
    const st = collIterStates.get(value);
    if (st) {
      const isKV = st.kind === 'map-entries' || st.kind === 'set-entries';
      const out: unknown[] = [];
      if (!st.done) {
        const isMapKind = st.kind.startsWith('map-');
        const it = Reflect.apply(isMapKind ? origMapEntries : origSetValues, st.target, []);
        const nxt = isMapKind ? origMapNext : origSetNext;
        let seen = 0;
        while (true) {
          const step = Reflect.apply(nxt, it, []) as IteratorResult<unknown>;
          if (step.done) break;
          if (seen++ < st.idx) continue;
          if (st.kind === 'map-entries') {
            const pair = step.value as [unknown, unknown];
            out.push(pair[0], pair[1]);
          } else if (st.kind === 'map-keys') {
            out.push((step.value as [unknown, unknown])[0]);
          } else if (st.kind === 'map-values') {
            out.push((step.value as [unknown, unknown])[1]);
          } else if (st.kind === 'set-entries') {
            out.push(step.value, step.value);
          } else {
            out.push(step.value);
          }
        }
      }
      return slowPath ? [out, isKV] : out;
    }
  }
  if (isBrandedMap(value)) {
    const flat: unknown[] = [];
    const it = Reflect.apply(origMapEntries, value, []);
    while (true) {
      const step = Reflect.apply(origMapNext, it, []) as IteratorResult<[unknown, unknown]>;
      if (step.done) break;
      flat.push(step.value[0], step.value[1]);
    }
    return slowPath ? [flat, true] : flat;
  }
  if (isBrandedSet(value)) {
    const items: unknown[] = [];
    const it = Reflect.apply(origSetValues, value, []);
    while (true) {
      const step = Reflect.apply(origSetNext, it, []) as IteratorResult<unknown>;
      if (step.done) break;
      items.push(step.value);
    }
    return slowPath ? [items, false] : items;
  }
  return slowPath ? [[], false] : [];
}

function compareUint8Arrays(a: ArrayBufferView, b: ArrayBufferView): number {
  const aLen = a.byteLength;
  const bLen = b.byteLength;
  const len = Math.min(aLen, bLen);
  if (len > 0) {
    const ua =
      a instanceof Uint8Array && a.BYTES_PER_ELEMENT === 1
        ? a
        : new Uint8Array(a.buffer, a.byteOffset, aLen);
    const ub =
      b instanceof Uint8Array && b.BYTES_PER_ELEMENT === 1
        ? b
        : new Uint8Array(b.buffer, b.byteOffset, bLen);
    for (let i = 0; i < len; i++) {
      const diff = ua[i] - ub[i];
      if (diff !== 0) return diff < 0 ? -1 : 1;
    }
  }
  if (aLen === bLen) return 0;
  return aLen < bLen ? -1 : 1;
}

const utilBinding = {
  constants: {
    kPending,
    kFulfilled,
    kRejected,
    kExiting: 0,
    kExitCode: 1,
    kHasExitCode: 2,
    ALL_PROPERTIES,
    ONLY_WRITABLE,
    ONLY_ENUMERABLE,
    ONLY_CONFIGURABLE,
    SKIP_STRINGS,
    SKIP_SYMBOLS,
    kDisallowCloneAndTransfer: 0,
    kTransferable: 1,
    kCloneable: 2,
  },
  privateSymbols: {
    arrow_message_private_symbol: Symbol('arrow_message_private_symbol'),
  },
  getOwnNonIndexProperties,
  getPromiseDetails: (_value: unknown): [number, unknown] => [kPending, undefined],
  getProxyDetails,
  previewEntries,
  getConstructorName(value: object): string {
    try {
      const tag = Reflect.apply(objectToString, value, []) as string;
      const base = tag.slice(8, -1) || 'Object';
      if (base === 'Object') {
        const inferred = inferCtorName(value);
        if (inferred !== '' && inferred !== 'Object') return inferred;
        if (getProto(value) === null) {
          const remembered = nullProtoCtorNames.get(value);
          if (remembered) return remembered;
        }
      }
      return base;
    } catch {
      return 'Object';
    }
  },
  getExternalValue: (): bigint => 0n,
  isInsideNodeModules: (_depth?: number): boolean =>
    Boolean(new Error().stack?.includes('/node_modules/')),
};

const urlPatternBinding = {
  get URLPattern(): unknown {
    return Reflect.get(globalThis, 'URLPattern');
  },
};

const encodingBinding = {
  toASCII: idnaToASCII,
};

const urlBinding = {
  format(
    href: string,
    fragment: boolean,
    unicode: boolean,
    search: boolean,
    auth: boolean,
  ): string {
    return formatWhatwgUrl(new URL(href), { fragment, unicode, search, auth });
  },
};

const bufferBinding = {
  compare: compareUint8Arrays,
};

const uvBinding: {
  errmap?: Map<number, [string, string]>;
  getErrorMap(): Map<number, [string, string]>;
  UV_EAI_NODATA: number;
  UV_EAI_NONAME: number;
} = {
  getErrorMap: cloneSystemErrorMap,
  UV_EAI_NODATA: -3007,
  UV_EAI_NONAME: -3008,
};

const constantsBinding = {
  os: {
    signals: OS_SIGNALS,
  },
};

const configBinding = {
  hasIntl: false,
};

const diagnosticsChannelBinding = {
  subscribers: new Uint32Array(0),
  notifyChannelActive(_index: number): void {},
  notifyChannelInactive(_index: number): void {},
  linkNativeChannel(_fn: (name: string, index: number) => unknown): void {},
};

const errorsBinding = {
  triggerUncaughtException(err: unknown, _fromPromise?: boolean): void {
    if (offerUncaught(err)) return;
    throw err;
  },
};

export function internalBinding(name: string): unknown {
  switch (name) {
    case 'util':
      return utilBinding;
    case 'buffer':
      return bufferBinding;
    case 'uv':
      return uvBinding;
    case 'constants':
      return constantsBinding;
    case 'config':
      return configBinding;
    case 'diagnostics_channel':
      return diagnosticsChannelBinding;
    case 'errors':
      return errorsBinding;
    case 'string_decoder':
      return stringDecoderBinding;
    case 'url':
      return urlBinding;
    case 'url_pattern':
      return urlPatternBinding;
    case 'encoding_binding':
      return encodingBinding;
    default:
      throw new Error(`Unsupported internalBinding('${name}') in browser runtime`);
  }
}
