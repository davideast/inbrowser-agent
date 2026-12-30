import type { NodeContainerLike, NodeInstallOptionsLike } from './node.js';
import { joinSandboxPath, normalizeSandboxPath } from './path.js';
import type { SandboxPackageService } from './types.js';

const DEFAULT_REGISTRY_ORIGIN = 'https://registry.npmjs.org';
const DEFAULT_MAX_PACKAGES = 200;
const DEFAULT_MAX_DEPTH = 32;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const INTEGRITY_RE = /^sha512-([A-Za-z0-9+/]{86}==)$/;
const INSTALL_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall'] as const;
const ROOT_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'] as const;
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export type NpmDependencySection = (typeof DEP_SECTIONS)[number];

export interface CreateNpmPackageServiceOptions {
  /** `@inbrowser/node` container (or compatible structural object) providing `fs` and `install()`. */
  container: Pick<NodeContainerLike, 'fs' | 'install'>;
  /** Project directory inside the container VFS (default `'/app'`). */
  cwd?: string;
  /** Optional custom `fetch` implementation (defaults to `globalThis.fetch`). */
  fetch?: typeof globalThis.fetch;
  /** Registry origin (only `'https://registry.npmjs.org'` is permitted to match `install()`). */
  registryUrl?: string;
  /** Maximum transitive packages permitted in one resolution (default `200`). */
  maxPackages?: number;
  /** Maximum dependency resolution depth (default `32`). */
  maxDepth?: number;
  /** Maximum response size per packument JSON fetch in bytes (default `8 MiB`). */
  maxResponseBytes?: number;
  /** Forwarded to `container.install({ omitOptional })` and used during resolution. */
  omitOptional?: boolean;
  /** Forwarded to `container.install({ cacheBackend })`. */
  cacheBackend?: 'indexeddb' | 'opfs' | 'auto';
  /** Skip optional dependencies with unsupported `os`/`cpu` (allowing `wasm32`) or lifecycle scripts (default `true`). */
  pruneOptionalPlatform?: boolean;
  /** Dependency section updated in `package.json` for newly installed packages (default `'dependencies'`). */
  section?: NpmDependencySection;
  /** Optional AbortSignal applied to registry fetches and `container.install()`. */
  signal?: AbortSignal;
}

export interface NpmPackageInstallResult {
  readonly installed: true;
  readonly name: string;
  readonly version: string;
  readonly range: string;
  readonly packagesResolved: number;
  readonly lockfileUpdated: true;
  readonly cwd: string;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
  readonly raw: string;
}

interface SemverComparator {
  readonly op: '=' | '<' | '<=' | '>' | '>=';
  readonly version: ParsedSemver;
}

interface PackumentVersion {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly dependencies?: unknown;
  readonly optionalDependencies?: unknown;
  readonly bin?: unknown;
  readonly os?: unknown;
  readonly cpu?: unknown;
  readonly scripts?: unknown;
  readonly hasInstallScript?: unknown;
  readonly dist?: unknown;
}

interface Packument {
  readonly name?: unknown;
  readonly 'dist-tags'?: unknown;
  readonly versions?: unknown;
}

interface ResolvedNode {
  readonly name: string;
  readonly version: string;
  readonly resolved: string;
  readonly integrity: string;
  readonly optional: boolean;
  readonly cpu?: readonly string[];
  readonly bin?: Record<string, string>;
  readonly dependencies: Record<string, string>;
  readonly optionalDependencies: Record<string, string>;
  readonly location: string;
}

interface FileBackup {
  readonly exists: boolean;
  readonly content: string | null;
}

