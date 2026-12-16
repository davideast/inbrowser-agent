import { parse as parseEsm } from 'es-module-lexer/js';
import path from 'path-browserify';
import type { TestRunnerBuiltinsDeps } from '../builtins/test-runner';
import { getExecArgvValues, hasExecArgvFlag, stripTestRunnerFlag } from '../exec-argv';
import { pathToFileURL } from '../file-url';
import { GLOBSTAR, Matcher, type Segment } from '../glob-match';
import { stripTypeScriptTypes } from '../strip-types';
import type { FileHarnessContext } from './harness';
import { type TestsStreamHandle, createTestsStream } from './reporters';
import { type SnapshotManager, createSnapshotSession } from './snapshot';
import {
  type TestSummaryCounts,
  createInvalidArgType,
  createInvalidArgValue,
  createOutOfRange,
  createTestFailureError,
  formatSummaryDiagnosticMessages,
  getProcessExecArgv,
  isRecord,
} from './types';

export interface RunHarnessBridge {
  getEnclosingFileHarness(): object | undefined;
  withRunLock<R>(enclosing: object | undefined, fn: () => Promise<R>): Promise<R>;
  runWithFileHarness<R>(
    fileContext: FileHarnessContext,
    fn: (hasActivity: () => boolean) => Promise<R>,
  ): Promise<{
    result: R;
    summary: { success: boolean; counts: TestSummaryCounts; durationMs: number };
  }>;
  checkpointIsolation(): () => void;
  syncExecArgv(): void;
}

export interface RunOptions {
  concurrency?: number | boolean;
  cwd?: string;
  files?: ReadonlyArray<string>;
  globPatterns?: ReadonlyArray<string>;
  only?: boolean;
  setup?: (root: TestsStreamHandle) => unknown;
  signal?: AbortSignal;
  timeout?: number;
  argv?: ReadonlyArray<string>;
  execArgv?: ReadonlyArray<string>;
  isolation?: 'process' | 'none';
  shard?: { index: number; total: number };
  testNamePatterns?: string | RegExp | ReadonlyArray<string | RegExp>;
  testSkipPatterns?: string | RegExp | ReadonlyArray<string | RegExp>;
  updateSnapshots?: boolean;
  watch?: boolean;
}

const DEFAULT_TEST_GLOBS: ReadonlyArray<string> = [
  '**/test/**/*.{cjs,mjs,js,cts,mts,ts}',
  '**/*.test.{cjs,mjs,js,cts,mts,ts}',
  '**/*-test.{cjs,mjs,js,cts,mts,ts}',
  '**/*_test.{cjs,mjs,js,cts,mts,ts}',
  '**/test-*.{cjs,mjs,js,cts,mts,ts}',
  '**/test.{cjs,mjs,js,cts,mts,ts}',
];

export function parseTestPattern(input: string): RegExp {
  if (input.startsWith('/')) {
    const last = input.lastIndexOf('/');
    if (last > 0) {
      const flags = input.slice(last + 1);
      if (/^[dgimsuvy]*$/.test(flags)) {
        try {
          return new RegExp(input.slice(1, last), flags);
        } catch {
          // Fall through to plain pattern parsing.
        }
      }
    }
  }
  return new RegExp(input);
}

function normalizePatternList(
  optionName: string,
  input: unknown,
): ReadonlyArray<RegExp> | undefined {
  if (input === undefined) return undefined;
  const items = Array.isArray(input) ? input : [input];
  const out: RegExp[] = [];
  for (const item of items) {
    if (item instanceof RegExp) {
      out.push(item);
    } else if (typeof item === 'string') {
      out.push(parseTestPattern(item));
    } else {
      throw createInvalidArgType(optionName, 'of type string, RegExp, or Array', item);
    }
  }
  return out;
}

