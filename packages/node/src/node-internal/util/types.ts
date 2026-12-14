// Browser-safe `internal/util/types` using native ES2022 internal-slot brand checks
// integrated with guest `KeyObject`, `CryptoKey`, `ContextPromise`, and lowered
// async/generator functions.
// Retained/adapted under the Node.js MIT license (vendor/node-v24.23.0/LICENSE).

import { canHaveBrand } from '../../brand-tracking';
import {
  isAnyArrayBuffer as checkAnyArrayBuffer,
  isArrayBuffer as checkArrayBuffer,
  isSharedArrayBuffer as checkSharedArrayBuffer,
} from '../../buffer-checks';
import { isCryptoKey, isKeyObject } from '../../crypto-keys';
import { functionKind } from '../../util-inspect';
import { getProxyDetails } from '../internal-binding';

const objectToString = Object.prototype.toString;
const NativePromise = globalThis.Promise;
const nativeErrorIsError = (Error as { isError?: (value: unknown) => boolean }).isError;
const nativeIsView = ArrayBuffer.isView;
const nativeIsArray = Array.isArray;

const typedArrayToStringTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)?.get;
const mapProto = Map.prototype;
const setProto = Set.prototype;
const regExpProto = RegExp.prototype;
const dateProto = Date.prototype;
const weakMapProto = WeakMap.prototype;
const weakSetProto = WeakSet.prototype;
const numberProto = Number.prototype;
const stringProto = String.prototype;
const booleanProto = Boolean.prototype;
const bigIntProto = BigInt.prototype;
const symbolProto = Symbol.prototype;
const mapSize = Object.getOwnPropertyDescriptor(mapProto, 'size')?.get;
const setSize = Object.getOwnPropertyDescriptor(setProto, 'size')?.get;
const regExpSource = Object.getOwnPropertyDescriptor(regExpProto, 'source')?.get;
const dateGetTime = dateProto.getTime;
const weakMapHas = weakMapProto.has;
const weakSetHas = weakSetProto.has;
const numberValueOf = numberProto.valueOf;
const stringValueOf = stringProto.valueOf;
const booleanValueOf = booleanProto.valueOf;
const bigIntValueOf = bigIntProto.valueOf;
const symbolValueOf = symbolProto.valueOf;
const weakSentinel = Object.freeze({});

const syncGeneratorProto = Object.getPrototypeOf(
  Object.getPrototypeOf((function* () {})()),
) as object;
const asyncGeneratorProto = Object.getPrototypeOf(
  Object.getPrototypeOf((async function* () {})()),
) as object;
const mapIteratorProto = Object.getPrototypeOf(new Map().entries()) as object;
const setIteratorProto = Object.getPrototypeOf(new Set().values()) as object;

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function safeIsArrayOrRevoked(value: object): boolean {
  try {
    return nativeIsArray(value);
  } catch {
    return true;
  }
}

function canHaveSlot(value: unknown, expectedProto: object): value is object {
  if (!isObject(value) || nativeIsView(value) || safeIsArrayOrRevoked(value)) return false;
  if (typeof nativeErrorIsError === 'function' && nativeErrorIsError(value)) return false;
  return canHaveBrand(value, expectedProto);
}

function hasSlot(
  fn: ((this: unknown, ...args: never[]) => unknown) | undefined,
  value: unknown,
  expectedProto: object,
): boolean {
  if (!fn || !canHaveSlot(value, expectedProto)) return false;
  try {
    Reflect.apply(fn, value, []);
    return true;
  } catch {
    return false;
  }
}

function typedArrayTag(value: unknown): string | undefined {
  if (!nativeIsView(value) || !typedArrayToStringTag) return undefined;
  try {
    const tag: unknown = Reflect.apply(typedArrayToStringTag, value, []);
    return typeof tag === 'string' ? tag : undefined;
  } catch {
    return undefined;
  }
}

function inheritsFrom(proto: object, value: unknown): boolean {
  if (!isObject(value)) return false;
  try {
    return Object.prototype.isPrototypeOf.call(proto, value);
  } catch {
    return false;
  }
}

export const isArrayBuffer = (value: unknown): boolean => checkArrayBuffer(value);
export const isSharedArrayBuffer = (value: unknown): boolean => checkSharedArrayBuffer(value);
export const isAnyArrayBuffer = (value: unknown): boolean => checkAnyArrayBuffer(value);
export const isArrayBufferView = (value: unknown): boolean => nativeIsView(value);
export const isArgumentsObject = (value: unknown): boolean => {
  if (!isObject(value)) return false;
  try {
    if (Symbol.toStringTag in value) return false;
    return Reflect.apply(objectToString, value, []) === '[object Arguments]';
  } catch {
    return false;
  }
};
export const isBigInt64Array = (value: unknown): boolean =>
  typedArrayTag(value) === 'BigInt64Array';
export const isBigIntObject = (value: unknown): boolean =>
  hasSlot(bigIntValueOf, value, bigIntProto);
export const isBigUint64Array = (value: unknown): boolean =>
  typedArrayTag(value) === 'BigUint64Array';
export const isBooleanObject = (value: unknown): boolean =>
  hasSlot(booleanValueOf, value, booleanProto);
export const isNumberObject = (value: unknown): boolean =>
  hasSlot(numberValueOf, value, numberProto);
export const isStringObject = (value: unknown): boolean =>
  hasSlot(stringValueOf, value, stringProto);
export const isSymbolObject = (value: unknown): boolean =>
  hasSlot(symbolValueOf, value, symbolProto);
