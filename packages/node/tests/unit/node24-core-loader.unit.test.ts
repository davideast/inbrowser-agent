import { describe, expect, it } from 'vitest';
import { builtinModules, isBuiltin } from '../../src/builtin-modules';
import { createModuleHookRegistry } from '../../src/module-hooks';
import { BuiltinModule } from '../../src/node-internal/bootstrap/realm';

describe('Node 24 core-loader parity', () => {
  it('lists 72 frozen builtinModules with node:-prefixed tail and rejects double prefixes', () => {
    expect(builtinModules).toHaveLength(72);
    expect(Object.isFrozen(builtinModules)).toBe(true);
    expect(builtinModules.slice(-4)).toEqual([
      'node:sea',
      'node:sqlite',
      'node:test',
      'node:test/reporters',
    ]);

    expect(isBuiltin('fs')).toBe(true);
    expect(isBuiltin('node:fs')).toBe(true);
    expect(isBuiltin('node:node:fs')).toBe(false);
    expect(isBuiltin('node:sqlite')).toBe(true);
    expect(isBuiltin('sqlite')).toBe(false);
    expect(isBuiltin('node:node:sqlite')).toBe(false);
    expect(isBuiltin('node:sea')).toBe(true);
    expect(isBuiltin('sea')).toBe(false);
    expect(isBuiltin('node:test')).toBe(true);
    expect(isBuiltin('test')).toBe(false);
    expect(isBuiltin('node:test/reporters')).toBe(true);
    expect(isBuiltin('test/reporters')).toBe(false);
    expect(isBuiltin(42)).toBe(false);

    expect(BuiltinModule.exists('node:sqlite')).toBe(true);
    expect(BuiltinModule.exists('sqlite')).toBe(true);
    expect(BuiltinModule.exists('node:node:sqlite')).toBe(false);
    expect(BuiltinModule.exists('internal/errors')).toBe(true);
  });

  it('validates registerHooks inputs, runs LIFO chains, enforces shortCircuit, and decodes binary sources', () => {
    const registry = createModuleHookRegistry(new TextDecoder());
    expect(() => registry.registerHooks(undefined as never)).toThrow(TypeError);
    expect(() => registry.registerHooks(null as never)).toThrow(TypeError);
    expect(() => registry.registerHooks({ resolve: 123 as never })).toThrow(
      /ERR_INVALID_ARG_TYPE|function/,
    );
    expect(() => registry.registerHooks({ load: 'bad' as never })).toThrow(
      /ERR_INVALID_ARG_TYPE|function/,
    );

    const bad = registry.registerHooks({
      resolve() {
        return { url: 'virtual:no-short-circuit' };
      },
    });
    expect(Object.isFrozen(bad)).toBe(true);
    expect(Object.keys(bad)).toEqual(['resolve', 'load']);
    expect(() =>
      registry.resolveWithHooks('virtual:x', undefined, {}, ['node'], () => ({
        url: 'file:///fallback.js',
      })),
    ).toThrow(/shortCircuit/);
    bad.deregister();
    bad.deregister();
    expect(registry.hasResolveHooks()).toBe(false);

    const order: string[] = [];
    const first = registry.registerHooks({
      resolve(spec, ctx, next) {
        order.push('first');
        return next(spec, ctx);
      },
      load() {
        const bytes = new TextEncoder().encode('export const ok = true;');
        return { format: 'module', source: bytes.buffer, shortCircuit: true };
      },
    });
    const second = registry.registerHooks({
      resolve(spec, ctx, next) {
        order.push('second');
        return next(`${spec}:rewritten`, ctx);
      },
    });

    const resolved = registry.resolveWithHooks('demo', undefined, {}, ['node'], (spec) => ({
      url: `virtual:${spec}`,
    }));
    expect(resolved.url).toBe('virtual:demo:rewritten');
    expect(order).toEqual(['second', 'first']);

    const loaded = registry.loadWithHooks(
      'virtual:demo',
      'module',
      {},
      ['node'],
      () => ({ format: 'module', source: '' }),
      'strict',
    );
    expect(loaded.source).toBe('export const ok = true;');

    first.deregister();
    second.deregister();
    expect(registry.hasResolveHooks()).toBe(false);
    expect(registry.hasLoadHooks()).toBe(false);
  });
});