export function execArgvPatterns(
  execArgv: readonly string[],
  flag: '--test-name-pattern' | '--test-skip-pattern',
): ReadonlyArray<RegExp> | undefined {
  const values = getExecArgvValues(execArgv, flag);
  if (values.length === 0) return undefined;
  return values.map(parseTestPattern);
}

export function execArgvTimeout(execArgv: readonly string[]): number | undefined {
  const values = getExecArgvValues(execArgv, '--test-timeout');
  if (values.length === 0) return undefined;
  const raw = values[values.length - 1];
  const parsed = raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2_147_483_647) {
    throw createOutOfRange('--test-timeout', '>= 0 && <= 2147483647', raw);
  }
  return parsed === 0 ? undefined : parsed;
}

interface DirEntry {
  name: string;
  isDir: boolean;
  isFile: boolean;
}

export function discoverTestFiles(
  fsObj: Record<string, unknown>,
  baseDir: string,
  globPatterns: ReadonlyArray<string>,
): string[] {
  const readdirSync = fsObj.readdirSync;
  const statSync = fsObj.statSync;
  const lstatSync = typeof fsObj.lstatSync === 'function' ? fsObj.lstatSync : statSync;
  if (typeof readdirSync !== 'function') return [];

  const statKind = (target: string): 'file' | 'dir' | 'none' => {
    if (typeof statSync !== 'function') return 'none';
    try {
      const st = statSync.call(fsObj, target);
      if (isRecord(st)) {
        if (typeof st.isFile === 'function' && st.isFile()) return 'file';
        if (typeof st.isDirectory === 'function' && st.isDirectory()) return 'dir';
      }
    } catch {
      // Missing path or dangling symlink.
    }
    return 'none';
  };

  const toDirEntry = (absDir: string, name: string, st: Record<string, unknown>): DirEntry => {
    const isDir = typeof st.isDirectory === 'function' && Boolean(st.isDirectory());
    let isFile = typeof st.isFile === 'function' && Boolean(st.isFile());
    // Follow symlinks to files in wildcard discovery (matching literal segments)
    // but do not recurse through symlinked directories to avoid cycles.
    if (
      !isDir &&
      !isFile &&
      typeof st.isSymbolicLink === 'function' &&
      Boolean(st.isSymbolicLink()) &&
      statKind(path.join(absDir, name)) === 'file'
    ) {
      isFile = true;
    }
    return { name, isDir, isFile };
  };

  const dirCache = new Map<string, DirEntry[]>();
  const listDir = (absDir: string): DirEntry[] => {
    const cached = dirCache.get(absDir);
    if (cached) return cached;
    const out: DirEntry[] = [];
    dirCache.set(absDir, out);
    let entries: unknown;
    try {
      entries = readdirSync.call(fsObj, absDir, { withFileTypes: true });
    } catch {
      return out;
    }
    if (!Array.isArray(entries)) return out;
    for (const rawEntry of entries) {
      if (typeof rawEntry === 'string') {
        if (typeof lstatSync !== 'function') continue;
        try {
          const st = lstatSync.call(fsObj, path.join(absDir, rawEntry));
          if (isRecord(st)) out.push(toDirEntry(absDir, rawEntry, st));
        } catch {
          // Ignore unreadable entries.
        }
      } else if (isRecord(rawEntry) && typeof rawEntry.name === 'string') {
        out.push(toDirEntry(absDir, rawEntry.name, rawEntry));
      }
    }
    return out;
  };

  const found = new Set<string>();
  const rootBase = path.resolve('/', baseDir);

  for (const rawPattern of globPatterns) {
    const matcher = new Matcher(rawPattern);
    for (const segs of matcher.set) {
      if (segs.length === 0) continue;
      let startDir = rootBase;
      let startIdx = 0;
      if (segs[0] === '') {
        startDir = '/';
        while (startIdx < segs.length && segs[startIdx] === '') startIdx += 1;
        if (startIdx >= segs.length) continue;
      }
      const visited = new Set<string>();
      const step = (absDir: string, idx: number): void => {
        const key = `${idx}\0${absDir}`;
        if (visited.has(key)) return;
        visited.add(key);
        const seg: Segment = segs[idx];
        const isLast = idx + 1 === segs.length;
        if (seg === '') return;
        if (seg === '.') {
          if (!isLast) step(absDir, idx + 1);
          return;
        }
        if (seg === '..') {
          if (!isLast) step(path.dirname(absDir), idx + 1);
          return;
        }
        if (seg === GLOBSTAR) {
          if (!isLast) step(absDir, idx + 1);
          for (const ent of listDir(absDir)) {
            if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
            const child = path.join(absDir, ent.name);
            if (isLast && ent.isFile) found.add(child);
            if (ent.isDir) step(child, idx);
          }
          return;
        }
        if (typeof seg === 'string') {
          const child = path.join(absDir, seg);
          const kind = statKind(child);
          if (isLast) {
            if (kind === 'file') found.add(child);
          } else if (kind === 'dir') {
            step(child, idx + 1);
          }
          return;
        }
        for (const ent of listDir(absDir)) {
          if (ent.name === 'node_modules') continue;
          if (!seg.test(ent.name)) continue;
          const child = path.join(absDir, ent.name);
          if (isLast) {
            if (ent.isFile) found.add(child);
          } else if (ent.isDir) {
            step(child, idx + 1);
          }
        }
      };
      step(startDir, startIdx);
    }
  }

  return [...found].sort();
}

