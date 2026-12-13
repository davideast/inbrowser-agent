import { determineSpecificType, invalidArgType, nodeError } from './node-errors';

export type ImportAttributes = Record<string, string>;

export interface ModuleResolveContext {
  parentURL: string | undefined;
  importAttributes: ImportAttributes | undefined;
  conditions: string[];
}

export interface ModuleResolveResult {
  url: string;
  format?: string | null | undefined;
  importAttributes?: ImportAttributes | undefined;
  shortCircuit?: boolean | undefined;
}

export type NextResolve = (
  specifier: string,
  context?: Partial<ModuleResolveContext>,
) => ModuleResolveResult;

export type ResolveHook = (
  specifier: string,
  context: ModuleResolveContext,
  nextResolve: NextResolve,
) => ModuleResolveResult;

export interface ModuleLoadContext {
  format: string | null | undefined;
  importAttributes: ImportAttributes | undefined;
  conditions: string[];
}

export type HookSource = string | ArrayBuffer | SharedArrayBuffer | ArrayBufferView | null;

export interface ModuleLoadResult {
  format?: string | undefined;
  source?: HookSource | undefined;
  shortCircuit?: boolean | undefined;
}

export type NextLoad = (url: string, context?: Partial<ModuleLoadContext>) => ModuleLoadResult;

export type LoadHook = (
  url: string,
  context: ModuleLoadContext,
  nextLoad: NextLoad,
) => ModuleLoadResult;

export interface RegisterHooksInput {
  resolve?: ResolveHook | undefined;
  load?: LoadHook | undefined;
}

const kModuleHooksId = Symbol('kModuleHooksIdKey');

function invalidReturnPropertyValue(
  expected: string,
  name: 'resolve' | 'load',
  prop: string,
  value: unknown,
): TypeError & { code: string } {
  return nodeError(
    TypeError,
    'ERR_INVALID_RETURN_PROPERTY_VALUE',
    `Expected ${expected} to be returned for the "${prop}" from the "${name}" function but got ${determineSpecificType(value)}.`,
  );
}

function isBinarySource(
  value: unknown,
): value is ArrayBuffer | SharedArrayBuffer | ArrayBufferView {
  return (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) ||
    ArrayBuffer.isView(value)
  );
}

const TEXT_FORMATS = new Set<string | undefined>([
  undefined,
  'module',
  'commonjs',
  'json',
  'module-typescript',
  'commonjs-typescript',
  'typescript',
]);

