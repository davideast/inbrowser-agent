// Native Blob and body reads settle off-thread in the browser, and a pending guest
// promise alone does not keep a process alive, so a script whose only pending work is
// `await blob.text()` or `await new Response('x').json()` would exit before the read
// settles. Node keeps its loop alive for these reads. Each read here holds the process
// until it settles, as the WebCrypto operations in process.ts do.

import { getGuestBuffer } from './buffer-encoding';
import { captured } from './context-hook';

/** `retain` holds the process and returns the function that releases it. */
type Retain = () => () => void;

/**
 * Replaces each promise-returning method on `prototype` with one that holds the
 * process until the returned promise settles, unless `skip(this)` is true. Name,
 * length and the settled value or reason are the browser's own.
 */
function retainMethods(
  prototype: object,
  names: readonly string[],
  retain: Retain,
  skip: (receiver: unknown) => boolean = () => false,
) {
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    const original: unknown = descriptor?.value;
    if (!descriptor || typeof original !== 'function') continue;
    const retained = {
      [name](this: unknown, ...args: unknown[]): unknown {
        if (skip(this)) return Reflect.apply(original, this, args);
        const release = retain();
        let pending: unknown;
        try {
          pending = Reflect.apply(original, this, args);
        } catch (error) {
          release();
          throw error;
        }
        if (!(pending instanceof Promise)) {
          release();
          return pending;
        }
        return pending.finally(release);
      },
    }[name];
    Object.defineProperty(retained, 'length', { value: original.length });
    Object.defineProperty(prototype, name, { ...descriptor, value: retained });
  }
}

/**
 * Blob#stream returns a byte stream that reads the native one. Each pull, which the
 * stream makes only while its queue is below the high-water mark or a reader waits,
 * holds the process until the native read settles; a stream nobody reads holds
 * nothing once its queue is full.
 */
