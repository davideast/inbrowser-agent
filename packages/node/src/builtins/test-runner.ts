import type { EventEmitter } from 'events';
import { type TestModuleController, createTestModuleController } from '../test-runner/harness';
import { createReportersModule } from '../test-runner/reporters';

export interface LoaderModuleMockEntry {
  cache: boolean;
  loadCjs: (format: string) => unknown;
  getEsm: (format: string) => {
    identity: string;
    keys: string[];
    cjsLike: boolean;
    load: () => unknown;
  };
}

export interface LoaderModuleMocks {
  resolve: (
    specifier: string,
    callerFile: string,
  ) => { url: string; format: string; cjsUrl?: string };
  has: (url: string) => boolean;
  install: (urls: readonly string[], entry: LoaderModuleMockEntry) => () => void;
  cleanupEsm: (identities: readonly string[]) => void;
}

export interface TestRunnerBuiltinsDeps {
  process: EventEmitter;
  fs: Record<string, unknown>;
  cwd: () => string;
  setTimeout: (fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => unknown;
  clearTimeout: (timer: unknown) => void;
  setInterval: (fn: (...args: unknown[]) => void, delay?: unknown, ...args: unknown[]) => unknown;
  clearInterval: (timer: unknown) => void;
  setImmediate: (fn: (...args: unknown[]) => void, ...args: unknown[]) => unknown;
  clearImmediate: (timer: unknown) => void;
  hrtimeNs: () => bigint;
  retain: () => void;
  release: () => void;
  loadModule: (id: string, parent?: string) => unknown;
  importModule: (specifier: string, parent?: string) => Promise<unknown>;
  moduleMocks?: LoaderModuleMocks;
  events: unknown;
  stream: unknown;
  util: Record<string, unknown>;
  asyncHooks: Record<string, unknown>;
  isEvaluating?: () => boolean;
  entryFile?: string;
  exit?: (code: number) => void;
}

export interface TestRunnerHandle {
  runCli: (argv: readonly string[]) => void;
}

export function registerTestRunnerBuiltins(
  target: Record<string, unknown>,
  deps: TestRunnerBuiltinsDeps,
): TestRunnerHandle {
  let controller: TestModuleController | undefined;
  let cachedReportersExport: Record<string, unknown> | undefined;
  const getController = (): TestModuleController => {
    controller ??= createTestModuleController(deps, target);
    return controller;
  };

  Object.defineProperty(target, 'test', {
    enumerable: true,
    configurable: true,
    get() {
      return getController().testExport;
    },
  });

  Object.defineProperty(target, 'test/reporters', {
    enumerable: true,
    configurable: true,
    get() {
      cachedReportersExport ??= createReportersModule(deps);
      return cachedReportersExport;
    },
  });

  return {
    runCli(argv: readonly string[]): void {
      getController().runCli(argv);
    },
  };
}
