// Browser-safe `internal/event_target` bridge for vendored v24 `lib/events.js`
// and `lib/internal/events/abort_listener.js`. Wraps prototype add/remove to
// populate `[kEvents]` / max-listener checks and implement `{ once }` +
// `kResistStopPropagation` in JS alongside intercepted stop methods so an
// earlier user `stopImmediatePropagation()` cannot strand once() cleanup or
// internal once/addAbortListener plumbing.

import { inspect } from 'internal/nodelib/util/inspect';
import { activeProcess } from './process-ref';

export const kEvents = Symbol('kEvents');
export const kResistStopPropagation = Symbol('kResistStopPropagation');

export interface EventTargetEmitterStatics {
  defaultMaxListeners: number;
  readonly kMaxEventTargetListeners: symbol;
  readonly kMaxEventTargetListenersWarned: symbol;
}

interface ListenerRecord {
  listener: unknown;
  capture: boolean;
  resist: boolean;
  removed: boolean;
  wrapper: EventListener;
  abortCleanup?: EventListener;
  signal?: AbortSignal;
}

interface LinkedListenerNode {
  listener: unknown;
  next: LinkedListenerNode | undefined;
}

const recorded = new WeakMap<object, Map<string, ListenerRecord[]>>();
const targetWarned = new WeakMap<object, boolean>();
const stoppedImmediate = new WeakSet<object>();
const stoppedProp = new WeakSet<object>();
let installed = false;

function captureOf(options: unknown): boolean {
  if (typeof options === 'boolean') return options;
  if ((typeof options === 'object' && options !== null) || typeof options === 'function')
    return Boolean((options as { capture?: unknown }).capture);
  return false;
}

export function isEventTarget(value: unknown): value is EventTarget {
  return typeof EventTarget === 'function' && value instanceof EventTarget;
}

