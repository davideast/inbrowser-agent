import { fileURLToPath, pathToFileURL } from './file-url';
import { nodeError } from './node-errors';

const INVALID_SEGMENT_RE =
  /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;
const INVALID_PACKAGE_NAME_RE = /^\.|%|\\/;
const MAX_TARGET_DEPTH = 64;

export function stripBOM(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function isRelativeOrAbsoluteSpecifier(specifier: string): boolean {
  if (specifier === '') return false;
  if (specifier[0] === '/') return true;
  if (specifier[0] === '.') {
    if (specifier.length === 1 || specifier[1] === '/') return true;
    if (specifier[1] === '.' && (specifier.length === 2 || specifier[2] === '/')) return true;
  }
  return false;
}

export function isValidExportsField(
  value: unknown,
): value is string | unknown[] | Record<string, unknown> {
  return typeof value === 'string' || (typeof value === 'object' && value !== null);
}

export function isValidImportsField(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parsePackageName(
  specifier: string,
  base: string,
): { packageName: string; packageSubpath: string } {
  let sepIdx = specifier.indexOf('/');
  let valid = specifier.length > 0;
  if (specifier[0] === '@') {
    if (sepIdx === -1) valid = false;
    else sepIdx = specifier.indexOf('/', sepIdx + 1);
  }
  const packageName = sepIdx === -1 ? specifier : specifier.slice(0, sepIdx);
  if (INVALID_PACKAGE_NAME_RE.test(packageName)) valid = false;
  if (valid && specifier[0] === '@') {
    const slash = packageName.indexOf('/');
    const scope = packageName.slice(1, slash);
    const sub = packageName.slice(slash + 1);
    if (scope === '' || sub === '' || sub === '.' || sub === '..') valid = false;
  }
  if (!valid) {
    throw nodeError(
      TypeError,
      'ERR_INVALID_MODULE_SPECIFIER',
      `Invalid module "${specifier}" is not a valid package name imported from ${base}`,
    );
  }
  const packageSubpath = '.' + (sepIdx === -1 ? '' : specifier.slice(sepIdx));
  return { packageName, packageSubpath };
}

/** Tries to parse standard package name for CJS; returns undefined for malformed bare names. */
export function tryParsePackageName(
  specifier: string,
): { packageName: string; packageSubpath: string } | undefined {
  if (specifier.length === 0) return undefined;
  let sepIdx = specifier.indexOf('/');
  if (specifier[0] === '@') {
    if (sepIdx === -1) return undefined;
    sepIdx = specifier.indexOf('/', sepIdx + 1);
  }
  const packageName = sepIdx === -1 ? specifier : specifier.slice(0, sepIdx);
  if (INVALID_PACKAGE_NAME_RE.test(packageName)) return undefined;
  if (specifier[0] === '@') {
    const slash = packageName.indexOf('/');
    const scope = packageName.slice(1, slash);
    const sub = packageName.slice(slash + 1);
    if (scope === '' || sub === '' || sub === '.' || sub === '..') return undefined;
  }
  return { packageName, packageSubpath: '.' + (sepIdx === -1 ? '' : specifier.slice(sepIdx)) };
}

function invalidPackageConfig(manifest: string, base: string, reason?: string): Error {
  const from = base ? ` imported from ${base}` : '';
  const suffix = reason ? ` ${reason}` : '';
  return nodeError(
    Error,
    'ERR_INVALID_PACKAGE_CONFIG',
    `Invalid package config ${manifest}${from}.${suffix}`,
  );
}

export function wrapPackageReadError(manifest: string, error: unknown): Error {
  const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  const msg =
    code === 'EACCES' || code === 'EPERM'
      ? 'permission denied'
      : error instanceof Error
        ? error.message
        : String(error);
  return nodeError(
    Error,
    'ERR_INVALID_PACKAGE_CONFIG',
    `Cannot read package config ${manifest}: ${msg}.`,
  );
}

export function parsePackageManifest(manifest: string, raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBOM(raw));
  } catch {
    throw invalidPackageConfig(manifest, '');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw invalidPackageConfig(manifest, '');
  }
  return parsed as Record<string, unknown>;
}