function decodeBinarySource(
  source: ArrayBuffer | SharedArrayBuffer | ArrayBufferView,
  decoder: TextDecoder,
): string {
  if (typeof SharedArrayBuffer === 'function') {
    if (source instanceof SharedArrayBuffer) {
      return decoder.decode(new Uint8Array(source).slice());
    }
    if (ArrayBuffer.isView(source) && source.buffer instanceof SharedArrayBuffer) {
      return decoder.decode(
        new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice(),
      );
    }
  }
  if (ArrayBuffer.isView(source)) {
    return decoder.decode(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
  }
  return decoder.decode(new Uint8Array(source));
}

function validateResolve(
  _specifier: string,
  _context: ModuleResolveContext,
  result: ModuleResolveResult,
): ModuleResolveResult {
  const { url, format, importAttributes } = result;
  if (typeof url !== 'string') {
    throw invalidReturnPropertyValue('a URL string', 'resolve', 'url', url);
  }
  if (format && typeof format !== 'string') {
    throw invalidReturnPropertyValue('a string', 'resolve', 'format', format);
  }
  if (importAttributes && typeof importAttributes !== 'object') {
    throw invalidReturnPropertyValue('an object', 'resolve', 'importAttributes', importAttributes);
  }
  return Object.assign(Object.create(null) as ModuleResolveResult, {
    url,
    format,
    importAttributes,
  });
}

function validateFormat(result: ModuleLoadResult): void {
  const { format } = result;
  if (typeof format !== 'string' && format !== undefined) {
    throw invalidReturnPropertyValue('a string', 'load', 'format', format);
  }
}

function validateSourceStrict(url: string, result: ModuleLoadResult): void {
  const { source, format } = result;
  if (
    !url.startsWith('node:') &&
    typeof source !== 'string' &&
    !isBinarySource(source) &&
    format !== 'addon'
  ) {
    throw invalidReturnPropertyValue(
      'a string, an ArrayBuffer, or a TypedArray',
      'load',
      'source',
      source,
    );
  }
}

function validateLoadStrict(
  url: string,
  _context: ModuleLoadContext,
  result: ModuleLoadResult,
): ModuleLoadResult {
  validateSourceStrict(url, result);
  validateFormat(result);
  return result;
}

function validateLoadSloppy(
  url: string,
  _context: ModuleLoadContext,
  result: ModuleLoadResult,
): ModuleLoadResult {
  if (!(result.format === 'commonjs' && result.source == null)) {
    validateSourceStrict(url, result);
  }
  validateFormat(result);
  return result;
}

function buildHooks<
  TContext extends object,
  TResult extends { shortCircuit?: boolean | undefined },
>(
  hooks: ReadonlyArray<(arg0: string, context: TContext, next?: unknown) => TResult>,
  name: 'resolve' | 'load',
  defaultStep: (arg0: string, context: TContext) => TResult,
  validate: (arg0: string, context: TContext, result: TResult) => TResult,
  mergedContext: TContext,
): (arg0: string, context?: Partial<TContext>) => TResult {
  let lastRunIndex = hooks.length;

  function wrapHook(
    index: number,
    userHookOrDefault: (arg0: string, context: TContext, next?: unknown) => TResult,
    next?: (arg0: string, context?: Partial<TContext>) => TResult,
  ): (arg0: string, context?: Partial<TContext>) => TResult {
    return function nextStep(arg0: string, context?: Partial<TContext>): TResult {
      lastRunIndex = index;
      if (context && context !== mergedContext) {
        Object.assign(mergedContext, context);
      }
      const hookResult = userHookOrDefault(arg0, mergedContext, next);
      if (lastRunIndex > 0 && lastRunIndex === index && !hookResult.shortCircuit) {
        throw invalidReturnPropertyValue('true', name, 'shortCircuit', hookResult.shortCircuit);
      }
      return validate(arg0, mergedContext, hookResult);
    };
  }

  const chain: Array<(arg0: string, context?: Partial<TContext>) => TResult> = [
    wrapHook(0, defaultStep),
  ];
  for (let i = 0; i < hooks.length; ++i) {
    chain.push(wrapHook(i + 1, hooks[i], chain[i]));
  }
  return chain[chain.length - 1];
}

/** Creates an isolated per-process registry for `module.registerHooks`. */
export function createModuleHookRegistry(decoder: TextDecoder) {
  const resolveHooks: ModuleHooks[] = [];
  const loadHooks: ModuleHooks[] = [];
  let nextHookId = 0;

  class ModuleHooks {
    readonly [kModuleHooksId]: symbol;
    readonly resolve: ResolveHook | undefined;
    readonly load: LoadHook | undefined;

    constructor(resolve: ResolveHook | undefined, load: LoadHook | undefined) {
      this[kModuleHooksId] = Symbol(`module-hook-${nextHookId++}`);
      this.resolve = resolve;
      this.load = load;

      if (resolve) {
        resolveHooks.push(this);
      }
      if (load) {
        loadHooks.push(this);
      }

      Object.freeze(this);
    }

    deregister(): void {
      const id = this[kModuleHooksId];
      const resolveIndex = resolveHooks.findIndex((hook) => hook[kModuleHooksId] === id);
      if (resolveIndex !== -1) {
        resolveHooks.splice(resolveIndex, 1);
      }
      const loadIndex = loadHooks.findIndex((hook) => hook[kModuleHooksId] === id);
      if (loadIndex !== -1) {
        loadHooks.splice(loadIndex, 1);
      }
    }
  }

  function registerHooks(hooks: RegisterHooksInput): ModuleHooks {
    const { resolve, load } = hooks;
    if (resolve && typeof resolve !== 'function') {
      throw invalidArgType('hooks.resolve', 'function', resolve);
    }
    if (load && typeof load !== 'function') {
      throw invalidArgType('hooks.load', 'function', load);
    }
    return new ModuleHooks(resolve, load);
  }
  Object.defineProperty(ModuleHooks, 'name', { value: 'ModuleHooks', configurable: true });
  Object.defineProperty(registerHooks, 'name', { value: 'registerHooks', configurable: true });

  function resolveWithHooks(
    specifier: string,
    parentURL: string | undefined,
    importAttributes: ImportAttributes | undefined,
    conditions: string[],
    defaultResolve: (specifier: string, context: ModuleResolveContext) => ModuleResolveResult,
  ): ModuleResolveResult {
    const context: ModuleResolveContext = { parentURL, importAttributes, conditions };
    if (resolveHooks.length === 0) {
      return defaultResolve(specifier, context);
    }
    const fns = resolveHooks.map(
      (entry) =>
        entry.resolve as (
          arg0: string,
          ctx: ModuleResolveContext,
          next?: unknown,
        ) => ModuleResolveResult,
    );
    const runner = buildHooks(fns, 'resolve', defaultResolve, validateResolve, context);
    return runner(specifier, context);
  }

  function loadWithHooks(
    url: string,
    originalFormat: string | null | undefined,
    importAttributes: ImportAttributes | undefined,
    conditions: string[],
    defaultLoad: (url: string, context: ModuleLoadContext) => ModuleLoadResult,
    mode: 'strict' | 'sloppy',
  ): ModuleLoadResult {
    const context: ModuleLoadContext = { format: originalFormat, importAttributes, conditions };
    if (loadHooks.length === 0) {
      const bare = defaultLoad(url, context);
      if (isBinarySource(bare.source) && TEXT_FORMATS.has(bare.format)) {
        return { ...bare, source: decodeBinarySource(bare.source, decoder) };
      }
      return bare;
    }
    const fns = loadHooks.map(
      (entry) =>
        entry.load as (arg0: string, ctx: ModuleLoadContext, next?: unknown) => ModuleLoadResult,
    );
    const validate = mode === 'strict' ? validateLoadStrict : validateLoadSloppy;
    const runner = buildHooks(fns, 'load', defaultLoad, validate, context);
    const result = runner(url, context);
    if (isBinarySource(result.source) && TEXT_FORMATS.has(result.format)) {
      return {
        ...result,
        source: decodeBinarySource(result.source, decoder),
      };
    }
    return result;
  }

  return {
    registerHooks,
    resolveWithHooks,
    loadWithHooks,
    hasResolveHooks: () => resolveHooks.length > 0,
    hasLoadHooks: () => loadHooks.length > 0,
  };
}