function retainBlobStream(retain: Retain) {
  const descriptor = Object.getOwnPropertyDescriptor(Blob.prototype, 'stream');
  const original: unknown = descriptor?.value;
  if (!descriptor || typeof original !== 'function') return;
  const stream = {
    stream(this: Blob): ReadableStream<Uint8Array<ArrayBuffer>> {
      // Invariant: the browser's Blob#stream returns a ReadableStream of Uint8Arrays
      // over ArrayBuffers and throws a TypeError for a receiver that is not a Blob.
      const source = Reflect.apply(original, this, []) as ReadableStream<Uint8Array<ArrayBuffer>>;
      const reader = source.getReader();
      return new ReadableStream({
        type: 'bytes',
        async pull(controller) {
          const release = retain();
          try {
            const { value, done } = await reader.read();
            if (done) {
              controller.close();
              // A pending BYOB request must be answered with zero bytes after close.
              controller.byobRequest?.respond(0);
            } else controller.enqueue(value);
          } finally {
            release();
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
    },
  }.stream;
  Object.defineProperty(stream, 'length', { value: original.length });
  Object.defineProperty(Blob.prototype, 'stream', { ...descriptor, value: stream });
}

/** Reads a stream body to the end in guest JavaScript, as undici's fullyReadBody does. */
async function readStreamBody(stream: ReadableStream<unknown>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    // undici's message for the same TypeError.
    if (!(value instanceof Uint8Array)) throw new TypeError('Received non-Uint8Array chunk');
    chunks.push(value);
    length += value.byteLength;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

type Body = { readonly body: ReadableStream<unknown> | null; readonly bodyUsed: boolean };

const utf8Encoder = new TextEncoder();

function isStandardBodyInit(value: object): boolean {
  return (
    value instanceof ReadableStream ||
    value instanceof Blob ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof FormData === 'function' && value instanceof FormData) ||
    (typeof URLSearchParams === 'function' && value instanceof URLSearchParams)
  );
}

/**
 * Converts a non-standard AsyncIterable BodyInit into a byte ReadableStream,
 * matching Node (undici) for `new Response(body)` and `new Request(url, { body })`.
 * Returns null for values that are not AsyncIterable or that already match a
 * standard Fetch BodyInit type (which takes precedence over Symbol.asyncIterator).
 */
export function asyncIterableBodyToStream(
  value: unknown,
): ReadableStream<Uint8Array<ArrayBuffer>> | null {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return null;
  if (isStandardBodyInit(value)) return null;
  const getIterator: unknown = (value as { [Symbol.asyncIterator]?: unknown })[
    Symbol.asyncIterator
  ];
  if (getIterator === undefined || getIterator === null) return null;
  if (typeof getIterator !== 'function') {
    // Match Node (undici): non-nullish, non-callable Symbol.asyncIterator
    // produces a stream body that rejects with TypeError when pulled.
    return new ReadableStream({
      type: 'bytes',
      pull() {
        throw new TypeError('Body [Symbol.asyncIterator] is not a function');
      },
    });
  }
  const iterator = Reflect.apply(getIterator, value, []) as AsyncIterator<unknown>;
  if (iterator === null || (typeof iterator !== 'object' && typeof iterator !== 'function')) {
    throw new TypeError('Result of [Symbol.asyncIterator] is not an object');
  }
  // Node (undici) pulls and cancels the iterator in the constructing async context.
  const callNext = captured(() => iterator.next());
  const callReturn = captured(() =>
    typeof iterator.return === 'function' ? iterator.return() : undefined,
  );
  let cancelled = false;
  return new ReadableStream({
    type: 'bytes',
    async pull(controller) {
      for (;;) {
        const step = await callNext();
        if (cancelled) return;
        if (step.done) {
          controller.close();
          // A pending BYOB request must be answered with zero bytes after close.
          controller.byobRequest?.respond(0);
          return;
        }
        const chunk = step.value;
        let bytes: Uint8Array<ArrayBuffer>;
        if (typeof chunk === 'string') {
          bytes = utf8Encoder.encode(chunk);
        } else if (chunk instanceof Uint8Array) {
          // Copy into a fresh ArrayBuffer so byte-stream enqueue never detaches the
          // caller's buffer or a pooled Buffer slab, accepts SharedArrayBuffer views,
          // and yields a plain Uint8Array rather than a Buffer subclass.
          bytes = new Uint8Array(chunk.byteLength);
          bytes.set(chunk);
        } else {
          // Match Node (undici): coerce other chunks through Buffer.from.
          const buf = getGuestBuffer().from(chunk as never);
          bytes = new Uint8Array(buf.byteLength);
          bytes.set(buf);
        }
        // Byte streams reject zero-length enqueues; skip empty chunks like undici.
        if (bytes.byteLength === 0) continue;
        controller.enqueue(bytes);
        return;
      }
    },
    async cancel() {
      cancelled = true;
      await callReturn();
    },
  });
}

function isBodylessRequest(input: unknown, init: object): boolean {
  const rawMethod = (init as { method?: unknown }).method;
  const method =
    rawMethod !== undefined ? String(rawMethod) : input instanceof Request ? input.method : 'GET';
  const upper = method.toUpperCase();
  return upper === 'GET' || upper === 'HEAD';
}

/**
 * Response and Request body reads. A body made from a string, Blob, buffer, FormData
 * or URLSearchParams is read natively, and the read holds the process until it
 * settles. A body made from a ReadableStream progresses only as its source supplies
 * data, so holding the process would keep a never-filled stream alive, unlike Node;
 * and the browser consumes such a body across tasks, so leaving it unheld would end a
 * process whose stream already holds its data. Node (undici) reads these bodies in
 * JavaScript, so arrayBuffer, bytes, text, json and blob do the same here, holding
 * nothing; a used or locked body, and formData, still take the browser's own path.
 * Recognizing a stream body (and converting Node's AsyncIterable BodyInit extension
 * into a byte ReadableStream instead of letting the browser stringify it) needs the
 * constructor argument, so the two globals become construct proxies of the browser's
 * classes: prototype, statics, instanceof and subclassing are the browser's, and
 * `constructor` on the prototype names the proxy so `response.constructor === Response`
 * holds. A Request init's `body` is read before construction to decide.
 */
export function retainBodyReads(retain: Retain) {
  const streamBodied = new WeakSet<object>();
  const isStream = (value: unknown) => value instanceof ReadableStream;
  type PreparedArgs = { args: unknown[]; isStream: boolean };
  const prepareResponse = (args: unknown[]): PreparedArgs => {
    const body = args[0];
    if (isStream(body)) return { args, isStream: true };
    const stream = asyncIterableBodyToStream(body);
    if (stream !== null) return { args: [stream, ...args.slice(1)], isStream: true };
    return { args, isStream: false };
  };
  const prepareRequest = (args: unknown[]): PreparedArgs => {
    const init = args[1];
    const hasInit = (typeof init === 'object' || typeof init === 'function') && init !== null;
    const body = hasInit ? (init as { body?: unknown }).body : undefined;
    if (body !== undefined && body !== null) {
      if (isStream(body)) return { args, isStream: true };
      if (
        hasInit &&
        (typeof body === 'object' || typeof body === 'function') &&
        !isStandardBodyInit(body) &&
        !isBodylessRequest(args[0], init)
      ) {
        const stream = asyncIterableBodyToStream(body);
        if (stream !== null) {
          // Use an empty proxy target so overriding `body` still works when `init`
          // is frozen (non-configurable, non-writable `body` property).
          const nextInit = new Proxy(
            {},
            {
              get(_target, prop) {
                return prop === 'body' ? stream : Reflect.get(init, prop, init);
              },
              has(_target, prop) {
                return prop === 'body' || Reflect.has(init, prop);
              },
            },
          );
          return { args: [args[0], nextInit, ...args.slice(2)], isStream: true };
        }
      }
      return { args, isStream: false };
    }
    return {
      args,
      isStream: typeof args[0] === 'object' && args[0] !== null && streamBodied.has(args[0]),
    };
  };
  const classes = [
    // new Response(body, init)
    [Response, prepareResponse],
    // new Request(input, init): init.body, else the body of a Request input
    [Request, prepareRequest],
  ] as const;
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  for (const [Class, prepareArgs] of classes) {
    const proxy = new Proxy(Class, {
      construct(target, args, newTarget) {
        const prepared = prepareArgs(args);
        const instance = Reflect.construct(target, prepared.args, newTarget) as object;
        if (prepared.isStream) streamBodied.add(instance);
        return instance;
      },
    });
    const global = Object.getOwnPropertyDescriptor(globalThis, Class.name);
    if (!global) continue;
    Object.defineProperty(globalThis, Class.name, { ...global, value: proxy });
    const ctorDescriptor = Object.getOwnPropertyDescriptor(Class.prototype, 'constructor');
    if (ctorDescriptor)
      Object.defineProperty(Class.prototype, 'constructor', { ...ctorDescriptor, value: proxy });
    // A clone tees the same source.
    const clone = Object.getOwnPropertyDescriptor(Class.prototype, 'clone');
    const originalClone: unknown = clone?.value;
    if (clone && typeof originalClone === 'function') {
      const trackedClone = {
        clone(this: object) {
          const copy = Reflect.apply(originalClone, this, []) as object;
          if (streamBodied.has(this)) streamBodied.add(copy);
          return copy;
        },
      }.clone;
      Object.defineProperty(Class.prototype, 'clone', { ...clone, value: trackedClone });
    }
    // The MIME type a native blob() would give, from the same Content-Type value.
    const mimeType = async (body: { headers: Headers }) => {
      const type = body.headers.get('content-type');
      if (type === null) return '';
      return (await new Response(null, { headers: { 'content-type': type } }).blob()).type;
    };
    const readers: Record<string, (bytes: Uint8Array<ArrayBuffer>, body: object) => unknown> = {
      arrayBuffer: (bytes) => bytes.buffer,
      bytes: (bytes) => bytes,
      text: (bytes) => decode(bytes),
      json: (bytes) => JSON.parse(decode(bytes)),
      blob: async (bytes, body) =>
        new Blob([bytes], { type: await mimeType(body as { headers: Headers }) }),
    };
    const isStreamBodied = (receiver: unknown) =>
      typeof receiver === 'object' && receiver !== null && streamBodied.has(receiver);
    retainMethods(
      Class.prototype,
      ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text'],
      retain,
      isStreamBodied,
    );
    for (const [name, finish] of Object.entries(readers)) {
      const descriptor = Object.getOwnPropertyDescriptor(Class.prototype, name);
      const native: unknown = descriptor?.value;
      if (!descriptor || typeof native !== 'function') continue;
      const read = {
        [name](this: unknown, ...args: unknown[]): unknown {
          // Invariant: a stream-bodied receiver is a Response or Request instance.
          const body = this as Body;
          if (!isStreamBodied(this) || body.bodyUsed || !body.body || body.body.locked)
            return Reflect.apply(native, this, args);
          const stream = body.body;
          return (async () => finish(await readStreamBody(stream), body))();
        },
      }[name];
      Object.defineProperty(read, 'length', { value: native.length });
      Object.defineProperty(Class.prototype, name, { ...descriptor, value: read });
    }
  }
}

function unprefixLock(lock: unknown, prefix: string): unknown {
  if (!prefix || typeof lock !== 'object' || lock === null) return lock;
  const rawName: unknown = Reflect.get(lock, 'name');
  if (typeof rawName !== 'string' || !rawName.startsWith(prefix)) return lock;
  const name = rawName.slice(prefix.length);
  const mode: unknown = Reflect.get(lock, 'mode');
  return new Proxy(lock, {
    get(target, prop) {
      if (prop === 'name') return name;
      if (prop === 'mode') return mode;
      return Reflect.get(target, prop, target);
    },
  });
}

function unprefixLockInfos(list: unknown, prefix: string): unknown[] {
  if (!Array.isArray(list)) return [];
  const out: unknown[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) continue;
    const rawName: unknown = Reflect.get(entry, 'name');
    if (typeof rawName !== 'string' || !rawName.startsWith(prefix)) continue;
    out.push({ ...entry, name: rawName.slice(prefix.length) });
  }
  return out;
}

/**
 * Holds the process across pending navigator.locks / worker_threads.locks operations
 * and scopes lock names by `prefix` when supplied so forked/sibling processes in the
 * same origin do not share exclusive locks or query() visibility. For request() with
 * a thenable callback, only grant acquisition and post-callback teardown are held so
 * a callback awaiting unref'd or never-resolving work does not pin exit (unlike Node
 * uncontended grant, browser grant is cross-task and still requires the grant hold).
 */
export function retainLockManager(retain: Retain, prefix = '') {
  const lockManagerCtor = Reflect.get(globalThis, 'LockManager') as
    | { prototype?: object }
    | undefined;
  let prototype = lockManagerCtor?.prototype;
  if (!prototype) {
    const locks: unknown = (Reflect.get(globalThis, 'navigator') as { locks?: unknown } | undefined)
      ?.locks;
    if (typeof locks === 'object' && locks !== null) {
      const candidate = Object.getPrototypeOf(locks) as object | null;
      if (candidate && candidate !== Object.prototype) prototype = candidate;
    }
  }
  if (!prototype) return;

  const queryDesc = Object.getOwnPropertyDescriptor(prototype, 'query');
  const origQuery: unknown = queryDesc?.value;
  if (queryDesc && typeof origQuery === 'function') {
    const wrappedQuery = {
      query(this: unknown, ...args: unknown[]): unknown {
        const release = retain();
        let pending: unknown;
        try {
          pending = Reflect.apply(origQuery, this, args);
        } catch (error) {
          release();
          throw error;
        }
        if (!(pending instanceof Promise)) {
          release();
          return pending;
        }
        const scoped = prefix
          ? pending.then((snap: unknown) => {
              if (typeof snap !== 'object' || snap === null) return snap;
              return {
                held: unprefixLockInfos(Reflect.get(snap, 'held'), prefix),
                pending: unprefixLockInfos(Reflect.get(snap, 'pending'), prefix),
              };
            })
          : pending;
        return scoped.finally(release);
      },
    }.query;
    Object.defineProperty(wrappedQuery, 'length', { value: origQuery.length });
    Object.defineProperty(prototype, 'query', { ...queryDesc, value: wrappedQuery });
  }

  const reqDesc = Object.getOwnPropertyDescriptor(prototype, 'request');
  const origRequest: unknown = reqDesc?.value;
  if (reqDesc && typeof origRequest === 'function') {
    const wrappedRequest = {
      request(this: unknown, ...args: unknown[]): unknown {
        const nextArgs = args.slice();
        if (prefix && nextArgs.length >= 2 && typeof nextArgs[0] !== 'symbol') {
          let nameStr: string;
          try {
            nameStr = String(nextArgs[0]);
          } catch (error) {
            return Promise.reject(error);
          }
          // Leading '-' is reserved per spec and must still reject natively.
          nextArgs[0] = nameStr.startsWith('-') ? nameStr : `${prefix}${nameStr}`;
        }
        const release = retain();
        let released = false;
        const doRelease = () => {
          if (released) return;
          released = true;
          release();
        };
        let requestSettled = false;
        let teardownRelease: (() => void) | undefined;
        const cbIdx =
          nextArgs.length >= 3 && typeof nextArgs[2] === 'function'
            ? 2
            : typeof nextArgs[1] === 'function'
              ? 1
              : -1;
        if (cbIdx !== -1) {
          // Invariant: narrowed callable at cbIdx above.
          const userCb = nextArgs[cbIdx] as (lock: unknown) => unknown;
          nextArgs[cbIdx] = captured((lock: unknown) => {
            const result: unknown = Reflect.apply(userCb, undefined, [unprefixLock(lock, prefix)]);
            if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
              let settled: Promise<unknown> | undefined;
              if (result instanceof Promise) {
                settled = result;
              } else {
                const thenFn: unknown = Reflect.get(result, 'then');
                if (typeof thenFn === 'function') {
                  settled = new Promise((resolve, reject) => {
                    Reflect.apply(thenFn, result, [resolve, reject]);
                  });
                }
              }
              if (settled) {
                doRelease();
                return settled.finally(() => {
                  if (!requestSettled && !teardownRelease) teardownRelease = retain();
                });
              }
            }
            return result;
          });
        }
        let pending: unknown;
        try {
          pending = Reflect.apply(origRequest, this, nextArgs);
        } catch (error) {
          requestSettled = true;
          doRelease();
          throw error;
        }
        if (!(pending instanceof Promise)) {
          requestSettled = true;
          doRelease();
          return pending;
        }
        return pending.finally(() => {
          requestSettled = true;
          doRelease();
          if (teardownRelease) {
            const drop = teardownRelease;
            teardownRelease = undefined;
            drop();
          }
        });
      },
    }.request;
    Object.defineProperty(wrappedRequest, 'length', { value: origRequest.length });
    Object.defineProperty(prototype, 'request', { ...reqDesc, value: wrappedRequest });
  }
}

/** Holds the process across Blob/File, Response/Request body reads, WebAssembly, and Web Locks APIs. */
export function retainNativeReads(retain: Retain, lockPrefix = '') {
  retainMethods(Blob.prototype, ['arrayBuffer', 'bytes', 'text'], retain);
  retainBlobStream(retain);
  retainBodyReads(retain);
  if (typeof WebAssembly === 'object' && WebAssembly !== null) {
    retainMethods(
      WebAssembly,
      ['compile', 'compileStreaming', 'instantiate', 'instantiateStreaming'],
      retain,
    );
  }
  retainLockManager(retain, lockPrefix);
}
