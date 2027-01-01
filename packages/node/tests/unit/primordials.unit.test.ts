import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROCESS_BUNDLE_ALIAS,
  createNodeInternalPlugin,
} from '../../scripts/node-internal-plugin.mjs';
import { installContextPromise } from '../../src/context-promise';
import { type SymbolLike, ensureDisposeSymbols } from '../../src/dispose-symbols';
import { primordials } from '../../src/node-internal/primordials';
import { setGuestProcess } from '../../src/node-internal/process-ref';

const pkgRoot = fileURLToPath(new URL('../..', import.meta.url));

const OriginalPromise = globalThis.Promise;
const originalThenDesc = Object.getOwnPropertyDescriptor(OriginalPromise.prototype, 'then');

describe('primordials PromiseWithResolvers and SafePromisePrototypeFinally', () => {
  afterEach(() => {
    if (originalThenDesc) {
      Object.defineProperty(OriginalPromise.prototype, 'then', originalThenDesc);
    }
    Object.defineProperty(globalThis, 'Promise', {
      configurable: true,
      writable: true,
      value: OriginalPromise,
    });
    setGuestProcess({ env: {} });
  });

  it('populates Function.prototype intrinsics even though typeof Function.prototype is function', () => {
    expect(typeof primordials.FunctionPrototypeToString).toBe('function');
    expect(typeof primordials.FunctionPrototypeSymbolHasInstance).toBe('function');
    expect(typeof primordials.FunctionPrototypeCall).toBe('function');
    expect(typeof primordials.FunctionPrototypeBind).toBe('function');
  });

  it('routes PromiseWithResolvers and SafePromisePrototypeFinally through ContextPromise and preserves async context', async () => {
    let activeStore = 'root';

    const { ContextPromise } = installContextPromise<string>(
      (fn) => {
        const captured = activeStore;
        return (...args: unknown[]) => {
          const prev = activeStore;
          activeStore = captured;
          try {
            return fn(...args);
          } finally {
            activeStore = prev;
          }
        };
      },
      {
        create: () => activeStore,
        run: (owner, fn, args) => {
          const prev = activeStore;
          activeStore = owner;
          try {
            return fn(...args);
          } finally {
            activeStore = prev;
          }
        },
        settled: () => {},
      },
    );
    setGuestProcess({ env: {} });

    // Invariant: `primordials` defines `PromiseWithResolvers` and `SafePromisePrototypeFinally` with these callable shapes.
    const PromiseWithResolvers = primordials.PromiseWithResolvers as () => {
      promise: Promise<unknown>;
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    };
    const SafePromisePrototypeFinally = primordials.SafePromisePrototypeFinally as (
      promise: Promise<unknown>,
      onFinally?: (() => unknown) | null,
    ) => Promise<unknown>;

    let deferred!: ReturnType<typeof PromiseWithResolvers>;
    let finallyStore: string | undefined;
    let chainedPromise!: Promise<unknown>;

    activeStore = 'als-request-42';
    try {
      deferred = PromiseWithResolvers();
      chainedPromise = SafePromisePrototypeFinally(deferred.promise, () => {
        finallyStore = activeStore;
      });
    } finally {
      activeStore = 'outside';
    }

    expect(deferred.promise.constructor).toBe(ContextPromise);
    expect(chainedPromise.constructor).toBe(ContextPromise);

    deferred.resolve('payload');
    await expect(chainedPromise).resolves.toBe('payload');
    expect(finallyStore).toBe('als-request-42');

    // Rejection path also preserves context and rethrows original reason
    let rejectDeferred!: ReturnType<typeof PromiseWithResolvers>;
    let rejectFinallyStore: string | undefined;
    let rejectChained!: Promise<unknown>;

    activeStore = 'als-reject-99';
    try {
      rejectDeferred = PromiseWithResolvers();
      rejectChained = SafePromisePrototypeFinally(rejectDeferred.promise, () => {
        rejectFinallyStore = activeStore;
      });
    } finally {
      activeStore = 'outside';
    }

    rejectDeferred.reject(new Error('boom'));
    await expect(rejectChained).rejects.toThrow('boom');
    expect(rejectFinallyStore).toBe('als-reject-99');
  });
});