function invalidPackageTarget(
  match: string,
  target: unknown,
  manifest: string,
  internal: boolean,
  base: string,
): Error {
  const relErr =
    typeof target === 'string' && !internal && target.length > 0 && !target.startsWith('./');
  const shown = typeof target === 'string' ? JSON.stringify(target) : String(target);
  const tail = relErr ? '; targets must start with "./"' : '';
  return nodeError(
    Error,
    'ERR_INVALID_PACKAGE_TARGET',
    `Invalid "${internal ? 'imports' : 'exports'}" target ${shown} defined for '${match}' in the package config ${manifest} imported from ${base}${tail}`,
  );
}

function invalidSubpath(
  request: string,
  match: string,
  manifest: string,
  internal: boolean,
  base: string,
): Error {
  return nodeError(
    TypeError,
    'ERR_INVALID_MODULE_SPECIFIER',
    `Invalid module "${request}" request is not a valid match in pattern "${match}" for the "${internal ? 'imports' : 'exports'}" resolution of ${manifest} imported from ${base}`,
  );
}

export function exportsNotFound(subpath: string, manifest: string, base: string): Error {
  if (subpath === '.') {
    return nodeError(
      Error,
      'ERR_PACKAGE_PATH_NOT_EXPORTED',
      `No "exports" main defined in ${manifest} imported from ${base}`,
    );
  }
  return nodeError(
    Error,
    'ERR_PACKAGE_PATH_NOT_EXPORTED',
    `Package subpath '${subpath}' is not defined by "exports" in ${manifest} imported from ${base}`,
  );
}

export function importNotDefined(
  specifier: string,
  manifest: string | undefined,
  base: string,
): Error {
  const pkg = manifest ? `in package ${manifest} ` : '';
  return nodeError(
    TypeError,
    'ERR_PACKAGE_IMPORT_NOT_DEFINED',
    `Package import specifier "${specifier}" is not defined ${pkg}imported from ${base}`,
  );
}