export function createNpmPackageService(
  options: CreateNpmPackageServiceOptions,
): SandboxPackageService {
  const { container } = options;
  if (typeof container.install !== 'function') {
    throw new Error('createNpmPackageService requires a container with install()');
  }
  const cwd = normalizeSandboxPath(options.cwd ?? '/app');
  const registryOrigin = validateRegistryOrigin(options.registryUrl ?? DEFAULT_REGISTRY_ORIGIN);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available for npm package resolution');
  }
  const maxPackages = options.maxPackages ?? DEFAULT_MAX_PACKAGES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const omitOptional = options.omitOptional === true;
  const pruneOptionalPlatform = options.pruneOptionalPlatform !== false;
  const defaultSection: NpmDependencySection = options.section ?? 'dependencies';

  if (!Number.isInteger(maxPackages) || maxPackages < 1) {
    throw new RangeError(`Invalid maxPackages: ${String(maxPackages)}`);
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    throw new RangeError(`Invalid maxDepth: ${String(maxDepth)}`);
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1024) {
    throw new RangeError(`Invalid maxResponseBytes: ${String(maxResponseBytes)}`);
  }

  let queue: Promise<void> = Promise.resolve();

  return {
    install(spec): Promise<NpmPackageInstallResult> {
      const run = async (): Promise<NpmPackageInstallResult> => {
        const signal = options.signal;
        throwIfAborted(signal);
        const name = validatePackageName(spec.name);
        const requestedSpec =
          spec.version !== undefined && spec.version.trim().length > 0
            ? spec.version.trim()
            : undefined;
        if (requestedSpec !== undefined && requestedSpec.includes('\0')) {
          throw new Error(`Invalid version spec for ${name}`);
        }

        const manifestPath = joinSandboxPath(cwd, 'package.json');
        const lockPath = joinSandboxPath(cwd, 'package-lock.json');
        const manifestBackup = await readOptionalUtf8(container.fs, manifestPath);
        const lockBackup = await readOptionalUtf8(container.fs, lockPath);

        const baseManifest = parseManifest(manifestBackup.content, name);
        assertNoLifecycleScripts(baseManifest, true, 'root package.json');
        const existingLock = parseOptionalLock(lockBackup.content);

        const packumentCache = new Map<string, Packument>();
        const fetchPackument = async (pkgName: string): Promise<Packument> => {
          const cached = packumentCache.get(pkgName);
          if (cached) return cached;
          throwIfAborted(signal);
          const encoded = encodePackageName(pkgName);
          const url = `${registryOrigin}/${encoded}`;
          const res = await fetchImpl(url, {
            method: 'GET',
            credentials: 'omit',
            redirect: 'error',
            headers: {
              Accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9',
            },
            ...(signal ? { signal } : {}),
          });
          if (!res.ok) {
            throw new Error(`Registry returned HTTP ${res.status} for ${pkgName}`);
          }
          const rawText = await readBoundedText(res, maxResponseBytes, signal);
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            throw new Error(`Invalid JSON packument received for ${pkgName}`);
          }
          if (!isPlainObject(parsed)) {
            throw new Error(`Expected packument object for ${pkgName}`);
          }
          packumentCache.set(pkgName, parsed as Packument);
          return parsed as Packument;
        };

        // Resolve the requested package first so we record its concrete version/range.
        const targetPackument = await fetchPackument(name);
        const targetRange = requestedSpec ?? 'latest';
        const targetVersion = pickMatchingVersion(name, targetPackument, targetRange);
        const recordedRange =
          requestedSpec === undefined || isDistTag(targetPackument, requestedSpec)
            ? `^${targetVersion}`
            : requestedSpec;

        const nextManifest = cloneJsonObject(baseManifest);
        const targetSection = findExistingSection(nextManifest, name) ?? defaultSection;
        const sectionMap = getStringRecord(nextManifest, targetSection);
        const updatedSection: Record<string, string> = { ...sectionMap, [name]: recordedRange };
        nextManifest[targetSection] = updatedSection;

        // Build the full root dependency map for lockfile v3 generation.
        const lockPackages: Record<string, Record<string, unknown>> = {};
        const occupied = new Map<string, ResolvedNode>();
        let resolvedCount = 0;

        const rootLockEntry: Record<string, unknown> = {
          name: typeof nextManifest.name === 'string' ? nextManifest.name : 'sandbox-app',
          version: typeof nextManifest.version === 'string' ? nextManifest.version : '1.0.0',
        };
        for (const section of DEP_SECTIONS) {
          const deps = getStringRecord(nextManifest, section);
          if (Object.keys(deps).length > 0) {
            rootLockEntry[section] = sortStringRecord(deps);
            nextManifest[section] = sortStringRecord(deps);
          }
        }
        lockPackages[''] = rootLockEntry;

        const rootDeps = getStringRecord(nextManifest, 'dependencies');
        const rootDevDeps = getStringRecord(nextManifest, 'devDependencies');
        const rootOptDeps = getStringRecord(nextManifest, 'optionalDependencies');

        interface PendingChildTree {
          readonly parentLocation: string;
          readonly deps: Record<string, string>;
          readonly optional: boolean;
          readonly depth: number;
          readonly ancestors: readonly string[];
        }

        const pendingTrees: PendingChildTree[] = [
          {
            parentLocation: '',
            deps: { ...rootDeps, ...rootDevDeps },
            optional: false,
            depth: 1,
            ancestors: [],
          },
        ];
        if (!omitOptional && Object.keys(rootOptDeps).length > 0) {
          pendingTrees.push({
            parentLocation: '',
            deps: rootOptDeps,
            optional: true,
            depth: 1,
            ancestors: [],
          });
        }

        for (let queueIndex = 0; queueIndex < pendingTrees.length; queueIndex++) {
          const item = pendingTrees[queueIndex]!;
          if (item.depth > maxDepth) {
            throw new Error(`Dependency resolution exceeded maxDepth (${maxDepth})`);
          }
          const depNames = Object.keys(item.deps).sort((a, b) => {
            if (
              item.parentLocation === '' &&
              existingLock &&
              isPlainObject(existingLock.packages)
            ) {
              const aLocked = Object.hasOwn(existingLock.packages, `node_modules/${a}`);
              const bLocked = Object.hasOwn(existingLock.packages, `node_modules/${b}`);
              if (aLocked !== bLocked) return aLocked ? -1 : 1;
            }
            return a < b ? -1 : a > b ? 1 : 0;
          });
          for (const depName of depNames) {
            throwIfAborted(signal);
            validatePackageName(depName);
            const range = item.deps[depName];
            if (typeof range !== 'string' || range.trim().length === 0) {
              throw new Error(`Invalid dependency range for ${depName}`);
            }
            if (omitOptional && item.optional) continue;

            const existingPlacement = findVisiblePlacement(item.parentLocation, depName, occupied);
            const packument = await fetchPackument(depName);
            const versionHint = getLockedVersionHint(existingLock, item.parentLocation, depName);
            const resolvedVersion =
              existingPlacement && satisfiesVersion(existingPlacement.version, range)
                ? existingPlacement.version
                : versionHint && satisfiesVersion(versionHint, range)
                  ? versionHint
                  : pickMatchingVersion(depName, packument, range);

            if (existingPlacement && existingPlacement.version === resolvedVersion) {
              continue;
            }

            const versionMeta = getVersionMetadata(packument, depName, resolvedVersion);
            const isPlatformOrScripted = hasPlatformOrInstallScript(versionMeta);
            if (isPlatformOrScripted) {
              if (item.optional && pruneOptionalPlatform) continue;
              throw new Error(
                `Package ${depName}@${resolvedVersion} requires unsupported platform bindings or install scripts`,
              );
            }
            if (!item.optional) {
              assertNoLifecycleScripts(
                versionMeta as Record<string, unknown>,
                false,
                `${depName}@${resolvedVersion}`,
              );
            }

            const { resolved, integrity } = validateDist(versionMeta, depName, resolvedVersion);
            const bin = normalizeBin(versionMeta.bin, depName);
            const childDeps = getStringRecord(
              versionMeta as Record<string, unknown>,
              'dependencies',
            );
            const childOptionalDeps = getStringRecord(
              versionMeta as Record<string, unknown>,
              'optionalDependencies',
            );

            const location = choosePlacementLocation(
              item.parentLocation,
              depName,
              resolvedVersion,
              occupied,
            );
            if (resolvedCount >= maxPackages) {
              throw new Error(`Dependency resolution exceeded maxPackages (${maxPackages})`);
            }

            const node: ResolvedNode = {
              name: depName,
              version: resolvedVersion,
              resolved,
              integrity,
              optional: item.optional,
              ...(Array.isArray(versionMeta.cpu) ? { cpu: [...versionMeta.cpu] } : {}),
              ...(bin ? { bin } : {}),
              dependencies: sortStringRecord(childDeps),
              optionalDependencies: sortStringRecord(childOptionalDeps),
              location,
            };
            occupied.set(location, node);
            resolvedCount++;

            const lockEntry: Record<string, unknown> = {
              version: node.version,
              resolved: node.resolved,
              integrity: node.integrity,
            };
            if (node.cpu) {
              lockEntry.cpu = [...node.cpu];
            }
            if (Object.keys(node.dependencies).length > 0) {
              lockEntry.dependencies = node.dependencies;
            }
            if (Object.keys(node.optionalDependencies).length > 0) {
              lockEntry.optionalDependencies = node.optionalDependencies;
            }
            if (node.bin) {
              lockEntry.bin = node.bin;
            }
            if (node.optional) {
              lockEntry.optional = true;
            }
            lockPackages[location] = lockEntry;

            const cycleKey = `${depName}@${resolvedVersion}`;
            if (item.ancestors.includes(cycleKey)) continue;
            const nextAncestors = [...item.ancestors, cycleKey];
            if (Object.keys(childDeps).length > 0) {
              pendingTrees.push({
                parentLocation: location,
                deps: childDeps,
                optional: item.optional,
                depth: item.depth + 1,
                ancestors: nextAncestors,
              });
            }
            if (!omitOptional && Object.keys(childOptionalDeps).length > 0) {
              pendingTrees.push({
                parentLocation: location,
                deps: childOptionalDeps,
                optional: true,
                depth: item.depth + 1,
                ancestors: nextAncestors,
              });
            }
          }
        }

        const sortedPackages: Record<string, Record<string, unknown>> = {
          '': lockPackages['']!,
        };
        for (const loc of Object.keys(lockPackages)
          .filter((key) => key !== '')
          .sort()) {
          sortedPackages[loc] = lockPackages[loc]!;
        }

        const nextLock = {
          name: rootLockEntry.name,
          version: rootLockEntry.version,
          lockfileVersion: 3,
          requires: true,
          packages: sortedPackages,
        };

        // Ensure cwd exists, write manifest + lockfile, run container.install(),
        // and roll back both files if anything fails (including SHA-512 mismatch).
        if (cwd !== '/') {
          await container.fs.mkdir(cwd, { recursive: true });
        }
        try {
          await container.fs.writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`);
          await container.fs.writeFile(lockPath, `${JSON.stringify(nextLock, null, 2)}\n`);
          const installOpts: NodeInstallOptionsLike = { cwd };
          if (options.omitOptional !== undefined) installOpts.omitOptional = options.omitOptional;
          if (options.cacheBackend !== undefined) installOpts.cacheBackend = options.cacheBackend;
          if (signal !== undefined) installOpts.signal = signal;
          await container.install!(installOpts);
        } catch (err) {
          await restoreFile(container.fs, manifestPath, manifestBackup);
          await restoreFile(container.fs, lockPath, lockBackup);
          throw err;
        }

        return {
          installed: true,
          name,
          version: targetVersion,
          range: recordedRange,
          packagesResolved: resolvedCount,
          lockfileUpdated: true,
          cwd,
        };
      };

      const resultPromise = queue.then(run, run);
      queue = resultPromise.then(
        () => undefined,
        () => undefined,
      );
      return resultPromise;
    },
  };
}

function validateRegistryOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid registryUrl: ${raw}`);
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'registry.npmjs.org' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    url.search !== '' ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new Error(
      `Unsupported registryUrl "${raw}". Only https://registry.npmjs.org is supported.`,
    );
  }
  return DEFAULT_REGISTRY_ORIGIN;
}

