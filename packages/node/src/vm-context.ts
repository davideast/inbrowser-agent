import { CONTEXT_HELPER_PREFIX } from './context-compiler';
import { encoder, fault } from './protocol';
import { resourceLimits } from './resource-policy';
import {
  type PreparedThisSource,
  type SnapshotScriptOptions,
  type VmContextSource,
  addedDeclarations,
  checkVmSource,
  extractSourceMapURL,
  localizeAddedVars,
  parseVmScript,
  prepareVmContextSource,
  prepareVmFunctionSource,
  prepareVmThisSource,
  rejectImports,
  rewriteTopDeclarations,
  rewriteVmRuntime,
  scriptDeclarations,
  strictBody,
} from './vm-source';

/**
 * Same-realm approximation of vm contexts (docs/reference/architecture.md, vm
 * section). A Worker cannot create a realm synchronously, so a "context" is the
 * guest's object used as the scope of free identifiers: evaluation runs inside
 * `with (scope)` where `scope` is a Proxy that resolves context properties and
 * standard built-ins and throws ReferenceError for undeclared/realm-only names.
 */

/** What the loader provides: compilation and the two evaluation entry points. */
export interface VmHost {
  /** The async-context compiler when experimental mode is on, else identity. */
  compile(source: string, vmEvalHandled?: boolean): string;
  /** Indirect eval in the process realm. */
  evaluate(source: string): unknown;
  /** The process realm's intrinsic eval, supplied to direct-eval rewrites inside contexts. */
  nativeEval: (source: string) => unknown;
  /** Validates `new Function(...args)` parameter/body boundaries using the realm's intrinsic Function. */
  validateFunction(args: string[]): void;
  /**
   * Sloppy `with (holder.scope) return eval(holder.source())` with `this` bound;
   * `eval` there is the realm's intrinsic, so the call is a direct eval.
   */
  evaluateInScope(thisValue: object, holder: ScopeHolder): unknown;
  /** The holder parameter's name, which the scope must never answer for. */
  holderName: string;
}

export interface ScopeHolder {
  scope: object;
  source(): string;
  df(name: string, fn: unknown): undefined;
  dl(name: string, value: unknown, isConst: boolean): undefined;
  uv(...names: string[]): undefined;
  tof(name: string, thunk: () => string): string;
  sr(setter: (value: unknown) => unknown): { v: unknown };
  nm(value: unknown, name: string): unknown;
  th(value: unknown): unknown;
  st(value: unknown): unknown;
  ds(callee: unknown, args: unknown[]): boolean;
  dp(st: boolean, ts: boolean, iw: boolean, top: boolean): unknown;
  dni(): unknown;
  dnp(): unknown[];
}

/**
 * Own property names of a fresh context's global object in Node v24.23.0 (observed:
 * `vm.runInNewContext('Object.getOwnPropertyNames(globalThis)')`). Free
 * identifiers with these names resolve to this realm's object of the same name
 * (writes and deletes stay on the context), so contexts share built-ins with
 * the process (a documented divergence). Other realm globals (process, Buffer,
 * timers, fetch, URLPattern, ...) are hidden, as in Node. Newer standard
 * primordials are gated on host-realm presence.
 */
const BUILTIN_NAMES = [
  'Object',
  'Function',
  'Array',
  'Number',
  'parseFloat',
  'parseInt',
  'Infinity',
  'NaN',
  'undefined',
  'Boolean',
  'String',
  'Symbol',
  'Date',
  'Promise',
  'RegExp',
  'Error',
  'AggregateError',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SuppressedError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'JSON',
  'Math',
  'Intl',
  'ArrayBuffer',
  'Atomics',
  'Uint8Array',
  'Int8Array',
  'Uint16Array',
  'Int16Array',
  'Uint32Array',
  'Int32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'Uint8ClampedArray',
  'BigUint64Array',
  'BigInt64Array',
  'DataView',
  'Map',
  'BigInt',
  'Set',
  'WeakMap',
  'WeakSet',
  'Proxy',
  'Reflect',
  'FinalizationRegistry',
  'WeakRef',
  'DisposableStack',
  'AsyncDisposableStack',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
  'escape',
  'unescape',
  'eval',
  'isFinite',
  'isNaN',
  'console',
  'Iterator',
  'SharedArrayBuffer',
  'WebAssembly',
].filter((name) => name in globalThis);

const BUILTINS = new Set(BUILTIN_NAMES);
const NON_WRITABLE = new Set(['undefined', 'NaN', 'Infinity']);
const CODEGEN_MSG = 'Code generation from strings disallowed for this context';
const WASM_CODEGEN_MSG = 'Wasm code generation disallowed by embedder';

const USE_MAIN_CONTEXT_DEFAULT_LOADER = Symbol('vm_dynamic_import_main_context_default');
const DONT_CONTEXTIFY = Symbol('vm_context_no_contextify');

/** Node's `Received ...` suffix for argument errors. */
function received(value: unknown): string {
  if (value === undefined || value === null) return String(value);
  if (typeof value === 'function') return `function ${value.name}`;
  if (typeof value === 'object') {
    const ctor: unknown = Reflect.get(value, 'constructor');
    return typeof ctor === 'function' && ctor.name
      ? `an instance of ${ctor.name}`
      : 'an instance of Object';
  }
  return `type ${typeof value} (${inspect(value)})`;
}

function inspect(value: unknown): string {
  if (typeof value === 'string')
    return `'${value.length > 28 ? value.slice(0, 25) + '...' : value}'`;
  if (typeof value === 'bigint') return `${value}n`;
  if (Object.is(value, -0)) return '-0';
  return String(value);
}

