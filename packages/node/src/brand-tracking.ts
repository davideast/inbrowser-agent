// Tracks prototype reparenting and cross-constructor Reflect.construct calls
// so hot brand checks can skip throwing intrinsic slot getters on ordinary
// objects while remaining exact for reparented built-ins.
//
// Caveat: mutating a built-in's prototype strictly through an unintercepted
// Proxy (e.g. Object.setPrototypeOf(new Proxy(map, {}), null)) marks the Proxy
// rather than its underlying target because JS cannot unwrap arbitrary Proxies.

const nativeGetPrototypeOf = Object.getPrototypeOf;
const objectProto = Object.prototype;
const booleanProto = Boolean.prototype;
const numberProto = Number.prototype;
const stringProto = String.prototype;
const MAX_PROTO_HOPS = 16;

const reparented = new WeakSet<object>();
let trackingActive = false;

export function enableReparentTracking(): void {
  trackingActive = true;
}

export function isReparentTrackingActive(): boolean {
  return trackingActive;
}

export function markReparented(obj: object): void {
  reparented.add(obj);
}

/** Returns `undefined` when `[[GetPrototypeOf]]` throws (e.g. revoked or throwing Proxy). */
export function safeGetProto(obj: object): object | null | undefined {
  try {
    return nativeGetPrototypeOf(obj) as object | null;
  } catch {
    return undefined;
  }
}

/**
 * Returns `true` only when reparent tracking is active and `obj` has
 * `Object.prototype` or `null` as its prototype without having been reparented
 * or being one of the three legacy branded boxed-primitive prototypes
 * (`Boolean.prototype`, `Number.prototype`, `String.prototype`).
 */
export function isPlainUnbranded(obj: object): boolean {
  if (!trackingActive) return false;
  const proto = safeGetProto(obj);
  if (proto !== objectProto && proto !== null) return false;
  if (obj === booleanProto || obj === numberProto || obj === stringProto) return false;
  return !reparented.has(obj);
}

/**
 * Fast negative filter for intrinsic internal-slot brand checks. Returns `false`
 * only when `obj` is guaranteed not to inherit from `expectedProto` and neither
 * `obj` nor any ancestor up to `Object.prototype`/`null` was reparented.
 * Callers must still invoke the real slot getter when this returns `true`.
 */
export function canHaveBrand(obj: object, expectedProto: object): boolean {
  if (!trackingActive) return true;
  if (obj === expectedProto || reparented.has(obj)) return true;
  let cur: object | null | undefined = obj;
  for (let i = 0; i < MAX_PROTO_HOPS; i++) {
    cur = safeGetProto(cur);
    if (cur === undefined) return true;
    if (cur === expectedProto) return true;
    if (cur === objectProto || cur === null) return false;
    if (reparented.has(cur)) return true;
  }
  return true;
}