export function installEventTargetBridge(EventEmitter: EventTargetEmitterStatics): void {
  if (installed || typeof EventTarget !== 'function') return;
  installed = true;

  const proto = EventTarget.prototype;
  const add = proto.addEventListener;
  const remove = proto.removeEventListener;
  const maxListenersSym = EventEmitter.kMaxEventTargetListeners;
  const maxListenersWarnedSym = EventEmitter.kMaxEventTargetListenersWarned;

  const cleanupEntry = (target: EventTarget, type: string, entry: ListenerRecord) => {
    if (entry.removed) return;
    entry.removed = true;
    const list = recorded.get(target)?.get(type);
    if (list) {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
    }
    Reflect.apply(remove, target, [type, entry.wrapper, entry.capture]);
    if (entry.signal && entry.abortCleanup) {
      const sig = entry.signal;
      const fn = entry.abortCleanup;
      entry.signal = undefined;
      entry.abortCleanup = undefined;
      Reflect.apply(remove, sig, ['abort', fn, false]);
    }
  };

  const pruneAborted = (target: EventTarget, type: string) => {
    const list = recorded.get(target)?.get(type);
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i]!;
      if (entry.signal?.aborted) cleanupEntry(target, type, entry);
    }
  };

  Object.defineProperties(proto, {
    [kEvents]: {
      configurable: true,
      enumerable: false,
      get(this: unknown) {
        if (!isEventTarget(this)) return undefined;
        return {
          get: (type: unknown) => {
            if (typeof type !== 'string') return undefined;
            pruneAborted(this, type);
            const list = recorded.get(this)?.get(type);
            if (!list || list.length === 0) return undefined;
            let next: LinkedListenerNode | undefined;
            for (let i = list.length - 1; i >= 0; i--) {
              next = { listener: list[i]!.listener, next };
            }
            return { size: list.length, next };
          },
        };
      },
    },
    [maxListenersSym]: {
      configurable: true,
      enumerable: false,
      get(this: unknown) {
        if (!isEventTarget(this)) return undefined;
        return typeof AbortSignal === 'function' && this instanceof AbortSignal
          ? 0
          : EventEmitter.defaultMaxListeners;
      },
      set(this: object, value: unknown) {
        Object.defineProperty(this, maxListenersSym, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      },
    },
    [maxListenersWarnedSym]: {
      configurable: true,
      enumerable: false,
      get(this: unknown) {
        return isEventTarget(this) ? Boolean(targetWarned.get(this)) : undefined;
      },
      set(this: object, value: unknown) {
        if ((typeof this === 'object' && this !== null) || typeof this === 'function') {
          targetWarned.delete(this);
        }
        Object.defineProperty(this, maxListenersWarnedSym, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      },
    },
  });

  if (typeof Event === 'function') {
    const ep = Event.prototype;
    const origStopImm = ep.stopImmediatePropagation;
    const origStopProp = ep.stopPropagation;
    if (typeof origStopProp === 'function') {
      ep.stopPropagation = function stopPropagation(this: Event) {
        if (!(this instanceof Event)) return Reflect.apply(origStopProp, this, []);
        stoppedProp.add(this);
        const ct: unknown = this.currentTarget;
        if (typeof ct === 'object' && ct !== null && !recorded.has(ct))
          Reflect.apply(origStopProp, this, []);
      };
    }
    if (typeof origStopImm === 'function') {
      ep.stopImmediatePropagation = function stopImmediatePropagation(this: Event) {
        if (!(this instanceof Event)) return Reflect.apply(origStopImm, this, []);
        stoppedProp.add(this);
        stoppedImmediate.add(this);
        const ct: unknown = this.currentTarget;
        if (typeof ct === 'object' && ct !== null && !recorded.has(ct))
          Reflect.apply(origStopImm, this, []);
      };
    }
    const cbDesc = Object.getOwnPropertyDescriptor(ep, 'cancelBubble');
    if (cbDesc?.get) {
      const origGet = cbDesc.get;
      const origSet = cbDesc.set;
      Object.defineProperty(ep, 'cancelBubble', {
        ...cbDesc,
        get(this: Event) {
          const base = Boolean(Reflect.apply(origGet, this, []));
          return base || (this instanceof Event && stoppedProp.has(this));
        },
        set: origSet
          ? function (this: Event, value: unknown) {
              if (value && this instanceof Event) {
                stoppedProp.add(this);
                const ct: unknown = this.currentTarget;
                if (typeof ct === 'object' && ct !== null && !recorded.has(ct))
                  Reflect.apply(origSet, this, [value]);
                return;
              }
              Reflect.apply(origSet, this, [value]);
            }
          : undefined,
      });
    }
    const origInit = ep.initEvent;
    if (typeof origInit === 'function') {
      ep.initEvent = function initEvent(this: Event, ...args: [string, boolean?, boolean?]) {
        const wasDispatching = this instanceof Event && this.eventPhase !== 0;
        Reflect.apply(origInit, this, args);
        if (this instanceof Event && !wasDispatching) {
          stoppedProp.delete(this);
          stoppedImmediate.delete(this);
        }
      };
    }
  }

  // Since `stopImmediatePropagation` is emulated via wrappers on tracked
  // targets, standard IDL `on*` handler attributes on common non-bubbling
  // worker EventTargets also gate on stoppedImmediate.
  type AnyFn = (...args: never[]) => unknown;
  const wrappedOn = new WeakMap<AnyFn, AnyFn>();
  const origOn = new WeakMap<AnyFn, AnyFn>();
  const wrapOnHandler = (ctorName: string, prop: string) => {
    const ctor: unknown = Reflect.get(globalThis, ctorName);
    if (typeof ctor !== 'function' || !ctor.prototype) return;
    const desc = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
    if (!desc?.get || !desc.set || desc.configurable === false) return;
    const { get, set } = desc;
    Object.defineProperty(ctor.prototype, prop, {
      ...desc,
      get(this: unknown) {
        const cur: unknown = Reflect.apply(get, this, []);
        return typeof cur === 'function' ? (origOn.get(cur as AnyFn) ?? cur) : cur;
      },
      set(this: unknown, value: unknown) {
        if (typeof value !== 'function') {
          Reflect.apply(set, this, [value]);
          return;
        }
        let wrapped = wrappedOn.get(value as AnyFn);
        if (!wrapped) {
          const w = function (this: unknown, ev: Event, ...rest: unknown[]) {
            if (typeof ev === 'object' && ev !== null && stoppedImmediate.has(ev)) return undefined;
            return Reflect.apply(value, this, [ev, ...rest]);
          };
          wrapped = w as unknown as AnyFn;
          wrappedOn.set(value as AnyFn, wrapped);
          origOn.set(wrapped, value as AnyFn);
        }
        Reflect.apply(set, this, [wrapped]);
      },
    });
  };
  wrapOnHandler('AbortSignal', 'onabort');
  wrapOnHandler('MessagePort', 'onmessage');
  wrapOnHandler('MessagePort', 'onmessageerror');
  wrapOnHandler('BroadcastChannel', 'onmessage');
  wrapOnHandler('BroadcastChannel', 'onmessageerror');

  proto.addEventListener = function addEventListener(this: EventTarget, ...args: unknown[]) {
    const type = args[0];
    const listener = args[1];
    const options = args[2];
    if (
      args.length < 2 ||
      !isEventTarget(this) ||
      listener == null ||
      (typeof listener !== 'function' && typeof listener !== 'object')
    ) {
      Reflect.apply(add, this, args);
      return;
    }
    const eventType = String(type);
    const isObj =
      (typeof options === 'object' && options !== null) || typeof options === 'function';
    const capture =
      typeof options === 'boolean'
        ? options
        : isObj
          ? Boolean((options as { capture?: unknown }).capture)
          : false;
    const once = isObj ? Boolean((options as { once?: unknown }).once) : false;
    const hasPassive = isObj && 'passive' in (options as object);
    const passive = hasPassive ? Boolean((options as { passive?: unknown }).passive) : false;
    const signal: unknown = isObj ? (options as { signal?: unknown }).signal : undefined;
    const resist = isObj ? Boolean(Reflect.get(options as object, kResistStopPropagation)) : false;

    const sigOk =
      signal === undefined || (typeof AbortSignal === 'function' && signal instanceof AbortSignal);
    if (!sigOk) {
      Reflect.apply(add, this, [
        eventType,
        listener,
        { capture, once, ...(hasPassive ? { passive } : {}), signal },
      ]);
      return;
    }
    const abortSig = signal as AbortSignal | undefined;
    if (abortSig?.aborted) return;

    pruneAborted(this, eventType);
    let byType = recorded.get(this);
    const existing = byType?.get(eventType);
    if (existing?.some((item) => item.listener === listener && item.capture === capture)) return;

    const target = this;
    const entry: ListenerRecord = {
      listener,
      capture,
      resist,
      removed: false,
      wrapper: function (this: unknown, ev: Event) {
        if (entry.removed) return;
        if (!entry.resist && typeof ev === 'object' && ev !== null && stoppedImmediate.has(ev))
          return;
        if (once) cleanupEntry(target, eventType, entry);
        const fn = entry.listener;
        if (typeof fn === 'function') {
          Reflect.apply(fn, this, [ev]);
        } else if (typeof fn === 'object' && fn !== null) {
          const handle: unknown = Reflect.get(fn, 'handleEvent');
          if (typeof handle !== 'function')
            throw new TypeError(
              "Failed to execute 'handleEvent' on 'EventListener': handleEvent is not a function",
            );
          Reflect.apply(handle, fn, [ev]);
        }
      },
    };

    const fwdOpts: AddEventListenerOptions = { capture };
    if (hasPassive) fwdOpts.passive = passive;
    if (abortSig) fwdOpts.signal = abortSig;
    Reflect.apply(add, this, [eventType, entry.wrapper, fwdOpts]);

    if (!byType) recorded.set(this, (byType = new Map()));
    let list = byType.get(eventType);
    if (!list) byType.set(eventType, (list = []));
    list.push(entry);

    if (abortSig) {
      const abortCleanup: EventListener = () => {
        entry.abortCleanup = undefined;
        entry.signal = undefined;
        cleanupEntry(target, eventType, entry);
      };
      entry.signal = abortSig;
      entry.abortCleanup = abortCleanup;
      Reflect.apply(add, abortSig, ['abort', abortCleanup, { once: true }]);
    }

    const maxRaw: unknown = Reflect.get(this, maxListenersSym, this);
    const max = typeof maxRaw === 'number' ? maxRaw : EventEmitter.defaultMaxListeners;
    const alreadyWarned = Boolean(Reflect.get(this, maxListenersWarnedSym, this));
    if (max > 0 && list.length > max && !alreadyWarned) {
      if (Object.prototype.hasOwnProperty.call(this, maxListenersWarnedSym)) {
        Reflect.set(this, maxListenersWarnedSym, true, this);
      } else {
        targetWarned.set(this, true);
      }
      const targetLabel =
        Object.getPrototypeOf(this) === proto
          ? this.constructor?.name || 'EventTarget'
          : inspect(this, { depth: -1 });
      const warning = Object.assign(
        new Error(
          `Possible EventTarget memory leak detected. ${list.length} ${eventType} listeners ` +
            `added to ${targetLabel}. MaxListeners is ${max}. Use events.setMaxListeners() to increase limit`,
        ),
        {
          name: 'MaxListenersExceededWarning',
          target: this,
          type: eventType,
          count: list.length,
        },
      );
      activeProcess().emitWarning?.(warning);
    }
    // Invariant: target-specific overloads narrow below any; runtime wrapper handles all inputs.
  } as typeof proto.addEventListener;
  Object.defineProperty(proto.addEventListener, 'length', { value: 2, configurable: true });

  proto.removeEventListener = function removeEventListener(this: EventTarget, ...args: unknown[]) {
    if (args.length < 2 || !isEventTarget(this)) {
      Reflect.apply(remove, this, args);
      return;
    }
    const eventType = String(args[0]);
    const listener = args[1];
    const capture = captureOf(args[2]);
    pruneAborted(this, eventType);
    const list = recorded.get(this)?.get(eventType);
    const entry = list?.find((item) => item.listener === listener && item.capture === capture);
    if (entry) cleanupEntry(this, eventType, entry);
    else Reflect.apply(remove, this, [eventType, listener, capture]);
    // Invariant: see addEventListener.
  } as typeof proto.removeEventListener;
  Object.defineProperty(proto.removeEventListener, 'length', { value: 2, configurable: true });
}