function validatePackageName(raw: string): string {
  const name = raw.trim();
  if (!name || name.length > 214 || name.includes('\0') || name.includes('\\')) {
    throw new Error(`Invalid package name: ${raw}`);
  }
  if (name.startsWith('@')) {
    const parts = name.split('/');
    if (parts.length !== 2) throw new Error(`Invalid scoped package name: ${raw}`);
    const scope = parts[0]!.slice(1);
    const pkg = parts[1]!;
    if (!validNamePart(scope) || !validNamePart(pkg)) {
      throw new Error(`Invalid scoped package name: ${raw}`);
    }
    return name;
  }
  if (name.includes('/') || !validNamePart(name)) {
    throw new Error(`Invalid package name: ${raw}`);
  }
  return name;
}

function validNamePart(segment: string): boolean {
  if (!segment || segment.length > 214 || !SAFE_SEGMENT_RE.test(segment)) return false;
  const low = segment.toLowerCase();
  return low !== 'node_modules' && low !== 'favicon.ico';
}

function encodePackageName(name: string): string {
  return name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJsonObject(obj: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

function getStringRecord(obj: Record<string, unknown>, key: string): Record<string, string> {
  if (!Object.hasOwn(obj, key)) return {};
  const value = obj[key];
  if (!isPlainObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function sortStringRecord(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) {
    out[key] = record[key]!;
  }
  return out;
}

function findExistingSection(
  manifest: Record<string, unknown>,
  pkgName: string,
): NpmDependencySection | undefined {
  for (const section of DEP_SECTIONS) {
    const deps = getStringRecord(manifest, section);
    if (Object.hasOwn(deps, pkgName)) return section;
  }
  return undefined;
}

function assertNoLifecycleScripts(
  manifest: Record<string, unknown>,
  isRoot: boolean,
  label: string,
): void {
  const scripts = Object.hasOwn(manifest, 'scripts') ? manifest.scripts : undefined;
  const blocked = isRoot ? ROOT_LIFECYCLE_SCRIPTS : INSTALL_LIFECYCLE_SCRIPTS;
  if (isPlainObject(scripts) && blocked.some((name) => Object.hasOwn(scripts, name))) {
    throw new Error(`Lifecycle scripts are not supported (${label})`);
  }
}

function isSupportedCpu(cpu: unknown): boolean {
  if (cpu === undefined) return true;
  return (
    Array.isArray(cpu) &&
    cpu.every((value): value is string => typeof value === 'string') &&
    cpu.includes('wasm32') &&
    !cpu.includes('!wasm32')
  );
}

function hasPlatformOrInstallScript(meta: PackumentVersion): boolean {
  if (meta.os !== undefined || !isSupportedCpu(meta.cpu) || meta.hasInstallScript === true) {
    return true;
  }
  if (isPlainObject(meta.scripts)) {
    return INSTALL_LIFECYCLE_SCRIPTS.some((name) =>
      Object.hasOwn(meta.scripts as Record<string, unknown>, name),
    );
  }
  return false;
}

function validateDist(
  meta: PackumentVersion,
  pkgName: string,
  version: string,
): { resolved: string; integrity: string } {
  if (!isPlainObject(meta.dist)) {
    throw new Error(`Missing dist metadata for ${pkgName}@${version}`);
  }
  const tarball = meta.dist.tarball;
  const integrity = meta.dist.integrity;
  if (typeof tarball !== 'string' || typeof integrity !== 'string') {
    throw new Error(`Missing tarball URL or integrity for ${pkgName}@${version}`);
  }
  let url: URL;
  try {
    url = new URL(tarball);
  } catch {
    throw new Error(`Invalid tarball URL for ${pkgName}@${version}: ${tarball}`);
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'registry.npmjs.org' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== ''
  ) {
    throw new Error(`Refusing non-registry tarball URL for ${pkgName}@${version}: ${tarball}`);
  }
  const match = integrity.length === 95 ? INTEGRITY_RE.exec(integrity) : null;
  if (!match) {
    throw new Error(`A canonical SHA-512 integrity value is required for ${pkgName}@${version}`);
  }
  let canonical = false;
  try {
    const raw = atob(match[1]!);
    canonical = raw.length === 64 && btoa(raw) === match[1];
  } catch {
    canonical = false;
  }
  if (!canonical) {
    throw new Error(`Invalid SHA-512 integrity encoding for ${pkgName}@${version}`);
  }
  return { resolved: url.href, integrity };
}

function normalizeBin(rawBin: unknown, pkgName: string): Record<string, string> | undefined {
  if (typeof rawBin === 'string' && rawBin.length > 0) {
    const shortName = pkgName.split('/').at(-1) ?? pkgName;
    return { [shortName]: rawBin };
  }
  if (isPlainObject(rawBin)) {
    const out: Record<string, string> = {};
    for (const key of Object.keys(rawBin).sort()) {
      const value = rawBin[key];
      if (typeof value === 'string' && value.length > 0) {
        out[key] = value;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

function findVisiblePlacement(
  parentLocation: string,
  depName: string,
  occupied: ReadonlyMap<string, ResolvedNode>,
): ResolvedNode | undefined {
  let cursor = parentLocation;
  for (;;) {
    const candidate = cursor ? `${cursor}/node_modules/${depName}` : `node_modules/${depName}`;
    const node = occupied.get(candidate);
    if (node) return node;
    if (!cursor) return undefined;
    const idx = cursor.lastIndexOf('/node_modules/');
    cursor = idx >= 0 ? cursor.slice(0, idx) : '';
  }
}

function choosePlacementLocation(
  parentLocation: string,
  depName: string,
  version: string,
  occupied: ReadonlyMap<string, ResolvedNode>,
): string {
  const rootLoc = `node_modules/${depName}`;
  const rootExisting = occupied.get(rootLoc);
  if (!rootExisting || rootExisting.version === version) return rootLoc;
  if (!parentLocation) return rootLoc;
  return `${parentLocation}/node_modules/${depName}`;
}

function getLockedVersionHint(
  lock: Record<string, unknown> | null,
  parentLocation: string,
  depName: string,
): string | undefined {
  if (!lock || !isPlainObject(lock.packages)) return undefined;
  const packages = lock.packages;
  const candidates: string[] = [];
  if (parentLocation) candidates.push(`${parentLocation}/node_modules/${depName}`);
  candidates.push(`node_modules/${depName}`);
  for (const loc of candidates) {
    if (!Object.hasOwn(packages, loc)) continue;
    const entry = packages[loc];
    if (isPlainObject(entry) && typeof entry.version === 'string') {
      return entry.version;
    }
  }
  return undefined;
}

function isDistTag(packument: Packument, spec: string): boolean {
  if (!isPlainObject(packument['dist-tags'])) return false;
  return Object.hasOwn(packument['dist-tags'], spec);
}

function getVersionMetadata(
  packument: Packument,
  pkgName: string,
  version: string,
): PackumentVersion {
  if (!isPlainObject(packument.versions) || !Object.hasOwn(packument.versions, version)) {
    throw new Error(`Version ${version} not found in packument for ${pkgName}`);
  }
  const meta = packument.versions[version];
  if (!isPlainObject(meta)) {
    throw new Error(`Invalid version metadata for ${pkgName}@${version}`);
  }
  return meta as PackumentVersion;
}

function pickMatchingVersion(pkgName: string, packument: Packument, range: string): string {
  if (!isPlainObject(packument.versions)) {
    throw new Error(`Packument for ${pkgName} is missing versions`);
  }
  const distTags = isPlainObject(packument['dist-tags']) ? packument['dist-tags'] : {};
  const trimmed = range.trim();
  if (Object.hasOwn(distTags, trimmed) && typeof distTags[trimmed] === 'string') {
    const tagged = distTags[trimmed] as string;
    if (Object.hasOwn(packument.versions, tagged)) return tagged;
  }

  const parsedVersions: ParsedSemver[] = [];
  for (const version of Object.keys(packument.versions)) {
    const parsed = parseSemver(version);
    if (parsed) parsedVersions.push(parsed);
  }
  parsedVersions.sort((a, b) => compareSemver(b, a));

  if (trimmed === '' || trimmed === '*' || trimmed.toLowerCase() === 'x') {
    const latest = distTags.latest;
    if (typeof latest === 'string' && Object.hasOwn(packument.versions, latest)) {
      return latest;
    }
    const stable = parsedVersions.find((v) => v.prerelease.length === 0);
    if (stable) return stable.raw;
    if (parsedVersions[0]) return parsedVersions[0].raw;
    throw new Error(`No versions available for ${pkgName}`);
  }

  for (const candidate of parsedVersions) {
    if (satisfiesParsed(candidate, trimmed)) return candidate.raw;
  }
  throw new Error(`No version of ${pkgName} satisfies "${range}"`);
}

function satisfiesVersion(version: string, range: string): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return version === range.trim();
  return satisfiesParsed(parsed, range);
}

function satisfiesParsed(version: ParsedSemver, rawRange: string): boolean {
  const trimmed = rawRange.trim();
  if (trimmed === '' || trimmed === '*' || trimmed.toLowerCase() === 'x') {
    return version.prerelease.length === 0;
  }
  const branches = trimmed.split('||');
  for (const branch of branches) {
    const comparators = compileRangeBranch(branch.trim());
    if (!comparators) continue;
    if (matchesComparatorSet(version, comparators)) return true;
  }
  return false;
}

function matchesComparatorSet(
  version: ParsedSemver,
  comparators: readonly SemverComparator[],
): boolean {
  if (comparators.length === 0) return version.prerelease.length === 0;
  if (version.prerelease.length > 0) {
    const allowsPre = comparators.some(
      (c) =>
        c.version.prerelease.length > 0 &&
        c.version.major === version.major &&
        c.version.minor === version.minor &&
        c.version.patch === version.patch,
    );
    if (!allowsPre) return false;
  }
  for (const c of comparators) {
    const cmp = compareSemver(version, c.version);
    if (c.op === '=' && cmp !== 0) return false;
    if (c.op === '<' && !(cmp < 0)) return false;
    if (c.op === '<=' && !(cmp <= 0)) return false;
    if (c.op === '>' && !(cmp > 0)) return false;
    if (c.op === '>=' && !(cmp >= 0)) return false;
  }
  return true;
}

function compileRangeBranch(branch: string): SemverComparator[] | null {
  if (!branch || branch === '*' || branch.toLowerCase() === 'x') return [];
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(branch);
  if (hyphen) {
    const low = parsePartial(hyphen[1]!);
    const high = parsePartial(hyphen[2]!);
    if (!low || !high) return null;
    const out: SemverComparator[] = [{ op: '>=', version: low.lower }];
    out.push(...high.upperInclusive);
    return out;
  }
  const tokens = branch.replace(/([<>]=?|[~^=])\s+/g, '$1').split(/\s+/);
  const out: SemverComparator[] = [];
  for (const token of tokens) {
    if (!token || token === '*' || token.toLowerCase() === 'x') continue;
    const opMatch = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
    if (!opMatch) return null;
    const op = opMatch[1] ?? '';
    const spec = opMatch[2]!;
    const partial = parsePartial(spec);
    if (!partial) return null;
    if (op === '^') {
      out.push({ op: '>=', version: partial.lower });
      out.push({ op: '<', version: caretUpper(partial) });
    } else if (op === '~') {
      out.push({ op: '>=', version: partial.lower });
      out.push({ op: '<', version: tildeUpper(partial) });
    } else if (op === '>=') {
      out.push({ op: '>=', version: partial.lower });
    } else if (op === '>') {
      if (partial.hasWildcard) {
        out.push({ op: '>=', version: partial.nextAfter });
      } else {
        out.push({ op: '>', version: partial.lower });
      }
    } else if (op === '<=') {
      out.push(...partial.upperInclusive);
    } else if (op === '<') {
      out.push({ op: '<', version: partial.lower });
    } else {
      if (partial.hasWildcard) {
        out.push({ op: '>=', version: partial.lower });
        out.push({ op: '<', version: partial.nextAfter });
      } else {
        out.push({ op: '=', version: partial.lower });
      }
    }
  }
  return out;
}

interface ParsedPartial {
  readonly lower: ParsedSemver;
  readonly major: number;
  readonly minor: number | null;
  readonly patch: number | null;
  readonly hasWildcard: boolean;
  readonly nextAfter: ParsedSemver;
  readonly upperInclusive: readonly SemverComparator[];
}

function makeSemver(major: number, minor: number, patch: number, pre = ''): ParsedSemver {
  const prerelease = pre
    ? pre.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major,
    minor,
    patch,
    prerelease,
    raw: `${major}.${minor}.${patch}${pre ? `-${pre}` : ''}`,
  };
}

function parseSemver(raw: string): ParsedSemver | null {
  const clean = raw.trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(clean);
  if (!m) return null;
  return makeSemver(Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? '');
}

function parsePartial(raw: string): ParsedPartial | null {
  const clean = raw.trim().replace(/^v/i, '');
  const m =
    /^(\d+)(?:\.(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?)?)?$/.exec(
      clean,
    );
  if (!m) return null;
  const major = Number(m[1]);
  const minorStr = m[2];
  const patchStr = m[3];
  const pre = m[4] ?? '';
  const minor = minorStr === undefined || isWild(minorStr) ? null : Number(minorStr);
  const patch = patchStr === undefined || isWild(patchStr) ? null : Number(patchStr);
  const hasWildcard = minor === null || patch === null;
  const lower = makeSemver(major, minor ?? 0, patch ?? 0, hasWildcard ? '' : pre);
  const nextAfter =
    minor === null
      ? makeSemver(major + 1, 0, 0, '0')
      : patch === null
        ? makeSemver(major, minor + 1, 0, '0')
        : makeSemver(major, minor, patch + 1, '0');
  const upperInclusive: SemverComparator[] = hasWildcard
    ? [{ op: '<', version: nextAfter }]
    : [{ op: '<=', version: lower }];
  return { lower, major, minor, patch, hasWildcard, nextAfter, upperInclusive };
}

function isWild(token: string): boolean {
  return token === '*' || token === 'x' || token === 'X';
}

function caretUpper(p: ParsedPartial): ParsedSemver {
  if (p.major > 0) return makeSemver(p.major + 1, 0, 0, '0');
  if (p.minor === null) return makeSemver(1, 0, 0, '0');
  if (p.minor > 0) return makeSemver(0, p.minor + 1, 0, '0');
  if (p.patch === null) return makeSemver(0, 1, 0, '0');
  return makeSemver(0, 0, p.patch + 1, '0');
}

function tildeUpper(p: ParsedPartial): ParsedSemver {
  if (p.minor === null) return makeSemver(p.major + 1, 0, 0, '0');
  return makeSemver(p.major, p.minor + 1, 0, '0');
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    if (typeof left === 'number') return -1;
    if (typeof right === 'number') return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

function parseManifest(raw: string | null, fallbackPkg: string): Record<string, unknown> {
  if (raw === null) {
    return { name: 'sandbox-app', version: '1.0.0', private: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid package.json while installing ${fallbackPkg}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Expected package.json to contain a JSON object');
  }
  return parsed;
}

function parseOptionalLock(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed) && parsed.lockfileVersion === 3) return parsed;
  } catch {
    // Ignore malformed prior lockfile; regeneration writes a valid v3 lockfile.
  }
  return null;
}

async function readOptionalUtf8(
  fs: NodeContainerLike['fs'],
  filePath: string,
): Promise<FileBackup> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return {
      exists: true,
      content: typeof raw === 'string' ? raw : textDecoder.decode(raw),
    };
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return { exists: false, content: null };
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('ENOENT')) return { exists: false, content: null };
    throw err;
  }
}

async function restoreFile(
  fs: NodeContainerLike['fs'],
  filePath: string,
  backup: FileBackup,
): Promise<void> {
  try {
    if (backup.exists && backup.content !== null) {
      await fs.writeFile(filePath, backup.content);
    } else {
      await fs.rm(filePath, { force: true });
    }
  } catch {
    // Best-effort rollback; keep the original install failure as the thrown error.
  }
}

async function readBoundedText(
  res: Response,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  const lengthHeader = res.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Registry response exceeds ${maxBytes} bytes`);
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (text.length > maxBytes) {
      throw new Error(`Registry response exceeds ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      throwIfAborted(signal);
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Registry response exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return textDecoder.decode(merged);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  if (typeof DOMException !== 'undefined') {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  throw err;
}
