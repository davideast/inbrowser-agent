import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { createNodeInternalPlugin } from '../../scripts/node-internal-plugin.mjs';
import { createModuleHookRegistry } from '../../src/module-hooks';
import { allowedFlags } from '../../src/process-metadata';

const pkgRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('readable-stream dedup and explicit public .name descriptors', () => {
  it('redirects duplicated readable-stream internals and inherits via node-internal-plugin', async () => {
    const result = await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents:
          "const stream = require('readable-stream/lib/stream.js');" +
          "const inherits = require('inherits');" +
          'module.exports = { stream, inherits };',
        resolveDir: pkgRoot,
        loader: 'js',
      },
      bundle: true,
      write: false,
      metafile: true,
      format: 'cjs',
      platform: 'browser',
      target: 'es2022',
      plugins: [createNodeInternalPlugin(pkgRoot)],
    });
    const inputs = Object.keys(result.metafile.inputs).map((entry) => entry.replaceAll('\\', '/'));

    expect(
      inputs.some((entry) => entry.includes('readable-stream/lib/internal/validators.js')),
    ).toBe(false);
    expect(
      inputs.some((entry) => entry.includes('readable-stream/lib/internal/streams/utils.js')),
    ).toBe(false);
    expect(inputs.some((entry) => entry.includes('readable-stream/lib/ours/util/inspect.js'))).toBe(
      false,
    );
    expect(inputs.some((entry) => /node_modules\/inherits\//.test(entry))).toBe(false);
    expect(
      inputs.some((entry) => entry.includes('vendor/node-v24.23.0/lib/internal/validators.js')),
    ).toBe(true);
    expect(
      inputs.some((entry) => entry.includes('vendor/node-v24.23.0/lib/internal/streams/utils.js')),
    ).toBe(true);
    expect(inputs.some((entry) => entry.includes('node-inherits-cjs:inherits'))).toBe(true);
  });

  it('implements standard ES2022 prototype inheritance in the virtual inherits shim', async () => {
    const result = await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: "module.exports = require('inherits');",
        resolveDir: pkgRoot,
        loader: 'js',
      },
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      target: 'es2022',
      plugins: [createNodeInternalPlugin(pkgRoot)],
    });
    const mod = { exports: undefined as unknown };
    new Function('module', 'exports', result.outputFiles[0].text)(mod, mod.exports);
    const inherits = mod.exports as (
      ctor: ((this: object) => void) & { super_?: unknown; prototype: object },
      superCtor?: ((this: object) => void) & { prototype: object },
    ) => void;

    const Base = function Base(this: object) {} as ((this: object) => void) & {
      prototype: { ping?: () => string };
    };
    Base.prototype.ping = () => 'pong';
    const Sub = function Sub(this: object) {} as ((this: object) => void) & {
      super_?: unknown;
      prototype: object;
    };
    inherits(Sub, Base);
    expect(Sub.super_).toBe(Base);
    const inst = new (Sub as unknown as { new (): { ping(): string } })();
    expect(inst instanceof Base).toBe(true);
    expect(inst instanceof Sub).toBe(true);
    expect(inst.constructor).toBe(Sub);
    expect(inst.ping()).toBe('pong');

    const Standalone = function Standalone(this: object) {} as ((this: object) => void) & {
      prototype: object;
    };
    const origProto = Standalone.prototype;
    inherits(Standalone, undefined);
    expect(Standalone.prototype).toBe(origProto);
  });

  it('pins configurable Node .name descriptors for ModuleHooks, registerHooks, and NodeEnvironmentFlagsSet', () => {
    const controller = createModuleHookRegistry(new TextDecoder());
    expect(controller.registerHooks.name).toBe('registerHooks');
    const hook = controller.registerHooks({});
    expect(hook.constructor.name).toBe('ModuleHooks');
    hook.deregister();

    const flags = allowedFlags(['--eval']);
    expect(flags.constructor.name).toBe('NodeEnvironmentFlagsSet');
    expect(Object.isFrozen(flags.constructor)).toBe(true);
  });
});
