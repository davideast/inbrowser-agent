import { Buffer } from 'buffer';
import { fault, record } from './protocol';
import { resourceLimits } from './resource-policy';
import {
  isCloneableError,
  isDetachedArrayBuffer,
  isUnsupportedExoticObject,
  unboxPrimitive,
  uncloneableObjectMessage,
} from './thread-clone';
import { isNativeMessagePort, isThreadPort } from './worker-threads-marks';
const views: Record<string, new (buffer: ArrayBuffer) => ArrayBufferView> = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  DataView,
};
const maybeFloat16 = Reflect.get(globalThis, 'Float16Array') as
  | (new (
      buffer: ArrayBuffer,
    ) => ArrayBufferView)
  | undefined;
if (typeof maybeFloat16 === 'function') {
  views.Float16Array = maybeFloat16;
}

const errorConstructors: Record<string, ErrorConstructor> = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
};

function serializedErrorCtorName(value: Error): string {
  const name: unknown = value.name;
  return typeof name === 'string' && Object.hasOwn(errorConstructors, name) ? name : 'Error';
}

function throwDetached(): never {
  throw new Error('An ArrayBuffer is detached and could not be cloned.');
}

/** Semantic graph transport for fork; this is not V8's binary wire format. */
export function encodeAdvanced(value: unknown): string {
  const {
    ipcGraphNodes: MAX_NODES,
    ipcGraphEdges: MAX_EDGES,
    ipcGraphDepth: MAX_DEPTH,
    ipcArraySlots: MAX_ARRAY,
  } = resourceLimits().child;
  const nodes: unknown[][] = [];
  const seen = new Map<object, number>();
  let edges = 0;
  let arraySlots = 0;
  const atom = (value: unknown, depth = 0): unknown => {
    if (++edges > MAX_EDGES || depth > MAX_DEPTH) throw fault('E2BIG', 'IPC graph exceeds limits');
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'undefined') return ['undefined'];
    if (typeof value === 'bigint') return ['bigint', String(value)];
    if (typeof value === 'number')
      return Number.isFinite(value) && !Object.is(value, -0)
        ? value
        : ['number', Object.is(value, -0) ? '-0' : String(value)];
    if (typeof value !== 'object') throw fault('ENOSYS', 'Unsupported advanced IPC value');
    const prior = seen.get(value);
    if (prior !== undefined) return ['ref', prior];
    if (nodes.length >= MAX_NODES) throw fault('E2BIG', 'IPC graph exceeds node limit');
    const id = nodes.length;
    const node: unknown[] = [];
    nodes.push(node);
    seen.set(value, id);
    const next = (entry: unknown) => atom(entry, depth + 1);
    const boxed = unboxPrimitive(value);
    if (boxed) {
      if (boxed.kind === 'bigint') node.push('boxed', 'bigint', String(boxed.value));
      else if (boxed.kind === 'number')
        node.push(
          'boxed',
          'number',
          Number.isFinite(boxed.value) && !Object.is(boxed.value, -0)
            ? boxed.value
            : Object.is(boxed.value, -0)
              ? '-0'
              : String(boxed.value),
        );
      else node.push('boxed', boxed.kind, boxed.value);
    } else if (Buffer.isBuffer(value)) {
      if (isDetachedArrayBuffer(value.buffer)) throwDetached();
      node.push('bytes', 'Buffer', value.toString('base64'));
    } else if (value instanceof ArrayBuffer) {
      if (isDetachedArrayBuffer(value)) throwDetached();
      node.push('bytes', 'ArrayBuffer', Buffer.from(new Uint8Array(value)).toString('base64'));
    } else if (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) {
      throw new Error('#<SharedArrayBuffer> could not be cloned.');
    } else if (ArrayBuffer.isView(value)) {
      if (isDetachedArrayBuffer(value.buffer)) throwDetached();
      const name = Object.keys(views).find((name) => value instanceof views[name]);
      if (!name) throw fault('ENOSYS', 'Unsupported IPC binary view');
      node.push(
        'bytes',
        name,
        Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)).toString(
          'base64',
        ),
      );
    } else if (value instanceof Map)
      node.push(
        'map',
        Array.from(value, ([key, item]) => [next(key), next(item)]),
      );
    else if (value instanceof Set) node.push('set', Array.from(value, next));
    else if (value instanceof Date) node.push('date', String(value.getTime()));
    else if (value instanceof RegExp) node.push('regexp', value.source, value.flags);
    else if (
      isCloneableError(value) ||
      (typeof DOMException === 'function' && value instanceof DOMException)
    ) {
      // Match V8 structured clone: key Error subclass by `err.name` (unknown names,
      // custom subclasses and AggregateError downgrade to plain Error dropping extras),
      // and preserve whether `message` is an own property (`new Error()` vs `new Error('')`).
      const ctorName = serializedErrorCtorName(value);
      const message = Object.hasOwn(value, 'message') ? String(value.message) : null;
      const hasCause = Object.hasOwn(value, 'cause');
      const cause = hasCause ? next(Reflect.get(value, 'cause')) : null;
      node.push(
        'error',
        ctorName,
        message,
        typeof value.stack === 'string' ? value.stack : null,
        hasCause,
        cause,
      );
    } else if (Array.isArray(value)) {
      const len = value.length;
      arraySlots += len;
      if (arraySlots > MAX_ARRAY) throw fault('E2BIG', 'IPC arrays exceed aggregate length limit');
      const entries: Array<[string, unknown]> = [];
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(value, key)) continue;
        entries.push([key, next(Reflect.get(value, key))]);
      }
      node.push('array', len, entries);
    } else {
      const proto = Object.getPrototypeOf(value);
      if (
        proto !== Object.prototype &&
        proto !== null &&
        (isUnsupportedExoticObject(value) ||
          (typeof Blob === 'function' && value instanceof Blob) ||
          (typeof CryptoKey === 'function' && value instanceof CryptoKey) ||
          isNativeMessagePort(value) ||
          isThreadPort(value))
      ) {
        throw new Error(uncloneableObjectMessage(value));
      }
      // Also reject thread ports masquerading with non-plain internals (EventEmitter proto handled above).
      const entries: Array<[string, unknown]> = [];
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(value, key)) continue;
        entries.push([key, next(Reflect.get(value, key))]);
      }
      node.push('object', entries);
    }
    return ['ref', id];
  };
  const root = atom(value);
  return JSON.stringify({ root, nodes });
}

