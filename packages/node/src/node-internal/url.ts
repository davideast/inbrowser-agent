// Browser-safe `internal/url` helpers and guest WHATWG URL/URLSearchParams wrapping for
// Node v24.23.0 validation, error codes and custom inspect parity over native host parsers.

import { installObjectUrlTracking } from '../buffer-extras';
import {
  pathToFileURL as basePathToFileURL,
  fileURLToPath,
  fileURLToPathBuffer,
} from '../file-url';
import { domainToASCII, domainToUnicode } from '../url-domain';
import { urlToHttpOptions } from '../url-http-options';
import { stripVTControlCharacters } from '../util-format';
import { codes } from './errors';
import { activeProcess } from './process-ref';

const LocalURL = globalThis.URL;
const LocalURLSearchParams = globalThis.URLSearchParams;
const customInspectSymbol = Symbol.for('nodejs.util.inspect.custom');
const contextForInspect = Symbol('context');
const OMITTED = 4294967295;

// Captured before any guest patching.
const origEntries =
  typeof LocalURLSearchParams === 'function' ? LocalURLSearchParams.prototype.entries : undefined;
const origHrefGet =
  typeof LocalURL === 'function'
    ? Object.getOwnPropertyDescriptor(LocalURL.prototype, 'href')?.get
    : undefined;
const origSizeGet =
  typeof LocalURLSearchParams === 'function'
    ? Object.getOwnPropertyDescriptor(LocalURLSearchParams.prototype, 'size')?.get
    : undefined;

function isBrandedURL(value: unknown): value is URL {
  if (typeof value !== 'object' || value === null || !(value instanceof LocalURL)) return false;
  if (origHrefGet) {
    try {
      Reflect.apply(origHrefGet, value, []);
    } catch {
      return false;
    }
  }
  return true;
}

function isBrandedUSP(value: unknown): value is URLSearchParams {
  if (typeof value !== 'object' || value === null || !(value instanceof LocalURLSearchParams))
    return false;
  try {
    if (origSizeGet) Reflect.apply(origSizeGet, value, []);
    else if (origEntries) Reflect.apply(origEntries, value, []);
  } catch {
    return false;
  }
  return true;
}

interface InspectOpts {
  depth?: number | null;
  breakLength?: number;
  showHidden?: boolean;
  stylize?: (text: string, styleType: string) => string;
  [key: string]: unknown;
}

type InspectFn = (value: unknown, opts?: InspectOpts) => string;