function createSymbolWithoutDispose(realSymbol: SymbolConstructor): SymbolLike {
  const wrapper = function fakeSymbol(description?: string | number): symbol {
    return realSymbol(description);
  };
  for (const key of Reflect.ownKeys(realSymbol)) {
    if (key === 'dispose' || key === 'asyncDispose' || key === 'length' || key === 'name') {
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(realSymbol, key);
    if (desc) {
      Object.defineProperty(wrapper, key, desc);
    }
  }
  return wrapper as unknown as SymbolLike;
}

describe('ensureDisposeSymbols and readline bootstrap without native dispose symbols', () => {
  it('defines non-writable, non-enumerable, non-configurable dispose symbols via Symbol.for', () => {
    const fake = createSymbolWithoutDispose(Symbol);
    expect(fake.dispose).toBeUndefined();
    expect(fake.asyncDispose).toBeUndefined();

    ensureDisposeSymbols(fake);

    expect(fake.dispose).toBe(Symbol.for('Symbol.dispose'));
    expect(fake.asyncDispose).toBe(Symbol.for('Symbol.asyncDispose'));
    expect((fake.dispose as symbol).description).toBe('Symbol.dispose');
    expect((fake.asyncDispose as symbol).description).toBe('Symbol.asyncDispose');
    expect(Object.getOwnPropertyDescriptor(fake, 'dispose')).toEqual({
      value: Symbol.for('Symbol.dispose'),
      writable: false,
      enumerable: false,
      configurable: false,
    });
    expect(Object.getOwnPropertyDescriptor(fake, 'asyncDispose')).toEqual({
      value: Symbol.for('Symbol.asyncDispose'),
      writable: false,
      enumerable: false,
      configurable: false,
    });
  });

  it('preserves existing symbols and does not throw on frozen or non-configurable targets', () => {
    const existingDispose = Symbol('custom.dispose');
    const existingAsync = Symbol('custom.asyncDispose');
    const present: SymbolLike = {
      for: Symbol.for,
      dispose: existingDispose,
      asyncDispose: existingAsync,
    };
    ensureDisposeSymbols(present);
    expect(present.dispose).toBe(existingDispose);
    expect(present.asyncDispose).toBe(existingAsync);

    const frozen = Object.freeze(createSymbolWithoutDispose(Symbol));
    expect(() => ensureDisposeSymbols(frozen)).not.toThrow();
    expect(frozen.dispose).toBeUndefined();
    expect(frozen.asyncDispose).toBeUndefined();

    const lockedDispose = createSymbolWithoutDispose(Symbol);
    Object.defineProperty(lockedDispose, 'dispose', {
      value: undefined,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    expect(() => ensureDisposeSymbols(lockedDispose)).not.toThrow();
    expect(lockedDispose.dispose).toBeUndefined();
    expect(lockedDispose.asyncDispose).toBe(Symbol.for('Symbol.asyncDispose'));

    const nonExtensibleConfigurable = createSymbolWithoutDispose(Symbol);
    Object.defineProperty(nonExtensibleConfigurable, 'dispose', {
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    Object.preventExtensions(nonExtensibleConfigurable);
    expect(() => ensureDisposeSymbols(nonExtensibleConfigurable)).not.toThrow();
    expect(nonExtensibleConfigurable.dispose).toBe(Symbol.for('Symbol.dispose'));
    expect(nonExtensibleConfigurable.asyncDispose).toBeUndefined();
  });

  it('loads primordials, readline, and readline/promises in a realm lacking Symbol.dispose (including frozen Symbol)', async () => {
    const bundled = await build({
      absWorkingDir: pkgRoot,
      bundle: true,
      write: false,
      format: 'iife',
      globalName: '__readlineBootstrap',
      platform: 'browser',
      target: 'es2022',
      inject: ['src/browser-globals.ts'],
      plugins: [createNodeInternalPlugin(pkgRoot)],
      alias: PROCESS_BUNDLE_ALIAS,
      stdin: {
        resolveDir: pkgRoot,
        loader: 'ts',
        contents: `
          import './src/dispose-symbols';
          import { createReadlineBuiltins } from './src/builtins/readline';
          import { primordials } from './src/node-internal/primordials';
          import { SymbolDispose, SymbolAsyncDispose } from './src/node-internal/util';
          export function run() {
            const mods = createReadlineBuiltins({
              process: { env: {} },
              setTimeout: globalThis.setTimeout,
              clearTimeout: globalThis.clearTimeout,
            });
            const disposeSym = primordials.SymbolDispose as symbol;
            return {
              symbolDispose: Symbol.dispose,
              symbolAsyncDispose: Symbol.asyncDispose,
              primordialDispose: primordials.SymbolDispose,
              primordialAsyncDispose: primordials.SymbolAsyncDispose,
              utilDispose: SymbolDispose,
              utilAsyncDispose: SymbolAsyncDispose,
              rlDisposeType: typeof mods.readline.Interface.prototype[disposeSym],
              rlDisposeName: mods.readline.Interface.prototype[disposeSym]?.name,
              rlpDisposeType: typeof mods['readline/promises'].Interface.prototype[disposeSym],
              rlpDisposeName: mods['readline/promises'].Interface.prototype[disposeSym]?.name,
            };
          }
        `,
      },
    });
    const code = bundled.outputFiles[0]?.text ?? '';

    const runInRealm = (freezeSymbol: boolean) => {
      const ctx = vm.createContext({
        TextEncoder,
        TextDecoder,
        AbortController,
        AbortSignal,
        Event,
        EventTarget,
        setTimeout,
        clearTimeout,
        queueMicrotask,
        performance,
        crypto: globalThis.crypto,
      });
      vm.runInContext(
        `(() => {
          const RealSymbol = globalThis.Symbol;
          const FakeSymbol = function Symbol(description) { return RealSymbol(description); };
          for (const key of Reflect.ownKeys(RealSymbol)) {
            if (key === 'dispose' || key === 'asyncDispose' || key === 'length' || key === 'name') continue;
            const desc = Object.getOwnPropertyDescriptor(RealSymbol, key);
            if (desc) Object.defineProperty(FakeSymbol, key, desc);
          }
          if (${freezeSymbol}) Object.freeze(FakeSymbol);
          globalThis.Symbol = FakeSymbol;
          globalThis.self = globalThis;
        })();`,
        ctx,
      );
      expect(vm.runInContext('typeof Symbol.dispose', ctx)).toBe('undefined');
      expect(vm.runInContext('typeof Symbol.asyncDispose', ctx)).toBe('undefined');
      vm.runInContext(code, ctx);
      return vm.runInContext('__readlineBootstrap.run()', ctx) as Record<string, unknown>;
    };

    const normal = runInRealm(false);
    expect(normal.symbolDispose).toBe(Symbol.for('Symbol.dispose'));
    expect(normal.symbolAsyncDispose).toBe(Symbol.for('Symbol.asyncDispose'));
    expect(normal.primordialDispose).toBe(Symbol.for('Symbol.dispose'));
    expect(normal.primordialAsyncDispose).toBe(Symbol.for('Symbol.asyncDispose'));
    expect(normal.utilDispose).toBe(Symbol.for('Symbol.dispose'));
    expect(normal.utilAsyncDispose).toBe(Symbol.for('Symbol.asyncDispose'));
    expect(normal.rlDisposeType).toBe('function');
    expect(normal.rlDisposeName).toBe('[Symbol.dispose]');
    expect(normal.rlpDisposeType).toBe('function');
    expect(normal.rlpDisposeName).toBe('[Symbol.dispose]');

    const frozen = runInRealm(true);
    expect(frozen.symbolDispose).toBeUndefined();
    expect(frozen.symbolAsyncDispose).toBeUndefined();
    expect(frozen.primordialDispose).toBe(Symbol.for('Symbol.dispose'));
    expect(frozen.primordialAsyncDispose).toBe(Symbol.for('Symbol.asyncDispose'));
    expect(frozen.utilDispose).toBe(Symbol.for('Symbol.dispose'));
    expect(frozen.utilAsyncDispose).toBe(Symbol.for('Symbol.asyncDispose'));
    expect(frozen.rlDisposeType).toBe('function');
    expect(frozen.rlDisposeName).toBe('[Symbol.dispose]');
    expect(frozen.rlpDisposeType).toBe('function');
    expect(frozen.rlpDisposeName).toBe('[Symbol.dispose]');
  });
});