function canParseAbsolute(value: string): boolean {
  if (!value.includes(':')) return false;
  if (typeof URL.canParse === 'function') return URL.canParse(value);
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function isArrayIndex(key: string): boolean {
  const num = +key;
  if (`${num}` !== key) return false;
  return num >= 0 && num < 0xffffffff;
}

export type ResolvedTarget =
  | { kind: 'file'; filename: string; search: string; hash: string }
  | { kind: 'builtin'; id: string };

export type BareImportResolver = (specifier: string, manifest: string) => ResolvedTarget;

function resolveTargetString(
  target: string,
  subpath: string,
  match: string,
  manifest: string,
  packageJSONUrl: URL,
  base: string,
  pattern: boolean,
  internal: boolean,
  resolveBare: BareImportResolver | undefined,
): ResolvedTarget {
  if (subpath !== '' && !pattern && !target.endsWith('/')) {
    throw invalidPackageTarget(match, target, manifest, internal, base);
  }
  if (!target.startsWith('./')) {
    if (
      internal &&
      resolveBare &&
      target[0] !== '/' &&
      !target.startsWith('../') &&
      !canParseAbsolute(target)
    ) {
      const exportTarget = pattern ? target.replaceAll('*', () => subpath) : target + subpath;
      return resolveBare(exportTarget, manifest);
    }
    throw invalidPackageTarget(match, target, manifest, internal, base);
  }
  if (INVALID_SEGMENT_RE.test(target.slice(2))) {
    throw invalidPackageTarget(match, target, manifest, internal, base);
  }
  const resolved = new URL(target, packageJSONUrl);
  const packagePath = new URL('.', packageJSONUrl).pathname;
  if (!resolved.pathname.startsWith(packagePath)) {
    throw invalidPackageTarget(match, target, manifest, internal, base);
  }
  if (subpath === '') {
    return {
      kind: 'file',
      filename: fileURLToPath(resolved),
      search: resolved.search,
      hash: resolved.hash,
    };
  }
  if (INVALID_SEGMENT_RE.test(subpath)) {
    const request = pattern ? match.replace('*', () => subpath) : match + subpath;
    throw invalidSubpath(request, match, manifest, internal, base);
  }
  if (pattern) {
    const expandedTarget = target.replaceAll('*', () => subpath);
    if (INVALID_SEGMENT_RE.test(expandedTarget.slice(2))) {
      throw invalidSubpath(
        match.replace('*', () => subpath),
        match,
        manifest,
        internal,
        base,
      );
    }
    const expanded = new URL(expandedTarget, packageJSONUrl);
    if (!expanded.pathname.startsWith(packagePath)) {
      throw invalidPackageTarget(match, target, manifest, internal, base);
    }
    return {
      kind: 'file',
      filename: fileURLToPath(expanded),
      search: expanded.search,
      hash: expanded.hash,
    };
  }
  const joined = new URL(subpath, resolved);
  if (!joined.pathname.startsWith(packagePath)) {
    throw invalidPackageTarget(match, target, manifest, internal, base);
  }
  return {
    kind: 'file',
    filename: fileURLToPath(joined),
    search: joined.search,
    hash: joined.hash,
  };
}

function resolveTarget(
  manifest: string,
  packageJSONUrl: URL,
  target: unknown,
  subpath: string,
  match: string,
  base: string,
  pattern: boolean,
  internal: boolean,
  conditions: ReadonlySet<string>,
  resolveBare: BareImportResolver | undefined,
  depth: number,
): ResolvedTarget | null | undefined {
  if (depth > MAX_TARGET_DEPTH) {
    throw invalidPackageConfig(manifest, base, 'Target nesting exceeds limit.');
  }
  if (typeof target === 'string') {
    return resolveTargetString(
      target,
      subpath,
      match,
      manifest,
      packageJSONUrl,
      base,
      pattern,
      internal,
      resolveBare,
    );
  }
  if (Array.isArray(target)) {
    if (target.length === 0) return null;
    let lastException: unknown;
    let sawNull = false;
    let hasException = false;
    for (const item of target) {
      let result: ResolvedTarget | null | undefined;
      try {
        result = resolveTarget(
          manifest,
          packageJSONUrl,
          item,
          subpath,
          match,
          base,
          pattern,
          internal,
          conditions,
          resolveBare,
          depth + 1,
        );
      } catch (err) {
        if (
          typeof err === 'object' &&
          err !== null &&
          Reflect.get(err, 'code') === 'ERR_INVALID_PACKAGE_TARGET'
        ) {
          lastException = err;
          hasException = true;
          sawNull = false;
          continue;
        }
        throw err;
      }
      if (result === undefined) continue;
      if (result === null) {
        sawNull = true;
        hasException = false;
        lastException = undefined;
        continue;
      }
      return result;
    }
    if (hasException) throw lastException;
    return sawNull ? null : undefined;
  }
  if (typeof target === 'object' && target !== null) {
    const keys = Object.getOwnPropertyNames(target);
    for (const key of keys) {
      if (isArrayIndex(key)) {
        throw invalidPackageConfig(
          manifest,
          base,
          '"exports" cannot contain numeric property keys.',
        );
      }
    }
    for (const key of keys) {
      if (key === 'default' || conditions.has(key)) {
        const result = resolveTarget(
          manifest,
          packageJSONUrl,
          Reflect.get(target, key),
          subpath,
          match,
          base,
          pattern,
          internal,
          conditions,
          resolveBare,
          depth + 1,
        );
        if (result === undefined) continue;
        return result;
      }
    }
    return undefined;
  }
  if (target === null) return null;
  throw invalidPackageTarget(match, target, manifest, internal, base);
}

function isConditionalExportsMainSugar(exports: unknown, manifest: string, base: string): boolean {
  if (typeof exports === 'string' || Array.isArray(exports)) return true;
  if (typeof exports !== 'object' || exports === null) return false;
  const keys = Object.getOwnPropertyNames(exports);
  let sugar = false;
  for (let i = 0; i < keys.length; i++) {
    const cur = keys[i] === '' || keys[i][0] !== '.';
    if (i === 0) sugar = cur;
    else if (sugar !== cur) {
      throw invalidPackageConfig(
        manifest,
        base,
        `"exports" cannot contain some keys starting with '.' and some not.`,
      );
    }
  }
  return sugar;
}

function patternKeyCompare(a: string, b: string): number {
  const ai = a.indexOf('*');
  const bi = b.indexOf('*');
  const la = ai === -1 ? a.length : ai + 1;
  const lb = bi === -1 ? b.length : bi + 1;
  if (la > lb) return -1;
  if (lb > la) return 1;
  if (ai === -1) return 1;
  if (bi === -1) return -1;
  if (a.length > b.length) return -1;
  if (b.length > a.length) return 1;
  return 0;
}

export function resolvePackageExports(
  manifest: string,
  packageSubpath: string,
  rawExports: unknown,
  base: string,
  conditions: ReadonlySet<string>,
): ResolvedTarget {
  const packageJSONUrl = pathToFileURL(manifest);
  const exports: Record<string, unknown> = isConditionalExportsMainSugar(rawExports, manifest, base)
    ? { '.': rawExports }
    : (rawExports as Record<string, unknown>);

  if (
    Object.hasOwn(exports, packageSubpath) &&
    !packageSubpath.includes('*') &&
    !packageSubpath.endsWith('/')
  ) {
    const res = resolveTarget(
      manifest,
      packageJSONUrl,
      exports[packageSubpath],
      '',
      packageSubpath,
      base,
      false,
      false,
      conditions,
      undefined,
      0,
    );
    if (res == null) throw exportsNotFound(packageSubpath, manifest, base);
    return res;
  }

  let bestMatch = '';
  let bestSubpath = '';
  for (const key of Object.getOwnPropertyNames(exports)) {
    const pi = key.indexOf('*');
    if (pi !== -1 && packageSubpath.startsWith(key.slice(0, pi))) {
      const trailer = key.slice(pi + 1);
      if (
        packageSubpath.length >= key.length &&
        packageSubpath.endsWith(trailer) &&
        patternKeyCompare(bestMatch, key) === 1 &&
        key.lastIndexOf('*') === pi
      ) {
        bestMatch = key;
        bestSubpath = packageSubpath.slice(pi, packageSubpath.length - trailer.length);
      }
    }
  }
  if (bestMatch) {
    const res = resolveTarget(
      manifest,
      packageJSONUrl,
      exports[bestMatch],
      bestSubpath,
      bestMatch,
      base,
      true,
      false,
      conditions,
      undefined,
      0,
    );
    if (res == null) throw exportsNotFound(packageSubpath, manifest, base);
    return res;
  }
  throw exportsNotFound(packageSubpath, manifest, base);
}

export function validateImportSpecifierName(name: string, base: string): void {
  if (name === '#' || name.endsWith('/')) {
    throw nodeError(
      TypeError,
      'ERR_INVALID_MODULE_SPECIFIER',
      `Invalid module "${name}" is not a valid internal imports specifier name imported from ${base}`,
    );
  }
}

export function resolvePackageImports(
  manifest: string,
  name: string,
  imports: Record<string, unknown>,
  base: string,
  conditions: ReadonlySet<string>,
  resolveBare: BareImportResolver,
): ResolvedTarget {
  const packageJSONUrl = pathToFileURL(manifest);
  if (Object.hasOwn(imports, name) && !name.includes('*')) {
    const res = resolveTarget(
      manifest,
      packageJSONUrl,
      imports[name],
      '',
      name,
      base,
      false,
      true,
      conditions,
      resolveBare,
      0,
    );
    if (res != null) return res;
  } else {
    let bestMatch = '';
    let bestSubpath = '';
    for (const key of Object.getOwnPropertyNames(imports)) {
      const pi = key.indexOf('*');
      if (pi !== -1 && name.startsWith(key.slice(0, pi))) {
        const trailer = key.slice(pi + 1);
        if (
          name.length >= key.length &&
          name.endsWith(trailer) &&
          patternKeyCompare(bestMatch, key) === 1 &&
          key.lastIndexOf('*') === pi
        ) {
          bestMatch = key;
          bestSubpath = name.slice(pi, name.length - trailer.length);
        }
      }
    }
    if (bestMatch) {
      const res = resolveTarget(
        manifest,
        packageJSONUrl,
        imports[bestMatch],
        bestSubpath,
        bestMatch,
        base,
        true,
        true,
        conditions,
        resolveBare,
        0,
      );
      if (res != null) return res;
    }
  }
  throw importNotDefined(name, manifest, base);
}
