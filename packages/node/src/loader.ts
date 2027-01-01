import { Buffer } from 'buffer';
import { parse as acornParse } from 'acorn';
import { init as initCjs, initSync as initCjsSync, parse as parseCjs } from 'cjs-module-lexer';
import { parse } from 'es-module-lexer/js';
import path from 'path-browserify';
import { builtinModules, isBuiltin } from './builtin-modules';
import { getLoadedDiagnosticsChannel } from './builtins/diagnostics-channel';
import { createModuleExtras } from './builtins/module-extras';
import type { parseExecArgv } from './exec-argv';
import { fileURLToPath, pathToFileURL } from './file-url';
import {
  parseDynamicImportOptions,
  parseStaticImportAttributes,
  validateImportAttributes,
} from './import-attributes';
import { type ImportAttributes, createModuleHookRegistry } from './module-hooks';
import { invalidArgType, invalidArgValue, nodeError } from './node-errors';
import {
  type ResolvedTarget,
  importNotDefined,
  isRelativeOrAbsoluteSpecifier,
  isValidExportsField,
  isValidImportsField,
  parsePackageManifest,
  parsePackageName,
  resolvePackageExports,
  resolvePackageImports,
  stripBOM,
  tryParsePackageName,
  validateImportSpecifierName,
  wrapPackageReadError,
} from './package-resolve';
import { decoder, encoder, fault, record } from './protocol';
import { stripTypeScriptTypes } from './strip-types';
import {
  type SyncEsmExportBinding,
  type SyncEsmResult,
  buildEsmNamespaceRegistration,
  compileSyncEsm,
} from './sync-esm';
import { type ScopeHolder, createVm } from './vm-context';

// Capture before guest globals can replace eval/Function or wrap Proxy for
// util.types.isProxy tracking. Calling this alias evaluates in the dedicated
// process realm without closing over loader or caller variables.
const evaluateScript = globalThis.eval;
const NativeFunction = globalThis.Function;
const NativeProxy = globalThis.Proxy;
// vm contexts: a Function body is sloppy, so it may use `with`. The `eval`
// parameter holds the realm's intrinsic eval, which makes the call a direct
// eval inside the context scope. The holder name is unguessable and the scope
// never answers for it.
const vmHolder = '__vmScope_' + crypto.randomUUID().replaceAll('-', '');
const evaluateInVmScope = new NativeFunction(
  'eval',
  vmHolder,
  `with (${vmHolder}.scope) return eval(${vmHolder}.source());`,
) as (this: object, nativeEval: typeof evaluateScript, holder: ScopeHolder) => unknown;

import type { createFs } from './fs';
type Fs = ReturnType<typeof createFs>;

const MAX_LOADER_CACHE_ENTRIES = 4096;
const READ_ONLY_FS_OPS = new Set([
  'fs.constants',
  'fs.statSync',
  'fs.lstatSync',
  'fs.fstatSync',
  'fs.statfsSync',
  'fs.existsSync',
  'fs.accessSync',
  'fs.realpathSync',
  'fs.readlinkSync',
  'fs.readdirSync',
  'fs.readFileSync',
  'fs.readSync',
  'fs.readvSync',
  'fs.closeSync',
  'fs.opendirSync',
  'fs.lseekSync',
]);

/**
 * Fail-closed check: returns true for any `fs.*` syscall that may mutate VFS
 * metadata, directory entries, symlinks, permissions, or file contents.
 */
export function isMutatingFsSyscall(op: string, args?: readonly unknown[]): boolean {
  if (!op.startsWith('fs.')) return false;
  if (op === 'fs.readFileSync') {
    const opts = args?.[1];
    if (record(opts) && opts.flag !== undefined) {
      const f = opts.flag;
      return !(f === 0 || f === 'r' || f === 'rs' || f === 'sr');
    }
    return false;
  }
  if (READ_ONLY_FS_OPS.has(op)) return false;
  if (op === 'fs.openSync') {
    const flags = args?.[1];
    return !(
      flags === undefined ||
      flags === 0 ||
      flags === 'r' ||
      flags === 'rs' ||
      flags === 'sr'
    );
  }
  return true;
}