function invalidType(name: string, expected: string, value: unknown): TypeError {
  const kind = name.includes('.') ? 'property' : 'argument';
  return Object.assign(
    new TypeError(`The "${name}" ${kind} must be ${expected}. Received ${received(value)}`),
    { code: 'ERR_INVALID_ARG_TYPE' },
  );
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/** Node's validateObject without flags: null, arrays and functions are rejected. */
function validateObject(value: unknown, name: string): asserts value is Record<string, unknown> {
  if (!isObject(value) || Array.isArray(value)) throw invalidType(name, 'of type object', value);
}

function findDescriptor(obj: object, key: PropertyKey): PropertyDescriptor | undefined {
  let cur: object | null = obj;
  while (cur !== null) {
    const desc = Reflect.getOwnPropertyDescriptor(cur, key);
    if (desc) return desc;
    cur = Reflect.getPrototypeOf(cur);
  }
  return undefined;
}

function makeBlockedWasm(base: unknown): unknown {
  if (!isObject(base)) return base;
  const CompileErr =
    typeof WebAssembly !== 'undefined' && typeof WebAssembly.CompileError === 'function'
      ? WebAssembly.CompileError
      : Error;
  const deny = (api: string): never => {
    throw new CompileErr(`WebAssembly.${api}(): ${WASM_CODEGEN_MSG}`);
  };
  const asyncDeny = (api: string): Promise<never> =>
    Promise.reject(new CompileErr(`WebAssembly.${api}(): ${WASM_CODEGEN_MSG}`));
  const BaseModule: unknown = Reflect.get(base, 'Module');
  const blocked: Record<string, unknown> = {
    Module: function Module() {
      deny('Module');
    },
    compile: () => asyncDeny('compile'),
    compileStreaming: () => asyncDeny('compileStreaming'),
    instantiateStreaming: () => asyncDeny('instantiateStreaming'),
    instantiate: (source: unknown, imports?: unknown) => {
      if (typeof BaseModule === 'function' && source instanceof BaseModule) {
        const inst: unknown = Reflect.get(base, 'instantiate');
        if (typeof inst === 'function') return Reflect.apply(inst, base, [source, imports]);
      }
      return asyncDeny('instantiate');
    },
  };
  if (typeof BaseModule === 'function') {
    Object.defineProperty(blocked.Module, 'prototype', { value: BaseModule.prototype });
    for (const k of ['exports', 'imports', 'customSections']) {
      const v: unknown = Reflect.get(BaseModule, k);
      if (v !== undefined) Reflect.set(blocked.Module as object, k, v);
    }
  }
  return new Proxy(base, {
    get(target, key, receiver) {
      if (typeof key === 'string' && Object.hasOwn(blocked, key)) return blocked[key];
      return Reflect.get(target, key, receiver === undefined ? target : target);
    },
  });
}

interface ContextRecord {
  name: string | undefined;
  origin: string | undefined;
  /** Enforced on direct/indirect `eval`, `Function`, and `WebAssembly` reached via context builtins; `.constructor` chains still share the outer realm. */
  codeGeneration: { strings: boolean; wasm: boolean };
  uninitVars: Set<string>;
  nonDeletable: Set<string>;
  deletedBuiltins: Set<string>;
  lexical: Map<string, { value: unknown; isConst: boolean; initialized: boolean }>;
  global?: object;
  ctxEval?: (value: unknown) => unknown;
  ctxFunction?: FunctionConstructor;
  blockedWasm?: unknown;
}

interface EvalPlan {
  source: string;
  label: string;
  filename?: string;
  lineOffset?: number;
  columnOffset?: number;
  displayErrors?: boolean;
  rewriteVars: boolean;
  rewriteFns: boolean;
  rewriteLexical?: boolean;
  hoistVars: readonly string[];
  hoistFns: readonly string[];
  hoistLexicals?: readonly string[];
  nonDeletable: boolean;
  isEval: boolean;
  declared: ReadonlySet<string>;
}

function decorateVmError(
  error: unknown,
  rawSource: string,
  filename: string | undefined,
  lineOffset = 0,
  columnOffset = 0,
  displayErrors = true,
): unknown {
  if (!displayErrors || !filename || !(error instanceof Error) || typeof error.stack !== 'string') {
    return error;
  }
  if (error.stack.startsWith(`${filename}:`)) return error;
  const encoded = encodeURI(filename);
  const needle = error.stack.includes(`${filename}:`)
    ? filename
    : error.stack.includes(`${encoded}:`)
      ? encoded
      : undefined;
  if (!needle) return error;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const frameRe = new RegExp(`(${escaped}):(\\d+):(\\d+)`);
  const match = frameRe.exec(error.stack);
  if (!match) return error;
  const rawLine = Number.parseInt(match[2], 10);
  const rawCol = Number.parseInt(match[3], 10);
  if (!Number.isFinite(rawLine) || rawLine < 1 || !Number.isFinite(rawCol) || rawCol < 1) {
    return error;
  }
  const lines = rawSource.split(/\r?\n/);
  const srcLine = lines[rawLine - 1] ?? '';
  const adjLine = rawLine + lineOffset;
  const adjCol = rawLine === 1 ? rawCol + columnOffset : rawCol;
  const updatedStack = error.stack.replace(frameRe, `${filename}:${adjLine}:${adjCol}`);
  const throwMatch = /^(\s*)throw\b/.exec(srcLine);
  const caretCol =
    throwMatch && rawCol > throwMatch[1].length + 1 ? throwMatch[1].length : rawCol - 1;
  const caret = `${' '.repeat(Math.max(0, caretCol))}^`;
  error.stack = `${filename}:${adjLine}\n${srcLine}\n${caret}\n\n${updatedStack}`;
  return error;
}

export function createVm(host: VmHost) {
  const realGlobal = globalThis;
  const contexts = new WeakMap<object, ContextRecord>();
  const scopes = new WeakSet<object>();
  const builtinValues = new Map<string, unknown>();
  for (const name of BUILTIN_NAMES) {
    if (name === 'console' || name === 'eval' || name === 'Function') continue;
    builtinValues.set(name, Reflect.get(realGlobal, name));
  }

  /**
   * Validates context options under Node's property names (`options.name` for
   * createContext, `options.contextName` for runInNewContext).
   */
  function contextOptions(
    options: Record<string, unknown>,
    names: { name: string; origin: string; codeGeneration: string },
  ): ContextRecord {
    const name = options[names.name];
    if (name !== undefined && typeof name !== 'string')
      throw invalidType(`options.${names.name}`, 'of type string', name);
    const origin = options[names.origin];
    if (origin !== undefined && typeof origin !== 'string')
      throw invalidType(`options.${names.origin}`, 'of type string', origin);
    const codeGeneration = { strings: true, wasm: true };
    const generation = options[names.codeGeneration];
    if (generation !== undefined) {
      validateObject(generation, `options.${names.codeGeneration}`);
      for (const key of ['strings', 'wasm'] as const) {
        const value = generation[key];
        if (value === undefined) continue;
        if (typeof value !== 'boolean')
          throw invalidType(`options.${names.codeGeneration}.${key}`, 'of type boolean', value);
        codeGeneration[key] = value;
      }
    }
    const microtaskMode = options.microtaskMode;
    if (microtaskMode !== undefined && microtaskMode !== 'afterEvaluate')
      throw Object.assign(
        new TypeError(
          `The property 'options.microtaskMode' must be one of: 'afterEvaluate', undefined. Received ${inspect(microtaskMode)}`,
        ),
        { code: 'ERR_INVALID_ARG_VALUE' },
      );
    // Draining microtasks after each evaluation changes ordering; it is not
    // implemented rather than silently ignored.
    if (microtaskMode !== undefined)
      throw fault('ENOSYS', "VM microtaskMode 'afterEvaluate' is not implemented");
    const dynamic = options.importModuleDynamically;
    if (
      dynamic !== undefined &&
      typeof dynamic !== 'function' &&
      dynamic !== USE_MAIN_CONTEXT_DEFAULT_LOADER
    )
      throw invalidType('options.importModuleDynamically', 'of type function', dynamic);
    if (dynamic !== undefined)
      throw fault('ENOSYS', 'VM dynamic import callbacks are not implemented');
    return {
      name,
      origin,
      codeGeneration,
      uninitVars: new Set(),
      nonDeletable: new Set(),
      deletedBuiltins: new Set(),
      lexical: new Map(),
    };
  }

  function contextify(
    contextObject: unknown,
    options: Record<string, unknown>,
    names: { name: string; origin: string; codeGeneration: string },
  ): object {
    if (contextObject === DONT_CONTEXTIFY)
      throw fault('ENOSYS', 'VM contexts without contextifying need a separate realm');
    if (contextObject !== undefined && !isObject(contextObject))
      throw invalidType('object', 'of type object', contextObject);
    if (contextObject !== undefined && contexts.has(contextObject)) return contextObject;
    const rec = contextOptions(options, names);
    const context = contextObject ?? {};
    contexts.set(context, rec);
    return context;
  }

  function requireContext(value: unknown): object {
    if (!isObject(value)) throw invalidType('object', 'of type object', value);
    if (!contexts.has(value)) throw invalidType('contextifiedObject', 'an vm.Context', value);
    return value;
  }

  function ensureEvalBuiltins(
    context: object,
    rec: ContextRecord,
  ): { ctxEval: (value: unknown) => unknown; ctxFunction: FunctionConstructor } {
    if (rec.ctxEval && rec.ctxFunction)
      return { ctxEval: rec.ctxEval, ctxFunction: rec.ctxFunction };
    const ctxEval = {
      eval(value: unknown): unknown {
        if (!rec.codeGeneration.strings) throw new EvalError(CODEGEN_MSG);
        if (typeof value !== 'string') return value;
        const program = parseVmScript(value);
        rejectImports(program);
        const strict = strictBody(program.body);
        const decls = scriptDeclarations(program);
        if (!strict && decls.nested)
          throw fault('ENOSYS', 'VM context scripts with block-level function declarations');
        return evaluateIn(context, {
          source: value,
          label: '',
          rewriteVars: false,
          rewriteFns: !strict && decls.functions.length > 0,
          hoistVars: strict ? [] : decls.vars,
          hoistFns: strict ? [] : decls.functions,
          nonDeletable: false,
          isEval: true,
          declared: new Set([...decls.vars, ...decls.functions]),
        });
      },
    }.eval;
    // biome-ignore lint/complexity/useArrowFunction: must be constructible via new Function
    const ctxFunction = function (...args: unknown[]): unknown {
      if (!rec.codeGeneration.strings) throw new EvalError(CODEGEN_MSG);
      const strs = args.map((a) => `${a as string}`);
      const params = strs.slice(0, -1).join(',');
      const body = strs.length > 0 ? strs[strs.length - 1] : '';
      const src = `(function(${params}\n) {\n${body}\n})`;
      if (encoder.encode(src).length > resourceLimits().modules.sourceBytes)
        throw fault('E2BIG', 'VM source exceeds 8 MiB');
      host.validateFunction(strs);
      rejectImports(parseVmScript(src));
      const fn = evaluateIn(context, {
        source: src,
        label: '',
        rewriteVars: false,
        rewriteFns: false,
        hoistVars: [],
        hoistFns: [],
        nonDeletable: false,
        isEval: true,
        declared: new Set(),
      });
      if (typeof fn === 'function')
        Object.defineProperty(
          fn,
          'name',
          Object.assign(Object.create(null) as PropertyDescriptor, {
            configurable: true,
            value: 'anonymous',
          }),
        );
      return fn;
    } as unknown as FunctionConstructor;
    Object.defineProperty(ctxFunction, 'prototype', {
      value: Function.prototype,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.defineProperty(ctxFunction, 'name', { configurable: true, value: 'Function' });
    Object.defineProperty(ctxFunction, 'length', { configurable: true, value: 1 });
    rec.ctxEval = ctxEval;
    rec.ctxFunction = ctxFunction;
    return { ctxEval, ctxFunction };
  }

  function builtinValue(context: object, rec: ContextRecord, name: string): unknown {
    if (name === 'eval') return ensureEvalBuiltins(context, rec).ctxEval;
    if (name === 'Function') return ensureEvalBuiltins(context, rec).ctxFunction;
    if (name === 'console') return Reflect.get(realGlobal, 'console');
    if (name === 'WebAssembly' && !rec.codeGeneration.wasm) {
      rec.blockedWasm ??= makeBlockedWasm(builtinValues.get('WebAssembly'));
      return rec.blockedWasm;
    }
    return builtinValues.get(name);
  }

  function hasBuiltin(rec: ContextRecord, name: string): boolean {
    return BUILTINS.has(name) && !rec.deletedBuiltins.has(name);
  }

  function resolvable(context: object, rec: ContextRecord, key: PropertyKey): boolean {
    if (key in context) return true;
    if (typeof key !== 'string') return key in Object.prototype;
    if (key === 'globalThis' && !rec.deletedBuiltins.has('globalThis')) return true;
    if (rec.uninitVars.has(key)) return true;
    if (hasBuiltin(rec, key)) return true;
    return key in Object.prototype;
  }

  function setOnContext(
    context: object,
    rec: ContextRecord,
    global: object,
    key: PropertyKey,
    value: unknown,
    strict = false,
    fromGlobalProxy = false,
  ): boolean {
    if (typeof key === 'string' && NON_WRITABLE.has(key)) return false;
    const desc = findDescriptor(context, key);
    if (desc && ('get' in desc || 'set' in desc)) {
      if (typeof desc.set !== 'function') return false;
      if (typeof key === 'string') rec.uninitVars.delete(key);
      Reflect.apply(desc.set, global, [value]);
      return true;
    }
    if (desc && desc.writable === false) {
      if (fromGlobalProxy) {
        throw new TypeError(`Cannot redefine property: ${String(key)}`);
      }
      if (strict) {
        throw new TypeError(
          `Cannot assign to read only property '${String(key)}' of object '[object Object]'`,
        );
      }
      return true;
    }
    const ok = Reflect.set(context, key, value);
    if (ok && typeof key === 'string') rec.uninitVars.delete(key);
    return ok;
  }

  function deleteOnContext(context: object, rec: ContextRecord, key: PropertyKey): boolean {
    if (typeof key === 'string') {
      if (NON_WRITABLE.has(key)) return false;
      if (
        rec.nonDeletable.has(key) &&
        (Object.hasOwn(context, key) ||
          rec.uninitVars.has(key) ||
          hasBuiltin(rec, key) ||
          (key === 'globalThis' && !rec.deletedBuiltins.has('globalThis')))
      )
        return false;
    }
    if (Object.hasOwn(context, key) && !Reflect.deleteProperty(context, key)) return false;
    if (typeof key === 'string') {
      rec.uninitVars.delete(key);
      if (BUILTINS.has(key) || key === 'globalThis') rec.deletedBuiltins.add(key);
    }
    return true;
  }

  /**
   * The context's `globalThis` and top-level `this`: like Node's global proxy it
   * is not the context object, but reads and writes reach it, and the standard
   * built-ins are exposed as own properties through it.
   */
  function globalFor(context: object): object {
    const rec = contexts.get(context);
    if (!rec) throw fault('EINVAL', 'Not a vm context');
    if (rec.global) return rec.global;
    const shadow: object = Object.create(null);
    const syncShadow = (key: PropertyKey): PropertyDescriptor | undefined => {
      const own = Reflect.getOwnPropertyDescriptor(context, key);
      if (own && !own.configurable) {
        const cur = Reflect.getOwnPropertyDescriptor(shadow, key);
        if (
          !cur ||
          ('value' in own && (cur.writable !== own.writable || !Object.is(cur.value, own.value)))
        ) {
          Reflect.defineProperty(shadow, key, own);
        }
      }
      return own;
    };
    const global: object = new Proxy(shadow, {
      get(_target, key) {
        if (key in context) {
          const val: unknown = Reflect.get(context, key, global);
          return val === context ? global : val;
        }
        if (typeof key === 'string') {
          if (key === 'globalThis' && !rec.deletedBuiltins.has('globalThis')) return global;
          if (rec.uninitVars.has(key)) return undefined;
          if (hasBuiltin(rec, key)) return builtinValue(context, rec, key);
        }
        if (key in Object.prototype) return Reflect.get(Object.prototype, key, global);
        return undefined;
      },
      set: (_target, key, value) => setOnContext(context, rec, global, key, value, false, true),
      has: (_target, key) => resolvable(context, rec, key),
      deleteProperty: (_target, key) => deleteOnContext(context, rec, key),
      ownKeys() {
        const seen = new Set<string | symbol>();
        const syms: symbol[] = [];
        for (const k of Reflect.ownKeys(context)) {
          if (typeof k === 'symbol') syms.push(k);
          else seen.add(k);
        }
        for (const k of rec.uninitVars) seen.add(k);
        if (!rec.deletedBuiltins.has('globalThis')) seen.add('globalThis');
        for (const k of BUILTIN_NAMES) if (!rec.deletedBuiltins.has(k)) seen.add(k);
        for (const s of syms) seen.add(s);
        return [...seen];
      },
      getOwnPropertyDescriptor(_target, key) {
        const own = syncShadow(key);
        if (own) return { ...own };
        if (typeof key !== 'string') return undefined;
        if (rec.uninitVars.has(key))
          return { value: undefined, writable: true, enumerable: true, configurable: true };
        if (key === 'globalThis' && !rec.deletedBuiltins.has('globalThis'))
          return { value: global, writable: true, enumerable: false, configurable: true };
        if (hasBuiltin(rec, key))
          return {
            value: builtinValue(context, rec, key),
            writable: !NON_WRITABLE.has(key),
            enumerable: false,
            configurable: true,
          };
        return undefined;
      },
      defineProperty(_target, key, desc) {
        if (typeof key === 'string' && NON_WRITABLE.has(key)) return false;
        let full: PropertyDescriptor = desc;
        if (
          typeof key === 'string' &&
          !Object.hasOwn(context, key) &&
          !('get' in desc) &&
          !('set' in desc)
        ) {
          if (rec.uninitVars.has(key)) {
            full = {
              value: undefined,
              writable: true,
              enumerable: true,
              configurable: true,
              ...desc,
            };
          } else if (
            (key === 'globalThis' && !rec.deletedBuiltins.has('globalThis')) ||
            hasBuiltin(rec, key)
          ) {
            full = {
              value: key === 'globalThis' ? global : builtinValue(context, rec, key),
              writable: true,
              enumerable: false,
              configurable: true,
              ...desc,
            };
          }
        }
        const ok = Reflect.defineProperty(context, key, full);
        if (ok) {
          if (typeof key === 'string') rec.uninitVars.delete(key);
          syncShadow(key);
        } else {
          throw new TypeError(`Cannot redefine property: ${String(key)}`);
        }
        return ok;
      },
      getPrototypeOf: () => Reflect.getPrototypeOf(context) ?? Object.prototype,
      setPrototypeOf: (_target, proto) =>
        proto === null || isObject(proto) ? Reflect.setPrototypeOf(context, proto) : false,
      // Node: a contextified global object cannot be frozen.
      preventExtensions() {
        throw new TypeError('Cannot freeze');
      },
    });
    rec.global = global;
    return global;
  }

  function refErr(name: string): ReferenceError {
    return new ReferenceError(`${name} is not defined`);
  }

  function checkHoistFns(context: object, names: readonly string[], isEval: boolean): void {
    for (const name of names) {
      const bad =
        NON_WRITABLE.has(name) ||
        (() => {
          const d = Reflect.getOwnPropertyDescriptor(context, name);
          return Boolean(
            d && !d.configurable && ('get' in d || 'set' in d || !d.writable || !d.enumerable),
          );
        })();
      if (bad) {
        const msg = `Identifier '${name}' has already been declared`;
        throw isEval ? new TypeError(msg) : new SyntaxError(msg);
      }
    }
  }

  function applyHoistVars(
    context: object,
    rec: ContextRecord,
    vars: readonly string[],
    fns: readonly string[],
    nonDeletable: boolean,
  ): void {
    for (const name of vars) {
      if (!resolvable(context, rec, name)) rec.uninitVars.add(name);
      if (nonDeletable) rec.nonDeletable.add(name);
    }
    if (nonDeletable) for (const name of fns) rec.nonDeletable.add(name);
  }

  function compileAndRewrite(
    source: string,
    declared: ReadonlySet<string>,
    st: boolean,
    ts: boolean,
    iw: boolean,
    top: boolean,
  ): string {
    let compiled = host.compile(source, true);
    let added: ReadonlySet<string> = new Set<string>();
    if (compiled !== source) {
      added = addedDeclarations(compiled, declared);
      if (added.size > 0) compiled = localizeAddedVars(compiled, added);
    }
    return rewriteVmRuntime(
      compiled,
      host.holderName,
      added,
      CONTEXT_HELPER_PREFIX,
      st,
      ts,
      iw,
      top,
    );
  }

  function evaluateIn(context: object, plan: EvalPlan): unknown {
    const rec = contexts.get(context);
    if (!rec) throw fault('EINVAL', 'Not a vm context');
    const global = globalFor(context);
    const { ctxEval } = ensureEvalBuiltins(context, rec);
    const key = host.holderName;
    if (plan.source.includes(key)) throw fault('ENOSYS', 'Reserved identifier in VM source');
    if (plan.hoistFns.length > 0) checkHoistFns(context, plan.hoistFns, plan.isEval);
    const hoistLexicals = plan.hoistLexicals ?? [];
    if (hoistLexicals.length > 0) {
      const seenLex = new Set<string>();
      for (const name of hoistLexicals) {
        if (seenLex.has(name) || rec.lexical.has(name)) {
          throw new SyntaxError(`Identifier '${name}' has already been declared`);
        }
        seenLex.add(name);
      }
    }
    let source = plan.source;
    if (plan.rewriteVars || plan.rewriteFns || plan.rewriteLexical) {
      source = rewriteTopDeclarations(
        source,
        parseVmScript(source),
        plan.rewriteVars,
        plan.rewriteFns,
        key,
        plan.rewriteLexical === true,
      );
    }
    const rewritten = compileAndRewrite(source, plan.declared, false, true, false, true);
    const finalSource = rewritten + plan.label;
    applyHoistVars(context, rec, plan.hoistVars, plan.hoistFns, plan.nonDeletable);
    for (const name of hoistLexicals) {
      rec.lexical.set(name, { value: undefined, isConst: false, initialized: false });
    }

    let entering = true;
    let nextEvalNative = false;
    let pendingStrictSet = false;
    let probeTypeof: string | undefined;
    const evalStack: { callee: unknown; args: unknown[] }[] = [];

    const scope: object = new Proxy(
      {},
      {
        has(_target, name) {
          if (typeof name !== 'string') return false;
          if (probeTypeof !== undefined && name !== probeTypeof) probeTypeof = undefined;
          if (name === key || name.startsWith(CONTEXT_HELPER_PREFIX)) return false;
          if (name === 'eval' && entering) return false;
          return true;
        },
        get(_target, name) {
          if (name === Symbol.unscopables) return undefined;
          if (typeof name !== 'string') return undefined;
          const isProbe = probeTypeof === name;
          probeTypeof = undefined;
          if (name === 'eval' && nextEvalNative) {
            nextEvalNative = false;
            return host.nativeEval;
          }
          // Bare `undefined` ignores sandbox shadowing in v24 (unlike globalThis.undefined).
          if (name === 'undefined') return undefined;
          const lex = rec.lexical.get(name);
          if (lex) {
            if (!lex.initialized)
              throw new ReferenceError(`Cannot access '${name}' before initialization`);
            return lex.value;
          }
          if (name in context) {
            const val: unknown = Reflect.get(context, name, global);
            return val === context ? global : val;
          }
          if (name === 'globalThis' && !rec.deletedBuiltins.has('globalThis')) return global;
          if (rec.uninitVars.has(name)) return undefined;
          if (hasBuiltin(rec, name)) return builtinValue(context, rec, name);
          if (name in Object.prototype) return Reflect.get(Object.prototype, name, global);
          if (isProbe) return undefined;
          throw refErr(name);
        },
        set(_target, name, value) {
          probeTypeof = undefined;
          const strict = pendingStrictSet;
          pendingStrictSet = false;
          if (typeof name === 'string') {
            const lex = rec.lexical.get(name);
            if (lex) {
              if (!lex.initialized)
                throw new ReferenceError(`Cannot access '${name}' before initialization`);
              if (lex.isConst) throw new TypeError('Assignment to constant variable.');
              lex.value = value;
              return true;
            }
          }
          if (strict && !resolvable(context, rec, name)) throw refErr(String(name));
          return setOnContext(context, rec, global, name, value, strict, false);
        },
        deleteProperty(_target, name) {
          probeTypeof = undefined;
          if (typeof name === 'string' && rec.lexical.has(name)) return false;
          return deleteOnContext(context, rec, name);
        },
      },
    );
    scopes.add(scope);

    try {
      return host.evaluateInScope(global, {
        scope,
        source() {
          entering = false;
          return finalSource;
        },
        df(name, fn) {
          if (typeof fn === 'function')
            Object.defineProperty(
              fn,
              'name',
              Object.assign(Object.create(null) as PropertyDescriptor, {
                configurable: true,
                value: name,
              }),
            );
          rec.uninitVars.delete(name);
          const existing = Object.getOwnPropertyDescriptor(context, name);
          if (existing && !existing.configurable) Reflect.set(context, name, fn);
          else
            Object.defineProperty(context, name, {
              value: fn,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          return undefined;
        },
        dl(name, value, isConst) {
          rec.lexical.set(name, { value, isConst, initialized: true });
          return undefined;
        },
        uv(...names) {
          for (const name of names) if (!resolvable(context, rec, name)) rec.uninitVars.add(name);
          return undefined;
        },
        tof(name, thunk) {
          probeTypeof = name;
          try {
            return thunk();
          } finally {
            probeTypeof = undefined;
          }
        },
        sr(setter) {
          return {
            get v(): unknown {
              return undefined;
            },
            set v(val: unknown) {
              pendingStrictSet = true;
              try {
                setter(val);
              } finally {
                pendingStrictSet = false;
              }
            },
          };
        },
        nm(value, name) {
          if (typeof value === 'function' && value.name === '')
            Object.defineProperty(
              value,
              'name',
              Object.assign(Object.create(null) as PropertyDescriptor, {
                configurable: true,
                value: name,
              }),
            );
          return value;
        },
        th(value) {
          if (
            value === null ||
            value === undefined ||
            value === realGlobal ||
            (isObject(value) && scopes.has(value))
          )
            return global;
          return value;
        },
        st(value) {
          return isObject(value) && scopes.has(value) ? undefined : value;
        },
        ds(callee, args) {
          evalStack.push({ callee, args });
          if (callee === ctxEval) {
            nextEvalNative = true;
            return true;
          }
          return callee === host.nativeEval;
        },
        dp(st, ts, iw, top) {
          const frame = evalStack.pop();
          const first = frame?.args[0];
          if (nextEvalNative) {
            // Local/with-bound `eval` was ctxEval so scope didn't swap in nativeEval.
            nextEvalNative = false;
            return first;
          }
          if (!rec.codeGeneration.strings) throw new EvalError(CODEGEN_MSG);
          if (typeof first !== 'string') return first;
          if (first.includes(key)) throw fault('ENOSYS', 'Reserved identifier in VM source');
          const program = parseVmScript(first);
          rejectImports(program);
          const innerStrict = st || strictBody(program.body);
          let src = first;
          let declared: ReadonlySet<string> = new Set<string>();
          let uvPrefix = '';
          if (top && !innerStrict) {
            const decls = scriptDeclarations(program);
            if (decls.nested)
              throw fault('ENOSYS', 'VM context scripts with block-level function declarations');
            declared = new Set([...decls.vars, ...decls.functions]);
            if (decls.functions.length > 0) {
              checkHoistFns(context, decls.functions, true);
              src = rewriteTopDeclarations(src, program, false, true, key);
            }
            if (decls.vars.length > 0) {
              const uniq = [...new Set(decls.vars)];
              uvPrefix = `void ${key}.uv(${uniq.map((n) => JSON.stringify(n)).join(',')});`;
            }
          } else if (/\b(?:async|await)\b/.test(first)) {
            const decls = scriptDeclarations(program);
            declared = new Set([...decls.vars, ...decls.functions]);
          }
          return uvPrefix + compileAndRewrite(src, declared, innerStrict, ts, iw, top);
        },
        dni() {
          const frame = evalStack.pop();
          const callee = frame?.callee;
          if (typeof callee !== 'function') throw new TypeError('eval is not a function');
          return Reflect.apply(callee, undefined, frame?.args ?? []);
        },
        dnp() {
          return evalStack.pop()?.args ?? [];
        },
      });
    } catch (error) {
      throw decorateVmError(
        error,
        plan.source,
        plan.filename,
        plan.lineOffset,
        plan.columnOffset,
        plan.displayErrors,
      );
    }
  }

  function evaluateContext(
    context: object,
    prepared: VmContextSource,
    displayErrors = true,
  ): unknown {
    return evaluateIn(context, {
      source: prepared.source,
      label: prepared.label,
      filename: prepared.filename,
      lineOffset: prepared.lineOffset,
      columnOffset: prepared.columnOffset,
      displayErrors,
      rewriteVars: prepared.strict && prepared.vars.length > 0,
      rewriteFns: prepared.functions.length > 0,
      rewriteLexical: prepared.lexicals.length > 0,
      hoistVars: prepared.vars,
      hoistFns: prepared.functions,
      hoistLexicals: prepared.lexicals,
      nonDeletable: true,
      isEval: false,
      declared: prepared.declared,
    });
  }

  function evaluatePreparedHere(prepared: PreparedThisSource, displayErrors = true): unknown {
    let compiled = host.compile(prepared.source);
    if (compiled !== prepared.source) {
      const added = addedDeclarations(compiled, prepared.declared);
      if (added.size > 0) compiled = localizeAddedVars(compiled, added);
    }
    for (const name of prepared.vars) {
      if (!Object.hasOwn(realGlobal, name))
        Object.defineProperty(realGlobal, name, {
          value: undefined,
          writable: true,
          enumerable: true,
          configurable: false,
        });
    }
    try {
      return host.evaluate(compiled + prepared.label);
    } catch (error) {
      throw decorateVmError(
        error,
        prepared.source,
        prepared.filename,
        prepared.lineOffset,
        prepared.columnOffset,
        displayErrors,
      );
    }
  }

  /** Run options other than undefined/no-op defaults and displayErrors are not implemented. */
  function runOptions(options: unknown): Record<string, unknown> {
    if (options === undefined) return {};
    validateObject(options, 'options');
    return options;
  }
  function rejectRunOptions(options: Record<string, unknown>): boolean {
    const proto = Object.getPrototypeOf(options);
    if (proto !== Object.prototype && proto !== null)
      throw fault('ENOSYS', 'VM options with custom prototypes are not implemented');
    let displayErrors = true;
    for (const key of Reflect.ownKeys(options)) {
      const val: unknown = Reflect.get(options, key);
      if (typeof key === 'string' && val === undefined) continue;
      if (key === 'displayErrors') {
        if (typeof val !== 'boolean')
          throw invalidType('options.displayErrors', 'of type boolean', val);
        displayErrors = val;
        continue;
      }
      if (key === 'breakOnSigint') {
        if (typeof val !== 'boolean')
          throw invalidType('options.breakOnSigint', 'of type boolean', val);
        if (val === false) continue;
        throw fault('ENOSYS', `Unsupported VM option ${String(key)}`);
      }
      if (key === 'timeout') {
        if (typeof val !== 'number') throw invalidType('options.timeout', 'of type number', val);
        if (!Number.isInteger(val) || val <= 0) {
          throw Object.assign(
            new RangeError(
              `The value of "options.timeout" is out of range. It must be an integer >= 1. Received ${String(val)}`,
            ),
            { code: 'ERR_OUT_OF_RANGE' },
          );
        }
        throw fault('ENOSYS', `Unsupported VM option ${String(key)}`);
      }
      throw fault('ENOSYS', `Unsupported VM option ${String(key)}`);
    }
    return displayErrors;
  }

  const NEW_CONTEXT = {
    name: 'contextName',
    origin: 'contextOrigin',
    codeGeneration: 'contextCodeGeneration',
  };
  const NEW_CONTEXT_KEYS = [...Object.values(NEW_CONTEXT), 'microtaskMode'];
  /** Splits runInNewContext options into context options and script options. */
  function splitNewContext(options: unknown): {
    context: Record<string, unknown>;
    script: Record<string, unknown> | string | undefined;
  } {
    if (typeof options === 'string' || options === undefined)
      return { context: {}, script: options };
    validateObject(options, 'options');
    const script: Record<string, unknown> = Object.create(Object.getPrototypeOf(options));
    for (const key of Reflect.ownKeys(options))
      if (typeof key !== 'string' || !NEW_CONTEXT_KEYS.includes(key))
        Object.defineProperty(script, key, Object.getOwnPropertyDescriptor(options, key) ?? {});
    return { context: options, script };
  }

  // Template coercion invokes ToString directly so Symbols throw TypeError like v24.
  const coerce = (code: unknown): string => (typeof code === 'string' ? code : `${code as string}`);

  interface ScriptState {
    code: string;
    snap: SnapshotScriptOptions;
    thisPrepared?: PreparedThisSource;
    context?: VmContextSource;
  }
  const scriptStates = new WeakMap<Script, ScriptState>();

  class Script {
    readonly cachedDataRejected = undefined;
    readonly sourceMapURL: string | undefined;
    constructor(code: unknown, options?: unknown) {
      const coerced = coerce(code);
      const snap = checkVmSource(coerced, options);
      scriptStates.set(this, { code: coerced, snap });
      this.sourceMapURL = extractSourceMapURL(coerced);
    }
    runInThisContext(options?: unknown): unknown {
      const state = scriptStates.get(this);
      if (!state) throw invalidType('this', 'an instance of Script', this);
      const displayErrors = rejectRunOptions(runOptions(options));
      state.thisPrepared ??= prepareVmThisSource(state.code, undefined, state.snap);
      return evaluatePreparedHere(state.thisPrepared, displayErrors);
    }
    runInContext(contextifiedObject: unknown, options?: unknown): unknown {
      const state = scriptStates.get(this);
      if (!state) throw invalidType('this', 'an instance of Script', this);
      const context = requireContext(contextifiedObject);
      const displayErrors = rejectRunOptions(runOptions(options));
      state.context ??= prepareVmContextSource(state.code, undefined, state.snap);
      return evaluateContext(context, state.context, displayErrors);
    }
    runInNewContext(contextObject?: unknown, options?: unknown): unknown {
      const { context, script } = splitNewContext(runOptions(options));
      const created = contextify(contextObject, context, NEW_CONTEXT);
      return this.runInContext(created, script);
    }
    createCachedData(): never {
      throw fault('ENOSYS', 'VM code cache data is not implemented');
    }
  }

  function compileFunction(code: unknown, params?: unknown, options?: unknown): unknown {
    if (typeof code !== 'string') throw invalidType('code', 'of type string', code);
    const names = params === undefined ? [] : params;
    if (!Array.isArray(names)) throw invalidType('params', 'an instance of Array', names);
    const list: string[] = [];
    for (let index = 0; index < names.length; index++) {
      const name: unknown = names[index];
      if (typeof name !== 'string') throw invalidType(`params[${index}]`, 'of type string', name);
      list.push(name);
    }
    const settings = options === undefined ? {} : options;
    validateObject(settings, 'options');
    const filename = settings.filename === undefined ? '' : settings.filename;
    if (typeof filename !== 'string')
      throw invalidType('options.filename', 'of type string', filename);
    if (settings.cachedData !== undefined || (settings.produceCachedData ?? false) !== false)
      throw fault('ENOSYS', 'VM code cache data is not implemented');
    const parsing = settings.parsingContext;
    if (parsing !== undefined && !(isObject(parsing) && contexts.has(parsing)))
      throw invalidType('options.parsingContext', 'an instance of Context', parsing);
    const extensions = settings.contextExtensions ?? [];
    if (!Array.isArray(extensions))
      throw invalidType('options.contextExtensions', 'an instance of Array', extensions);
    for (let index = 0; index < extensions.length; index++) {
      const extension: unknown = extensions[index];
      if (!isObject(extension))
        throw invalidType(`options.contextExtensions[${index}]`, 'of type object', extension);
    }
    if (extensions.length)
      throw fault('ENOSYS', 'VM compileFunction context extensions are not implemented');
    if (settings.importModuleDynamically !== undefined)
      throw fault('ENOSYS', 'VM dynamic import callbacks are not implemented');
    // Other keys are ignored, as Node ignores them.
    const prepared = prepareVmFunctionSource(code, list, filename, settings);
    if (parsing === undefined) {
      let compiled = host.compile(prepared.source);
      if (compiled !== prepared.source) {
        const added = addedDeclarations(compiled, prepared.declared);
        if (added.size > 0) compiled = localizeAddedVars(compiled, added);
      }
      return host.evaluate(compiled + prepared.label);
    }
    return evaluateIn(parsing, {
      source: prepared.source,
      label: prepared.label,
      rewriteVars: false,
      rewriteFns: false,
      hoistVars: [],
      hoistFns: [],
      nonDeletable: false,
      isEval: false,
      declared: prepared.declared,
    });
  }

  function createScript(code: unknown, options?: unknown): Script {
    return new Script(code, options);
  }
  function createContext(contextObject?: unknown, options?: unknown): object {
    if (contextObject !== undefined && isObject(contextObject) && contexts.has(contextObject))
      return contextObject;
    if (
      contextObject !== undefined &&
      contextObject !== DONT_CONTEXTIFY &&
      !isObject(contextObject)
    )
      throw invalidType('object', 'of type object', contextObject);
    const settings = options === undefined ? {} : options;
    validateObject(settings, 'options');
    return contextify(contextObject, settings, {
      name: 'name',
      origin: 'origin',
      codeGeneration: 'codeGeneration',
    });
  }
  function isContext(object: unknown): boolean {
    if (!isObject(object)) throw invalidType('object', 'of type object', object);
    return contexts.has(object);
  }
  function runInThisContext(code: unknown, options?: unknown): unknown {
    const opts = typeof options === 'object' && options !== null ? options : undefined;
    const displayErrors =
      opts && typeof Reflect.get(opts, 'displayErrors') === 'boolean'
        ? Boolean(Reflect.get(opts, 'displayErrors'))
        : true;
    return evaluatePreparedHere(prepareVmThisSource(coerce(code), options), displayErrors);
  }
  function runInContext(code: unknown, contextifiedObject: unknown, options?: unknown): unknown {
    const context = requireContext(contextifiedObject);
    const opts = typeof options === 'object' && options !== null ? options : undefined;
    const displayErrors =
      opts && typeof Reflect.get(opts, 'displayErrors') === 'boolean'
        ? Boolean(Reflect.get(opts, 'displayErrors'))
        : true;
    return evaluateContext(context, prepareVmContextSource(coerce(code), options), displayErrors);
  }
  function runInNewContext(code: unknown, contextObject?: unknown, options?: unknown): unknown {
    const { context, script } = splitNewContext(options);
    const created = contextify(contextObject, context, NEW_CONTEXT);
    const opts = typeof script === 'object' && script !== null ? script : undefined;
    const displayErrors =
      opts && typeof Reflect.get(opts, 'displayErrors') === 'boolean'
        ? Boolean(Reflect.get(opts, 'displayErrors'))
        : true;
    return evaluateContext(created, prepareVmContextSource(coerce(code), script), displayErrors);
  }

  return {
    Script,
    createScript,
    createContext,
    isContext,
    runInThisContext,
    runInContext,
    runInNewContext,
    compileFunction,
    constants: Object.freeze(
      Object.assign(Object.create(null), { USE_MAIN_CONTEXT_DEFAULT_LOADER, DONT_CONTEXTIFY }),
    ),
  };
}
