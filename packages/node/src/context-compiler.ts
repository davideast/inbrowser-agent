import { parse } from 'es-module-lexer/js';
import {
  BENCH_ESBUILD_BYTES_IN,
  BENCH_ESBUILD_BYTES_OUT,
  BENCH_ESBUILD_SOURCES,
  BENCH_ESBUILD_WORKERS_STARTED,
  BENCH_MARK_LOWERED,
  BENCH_PREPARE_CONTEXT_SOURCE,
  BENCH_PREPARE_MODULE_SOURCE,
  recordBenchCounter,
} from './bench-counters';
import {
  HEADER_BYTES,
  REPLY_OK,
  REPLY_TOO_LARGE,
  createReplyBuffer,
  replyTooLarge,
  sourceTooLarge,
} from './context-compiler-buffer';
import { CONTEXT_ESBUILD_WASM_VERSION } from './context-esbuild-version';
import { createLoweredMarks, markLowered } from './context-lowered';
import { compileNativeAwait } from './context-native-await';
import { prepareContextSource, prepareModuleSource } from './context-source';
import { type ScriptOrigin, createScriptMaps, formatStack } from './context-stack';
import { decoder, encoder, fault } from './protocol';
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
  nativeAwait?: Record<string, unknown>;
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

const HostWorker = globalThis.Worker;
const reflectApply = Reflect.apply;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const RE_SOURCE_LIMIT = /\b(?:async|await|eval)\b/;
const RE_SOURCE_LIMIT_GENERATED = /\b(?:async|await|eval|import)\b/;

function createNativeAwaitCompiler(modules: ModuleRuntime) {
  const { contextSourceBytes: sourceLimit, contextOutputBytes: outputLimit } =
    resourceLimits().modules;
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
      // Pass empty text so a guest file's own inline sourceMappingURL is never
      // misread as a compiler-generated map; `edits` maps positions directly.
      scripts.register(options.script.name, '', {
        lineOffset: options.script.lineOffset,
        firstLineShift: 0,
        edits: compiled.edits,
      });
    }
    return compiled.source;
  }
  return Object.assign(compile, { adjust: scripts.adjust });
}