function stripShebang(source: string): string {
  const clean = stripBOM(source);
  return clean.startsWith('#!') ? clean.replace(/^#![^\n]*/, '') : clean;
}

/**
 * v24 unflagged module-syntax detection for typeless `.js`/extensionless/`.ts`
 * (after stripping) and eval sources: true iff source uses static ESM syntax,
 * import.meta, or top-level await that would not compile as a CJS wrapper body.
 */
export function detectModuleSyntax(source: string, filename = 'input.js'): boolean {
  const body = stripShebang(source);
  if (!/\b(?:import|export|await)\b/.test(body)) return false;
  let maybeEsm = false;
  let needModuleFallback = false;
  try {
    const [imports, exports, , hasModuleSyntax] = parse(body, filename);
    if (
      hasModuleSyntax ||
      exports.length > 0 ||
      imports.some((item) => item.d === -1 || item.d === -2)
    ) {
      maybeEsm = true;
    } else if (!/\bawait\b/.test(body)) {
      return false;
    } else {
      needModuleFallback = true;
    }
  } catch {
    needModuleFallback = true;
  }
  try {
    new NativeFunction('exports', 'require', 'module', '__filename', '__dirname', body);
    return false;
  } catch {
    if (maybeEsm) return true;
  }
  if (!needModuleFallback) return false;
  try {
    acornParse(body, { ecmaVersion: 'latest', sourceType: 'module' });
    return true;
  } catch {
    return false;
  }
}

const KNOWN_IMPORT_FORMATS = new Set([
  'builtin',
  'module',
  'commonjs',
  'json',
  'addon',
  'module-typescript',
  'commonjs-typescript',
  'typescript',
]);

function unknownBuiltin(spec: string): Error {
  return nodeError(Error, 'ERR_UNKNOWN_BUILTIN_MODULE', `No such built-in module: ${spec}`);
}

function unsupportedBuiltin(spec: string): Error {
  return fault('ENOSYS', `Unsupported builtin ${spec}`);
}

function unknownExtension(filename: string): Error {
  return nodeError(
    TypeError,
    'ERR_UNKNOWN_FILE_EXTENSION',
    `Unknown file extension "${path.extname(filename)}" for ${filename}`,
  );
}

function unknownFormat(format: unknown, url: string): Error {
  return nodeError(
    RangeError,
    'ERR_UNKNOWN_MODULE_FORMAT',
    `Unknown module format: ${String(format)} for URL ${url}`,
  );
}

function requireAsyncError(): Error {
  return nodeError(
    Error,
    'ERR_REQUIRE_ASYNC_MODULE',
    'require() cannot be used on an ESM graph with top-level await. Use import() instead.',
  );
}

function requireCycleError(filename: string, parent?: string): Error {
  const from = parent ? ` (from ${parent})` : '';
  return nodeError(
    Error,
    'ERR_REQUIRE_CYCLE_MODULE',
    `Cannot require() ES Module ${filename} in a cycle.${from}`,
  );
}

function requireCycleCjsError(specifier: string, parent?: string): Error {
  const from = parent ? ` (from ${parent})` : '';
  return nodeError(
    Error,
    'ERR_REQUIRE_CYCLE_MODULE',
    `Cannot import CommonJS Module ${specifier} in a cycle.${from}`,
  );
}

function rewriteEsmRequireError(error: unknown): void {
  if (error instanceof ReferenceError && error.message === 'require is not defined') {
    error.message = 'require is not defined in ES module scope, you can use import instead';
  }
}

/**
 * Builds a ModuleNamespace-shaped object backed by live getters using the
 * unwrapped realm Proxy so `util.types.isProxy` stays false while
 * `getOwnPropertyDescriptor`, `isSealed`, `isFrozen`, `isModuleNamespaceObject`,
 * `Reflect.set`, and `Reflect.defineProperty` match ECMA-262 / Node v24.23.0.
 */
function createModuleNamespace(
  sortedNames: readonly string[],
  getters: ReadonlyMap<string, () => unknown>,
): Record<string, unknown> {
  const target = Object.create(null) as Record<string, unknown>;
  for (const name of sortedNames) {
    Object.defineProperty(target, name, {
      value: undefined,
      writable: true,
      enumerable: true,
      configurable: false,
    });
  }
  Object.defineProperty(target, Symbol.toStringTag, {
    value: 'Module',
    writable: false,
    enumerable: false,
    configurable: false,
  });
  Object.preventExtensions(target);
  return new NativeProxy(target, {
    get(t, prop) {
      if (typeof prop === 'string') {
        const getter = getters.get(prop);
        return getter ? getter() : undefined;
      }
      return Reflect.get(t, prop);
    },
    getOwnPropertyDescriptor(t, prop) {
      if (typeof prop === 'string') {
        const getter = getters.get(prop);
        if (!getter) return undefined;
        return { value: getter(), writable: true, enumerable: true, configurable: false };
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
    set() {
      return false;
    },
    defineProperty(t, prop, desc) {
      if (typeof prop === 'symbol') return Reflect.defineProperty(t, prop, desc);
      const getter = getters.get(prop);
      if (!getter) return false;
      const current = getter();
      if (
        desc.configurable === true ||
        desc.enumerable === false ||
        desc.writable === false ||
        'get' in desc ||
        'set' in desc
      ) {
        return false;
      }
      if ('value' in desc && !Object.is(desc.value, current)) return false;
      return true;
    },
  });
}

function moduleNotFound(id: string): Error {
  return Object.assign(new Error(`Cannot find module '${id}'`), {
    code: 'MODULE_NOT_FOUND',
    requireStack: [] as string[],
  });
}

function normalizeConditions(value: unknown, fallback: string[]): Set<string> {
  if (!Array.isArray(value)) return new Set(fallback);
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') throw invalidArgType('context.conditions', 'string[]', value);
    out.add(item);
  }
  return out;
}

export function createLoader(
  fs: Fs,
  builtins: Record<string, unknown>,
  globals: Record<string, unknown>,
  transport: {
    compileContext?: ((
      source: string,
      filename: string,
      options?: {
        generated?: boolean;
        module?: number;
        script?: { name: string; lineOffset: number };
        vmEvalHandled?: boolean;
      },
    ) => string) & {
      adjust?: (
        name: string,
        before: string,
        edits: readonly { start: number; end: number; text: string }[],
      ) => void;
    };
    /** Experimental async context: frames for ESM graph evaluation. */
    moduleContext?: {
      open(evaluation: number): void;
      begin(evaluation: number): void;
      close(evaluation: number): void;
      link(id: number, imports: number[]): void;
    };
    base: string;
    cwd?: () => string;
    /** Monotonic counter bumped on any VFS mutation. */
    getFsVersion?: () => number | bigint;
    /** Schedules an unretained reset so async host/sibling writes become visible when no kernel epoch is present. */
    scheduleCacheReset?: (reset: () => void) => void;
    /** Brackets loader-initiated fs queries so direct guest fs calls invalidate the cache. */
    onFsQuery?: (active: boolean) => void;
    /** Returns the unmocked builtin backing `node:<bare>` for facade shape when mocked early. */
    getOriginalBuiltin?: (bare: string) => unknown;
    publish: (modules: [string, string][]) => Promise<void>;
    unpublish?: (paths: string[]) => void;
    retain: () => () => void;
  },
  startup: ReturnType<typeof parseExecArgv>,
) {
  const cache: Record<string, Module> = Object.create(null);
  const loadingCjs = new Set<string>();
  const hookedBuiltinCache = new Map<string, Module>();
  const loadingHookedBuiltinEsm = new Set<string>();
  const hooks = createModuleHookRegistry(decoder);
  const preloadedCjs = new Map<string, string>();
  const moduleFormats = new Map<string, string>();
  interface ModuleMockEntry {
    cache: boolean;
    loadCjs: (format: string) => unknown;
    getEsm: (format: string) => {
      identity: string;
      keys: string[];
      cjsLike: boolean;
      load: () => unknown;
    };
  }
  interface PendingMockEsm {
    format: string;
    keys: string[];
    cjsLike: boolean;
    load: () => unknown;
  }
  const activeMocks = new Map<string, ModuleMockEntry>();
  const pendingMockEsm = new Map<string, PendingMockEsm>();
  const mockLoaders = new Map<string, () => unknown>();
  const hasUrlScheme = (value: string) => /^[a-zA-Z][\w+.-]*:/.test(value);
  const isTypeScriptFile = (filename: string) =>
    filename.endsWith('.ts') || filename.endsWith('.mts') || filename.endsWith('.cts');
  const stripTsSource = (raw: string, filename?: string) => {
    if (filename?.startsWith('/') && filename.includes('/node_modules/')) {
      throw Object.assign(
        new Error(
          `Stripping types is currently unsupported for files under node_modules, for "${filename}"`,
        ),
        { code: 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING' },
      );
    }
    return stripTypeScriptTypes(stripBOM(raw), { mode: 'strip' });
  };
  const emitJsonModule = (raw: string, identity: string, url: string) =>
    `export default JSON.parse(${JSON.stringify(JSON.stringify(JSON.parse(stripBOM(raw))))});\n${facadeSelfReg(identity, url)}`;
  const toParentURL = (parent: string) =>
    hasUrlScheme(parent) ? parent : pathToFileURL(parent).href;
  const cjsConditions = () => ['node', 'require', 'module-sync', ...startup.conditions];
  const esmConditions = () => ['node', 'import', 'module-sync', ...startup.conditions];
  const onFsQuery = transport.onFsQuery;
  const withFsQuery = <T>(fn: () => T): T => {
    if (!onFsQuery) return fn();
    onFsQuery(true);
    try {
      return fn();
    } finally {
      onFsQuery(false);
    }
  };
  const getCwd = (): string =>
    transport.cwd ? transport.cwd() : withFsQuery(() => String(fs.realpathSync('.')));
  const readUtf8 = (filename: string): string =>
    withFsQuery(() => String(fs.readFileSync(filename, 'utf8')));

  type StatKind = 'file' | 'dir' | 'other' | 'missing';
  const statCache = new Map<string, StatKind>();
  const manifestCache = new Map<string, Record<string, unknown>>();
  const realpathCache = new Map<string, string>();
  const relativeResolveCache = new Map<string, string>();
  const getFsVersion = transport.getFsVersion;
  const scheduleCacheReset = transport.scheduleCacheReset;
  let cachedFsVersion: number | bigint = getFsVersion ? getFsVersion() : 0;
  let cacheDirty = false;
  let resetScheduled = false;
  let walkDepth = 0;

  function invalidateFsCache(): void {
    if (!cacheDirty) return;
    statCache.clear();
    manifestCache.clear();
    realpathCache.clear();
    relativeResolveCache.clear();
    cacheDirty = false;
  }

  function isUninitializedEpoch(version: number | bigint): boolean {
    return typeof version === 'bigint' && version === 0n;
  }

  function syncFsCache(): number | bigint {
    if (!getFsVersion) return 0;
    const version = getFsVersion();
    if (isUninitializedEpoch(version)) {
      invalidateFsCache();
      return 0n;
    }
    if (version !== cachedFsVersion) {
      cachedFsVersion = version;
      invalidateFsCache();
    }
    return version;
  }

  function markCachePopulated(): void {
    cacheDirty = true;
    if (getFsVersion && !resetScheduled && scheduleCacheReset) {
      resetScheduled = true;
      scheduleCacheReset(() => {
        resetScheduled = false;
        invalidateFsCache();
      });
    }
  }

  function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
    if (map.size >= MAX_LOADER_CACHE_ENTRIES) map.clear();
    map.set(key, value);
    markCachePopulated();
  }

  function isCacheablePath(name: string): boolean {
    return path.isAbsolute(name) && (getFsVersion !== undefined || walkDepth > 0);
  }

  function statKind(name: string): StatKind {
    const cacheable = isCacheablePath(name);
    let versionBefore: number | bigint = 0;
    if (cacheable) {
      versionBefore = syncFsCache();
      if (!isUninitializedEpoch(versionBefore)) {
        const hit = statCache.get(name);
        if (hit !== undefined) return hit;
      }
    }
    try {
      const stat = withFsQuery(() => fs.statSync(name, { throwIfNoEntry: false }));
      let kind: StatKind = 'other';
      if (stat === undefined) kind = 'missing';
      else if (record(stat) && typeof stat.isFile === 'function' && stat.isFile()) kind = 'file';
      else if (!record(stat) || typeof stat.isDirectory !== 'function' || stat.isDirectory())
        kind = 'dir';
      if (
        cacheable &&
        !isUninitializedEpoch(versionBefore) &&
        (!getFsVersion || getFsVersion() === versionBefore)
      )
        setBounded(statCache, name, kind);
      return kind;
    } catch (error) {
      if (record(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        if (
          cacheable &&
          !isUninitializedEpoch(versionBefore) &&
          (!getFsVersion || getFsVersion() === versionBefore)
        )
          setBounded(statCache, name, 'missing');
        return 'missing';
      }
      throw error;
    }
  }

  const isFile = (name: string) => statKind(name) === 'file';
  const isDir = (name: string) => statKind(name) === 'dir';
  const isDirSafe = (name: string): boolean => {
    try {
      return statKind(name) === 'dir';
    } catch (error) {
      if (record(error) && (error.code === 'EACCES' || error.code === 'EPERM')) return false;
      throw error;
    }
  };

  const readManifest = (manifest: string): Record<string, unknown> => {
    const cacheable = isCacheablePath(manifest);
    let versionBefore: number | bigint = 0;
    if (cacheable) {
      versionBefore = syncFsCache();
      if (!isUninitializedEpoch(versionBefore)) {
        const hit = manifestCache.get(manifest);
        if (hit !== undefined) return hit;
      }
    }
    let raw: string;
    try {
      raw = readUtf8(manifest);
    } catch (error) {
      throw wrapPackageReadError(manifest, error);
    }
    const pkg = parsePackageManifest(manifest, raw);
    if (
      cacheable &&
      !isUninitializedEpoch(versionBefore) &&
      (!getFsVersion || getFsVersion() === versionBefore)
    )
      setBounded(manifestCache, manifest, pkg);
    return pkg;
  };

  /** Probes a manifest path: returns parsed object, undefined if missing, or throws invalid config on read/parse/access errors. */
  const probeManifest = (manifest: string): Record<string, unknown> | undefined => {
    let kind: StatKind;
    try {
      kind = statKind(manifest);
    } catch (error) {
      throw wrapPackageReadError(manifest, error);
    }
    if (kind !== 'file') return undefined;
    return readManifest(manifest);
  };

  const cachedRealpath = (target: string): string => {
    const cacheable = isCacheablePath(target);
    let versionBefore: number | bigint = 0;
    if (cacheable) {
      versionBefore = syncFsCache();
      if (!isUninitializedEpoch(versionBefore)) {
        const hit = realpathCache.get(target);
        if (hit !== undefined) return hit;
      }
    }
    const real = withFsQuery(() => String(fs.realpathSync(target)));
    if (
      cacheable &&
      !isUninitializedEpoch(versionBefore) &&
      (!getFsVersion || getFsVersion() === versionBefore)
    )
      setBounded(realpathCache, target, real);
    return real;
  };

  function inWalk<T>(fn: () => T): T {
    if (getFsVersion) return fn();
    walkDepth++;
    try {
      return fn();
    } finally {
      walkDepth--;
      if (walkDepth === 0) invalidateFsCache();
    }
  }

  function findScopeManifest(
    filename: string,
  ): { dir: string; manifest: string; pkg: Record<string, unknown> } | undefined {
    const abs = path.isAbsolute(filename) ? filename : path.resolve(getCwd(), filename);
    let dir = path.dirname(abs);
    for (;;) {
      if (path.basename(dir) === 'node_modules') return undefined;
      const manifest = path.join(dir, 'package.json');
      const pkg = probeManifest(manifest);
      if (pkg) return { dir, manifest, pkg };
      const next = path.dirname(dir);
      if (next === dir) return undefined;
      dir = next;
    }
  }

  function tryExtensions(candidate: string, mode: 'require' | 'import'): string | undefined {
    const suffixes = mode === 'require' ? Object.keys(extensions) : ['.js', '.json', '.node'];
    for (const ext of suffixes) {
      const p = candidate + ext;
      if (isFile(p)) return p;
    }
    return undefined;
  }
  function file(candidate: string, mode: 'require' | 'import'): string | undefined {
    if (isFile(candidate)) return candidate;
    return tryExtensions(candidate, mode);
  }
  function directory(
    candidate: string,
    mode: 'require' | 'import',
    knownPkg?: Record<string, unknown>,
  ): string | undefined {
    const pkg = knownPkg ?? probeManifest(path.join(candidate, 'package.json'));
    if (pkg && typeof pkg.main === 'string' && pkg.main.length > 0) {
      const main = path.resolve(candidate, pkg.main);
      const found =
        file(main, mode) ??
        tryExtensions(path.join(main, 'index'), mode) ??
        tryExtensions(path.join(candidate, 'index'), mode);
      if (found) return found;
      if (mode === 'require') {
        throw Object.assign(
          new Error(
            `Cannot find module '${main}'. Please verify that the package.json has a valid "main" entry`,
          ),
          { code: 'MODULE_NOT_FOUND', requireStack: [] as string[] },
        );
      }
      return undefined;
    }
    return tryExtensions(path.join(candidate, 'index'), mode);
  }
  function esmFile(candidate: string): string | undefined {
    const kind = statKind(candidate);
    if (kind === 'file') return candidate;
    if (kind === 'dir' || kind === 'other')
      throw nodeError(
        Error,
        'ERR_UNSUPPORTED_DIR_IMPORT',
        `Directory import '${candidate}' is not supported resolving ES modules`,
      );
    return undefined;
  }

  function checkBuiltinSpecifier(id: string, bareOnly = false): string | undefined {
    if (id.startsWith('node:')) {
      if (bareOnly) return undefined;
      if (!isBuiltin(id)) throw unknownBuiltin(id);
      const bare = id.slice(5);
      if (!Object.hasOwn(builtins, bare)) throw unsupportedBuiltin(id);
      return id;
    }
    if (isBuiltin(id) && Object.hasOwn(builtins, id)) return 'node:' + id;
    return undefined;
  }

  const fileTarget = (filename: string, search = '', hash = ''): ResolvedTarget => ({
    kind: 'file',
    filename,
    search,
    hash,
  });

  function finalizeResolvedTarget(
    target: ResolvedTarget,
    id: string,
    mode: 'require' | 'import',
    mustExist: boolean,
  ): ResolvedTarget {
    if (target.kind === 'builtin') return target;
    const fp = target.filename;
    if (mode === 'import' && !mustExist) return target;
    if (mode === 'import' ? esmFile(fp) : isFile(fp)) return target;
    if (mode === 'require') throw moduleNotFound(fp);
    throw fault('ERR_MODULE_NOT_FOUND', `Cannot find module '${fp}' for package target ${id}`);
  }

  function resolveDetailed(
    id: string,
    parent: string,
    mode: 'require' | 'import' = 'require',
    mustExist = true,
    conditions?: ReadonlySet<string>,
    lookupPaths?: readonly string[],
    bareOnly = false,
    depth = 0,
  ): ResolvedTarget {
    return inWalk(() => {
      if (depth > 32) throw fault('ELOOP', `Circular package imports resolution for '${id}'`);
      const conds = conditions ?? new Set(mode === 'require' ? cjsConditions() : esmConditions());
      const absParent = path.isAbsolute(parent) ? parent : path.resolve(getCwd(), parent);
      const resolved = resolvePath(
        id,
        absParent,
        mode,
        mustExist,
        conds,
        lookupPaths,
        bareOnly,
        depth,
      );
      if (mode === 'require' && resolved.kind === 'file') {
        return fileTarget(cachedRealpath(resolved.filename), resolved.search, resolved.hash);
      }
      return resolved;
    });
  }

  function resolve(
    id: string,
    parent: string,
    mode: 'require' | 'import' = 'require',
    mustExist = true,
    conditions?: ReadonlySet<string>,
    lookupPaths?: readonly string[],
    bareOnly = false,
    depth = 0,
  ): string {
    const target = resolveDetailed(
      id,
      parent,
      mode,
      mustExist,
      conditions,
      lookupPaths,
      bareOnly,
      depth,
    );
    return target.kind === 'builtin' ? target.id : target.filename;
  }

  function resolveBarePackage(
    id: string,
    parent: string,
    mode: 'require' | 'import',
    mustExist: boolean,
    conditions: ReadonlySet<string>,
    lookupPaths?: readonly string[],
  ): ResolvedTarget {
    const parsed = mode === 'import' ? parsePackageName(id, parent) : tryParsePackageName(id);
    if (parsed) {
      const scope = findScopeManifest(parent);
      if (
        scope &&
        scope.pkg.name === parsed.packageName &&
        isValidExportsField(scope.pkg.exports)
      ) {
        const target = resolvePackageExports(
          scope.manifest,
          parsed.packageSubpath,
          scope.pkg.exports,
          parent,
          conditions,
        );
        return finalizeResolvedTarget(target, id, mode, mustExist);
      }
    }

    if (mode === 'import' && parsed) {
      let dir = path.dirname(parent);
      for (;;) {
        if (path.basename(dir) !== 'node_modules') {
          const nm = path.join(dir, 'node_modules');
          if (isDirSafe(nm)) {
            const pkgRoot = path.join(nm, parsed.packageName);
            if (isDirSafe(pkgRoot)) {
              const manifest = path.join(pkgRoot, 'package.json');
              const pkg = probeManifest(manifest);
              if (pkg && isValidExportsField(pkg.exports)) {
                const target = resolvePackageExports(
                  manifest,
                  parsed.packageSubpath,
                  pkg.exports,
                  parent,
                  conditions,
                );
                return finalizeResolvedTarget(target, id, mode, mustExist);
              }
              if (parsed.packageSubpath === '.') {
                const found = directory(pkgRoot, 'import', pkg ?? {});
                if (found) return fileTarget(found);
                throw fault(
                  'ERR_MODULE_NOT_FOUND',
                  `Cannot find package '${parsed.packageName}' imported from ${parent}`,
                );
              }
              const subUrl = new URL(parsed.packageSubpath, pathToFileURL(manifest));
              if (/%2f|%5c/i.test(subUrl.pathname)) {
                throw fault(
                  'ERR_INVALID_MODULE_SPECIFIER',
                  'Module URL must not contain encoded path separators',
                );
              }
              const candidate = fileURLToPath(subUrl);
              if (!mustExist || esmFile(candidate)) {
                return fileTarget(candidate, subUrl.search, subUrl.hash);
              }
              throw fault(
                'ERR_MODULE_NOT_FOUND',
                `Cannot find module '${candidate}' imported from ${parent}`,
              );
            }
          }
        }
        const next = path.dirname(dir);
        if (next === dir) break;
        dir = next;
      }
      throw fault(
        'ERR_MODULE_NOT_FOUND',
        `Cannot find package '${parsed.packageName}' imported from ${parent}`,
      );
    }

    // CJS bare lookup.
    const trailingDir = id.endsWith('/') || /(?:^|\/)\.\.?$/.test(id);
    const searchDirs = lookupPaths ?? [
      ...Module._nodeModulePaths(path.dirname(parent)),
      ...currentGlobalPaths(),
    ];
    for (const rawBase of searchDirs) {
      const baseDir = path.isAbsolute(rawBase)
        ? path.resolve(rawBase)
        : path.resolve(getCwd(), rawBase);
      if (!isDirSafe(baseDir)) continue;
      if (parsed) {
        const pkgRoot = path.join(baseDir, parsed.packageName);
        const manifest = path.join(pkgRoot, 'package.json');
        let pkgIsDir: boolean;
        try {
          pkgIsDir = isDir(pkgRoot);
        } catch (error) {
          if (record(error) && (error.code === 'EACCES' || error.code === 'EPERM')) {
            throw wrapPackageReadError(manifest, error);
          }
          throw error;
        }
        if (pkgIsDir) {
          const pkg = probeManifest(manifest);
          if (pkg && isValidExportsField(pkg.exports)) {
            const target = resolvePackageExports(
              manifest,
              parsed.packageSubpath,
              pkg.exports,
              parent,
              conditions,
            );
            return finalizeResolvedTarget(target, id, mode, mustExist);
          }
        }
      }
      const candidate = path.resolve(baseDir, id);
      const found = trailingDir
        ? directory(candidate, 'require')
        : (file(candidate, 'require') ?? directory(candidate, 'require'));
      if (found) return fileTarget(found);
    }
    throw moduleNotFound(id);
  }

  function resolvePath(
    id: string,
    parent: string,
    mode: 'require' | 'import',
    mustExist: boolean,
    conditions: ReadonlySet<string>,
    lookupPaths: readonly string[] | undefined,
    bareOnly: boolean,
    depth: number,
  ): ResolvedTarget {
    if (id === '') {
      if (mode === 'require') throw moduleNotFound(id);
      throw fault('ERR_MODULE_NOT_FOUND', `Cannot find module '${id}' imported from ${parent}`);
    }
    const builtinHit = checkBuiltinSpecifier(id, bareOnly);
    if (builtinHit) return { kind: 'builtin', id: builtinHit };
    if (!bareOnly && id.startsWith('#')) {
      if (mode === 'import') validateImportSpecifierName(id, parent);
      const scope = findScopeManifest(parent);
      const imports =
        scope && isValidImportsField(scope.pkg.imports) ? scope.pkg.imports : undefined;
      if (!scope || !imports) {
        if (mode === 'require') throw moduleNotFound(id);
        throw importNotDefined(id, scope?.manifest, parent);
      }
      if (mode === 'require') validateImportSpecifierName(id, parent);
      const target = resolvePackageImports(
        scope.manifest,
        id,
        imports,
        parent,
        conditions,
        (spec, mf) => {
          let r: ResolvedTarget;
          try {
            // Node routes external #imports targets through ESM packageResolve in both modes.
            r = resolveDetailed(
              spec,
              mf,
              'import',
              mode === 'import' && mustExist,
              conditions,
              undefined,
              true,
              depth + 1,
            );
          } catch (err) {
            if (mode === 'require' && record(err) && err.code === 'ERR_MODULE_NOT_FOUND') {
              throw moduleNotFound(id);
            }
            throw err;
          }
          if (r.kind === 'builtin' && mode === 'require') {
            throw Object.assign(new TypeError('The URL must be of scheme file'), {
              code: 'ERR_INVALID_URL_SCHEME',
            });
          }
          return r;
        },
      );
      return finalizeResolvedTarget(target, id, mode, mustExist);
    }
    if (!bareOnly && isRelativeOrAbsoluteSpecifier(id)) {
      const candidate = path.resolve(path.dirname(parent), id);
      if (mode === 'import') {
        const found = esmFile(candidate);
        if (found) return fileTarget(found);
      } else {
        const trailingDir = id.endsWith('/') || /(?:^|\/)\.\.?$/.test(id);
        const found = trailingDir
          ? directory(candidate, 'require')
          : (file(candidate, 'require') ?? directory(candidate, 'require'));
        if (found) return fileTarget(found);
      }
      if (mode === 'require') throw moduleNotFound(id);
      throw fault('ERR_MODULE_NOT_FOUND', `Cannot find module '${id}' imported from ${parent}`);
    }
    return resolveBarePackage(id, parent, mode, mustExist, conditions, lookupPaths);
  }

  function packageType(filename: string): 'module' | 'commonjs' | undefined {
    return inWalk(() => {
      const scope = findScopeManifest(filename);
      const t = scope?.pkg.type;
      return t === 'module' || t === 'commonjs' ? t : undefined;
    });
  }

  /** null = ambiguous (needs syntax detection at load); undefined = unknown extension for ESM. */
  function staticImportFormat(filename: string): string | null | undefined {
    if (filename.startsWith('node:')) return 'builtin';
    const ext = path.extname(filename);
    if (ext === '.mjs') return 'module';
    if (ext === '.mts') return 'module-typescript';
    if (ext === '.cjs') return 'commonjs';
    if (ext === '.cts') return 'commonjs-typescript';
    if (ext === '.json') return 'json';
    if (ext === '.node') return 'addon';
    if (ext === '.ts') {
      const t = packageType(filename);
      if (t === 'module') return 'module-typescript';
      if (t === 'commonjs') return 'commonjs-typescript';
      return null;
    }
    if (ext === '.js' || ext === '') {
      return packageType(filename) ?? null;
    }
    return undefined;
  }

  function isStaticEsm(filename: string): boolean {
    const fmt = staticImportFormat(filename);
    return fmt === 'module' || fmt === 'module-typescript';
  }

  function resolveAmbiguousFormat(
    filename: string,
    raw: string,
    forceTs = false,
  ): { format: string; stripped?: string } {
    if (forceTs || filename.endsWith('.ts')) {
      const stripped = stripTsSource(raw, filename);
      return {
        format: detectModuleSyntax(stripped, filename)
          ? 'module-typescript'
          : 'commonjs-typescript',
        stripped,
      };
    }
    return { format: detectModuleSyntax(raw, filename) ? 'module' : 'commonjs' };
  }

  function inferMockFileFormat(filename: string): string {
    const fmt = staticImportFormat(filename);
    if (typeof fmt === 'string') return fmt;
    if (fmt === null) {
      try {
        return resolveAmbiguousFormat(filename, readUtf8(filename)).format;
      } catch {
        // Fall through to default CommonJS format when unreadable.
      }
    }
    return filename.endsWith('.ts') ? 'commonjs-typescript' : 'commonjs';
  }

  function cjsLoadContextFormat(filename: string): string | undefined {
    if (filename.endsWith('.json')) return 'json';
    if (filename.endsWith('.node')) return 'addon';
    if (filename.endsWith('.cjs')) return 'commonjs';
    if (filename.endsWith('.mjs')) return 'module';
    if (filename.endsWith('.cts')) return 'commonjs-typescript';
    if (filename.endsWith('.mts')) return 'module-typescript';
    if (filename.endsWith('.ts')) {
      const t = packageType(filename);
      if (t === 'module') return 'module-typescript';
      if (t === 'commonjs') return 'commonjs-typescript';
      return 'typescript';
    }
    if (filename.endsWith('.js')) return packageType(filename);
    return undefined;
  }

  function defaultResolveImport(
    id: string,
    parent: string | undefined,
    mustExist = true,
    conditions?: ReadonlySet<string>,
  ): string {
    return inWalk(() => {
      if (id.startsWith('node:')) {
        if (!mustExist) return id;
        return checkBuiltinSpecifier(id) ?? id;
      }
      if (
        !isRelativeOrAbsoluteSpecifier(id) &&
        !hasUrlScheme(id) &&
        isBuiltin(id) &&
        Object.hasOwn(builtins, id)
      ) {
        return 'node:' + id;
      }
      const cwd = getCwd();
      const parentURL = parent
        ? toParentURL(parent)
        : pathToFileURL(cwd.endsWith('/') ? cwd : cwd + '/').href;
      const isRel = isRelativeOrAbsoluteSpecifier(id);
      const direct = isRel || hasUrlScheme(id);
      let url: URL;
      if (direct) url = new URL(id, parentURL);
      else {
        const basePath = fileURLToPath(parentURL);
        const resolveParent = basePath.endsWith('/') ? `${basePath}__resolve__.mjs` : basePath;
        const resolved = resolveDetailed(id, resolveParent, 'import', mustExist, conditions);
        if (resolved.kind === 'builtin') return resolved.id;
        url = pathToFileURL(resolved.filename);
        url.search = resolved.search;
        url.hash = resolved.hash;
      }
      if (url.protocol !== 'file:')
        throw fault('ENOSYS', `Unsupported ESM URL scheme: ${url.protocol}`);
      if (/%2f|%5c/i.test(url.pathname))
        throw fault(
          'ERR_INVALID_MODULE_SPECIFIER',
          'Module URL must not contain encoded path separators',
        );
      const filename = fileURLToPath(url);
      if (mustExist && !esmFile(filename))
        throw fault('ERR_MODULE_NOT_FOUND', `Cannot find module '${id}'`);
      const canonical = pathToFileURL(isFile(filename) ? cachedRealpath(filename) : filename);
      canonical.search = url.search;
      canonical.hash = url.hash;
      return canonical.href;
    });
  }

  function resolveImportEntry(
    id: string,
    parent: string | undefined,
    mustExist = true,
    importAttributes: ImportAttributes = {},
  ): {
    url: string;
    format?: string | null;
    importAttributes: ImportAttributes;
    unhookedFormat?: boolean;
  } {
    if (!hooks.hasResolveHooks()) {
      return {
        url: defaultResolveImport(id, parent, mustExist),
        importAttributes,
        unhookedFormat: true,
      };
    }
    const parentURL = parent ? toParentURL(parent) : undefined;
    const defaults = esmConditions();
    const result = hooks.resolveWithHooks(
      id,
      parentURL,
      { ...importAttributes },
      defaults,
      (spec, ctx) => {
        const conds = normalizeConditions(ctx.conditions, defaults);
        const url = defaultResolveImport(spec, ctx.parentURL ?? parent, mustExist, conds);
        return {
          url,
          format: url.startsWith('node:') ? 'builtin' : staticImportFormat(fileURLToPath(url)),
          importAttributes: ctx.importAttributes,
        };
      },
    );
    const fmt =
      typeof result.format === 'string' || result.format === null ? result.format : undefined;
    return {
      url: result.url,
      format: fmt,
      importAttributes: result.importAttributes ?? importAttributes,
    };
  }
  function resolveImport(id: string, parent: string, mustExist = true): string {
    return resolveImportEntry(id, parent, mustExist).url;
  }

  interface CjsResolved {
    filename: string;
    url: string;
    format?: string;
  }
  let lastCjsResolved: CjsResolved | undefined;

  function resolveCjs(
    id: string,
    parent: string,
    parentURLOverride?: string | null,
    lookupPaths?: readonly string[],
  ): CjsResolved {
    if (!hooks.hasResolveHooks()) {
      const filename = resolve(id, parent, 'require', true, undefined, lookupPaths);
      return {
        filename,
        url: filename.startsWith('node:') ? filename : pathToFileURL(filename).href,
      };
    }
    const parentURL =
      parentURLOverride === null
        ? undefined
        : (parentURLOverride ?? (parent ? toParentURL(parent) : undefined));
    const defaults = cjsConditions();
    const result = hooks.resolveWithHooks(id, parentURL, {}, defaults, (spec, ctx) => {
      const conds = normalizeConditions(ctx.conditions, defaults);
      const rawBaseParent = ctx.parentURL?.startsWith('file:')
        ? fileURLToPath(ctx.parentURL)
        : parent;
      const baseParent = rawBaseParent.endsWith('/')
        ? `${rawBaseParent}__resolve__.cjs`
        : rawBaseParent;
      const lp = baseParent === parent ? lookupPaths : undefined;
      const found = resolve(spec, baseParent, 'require', true, conds, lp);
      return {
        url: found.startsWith('node:') ? found : pathToFileURL(found).href,
        format: spec.startsWith('node:') ? 'builtin' : undefined,
      };
    });
    const fmt =
      typeof result.format === 'string' && result.format !== '' ? result.format : undefined;
    if (result.url.startsWith('node:')) {
      checkBuiltinSpecifier(result.url);
      return { filename: result.url, url: result.url, format: fmt ?? 'builtin' };
    }
    if (result.url.startsWith('file:')) {
      const parsedUrl = new URL(result.url);
      const filePath = fileURLToPath(parsedUrl);
      const real = isFile(filePath) ? cachedRealpath(filePath) : filePath;
      const canonical = pathToFileURL(real);
      canonical.search = parsedUrl.search;
      canonical.hash = parsedUrl.hash;
      return { filename: real, url: canonical.href, format: fmt };
    }
    return { filename: result.url, url: result.url, format: fmt };
  }

  function pickExtension(filename: string): string {
    // Node chooses the longest registered suffix, excluding a leading dot.
    const name = path.basename(filename);
    for (let index = name.indexOf('.', 1); index >= 0; index = name.indexOf('.', index + 1)) {
      const suffix = name.slice(index);
      if (extensions[suffix]) return suffix;
    }
    return '.js';
  }

  function loadHookedCjs(identity: string): unknown {
    const isNode = identity.startsWith('node:');
    const key = identity.startsWith('file:') ? fileURLToPath(identity) : identity;
    if (!isNode && cache[key]) {
      preloadedCjs.delete(identity);
      return cache[key].exports;
    }
    const source = preloadedCjs.get(identity);
    preloadedCjs.delete(identity);
    if (source === undefined) return load(key);
    const module = new Module(key);
    module.filename = key;
    module.paths = identity.startsWith('file:') ? Module._nodeModulePaths(path.dirname(key)) : [];
    // Builtin ESM-side overrides must not pollute require('node:...') cache.
    if (!isNode) {
      cache[key] = module;
      loadingCjs.add(key);
    }
    try {
      module._compile(source, key);
      module.loaded = true;
      return module.exports;
    } catch (error) {
      if (!isNode) delete cache[key];
      throw error;
    } finally {
      if (!isNode) loadingCjs.delete(key);
    }
  }

  let mainModule: Module | undefined;
  let mainEsmFallback: ((target: string) => void) | undefined;
  let forceCjsTarget: string | undefined;
  let forceEvalPrintTarget: string | undefined;
  let evalPrintHasValue = false;
  let evalPrintValue: unknown;

  function setProcessMain(mod: Module | undefined): void {
    mainModule = mod;
    if (record(globals.process)) {
      Reflect.set(globals.process, 'mainModule', mod);
    }
  }

  function updateArgv1(resolved: string): void {
    const proc = globals.process;
    if (record(proc) && Array.isArray(proc.argv) && proc.argv.length >= 2) {
      proc.argv[1] = resolved;
    }
  }

  function addChild(parent: unknown, child: Module): void {
    if (record(parent) && Array.isArray(parent.children) && !parent.children.includes(child)) {
      parent.children.push(child);
    }
  }

  function removeChild(parent: unknown, child: Module): void {
    if (record(parent) && Array.isArray(parent.children)) {
      const idx = parent.children.indexOf(child);
      if (idx >= 0) parent.children.splice(idx, 1);
    }
  }

  function moduleLoad(request: unknown, parent: unknown, isMain: unknown): unknown {
    if (typeof request !== 'string') throw invalidArgType('request', 'string', request);
    const rawParentPath = record(parent) ? Reflect.get(parent, 'path') : undefined;
    const parentPath =
      typeof rawParentPath === 'string' && path.isAbsolute(rawParentPath)
        ? rawParentPath
        : undefined;
    const main = Boolean(isMain);
    const canUseRelCache =
      parentPath !== undefined &&
      !main &&
      getFsVersion !== undefined &&
      isRelativeLookupRequest(request) &&
      !hooks.hasResolveHooks() &&
      activeMocks.size === 0 &&
      Module._resolveFilename === origResolveFilename &&
      record(parent) &&
      typeof parent.filename === 'string' &&
      path.isAbsolute(parent.filename) &&
      path.dirname(parent.filename) === parentPath;
    let relCacheKey: string | undefined;
    let relVersionBefore: number | bigint = 0;
    if (canUseRelCache) {
      relVersionBefore = syncFsCache();
      if (!isUninitializedEpoch(relVersionBefore)) {
        relCacheKey = `${parentPath}\0${request}`;
        const hit = relativeResolveCache.get(relCacheKey);
        if (hit !== undefined && cache[hit]) {
          const cached = cache[hit];
          addChild(parent, cached);
          return cached.exports;
        }
      }
    }
    lastCjsResolved = undefined;
    const filename = Module._resolveFilename(request, parent, main);
    const side = lastCjsResolved as CjsResolved | undefined;
    lastCjsResolved = undefined;

    let resolvedFilename = filename;
    let resolvedUrl: string;
    let resolvedFormat: string | undefined;
    if (
      side &&
      (side.filename === filename ||
        (side.filename.startsWith('node:') && side.filename.slice(5) === filename))
    ) {
      resolvedFilename = side.filename;
      resolvedUrl = side.url;
      resolvedFormat = side.format;
    } else if (isBuiltin(filename)) {
      resolvedFilename = filename.startsWith('node:') ? filename : `node:${filename}`;
      resolvedUrl = resolvedFilename;
    } else if (hasUrlScheme(filename)) {
      resolvedUrl = filename;
      if (filename.startsWith('file:')) resolvedFilename = fileURLToPath(filename);
    } else {
      resolvedUrl = pathToFileURL(filename).href;
    }

    const parentModule = parent instanceof Module ? parent : undefined;
    const parentLabel =
      record(parent) && typeof parent.filename === 'string' ? parent.filename : undefined;

    const mock = activeMocks.size > 0 ? activeMocks.get(resolvedUrl) : undefined;
    if (mock) {
      if (mock.cache && !resolvedFilename.startsWith('node:') && cache[resolvedFilename]) {
        const cached = cache[resolvedFilename];
        addChild(parent, cached);
        return cached.exports;
      }
      const fmt =
        resolvedFormat ??
        (resolvedFilename.startsWith('node:')
          ? 'builtin'
          : resolvedUrl.startsWith('file:')
            ? inferMockFileFormat(resolvedFilename)
            : 'commonjs');
      const value = mock.loadCjs(fmt);
      if (mock.cache && !resolvedFilename.startsWith('node:')) {
        const mod = new Module(resolvedFilename, parentModule);
        mod.filename = resolvedFilename;
        mod.paths = resolvedUrl.startsWith('file:')
          ? Module._nodeModulePaths(path.dirname(resolvedFilename))
          : [];
        mod.exports = value;
        mod.loaded = true;
        cache[resolvedFilename] = mod;
        addChild(parent, mod);
      }
      return value;
    }

    if (resolvedFilename.startsWith('node:')) {
      checkBuiltinSpecifier(resolvedFilename);
      const hookedCached = hookedBuiltinCache.get(resolvedFilename);
      if (hookedCached) {
        addChild(parent, hookedCached);
        return hookedCached.exports;
      }
      if (hooks.hasLoadHooks()) {
        const loaded = hooks.loadWithHooks(
          resolvedUrl,
          'builtin',
          {},
          cjsConditions(),
          () => ({ format: 'builtin', source: null }),
          'strict',
        );
        if (loaded.format !== 'builtin') {
          const bf = loaded.format ?? 'commonjs';
          if (!KNOWN_IMPORT_FORMATS.has(bf)) throw unknownFormat(bf, resolvedUrl);
          if (bf === 'addon') throw fault('ENOSYS', 'Native addons are not supported');
          if (typeof loaded.source !== 'string') {
            throw nodeError(
              TypeError,
              'ERR_INVALID_RETURN_PROPERTY_VALUE',
              `Expected a string, an ArrayBuffer, or a TypedArray to be returned for the "source" from the "load" function but got ${loaded.source === null ? 'null' : typeof loaded.source}.`,
            );
          }
          const loadHookedBuiltinEsm = (format: string, src: string, alreadyStripped: boolean) => {
            if (loadingHookedBuiltinEsm.has(resolvedFilename)) {
              throw requireCycleError(resolvedFilename, parentLabel);
            }
            loadingHookedBuiltinEsm.add(resolvedFilename);
            let ns: Record<string, unknown>;
            try {
              ns = loadEsmSync(resolvedUrl, resolvedFilename, parentLabel, format, {
                format,
                source: src,
                alreadyStripped,
                isolated: true,
              });
            } finally {
              loadingHookedBuiltinEsm.delete(resolvedFilename);
            }
            const mod = new Module(resolvedFilename, parentModule);
            mod.filename = resolvedFilename;
            mod.paths = [];
            mod.exports = toRequireExports(ns);
            mod.loaded = true;
            hookedBuiltinCache.set(resolvedFilename, mod);
            addChild(parent, mod);
            return mod.exports;
          };
          if (bf === 'module' || bf === 'module-typescript') {
            return loadHookedBuiltinEsm(bf, loaded.source, false);
          }
          let builtinCompiled = loaded.source;
          if (bf === 'commonjs-typescript' || bf === 'typescript') {
            builtinCompiled = stripTsSource(loaded.source);
            if (bf === 'typescript' && detectModuleSyntax(builtinCompiled, resolvedFilename)) {
              return loadHookedBuiltinEsm('module-typescript', builtinCompiled, true);
            }
          }
          const mod = new Module(resolvedFilename, parentModule);
          mod.filename = resolvedFilename;
          mod.paths = [];
          hookedBuiltinCache.set(resolvedFilename, mod);
          try {
            if (bf === 'json') {
              mod.exports = JSON.parse(stripBOM(loaded.source));
            } else {
              mod._compile(builtinCompiled, resolvedFilename);
            }
            mod.loaded = true;
            return mod.exports;
          } catch (error) {
            hookedBuiltinCache.delete(resolvedFilename);
            removeChild(parent, mod);
            throw error;
          }
        }
      }
      const bare = resolvedFilename.slice(5);
      if (!request.startsWith('node:') && Object.hasOwn(cache, bare) && cache[bare]) {
        return cache[bare].exports;
      }
      return builtins[bare];
    }

    if (
      relCacheKey !== undefined &&
      resolvedFilename.startsWith('/') &&
      (!getFsVersion || getFsVersion() === relVersionBefore)
    ) {
      setBounded(relativeResolveCache, relCacheKey, resolvedFilename);
    }

    const isForcedCjs = forceCjsTarget !== undefined && resolvedFilename === forceCjsTarget;
    if (isForcedCjs) forceCjsTarget = undefined;
    const esmFb = main ? mainEsmFallback : undefined;
    if (main) mainEsmFallback = undefined;

    if (cache[resolvedFilename]) {
      const cached = cache[resolvedFilename];
      addChild(parent, cached);
      return cached.exports;
    }

    const isFileResolved = resolvedUrl.startsWith('file:');
    const staticFmt = isFileResolved ? cjsLoadContextFormat(resolvedFilename) : undefined;
    const finishRequireEsm = (hintFormat: string, preloaded?: PreloadedSyncEsm): unknown => {
      const ns = loadEsmSync(resolvedUrl, resolvedFilename, parentLabel, hintFormat, preloaded);
      const value = toRequireExports(ns);
      const mod = new Module(main ? '.' : resolvedFilename, parentModule);
      mod.filename = resolvedFilename;
      mod.path = isFileResolved ? path.dirname(resolvedFilename) : mod.path;
      mod.paths = isFileResolved ? Module._nodeModulePaths(path.dirname(resolvedFilename)) : [];
      mod.exports = value;
      mod.loaded = true;
      if (main) setProcessMain(mod);
      cache[resolvedFilename] = mod;
      addChild(parent, mod);
      return value;
    };
    const useLoadHooks =
      hooks.hasLoadHooks() ||
      !isFileResolved ||
      (resolvedFormat !== undefined && resolvedFormat !== staticFmt);

    let effectiveFormat: string | undefined;
    let loadedSource: string | undefined;
    if (useLoadHooks) {
      const initialFormat = resolvedFormat ?? staticFmt;
      const loaded = hooks.loadWithHooks(
        resolvedUrl,
        initialFormat,
        {},
        cjsConditions(),
        (targetUrl, ctx) => {
          if (targetUrl.startsWith('node:')) return { format: 'builtin', source: null };
          if (!targetUrl.startsWith('file:')) {
            throw fault('ENOENT', `ENOENT: no such file or directory, open '${targetUrl}'`);
          }
          const fp = fileURLToPath(targetUrl);
          const fmt = typeof ctx.format === 'string' ? ctx.format : cjsLoadContextFormat(fp);
          if (fmt === 'addon') return { format: 'addon', source: null };
          return { format: fmt, source: readUtf8(fp) };
        },
        'strict',
      );
      effectiveFormat = loaded.format ?? initialFormat;
      if (effectiveFormat !== undefined && !KNOWN_IMPORT_FORMATS.has(effectiveFormat)) {
        throw unknownFormat(effectiveFormat, resolvedUrl);
      }
      if (effectiveFormat === 'addon') {
        throw fault('ENOSYS', 'Native addons are not supported');
      }
      if (effectiveFormat === 'module' || effectiveFormat === 'module-typescript') {
        if (esmFb) {
          esmFb(isFileResolved ? resolvedFilename : resolvedUrl);
          return undefined;
        }
        if (typeof loaded.source !== 'string') {
          throw fault('ENOENT', `ENOENT: no such file or directory, open '${resolvedUrl}'`);
        }
        return finishRequireEsm(effectiveFormat, {
          format: effectiveFormat,
          source: loaded.source,
        });
      }
      if (effectiveFormat === 'builtin') {
        if (resolvedUrl.startsWith('node:')) return builtins[resolvedUrl.slice(5)];
        throw unknownFormat('builtin', resolvedUrl);
      }
      if (typeof loaded.source !== 'string') {
        throw fault('ENOENT', `ENOENT: no such file or directory, open '${resolvedUrl}'`);
      }
      loadedSource = loaded.source;
      if (effectiveFormat === 'typescript') {
        loadedSource = stripTsSource(loadedSource, resolvedFilename);
        if (detectModuleSyntax(loadedSource, resolvedFilename)) {
          if (esmFb) {
            esmFb(isFileResolved ? resolvedFilename : resolvedUrl);
            return undefined;
          }
          return finishRequireEsm('module-typescript', {
            format: 'module-typescript',
            source: loadedSource,
            alreadyStripped: true,
          });
        }
        effectiveFormat = 'commonjs';
      } else if (
        effectiveFormat === undefined &&
        !isForcedCjs &&
        (!isFileResolved ||
          resolvedFilename.endsWith('.js') ||
          (path.extname(resolvedFilename) === '' &&
            packageType(resolvedFilename) !== 'commonjs')) &&
        detectModuleSyntax(loadedSource, resolvedFilename)
      ) {
        if (esmFb) {
          esmFb(isFileResolved ? resolvedFilename : resolvedUrl);
          return undefined;
        }
        return finishRequireEsm('module', {
          format: 'module',
          source: loadedSource,
          alreadyStripped: true,
        });
      }
    } else if (!isForcedCjs) {
      if (resolvedFilename.endsWith('.node'))
        throw fault('ENOSYS', 'Native addons are not supported');
      if (staticFmt === 'module' || staticFmt === 'module-typescript') {
        if (esmFb) {
          esmFb(resolvedFilename);
          return undefined;
        }
        return finishRequireEsm(staticFmt);
      }
      if (
        esmFb &&
        ((staticFmt === undefined && resolvedFilename.endsWith('.js')) ||
          path.extname(resolvedFilename) === '')
      ) {
        const iFmt = resolvedFilename.endsWith('.js') ? null : staticImportFormat(resolvedFilename);
        if (iFmt === 'module') {
          esmFb(resolvedFilename);
          return undefined;
        }
        if (iFmt === null && detectModuleSyntax(readUtf8(resolvedFilename), resolvedFilename)) {
          esmFb(resolvedFilename);
          return undefined;
        }
      }
      if (
        loadedSource === undefined &&
        (staticFmt === 'typescript' || staticFmt === 'commonjs-typescript')
      ) {
        const stripped = stripTsSource(readUtf8(resolvedFilename), resolvedFilename);
        if (staticFmt === 'typescript' && detectModuleSyntax(stripped, resolvedFilename)) {
          if (esmFb) {
            esmFb(resolvedFilename);
            return undefined;
          }
          return finishRequireEsm('module-typescript', {
            format: 'module-typescript',
            source: stripped,
            alreadyStripped: true,
          });
        }
        loadedSource = stripped;
        effectiveFormat = 'commonjs';
      }
    }

    const module = new Module(main ? '.' : resolvedFilename, parentModule);
    module.filename = resolvedFilename;
    module.path = isFileResolved ? path.dirname(resolvedFilename) : module.path;
    module.paths = isFileResolved ? Module._nodeModulePaths(path.dirname(resolvedFilename)) : [];
    const prevMain = mainModule;
    if (main) setProcessMain(module);
    cache[resolvedFilename] = module;
    loadingCjs.add(resolvedFilename);
    try {
      if (loadedSource !== undefined) {
        if (effectiveFormat === 'json') {
          module.exports = JSON.parse(stripBOM(loadedSource));
        } else {
          const compiled =
            effectiveFormat === 'commonjs-typescript'
              ? stripTsSource(loadedSource, resolvedFilename)
              : loadedSource;
          module._compile(compiled, resolvedFilename);
        }
      } else if (isTypeScriptFile(resolvedFilename)) {
        module._compile(
          stripTsSource(readUtf8(resolvedFilename), resolvedFilename),
          resolvedFilename,
        );
      } else {
        extensions[pickExtension(resolvedFilename)](module, resolvedFilename);
      }
      module.loaded = true;
      return module.exports;
    } catch (error) {
      loadingCjs.delete(resolvedFilename);
      delete cache[resolvedFilename];
      removeChild(parent, module);
      if (main) setProcessMain(prevMain);
      // Deferred ambiguous .js detection on compile failure avoids eager parse per require.
      if (
        (error instanceof SyntaxError || (record(error) && error.code === 'ENOSYS')) &&
        !useLoadHooks &&
        !isForcedCjs &&
        loadedSource === undefined &&
        staticFmt === undefined &&
        (resolvedFilename.endsWith('.js') || path.extname(resolvedFilename) === '')
      ) {
        let modRaw: string | undefined;
        try {
          if (resolvedFilename.endsWith('.js') || packageType(resolvedFilename) !== 'commonjs') {
            const raw = readUtf8(resolvedFilename);
            if (detectModuleSyntax(raw, resolvedFilename)) modRaw = raw;
          }
        } catch {
          modRaw = undefined;
        }
        if (modRaw !== undefined) {
          if (esmFb) {
            esmFb(resolvedFilename);
            return undefined;
          }
          return finishRequireEsm('module', {
            format: 'module',
            source: modRaw,
            alreadyStripped: true,
          });
        }
      }
      throw error;
    } finally {
      loadingCjs.delete(resolvedFilename);
    }
  }

  function load(id: string, parent = '/entry.cjs', owner?: Module): unknown {
    if (typeof id !== 'string') throw invalidArgType('id', 'string', id);
    const target = owner ?? cache[parent] ?? { filename: parent };
    return Module._load(id, target, false);
  }

  function isRelativeLookupRequest(request: string): boolean {
    return (
      request === '.' || request === '..' || request.startsWith('./') || request.startsWith('../')
    );
  }
  function resolveFromCustomPaths(request: string, rawPaths: unknown[]): string {
    const validatedPaths: string[] = [];
    for (let i = 0; i < rawPaths.length; i++) {
      const entry = rawPaths[i];
      if (typeof entry !== 'string') {
        throw invalidArgType(`paths[${i}]`, 'string', entry);
      }
      validatedPaths.push(entry);
    }
    if (path.isAbsolute(request)) {
      return resolve(request, '/entry.cjs');
    }
    if (validatedPaths.length === 0) {
      throw moduleNotFound(request);
    }
    for (const rawBase of validatedPaths) {
      const baseDir = path.isAbsolute(rawBase)
        ? path.resolve(rawBase)
        : path.resolve(getCwd(), rawBase);
      const syntheticParent = path.join(baseDir, '__resolve__.js');
      try {
        const resolved = resolve(request, syntheticParent);
        return resolved.startsWith('node:') ? request : resolved;
      } catch (error) {
        if (record(error) && error.code === 'MODULE_NOT_FOUND') continue;
        throw error;
      }
    }
    throw moduleNotFound(request);
  }
  function traceRequire<T>(parentFilename: string | null | undefined, id: string, fn: () => T): T {
    const dc = getLoadedDiagnosticsChannel();
    const tc = dc?.tracingChannel('module.require');
    if (!tc || !tc.hasSubscribers) return fn();
    return tc.traceSync(fn, {
      parentFilename: parentFilename ?? undefined,
      id,
    });
  }

  function makeRequire(filename: string, owner?: Module) {
    const getParentTarget = () => owner ?? { filename };
    const reqPaths = {
      paths(request: unknown): string[] | null {
        return Module._resolveLookupPaths(request, getParentTarget());
      },
    }.paths;
    const reqResolve = Object.assign(
      {
        resolve(request: unknown, options?: unknown): string {
          return Module._resolveFilename(request, getParentTarget(), false, options);
        },
      }.resolve,
      { paths: reqPaths },
    );
    const req = Object.assign(
      (id: unknown) => {
        if (typeof id !== 'string') throw invalidArgType('id', 'string', id);
        if (id === '') throw invalidArgValue('id', id, 'must be a non-empty string');
        if (owner) return owner.require(id);
        return traceRequire(filename, id, () => load(id, filename));
      },
      {
        resolve: reqResolve,
        main: mainModule,
        cache,
        extensions,
      },
    );
    return req;
  }
  function createRequire(value: unknown) {
    // Mirrors Node lib/internal/modules/cjs/loader.js createRequire: URLs and
    // non-absolute strings go through fileURLToPath, any failure is
    // ERR_INVALID_ARG_VALUE, and a trailing slash names a directory.
    const reason = 'must be a file URL object, file URL string, or absolute path string';
    let filename: string;
    if (value instanceof URL || (typeof value === 'string' && !path.isAbsolute(value))) {
      try {
        filename = fileURLToPath(value);
      } catch {
        throw invalidArgValue('filename', value, reason);
      }
    } else if (typeof value !== 'string') {
      throw invalidArgValue('filename', value, reason);
    } else {
      filename = value;
    }
    if (filename.endsWith('/')) filename = path.join(filename, 'noop.js');
    const mod = new Module(filename);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    return makeRequire(filename, mod);
  }

  let globalPaths: string[] = [];

  class Module {
    id: string;
    path: string;
    filename: string | null = null;
    loaded = false;
    exports: unknown = {};
    children: Module[] = [];
    paths: string[] | undefined;
    parent: Module | null | undefined;
    static _load: (request: unknown, parent?: unknown, isMain?: unknown) => unknown = moduleLoad;
    static _cache: Record<string, Module> = cache;
    static globalPaths: string[] = globalPaths;
    static _initPaths: () => void = () => {};

    constructor(id: unknown = '', parent?: unknown) {
      if (typeof id !== 'string' || (parent != null && !(parent instanceof Module)))
        throw Object.assign(new TypeError('Invalid module id or parent'), {
          code: 'ERR_INVALID_ARG_TYPE',
        });
      this.id = id;
      this.path = path.dirname(id);
      this.parent = parent;
      parent?.children.push(this);
    }

    require(id: unknown) {
      if (typeof id !== 'string') throw invalidArgType('id', 'string', id);
      if (id === '') throw invalidArgValue('id', id, 'must be a non-empty string');
      if (typeof this.filename !== 'string' && !Array.isArray(this.paths))
        throw fault('ENOSYS', 'Module require needs an assigned filename');
      return traceRequire(this.filename, id, () => Module._load(id, this, false));
    }

    _compile(content: unknown, filename: unknown) {
      if (typeof content !== 'string' || typeof filename !== 'string')
        throw Object.assign(new TypeError('Module source and filename must be strings'), {
          code: 'ERR_INVALID_ARG_TYPE',
        });
      // Strip BOM and shebang up front so compileContext and es-module-lexer
      // don't trip on interpreter flags (e.g. --import) or stray quotes.
      const stripped = stripShebang(content);
      // The label the engine reports for this script. The Function constructor
      // puts a two-line header before the body it is given.
      const label = 'guest:' + encodeURI(decoder.decode(encoder.encode(filename)));
      let source =
        transport.compileContext?.(stripped, filename, {
          script: { name: label, lineOffset: 2 },
        }) ?? stripped;
      // CJS owns a synchronous wrapper. Redirect only dynamic import tokens;
      // hooks can compile source without changing the canonical filesystem.
      source = rewriteDynamicImports(source, filename, label).source;
      const require = makeRequire(filename, this);
      const isPrintEval = forceEvalPrintTarget === filename;
      if (isPrintEval) forceEvalPrintTarget = undefined;
      const fn = new NativeFunction(
        'exports',
        'require',
        'module',
        '__filename',
        '__dirname',
        isPrintEval
          ? 'return eval(' + JSON.stringify(source + '\n//# sourceURL=' + label) + ')'
          : source + '\n//# sourceURL=' + label,
      );
      const result: unknown = fn.call(
        this.exports,
        this.exports,
        require,
        this,
        filename,
        path.dirname(filename),
      );
      if (isPrintEval) {
        evalPrintValue = result;
        evalPrintHasValue = true;
      }
      return result;
    }

    static _nodeModulePaths(from: unknown) {
      if (typeof from !== 'string')
        throw Object.assign(new TypeError('Module search directory must be a string'), {
          code: 'ERR_INVALID_ARG_TYPE',
        });
      let directory = path.isAbsolute(from) ? path.resolve(from) : path.resolve(getCwd(), from);
      const paths: string[] = [];
      for (;;) {
        if (path.basename(directory) !== 'node_modules')
          paths.push(path.join(directory, 'node_modules'));
        const next = path.dirname(directory);
        if (next === directory) return paths;
        directory = next;
      }
    }

    static _resolveLookupPaths(request: unknown, parent: unknown): string[] | null {
      if (typeof request !== 'string') {
        throw invalidArgType('request', 'string', request);
      }
      if (isBuiltin(request)) return null;
      const parentFilename =
        record(parent) && typeof parent.filename === 'string' && parent.filename.length > 0
          ? parent.filename
          : null;
      if (!isRelativeLookupRequest(request)) {
        const base =
          record(parent) && Array.isArray(parent.paths)
            ? parent.paths.map(String)
            : Module._nodeModulePaths(parentFilename ? path.dirname(parentFilename) : '.');
        const gp = currentGlobalPaths();
        return gp.length > 0 ? [...base, ...gp] : base;
      }
      if (!parentFilename) return ['.'];
      return [path.dirname(parentFilename)];
    }

    static _resolveFilename(
      id: unknown,
      parent?: unknown,
      isMain?: unknown,
      options?: unknown,
    ): string {
      if (typeof id !== 'string') {
        throw invalidArgType('request', 'string', id);
      }
      const hasCustomPaths =
        typeof options === 'object' &&
        options !== null &&
        Reflect.get(options, 'paths') !== undefined;
      const rawParentFilename =
        record(parent) && typeof parent.filename === 'string' && parent.filename.length > 0
          ? parent.filename
          : undefined;
      const cwdFallback = () => path.join(getCwd(), '__resolve__.js');
      let fallbackParent: string;
      let parentURLOverride: string | null | undefined = isMain ? null : undefined;
      if (rawParentFilename === undefined) {
        fallbackParent = cwdFallback();
        parentURLOverride = null;
      } else if (hasUrlScheme(rawParentFilename)) {
        if (rawParentFilename.startsWith('file:')) {
          const fp = fileURLToPath(rawParentFilename);
          fallbackParent = fp.endsWith('/') ? `${fp}__resolve__.js` : fp;
        } else {
          fallbackParent = cwdFallback();
          if (!isMain) parentURLOverride = rawParentFilename;
        }
      } else {
        fallbackParent = path.isAbsolute(rawParentFilename)
          ? rawParentFilename
          : path.resolve(getCwd(), rawParentFilename);
      }
      const parentPaths =
        record(parent) && Array.isArray(parent.paths)
          ? [...parent.paths.map(String), ...currentGlobalPaths()]
          : undefined;
      if (!hasCustomPaths && hooks.hasResolveHooks()) {
        const resolved = resolveCjs(id, fallbackParent, parentURLOverride, parentPaths);
        lastCjsResolved = resolved;
        return resolved.filename.startsWith('node:')
          ? id === resolved.filename.slice(5)
            ? id
            : resolved.filename
          : resolved.filename;
      }
      const builtinHit = checkBuiltinSpecifier(id);
      if (builtinHit) {
        lastCjsResolved = { filename: builtinHit, url: builtinHit };
        return id;
      }
      if (typeof options === 'object' && options !== null) {
        const customPaths = Reflect.get(options, 'paths');
        if (Array.isArray(customPaths)) {
          const found = resolveFromCustomPaths(id, customPaths);
          lastCjsResolved = {
            filename: found,
            url: found.startsWith('/') ? pathToFileURL(found).href : found,
          };
          return found;
        }
        if (customPaths !== undefined) {
          throw invalidArgValue('options.paths', customPaths);
        }
      }
      const filename = resolve(id, fallbackParent, 'require', true, undefined, parentPaths);
      lastCjsResolved = {
        filename,
        url: filename.startsWith('node:') ? filename : pathToFileURL(filename).href,
      };
      return filename.startsWith('node:') ? id : filename;
    }
  }

  const origResolveFilename = Module._resolveFilename;

  function currentGlobalPaths(): string[] {
    return Array.isArray(Module.globalPaths)
      ? Module.globalPaths.filter((p): p is string => typeof p === 'string')
      : globalPaths;
  }

  function initPaths(): void {
    const proc = globals.process;
    const env = record(proc) && record(proc.env) ? proc.env : undefined;
    const nodePath = env && typeof env.NODE_PATH === 'string' ? env.NODE_PATH : '';
    const home = env && typeof env.HOME === 'string' && env.HOME.startsWith('/') ? env.HOME : '';
    const result: string[] = [];
    if (nodePath) {
      for (const part of nodePath.split(':')) if (part) result.push(part);
    }
    if (home) {
      result.push(path.join(home, '.node_modules'), path.join(home, '.node_libraries'));
    }
    result.push('/lib/node');
    globalPaths = result;
    Module.globalPaths = globalPaths;
  }
  Module._initPaths = initPaths;
  initPaths();

  function moduleStat(filename: unknown): number {
    if (typeof filename !== 'string') throw invalidArgType('filename', 'string', filename);
    try {
      const stat = fs.statSync(filename);
      if (record(stat) && typeof stat.isDirectory === 'function' && stat.isDirectory()) return 1;
      if (record(stat) && typeof stat.isFile === 'function' && stat.isFile()) return 0;
      return -22;
    } catch (error) {
      if (record(error) && typeof error.errno === 'number' && error.errno < 0) return error.errno;
      return -2;
    }
  }

  // Class statics are non-enumerable by default; mirror Node's enumerable module exports.
  for (const name of ['_nodeModulePaths', '_resolveLookupPaths', '_resolveFilename']) {
    const desc = Object.getOwnPropertyDescriptor(Module, name);
    if (desc) Object.defineProperty(Module, name, { ...desc, enumerable: true });
  }
  Object.defineProperty(Module, '_stat', {
    configurable: true,
    writable: true,
    enumerable: false,
    value: moduleStat,
  });

  const extensions: Record<string, (module: Module, filename: string) => void> = Object.assign(
    Object.create(null),
    {
      '.js': (module: Module, filename: string) => {
        module._compile(readUtf8(filename), filename);
      },
      '.json': (module: Module, filename: string) => {
        module.exports = JSON.parse(stripBOM(readUtf8(filename)));
      },
      '.node': () => {
        throw fault('ENOSYS', 'Native addons are not supported');
      },
    },
  );
  const builtinSyncCallbacks = new Set<() => void>();
  const syncBuiltinESMExports = (): void => {
    for (const refresh of builtinSyncCallbacks) {
      refresh();
    }
  };
  const registerBuiltinSync = (refresh: () => void): void => {
    builtinSyncCallbacks.add(refresh);
  };
  builtins.module = Object.assign(
    Module,
    {
      Module,
      _cache: cache,
      _extensions: extensions,
      _load: moduleLoad,
      _initPaths: initPaths,
      globalPaths,
      createRequire,
      registerHooks: hooks.registerHooks,
      builtinModules: Object.freeze([...builtinModules]),
      isBuiltin,
      // module.md "module.findSourceMap(path)" (1760-1773): a SourceMap if one is
      // found, undefined otherwise. Nothing parses source maps for guest files and
      // startup rejects --enable-source-maps, so source map support is never on and
      // "not found" is the truthful, documented answer. This does not claim lookup
      // works; if support is ever added this must start finding maps.
      findSourceMap(_path: unknown): undefined {
        return undefined;
      },
    },
    createModuleExtras({
      Module,
      fs,
      cwd: getCwd,
      isBuiltin,
      builtinModules,
      builtins,
      process: globals.process,
      syncBuiltinESMExports,
    }),
  );
  builtins.vm = createVm({
    compile: (source, vmEvalHandled) =>
      transport.compileContext?.(
        source,
        'vm',
        vmEvalHandled ? { vmEvalHandled: true } : undefined,
      ) ?? source,
    evaluate: (source) => evaluateScript(source),
    nativeEval: evaluateScript,
    validateFunction: (args) => {
      new NativeFunction(...args);
    },
    evaluateInScope: (thisValue, holder) =>
      Reflect.apply(evaluateInVmScope, thisValue, [evaluateScript, holder]),
    holderName: vmHolder,
  });
  // URLs are allocated before traversing dependencies. Native import() lets the
  // browser link cycles and own live bindings; synchronous require() of non-TLA
  // ESM compiles via sync-esm.ts and shares instances through the caches below.
  const modules = new Map<string, string>();
  const bridgeKey = '__guestModules_' + crypto.randomUUID().replaceAll('-', '');
  const bridge = `globalThis[${JSON.stringify(bridgeKey)}]`;
  const facadeSelfReg = (identity: string, url: string) =>
    `import * as __ns from ${JSON.stringify(url)};${bridge}.registerEsm(${JSON.stringify(identity)},__ns);\n`;
  function rewriteDynamicImports(
    sourceText: string,
    parentId: string,
    adjustLabel?: string,
  ): { source: string; changed: boolean } {
    if (!/\bimport\b/.test(sourceText)) {
      return { source: sourceText, changed: false };
    }
    let imports: ReturnType<typeof parse>[0];
    try {
      [imports] = parse(sourceText, parentId || 'input.js');
    } catch (err) {
      throw err instanceof SyntaxError
        ? err
        : new SyntaxError(err instanceof Error ? err.message : String(err));
    }
    const edits: { start: number; end: number; text: string }[] = [];
    for (const item of imports) {
      if (item.t === 2) {
        edits.push({
          start: item.ss,
          end: item.d,
          text: `${bridge}.import.bind(null,${JSON.stringify(parentId)})`,
        });
      } else if (item.t > 3) {
        throw fault('ENOSYS', 'Source/defer imports are not yet supported');
      }
    }
    if (edits.length === 0) {
      return { source: sourceText, changed: false };
    }
    if (adjustLabel !== undefined) {
      transport.compileContext?.adjust?.(adjustLabel, sourceText, edits);
    }
    let out = sourceText;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
    return { source: out, changed: true };
  }
  let preparation: Promise<unknown> = Promise.resolve();
  let nextEvaluation = 1;
  const evaluations = new Map<string, Promise<unknown>>();
  let entryURL = '';
  const metadata = new Map<string, Record<string, unknown>>();
  const meta = (identity: string) => {
    const value = metadata.get(identity);
    if (!value) {
      const isFileUrl = identity.startsWith('file:');
      const filename = isFileUrl ? fileURLToPath(identity) : undefined;
      const created: Record<string, unknown> = Object.assign(Object.create(null), {
        url: identity,
        ...(filename !== undefined ? { filename, dirname: path.dirname(filename) } : {}),
        main: identity === entryURL,
        resolve: (id: string, parent?: unknown) => {
          if (startup.importMetaResolve && parent instanceof URL) parent = parent.href;
          if (startup.importMetaResolve && parent !== undefined && typeof parent !== 'string')
            throw fault('ERR_INVALID_ARG_TYPE', 'Parent URL must be a string');
          return resolveImport(
            `${id as string}`,
            startup.importMetaResolve && typeof parent === 'string' ? parent : identity,
            false,
          );
        },
      });
      metadata.set(identity, created);
      return created;
    }
    return value;
  };
  const loading = new Map<number, () => void>();
  const moduleIds = new Map<string, number>();
  let nextModuleId = 1;
  interface UnsettledModule {
    url: string;
    deps: string[];
  }
  const unsettled = new Map<string, UnsettledModule>();
  const loadEnds = new Map<number, () => void>();
  let activeLoads = 0;
  let needsCleanup = false;
  const settleOk = (root: string) => {
    const stack = [root];
    while (stack.length > 0) {
      const id = stack.pop()!;
      const u = unsettled.get(id);
      if (!u) continue;
      unsettled.delete(id);
      for (const dep of u.deps) stack.push(dep);
    }
  };
  const maybeCleanupFailed = () => {
    if (activeLoads > 0 || !needsCleanup) return;
    needsCleanup = false;
    if (unsettled.size === 0) return;
    const paths: string[] = [];
    for (const [id, u] of unsettled) {
      if (modules.get(id) === u.url) {
        modules.delete(id);
        preloadedCjs.delete(id);
        if (!syncEsmRecords.has(id)) {
          moduleFormats.delete(id);
          metadata.delete(id);
        }
        moduleIds.delete(id);
        evaluations.delete(id);
        mockLoaders.delete(id);
        pendingMockEsm.delete(id);
        deleteNativeEsmMeta(id);
        liveEsmNamespaces.delete(id);
        nativeEsmErrors.delete(id);
      }
      paths.push(new URL(u.url).pathname);
    }
    unsettled.clear();
    if (paths.length > 0) transport.unpublish?.(paths);
  };
  const release = (id: number) => {
    loading.get(id)?.();
    loading.delete(id);
  };
  // Runs as the first statement of an import's evaluation job.
  const begin = (id: number) => {
    const end = loadEnds.get(id);
    if (end) {
      loadEnds.delete(id);
      end();
    }
    transport.moduleContext?.begin(id);
    release(id);
  };

  function builtinExportNames(bare: string): string[] {
    const current = builtins[bare];
    const names = new Set<string>(Object.keys(Object(current)));
    if (transport.getOriginalBuiltin) {
      try {
        const orig = transport.getOriginalBuiltin(bare);
        if (orig !== undefined && orig !== current) {
          for (const k of Object.keys(Object(orig))) names.add(k);
        }
      } catch {
        // Fall back to current keys.
      }
    }
    return [...names];
  }

  function cjsNames(filename: string, seen = new Set<string>(), isRoot = true): string[] {
    if (seen.has(filename)) return [];
    seen.add(filename);
    if (filename.startsWith('node:')) return builtinExportNames(filename.slice(5));
    if (filename.endsWith('.node') || filename.endsWith('.json')) return [];
    if (!isRoot && isStaticEsm(filename)) return [];
    try {
      const raw = readUtf8(filename);
      const text = stripShebang(isTypeScriptFile(filename) ? stripTsSource(raw, filename) : raw);
      const parsed = parseCjs(text, filename);
      const out = [...parsed.exports];
      for (const reId of parsed.reexports) {
        let target: string;
        try {
          target = hooks.hasResolveHooks()
            ? resolveCjs(reId, filename).filename
            : resolve(reId, filename);
        } catch {
          continue;
        }
        if (hasUrlScheme(target) && !target.startsWith('node:')) continue;
        for (const n of cjsNames(target, seen, false)) out.push(n);
      }
      return out;
    } catch {
      return [];
    }
  }

  let cjsLexerReady = false;
  const ensureCjsLexerSync = () => {
    if (!cjsLexerReady) {
      initCjsSync();
      cjsLexerReady = true;
    }
  };

  function cjsNamesFromSource(
    clean: string,
    label: string,
    canResolveReexports: boolean,
  ): string[] {
    const names: string[] = [];
    try {
      const parsed = parseCjs(clean, label);
      for (const n of parsed.exports) names.push(n);
      if (canResolveReexports) {
        const seen = new Set<string>([label]);
        for (const reId of parsed.reexports) {
          let target: string;
          try {
            target = hooks.hasResolveHooks()
              ? resolveCjs(reId, label).filename
              : resolve(reId, label);
          } catch {
            continue;
          }
          if (hasUrlScheme(target) && !target.startsWith('node:')) continue;
          for (const n of cjsNames(target, seen, false)) names.push(n);
        }
      }
    } catch {
      // Compile-time errors surface when loadHooked runs _compile.
    }
    return names;
  }

  function buildCjsFacade(
    loadExpr: string,
    names: readonly string[],
    identity: string,
    url: string,
  ): string {
    const exportedNames = [...new Set(names)].filter(
      (name) => name !== 'default' && name !== 'module.exports',
    );
    let facade = `const value = ${loadExpr}; export default value; export { value as "module.exports" };\n`;
    for (const [index, name] of exportedNames.entries()) {
      const lit = JSON.stringify(name);
      facade += `const e${index} = Object.hasOwn(value, ${lit}) ? value[${lit}] : undefined; export { e${index} as ${lit} };\n`;
    }
    return facade + facadeSelfReg(identity, url);
  }

  type LoadedEsmSource =
    | { kind: 'builtin'; format: 'builtin'; bare: string }
    | { kind: 'json'; format: 'json'; raw: string }
    | { kind: 'commonjs'; format: string; source?: string; canResolveReexports: boolean }
    | { kind: 'module'; format: string; source: string; hooked: boolean };

  function loadEsmSource(
    identity: string,
    hintFormat: string | null | undefined,
    importAttributes: ImportAttributes,
  ): LoadedEsmSource {
    const isBuiltinId = identity.startsWith('node:');
    const isFileUrl = identity.startsWith('file:');
    const filename = isBuiltinId ? identity : isFileUrl ? fileURLToPath(identity) : identity;

    if (isBuiltinId) {
      checkBuiltinSpecifier(identity);
      let builtinOverride: { format: string; source: string } | undefined;
      if (hooks.hasLoadHooks()) {
        const loaded = hooks.loadWithHooks(
          identity,
          'builtin',
          { ...importAttributes },
          esmConditions(),
          () => ({ format: 'builtin', source: null }),
          'strict',
        );
        if (loaded.format !== 'builtin') {
          const fmt = loaded.format ?? 'module';
          if (!KNOWN_IMPORT_FORMATS.has(fmt)) throw unknownFormat(fmt, identity);
          if (fmt === 'addon') {
            throw fault('ENOSYS', `ESM import of native addons is not supported: ${identity}`);
          }
          if (typeof loaded.source !== 'string') {
            throw nodeError(
              TypeError,
              'ERR_INVALID_RETURN_PROPERTY_VALUE',
              `Expected a string, an ArrayBuffer, or a TypedArray to be returned for the "source" from the "load" function but got ${loaded.source === null ? 'null' : typeof loaded.source}.`,
            );
          }
          builtinOverride = { format: fmt, source: loaded.source };
        }
      }
      if (!builtinOverride) {
        validateImportAttributes(identity, 'builtin', importAttributes);
        return { kind: 'builtin', format: 'builtin', bare: filename.slice(5) };
      }
      let overrideFormat = builtinOverride.format;
      let overrideSource = builtinOverride.source;
      if (overrideFormat === 'typescript') {
        overrideSource = stripTsSource(overrideSource);
        overrideFormat = detectModuleSyntax(overrideSource, identity) ? 'module' : 'commonjs';
      }
      validateImportAttributes(identity, overrideFormat, importAttributes);
      if (overrideFormat === 'addon') {
        throw fault('ENOSYS', `ESM import of native addons is not supported: ${identity}`);
      }
      if (overrideFormat === 'json') {
        return { kind: 'json', format: 'json', raw: overrideSource };
      }
      if (overrideFormat === 'commonjs' || overrideFormat === 'commonjs-typescript') {
        return {
          kind: 'commonjs',
          format: overrideFormat,
          source:
            overrideFormat === 'commonjs-typescript'
              ? stripTsSource(overrideSource)
              : overrideSource,
          canResolveReexports: false,
        };
      }
      return {
        kind: 'module',
        format: overrideFormat,
        source: stripShebang(
          overrideFormat === 'module-typescript' ? stripTsSource(overrideSource) : overrideSource,
        ),
        hooked: true,
      };
    }

    if (hooks.hasLoadHooks() || !isFileUrl) {
      const inferred = isFileUrl ? staticImportFormat(filename) : undefined;
      const origFmt = hintFormat !== undefined ? hintFormat : inferred;
      const loaded = hooks.loadWithHooks(
        identity,
        origFmt,
        { ...importAttributes },
        esmConditions(),
        (targetUrl, ctx) => {
          if (targetUrl.startsWith('node:')) return { format: 'builtin', source: null };
          if (!targetUrl.startsWith('file:')) {
            throw fault('ENOENT', `ENOENT: no such file or directory, open '${targetUrl}'`);
          }
          const fp = fileURLToPath(targetUrl);
          const known =
            typeof ctx.format === 'string' || ctx.format === null
              ? ctx.format
              : staticImportFormat(fp);
          if (known === undefined) throw unknownExtension(fp);
          if (known === 'addon' || fp.endsWith('.node')) {
            throw fault('ENOSYS', `ESM import of native addons is not supported: ${fp}`);
          }
          const text = readUtf8(fp);
          const fmt =
            known === null || known === 'typescript'
              ? resolveAmbiguousFormat(fp, text, known === 'typescript').format
              : known;
          return { format: fmt, source: Buffer.from(text, 'utf8') };
        },
        'strict',
      );
      let effectiveFormat: string | undefined =
        loaded.format ?? (typeof origFmt === 'string' ? origFmt : undefined);
      if (effectiveFormat !== undefined && !KNOWN_IMPORT_FORMATS.has(effectiveFormat)) {
        throw unknownFormat(effectiveFormat, identity);
      }
      if (effectiveFormat === 'addon') {
        throw fault('ENOSYS', `ESM import of native addons is not supported: ${filename}`);
      }
      if (effectiveFormat === 'builtin') {
        throw unknownFormat('builtin', identity);
      }
      let text = typeof loaded.source === 'string' ? loaded.source : String(loaded.source ?? '');
      if (effectiveFormat === 'typescript') {
        text = stripTsSource(text, isFileUrl ? filename : undefined);
        effectiveFormat = detectModuleSyntax(text, filename) ? 'module' : 'commonjs';
      } else if (effectiveFormat === undefined) {
        if (origFmt === null) {
          effectiveFormat = resolveAmbiguousFormat(filename, text).format;
        } else if (isFileUrl && inferred === undefined) {
          throw unknownExtension(filename);
        } else {
          effectiveFormat = 'module';
        }
      }
      validateImportAttributes(identity, effectiveFormat, importAttributes);
      if (effectiveFormat === 'json') {
        return { kind: 'json', format: 'json', raw: text };
      }
      if (effectiveFormat === 'commonjs' || effectiveFormat === 'commonjs-typescript') {
        return {
          kind: 'commonjs',
          format: effectiveFormat,
          source:
            effectiveFormat === 'commonjs-typescript'
              ? stripTsSource(text, isFileUrl ? filename : undefined)
              : text,
          canResolveReexports: isFileUrl,
        };
      }
      return {
        kind: 'module',
        format: effectiveFormat,
        source: stripShebang(
          effectiveFormat === 'module-typescript'
            ? stripTsSource(text, isFileUrl ? filename : undefined)
            : text,
        ),
        hooked: true,
      };
    }

    const staticFmt = staticImportFormat(filename);
    const picked = hintFormat !== undefined ? hintFormat : staticFmt;
    if (picked === undefined) throw unknownExtension(filename);
    if (typeof picked === 'string' && !KNOWN_IMPORT_FORMATS.has(picked))
      throw unknownFormat(picked, identity);
    if (picked === 'addon')
      throw fault('ENOSYS', `ESM import of native addons is not supported: ${filename}`);
    if (picked === 'builtin') throw unknownFormat('builtin', identity);
    if (picked === 'json') {
      validateImportAttributes(identity, 'json', importAttributes);
      return { kind: 'json', format: 'json', raw: readUtf8(filename) };
    }
    let fmt: string;
    let preRead: string | undefined;
    let preStripped: string | undefined;
    if (picked === null || picked === 'typescript') {
      preRead = readUtf8(filename);
      const det = resolveAmbiguousFormat(filename, preRead, picked === 'typescript');
      fmt = det.format;
      preStripped = det.stripped;
    } else {
      fmt = picked;
    }
    validateImportAttributes(identity, fmt, importAttributes);
    if (fmt === 'commonjs' || fmt === 'commonjs-typescript') {
      const overridden = typeof hintFormat === 'string' && hintFormat !== staticFmt;
      if (overridden || fmt === 'commonjs-typescript') {
        const cjsText =
          preStripped ??
          (fmt === 'commonjs-typescript'
            ? stripTsSource(preRead ?? readUtf8(filename), filename)
            : (preRead ?? readUtf8(filename)));
        return { kind: 'commonjs', format: fmt, source: cjsText, canResolveReexports: true };
      }
      return { kind: 'commonjs', format: fmt, canResolveReexports: true };
    }
    const body =
      preStripped ??
      (fmt === 'module-typescript'
        ? stripTsSource(preRead ?? readUtf8(filename), filename)
        : (preRead ?? readUtf8(filename)));
    return { kind: 'module', format: fmt, source: stripShebang(body), hooked: false };
  }

  type SyncEsmKind = 'module' | 'json' | 'commonjs' | 'builtin' | 'mock';
  interface PreloadedSyncEsm {
    format: string;
    source: string;
    alreadyStripped?: boolean;
    isolated?: boolean;
  }
  type ExportOrigin =
    | { kind: 'sync'; rec: SyncEsmRecord; name: string; binding: string }
    | { kind: 'native'; identity: string; ns: Record<string, unknown>; name: string }
    | { kind: 'namespace'; identity: string };
  interface SyncEsmRecord {
    identity: string;
    kind: SyncEsmKind;
    format: string;
    filename: string;
    isolated?: boolean;
    compiled?: SyncEsmResult;
    exportMap?: Map<string, SyncEsmExportBinding>;
    deps: string[];
    ownExportNames: string[];
    getters: Map<string, () => unknown>;
    evalLeaf?: () => void;
    linkedNames?: string[];
    origins?: Map<string, ExportOrigin>;
    ns?: Record<string, unknown>;
    state: 'unlinked' | 'linked' | 'evaluating' | 'evaluated' | 'failed';
    error?: unknown;
    listeners: Set<() => void>;
    dfsIndex?: number;
    dfsAncestorIndex?: number;
  }
  interface NativeEsmMeta {
    deps: string[];
    hasTla: boolean | undefined;
    tlaSource?: string;
  }

  const MAX_RETAINED_TLA_SOURCE = 1024 * 1024;
  const MAX_TOTAL_RETAINED_TLA_SOURCE = 8 * 1024 * 1024;
  let retainedTlaChars = 0;
  const syncEsmRecords = new Map<string, SyncEsmRecord>();
  const nativeEsmMeta = new Map<string, NativeEsmMeta>();
  const liveEsmNamespaces = new Map<string, Record<string, unknown>>();
  const nativeEsmErrors = new Map<string, unknown>();
  const esModuleWrappers = new WeakMap<object, Record<string, unknown>>();

  function deleteNativeEsmMeta(identity: string): void {
    const prev = nativeEsmMeta.get(identity);
    if (prev?.tlaSource !== undefined) {
      retainedTlaChars -= prev.tlaSource.length;
      prev.tlaSource = undefined;
    }
    nativeEsmMeta.delete(identity);
  }

  function setNativeEsmMeta(identity: string, meta: NativeEsmMeta): void {
    deleteNativeEsmMeta(identity);
    if (meta.tlaSource !== undefined) retainedTlaChars += meta.tlaSource.length;
    nativeEsmMeta.set(identity, meta);
  }

  function detectNativeEsmTla(source: string): boolean {
    try {
      return compileSyncEsm(source, { metadataOnly: true }).hasTopLevelAwait;
    } catch {
      // Let es-module-lexer or the browser report syntax or phase errors normally.
      return false;
    }
  }

  function hasNativeEsmTla(identity: string, seen = new Set<string>()): boolean {
    if (seen.has(identity)) return false;
    seen.add(identity);
    const info = nativeEsmMeta.get(identity);
    if (!info) return false;
    if (info.hasTla === undefined) {
      const src = info.tlaSource;
      if (src !== undefined) {
        retainedTlaChars -= src.length;
        info.tlaSource = undefined;
      }
      info.hasTla = src !== undefined ? detectNativeEsmTla(src) : false;
    }
    if (info.hasTla) return true;
    for (const dep of info.deps) {
      if (hasNativeEsmTla(dep, seen)) return true;
    }
    return false;
  }

  function markNativeEsmFailure(root: string, error: unknown): void {
    const seen = new Set<string>();
    const walk = (id: string): boolean => {
      if (seen.has(id) || liveEsmNamespaces.has(id)) return false;
      seen.add(id);
      const syncRec = syncEsmRecords.get(id);
      if (syncRec) return syncRec.state === 'failed';
      if (nativeEsmErrors.has(id)) return true;
      const info = nativeEsmMeta.get(id);
      if (!info) return modules.has(id);
      for (const dep of info.deps) {
        if (walk(dep)) break;
      }
      nativeEsmErrors.set(id, error);
      return true;
    };
    walk(root);
  }

  function toRequireExports(ns: Record<string, unknown>): unknown {
    if ('module.exports' in ns) return ns['module.exports'];
    if ('default' in ns && !('__esModule' in ns)) {
      let wrapped = esModuleWrappers.get(ns);
      if (!wrapped) {
        const names = [...Object.getOwnPropertyNames(ns), '__esModule'].sort();
        const getters = new Map<string, () => unknown>();
        for (const name of names) {
          getters.set(name, name === '__esModule' ? () => true : () => ns[name]);
        }
        wrapped = createModuleNamespace(names, getters);
        esModuleWrappers.set(ns, wrapped);
      }
      return wrapped;
    }
    return ns;
  }

  function sameOrigin(a: ExportOrigin, b: ExportOrigin): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'sync' && b.kind === 'sync') return a.rec === b.rec && a.binding === b.binding;
    if (a.kind === 'native' && b.kind === 'native')
      return a.identity === b.identity && a.name === b.name;
    return a.kind === 'namespace' && b.kind === 'namespace' && a.identity === b.identity;
  }

  function resolveSyncExport(
    target: SyncEsmRecord | string,
    name: string,
    seen = new Set<string>(),
  ): ExportOrigin | 'ambiguous' | null {
    const rec = typeof target === 'string' ? syncEsmRecords.get(target) : target;
    if (!rec) {
      if (typeof target !== 'string') return null;
      const ns = liveEsmNamespaces.get(target);
      return ns && name in ns ? { kind: 'native', identity: target, ns, name } : null;
    }
    const key = `${rec.isolated ? '\0' : ''}${rec.identity}\0${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (rec.kind !== 'module') {
      return rec.ownExportNames.includes(name) ? { kind: 'sync', rec, name, binding: name } : null;
    }
    const explicit = rec.exportMap!.get(name);
    if (explicit) {
      if (explicit.kind === 'local') {
        return { kind: 'sync', rec, name, binding: explicit.local ?? '*default*' };
      }
      const depId = rec.deps[explicit.importIndex!];
      if (explicit.kind === 'namespace') return { kind: 'namespace', identity: depId };
      return resolveSyncExport(depId, explicit.imported!, seen);
    }
    if (name === 'default') return null;
    let found: ExportOrigin | null = null;
    for (const imp of rec.compiled!.imports) {
      if (imp.kind !== 'reexport-all') continue;
      const hit = resolveSyncExport(rec.deps[imp.index], name, seen);
      if (hit === 'ambiguous') return 'ambiguous';
      if (hit) {
        if (!found) found = hit;
        else if (!sameOrigin(found, hit)) return 'ambiguous';
      }
    }
    return found;
  }

  function collectSyncExportNames(
    target: SyncEsmRecord | string,
    seen = new Set<string>(),
  ): string[] {
    const rec = typeof target === 'string' ? syncEsmRecords.get(target) : target;
    if (!rec) {
      if (typeof target !== 'string' || seen.has(target)) return [];
      seen.add(target);
      const ns = liveEsmNamespaces.get(target);
      return ns ? Object.getOwnPropertyNames(ns) : [];
    }
    const key = `${rec.isolated ? '\0' : ''}${rec.identity}`;
    if (seen.has(key)) return [];
    seen.add(key);
    if (rec.kind !== 'module') return rec.ownExportNames;
    const names = new Set(rec.ownExportNames);
    for (const imp of rec.compiled!.imports) {
      if (imp.kind !== 'reexport-all') continue;
      for (const n of collectSyncExportNames(rec.deps[imp.index], seen)) {
        if (n !== 'default') names.add(n);
      }
    }
    return [...names];
  }

  function assertResolvedExport(depId: string, specifier: string, imported: string): ExportOrigin {
    const hit = resolveSyncExport(depId, imported);
    if (hit === null) {
      throw new SyntaxError(
        `The requested module '${specifier}' does not provide an export named '${imported}'`,
      );
    }
    if (hit === 'ambiguous') {
      throw new SyntaxError(
        `The requested module '${specifier}' contains conflicting star exports for name '${imported}'`,
      );
    }
    return hit;
  }

  function buildSyncEsmFacade(rec: SyncEsmRecord): string {
    const idLit = JSON.stringify(rec.identity);
    const names = rec.linkedNames ?? [];
    if (rec.state === 'failed') {
      let facade = `${bridge}.loadSyncEsm(${idLit});\n`;
      for (let i = 0; i < names.length; i++) {
        facade += `let e${i}; export { e${i} as ${JSON.stringify(names[i])} };\n`;
      }
      return facade;
    }
    let facade = `const ns = ${bridge}.loadSyncEsm(${idLit});\n`;
    const updates: string[] = [];
    let idx = 0;
    for (const name of names) {
      const lit = JSON.stringify(name);
      const origin = rec.origins?.get(name);
      if (origin?.kind === 'native') {
        const nativeUrl = modules.get(origin.identity);
        if (nativeUrl) {
          facade += `export { ${JSON.stringify(origin.name)} as ${lit} } from ${JSON.stringify(nativeUrl)};\n`;
          continue;
        }
      }
      facade += `let e${idx} = ns[${lit}]; export { e${idx} as ${lit} };\n`;
      if (
        origin?.kind === 'sync' &&
        (origin.rec.kind === 'module' || origin.rec.kind === 'builtin')
      ) {
        updates.push(`e${idx} = ns[${lit}];`);
      }
      idx++;
    }
    if (updates.length > 0) {
      facade += `${bridge}.registerSyncEsm(${idLit}, () => { ${updates.join(' ')} });\n`;
    }
    return facade;
  }

  function evaluateSyncRecord(
    rec: SyncEsmRecord,
    stack: SyncEsmRecord[],
    counter: { next: number },
  ): Record<string, unknown> {
    if (rec.state === 'evaluated') return rec.ns!;
    if (rec.state === 'failed') throw rec.error;
    if (rec.state === 'evaluating') return rec.ns!;
    rec.state = 'evaluating';
    const index = counter.next++;
    rec.dfsIndex = index;
    rec.dfsAncestorIndex = index;
    stack.push(rec);
    if (rec.kind !== 'module') {
      const runLeaf = rec.evalLeaf;
      rec.evalLeaf = undefined;
      runLeaf?.();
    } else {
      ensureBridge();
      const compiled = rec.compiled!;
      const label = 'guest:' + encodeURI(decoder.decode(encoder.encode(rec.filename)));
      let code = compiled.code!;
      if (transport.compileContext) {
        code = transport.compileContext(code, rec.filename, {
          script: { name: label, lineOffset: 2 },
        });
      }
      const fn = new NativeFunction(...compiled.params, code + '\n//# sourceURL=' + label);
      const importHook = (slot: number) => {
        const depId = rec.deps[slot];
        const depRec = syncEsmRecords.get(depId);
        if (!depRec) return liveEsmNamespaces.get(depId)!;
        const depNs = evaluateSyncRecord(depRec, stack, counter);
        if (depRec.state === 'evaluating' && stack.includes(depRec)) {
          rec.dfsAncestorIndex = Math.min(rec.dfsAncestorIndex!, depRec.dfsAncestorIndex!);
        }
        return depNs;
      };
      const exportHook = (map: Record<string, () => unknown>) => {
        for (const key of Object.keys(map)) rec.getters.set(key, map[key]);
      };
      const notifyHook = () => {
        if (rec.state !== 'evaluated' || rec.listeners.size === 0) return;
        for (const refresh of rec.listeners) refresh();
      };
      const dynImportHook = (spec: unknown, opts?: unknown) =>
        importModule(rec.identity, spec, opts);
      try {
        fn.call(undefined, importHook, exportHook, notifyHook, meta(rec.identity), dynImportHook);
      } catch (error) {
        rewriteEsmRequireError(error);
        throw error;
      } finally {
        rec.compiled = { ...compiled, code: null };
      }
    }
    if (rec.dfsAncestorIndex === rec.dfsIndex) {
      for (;;) {
        const popped = stack.pop()!;
        popped.state = 'evaluated';
        if (popped === rec) break;
      }
    }
    return rec.ns!;
  }

  function loadEsmSync(
    rootIdentity: string,
    rootFilename: string,
    rootParent: string | undefined,
    rootHintFormat: string | null | undefined,
    rootPreloaded?: PreloadedSyncEsm,
  ): Record<string, unknown> {
    const added: SyncEsmRecord[] = [];
    const addedFormats = new Set<string>();
    const checkedLinked = new Set<SyncEsmRecord>();
    let sawTla = false;
    let pendingNativeError: { error: unknown } | undefined;

    const assertLinkedNotCyclic = (rec: SyncEsmRecord) => {
      if (checkedLinked.has(rec)) return;
      checkedLinked.add(rec);
      for (const depId of rec.deps) {
        const dep = syncEsmRecords.get(depId);
        if (!dep) continue;
        if (dep.state === 'evaluating') throw requireCycleError(dep.filename, rec.filename);
        if (dep.kind === 'commonjs' && !depId.startsWith('node:') && loadingCjs.has(dep.filename)) {
          throw requireCycleCjsError(dep.filename, rec.filename);
        }
        if (dep.state === 'linked') assertLinkedNotCyclic(dep);
      }
    };

    const registerRec = (rec: SyncEsmRecord) => {
      added.push(rec);
      if (!rec.isolated) {
        syncEsmRecords.set(rec.identity, rec);
        if (!moduleFormats.has(rec.identity)) {
          moduleFormats.set(rec.identity, rec.format);
          addedFormats.add(rec.identity);
        }
      }
    };

    const makeRec = (
      identity: string,
      kind: SyncEsmKind,
      format: string,
      filename: string,
      ownExportNames: string[],
      isolated = false,
    ): SyncEsmRecord => ({
      identity,
      kind,
      format,
      filename,
      isolated,
      deps: [],
      ownExportNames,
      getters: new Map(),
      state: 'unlinked',
      listeners: new Set(),
    });

    const visitSync = (
      identity: string,
      hintFormat: string | null | undefined,
      importAttributes: ImportAttributes,
      parentLabel: string | undefined,
      specForErr: string | undefined,
      preloaded: PreloadedSyncEsm | undefined,
      isRoot: boolean,
    ): SyncEsmRecord | null => {
      const isBuiltinId = identity.startsWith('node:');
      const isFileUrl = identity.startsWith('file:');
      const filename = isRoot
        ? rootFilename
        : isBuiltinId
          ? identity
          : isFileUrl
            ? fileURLToPath(identity)
            : identity;
      const isolated = preloaded?.isolated === true;

      if (!isolated) {
        const existing = syncEsmRecords.get(identity);
        if (existing) {
          if (!isRoot) validateImportAttributes(identity, existing.format, importAttributes, true);
          if (existing.state === 'evaluating') throw requireCycleError(filename, parentLabel);
          if (!isRoot && existing.kind === 'commonjs' && !isBuiltinId && loadingCjs.has(filename)) {
            throw requireCycleCjsError(specForErr ?? filename, parentLabel);
          }
          if (existing.state === 'linked') assertLinkedNotCyclic(existing);
          return existing;
        }
        if (modules.has(identity)) {
          const cachedFmt = moduleFormats.get(identity);
          if (!isRoot && cachedFmt !== undefined) {
            validateImportAttributes(identity, cachedFmt, importAttributes, true);
          }
          if (hasNativeEsmTla(identity)) {
            sawTla = true;
            return null;
          }
          if (nativeEsmErrors.has(identity)) {
            pendingNativeError ??= { error: nativeEsmErrors.get(identity) };
            return null;
          }
          if (liveEsmNamespaces.has(identity)) {
            if (
              !isRoot &&
              !isBuiltinId &&
              (cachedFmt === 'commonjs' || cachedFmt === 'commonjs-typescript') &&
              loadingCjs.has(filename)
            ) {
              throw requireCycleCjsError(specForErr ?? filename, parentLabel);
            }
            return null;
          }
          if (cachedFmt === 'module' || cachedFmt === 'module-typescript' || cachedFmt === 'json') {
            throw requireCycleError(filename, parentLabel);
          }
        }
        const mocked = pendingMockEsm.get(identity);
        if (mocked) {
          validateImportAttributes(identity, mocked.format, importAttributes);
          const ownNames = mocked.cjsLike
            ? [
                'default',
                'module.exports',
                ...[...new Set(mocked.keys)].filter(
                  (k) => k !== 'default' && k !== 'module.exports',
                ),
              ]
            : [...new Set(mocked.keys)];
          const rec = makeRec(identity, 'mock', mocked.format, filename, ownNames);
          rec.evalLeaf = () => {
            pendingMockEsm.delete(identity);
            const v = mocked.load();
            const obj = v as Record<string, unknown>;
            for (const key of ownNames) {
              if (mocked.cjsLike && (key === 'default' || key === 'module.exports')) {
                rec.getters.set(key, () => v);
              } else {
                const val = obj[key];
                rec.getters.set(key, () => val);
              }
            }
          };
          registerRec(rec);
          return rec;
        }
      }

      const loaded: LoadedEsmSource = preloaded
        ? {
            kind: 'module',
            format: preloaded.format,
            source: stripShebang(
              preloaded.format === 'module-typescript' && !preloaded.alreadyStripped
                ? stripTsSource(preloaded.source, isFileUrl ? filename : undefined)
                : preloaded.source,
            ),
            hooked: true,
          }
        : loadEsmSource(identity, hintFormat, importAttributes);

      if (loaded.kind === 'builtin') {
        const names = [...new Set(builtinExportNames(loaded.bare))].filter((n) => n !== 'default');
        const rec = makeRec(identity, 'builtin', 'builtin', filename, ['default', ...names]);
        rec.evalLeaf = () => {
          let value = builtins[loaded.bare];
          const snap = new Map<string, unknown>();
          const fill = () => {
            value = builtins[loaded.bare];
            const obj = value as Record<string, unknown> | null | undefined;
            for (const name of names) snap.set(name, obj?.[name]);
          };
          fill();
          rec.getters.set('default', () => value);
          for (const name of names) rec.getters.set(name, () => snap.get(name));
          registerBuiltinSync(() => {
            fill();
            if (rec.state === 'evaluated') {
              for (const refresh of rec.listeners) refresh();
            }
          });
        };
        registerRec(rec);
        return rec;
      }

      if (loaded.kind === 'json') {
        const parsed: unknown = JSON.parse(stripBOM(loaded.raw));
        const rec = makeRec(identity, 'json', 'json', filename, ['default']);
        rec.getters.set('default', () => parsed);
        registerRec(rec);
        return rec;
      }

      if (loaded.kind === 'commonjs') {
        if (!isRoot && !isBuiltinId && loadingCjs.has(filename)) {
          throw requireCycleCjsError(specForErr ?? filename, parentLabel);
        }
        ensureCjsLexerSync();
        const clean = loaded.source !== undefined ? stripShebang(loaded.source) : undefined;
        const rawNames =
          clean !== undefined
            ? cjsNamesFromSource(clean, filename, loaded.canResolveReexports)
            : cjsNames(filename);
        const exportedNames = [...new Set(rawNames)].filter(
          (n) => n !== 'default' && n !== 'module.exports',
        );
        const rec = makeRec(identity, 'commonjs', loaded.format, filename, [
          'default',
          'module.exports',
          ...exportedNames,
        ]);
        rec.evalLeaf = () => {
          let value: unknown;
          if (clean !== undefined) {
            preloadedCjs.set(identity, clean);
            value = loadHookedCjs(identity);
          } else {
            value = load(filename);
          }
          const snap = new Map<string, unknown>();
          for (const name of exportedNames) {
            snap.set(
              name,
              Object.hasOwn(value as object, name)
                ? (value as Record<string, unknown>)[name]
                : undefined,
            );
          }
          rec.getters.set('default', () => value);
          rec.getters.set('module.exports', () => value);
          for (const name of exportedNames) rec.getters.set(name, () => snap.get(name));
        };
        registerRec(rec);
        return rec;
      }

      const compiled = compileSyncEsm(loaded.source);
      if (compiled.hasTopLevelAwait) sawTla = true;
      const exportMap = new Map<string, SyncEsmExportBinding>();
      for (const b of compiled.exportBindings) exportMap.set(b.exported, b);
      const rec = makeRec(
        identity,
        'module',
        loaded.format,
        filename,
        compiled.exportNames,
        isolated,
      );
      rec.compiled = compiled;
      rec.exportMap = exportMap;
      registerRec(rec);
      for (const imp of compiled.imports) {
        const dep = applyEsmMock(resolveImportEntry(imp.specifier, identity, true, imp.attributes));
        rec.deps.push(dep.url);
        visitSync(
          dep.url,
          dep.format,
          dep.importAttributes,
          filename,
          imp.specifier,
          undefined,
          false,
        );
      }
      return rec;
    };

    try {
      const rootRec = inWalk(() =>
        visitSync(rootIdentity, rootHintFormat, {}, rootParent, undefined, rootPreloaded, true),
      );
      if (sawTla) throw requireAsyncError();
      if (pendingNativeError !== undefined) throw pendingNativeError.error;
      if (rootRec === null) return liveEsmNamespaces.get(rootIdentity)!;

      for (const rec of added) {
        if (rec.kind !== 'module') continue;
        for (const imp of rec.compiled!.imports) {
          const depId = rec.deps[imp.index];
          for (const b of imp.bindings) {
            if (b.kind !== 'namespace') assertResolvedExport(depId, imp.specifier, b.imported);
          }
          for (const re of imp.reexports) {
            if (re.imported !== null) assertResolvedExport(depId, imp.specifier, re.imported);
          }
        }
      }
      for (const rec of added) {
        const origins = new Map<string, ExportOrigin>();
        const nsGetters = new Map<string, () => unknown>();
        const linkedNames: string[] = [];
        for (const name of collectSyncExportNames(rec).sort()) {
          const origin = resolveSyncExport(rec, name);
          if (!origin || origin === 'ambiguous') continue;
          linkedNames.push(name);
          origins.set(name, origin);
          if (origin.kind === 'sync') {
            nsGetters.set(name, () => {
              const getter = origin.rec.getters.get(origin.name);
              if (!getter) {
                throw new ReferenceError(`Cannot access '${name}' before initialization`);
              }
              return getter();
            });
          } else if (origin.kind === 'native') {
            nsGetters.set(name, () => origin.ns[origin.name]);
          } else {
            const targetRec = syncEsmRecords.get(origin.identity);
            const targetLive = targetRec ? undefined : liveEsmNamespaces.get(origin.identity);
            nsGetters.set(name, () => (targetRec ? targetRec.ns! : targetLive!));
          }
        }
        rec.linkedNames = linkedNames;
        rec.origins = origins;
        rec.ns = createModuleNamespace(linkedNames, nsGetters);
        rec.state = 'linked';
      }

      const stack: SyncEsmRecord[] = [];
      try {
        return evaluateSyncRecord(rootRec, stack, { next: 0 });
      } catch (error) {
        for (const m of stack) {
          m.state = 'failed';
          m.error = error;
        }
        throw error;
      }
    } finally {
      for (const rec of added) {
        if (!rec.isolated && (rec.state === 'unlinked' || rec.state === 'linked')) {
          syncEsmRecords.delete(rec.identity);
          if (addedFormats.has(rec.identity)) moduleFormats.delete(rec.identity);
        }
      }
    }
  }

  async function prepare(
    identity: string,
    initialFormat: string | null | undefined,
    initialAttrs: ImportAttributes = {},
    nonce = '',
  ): Promise<{ url: string; pending: Map<string, string>; rollback: () => void }> {
    await initCjs();
    cjsLexerReady = true;
    const pending = new Map<string, string>();
    const added: string[] = [];
    const rollback = () => {
      for (const id of added) {
        modules.delete(id);
        preloadedCjs.delete(id);
        if (!syncEsmRecords.has(id)) {
          moduleFormats.delete(id);
          metadata.delete(id);
        }
        moduleIds.delete(id);
        unsettled.delete(id);
        mockLoaders.delete(id);
        pendingMockEsm.delete(id);
        deleteNativeEsmMeta(id);
        liveEsmNamespaces.delete(id);
        nativeEsmErrors.delete(id);
      }
      added.length = 0;
      pending.clear();
    };
    async function visit(
      identity: string,
      hintFormat: string | null | undefined,
      importAttributes: ImportAttributes = {},
    ): Promise<string> {
      const existing = modules.get(identity);
      if (existing) {
        const cachedFormat = moduleFormats.get(identity);
        if (cachedFormat !== undefined) {
          validateImportAttributes(identity, cachedFormat, importAttributes, true);
        }
        return existing;
      }
      const syncRec = syncEsmRecords.get(identity);
      if (syncRec && (syncRec.state === 'evaluated' || syncRec.state === 'failed')) {
        validateImportAttributes(identity, syncRec.format, importAttributes, true);
        const url = new URL(
          (nonce ? `g${nonce}/` : '') + encodeURIComponent(identity),
          transport.base,
        ).href;
        modules.set(identity, url);
        added.push(identity);
        unsettled.set(identity, { url, deps: [] });
        moduleFormats.set(identity, syncRec.format);
        pending.set(url, buildSyncEsmFacade(syncRec));
        return url;
      }
      const mocked = pendingMockEsm.get(identity);
      if (mocked) {
        validateImportAttributes(identity, mocked.format, importAttributes);
        const url = new URL(
          (nonce ? `g${nonce}/` : '') + encodeURIComponent(identity),
          transport.base,
        ).href;
        modules.set(identity, url);
        added.push(identity);
        unsettled.set(identity, { url, deps: [] });
        moduleFormats.set(identity, mocked.format);
        mockLoaders.set(identity, mocked.load);
        let facade = `const v = ${bridge}.loadMock(${JSON.stringify(identity)});\n`;
        if (mocked.cjsLike) {
          facade += 'export default v;\nexport { v as "module.exports" };\n';
          let idx = 0;
          for (const key of mocked.keys) {
            if (key === 'default' || key === 'module.exports') continue;
            facade += `const e${idx} = v[${JSON.stringify(key)}]; export { e${idx} as ${JSON.stringify(key)} };\n`;
            idx++;
          }
        } else {
          for (let idx = 0; idx < mocked.keys.length; idx++) {
            const key = mocked.keys[idx];
            facade += `const e${idx} = v[${JSON.stringify(key)}]; export { e${idx} as ${JSON.stringify(key)} };\n`;
          }
        }
        pending.set(url, facade + facadeSelfReg(identity, url));
        return url;
      }
      const isBuiltinId = identity.startsWith('node:');
      const isFileUrl = identity.startsWith('file:');
      const filename = isBuiltinId ? identity : isFileUrl ? fileURLToPath(identity) : identity;
      const url = new URL(
        (nonce ? `g${nonce}/` : '') + encodeURIComponent(identity),
        transport.base,
      ).href;
      modules.set(identity, url);
      added.push(identity);
      const unsettledEntry: UnsettledModule = { url, deps: [] };
      unsettled.set(identity, unsettledEntry);

      const loaded = loadEsmSource(identity, hintFormat, importAttributes);
      moduleFormats.set(identity, loaded.format);
      if (loaded.kind === 'builtin') {
        const exportedNames = [...new Set(builtinExportNames(loaded.bare))].filter(
          (name) => name !== 'default',
        );
        let facade = `let value = ${bridge}.loadBuiltin(${JSON.stringify(filename)}); export { value as default };\n`;
        for (const [index, name] of exportedNames.entries()) {
          facade += `let e${index} = value?.[${JSON.stringify(name)}]; export { e${index} as ${JSON.stringify(name)} };\n`;
        }
        const updates = exportedNames
          .map((name, index) => `e${index} = value?.[${JSON.stringify(name)}];`)
          .join(' ');
        facade += `${bridge}.registerBuiltinSync(() => { value = ${bridge}.loadBuiltin(${JSON.stringify(filename)}); ${updates} });\n`;
        pending.set(url, facade + facadeSelfReg(identity, url));
        return url;
      }
      if (loaded.kind === 'json') {
        pending.set(url, emitJsonModule(loaded.raw, identity, url));
        return url;
      }
      if (loaded.kind === 'commonjs') {
        if (loaded.source !== undefined) {
          const clean = stripShebang(loaded.source);
          const names = cjsNamesFromSource(clean, filename, loaded.canResolveReexports);
          preloadedCjs.set(identity, clean);
          pending.set(
            url,
            buildCjsFacade(
              `${bridge}.loadHooked(${JSON.stringify(identity)})`,
              names,
              identity,
              url,
            ),
          );
        } else {
          pending.set(
            url,
            buildCjsFacade(
              `${bridge}.load(${JSON.stringify(filename)})`,
              cjsNames(filename),
              identity,
              url,
            ),
          );
        }
        return url;
      }

      let source = loaded.source;
      // Avoid running acorn on the native import() hot path; defer TLA parsing
      // until require() visits a module whose source actually contains `await`.
      const maybeAwait = source.includes('await') && /\bawait\b/.test(source);
      const nativeMeta: NativeEsmMeta = {
        deps: unsettledEntry.deps,
        hasTla: maybeAwait ? undefined : false,
      };
      if (maybeAwait) {
        if (
          source.length <= MAX_RETAINED_TLA_SOURCE &&
          retainedTlaChars + source.length <= MAX_TOTAL_RETAINED_TLA_SOURCE
        ) {
          nativeMeta.tlaSource = source;
        } else {
          // Compute eagerly instead of pinning unbounded source or re-reading a
          // file that may be modified or deleted after import().
          nativeMeta.hasTla = detectNativeEsmTla(source);
        }
      }
      setNativeEsmMeta(identity, nativeMeta);

      const moduleId = nextModuleId++;
      moduleIds.set(identity, moduleId);
      const linked: number[] = [];
      source =
        transport.compileContext?.(source, filename, {
          module: moduleId,
          script: { name: url, lineOffset: 0 },
        }) ?? source;
      const [imports] = await parse(source, filename);
      const edits: { start: number; end: number; text: string }[] = [];
      for (const item of imports) {
        if (item.t === 1 && typeof item.n === 'string') {
          let depAttrs: ImportAttributes = {};
          if (item.a >= 0) {
            const between = source
              .slice(item.e + 1, item.a)
              .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n\r]*/g, '')
              .trim();
            if (between !== 'with') {
              throw new SyntaxError(`Unexpected import attribute keyword "${between}"`);
            }
            depAttrs = parseStaticImportAttributes(source.slice(item.a, item.se));
          }
          const dependency = applyEsmMock(resolveImportEntry(item.n, identity, true, depAttrs));
          unsettledEntry.deps.push(dependency.url);
          const target = await visit(
            dependency.url,
            dependency.format,
            dependency.importAttributes,
          );
          const dependencyId = moduleIds.get(dependency.url);
          if (dependencyId !== undefined) linked.push(dependencyId);
          edits.push({
            start: item.s - 1,
            end: item.a >= 0 ? item.se : item.e + 1,
            text: JSON.stringify(target),
          });
        } else if (item.t === 2) {
          edits.push({
            start: item.ss,
            end: item.d,
            text: `${bridge}.import.bind(null,${JSON.stringify(identity)})`,
          });
        } else if (item.t === 3) {
          edits.push({
            start: item.s,
            end: item.e,
            text: `${bridge}.meta(${JSON.stringify(identity)})`,
          });
        } else {
          throw fault('ENOSYS', 'Source/defer imports are not yet supported');
        }
      }
      if (edits.length > 0) transport.compileContext?.adjust?.(url, source, edits);
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
      }
      transport.moduleContext?.link(moduleId, linked);
      source += buildEsmNamespaceRegistration(source, url, `${bridge}.registerEsm`, identity);
      pending.set(url, source);
      return url;
    }
    try {
      const url = await visit(identity, initialFormat, initialAttrs);
      return { url, pending, rollback };
    } catch (error) {
      rollback();
      throw error;
    }
  }
  function applyEsmMock(resolved: {
    url: string;
    format?: string | null;
    importAttributes: ImportAttributes;
  }): { url: string; format?: string | null; importAttributes: ImportAttributes } {
    if (activeMocks.size === 0) return resolved;
    const mock = activeMocks.get(resolved.url);
    if (!mock) return resolved;
    const fmt =
      resolved.format ??
      (resolved.url.startsWith('node:')
        ? 'builtin'
        : resolved.url.startsWith('file:')
          ? inferMockFileFormat(fileURLToPath(resolved.url))
          : 'module');
    const esm = mock.getEsm(fmt);
    if (!modules.has(esm.identity) && !syncEsmRecords.has(esm.identity)) {
      pendingMockEsm.set(esm.identity, {
        format: fmt,
        keys: esm.keys,
        cjsLike: esm.cjsLike,
        load: esm.load,
      });
    }
    return { url: esm.identity, format: fmt, importAttributes: resolved.importAttributes };
  }
  const bridgeApi = {
    import: importModule,
    load,
    loadBuiltin: (id: string) => builtins[id.slice(5)],
    loadHooked: loadHookedCjs,
    loadMock: (identity: string) => {
      const loaderFn = mockLoaders.get(identity);
      mockLoaders.delete(identity);
      pendingMockEsm.delete(identity);
      if (!loaderFn) throw fault('EPROTO', `Missing module mock for ${identity}`);
      return loaderFn();
    },
    loadSyncEsm: (identity: string) => {
      const rec = syncEsmRecords.get(identity);
      if (!rec) throw fault('EPROTO', `Missing sync ESM record for ${identity}`);
      if (rec.state === 'failed') throw rec.error;
      return rec.ns!;
    },
    registerSyncEsm: (identity: string, refresh: () => void) => {
      const rec = syncEsmRecords.get(identity);
      if (!rec?.origins) return;
      const seen = new Set<SyncEsmRecord>();
      for (const origin of rec.origins.values()) {
        if (
          origin.kind === 'sync' &&
          (origin.rec.kind === 'module' || origin.rec.kind === 'builtin') &&
          !seen.has(origin.rec)
        ) {
          seen.add(origin.rec);
          origin.rec.listeners.add(refresh);
        }
      }
    },
    registerEsm: (identity: string, ns: Record<string, unknown>) => {
      nativeEsmErrors.delete(identity);
      liveEsmNamespaces.set(identity, ns);
    },
    begin,
    meta,
    registerBuiltinSync,
  };
  function ensureBridge(): void {
    if (!Object.hasOwn(globalThis, bridgeKey)) {
      Object.defineProperty(globalThis, bridgeKey, {
        value: bridgeApi,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    }
  }
  async function importModule(parent: string, id: unknown, options?: unknown): Promise<unknown> {
    const specifier = typeof id === 'string' ? id : `${id as string}`;
    const runImport = async (): Promise<unknown> => {
      const importAttributes = parseDynamicImportOptions(options);
      ensureBridge();
      const resolved = applyEsmMock(resolveImportEntry(specifier, parent, true, importAttributes));
      return importModuleResolved(resolved);
    };
    const dc = getLoadedDiagnosticsChannel();
    const tc = dc?.tracingChannel('module.import');
    if (!tc || !tc.hasSubscribers) return runImport();
    return tc.tracePromise(runImport, {
      parentURL: toParentURL(parent),
      url: specifier,
    });
  }
  const evaluationAttrs = new WeakMap<Promise<unknown>, ImportAttributes>();
  function sameAttrs(a: ImportAttributes, b: ImportAttributes): boolean {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    for (const k of ka) if (!Object.hasOwn(b, k) || a[k] !== b[k]) return false;
    return true;
  }
  async function importModuleResolved(resolved: {
    url: string;
    format?: string | null;
    importAttributes: ImportAttributes;
  }): Promise<unknown> {
    ensureBridge();
    const identity = resolved.url;
    const cachedFormat = moduleFormats.get(identity);
    if (cachedFormat !== undefined) {
      validateImportAttributes(identity, cachedFormat, resolved.importAttributes, true);
    }
    const syncHit = syncEsmRecords.get(identity);
    if (syncHit && syncHit.kind === 'module') {
      if (syncHit.state === 'evaluated') return syncHit.ns!;
      if (syncHit.state === 'failed') throw syncHit.error;
    }
    const existing = evaluations.get(identity);
    if (existing) {
      if (cachedFormat !== undefined) return existing;
      const existingAttrs = evaluationAttrs.get(existing);
      if (existingAttrs && sameAttrs(existingAttrs, resolved.importAttributes)) return existing;
      try {
        const ns = await existing;
        const fmt = moduleFormats.get(identity);
        if (fmt !== undefined)
          validateImportAttributes(identity, fmt, resolved.importAttributes, true);
        return ns;
      } catch (error) {
        const fmt = moduleFormats.get(identity);
        if (fmt !== undefined) {
          validateImportAttributes(identity, fmt, resolved.importAttributes, true);
          throw error;
        }
        if (evaluations.get(identity) === existing) throw error;
        return importModuleResolved(resolved);
      }
    }
    const evaluation = nextEvaluation++;
    const nonce = crypto.randomUUID().replaceAll('-', '');
    let loadTracked = true;
    activeLoads++;
    const endLoad = (ok: boolean) => {
      if (!loadTracked) return;
      loadTracked = false;
      if (ok) settleOk(identity);
      else needsCleanup = true;
      activeLoads--;
      maybeCleanupFailed();
    };
    loadEnds.set(evaluation, () => endLoad(true));
    // Synchronous with the guest's import() call, so this is the importer's frame.
    transport.moduleContext?.open(evaluation);
    loading.set(evaluation, transport.retain());
    const start = new URL(`@start/${nonce}`, transport.base);
    const wrapper = new URL(`@load/${nonce}`, transport.base);
    const task = preparation.then(async () => {
      const settled = syncEsmRecords.get(identity);
      if (
        settled &&
        settled.kind === 'module' &&
        (settled.state === 'evaluated' || settled.state === 'failed')
      ) {
        validateImportAttributes(identity, settled.format, resolved.importAttributes, true);
        return null;
      }
      const prep = await prepare(identity, resolved.format, resolved.importAttributes, nonce);
      const batch: [string, string][] = [...prep.pending].map(([u, s]) => [new URL(u).pathname, s]);
      // Bundling start/wrapper with pending makes host admission all-or-nothing,
      // so wrapper E2BIG cannot strand unlinked dependency URLs and quota.
      batch.push(
        [start.pathname, `${bridge}.begin(${evaluation});`],
        [
          wrapper.pathname,
          `import ${JSON.stringify(start.href)}; import * as namespace from ${JSON.stringify(prep.url)}; export { namespace };`,
        ],
      );
      try {
        await transport.publish(batch);
      } catch (error) {
        prep.rollback();
        throw error;
      }
      return wrapper.href;
    });
    // Serialize preparation and publication, not evaluation: a graph may itself await a dynamic import.
    preparation = task.then(
      () => undefined,
      () => undefined,
    );
    const entry: { promise?: Promise<unknown> } = {};
    const result = (async () => {
      let published = false;
      try {
        const href = await task;
        if (href === null) {
          endLoad(true);
          const settled = syncEsmRecords.get(identity)!;
          if (settled.state === 'failed') throw settled.error;
          return settled.ns!;
        }
        published = true;
        // The first dependency runs only after the browser has linked the whole
        // graph. begin() releases import I/O ownership there; pending guest promises
        // alone must not act like live handles. The real namespace retains its identity.
        const namespace: unknown = await import(href);
        // begin() already ran in start; this is idempotent defense-in-depth.
        endLoad(true);
        if (!record(namespace)) throw fault('EPROTO', 'Invalid module namespace');
        return namespace.namespace;
      } catch (error) {
        if (loadTracked && evaluations.get(identity) === entry.promise)
          evaluations.delete(identity);
        if (resolved.format === 'module' || moduleFormats.get(identity) === 'module') {
          rewriteEsmRequireError(error);
        }
        if (!loadTracked && published) {
          markNativeEsmFailure(identity, error);
        }
        throw error;
      } finally {
        if (published) transport.unpublish?.([start.pathname, wrapper.pathname]);
        loadEnds.delete(evaluation);
        endLoad(false);
        transport.moduleContext?.close(evaluation);
        release(evaluation);
      }
    })();
    entry.promise = result;
    evaluationAttrs.set(result, { ...resolved.importAttributes });
    evaluations.set(identity, result);
    return result;
  }
  /**
   * `failed` receives a throw from the preloads or a CommonJS entry in the same
   * turn, before any reaction the entry queued, which is when Node raises it.
   * An ESM entry's failure rejects the returned promise instead.
   */
  async function run(
    filename: string,
    cwd: string,
    failed: (error: unknown) => void,
    runOptions?: {
      isEval?: boolean;
      forceEsm?: boolean;
      evalPrint?: boolean;
      onEvalPrint?: (value: unknown) => void;
    },
  ): Promise<void> {
    // This realm belongs to one guest process. Native ESM resolves globals in
    // that realm, as does CJS through its ordinary five-argument wrapper.
    // Every function constructor routes dynamic import() through the loader
    // bridge (and lowers async syntax when compileContext is enabled).
    {
      const compile = transport.compileContext;
      const install = (Native: FunctionConstructor, global: boolean) => {
        // biome-ignore lint/complexity/useArrowFunction: must be constructible via new Function
        const Context = function (...args: unknown[]) {
          const original = new Native(...args.map(String));
          let wrappedSource = 'return (' + original.toString() + ');';
          let needsWrap = false;
          if (compile) {
            wrappedSource = compile(wrappedSource, 'Function', { generated: true });
            needsWrap = true;
          }
          const rewritten = rewriteDynamicImports(wrappedSource, '');
          if (rewritten.changed) {
            wrappedSource = rewritten.source;
            needsWrap = true;
          }
          return needsWrap ? new NativeFunction(wrappedSource)() : original;
        };
        Context.prototype = Native.prototype;
        Object.defineProperty(Context, 'name', { configurable: true, value: Native.name });
        Object.defineProperty(Context, 'length', { configurable: true, value: 1 });
        Object.defineProperty(Native.prototype, 'constructor', {
          configurable: true,
          writable: global,
          value: Context,
        });
        if (global)
          Object.defineProperty(globalThis, 'Function', {
            configurable: true,
            writable: true,
            value: Context,
          });
      };
      install(NativeFunction, true);
      // Reachable only through a function's prototype chain. Guest async
      // functions are lowered, but runtime-provided ones expose these.
      for (const sample of [function* () {}, async () => {}, async function* () {}])
        install(Object.getPrototypeOf(sample).constructor, false);
    }
    Object.assign(globalThis, globals, {
      Buffer: 'Buffer' in globals ? globals.Buffer : Buffer,
      global: globalThis,
    });
    ensureBridge();
    const isEval = runOptions?.isEval === true;
    const forceEsm = runOptions?.forceEsm === true;
    if (!isEval) {
      updateArgv1(path.isAbsolute(filename) ? filename : path.resolve(cwd, filename));
    }
    let esmTarget: string | undefined;
    try {
      for (const preload of startup.preloads) load(preload, path.join(cwd, '__preload__.cjs'));
      if (isEval && forceEsm) {
        esmTarget = filename;
      } else if (isEval) {
        const evalTarget = path.isAbsolute(filename) ? filename : path.resolve(cwd, filename);
        forceCjsTarget = evalTarget;
        if (runOptions?.evalPrint) {
          forceEvalPrintTarget = evalTarget;
          evalPrintHasValue = false;
          evalPrintValue = undefined;
        }
        try {
          load(filename, '/entry.cjs');
        } finally {
          forceCjsTarget = undefined;
          forceEvalPrintTarget = undefined;
        }
        if (runOptions?.evalPrint && evalPrintHasValue) {
          const val = evalPrintValue;
          evalPrintHasValue = false;
          evalPrintValue = undefined;
          runOptions.onEvalPrint?.(val);
        }
        return;
      } else {
        let probe: string | undefined;
        try {
          probe = resolve(filename, '/entry.cjs');
        } catch {
          probe = undefined;
        }
        if (probe && !probe.startsWith('node:') && isStaticEsm(probe)) {
          esmTarget = probe;
        } else {
          let switched: string | undefined;
          mainEsmFallback = (target) => {
            switched = target;
          };
          try {
            Module._load(filename, null, true);
          } finally {
            mainEsmFallback = undefined;
          }
          if (switched === undefined) return;
          esmTarget = switched;
        }
      }
    } catch (error) {
      failed(error);
      return;
    }
    // Node appends `[eval1]` to the encoded cwd file URL without percent-encoding its brackets.
    const entrySpec = hasUrlScheme(esmTarget)
      ? esmTarget
      : isEval && forceEsm
        ? `${pathToFileURL(path.dirname(esmTarget)).href.replace(/\/$/, '')}/${path.basename(esmTarget)}`
        : pathToFileURL(esmTarget).href;
    const resolved =
      isEval && forceEsm
        ? { url: entrySpec, format: 'module' as const, importAttributes: {} }
        : resolveImportEntry(entrySpec, undefined, true, {});
    if (!isEval) entryURL = resolved.url;
    await importModuleResolved(applyEsmMock(resolved));
  }
  const moduleMocks = {
    resolve(
      specifier: string,
      callerFile: string,
    ): {
      url: string;
      format: string;
      cjsUrl?: string;
    } {
      const res = resolveImportEntry(specifier, callerFile, true, {});
      const format =
        res.format ??
        (res.url.startsWith('node:')
          ? 'builtin'
          : res.url.startsWith('file:')
            ? inferMockFileFormat(fileURLToPath(res.url))
            : 'module');
      let cjsUrl: string | undefined;
      if (!res.url.startsWith('node:') && !hasUrlScheme(specifier)) {
        try {
          const cjs = resolveCjs(specifier, callerFile);
          if (cjs.url !== res.url) cjsUrl = cjs.url;
        } catch {
          // ESM-only exports or specifiers are fine.
        }
      }
      return { url: res.url, format, cjsUrl };
    },
    has: (url: string) => activeMocks.has(url),
    install(urls: readonly string[], entry: ModuleMockEntry): () => void {
      const saved: Array<{ fp: string; had: boolean; mod: Module | undefined }> = [];
      for (const u of urls) {
        activeMocks.set(u, entry);
        if (u.startsWith('file:')) {
          const fp = fileURLToPath(u);
          if (!saved.some((s) => s.fp === fp)) {
            saved.push({ fp, had: Object.hasOwn(cache, fp), mod: cache[fp] });
            delete cache[fp];
          }
        }
      }
      return () => {
        for (const u of urls) {
          if (activeMocks.get(u) === entry) activeMocks.delete(u);
        }
        for (const s of saved) {
          if (s.had && s.mod) cache[s.fp] = s.mod;
          else delete cache[s.fp];
        }
      };
    },
    cleanupEsm(identities: readonly string[]): void {
      const toUnpublish: string[] = [];
      for (const id of identities) {
        if (activeLoads !== 0 || unsettled.has(id)) continue;
        const u = modules.get(id);
        pendingMockEsm.delete(id);
        if (syncEsmRecords.delete(id)) moduleFormats.delete(id);
        deleteNativeEsmMeta(id);
        liveEsmNamespaces.delete(id);
        nativeEsmErrors.delete(id);
        if (u) {
          modules.delete(id);
          moduleFormats.delete(id);
          evaluations.delete(id);
          mockLoaders.delete(id);
          try {
            toUnpublish.push(new URL(u).pathname);
          } catch {
            // Ignore malformed URL.
          }
        }
      }
      if (toUnpublish.length > 0) transport.unpublish?.(toUnpublish);
    },
  };
  return { load, import: importModule, run, invalidateFsCache, moduleMocks };
}