function hasEsmSyntax(source: string, isTs: boolean): boolean {
  try {
    const stripped = (isTs ? stripTypeScriptTypes(source, { mode: 'strip' }) : source).replace(
      /^#![^\n]*/,
      '',
    );
    const [imports, exports, , hasModuleSyntax] = parseEsm(stripped);
    return Boolean(
      hasModuleSyntax ||
        exports.length > 0 ||
        imports.some((item) => item.d === -1 || item.d === -2),
    );
  } catch {
    return false;
  }
}

function detectTestFileKind(
  fsObj: Record<string, unknown>,
  filePath: string,
): 'esm' | 'cjs' | 'ambiguous' {
  if (filePath.endsWith('.mjs') || filePath.endsWith('.mts')) return 'esm';
  if (
    filePath.endsWith('.cjs') ||
    filePath.endsWith('.cts') ||
    filePath.endsWith('.json') ||
    filePath.endsWith('.node')
  ) {
    return 'cjs';
  }
  const isTs = filePath.endsWith('.ts');
  if (!isTs && !filePath.endsWith('.js')) return 'ambiguous';

  const readFileSync = fsObj.readFileSync;
  if (typeof readFileSync !== 'function') return 'ambiguous';
  let explicitCjs = false;
  let dir = path.dirname(filePath);
  for (;;) {
    const pkgJson = path.join(dir, 'package.json');
    let raw: unknown;
    let found = false;
    try {
      raw = readFileSync.call(fsObj, pkgJson, 'utf8');
      found = true;
    } catch (err) {
      if (
        isRecord(err) &&
        err.code !== undefined &&
        err.code !== 'ENOENT' &&
        err.code !== 'ENOTDIR'
      ) {
        break;
      }
    }
    if (found) {
      try {
        const text = String(raw).replace(/^\uFEFF/, '');
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) {
          if (parsed.type === 'module') return 'esm';
          if (parsed.type === 'commonjs') explicitCjs = true;
        }
      } catch {
        // Malformed nearest package.json terminates the upward search.
      }
      break;
    }
    if (dir === '/' || path.basename(dir) === 'node_modules') break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (explicitCjs && !isTs) return 'cjs';
  try {
    const source = readFileSync.call(fsObj, filePath, 'utf8');
    if (typeof source === 'string' && hasEsmSyntax(source, isTs)) return 'esm';
  } catch {
    // Missing or unreadable file: let the loader report it.
  }
  return 'ambiguous';
}