/** A process owns its compiler Worker. A timed-out channel is never reused. */
export async function createContextCompiler(modules: ModuleRuntime, wasmURL?: string) {
  if (typeof __INBROWSER_NATIVE_AWAIT__ !== 'undefined' && __INBROWSER_NATIVE_AWAIT__)
    return createNativeAwaitCompiler(modules);
  const worker = new HostWorker(new URL('context-compiler-worker.js', import.meta.url), {
    type: 'module',
  });
  if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
    recordBenchCounter(BENCH_ESBUILD_WORKERS_STARTED);
  }
  let failed = false;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      failed = true;
      worker.terminate();
      reject(
        fault(
          'ETIMEDOUT',
          `Context compiler initialization timed out; ensure contextCompilerWasmURL serves ` +
            `esbuild-wasm@${CONTEXT_ESBUILD_WASM_VERSION} (CONTEXT_ESBUILD_WASM_VERSION) ` +
            'with CORS/COEP-compatible headers and application/wasm or octet-stream content type',
        ),
      );
    }, resourceLimits().timers.contextCompilerMs);
    worker.onmessage = (event) => {
      clearTimeout(timer);
      worker.onmessage = null;
      if (event.data === 'ready') resolve();
      else {
        failed = true;
        worker.terminate();
        reject(fault('EIO', String(event.data)));
      }
    };
    worker.onerror = (event) => {
      // Prevent the failed sub-worker event from bubbling to the process Worker's global handler.
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      clearTimeout(timer);
      failed = true;
      worker.terminate();
      reject(
        fault(
          'EIO',
          `Context compiler Worker failed before ready (requires esbuild-wasm@${CONTEXT_ESBUILD_WASM_VERSION})`,
        ),
      );
    };
    worker.postMessage({ type: 'init', wasmURL });
  });
  const { contextSourceBytes: sourceLimit, contextOutputBytes: outputLimit } =
    resourceLimits().modules;
  // Starts at 1 MiB of reply capacity; the compiler Worker grows it on demand.
  const shared = createReplyBuffer(outputLimit);
  const header = new Int32Array(shared, 0, 2);
  // Frames in scripts the loader names are reported at their original positions.
  // A guest that assigns its own Error.prepareStackTrace replaces this.
  const scripts = createScriptMaps(resourceLimits().modules.contextSourceMapBytes);
  Object.defineProperty(Error, 'prepareStackTrace', {
    configurable: true,
    writable: true,
    value: (error: unknown, sites: Parameters<typeof formatStack>[1]) =>
      formatStack(error, sites, scripts.locate),
  });
  const helper = CONTEXT_HELPER_PREFIX + crypto.randomUUID().replaceAll('-', '');
  const mark = helper + '_await';
  const marked = new RegExp(mark + ',\\s*', 'g');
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
        ...createLoweredMarks(helper),
        m: modules.enter,
        l: modules.leave,
        s: modules.suspend,
        r: modules.resume,
        f: modules.forAwait,
      },
    ),
  });
  function compile(source: string, filename: string, options: CompileOptions = {}): string {
    const compiled = transform(source, filename, options);
    if (options.script)
      scripts.register(options.script.name, compiled.source, {
        lineOffset: options.script.lineOffset,
        firstLineShift: compiled.firstLineShift,
        insertions: compiled.insertions,
      });
    return compiled.source;
  }
  function transform(
    source: string,
    filename: string,
    options: CompileOptions,
  ): { source: string } & Pick<ScriptOrigin, 'firstLineShift' | 'insertions'> {
    if (options.module !== undefined) {
      if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
        recordBenchCounter(BENCH_PREPARE_MODULE_SOURCE);
      }
      const prepared = prepareModuleSource(source, helper, mark, options.module);
      modules.define(options.module, prepared.topLevelAwait);
      const compiled = lower(prepared.source, filename, true, false);
      return {
        source: prepared.topLevelAwait
          ? compiled.source.replace(marked, 'await ')
          : compiled.source,
        firstLineShift: prepared.prologue,
        insertions: compiled.insertions,
      };
    }
    if (options.generated && /\bimport\b/.test(source)) {
      const [imports] = parse(source, filename);
      for (const item of [...imports].reverse())
        if (item.t === 2)
          source = source.slice(0, item.ss) + helper + '.import' + source.slice(item.d);
    }
    return { ...lower(source, filename, false, options.vmEvalHandled === true), firstLineShift: 0 };
  }
  function lower(
    source: string,
    filename: string,
    module: boolean,
    skipEval: boolean,
  ): { source: string } & Pick<ScriptOrigin, 'insertions'> {
    if (!/\b(?:async|await|eval)\b/.test(source)) return { source };
    checkSource(source);
    if (!skipEval) {
      if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
        recordBenchCounter(BENCH_PREPARE_CONTEXT_SOURCE);
      }
      source = prepareContextSource(source, helper, module);
    }
    if (!/\b(?:async|await)\b/.test(source)) return { source };
    checkSource(source);
    if (failed) throw fault('EPIPE', 'Context compiler is unavailable');
    if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
      recordBenchCounter(BENCH_ESBUILD_SOURCES);
      recordBenchCounter(BENCH_ESBUILD_BYTES_IN, encoder.encode(source).length);
    }
    Atomics.store(header, 0, 0);
    worker.postMessage({ source, filename, shared, sourceLimit, outputLimit });
    if (Atomics.wait(header, 0, 0, resourceLimits().timers.contextCompilerMs) === 'timed-out') {
      failed = true;
      worker.terminate();
      throw fault('ETIMEDOUT', 'Context compiler timed out');
    }
    const status = Atomics.load(header, 0);
    const length = Atomics.load(header, 1);
    if (status === REPLY_TOO_LARGE) throw replyTooLarge(outputLimit, length);
    if (length < 0 || HEADER_BYTES + length > shared.byteLength) {
      failed = true;
      worker.terminate();
      throw fault('EPROTO', 'Invalid context compiler reply');
    }
    const result = decoder.decode(new Uint8Array(shared, HEADER_BYTES, length).slice());
    if (status !== REPLY_OK) throw fault('ENOSYS', result || 'Context compilation failed');
    if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
      recordBenchCounter(BENCH_ESBUILD_BYTES_OUT, length);
      recordBenchCounter(BENCH_MARK_LOWERED);
    }
    return markLowered(result, source, helper, module);
  }
  function checkSource(source: string) {
    const actual = encoder.encode(source).length;
    if (actual > sourceLimit) throw sourceTooLarge(sourceLimit, actual);
  }
  return Object.assign(compile, { adjust: scripts.adjust });
}
