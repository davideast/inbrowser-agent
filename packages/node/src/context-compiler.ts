import { createLoweredMarks } from './context-lowered';
import { compileNativeAwait } from './context-native-await';
import { createScriptMaps, formatStack } from './context-stack';
import { encoder, fault } from './protocol';
import { resourceLimits } from './resource-policy';
import { setLoweredFunctionKind } from './util-inspect';

/** What compiled module bodies call; implemented by the process's async context. */
export interface ModuleRuntime {
  define(id: number, topLevelAwait: boolean): void;
  enter(id: number): void;
  leave(id: number): void;
  suspend(value: unknown): unknown;
  resume(suspension: never): unknown;
  forAwait(iterable: unknown): unknown;
  nativeAwait: Record<string, unknown>;
}

/**
 * `generated` marks eval and Function source; `module` is an ESM body's loader
 * id; `script` is the name the engine will report for this code in a stack
 * frame, with the lines the loader's own wrapper puts before it.
 */
export interface CompileOptions {
  generated?: boolean;
  module?: number;
  script?: { name: string; lineOffset: number };
  /** True for vm-context sources whose eval calls are intercepted by vm itself. */
  vmEvalHandled?: boolean;
}

/** Prefix of the global the compiled source calls; vm context scopes let it through. */
export const CONTEXT_HELPER_PREFIX = '__contextEval_';

const reflectApply = Reflect.apply;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const RE_SOURCE_LIMIT = /\b(?:async|await|eval)\b/;
const RE_SOURCE_LIMIT_GENERATED = /\b(?:async|await|eval|import)\b/;

export function describeBytes(bytes: number): string {
  const MiB = 1024 * 1024;
  if (bytes % MiB === 0) return `${bytes / MiB} MiB`;
  if (bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} bytes`;
}

/** The E2BIG a process raises for a source over `contextSourceBytes`. */
export function sourceTooLarge(limit: number, actual: number): Error {
  return fault('E2BIG', `Context compiler source exceeds ${describeBytes(limit)}`, {
    limit,
    actual,
  });
}

/** The E2BIG a process raises when compiled output passes `contextOutputBytes`. */
export function replyTooLarge(limit: number, actual: number): Error {
  return fault('E2BIG', `Compiled context source exceeds ${describeBytes(limit)}`, {
    limit,
    actual,
  });
}

/** Creates the process-owned, in-process experimental async-context compiler. */
export function createContextCompiler(modules: ModuleRuntime) {
  const { contextSourceBytes: sourceLimit, contextOutputBytes: outputLimit } =
    resourceLimits().modules;
  // Frames in scripts the loader names are reported at their original positions.
  // A guest that assigns its own Error.prepareStackTrace replaces this.
  const scripts = createScriptMaps(resourceLimits().modules.contextSourceMapBytes);
  Object.defineProperty(Error, 'prepareStackTrace', {
    configurable: true,
    writable: true,
    value: (error: unknown, sites: Parameters<typeof formatStack>[1]) =>
      formatStack(error, sites, scripts.locate),
  });
  const markedKinds = new WeakMap<object, 'AsyncFunction' | 'AsyncGeneratorFunction'>();
  setLoweredFunctionKind(
    (value) =>
      reflectApply(weakMapGet, markedKinds, [value]) as
        | 'AsyncFunction'
        | 'AsyncGeneratorFunction'
        | undefined,
  );
  const helper = CONTEXT_HELPER_PREFIX + crypto.randomUUID().replaceAll('-', '');
  const nativeEval = globalThis.eval;
  Object.defineProperty(globalThis, helper, {
    value: Object.assign(
      (callee: unknown, value: unknown) =>
        callee === nativeEval && typeof value === 'string'
          ? compile(value, 'eval', { generated: true })
          : value,
      {
        indirect: (value: unknown) =>
          typeof value === 'string'
            ? nativeEval(compile(value, 'eval', { generated: true }))
            : value,
        // Generated code has no loader-owned referrer, and the engine's own
        // import() would fetch relative to the process Worker script.
        import: () =>
          Promise.reject(
            fault('ENOSYS', 'Dynamic import inside eval or Function code is not implemented'),
          ),
        ...createLoweredMarks(helper, (fn, kind) => {
          reflectApply(weakMapSet, markedKinds, [fn, kind]);
        }),
        m: modules.enter,
        l: modules.leave,
        s: modules.suspend,
        r: modules.resume,
        f: modules.forAwait,
        ...modules.nativeAwait,
      },
    ),
  });
  function checkLimit(text: string, limit: number, isOutput: boolean) {
    if (text.length * 3 <= limit) return;
    const actual = encoder.encode(text).length;
    if (actual > limit)
      throw isOutput ? replyTooLarge(limit, actual) : sourceTooLarge(limit, actual);
  }
  function compile(source: string, _filename: string, options: CompileOptions = {}): string {
    const limitRe = options.generated ? RE_SOURCE_LIMIT_GENERATED : RE_SOURCE_LIMIT;
    if (source.length * 3 > sourceLimit && limitRe.test(source)) {
      checkLimit(source, sourceLimit, false);
    }
    const compiled = compileNativeAwait(source, helper, {
      module: options.module,
      generated: options.generated,
      skipEval: options.vmEvalHandled === true,
      trackEdits: options.script !== undefined,
    });
    if (!compiled.skipped) checkLimit(compiled.source, outputLimit, true);
    if (options.module !== undefined) modules.define(options.module, compiled.topLevelAwait);
    if (options.script) {
      scripts.register(options.script.name, {
        lineOffset: options.script.lineOffset,
        edits: compiled.edits,
      });
    }
    return compiled.source;
  }
  return Object.assign(compile, { adjust: scripts.adjust });
}