function isRequireEsmFailure(err: unknown): boolean {
  if (!isRecord(err)) return false;
  if (err.code === 'ERR_REQUIRE_ESM' || err.code === 'ERR_REQUIRE_ASYNC_MODULE') return true;
  return (
    err.code === 'ENOSYS' &&
    typeof err.message === 'string' &&
    err.message.includes('require of ESM')
  );
}

function validateStringArray(name: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw createInvalidArgType(name, 'an instance of Array', value);
  }
  return value.map((item, idx) => {
    if (typeof item !== 'string') {
      throw createInvalidArgType(`${name}[${idx}]`, 'of type string', item);
    }
    return item;
  });
}

export function createRunFunction(
  deps: TestRunnerBuiltinsDeps,
  bridge: RunHarnessBridge,
  snapshotManager: SnapshotManager,
  builtinsTarget?: Record<string, unknown>,
): (options?: unknown) => TestsStreamHandle {
  const esmRunCounts = new Map<string, number>();

  const getCjsCache = (): Record<string, unknown> | undefined => {
    try {
      let modBuiltin: unknown;
      if (builtinsTarget) {
        if (!Object.hasOwn(builtinsTarget, 'module')) return undefined;
        modBuiltin = builtinsTarget.module;
      } else if (deps.moduleMocks) {
        modBuiltin = deps.loadModule('node:module');
      } else {
        return undefined;
      }
      if (!isRecord(modBuiltin) && typeof modBuiltin !== 'function') return undefined;
      const cache = Reflect.get(modBuiltin, '_cache');
      return isRecord(cache) ? cache : undefined;
    } catch {
      return undefined;
    }
  };

  function run(rawOptions?: unknown): TestsStreamHandle {
    if (rawOptions !== undefined && (!isRecord(rawOptions) || Array.isArray(rawOptions))) {
      throw createInvalidArgType('options', 'of type object', rawOptions);
    }
    const optsRecord: Record<string, unknown> = isRecord(rawOptions) ? rawOptions : {};

    if (optsRecord.cwd !== undefined && typeof optsRecord.cwd !== 'string') {
      throw createInvalidArgType('options.cwd', 'of type string', optsRecord.cwd);
    }
    const filesOption = validateStringArray('options.files', optsRecord.files);
    const globOption = validateStringArray('options.globPatterns', optsRecord.globPatterns);
    if (filesOption !== undefined && globOption !== undefined) {
      throw createInvalidArgValue(
        'options.globPatterns',
        optsRecord.globPatterns,
        "cannot be used alongside 'options.files'",
      );
    }
    if (optsRecord.setup !== undefined && typeof optsRecord.setup !== 'function') {
      throw createInvalidArgType('options.setup', 'of type function', optsRecord.setup);
    }
    if (optsRecord.signal !== undefined && !(optsRecord.signal instanceof AbortSignal)) {
      throw createInvalidArgType('options.signal', 'an instance of AbortSignal', optsRecord.signal);
    }
    if (optsRecord.timeout !== undefined) {
      if (typeof optsRecord.timeout !== 'number') {
        throw createInvalidArgType('options.timeout', 'of type number', optsRecord.timeout);
      }
      if (
        Number.isNaN(optsRecord.timeout) ||
        optsRecord.timeout < 0 ||
        (Number.isFinite(optsRecord.timeout) && optsRecord.timeout > 2_147_483_647)
      ) {
        throw createOutOfRange('options.timeout', '>= 0 && <= 2147483647', optsRecord.timeout);
      }
    }
    if (optsRecord.only !== undefined && typeof optsRecord.only !== 'boolean') {
      throw createInvalidArgType('options.only', 'of type boolean', optsRecord.only);
    }
    if (optsRecord.watch !== undefined && typeof optsRecord.watch !== 'boolean') {
      throw createInvalidArgType('options.watch', 'of type boolean', optsRecord.watch);
    }
    if (
      optsRecord.updateSnapshots !== undefined &&
      typeof optsRecord.updateSnapshots !== 'boolean'
    ) {
      throw createInvalidArgType(
        'options.updateSnapshots',
        'of type boolean',
        optsRecord.updateSnapshots,
      );
    }
    let concurrencyOption: number | boolean | undefined;
    if (optsRecord.concurrency !== undefined) {
      if (typeof optsRecord.concurrency === 'boolean') {
        concurrencyOption = optsRecord.concurrency;
      } else if (typeof optsRecord.concurrency === 'number') {
        if (
          !Number.isInteger(optsRecord.concurrency) ||
          optsRecord.concurrency < 1 ||
          optsRecord.concurrency > 4_294_967_295
        ) {
          throw createOutOfRange(
            'options.concurrency',
            '>= 1 && <= 4294967295',
            optsRecord.concurrency,
          );
        }
        concurrencyOption = optsRecord.concurrency;
      } else {
        throw createInvalidArgType(
          'options.concurrency',
          'one of type boolean or number',
          optsRecord.concurrency,
        );
      }
    }
    let isolationOption: 'process' | 'none' | undefined;
    if (optsRecord.isolation !== undefined) {
      if (optsRecord.isolation !== 'process' && optsRecord.isolation !== 'none') {
        throw createInvalidArgValue(
          'options.isolation',
          optsRecord.isolation,
          "must be one of: 'process', 'none'",
        );
      }
      isolationOption = optsRecord.isolation;
    }
    const argvOption = validateStringArray('options.argv', optsRecord.argv);
    const execArgvOption = validateStringArray('options.execArgv', optsRecord.execArgv);

    let shardIndex = 1;
    let shardTotal = 1;
    if (optsRecord.shard !== undefined) {
      if (!isRecord(optsRecord.shard) || Array.isArray(optsRecord.shard)) {
        throw createInvalidArgType('options.shard', 'of type object', optsRecord.shard);
      }
      if (
        typeof optsRecord.shard.total !== 'number' ||
        !Number.isInteger(optsRecord.shard.total) ||
        optsRecord.shard.total < 1
      ) {
        throw createInvalidArgValue(
          'options.shard.total',
          optsRecord.shard.total,
          'must be a positive integer',
        );
      }
      if (
        typeof optsRecord.shard.index !== 'number' ||
        !Number.isInteger(optsRecord.shard.index) ||
        optsRecord.shard.index < 1 ||
        optsRecord.shard.index > optsRecord.shard.total
      ) {
        throw createInvalidArgValue(
          'options.shard.index',
          optsRecord.shard.index,
          `must be an integer between 1 and ${optsRecord.shard.total}`,
        );
      }
      shardIndex = optsRecord.shard.index;
      shardTotal = optsRecord.shard.total;
    }

    if (optsRecord.watch === true) {
      throw Object.assign(new Error('run() watch mode is not supported'), { code: 'ENOSYS' });
    }

    const procExecArgv = getProcessExecArgv(deps);
    const extraExecArgv = isolationOption === 'none' ? undefined : execArgvOption;
    const namePatterns =
      normalizePatternList('options.testNamePatterns', optsRecord.testNamePatterns) ??
      (extraExecArgv ? execArgvPatterns(extraExecArgv, '--test-name-pattern') : undefined) ??
      execArgvPatterns(procExecArgv, '--test-name-pattern');
    const skipPatterns =
      normalizePatternList('options.testSkipPatterns', optsRecord.testSkipPatterns) ??
      (extraExecArgv ? execArgvPatterns(extraExecArgv, '--test-skip-pattern') : undefined) ??
      execArgvPatterns(procExecArgv, '--test-skip-pattern');
    const cwdOption = typeof optsRecord.cwd === 'string' ? optsRecord.cwd : undefined;
    const baseDir = cwdOption ? path.resolve(deps.cwd(), cwdOption) : deps.cwd();

    let resolvedFiles: string[];
    if (filesOption !== undefined) {
      resolvedFiles = filesOption.map((f) => path.resolve(baseDir, f));
    } else {
      resolvedFiles = discoverTestFiles(deps.fs, baseDir, globOption ?? DEFAULT_TEST_GLOBS);
    }

    if (shardTotal > 1) {
      resolvedFiles = resolvedFiles.filter((_file, idx) => idx % shardTotal === shardIndex - 1);
    }

    const onlyOption =
      typeof optsRecord.only === 'boolean'
        ? optsRecord.only
        : hasExecArgvFlag(procExecArgv, '--test-only') ||
          Boolean(extraExecArgv && hasExecArgvFlag(extraExecArgv, '--test-only'));
    const hasExtraTimeout =
      extraExecArgv !== undefined && getExecArgvValues(extraExecArgv, '--test-timeout').length > 0;
    const timeoutOption =
      typeof optsRecord.timeout === 'number'
        ? optsRecord.timeout === 0
          ? undefined
          : optsRecord.timeout
        : hasExtraTimeout
          ? execArgvTimeout(extraExecArgv)
          : execArgvTimeout(procExecArgv);
    const signalOption = optsRecord.signal instanceof AbortSignal ? optsRecord.signal : undefined;
    const updateSnapshotsOption =
      typeof optsRecord.updateSnapshots === 'boolean'
        ? optsRecord.updateSnapshots
        : hasExecArgvFlag(procExecArgv, '--test-update-snapshots') ||
          Boolean(extraExecArgv && hasExecArgvFlag(extraExecArgv, '--test-update-snapshots'));
    const setupFn =
      typeof optsRecord.setup === 'function'
        ? // Invariant: narrowed optsRecord.setup to a callable function above.
          (optsRecord.setup as (root: TestsStreamHandle) => unknown)
        : undefined;
    const isolateFiles = isolationOption !== 'none';

    const enclosing = bridge.getEnclosingFileHarness();
    const stream = createTestsStream(deps);
    deps.retain();

    deps.setImmediate(() => {
      void bridge
        .withRunLock(enclosing, async () => {
          const runStartNs = deps.hrtimeNs();
          const aggregateCounts: TestSummaryCounts = {
            tests: 0,
            suites: 0,
            pass: 0,
            fail: 0,
            cancelled: 0,
            skipped: 0,
            todo: 0,
            topLevel: 0,
          };
          let anyFailed = false;
          const snapshotSession = createSnapshotSession(updateSnapshotsOption);

          const emitSyntheticFailure = (
            name: string,
            err: unknown,
            durationMs: number,
            file?: string,
          ): void => {
            anyFailed = true;
            aggregateCounts.tests += 1;
            aggregateCounts.fail += 1;
            aggregateCounts.topLevel += 1;
            const wrapped = createTestFailureError(err, 'testCodeFailure');
            const fileField = file ? { file } : {};
            stream.emitEvent({
              type: 'test:start',
              data: { nesting: 0, name, ...fileField },
            });
            stream.emitEvent({
              type: 'test:complete',
              data: {
                name,
                nesting: 0,
                testNumber: aggregateCounts.topLevel,
                ...fileField,
                details: { duration_ms: durationMs, type: 'test', passed: false, error: wrapped },
              },
            });
            stream.emitEvent({
              type: 'test:fail',
              data: {
                name,
                nesting: 0,
                testNumber: aggregateCounts.topLevel,
                ...fileField,
                details: { duration_ms: durationMs, type: 'test', error: wrapped },
              },
            });
          };

          try {
            if (signalOption?.aborted) {
              anyFailed = true;
            } else if (setupFn) {
              const setupStart = deps.hrtimeNs();
              try {
                const pending = Promise.resolve().then(() => setupFn(stream));
                if (signalOption) {
                  let onAbort: (() => void) | undefined;
                  const aborted = new Promise<never>((_resolve, reject) => {
                    onAbort = () =>
                      reject(
                        signalOption.reason instanceof Error
                          ? signalOption.reason
                          : Object.assign(new Error('The operation was aborted'), {
                              code: 'ABORT_ERR',
                              name: 'AbortError',
                            }),
                      );
                    signalOption.addEventListener('abort', onAbort, { once: true });
                  });
                  try {
                    await Promise.race([pending, aborted]);
                  } finally {
                    if (onAbort) signalOption.removeEventListener('abort', onAbort);
                    void pending.catch(() => {});
                    void aborted.catch(() => {});
                  }
                } else {
                  await pending;
                }
              } catch (setupErr) {
                emitSyntheticFailure(
                  '<setup>',
                  setupErr,
                  Number(deps.hrtimeNs() - setupStart) / 1_000_000,
                );
                resolvedFiles = [];
              }
            }

            for (let i = 0; i < resolvedFiles.length; i += 1) {
              if (signalOption?.aborted) {
                anyFailed = true;
                break;
              }
              const filePath = resolvedFiles[i];
              const fileStartNs = deps.hrtimeNs();
              const rollbackIsolation = isolateFiles ? bridge.checkpointIsolation() : undefined;
              const cjsCache = getCjsCache();
              if (cjsCache) Reflect.deleteProperty(cjsCache, filePath);
              const beforeKeys =
                isolateFiles && cjsCache ? new Set(Object.keys(cjsCache)) : undefined;
              const procRecord = isRecord(deps.process) ? deps.process : undefined;
              const swapArgv = isolateFiles && procRecord !== undefined;
              const prevArgv = swapArgv ? procRecord.argv : undefined;
              if (swapArgv) {
                const exec0 =
                  Array.isArray(prevArgv) && typeof prevArgv[0] === 'string'
                    ? prevArgv[0]
                    : '/bin/node';
                procRecord.argv = [exec0, filePath, ...(argvOption ?? [])];
              }
              const liveExec = procRecord ? getProcessExecArgv(deps) : [];
              const swapExec =
                isolateFiles &&
                procRecord !== undefined &&
                (execArgvOption !== undefined || hasExecArgvFlag(liveExec, '--test'));
              const prevExec = swapExec ? procRecord.execArgv : undefined;
              if (swapExec) {
                procRecord.execArgv = [...stripTestRunnerFlag(liveExec), ...(execArgvOption ?? [])];
                bridge.syncExecArgv();
              }
              const envRecord = isRecord(procRecord?.env) ? procRecord.env : undefined;
              const hadTestContext = envRecord
                ? Object.hasOwn(envRecord, 'NODE_TEST_CONTEXT')
                : false;
              const prevTestContext = envRecord ? envRecord.NODE_TEST_CONTEXT : undefined;
              if (envRecord) {
                envRecord.NODE_TEST_CONTEXT = 'child-v8';
              }

              try {
                const importFile = async (): Promise<void> => {
                  const prevCount = esmRunCounts.get(filePath) ?? 0;
                  esmRunCounts.set(filePath, prevCount + 1);
                  const base = /[?#%]/.test(filePath) ? pathToFileURL(filePath).href : filePath;
                  const specifier = prevCount === 0 ? base : `${base}?testRun=${prevCount}`;
                  await deps.importModule(specifier);
                };

                const { summary } = await bridge.runWithFileHarness(
                  {
                    filePath,
                    onlyMode: onlyOption,
                    timeout: timeoutOption,
                    signal: signalOption,
                    // Under process isolation concurrency governs file workers, not
                    // intra-file top-level tests (which still execute serially).
                    concurrency: isolateFiles ? undefined : concurrencyOption,
                    testNamePatterns: namePatterns,
                    testSkipPatterns: skipPatterns,
                    updateSnapshots: updateSnapshotsOption,
                    snapshotSession,
                    topLevelOffset: aggregateCounts.topLevel,
                    sink: (ev) => stream.emitEvent(ev),
                  },
                  async (hasActivity) => {
                    const kind = detectTestFileKind(deps.fs, filePath);
                    if (kind === 'esm') {
                      await importFile();
                    } else {
                      try {
                        deps.loadModule(filePath);
                      } catch (err) {
                        // Do not re-execute as ESM when the entry is definitely CJS or
                        // partially ran and hit a nested require-of-ESM failure.
                        const ranGuest =
                          isRecord(err) &&
                          typeof err.stack === 'string' &&
                          err.stack.includes('guest:');
                        if (
                          kind === 'cjs' ||
                          !isRequireEsmFailure(err) ||
                          ranGuest ||
                          hasActivity()
                        ) {
                          throw err;
                        }
                        await importFile();
                      }
                    }
                  },
                );

                aggregateCounts.tests += summary.counts.tests;
                aggregateCounts.suites += summary.counts.suites;
                aggregateCounts.pass += summary.counts.pass;
                aggregateCounts.fail += summary.counts.fail;
                aggregateCounts.cancelled += summary.counts.cancelled;
                aggregateCounts.skipped += summary.counts.skipped;
                aggregateCounts.todo += summary.counts.todo;
                aggregateCounts.topLevel += summary.counts.topLevel;
                if (!summary.success) anyFailed = true;
                stream.emitEvent({
                  type: 'test:summary',
                  data: {
                    success: summary.success,
                    counts: summary.counts,
                    duration_ms: summary.durationMs,
                    file: filePath,
                  },
                });
              } catch (fileErr) {
                emitSyntheticFailure(
                  filePath,
                  fileErr,
                  Number(deps.hrtimeNs() - fileStartNs) / 1_000_000,
                  filePath,
                );
              } finally {
                if (envRecord) {
                  if (hadTestContext) {
                    envRecord.NODE_TEST_CONTEXT = prevTestContext;
                  } else {
                    Reflect.deleteProperty(envRecord, 'NODE_TEST_CONTEXT');
                  }
                }
                if (swapExec && procRecord) {
                  procRecord.execArgv = prevExec;
                  bridge.syncExecArgv();
                }
                if (swapArgv && procRecord) procRecord.argv = prevArgv;
                if (cjsCache && beforeKeys) {
                  for (const key of Object.keys(cjsCache)) {
                    if (!beforeKeys.has(key)) Reflect.deleteProperty(cjsCache, key);
                  }
                }
                try {
                  rollbackIsolation?.();
                } catch {
                  // Best-effort inter-file isolation rollback.
                }
              }
            }

            try {
              snapshotManager.flushSession(snapshotSession);
            } catch (flushErr) {
              emitSyntheticFailure('<snapshots>', flushErr, 0);
            }

            const totalDurationMs = Number(deps.hrtimeNs() - runStartNs) / 1_000_000;
            stream.emitEvent({
              type: 'test:plan',
              data: { nesting: 0, count: aggregateCounts.topLevel },
            });
            for (const message of formatSummaryDiagnosticMessages(
              aggregateCounts,
              totalDurationMs,
            )) {
              stream.emitEvent({
                type: 'test:diagnostic',
                data: { nesting: 0, message, level: 'info' },
              });
            }
            stream.emitEvent({
              type: 'test:summary',
              data: {
                success:
                  !anyFailed && aggregateCounts.fail === 0 && aggregateCounts.cancelled === 0,
                counts: aggregateCounts,
                duration_ms: totalDurationMs,
              },
            });
          } finally {
            stream.endStream();
            deps.release();
          }
        })
        .catch((err: unknown) => {
          deps.setTimeout(() => {
            throw err;
          }, 0);
        });
    });

    return stream;
  }

  return run;
}
