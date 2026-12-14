import { Buffer } from 'buffer';
import { init as initCjs, parse as parseCjs } from 'cjs-module-lexer';
import { parse } from 'es-module-lexer/js';
import path from 'path-browserify';
import { exports as resolveExports, imports as resolveImports } from 'resolve.exports';
import { builtinModules, isBuiltin } from './builtin-modules';
import { createModuleExtras } from './builtins/module-extras';
import type { parseExecArgv } from './exec-argv';
import { fileURLToPath, pathToFileURL } from './file-url';
import {
  parseDynamicImportOptions,
  parseStaticImportAttributes,
  validateImportAttributes,
} from './import-attributes';
import { type ImportAttributes, createModuleHookRegistry } from './module-hooks';
import { invalidArgType, invalidArgValue } from './node-errors';
import { decoder, encoder, fault, record } from './protocol';
import { stripTypeScriptTypes } from './strip-types';
import { type ScopeHolder, createVm } from './vm-context';

// Capture before guest globals can replace eval. Calling this alias evaluates in
// the dedicated process realm without closing over loader or caller variables.
const evaluateScript = globalThis.eval;
const NativeFunction = globalThis.Function;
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
    /** Monotonic counter bumped on any local VFS mutation or sync child exit. */
    getFsVersion?: () => number;
    /** Schedules an unretained next-turn reset so async host/sibling writes become visible. */
    scheduleCacheReset?: (reset: () => void) => void;
    publish: (modules: [string, string][]) => Promise<void>;
    unpublish?: (paths: string[]) => void;
    retain: () => () => void;
  },
  startup: ReturnType<typeof parseExecArgv>,
) {
  const cache: Record<string, Module> = Object.create(null);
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
    return stripTypeScriptTypes(raw, { mode: 'strip' });
  };
  const emitJsonModule = (raw: string) =>
    `export default JSON.parse(${JSON.stringify(JSON.stringify(JSON.parse(raw)))});\n`;
  const toParentURL = (parent: string) =>
    hasUrlScheme(parent) ? parent : pathToFileURL(parent).href;
  const cjsConditions = () => ['node', 'require', ...startup.conditions];
  const esmConditions = () => ['node', 'import', ...startup.conditions];

  type StatKind = 'file' | 'other' | 'missing';
  const statCache = new Map<string, StatKind>();
  const manifestCache = new Map<string, unknown>();
  const realpathCache = new Map<string, string>();
  const getFsVersion = transport.getFsVersion;
  const scheduleCacheReset = transport.scheduleCacheReset;
  let cachedFsVersion = getFsVersion ? getFsVersion() : 0;
  let cacheDirty = false;
  let resetScheduled = false;
  let walkDepth = 0;

  function invalidateFsCache(): void {
    if (!cacheDirty) return;
    statCache.clear();
    manifestCache.clear();
    realpathCache.clear();
    cacheDirty = false;
  }

  function syncFsCache(): void {
    if (!getFsVersion) return;
    const version = getFsVersion();
    if (version !== cachedFsVersion) {
      cachedFsVersion = version;
      invalidateFsCache();
    }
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
    if (cacheable) {
      syncFsCache();
      const hit = statCache.get(name);
      if (hit !== undefined) return hit;
    }
    try {
      const stat = fs.statSync(name);
      const kind: StatKind =
        record(stat) && typeof stat.isFile === 'function' && stat.isFile() ? 'file' : 'other';
      if (cacheable) setBounded(statCache, name, kind);
      return kind;
    } catch (error) {
      if (record(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        if (cacheable) setBounded(statCache, name, 'missing');
        return 'missing';
      }
      throw error;
    }
  }

  const isFile = (name: string) => statKind(name) === 'file';

  const pathExists = (name: string): boolean => {
    try {
      return statKind(name) !== 'missing';
    } catch {
      return Boolean(fs.existsSync(name));
    }
  };

  const readManifest = (manifest: string): unknown => {
    const cacheable = isCacheablePath(manifest);
    if (cacheable) {
      syncFsCache();
      if (manifestCache.has(manifest)) return manifestCache.get(manifest);
    }
    const pkg: unknown = JSON.parse(String(fs.readFileSync(manifest, 'utf8')));
    if (cacheable) setBounded(manifestCache, manifest, pkg);
    return pkg;
  };

  const cachedRealpath = (target: string): string => {
    const cacheable = isCacheablePath(target);
    if (cacheable) {
      syncFsCache();
      const hit = realpathCache.get(target);
      if (hit !== undefined) return hit;
    }
    const real = String(fs.realpathSync(target));
    if (cacheable) setBounded(realpathCache, target, real);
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

  function file(candidate: string, mode: 'require' | 'import'): string | undefined {
    // ESM legacy package lookup is independent of CommonJS extension hooks.
    const suffixes = mode === 'require' ? Object.keys(extensions) : ['.js', '.json', '.node'];
    return [candidate, ...suffixes.map((extension) => candidate + extension)].find(isFile);
  }
  function directory(candidate: string, mode: 'require' | 'import'): string | undefined {
    const manifest = path.join(candidate, 'package.json');
    if (isFile(manifest)) {
      const pkg = readManifest(manifest);
      if (record(pkg) && typeof pkg.main === 'string') {
        const main = path.resolve(candidate, pkg.main);
        const found = file(main, mode) ?? file(path.join(main, 'index'), mode);
        if (found) return found;
      }
    }
    return file(path.join(candidate, 'index'), mode);
  }
  function esmFile(candidate: string): string | undefined {
    const kind = statKind(candidate);
    if (kind === 'file') return candidate;
    if (kind === 'other')
      throw fault('ERR_UNSUPPORTED_DIR_IMPORT', `Directory import is not supported: ${candidate}`);
    return undefined;
  }
  function resolve(
    id: string,
    parent: string,
    mode: 'require' | 'import' = 'require',
    mustExist = true,
  ): string {
    return inWalk(() => {
      const resolved = resolvePath(id, parent, mode, mustExist);
      // CommonJS identity and relative imports follow the real file, including
      // package bin symlinks. ESM canonicalizes its file URL separately.
      return mode === 'require' && !resolved.startsWith('node:')
        ? cachedRealpath(resolved)
        : resolved;
    });
  }
  function resolvePath(
    id: string,
    parent: string,
    mode: 'require' | 'import',
    mustExist: boolean,
  ): string {
    const builtin = id.replace(/^node:/, '');
    if (Object.hasOwn(builtins, builtin) && isBuiltin(id)) return 'node:' + builtin;
    if (id.startsWith('node:')) throw fault('ENOSYS', `Unsupported builtin ${id}`);
    if (id.startsWith('#')) {
      let dir = path.dirname(parent);
      while (path.basename(dir) !== 'node_modules') {
        const manifest = path.join(dir, 'package.json');
        if (isFile(manifest)) {
          const pkg = readManifest(manifest);
          let target: string | undefined;
          try {
            if (record(pkg))
              target = resolveImports(pkg, id, {
                require: mode === 'require',
                conditions: startup.conditions,
              })?.[0];
          } catch {
            throw fault('ERR_PACKAGE_IMPORT_NOT_DEFINED', `Package does not import ${id}`);
          }
          if (!target)
            throw fault('ERR_PACKAGE_IMPORT_NOT_DEFINED', `Package does not import ${id}`);
          if (!target.startsWith('./')) {
            if (target.startsWith('.') || target.startsWith('/') || target.includes(':'))
              throw fault('ERR_INVALID_PACKAGE_TARGET', `Invalid import target for ${id}`);
            if (target.startsWith('#'))
              throw fault('ENOSYS', 'Indirect private import aliases are not implemented');
            const resolved = resolve(target, manifest, mode, mustExist);
            // Match the pinned Node 22.18 CJS private-import behavior: builtin
            // aliases are accepted by ESM, but CJS rejects their non-file URL.
            if (mode === 'require' && resolved.startsWith('node:'))
              throw Object.assign(new TypeError('The URL must be of scheme file'), {
                code: 'ERR_INVALID_URL_SCHEME',
              });
            return resolved;
          }
          const resolved = path.resolve(dir, target);
          if (
            !resolved.startsWith(dir === '/' ? '/' : dir + '/') ||
            target.split('/').includes('node_modules')
          )
            throw fault('ERR_INVALID_PACKAGE_TARGET', `Import escapes package: ${id}`);
          if (mode === 'import' && !mustExist) return resolved;
          if (mode === 'import' ? esmFile(resolved) : isFile(resolved)) return resolved;
          throw fault(
            mode === 'import' ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND',
            `Cannot find import target ${id}`,
          );
        }
        if (dir === '/') break;
        dir = path.dirname(dir);
      }
      throw fault('ERR_PACKAGE_IMPORT_NOT_DEFINED', `Package does not import ${id}`);
    }
    if (id.startsWith('.') || id.startsWith('/')) {
      const candidate = path.resolve(path.dirname(parent), id);
      const found =
        mode === 'import'
          ? esmFile(candidate)
          : (file(candidate, mode) ?? directory(candidate, mode));
      if (found) return found;
    } else {
      let dir = path.dirname(parent);
      const packageName = id.startsWith('@')
        ? id.split('/').slice(0, 2).join('/')
        : id.split('/')[0];
      for (;;) {
        const nodeModulesDir = path.join(dir, 'node_modules');
        if (statKind(nodeModulesDir) !== 'other') {
          if (dir === '/') break;
          dir = path.dirname(dir);
          continue;
        }
        const packageRoot = path.join(nodeModulesDir, packageName);
        const manifest = path.join(packageRoot, 'package.json');
        if (isFile(manifest)) {
          const pkg = readManifest(manifest);
          if (record(pkg) && Object.hasOwn(pkg, 'exports')) {
            let targets: string[] | undefined;
            try {
              targets =
                resolveExports(pkg, '.' + id.slice(packageName.length), {
                  require: mode === 'require',
                  conditions: startup.conditions,
                }) || undefined;
            } catch {
              throw fault('ERR_PACKAGE_PATH_NOT_EXPORTED', `Package does not export ${id}`);
            }
            const target = targets?.[0];
            if (!target || !target.startsWith('./'))
              throw fault('ERR_INVALID_PACKAGE_TARGET', `Invalid export for ${id}`);
            const resolved = path.resolve(packageRoot, target);
            if (!resolved.startsWith(packageRoot + '/'))
              throw fault('ERR_INVALID_PACKAGE_TARGET', `Export escapes package: ${id}`);
            if (mode === 'import' && !mustExist) return resolved;
            if (mode === 'import' ? esmFile(resolved) : isFile(resolved)) return resolved;
            throw fault(
              mode === 'import' ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND',
              `Cannot find exported module ${id}`,
            );
          }
        }
        const candidate = path.join(dir, 'node_modules', id);
        if (mode === 'import' && id !== packageName && !mustExist && pathExists(packageRoot))
          return candidate;
        const found =
          mode === 'import' && id !== packageName
            ? esmFile(candidate)
            : (file(candidate, mode) ?? directory(candidate, mode));
        if (found) return found;
        if (dir === '/') break;
        dir = path.dirname(dir);
      }
    }
    throw fault(
      mode === 'import' ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND',
      `Cannot find module '${id}'`,
    );
  }
  function packageTypeIsModule(filename: string): boolean {
    return inWalk(() => {
      let dir = path.dirname(filename);
      for (;;) {
        const manifest = path.join(dir, 'package.json');
        if (isFile(manifest)) {
          const pkg = readManifest(manifest);
          return record(pkg) && pkg.type === 'module';
        }
        if (dir === '/' || path.basename(dir) === 'node_modules') return false;
        dir = path.dirname(dir);
      }
    });
  }
  function isEsm(filename: string): boolean {
    if (filename.endsWith('.mjs') || filename.endsWith('.mts')) return true;
    if (filename.endsWith('.cjs') || filename.endsWith('.cts')) return false;
    if (filename.endsWith('.js')) return packageTypeIsModule(filename);
    if (filename.endsWith('.ts')) {
      if (packageTypeIsModule(filename)) return true;
      if (!isFile(filename)) return false;
      const stripped = stripTsSource(String(fs.readFileSync(filename, 'utf8')), filename);
      const [, , , hasModuleSyntax] = parse(stripped.replace(/^#![^\n]*/, ''), filename);
      return hasModuleSyntax;
    }
    return false;
  }
  function inferFileFormat(filename: string): string {
    if (filename.startsWith('node:')) return 'builtin';
    if (filename.endsWith('.json')) return 'json';
    if (filename.endsWith('.node')) return 'addon';
    if (isTypeScriptFile(filename)) {
      return isEsm(filename) ? 'module-typescript' : 'commonjs-typescript';
    }
    return isEsm(filename) ? 'module' : 'commonjs';
  }
  function defaultResolveImport(id: string, parent: string, mustExist = true): string {
    return inWalk(() => {
      if (id.startsWith('node:') || (Object.hasOwn(builtins, id) && isBuiltin(id)))
        return resolve(id, '/entry.cjs');
      const parentURL = toParentURL(parent);
      const direct = id.startsWith('.') || id.startsWith('/') || hasUrlScheme(id);
      let url: URL;
      if (direct) url = new URL(id, parentURL);
      else {
        const resolved = resolve(id, fileURLToPath(parentURL), 'import', mustExist);
        if (resolved.startsWith('node:')) return resolved;
        url = pathToFileURL(resolved);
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
      if (isFile(filename)) url.pathname = pathToFileURL(cachedRealpath(filename)).pathname;
      return url.href;
    });
  }
  function resolveImportEntry(
    id: string,
    parent: string,
    mustExist = true,
    importAttributes: ImportAttributes = {},
  ): { url: string; format?: string; importAttributes: ImportAttributes } {
    if (!hooks.hasResolveHooks()) {
      return { url: defaultResolveImport(id, parent, mustExist), importAttributes };
    }
    const parentURL = parent ? toParentURL(parent) : undefined;
    const result = hooks.resolveWithHooks(
      id,
      parentURL,
      { ...importAttributes },
      esmConditions(),
      (spec, ctx) => {
        const url = defaultResolveImport(spec, ctx.parentURL ?? parent, mustExist);
        return {
          url,
          format: url.startsWith('node:') ? 'builtin' : inferFileFormat(fileURLToPath(url)),
          importAttributes: ctx.importAttributes,
        };
      },
    );
    return {
      url: result.url,
      format: result.format,
      importAttributes: result.importAttributes ?? importAttributes,
    };
  }
  function resolveImport(id: string, parent: string, mustExist = true): string {
    return resolveImportEntry(id, parent, mustExist).url;
  }
  function resolveCjs(
    id: string,
    parent: string,
  ): { filename: string; url: string; format?: string } {
    if (!hooks.hasResolveHooks()) {
      const filename = resolve(id, parent);
      return {
        filename,
        url: filename.startsWith('node:') ? filename : pathToFileURL(filename).href,
      };
    }
    const parentURL = parent ? toParentURL(parent) : undefined;
    const result = hooks.resolveWithHooks(id, parentURL, {}, cjsConditions(), (spec, ctx) => {
      const baseParent = ctx.parentURL?.startsWith('file:') ? fileURLToPath(ctx.parentURL) : parent;
      const found = resolve(spec, baseParent, 'require');
      return {
        url: found.startsWith('node:') ? found : pathToFileURL(found).href,
        format: inferFileFormat(found),
      };
    });
    if (result.url.startsWith('node:')) {
      const builtin = result.url.slice(5);
      if (!Object.hasOwn(builtins, builtin) || !isBuiltin(result.url)) {
        throw fault('ENOSYS', `Unsupported builtin ${result.url}`);
      }
      return { filename: result.url, url: result.url, format: result.format ?? 'builtin' };
    }
    if (result.url.startsWith('file:')) {
      const filePath = fileURLToPath(result.url);
      const real = isFile(filePath) ? cachedRealpath(filePath) : filePath;
      return { filename: real, url: pathToFileURL(real).href, format: result.format };
    }
    return { filename: result.url, url: result.url, format: result.format };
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
    const key = identity.startsWith('file:') ? fileURLToPath(identity) : identity;
    if (cache[key]) {
      preloadedCjs.delete(identity);
      return cache[key].exports;
    }
    const source = preloadedCjs.get(identity);
    preloadedCjs.delete(identity);
    if (source === undefined) return load(key);
    const module = new Module(key);
    module.filename = key;
    module.paths = identity.startsWith('file:') ? Module._nodeModulePaths(path.dirname(key)) : [];
    cache[key] = module;
    try {
      module._compile(source, key);
      module.loaded = true;
      return module.exports;
    } catch (error) {
      delete cache[key];
      throw error;
    }
  }
  function load(id: string, parent = '/entry.cjs', owner?: Module): unknown {
    const { filename, url: resolvedUrl, format: resolvedFormat } = resolveCjs(id, parent);
    const parentModule = owner ?? cache[parent];
    const mock = activeMocks.size > 0 ? activeMocks.get(resolvedUrl) : undefined;
    if (mock) {
      if (mock.cache && !filename.startsWith('node:') && cache[filename]) {
        const cached = cache[filename];
        if (parentModule && !parentModule.children.includes(cached))
          parentModule.children.push(cached);
        return cached.exports;
      }
      const fmt =
        resolvedFormat ??
        (filename.startsWith('node:')
          ? 'builtin'
          : resolvedUrl.startsWith('file:')
            ? inferFileFormat(filename)
            : 'commonjs');
      if (fmt === 'module' || fmt === 'module-typescript') {
        throw fault('ENOSYS', 'Native addons and synchronous require of ESM are not supported');
      }
      const value = mock.loadCjs(fmt);
      if (mock.cache && !filename.startsWith('node:')) {
        const mod = new Module(filename, parentModule);
        mod.filename = filename;
        mod.paths = resolvedUrl.startsWith('file:')
          ? Module._nodeModulePaths(path.dirname(filename))
          : [];
        mod.exports = value;
        mod.loaded = true;
        cache[filename] = mod;
      }
      return value;
    }
    if (filename.startsWith('node:')) {
      if (cache[filename]) {
        const cached = cache[filename];
        if (parentModule && !parentModule.children.includes(cached))
          parentModule.children.push(cached);
        return cached.exports;
      }
      if (hooks.hasLoadHooks()) {
        const loaded = hooks.loadWithHooks(
          resolvedUrl,
          'builtin',
          {},
          cjsConditions(),
          () => ({ format: 'builtin', source: null }),
          'sloppy',
        );
        if (loaded.format !== 'builtin' && typeof loaded.source === 'string') {
          if (loaded.format === 'module' || loaded.format === 'module-typescript') {
            throw fault('ENOSYS', 'Native addons and synchronous require of ESM are not supported');
          }
          const mod = new Module(filename, parentModule);
          mod.filename = filename;
          mod.paths = [];
          cache[filename] = mod;
          try {
            if (loaded.format === 'json') {
              mod.exports = JSON.parse(loaded.source);
            } else {
              const compiled =
                loaded.format === 'commonjs-typescript' || loaded.format === 'typescript'
                  ? stripTsSource(loaded.source)
                  : loaded.source;
              mod._compile(compiled, filename);
            }
            mod.loaded = true;
            return mod.exports;
          } catch (error) {
            delete cache[filename];
            const index = parentModule?.children.indexOf(mod) ?? -1;
            if (index >= 0) parentModule.children.splice(index, 1);
            throw error;
          }
        }
      }
      return builtins[filename.slice(5)];
    }
    if (cache[filename]) {
      const cached = cache[filename];
      if (parentModule && !parentModule.children.includes(cached))
        parentModule.children.push(cached);
      return cached.exports;
    }
    const useLoadHooks =
      hooks.hasLoadHooks() || !resolvedUrl.startsWith('file:') || resolvedFormat !== undefined;
    if (useLoadHooks) {
      const initialFormat =
        resolvedFormat ?? (resolvedUrl.startsWith('file:') ? inferFileFormat(filename) : undefined);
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
          const fmt = ctx.format ?? inferFileFormat(fp);
          if (fmt === 'addon' || fmt === 'module' || fmt === 'module-typescript') {
            return { format: fmt, source: null };
          }
          return { format: fmt, source: String(fs.readFileSync(fp, 'utf8')) };
        },
        'sloppy',
      );
      const effectiveFormat = loaded.format ?? initialFormat ?? 'commonjs';
      if (
        effectiveFormat === 'addon' ||
        effectiveFormat === 'module' ||
        effectiveFormat === 'module-typescript'
      ) {
        throw fault('ENOSYS', 'Native addons and synchronous require of ESM are not supported');
      }
      if (effectiveFormat === 'builtin' && resolvedUrl.startsWith('node:')) {
        return builtins[resolvedUrl.slice(5)];
      }
      if (loaded.source == null && !resolvedUrl.startsWith('file:')) {
        throw fault('ENOENT', `ENOENT: no such file or directory, open '${resolvedUrl}'`);
      }
      const module = new Module(filename, parentModule);
      module.filename = filename;
      module.paths = resolvedUrl.startsWith('file:')
        ? Module._nodeModulePaths(path.dirname(filename))
        : [];
      cache[filename] = module;
      try {
        if (effectiveFormat === 'json') {
          module.exports = JSON.parse(String(loaded.source));
        } else if (typeof loaded.source === 'string') {
          const compiled =
            effectiveFormat === 'commonjs-typescript' || effectiveFormat === 'typescript'
              ? stripTsSource(loaded.source, filename)
              : loaded.source;
          module._compile(compiled, filename);
        } else if (isTypeScriptFile(filename)) {
          module._compile(
            stripTsSource(String(fs.readFileSync(filename, 'utf8')), filename),
            filename,
          );
        } else {
          extensions[pickExtension(filename)](module, filename);
        }
        module.loaded = true;
        return module.exports;
      } catch (error) {
        delete cache[filename];
        const index = parentModule?.children.indexOf(module) ?? -1;
        if (index >= 0) parentModule.children.splice(index, 1);
        throw error;
      }
    }
    if (filename.endsWith('.node') || isEsm(filename))
      throw fault('ENOSYS', 'Native addons and synchronous require of ESM are not supported');
    const module = new Module(filename, parentModule);
    module.filename = filename;
    module.paths = Module._nodeModulePaths(path.dirname(filename));
    cache[filename] = module;
    try {
      if (isTypeScriptFile(filename)) {
        module._compile(
          stripTsSource(String(fs.readFileSync(filename, 'utf8')), filename),
          filename,
        );
      } else {
        extensions[pickExtension(filename)](module, filename);
      }
      module.loaded = true;
      return module.exports;
    } catch (error) {
      delete cache[filename];
      const index = parentModule?.children.indexOf(module) ?? -1;
      if (index >= 0) parentModule.children.splice(index, 1);
      throw error;
    }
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
    if (validatedPaths.length === 0) {
      throw fault('MODULE_NOT_FOUND', `Cannot find module '${request}'`);
    }
    const cwdPath = () => String(fs.realpathSync('.'));
    for (const rawBase of validatedPaths) {
      const baseDir = path.isAbsolute(rawBase)
        ? path.resolve(rawBase)
        : path.resolve(cwdPath(), rawBase);
      const syntheticParent = path.join(baseDir, '__resolve__.js');
      try {
        const resolved = resolve(request, syntheticParent);
        return resolved.startsWith('node:') ? request : resolved;
      } catch (error) {
        if (record(error) && error.code === 'MODULE_NOT_FOUND') continue;
        throw error;
      }
    }
    throw fault('MODULE_NOT_FOUND', `Cannot find module '${request}'`);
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
    return Object.assign((id: string) => (owner ? owner.require(id) : load(id, filename)), {
      resolve: reqResolve,
      cache,
      extensions,
    });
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
    return makeRequire(filename);
  }
  class Module {
    id: string;
    path: string;
    filename: string | null = null;
    loaded = false;
    exports: unknown = {};
    children: Module[] = [];
    paths: string[] | undefined;
    parent: Module | null | undefined;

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
      if (typeof id !== 'string')
        throw Object.assign(new TypeError('Module request must be a string'), {
          code: 'ERR_INVALID_ARG_TYPE',
        });
      if (typeof this.filename !== 'string')
        throw fault('ENOSYS', 'Module require needs an assigned filename');
      return load(id, this.filename, this);
    }

    _compile(content: unknown, filename: unknown) {
      if (typeof content !== 'string' || typeof filename !== 'string')
        throw Object.assign(new TypeError('Module source and filename must be strings'), {
          code: 'ERR_INVALID_ARG_TYPE',
        });
      // The label the engine reports for this script. The Function constructor
      // puts a two-line header before the body it is given.
      const label = 'guest:' + encodeURI(decoder.decode(encoder.encode(filename)));
      let source =
        transport.compileContext?.(content, filename, {
          script: { name: label, lineOffset: 2 },
        }) ?? content;
      // CJS owns a synchronous wrapper. Redirect only dynamic import tokens;
      // hooks can compile source without changing the canonical filesystem.
      const [imports] = parse(source, filename);
      const cjsEdits: { start: number; end: number; text: string }[] = [];
      if (source.startsWith('#!')) {
        const nl = source.indexOf('\n');
        cjsEdits.push({ start: 0, end: nl < 0 ? source.length : nl, text: '' });
      }
      for (const item of imports) {
        if (item.t === 2) {
          cjsEdits.push({
            start: item.ss,
            end: item.d,
            text: `${bridge}.import.bind(null,${JSON.stringify(filename)})`,
          });
        }
      }
      if (cjsEdits.length > 0) {
        transport.compileContext?.adjust?.(label, source, cjsEdits);
        for (const edit of cjsEdits.sort((a, b) => b.start - a.start)) {
          source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
        }
      }
      const require = makeRequire(filename, this);
      const fn = new NativeFunction(
        'exports',
        'require',
        'module',
        '__filename',
        '__dirname',
        source + '\n//# sourceURL=' + label,
      );
      return fn.call(this.exports, this.exports, require, this, filename, path.dirname(filename));
    }

    static _nodeModulePaths(from: unknown) {
      if (typeof from !== 'string')
        throw Object.assign(new TypeError('Module search directory must be a string'), {
          code: 'ERR_INVALID_ARG_TYPE',
        });
      let directory = path.isAbsolute(from)
        ? path.resolve(from)
        : path.resolve(String(fs.realpathSync('.')), from);
      const paths: string[] = [];
      for (;;) {
        if (path.basename(directory) !== 'node_modules')
          paths.push(path.join(directory, 'node_modules'));
        if (directory === '/') return paths;
        directory = path.dirname(directory);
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
        if (record(parent) && Array.isArray(parent.paths) && parent.paths.length > 0) {
          return parent.paths.map(String);
        }
        return Module._nodeModulePaths(parentFilename ? path.dirname(parentFilename) : '.');
      }
      if (!parentFilename) return ['.'];
      return [path.dirname(parentFilename)];
    }

    static _resolveFilename(
      id: unknown,
      parent: unknown,
      _isMain?: unknown,
      options?: unknown,
    ): string {
      if (typeof id !== 'string') {
        throw invalidArgType('request', 'string', id);
      }
      const hasCustomPaths =
        typeof options === 'object' &&
        options !== null &&
        Reflect.get(options, 'paths') !== undefined;
      if (
        !hasCustomPaths &&
        hooks.hasResolveHooks() &&
        record(parent) &&
        typeof parent.filename === 'string'
      ) {
        const resolved = resolveCjs(id, parent.filename);
        return resolved.filename.startsWith('node:')
          ? id === resolved.filename.slice(5)
            ? id
            : resolved.filename
          : resolved.filename;
      }
      const builtin = id.replace(/^node:/, '');
      if (Object.hasOwn(builtins, builtin) && isBuiltin(id)) return id;
      if (id.startsWith('node:')) throw fault('ENOSYS', `Unsupported builtin ${id}`);
      if (typeof options === 'object' && options !== null) {
        const customPaths = Reflect.get(options, 'paths');
        if (Array.isArray(customPaths)) {
          return resolveFromCustomPaths(id, customPaths);
        }
        if (customPaths !== undefined) {
          throw invalidArgValue('options.paths', customPaths);
        }
      }
      if (!record(parent) || typeof parent.filename !== 'string')
        throw fault('ENOSYS', 'Module resolution needs an assigned parent filename');
      const filename = resolve(id, parent.filename);
      return filename.startsWith('node:') ? id : filename;
    }
  }
  const extensions: Record<string, (module: Module, filename: string) => void> = Object.assign(
    Object.create(null),
    {
      '.js': (module: Module, filename: string) => {
        module._compile(String(fs.readFileSync(filename, 'utf8')), filename);
      },
      '.json': (module: Module, filename: string) => {
        module.exports = JSON.parse(String(fs.readFileSync(filename, 'utf8')));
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
      _extensions: extensions,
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
      cwd: transport.cwd ?? (() => String(fs.realpathSync('.'))),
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
  // URLs are allocated before traversing dependencies. The browser links cycles
  // and owns live bindings; no import/export semantics are transpiled to CJS.
  const modules = new Map<string, string>();
  const bridgeKey = '__guestModules_' + crypto.randomUUID().replaceAll('-', '');
  const bridge = `globalThis[${JSON.stringify(bridgeKey)}]`;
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
            String(id),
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
        moduleFormats.delete(id);
        moduleIds.delete(id);
        metadata.delete(id);
        evaluations.delete(id);
        mockLoaders.delete(id);
        pendingMockEsm.delete(id);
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
  function cjsNames(filename: string, seen = new Set<string>()): string[] {
    if (seen.has(filename)) return [];
    seen.add(filename);
    if (filename.startsWith('node:')) return Object.keys(Object(builtins[filename.slice(5)]));
    const raw = String(fs.readFileSync(filename, 'utf8'));
    const text = isTypeScriptFile(filename) ? stripTsSource(raw, filename) : raw;
    const parsed = parseCjs(text, filename);
    return [
      ...parsed.exports,
      ...parsed.reexports.flatMap((id) => cjsNames(resolve(id, filename), seen)),
    ];
  }
  async function prepare(
    identity: string,
    initialFormat?: string,
    initialAttrs: ImportAttributes = {},
    nonce = '',
  ): Promise<{ url: string; pending: Map<string, string>; rollback: () => void }> {
    await initCjs();
    const pending = new Map<string, string>();
    const added: string[] = [];
    const rollback = () => {
      for (const id of added) {
        modules.delete(id);
        preloadedCjs.delete(id);
        moduleFormats.delete(id);
        moduleIds.delete(id);
        metadata.delete(id);
        unsettled.delete(id);
        mockLoaders.delete(id);
        pendingMockEsm.delete(id);
      }
      added.length = 0;
      pending.clear();
    };
    async function visit(
      identity: string,
      hintFormat?: string,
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
        pending.set(url, facade);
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

      const emitCjsFacade = (cjsSource: string, label: string, canResolveReexports: boolean) => {
        const parsed = parseCjs(cjsSource, label);
        const names = [
          ...parsed.exports,
          ...(canResolveReexports
            ? parsed.reexports.flatMap((id) => cjsNames(resolve(id, label)))
            : []),
        ];
        const exportedNames = [...new Set(names)].filter((name) => name !== 'default');
        preloadedCjs.set(identity, cjsSource);
        let facade = `const value = ${bridge}.loadHooked(${JSON.stringify(identity)}); export default value;\n`;
        for (const [index, name] of exportedNames.entries()) {
          facade += `const e${index} = value?.[${JSON.stringify(name)}]; export { e${index} as ${JSON.stringify(name)} };\n`;
        }
        pending.set(url, facade);
        return url;
      };

      let source: string;
      if (isBuiltinId) {
        let builtinOverride: { format?: string; source?: string } | undefined;
        if (hooks.hasLoadHooks()) {
          const loaded = hooks.loadWithHooks(
            identity,
            'builtin',
            { ...importAttributes },
            esmConditions(),
            () => ({ format: 'builtin', source: null }),
            'strict',
          );
          if (loaded.format !== 'builtin' && typeof loaded.source === 'string') {
            builtinOverride = { format: loaded.format, source: loaded.source };
          }
        }
        if (builtinOverride) {
          const overrideFormat = builtinOverride.format ?? 'module';
          validateImportAttributes(identity, overrideFormat, importAttributes);
          moduleFormats.set(identity, overrideFormat);
          if (overrideFormat === 'json') {
            pending.set(url, emitJsonModule(builtinOverride.source ?? ''));
            return url;
          }
          if (overrideFormat === 'commonjs' || overrideFormat === 'commonjs-typescript') {
            const cjsText =
              overrideFormat === 'commonjs-typescript'
                ? stripTsSource(builtinOverride.source ?? '')
                : (builtinOverride.source ?? '');
            return emitCjsFacade(cjsText, filename, false);
          }
          const rawOverride = builtinOverride.source ?? '';
          source = (
            overrideFormat === 'module-typescript' || overrideFormat === 'typescript'
              ? stripTsSource(rawOverride)
              : rawOverride
          ).replace(/^#![^\n]*/, '');
        } else {
          validateImportAttributes(identity, 'builtin', importAttributes);
          moduleFormats.set(identity, 'builtin');
          const names = cjsNames(filename);
          const exportedNames = [...new Set(names)].filter((name) => name !== 'default');
          let facade = `const value = ${bridge}.loadBuiltin(${JSON.stringify(filename)}); export default value;\n`;
          for (const [index, name] of exportedNames.entries()) {
            facade += `let e${index} = value?.[${JSON.stringify(name)}]; export { e${index} as ${JSON.stringify(name)} };\n`;
          }
          if (exportedNames.length > 0) {
            const updates = exportedNames
              .map((name, index) => `e${index} = current?.[${JSON.stringify(name)}];`)
              .join(' ');
            facade += `${bridge}.registerBuiltinSync(() => { const current = ${bridge}.loadBuiltin(${JSON.stringify(filename)}); ${updates} });\n`;
          }
          pending.set(url, facade);
          return url;
        }
      } else if (hooks.hasLoadHooks() || !isFileUrl || hintFormat !== undefined) {
        const inferred = isFileUrl ? inferFileFormat(filename) : undefined;
        const loaded = hooks.loadWithHooks(
          identity,
          hintFormat ?? inferred,
          { ...importAttributes },
          esmConditions(),
          (targetUrl, ctx) => {
            if (targetUrl.startsWith('node:')) return { format: 'builtin', source: null };
            if (!targetUrl.startsWith('file:')) {
              throw fault('ENOENT', `ENOENT: no such file or directory, open '${targetUrl}'`);
            }
            const fp = fileURLToPath(targetUrl);
            if (fp.endsWith('.node')) {
              throw fault('ENOSYS', `ESM import of native addons is not supported: ${fp}`);
            }
            const fmt = ctx.format ?? inferFileFormat(fp);
            const text = String(fs.readFileSync(fp, 'utf8'));
            return {
              format: fmt,
              source:
                fmt === 'module' || fmt === 'module-typescript' ? Buffer.from(text, 'utf8') : text,
            };
          },
          'strict',
        );
        const effectiveFormat = loaded.format ?? hintFormat ?? inferred ?? 'module';
        validateImportAttributes(identity, effectiveFormat, importAttributes);
        moduleFormats.set(identity, effectiveFormat);
        if (effectiveFormat === 'addon') {
          throw fault('ENOSYS', `ESM import of native addons is not supported: ${filename}`);
        }
        if (effectiveFormat === 'json') {
          pending.set(url, emitJsonModule(String(loaded.source)));
          return url;
        }
        if (effectiveFormat === 'commonjs' || effectiveFormat === 'commonjs-typescript') {
          const rawCjs = String(loaded.source);
          const cjsSource =
            effectiveFormat === 'commonjs-typescript'
              ? stripTsSource(rawCjs, isFileUrl ? filename : undefined)
              : rawCjs;
          return emitCjsFacade(cjsSource, filename, isFileUrl);
        }
        const rawEsm = String(loaded.source);
        source = (
          effectiveFormat === 'module-typescript' || effectiveFormat === 'typescript'
            ? stripTsSource(rawEsm, isFileUrl ? filename : undefined)
            : rawEsm
        ).replace(/^#![^\n]*/, '');
      } else if (filename.endsWith('.json')) {
        validateImportAttributes(identity, 'json', importAttributes);
        moduleFormats.set(identity, 'json');
        pending.set(url, emitJsonModule(String(fs.readFileSync(filename, 'utf8'))));
        return url;
      } else if (!isEsm(filename)) {
        if (filename.endsWith('.node'))
          throw fault('ENOSYS', `ESM import of native addons is not supported: ${filename}`);
        const fmt = isTypeScriptFile(filename) ? 'commonjs-typescript' : 'commonjs';
        validateImportAttributes(identity, fmt, importAttributes);
        moduleFormats.set(identity, fmt);
        const names = cjsNames(filename);
        const exportedNames = [...new Set(names)].filter((name) => name !== 'default');
        let facade = `const value = ${bridge}.load(${JSON.stringify(filename)}); export default value;\n`;
        for (const [index, name] of exportedNames.entries()) {
          facade += `const e${index} = value?.[${JSON.stringify(name)}]; export { e${index} as ${JSON.stringify(name)} };\n`;
        }
        pending.set(url, facade);
        return url;
      } else {
        const fmt = isTypeScriptFile(filename) ? 'module-typescript' : 'module';
        validateImportAttributes(identity, fmt, importAttributes);
        moduleFormats.set(identity, fmt);
        const raw = String(fs.readFileSync(filename, 'utf8'));
        source = (isTypeScriptFile(filename) ? stripTsSource(raw, filename) : raw).replace(
          /^#![^\n]*/,
          '',
        );
      }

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
    format?: string;
    importAttributes: ImportAttributes;
  }): { url: string; format?: string; importAttributes: ImportAttributes } {
    if (activeMocks.size === 0) return resolved;
    const mock = activeMocks.get(resolved.url);
    if (!mock) return resolved;
    const fmt =
      resolved.format ??
      (resolved.url.startsWith('node:')
        ? 'builtin'
        : resolved.url.startsWith('file:')
          ? inferFileFormat(fileURLToPath(resolved.url))
          : 'module');
    const esm = mock.getEsm(fmt);
    if (!modules.has(esm.identity)) {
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
    begin,
    meta,
    registerBuiltinSync,
  };
  async function importModule(parent: string, id: unknown, options?: unknown): Promise<unknown> {
    const importAttributes = parseDynamicImportOptions(options);
    if (!Object.hasOwn(globalThis, bridgeKey)) {
      Object.defineProperty(globalThis, bridgeKey, {
        value: bridgeApi,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    }
    const resolved = applyEsmMock(resolveImportEntry(String(id), parent, true, importAttributes));
    const identity = resolved.url;
    const cachedFormat = moduleFormats.get(identity);
    if (cachedFormat !== undefined) {
      validateImportAttributes(identity, cachedFormat, resolved.importAttributes, true);
    }
    const existing = evaluations.get(identity);
    if (existing) return existing;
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
  ): Promise<void> {
    // This realm belongs to one guest process. Native ESM resolves globals in
    // that realm, as does CJS through its ordinary five-argument wrapper.
    if (transport.compileContext) {
      const compile = transport.compileContext;
      // Every function constructor is a compilation surface. Native parsing
      // validates parameter/body boundaries before transformation; generators
      // stay generators, and async bodies are lowered like any other source.
      const install = (Native: FunctionConstructor, global: boolean) => {
        // biome-ignore lint/complexity/useArrowFunction: must be constructible via new Function
        const Context = function (...args: unknown[]) {
          const original = new Native(...args.map(String));
          return new NativeFunction(
            compile('return (' + original.toString() + ');', 'Function', { generated: true }),
          )();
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
      [bridgeKey]: bridgeApi,
    });
    let entry: string;
    try {
      for (const preload of startup.preloads) load(preload, path.join(cwd, '__preload__.cjs'));
      entry = resolve(filename, '/entry.cjs');
      if (!isEsm(entry)) {
        load(entry);
        return;
      }
    } catch (error) {
      failed(error);
      return;
    }
    entryURL = resolveImport(pathToFileURL(entry).href, '/entry.mjs');
    await importModule('/entry.mjs', entryURL);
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
            ? inferFileFormat(fileURLToPath(res.url))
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