export function decodeAdvanced(text: string): unknown {
  const {
    ipcGraphNodes: MAX_NODES,
    ipcGraphEdges: MAX_EDGES,
    ipcArraySlots: MAX_ARRAY,
  } = resourceLimits().child;
  const invalid = () => fault('EPROTO', 'Invalid advanced IPC graph');
  let wire: unknown;
  try {
    wire = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (!record(wire) || !Array.isArray(wire.nodes) || wire.nodes.length > MAX_NODES) throw invalid();
  const nodes = wire.nodes;
  const objects: unknown[] = [];
  let edges = 0;
  const atom = (value: unknown): unknown => {
    if (++edges > MAX_EDGES) throw invalid();
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      typeof value === 'number'
    )
      return value;
    if (!Array.isArray(value)) throw invalid();
    if (value[0] === 'undefined' && value.length === 1) return undefined;
    if (
      value[0] === 'bigint' &&
      value.length === 2 &&
      typeof value[1] === 'string' &&
      /^-?\d+$/.test(value[1])
    )
      return BigInt(value[1]);
    if (
      value[0] === 'number' &&
      value.length === 2 &&
      ['-0', 'NaN', 'Infinity', '-Infinity'].includes(value[1])
    )
      return Number(value[1]);
    if (
      value[0] === 'ref' &&
      value.length === 2 &&
      Number.isSafeInteger(value[1]) &&
      value[1] >= 0 &&
      value[1] < objects.length
    )
      return objects[value[1]];
    throw invalid();
  };
  // Sparse arrays consume storage even though their wire representation is tiny.
  // Validate the aggregate budget before allocating any receiver graph objects.
  let arraySlots = 0;
  for (const node of nodes) {
    if (!Array.isArray(node)) throw invalid();
    if (node[0] === 'array') {
      const length: unknown = node[1];
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0)
        throw invalid();
      arraySlots += length;
      if (arraySlots > MAX_ARRAY) throw invalid();
    }
  }
  // Allocate before linking, preserving cycles and repeated object identities.
  for (const node of nodes) {
    if (!Array.isArray(node)) throw invalid();
    const [kind, data, extra] = node;
    if (kind === 'object' && node.length === 2) objects.push({});
    else if (
      kind === 'array' &&
      node.length === 3 &&
      Number.isSafeInteger(data) &&
      data >= 0 &&
      data <= MAX_ARRAY
    )
      objects.push(new Array(data));
    else if (kind === 'map' && node.length === 2) objects.push(new Map());
    else if (kind === 'set' && node.length === 2) objects.push(new Set());
    else if (
      kind === 'date' &&
      node.length === 2 &&
      typeof data === 'string' &&
      (data === 'NaN' || Number.isFinite(Number(data)))
    )
      objects.push(new Date(Number(data)));
    else if (
      kind === 'regexp' &&
      node.length === 3 &&
      typeof data === 'string' &&
      typeof extra === 'string'
    ) {
      try {
        objects.push(new RegExp(data, extra));
      } catch {
        throw invalid();
      }
    } else if (kind === 'boxed' && node.length === 3 && typeof data === 'string') {
      if (data === 'boolean' && typeof extra === 'boolean') objects.push(Object(extra));
      else if (data === 'string' && typeof extra === 'string') objects.push(Object(extra));
      else if (data === 'bigint' && typeof extra === 'string' && /^-?\d+$/.test(extra))
        objects.push(Object(BigInt(extra)));
      else if (
        data === 'number' &&
        (typeof extra === 'number' ||
          (typeof extra === 'string' && ['-0', 'NaN', 'Infinity', '-Infinity'].includes(extra)))
      )
        objects.push(Object(typeof extra === 'number' ? extra : Number(extra)));
      else throw invalid();
    } else if (
      kind === 'error' &&
      node.length === 6 &&
      typeof data === 'string' &&
      Object.hasOwn(errorConstructors, data) &&
      (extra === null || typeof extra === 'string') &&
      (node[3] === null || typeof node[3] === 'string') &&
      typeof node[4] === 'boolean'
    ) {
      const Ctor = errorConstructors[data]!;
      const err = extra === null ? new Ctor() : new Ctor(extra);
      if (typeof node[3] === 'string') err.stack = node[3];
      objects.push(err);
    } else if (
      kind === 'bytes' &&
      node.length === 3 &&
      typeof data === 'string' &&
      typeof extra === 'string' &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(extra)
    ) {
      const bytes = Buffer.from(extra, 'base64');
      if (data === 'Buffer') objects.push(bytes);
      else {
        const buffer = Uint8Array.from(bytes).buffer;
        if (data === 'ArrayBuffer') objects.push(buffer);
        else if (Object.hasOwn(views, data)) {
          try {
            objects.push(new views[data](buffer));
          } catch {
            throw invalid();
          }
        } else throw invalid();
      }
    } else throw invalid();
  }
  for (let i = 0; i < nodes.length; i++) {
    const node: unknown = nodes[i];
    if (!Array.isArray(node)) throw invalid();
    const target = objects[i];
    if (node[0] === 'object' || node[0] === 'array') {
      const entries: unknown = node[node[0] === 'array' ? 2 : 1];
      if (!Array.isArray(entries) || typeof target !== 'object' || target === null) throw invalid();
      for (const entry of entries) {
        if (
          !Array.isArray(entry) ||
          entry.length !== 2 ||
          typeof entry[0] !== 'string' ||
          (Array.isArray(target) &&
            (entry[0] === 'length' ||
              (/^(?:0|[1-9]\d{0,9})$/.test(entry[0]) &&
                Number(entry[0]) <= 0xfffffffe &&
                Number(entry[0]) >= target.length)))
        )
          throw invalid();
        // Decode `atom` before defining so a malformed trailing ref or limit hit
        // is surfaced cleanly; edge budget bounds total entries including dupes.
        const decoded = atom(entry[1]);
        if (Object.hasOwn(target, entry[0])) throw invalid();
        Object.defineProperty(target, entry[0], {
          value: decoded,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    } else if (node[0] === 'map') {
      if (!(target instanceof Map) || !Array.isArray(node[1])) throw invalid();
      for (const entry of node[1]) {
        if (!Array.isArray(entry) || entry.length !== 2) throw invalid();
        target.set(atom(entry[0]), atom(entry[1]));
      }
    } else if (node[0] === 'set') {
      if (!(target instanceof Set) || !Array.isArray(node[1])) throw invalid();
      for (const value of node[1]) target.add(atom(value));
    } else if (node[0] === 'error') {
      if (!(target instanceof Error) || typeof node[4] !== 'boolean') throw invalid();
      if (node[4]) {
        Object.defineProperty(target, 'cause', {
          value: atom(node[5]),
          writable: true,
          enumerable: false,
          configurable: true,
        });
      }
    }
  }
  return atom(wire.root);
}