export const isBoxedPrimitive = (value: unknown): boolean =>
  isNumberObject(value) ||
  isStringObject(value) ||
  isBooleanObject(value) ||
  isBigIntObject(value) ||
  isSymbolObject(value);
export const isDataView = (value: unknown): boolean =>
  nativeIsView(value) && typedArrayTag(value) === undefined;
export const isDate = (value: unknown): boolean => hasSlot(dateGetTime, value, dateProto);
export const isExternal = (_value: unknown): boolean => false;
export const isFloat16Array = (value: unknown): boolean => typedArrayTag(value) === 'Float16Array';
export const isFloat32Array = (value: unknown): boolean => typedArrayTag(value) === 'Float32Array';
export const isFloat64Array = (value: unknown): boolean => typedArrayTag(value) === 'Float64Array';
export const isInt8Array = (value: unknown): boolean => typedArrayTag(value) === 'Int8Array';
export const isInt16Array = (value: unknown): boolean => typedArrayTag(value) === 'Int16Array';
export const isInt32Array = (value: unknown): boolean => typedArrayTag(value) === 'Int32Array';
export const isMap = (value: unknown): boolean => hasSlot(mapSize, value, mapProto);
export const isMapIterator = (value: unknown): boolean => inheritsFrom(mapIteratorProto, value);
export const isModuleNamespaceObject = (value: unknown): boolean => {
  if (!isObject(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== null || Object.isExtensible(value)) return false;
    const tagDesc = Object.getOwnPropertyDescriptor(value, Symbol.toStringTag);
    return (
      tagDesc !== undefined &&
      tagDesc.value === 'Module' &&
      tagDesc.writable === false &&
      tagDesc.enumerable === false &&
      tagDesc.configurable === false
    );
  } catch {
    return false;
  }
};
export const isNativeError = (value: unknown): boolean => {
  if (typeof nativeErrorIsError === 'function') return nativeErrorIsError(value);
  if (!isObject(value)) return false;
  try {
    return value instanceof Error || Reflect.apply(objectToString, value, []) === '[object Error]';
  } catch {
    return false;
  }
};
export const isPromise = (value: unknown): boolean => {
  if (!isObject(value)) return false;
  try {
    if (value instanceof NativePromise) return true;
    return typeof globalThis.Promise === 'function' && value instanceof globalThis.Promise;
  } catch {
    return false;
  }
};
export const isProxy = (value: unknown): boolean => getProxyDetails(value, false) !== undefined;
export const isRegExp = (value: unknown): boolean =>
  value !== regExpProto && hasSlot(regExpSource, value, regExpProto);
export const isSet = (value: unknown): boolean => hasSlot(setSize, value, setProto);
export const isSetIterator = (value: unknown): boolean => inheritsFrom(setIteratorProto, value);
export const isTypedArray = (value: unknown): boolean => typedArrayTag(value) !== undefined;
export const isUint8Array = (value: unknown): boolean => typedArrayTag(value) === 'Uint8Array';
export const isUint8ClampedArray = (value: unknown): boolean =>
  typedArrayTag(value) === 'Uint8ClampedArray';
export const isUint16Array = (value: unknown): boolean => typedArrayTag(value) === 'Uint16Array';
export const isUint32Array = (value: unknown): boolean => typedArrayTag(value) === 'Uint32Array';
export const isWeakMap = (value: unknown): boolean => {
  if (!canHaveSlot(value, weakMapProto)) return false;
  try {
    Reflect.apply(weakMapHas, value, [weakSentinel]);
    return true;
  } catch {
    return false;
  }
};
export const isWeakSet = (value: unknown): boolean => {
  if (!canHaveSlot(value, weakSetProto)) return false;
  try {
    Reflect.apply(weakSetHas, value, [weakSentinel]);
    return true;
  } catch {
    return false;
  }
};

export { isCryptoKey, isKeyObject };

export function isAsyncFunction(value: unknown): boolean {
  const kind = functionKind(value);
  return kind === 'AsyncFunction' || kind === 'AsyncGeneratorFunction';
}

export function isGeneratorFunction(value: unknown): boolean {
  const kind = functionKind(value);
  return kind === 'GeneratorFunction' || kind === 'AsyncGeneratorFunction';
}

export function isGeneratorObject(value: unknown): boolean {
  return inheritsFrom(syncGeneratorProto, value) || inheritsFrom(asyncGeneratorProto, value);
}

export const utilTypes = {
  isAnyArrayBuffer,
  isArrayBufferView,
  isArgumentsObject,
  isArrayBuffer,
  isAsyncFunction,
  isBigInt64Array,
  isBigIntObject,
  isBigUint64Array,
  isBooleanObject,
  isBoxedPrimitive,
  isCryptoKey,
  isDataView,
  isDate,
  isExternal,
  isFloat16Array,
  isFloat32Array,
  isFloat64Array,
  isGeneratorFunction,
  isGeneratorObject,
  isInt8Array,
  isInt16Array,
  isInt32Array,
  isKeyObject,
  isMap,
  isMapIterator,
  isModuleNamespaceObject,
  isNativeError,
  isNumberObject,
  isPromise,
  isProxy,
  isRegExp,
  isSet,
  isSetIterator,
  isSharedArrayBuffer,
  isStringObject,
  isSymbolObject,
  isTypedArray,
  isUint8Array,
  isUint8ClampedArray,
  isUint16Array,
  isUint32Array,
  isWeakMap,
  isWeakSet,
};