function getConstructorOf(obj: unknown): (abstract new (...args: never[]) => unknown) | null {
  let cur: unknown = obj;
  while (cur !== null && typeof cur === 'object') {
    const desc = Object.getOwnPropertyDescriptor(cur, 'constructor');
    if (desc !== undefined && typeof desc.value === 'function' && desc.value.name !== '') {
      // Invariant: narrowed above via `typeof desc.value === 'function'`.
      return desc.value as abstract new (
        ...args: never[]
      ) => unknown;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return null;
}

// ada::scheme::type values used by Node's URLContext.
const SCHEME_TYPES: Record<string, number> = {
  'http:': 0,
  'https:': 2,
  'ws:': 3,
  'ftp:': 4,
  'wss:': 5,
  'file:': 6,
};

class URLContext {
  href: string;
  protocol_end: number;
  username_end: number;
  host_start: number;
  host_end: number;
  pathname_start: number;
  search_start: number;
  hash_start: number;
  port: number;
  scheme_type: number;

  constructor(url: URL) {
    // URL is already validated by the caller; reads go through standard getters.
    // For overridden subclass getters, fall back via native href re-parse below
    // if origHrefGet is available, matching Node where #context is unaffected by overrides.
    const base =
      origHrefGet && Object.getPrototypeOf(url) !== LocalURL.prototype
        ? new LocalURL(String(Reflect.apply(origHrefGet, url, [])))
        : url;
    const href = base.href;
    const protocol = base.protocol;
    const pe = protocol.length;
    const hi = href.indexOf('#');
    const end0 = hi >= 0 ? hi : href.length;
    let qi = href.indexOf('?');
    if (qi >= end0) qi = -1;
    const pathEnd = qi >= 0 ? qi : end0;
    const ps = pathEnd - base.pathname.length;
    const hasAuthority = ps >= pe + 2 && href.startsWith('//', pe);
    const ue = (hasAuthority ? pe + 2 : pe) + base.username.length;
    const pw = base.password;
    const hs = ue + (pw.length > 0 ? 1 + pw.length : 0);
    const he = hs + (hasAuthority && href[hs] === '@' ? 1 : 0) + base.hostname.length;
    const portStr = base.port;

    this.href = href;
    this.protocol_end = pe;
    this.username_end = ue;
    this.host_start = hs;
    this.host_end = he;
    this.pathname_start = ps;
    this.search_start = qi >= 0 ? qi : OMITTED;
    this.hash_start = hi >= 0 ? hi : OMITTED;
    this.port = portStr ? Number(portStr) : OMITTED;
    this.scheme_type = Object.hasOwn(SCHEME_TYPES, protocol) ? SCHEME_TYPES[protocol] : 1;
  }

  get hasPort(): boolean {
    return this.port !== OMITTED;
  }
  get hasSearch(): boolean {
    return this.search_start !== OMITTED;
  }
  get hasHash(): boolean {
    return this.hash_start !== OMITTED;
  }
}
Object.defineProperty(URLContext, 'name', { value: 'URLContext', configurable: true });

if (
  typeof LocalURL === 'function' &&
  !Object.prototype.hasOwnProperty.call(LocalURL.prototype, customInspectSymbol)
) {
  const urlInspect = {
    [customInspectSymbol](
      this: URL,
      depth: unknown,
      opts: InspectOpts,
      ...rest: [InspectFn?]
    ): unknown {
      if (typeof depth === 'number' && depth < 0) return this;
      if (!isBrandedURL(this)) {
        throw new TypeError('Receiver must be an instance of class URL');
      }
      const inspectFn = rest[0];
      if (typeof inspectFn !== 'function') return this.href;

      const ctor = getConstructorOf(this) ?? globalThis.URL ?? LocalURL;
      const obj: Record<PropertyKey, unknown> = Object.setPrototypeOf(
        {
          href: this.href,
          origin: this.origin,
          protocol: this.protocol,
          username: this.username,
          password: this.password,
          host: this.host,
          hostname: this.hostname,
          port: this.port,
          pathname: this.pathname,
          search: this.search,
          searchParams: this.searchParams,
          hash: this.hash,
        },
        { constructor: ctor },
      );
      if (opts && opts.showHidden) {
        obj[contextForInspect] = new URLContext(this);
      }
      return `${ctor.name} ${inspectFn(obj, opts)}`;
    },
  }[customInspectSymbol];

  Object.defineProperty(LocalURL.prototype, customInspectSymbol, {
    value: urlInspect,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

if (
  typeof LocalURLSearchParams === 'function' &&
  origEntries &&
  !Object.prototype.hasOwnProperty.call(LocalURLSearchParams.prototype, customInspectSymbol)
) {
  const paramsInspect = {
    [customInspectSymbol](
      this: URLSearchParams,
      recurseTimes: unknown,
      ctx: InspectOpts,
      ...rest: [InspectFn?]
    ): string {
      if (!isBrandedUSP(this)) {
        throw new codes.ERR_INVALID_THIS('URLSearchParams');
      }
      if (typeof recurseTimes === 'number' && recurseTimes < 0) {
        return typeof ctx?.stylize === 'function' ? ctx.stylize('[Object]', 'special') : '[Object]';
      }
      const inspectFn = rest[0];
      if (typeof inspectFn !== 'function') return this.toString();

      const separator = ', ';
      const innerOpts: InspectOpts = { ...ctx };
      if (recurseTimes !== null && typeof recurseTimes === 'number') {
        innerOpts.depth = recurseTimes - 1;
      }
      const output: string[] = [];
      for (const [k, v] of origEntries.call(this)) {
        output.push(`${inspectFn(k, innerOpts)} => ${inspectFn(v, innerOpts)}`);
      }
      const length = output.reduce(
        (prev, cur) => prev + stripVTControlCharacters(cur).length + separator.length,
        -separator.length,
      );
      const ctor: unknown = Reflect.get(this, 'constructor');
      const ctorName = typeof ctor === 'function' && ctor.name ? ctor.name : 'URLSearchParams';
      if (length > (ctx.breakLength ?? 80)) {
        return `${ctorName} {\n  ${output.join(',\n  ')} }`;
      }
      if (output.length > 0) {
        return `${ctorName} { ${output.join(separator)} }`;
      }
      return `${ctorName} {}`;
    },
  }[customInspectSymbol];

  Object.defineProperty(LocalURLSearchParams.prototype, customInspectSymbol, {
    value: paramsInspect,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

// Track { target, kind, index } for iterators created via entries/keys/values so
// unconsumed remaining items can be inspected. Installed at module load too so
// util.inspect in unpatched environments is still useful if keys/etc hit after.
type IterKind = 'key' | 'value' | 'key+value';
interface IterState {
  target: URLSearchParams;
  kind: IterKind;
  index: number;
}
const iterStates = new WeakMap<object, IterState>();

function defineNamedFn(fn: (...args: never[]) => unknown, name: string, length: number): void {
  Object.defineProperty(fn, 'name', { value: name, configurable: true });
  Object.defineProperty(fn, 'length', { value: length, configurable: true });
}

// Concise methods are non-constructible and lack an own `.prototype`, matching
// WebIDL methods and Node's class-based URL/URLSearchParams implementation.
function nonConstructible(
  name: string,
  length: number,
  impl: (this: unknown, args: unknown[]) => unknown,
): (this: unknown, ...args: unknown[]) => unknown {
  const fn = {
    [name](this: unknown, ...args: unknown[]): unknown {
      return impl.call(this, args);
    },
  }[name];
  defineNamedFn(fn, name, length);
  return fn;
}

// lib types may lack toWellFormed on target es2022.
const strToWellFormed: ((this: string) => string) | undefined = (() => {
  const wf: unknown = Reflect.get(String.prototype, 'toWellFormed');
  return typeof wf === 'function' ? (wf as (this: string) => string) : undefined;
})();

function toUSVString(value: unknown): string {
  const s = typeof value === 'string' ? value : `${value as string}`;
  return strToWellFormed ? strToWellFormed.call(s) : s;
}

let whatwgInstalled = false;

/** Patches globalThis URL/URLSearchParams and prototypes for Node parity in guest workers. */
export function installGuestWhatwg(): void {
  if (whatwgInstalled) return;
  if (typeof LocalURL !== 'function' || typeof LocalURLSearchParams !== 'function' || !origEntries)
    return;
  whatwgInstalled = true;

  // --- URLSearchParams Iterator ---
  const iterProto: object = Object.getPrototypeOf(origEntries.call(new LocalURLSearchParams()));
  const origNextDesc = Object.getOwnPropertyDescriptor(iterProto, 'next');
  const origNext = typeof origNextDesc?.value === 'function' ? origNextDesc.value : undefined;
  if (origNext) {
    Object.defineProperty(iterProto, 'next', {
      value: nonConstructible('next', 0, function (this: unknown): unknown {
        if (typeof this !== 'object' || this === null || !iterStates.has(this)) {
          // An un-tracked but valid native iterator (created pre-install) still works.
          if (typeof this === 'object' && this !== null) {
            try {
              return Reflect.apply(origNext, this, []);
            } catch {
              // Fall through to ERR_INVALID_THIS.
            }
          }
          throw new codes.ERR_INVALID_THIS('URLSearchParamsIterator');
        }
        const res = Reflect.apply(origNext, this, []) as IteratorResult<unknown>;
        if (!res.done) {
          const st = iterStates.get(this);
          if (st) st.index++;
        }
        return res;
      }),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  const iterInspect = {
    [customInspectSymbol](
      this: unknown,
      recurseTimes: unknown,
      ctx: InspectOpts,
      ...rest: [InspectFn?]
    ): string {
      const st = typeof this === 'object' && this !== null ? iterStates.get(this) : undefined;
      if (!st) throw new codes.ERR_INVALID_THIS('URLSearchParamsIterator');
      if (typeof recurseTimes === 'number' && recurseTimes < 0) {
        return typeof ctx?.stylize === 'function' ? ctx.stylize('[Object]', 'special') : '[Object]';
      }
      const inspectFn = rest[0];
      const tag = String(
        Reflect.get(this as object, Symbol.toStringTag) ?? 'URLSearchParams Iterator',
      );
      if (typeof inspectFn !== 'function') return `${tag} {}`;
      const innerOpts: InspectOpts = { ...ctx };
      if (recurseTimes !== null && typeof recurseTimes === 'number') {
        innerOpts.depth = recurseTimes - 1;
      }
      const all: Array<[string, string]> = [];
      for (const pair of origEntries.call(st.target)) all.push(pair);
      const output: unknown[] = [];
      for (let i = st.index; i < all.length; i++) {
        if (st.kind === 'key') output.push(all[i][0]);
        else if (st.kind === 'value') output.push(all[i][1]);
        else output.push([all[i][0], all[i][1]]);
      }
      const hasBreak = inspectFn(output, innerOpts).includes('\n');
      const strs = output.map((p) => inspectFn(p, innerOpts));
      const body = hasBreak ? `\n  ${strs.join(',\n  ')}` : ` ${strs.join(', ')}`;
      return `${tag} {${body} }`;
    },
  }[customInspectSymbol];
  Object.defineProperty(iterProto, customInspectSymbol, {
    value: iterInspect,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  // --- URLSearchParams methods ---
  const uspProto = LocalURLSearchParams.prototype;
  type MissingSpec = readonly string[];
  const methodSpecs: Array<[string, number, MissingSpec]> = [
    ['append', 2, ['name', 'value']],
    ['delete', 1, ['name']],
    ['get', 1, ['name']],
    ['getAll', 1, ['name']],
    ['has', 1, ['name']],
    ['set', 2, ['name', 'value']],
    ['sort', 0, []],
    ['toString', 0, []],
  ];
  const origMethods = new Map<string, (...args: unknown[]) => unknown>();
  for (const [name, minArgs, missing] of methodSpecs) {
    const orig: unknown = Reflect.get(uspProto, name);
    if (typeof orig !== 'function') continue;
    const origFn = orig as (this: unknown, ...args: unknown[]) => unknown;
    origMethods.set(name, origFn);
    let wrapped: (this: unknown, ...args: unknown[]) => unknown;
    if (minArgs === 0) {
      wrapped = {
        [name](this: unknown): unknown {
          try {
            return origFn.call(this);
          } catch {
            throw new codes.ERR_INVALID_THIS('URLSearchParams');
          }
        },
      }[name];
      defineNamedFn(wrapped, name, 0);
    } else if (minArgs === 1 && name !== 'delete' && name !== 'has') {
      wrapped = {
        [name](this: unknown, a0: unknown): unknown {
          if (arguments.length >= 1 && typeof a0 === 'string') {
            const k = strToWellFormed ? strToWellFormed.call(a0) : a0;
            try {
              return origFn.call(this, k);
            } catch (err) {
              if (!isBrandedUSP(this)) throw new codes.ERR_INVALID_THIS('URLSearchParams');
              throw err;
            }
          }
          if (!isBrandedUSP(this)) throw new codes.ERR_INVALID_THIS('URLSearchParams');
          if (arguments.length < 1) throw new codes.ERR_MISSING_ARGS(...missing);
          return origFn.call(this, toUSVString(a0));
        },
      }[name];
      defineNamedFn(wrapped, name, 1);
    } else {
      wrapped = {
        [name](this: unknown, a0: unknown, a1: unknown): unknown {
          const argc = arguments.length;
          if (
            argc >= minArgs &&
            typeof a0 === 'string' &&
            (minArgs === 1 ? a1 === undefined || typeof a1 === 'string' : typeof a1 === 'string')
          ) {
            const k = strToWellFormed ? strToWellFormed.call(a0) : a0;
            try {
              if (minArgs === 2 || (argc >= 2 && a1 !== undefined)) {
                const v = strToWellFormed ? strToWellFormed.call(a1 as string) : (a1 as string);
                return origFn.call(this, k, v);
              }
              return origFn.call(this, k);
            } catch (err) {
              if (!isBrandedUSP(this)) throw new codes.ERR_INVALID_THIS('URLSearchParams');
              throw err;
            }
          }
          if (!isBrandedUSP(this)) throw new codes.ERR_INVALID_THIS('URLSearchParams');
          if (argc < minArgs) throw new codes.ERR_MISSING_ARGS(...missing);
          // Coerce in JS so Symbol/toString failures are bare (no browser "Failed to execute" prefix).
          const k = toUSVString(a0);
          if (
            minArgs === 2 ||
            ((name === 'delete' || name === 'has') && argc >= 2 && a1 !== undefined)
          ) {
            return origFn.call(this, k, toUSVString(a1));
          }
          return origFn.call(this, k);
        },
      }[name];
      defineNamedFn(wrapped, name, minArgs);
    }
    Object.defineProperty(uspProto, name, {
      value: wrapped,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  // forEach in JS so validateFunction type-error and mutation iteration match Node.
  Object.defineProperty(uspProto, 'forEach', {
    value: nonConstructible('forEach', 1, function (this: unknown, args: unknown[]): void {
      if (!isBrandedUSP(this)) throw new codes.ERR_INVALID_THIS('URLSearchParams');
      const callback = args[0];
      if (typeof callback !== 'function') {
        throw new codes.ERR_INVALID_ARG_TYPE('callback', 'Function', callback);
      }
      const thisArg = args[1];
      const it = origEntries.call(this);
      while (true) {
        const step = origNext
          ? (Reflect.apply(origNext, it, []) as IteratorResult<[string, string]>)
          : it.next();
        if (step.done) break;
        Reflect.apply(callback, thisArg, [step.value[1], step.value[0], this]);
      }
    }),
    writable: true,
    enumerable: true,
    configurable: true,
  });

  const iterKinds: Array<[string, IterKind]> = [
    ['entries', 'key+value'],
    ['keys', 'key'],
    ['values', 'value'],
  ];
  for (const [name, kind] of iterKinds) {
    const orig: unknown = name === 'entries' ? origEntries : Reflect.get(uspProto, name);
    if (typeof orig !== 'function') continue;
    Object.defineProperty(uspProto, name, {
      value: nonConstructible(name, 0, function (this: unknown): unknown {
        if (!isBrandedUSP(this)) throw new codes.ERR_INVALID_THIS('URLSearchParams');
        const it = Reflect.apply(orig, this, []);
        if (typeof it === 'object' && it !== null) {
          iterStates.set(it, { target: this, kind, index: 0 });
        }
        return it;
      }),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  Object.defineProperty(uspProto, Symbol.iterator, {
    value: uspProto.entries,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  if (origSizeGet) {
    const getSize = {
      'get size'(this: unknown): unknown {
        try {
          return origSizeGet.call(this);
        } catch {
          throw new codes.ERR_INVALID_THIS('URLSearchParams');
        }
      },
    }['get size'];
    defineNamedFn(getSize, 'get size', 0);
    Object.defineProperty(uspProto, 'size', {
      get: getSize as () => number,
      set: undefined,
      enumerable: true,
      configurable: true,
    });
  }

  // --- URLSearchParams constructor ---
  const origAppend = origMethods.get('append');
  const wrappedEntries = uspProto.entries;
  const URLSearchParamsCtor = function URLSearchParams(
    this: unknown,
    init?: unknown,
  ): URLSearchParams {
    if (new.target === undefined) {
      throw new TypeError("Class constructor URLSearchParams cannot be invoked without 'new'");
    }
    const nt = new.target === URLSearchParamsCtor ? LocalURLSearchParams : new.target;
    if (init === undefined) {
      return Reflect.construct(LocalURLSearchParams, [], nt) as URLSearchParams;
    }
    if (init !== null && (typeof init === 'object' || typeof init === 'function')) {
      const obj = init as Record<PropertyKey, unknown>;
      const method = obj[Symbol.iterator];
      const protoIter =
        new.target.prototype && typeof new.target.prototype === 'object'
          ? Reflect.get(new.target.prototype as object, Symbol.iterator)
          : wrappedEntries;
      if (method === protoIter && isBrandedUSP(init)) {
        return Reflect.construct(LocalURLSearchParams, [init], nt) as URLSearchParams;
      }
      const flat: string[] = [];
      if (method != null) {
        if (typeof method !== 'function') {
          throw new codes.ERR_ARG_NOT_ITERABLE('Query pairs');
        }
        for (const pair of init as Iterable<unknown>) {
          if (pair == null) {
            throw new codes.ERR_INVALID_TUPLE('Each query pair', '[name, value]');
          }
          if (Array.isArray(pair)) {
            if (pair.length !== 2) {
              throw new codes.ERR_INVALID_TUPLE('Each query pair', '[name, value]');
            }
            flat.push(toUSVString(pair[0]), toUSVString(pair[1]));
          } else {
            if (
              (typeof pair !== 'object' && typeof pair !== 'function') ||
              typeof (pair as Record<PropertyKey, unknown>)[Symbol.iterator] !== 'function'
            ) {
              throw new codes.ERR_INVALID_TUPLE('Each query pair', '[name, value]');
            }
            let len = 0;
            for (const el of pair as Iterable<unknown>) {
              len++;
              flat.push(toUSVString(el));
            }
            if (len !== 2) {
              throw new codes.ERR_INVALID_TUPLE('Each query pair', '[name, value]');
            }
          }
        }
      } else {
        let visited: Map<string, number> | undefined;
        for (const key of Reflect.ownKeys(obj)) {
          const desc = Reflect.getOwnPropertyDescriptor(obj, key);
          if (desc !== undefined && desc.enumerable) {
            const tk = toUSVString(key);
            const tv = toUSVString(obj[key]);
            if (visited === undefined && tk === key) {
              flat.push(tk, tv);
              continue;
            }
            if (visited === undefined) {
              visited = new Map();
              for (let j = 0; j < flat.length; j += 2) visited.set(flat[j], j + 1);
            }
            const ki = visited.get(tk);
            if (ki !== undefined) flat[ki] = tv;
            else {
              flat.push(tk, tv);
              visited.set(tk, flat.length - 1);
            }
          }
        }
      }
      const inst = Reflect.construct(LocalURLSearchParams, [], nt) as URLSearchParams;
      if (origAppend) {
        for (let j = 0; j < flat.length; j += 2) {
          Reflect.apply(origAppend, inst, [flat[j], flat[j + 1]]);
        }
      }
      return inst;
    }
    const str = toUSVString(init);
    return Reflect.construct(LocalURLSearchParams, str ? [str] : [], nt) as URLSearchParams;
  };
  defineNamedFn(URLSearchParamsCtor, 'URLSearchParams', 0);
  Object.defineProperty(URLSearchParamsCtor, 'prototype', {
    value: uspProto,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  Object.defineProperty(uspProto, 'constructor', {
    value: URLSearchParamsCtor,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'URLSearchParams', {
    value: URLSearchParamsCtor,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  // --- URL prototype methods / accessors ---
  const urlProto = LocalURL.prototype;
  const receiverMsg = 'Receiver must be an instance of class URL';
  const fieldMsg =
    'Cannot read private member #context from an object whose class did not declare it';
  for (const name of ['toString', 'toJSON'] as const) {
    const orig: unknown = Reflect.get(urlProto, name);
    if (typeof orig !== 'function') continue;
    const origFn = orig as (this: unknown) => unknown;
    const wrapped = {
      [name](this: unknown): unknown {
        try {
          return origFn.call(this);
        } catch {
          throw new TypeError(receiverMsg);
        }
      },
    }[name];
    defineNamedFn(wrapped, name, 0);
    Object.defineProperty(urlProto, name, {
      value: wrapped,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  const propNames = [
    'href',
    'origin',
    'protocol',
    'username',
    'password',
    'host',
    'hostname',
    'port',
    'pathname',
    'search',
    'searchParams',
    'hash',
  ] as const;
  for (const prop of propNames) {
    const desc = Object.getOwnPropertyDescriptor(urlProto, prop);
    if (!desc?.get) continue;
    const oGet = desc.get;
    const getMsg = prop === 'href' || prop === 'search' ? receiverMsg : fieldMsg;
    const getName = `get ${prop}`;
    const get = {
      [getName](this: unknown): unknown {
        try {
          return oGet.call(this);
        } catch {
          throw new TypeError(getMsg);
        }
      },
    }[getName];
    defineNamedFn(get, getName, 0);
    let set: ((this: unknown, ...args: unknown[]) => unknown) | undefined;
    if (desc.set) {
      const oSet = desc.set;
      const setName = `set ${prop}`;
      if (prop === 'href') {
        set = {
          [setName](this: unknown, val: unknown): void {
            const str = typeof val === 'string' ? val : `${val as string}`;
            try {
              oSet.call(this, str);
            } catch {
              if (!isBrandedURL(this)) throw new TypeError(fieldMsg);
              throw new codes.ERR_INVALID_URL(str);
            }
          },
        }[setName];
      } else {
        set = {
          [setName](this: unknown, val: unknown): void {
            if (typeof val === 'string') {
              try {
                oSet.call(this, val);
                return;
              } catch {
                throw new TypeError(fieldMsg);
              }
            }
            if (!isBrandedURL(this)) throw new TypeError(fieldMsg);
            oSet.call(this, `${val as string}`);
          },
        }[setName];
      }
      defineNamedFn(set, setName, 1);
    }
    Object.defineProperty(urlProto, prop, {
      get,
      set,
      enumerable: true,
      configurable: true,
    });
  }

  // --- URL constructor and statics ---
  installObjectUrlTracking();
  const baseCreate: unknown = Reflect.get(LocalURL, 'createObjectURL');
  const baseRevoke: unknown = Reflect.get(LocalURL, 'revokeObjectURL');
  const baseCanParse: unknown = Reflect.get(LocalURL, 'canParse');
  const baseParse: unknown = Reflect.get(LocalURL, 'parse');

  const URLCtor = function URL(this: unknown, input: unknown, base?: unknown): URL {
    if (new.target === undefined) {
      throw new TypeError("Class constructor URL cannot be invoked without 'new'");
    }
    if (arguments.length === 0) throw new codes.ERR_MISSING_ARGS('url');
    const inp = typeof input === 'string' ? input : `${input as string}`;
    const hasBase = base !== undefined;
    const baseStr = hasBase ? (typeof base === 'string' ? base : `${base as string}`) : undefined;
    try {
      if (new.target === URLCtor) {
        return hasBase ? new LocalURL(inp, baseStr) : new LocalURL(inp);
      }
      return Reflect.construct(LocalURL, hasBase ? [inp, baseStr] : [inp], new.target) as URL;
    } catch {
      throw new codes.ERR_INVALID_URL(inp, hasBase ? baseStr : null);
    }
  };
  defineNamedFn(URLCtor, 'URL', 1);
  Object.defineProperty(URLCtor, 'prototype', {
    value: urlProto,
    writable: false,
    enumerable: false,
    configurable: false,
  });

  const canParse = nonConstructible('canParse', 1, (args: unknown[]): boolean => {
    if (args.length === 0) throw new codes.ERR_MISSING_ARGS('url');
    const inp = typeof args[0] === 'string' ? args[0] : `${args[0] as string}`;
    const hasBase = args[1] !== undefined;
    const baseStr = hasBase
      ? typeof args[1] === 'string'
        ? args[1]
        : `${args[1] as string}`
      : undefined;
    if (typeof baseCanParse === 'function') {
      return Boolean(Reflect.apply(baseCanParse, LocalURL, hasBase ? [inp, baseStr] : [inp]));
    }
    try {
      hasBase ? new LocalURL(inp, baseStr) : new LocalURL(inp);
      return true;
    } catch {
      return false;
    }
  });

  const parse = nonConstructible('parse', 1, (args: unknown[]): URL | null => {
    if (args.length === 0) throw new codes.ERR_MISSING_ARGS('url');
    const inp = typeof args[0] === 'string' ? args[0] : `${args[0] as string}`;
    const hasBase = args[1] !== undefined;
    const baseStr = hasBase
      ? typeof args[1] === 'string'
        ? args[1]
        : `${args[1] as string}`
      : undefined;
    if (typeof baseParse === 'function') {
      const fn = baseParse as (url: string, base?: string) => URL | null;
      return hasBase ? fn.call(LocalURL, inp, baseStr) : fn.call(LocalURL, inp);
    }
    try {
      return hasBase ? new LocalURL(inp, baseStr) : new LocalURL(inp);
    } catch {
      return null;
    }
  });

  const installStatics = (): void => {
    const createObjectURL = function createObjectURL(obj: unknown): string {
      if (typeof globalThis.Blob !== 'function' || !(obj instanceof globalThis.Blob)) {
        throw new codes.ERR_INVALID_ARG_TYPE('obj', 'Blob', obj);
      }
      if (typeof baseCreate !== 'function') {
        throw new TypeError('URL.createObjectURL is not available');
      }
      return Reflect.apply(baseCreate, LocalURL, [obj]) as string;
    };
    defineNamedFn(createObjectURL, 'createObjectURL', 1);

    const revokeObjectURL = function revokeObjectURL(url: unknown): void {
      if (arguments.length === 0) throw new codes.ERR_MISSING_ARGS('url');
      const str = `${url as string}`;
      if (typeof baseRevoke === 'function') Reflect.apply(baseRevoke, LocalURL, [str]);
    };
    defineNamedFn(revokeObjectURL, 'revokeObjectURL', 1);

    Object.defineProperties(URLCtor, {
      parse: { value: parse, writable: true, enumerable: true, configurable: true },
      canParse: { value: canParse, writable: true, enumerable: true, configurable: true },
      createObjectURL: {
        value: createObjectURL,
        writable: true,
        enumerable: true,
        configurable: true,
      },
      revokeObjectURL: {
        value: revokeObjectURL,
        writable: true,
        enumerable: true,
        configurable: true,
      },
    });
  };
  installStatics();

  Object.defineProperty(urlProto, 'constructor', {
    value: URLCtor,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'URL', {
    value: URLCtor,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  // Seed buffer-extras' wrappedUrlConstructors WeakSet for URLCtor so later
  // installBufferStatics() calls don't re-wrap above our arg validation, then
  // reinstall our wrappers (tracking still happens via baseCreate/baseRevoke).
  installObjectUrlTracking();
  installStatics();
}

export {
  LocalURL as URL,
  LocalURLSearchParams as URLSearchParams,
  domainToASCII,
  domainToUnicode,
  fileURLToPath,
  fileURLToPathBuffer,
  urlToHttpOptions,
};

export function pathToFileURL(filepath: string, options?: unknown): URL {
  const proc = activeProcess();
  const cwd = typeof proc.cwd === 'function' ? String(proc.cwd()) : '/';
  return basePathToFileURL(filepath, cwd, options as { windows?: boolean } | null | undefined);
}

export function isURL(self: unknown): self is URL {
  return isBrandedURL(self);
}

export const unsafeProtocol = new Set(['javascript', 'javascript:']);
export const hostlessProtocol = new Set(['javascript', 'javascript:']);
export const slashedProtocol = new Set([
  'http',
  'http:',
  'https',
  'https:',
  'ftp',
  'ftp:',
  'gopher',
  'gopher:',
  'file',
  'file:',
  'ws',
  'ws:',
  'wss',
  'wss:',
]);
