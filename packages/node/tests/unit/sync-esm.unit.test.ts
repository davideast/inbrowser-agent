import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type SyncEsmResult,
  buildEsmNamespaceRegistration,
  compileSyncEsm,
} from '../../src/sync-esm';

interface ModuleRecord {
  id: string;
  compiled: SyncEsmResult;
  getters: Map<string, () => unknown>;
  ns: Record<string, unknown>;
  state: 'unlinked' | 'evaluating' | 'evaluated';
  listeners: Set<() => void>;
  notifyCount: number;
}

/**
 * Minimal synchronous graph runner for executing `compileSyncEsm` factories in
 * unit tests (mirrors the linking/evaluation contract expected of `loader.ts`).
 */
function createRunner(
  files: Record<string, string>,
  options?: {
    externals?: Record<string, Record<string, unknown>>;
    onDynamicImport?: (from: string, spec: unknown, opts?: unknown) => unknown;
    onNotify?: (id: string, record: ModuleRecord) => void;
    makeMeta?: (id: string) => Record<string, unknown>;
  },
) {
  const records = new Map<string, ModuleRecord>();
  const externals = options?.externals ?? {};

  const resolve = (from: string, spec: string): string => {
    if (Object.hasOwn(externals, spec)) return spec;
    if (spec.startsWith('./') || spec.startsWith('../')) {
      return path.posix.resolve(path.posix.dirname(from), spec);
    }
    return spec;
  };

  const loadRecord = (id: string): ModuleRecord | null => {
    if (Object.hasOwn(externals, id)) return null;
    const existing = records.get(id);
    if (existing) return existing;
    if (!Object.hasOwn(files, id)) throw new Error(`Missing test module: ${id}`);
    const compiled = compileSyncEsm(files[id]);
    const rec: ModuleRecord = {
      id,
      compiled,
      getters: new Map(),
      ns: Object.create(null) as Record<string, unknown>,
      state: 'unlinked',
      listeners: new Set(),
      notifyCount: 0,
    };
    records.set(id, rec);
    for (const imp of compiled.imports) {
      loadRecord(resolve(id, imp.specifier));
    }
    return rec;
  };

  const resolveOrigin = (
    id: string,
    name: string,
    seen = new Set<string>(),
  ): { id: string; name: string } | 'ambiguous' | null => {
    const key = `${id}\0${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (Object.hasOwn(externals, id)) {
      return Object.hasOwn(externals[id], name) ? { id, name } : null;
    }
    const rec = records.get(id)!;
    const explicit = rec.compiled.exportBindings.find((b) => b.exported === name);
    if (explicit) {
      if (explicit.kind === 'local' || explicit.kind === 'namespace') return { id, name };
      const target = resolve(id, rec.compiled.imports[explicit.importIndex!].specifier);
      return resolveOrigin(target, explicit.imported!, seen);
    }
    if (name === 'default') return null;
    let found: { id: string; name: string } | null = null;
    for (const imp of rec.compiled.imports) {
      if (imp.kind !== 'reexport-all') continue;
      const target = resolve(id, imp.specifier);
      const hit = resolveOrigin(target, name, seen);
      if (hit === 'ambiguous') return 'ambiguous';
      if (hit) {
        if (!found) found = hit;
        else if (found.id !== hit.id || found.name !== hit.name) return 'ambiguous';
      }
    }
    return found;
  };

  const collectExportNames = (id: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(id)) return new Set();
    seen.add(id);
    if (Object.hasOwn(externals, id)) return new Set(Object.keys(externals[id]));
    const rec = records.get(id)!;
    const names = new Set(rec.compiled.exportNames);
    for (const imp of rec.compiled.imports) {
      if (imp.kind !== 'reexport-all') continue;
      const target = resolve(id, imp.specifier);
      for (const n of collectExportNames(target, seen)) {
        if (n === 'default' || names.has(n)) continue;
        const origin = resolveOrigin(id, n);
        if (origin && origin !== 'ambiguous') names.add(n);
      }
    }
    return names;
  };

  const linked = new Set<string>();
  const link = (id: string) => {
    if (linked.has(id) || Object.hasOwn(externals, id)) return;
    linked.add(id);
    const rec = records.get(id)!;
    for (const imp of rec.compiled.imports) link(resolve(id, imp.specifier));
    const names = [...collectExportNames(id)].sort();
    for (const name of names) {
      if (rec.compiled.exportNames.includes(name)) {
        Object.defineProperty(rec.ns, name, {
          enumerable: true,
          configurable: false,
          get() {
            const g = rec.getters.get(name);
            if (!g) throw new ReferenceError(`Cannot access '${name}' before initialization`);
            return g();
          },
        });
      } else {
        const origin = resolveOrigin(id, name);
        if (origin && origin !== 'ambiguous') {
          Object.defineProperty(rec.ns, name, {
            enumerable: true,
            configurable: false,
            get() {
              const targetNs = Object.hasOwn(externals, origin.id)
                ? externals[origin.id]
                : records.get(origin.id)!.ns;
              return targetNs[origin.name];
            },
          });
        }
      }
    }
    Object.defineProperty(rec.ns, Symbol.toStringTag, {
      value: 'Module',
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.preventExtensions(rec.ns);
  };

  const checkTla = (id: string, seen = new Set<string>()) => {
    if (seen.has(id) || Object.hasOwn(externals, id)) return;
    seen.add(id);
    const rec = records.get(id)!;
    if (rec.compiled.hasTopLevelAwait) {
      throw Object.assign(new Error(`TLA in ${id}`), { code: 'ERR_REQUIRE_ASYNC_MODULE' });
    }
    for (const imp of rec.compiled.imports) checkTla(resolve(id, imp.specifier), seen);
  };

  const evaluate = (id: string): Record<string, unknown> => {
    if (Object.hasOwn(externals, id)) return externals[id];
    const rec = records.get(id)!;
    if (rec.state !== 'unlinked') return rec.ns;
    rec.state = 'evaluating';
    const { params, code, imports } = rec.compiled;
    if (code === null) throw new Error(`No compiled code for ${id}`);
    const fn = new Function(...params, `${code}\n//# sourceURL=test:${id}`);
    const importHook = (index: number) => evaluate(resolve(id, imports[index].specifier));
    const exportHook = (map: Record<string, () => unknown>) => {
      for (const key of Object.keys(map)) rec.getters.set(key, map[key]);
    };
    const notifyHook = () => {
      rec.notifyCount++;
      for (const listener of rec.listeners) listener();
      options?.onNotify?.(id, rec);
    };
    const meta = options?.makeMeta?.(id) ?? {
      url: `file://${id}`,
      filename: id,
      dirname: path.posix.dirname(id),
      main: false,
    };
    const dynImport = (spec: unknown, opts?: unknown) =>
      options?.onDynamicImport
        ? options.onDynamicImport(id, spec, opts)
        : Promise.resolve({ spec, opts });
    fn.call(undefined, importHook, exportHook, notifyHook, meta, dynImport);
    rec.state = 'evaluated';
    return rec.ns;
  };

  return {
    records,
    require(id: string): Record<string, unknown> {
      loadRecord(id);
      checkTla(id);
      link(id);
      return evaluate(id);
    },
  };
}

describe('compileSyncEsm', () => {
  describe('top-level await detection', () => {
    it.each([
      ['direct await', 'await Promise.resolve(1);'],
      ['await in const', 'export const x = await 1;'],
      ['await in block', '{ await 1; }'],
      ['await in dead if', 'if (false) { await 1; }'],
      ['await in try/catch/finally', 'try {} catch {} finally { await 1; }'],
      ['for await', 'for await (const x of []) {}'],
      ['export default await', 'export default await 1;'],
      ['export default parenthesized await', 'export default (await 1);'],
      ['computed class field key', 'class C { [await 1] = 2; }'],
      ['computed static class field key', 'class C { static [await 1] = 2; }'],
      ['computed class method key', 'class C { [await 1]() {} }'],
      ['computed async class method key', 'class C { async [await 1]() {} }'],
      ['class extends await', 'class C extends (await 1) {}'],
      ['computed object key', 'const o = { [await 1]: 2 };'],
      ['top-level await using', 'await using x = get();'],
      ['for await using', 'for (await using x of []) {}'],
      ['await using in block', 'if (true) { await using x = get(); }'],
    ])('detects TLA: %s', (_label, source) => {
      const res = compileSyncEsm(source);
      expect(res.hasTopLevelAwait).toBe(true);
      expect(res.code).toBeNull();
    });

    it.each([
      ['async function', 'export async function f() { return await 1; }'],
      ['async function expr', 'const f = async function() { await 1; };'],
      ['async arrow', 'export const f = async () => await 1;'],
      ['async arrow in class field', 'class C { x = async () => await 1; }'],
      ['async arrow in static block', 'class C { static { const f = async () => await 1; } }'],
      ['async class method', 'class C { async m() { await 1; } }'],
      ['async object method', 'const o = { async m() { await 1; } };'],
      ['async generator', 'export async function* g(xs) { for await (const x of xs) yield x; }'],
      ['await using inside async fn', 'async function f() { await using x = get(); }'],
      ['async default param', 'function f(g = async () => await 1) { return g; }'],
      ['string and comment', 'const s = "await 1"; // for await (const x of y) {}\n/* await */'],
      ['sync using', 'using x = get(); export { x };'],
      ['property named await', 'const o = { await: 1 }; export const x = o.await;'],
    ])('does not falsely flag TLA: %s', (_label, source) => {
      const res = compileSyncEsm(source);
      expect(res.hasTopLevelAwait).toBe(false);
      expect(typeof res.code).toBe('string');
    });

    it('rejects invalid await in class static blocks and field initializers', () => {
      expect(() => compileSyncEsm('class C { static { await 1; } }')).toThrow(SyntaxError);
      expect(() => compileSyncEsm('class C { x = await 1; }')).toThrow(SyntaxError);
    });

    it('still reports static imports and exports when TLA is present', () => {
      const res = compileSyncEsm(
        [
          'import "./side.mjs";',
          'import data from "./data.json" with { type: "json" };',
          'export * from "./star.mjs";',
          'const v = await data;',
          'export { v as "module.exports" };',
        ].join('\n'),
      );
      expect(res.hasTopLevelAwait).toBe(true);
      expect(res.code).toBeNull();
      expect(res.imports.map((i) => [i.index, i.specifier, i.kind, i.attributes])).toEqual([
        [0, './side.mjs', 'side-effect', {}],
        [1, './data.json', 'import', { type: 'json' }],
        [2, './star.mjs', 'reexport-all', {}],
      ]);
      expect(res.starReexports).toEqual(['./star.mjs']);
      expect(res.exportNames).toEqual(['module.exports']);
      expect(res.hasModuleExports).toBe(true);
    });

    it('lets a loader reject a transitive TLA graph before executing side effects', () => {
      const log: string[] = [];
      const runner = createRunner(
        {
          '/entry.mjs': 'import "./side.mjs"; import "./tla.mjs";',
          '/side.mjs': 'import { push } from "log"; push("side");',
          '/tla.mjs': 'import { push } from "log"; push("tla"); await 1;',
        },
        { externals: { log: { push: (v: string) => log.push(v) } } },
      );
      expect(() => runner.require('/entry.mjs')).toThrow(
        expect.objectContaining({ code: 'ERR_REQUIRE_ASYNC_MODULE' }),
      );
      expect(log).toEqual([]);
    });
  });

  describe('static metadata and import attributes', () => {
    it('extracts imports, attributes, re-exports, and exportBindings in source order', () => {
      const src = [
        'export { later as earlyAlias, imp as reImp, ns as reNs };',
        'import "./side.js";',
        'import def, { a, "b-c" as bc, "*" as starName } from "./mod.js";',
        'import * as ns from "./ns.js";',
        'import { x as imp } from "./imp.js";',
        'import cfg from "./cfg.json" with { type: "json", "k-1": "v" };',
        'export { default as cfgDef, "p-q" as "r-s", "*" as starRe } from "./cfg.json" with { type: "json" };',
        'export * from "./all.js" with { type: "json" };',
        'export * as "ns-out" from "./ns2.js";',
        'export {} from "./empty.js";',
        'const later = 1;',
        'export { later as "module.exports" };',
      ].join('\n');
      const res = compileSyncEsm(src, { metadataOnly: true });
      expect(res.code).toBeNull();
      expect(res.hasTopLevelAwait).toBe(false);
      expect(res.hasModuleExports).toBe(true);
      expect(res.starReexports).toEqual(['./all.js']);
      expect(res.imports).toEqual([
        {
          index: 0,
          specifier: './side.js',
          attributes: {},
          kind: 'side-effect',
          bindings: [],
          reexports: [],
        },
        {
          index: 1,
          specifier: './mod.js',
          attributes: {},
          kind: 'import',
          bindings: [
            { kind: 'default', imported: 'default', local: 'def' },
            { kind: 'named', imported: 'a', local: 'a' },
            { kind: 'named', imported: 'b-c', local: 'bc' },
            { kind: 'named', imported: '*', local: 'starName' },
          ],
          reexports: [],
        },
        {
          index: 2,
          specifier: './ns.js',
          attributes: {},
          kind: 'import',
          bindings: [{ kind: 'namespace', imported: '*', local: 'ns' }],
          reexports: [],
        },
        {
          index: 3,
          specifier: './imp.js',
          attributes: {},
          kind: 'import',
          bindings: [{ kind: 'named', imported: 'x', local: 'imp' }],
          reexports: [],
        },
        {
          index: 4,
          specifier: './cfg.json',
          attributes: { type: 'json', 'k-1': 'v' },
          kind: 'import',
          bindings: [{ kind: 'default', imported: 'default', local: 'cfg' }],
          reexports: [],
        },
        {
          index: 5,
          specifier: './cfg.json',
          attributes: { type: 'json' },
          kind: 'reexport',
          bindings: [],
          reexports: [
            { imported: 'default', exported: 'cfgDef' },
            { imported: 'p-q', exported: 'r-s' },
            { imported: '*', exported: 'starRe' },
          ],
        },
        {
          index: 6,
          specifier: './all.js',
          attributes: { type: 'json' },
          kind: 'reexport-all',
          bindings: [],
          reexports: [{ imported: null, exported: null }],
        },
        {
          index: 7,
          specifier: './ns2.js',
          attributes: {},
          kind: 'reexport-namespace',
          bindings: [],
          reexports: [{ imported: null, exported: 'ns-out' }],
        },
        {
          index: 8,
          specifier: './empty.js',
          attributes: {},
          kind: 'reexport',
          bindings: [],
          reexports: [],
        },
      ]);
      expect(res.exportNames).toEqual([
        'earlyAlias',
        'reImp',
        'reNs',
        'cfgDef',
        'r-s',
        'starRe',
        'ns-out',
        'module.exports',
      ]);
      expect(res.exportBindings).toEqual([
        { exported: 'earlyAlias', kind: 'local', local: 'later' },
        { exported: 'reImp', kind: 'reexport', importIndex: 3, imported: 'x' },
        { exported: 'reNs', kind: 'namespace', importIndex: 2 },
        { exported: 'cfgDef', kind: 'reexport', importIndex: 5, imported: 'default' },
        { exported: 'r-s', kind: 'reexport', importIndex: 5, imported: 'p-q' },
        { exported: 'starRe', kind: 'reexport', importIndex: 5, imported: '*' },
        { exported: 'ns-out', kind: 'namespace', importIndex: 7 },
        { exported: 'module.exports', kind: 'local', local: 'later' },
      ]);
    });

    it('rejects deprecated assert, duplicate attributes, duplicate/undefined exports, and invalid module syntax', () => {
      expect(() => compileSyncEsm('import d from "./a.json" assert { type: "json" };')).toThrow(
        SyntaxError,
      );
      expect(() =>
        compileSyncEsm('import d from "./a.json" with { type: "json", type: "json" };'),
      ).toThrow(SyntaxError);
      expect(() => compileSyncEsm('export const a = 1; export { a };')).toThrow(SyntaxError);
      expect(() => compileSyncEsm('export { missing };')).toThrow(SyntaxError);
      expect(() => compileSyncEsm('return 1;')).toThrow(SyntaxError);
      expect(() => compileSyncEsm('with ({}) {}')).toThrow(SyntaxError);
      expect(() => compileSyncEsm('export const x = 1;', { prefix: '123' })).toThrow(RangeError);
    });

    it('handles __proto__ import attributes and __proto__ export names safely', () => {
      const attrRes = compileSyncEsm('import x from "./a.js" with { "__proto__": "v" };');
      expect(Object.hasOwn(attrRes.imports[0].attributes, '__proto__')).toBe(true);
      expect(attrRes.imports[0].attributes['__proto__']).toBe('v');

      const runner = createRunner({
        '/a.mjs': 'const p = { ok: 1 }; const s = "star"; export { p as "__proto__", s as "*" };',
        '/b.mjs':
          'import { "__proto__" as p, "*" as s } from "./a.mjs"; export { p, s }; export { "__proto__" } from "./a.mjs";',
      });
      const b = runner.require('/b.mjs');
      expect(b.p).toEqual({ ok: 1 });
      expect(b.s).toBe('star');
      expect(Object.hasOwn(b, '__proto__')).toBe(true);
      expect(b['__proto__']).toEqual({ ok: 1 });
    });

    it('executes JSON-style import and re-export with attributes and preserves side-effect order', () => {
      const order: string[] = [];
      const runner = createRunner(
        {
          '/entry.mjs': [
            'import "./first.mjs";',
            'import pkg from "./pkg.json" with { type: "json" };',
            'export {} from "./second.mjs";',
            'export { default as pkgCopy } from "./pkg.json" with { type: "json" };',
            'export const name = pkg.name;',
          ].join('\n'),
          '/first.mjs': 'import { push } from "log"; push(1);',
          '/second.mjs': 'import { push } from "log"; push(2);',
        },
        {
          externals: {
            log: { push: (n: number) => order.push(String(n)) },
            './pkg.json': { default: { name: 'demo' } },
          },
        },
      );
      const ns = runner.require('/entry.mjs');
      expect(order).toEqual(['1', '2']);
      expect(ns.name).toBe('demo');
      expect(ns.pkgCopy).toEqual({ name: 'demo' });
    });
  });

  describe('scoping, strict mode, and collision safety', () => {
    it('enforces strict mode, undefined top-level this, no CJS globals, and hides factory arguments', () => {
      const runner = createRunner({
        '/a.mjs': [
          'export const topThis = this;',
          'export const arrowThis = (() => this)();',
          'export const isStrict = (function() { return this === undefined; })();',
          'export const cjsTypes = [typeof require, typeof module, typeof exports, typeof __filename, typeof __dirname];',
          'export const argsType = typeof arguments;',
          'export const argsParenType = typeof (arguments);',
          'export const readArgs = () => arguments;',
          'export const newArgs = () => new arguments();',
          'export const shorthandArgs = () => ({ arguments });',
          'export function fnArgs() { return [arguments.length, (() => arguments[0])()]; }',
          'export const obj = { arguments: 9, m() { return arguments[0]; } };',
          'export const propArgs = obj.arguments;',
          'export function defaultParamArgs(a = arguments.length) { return a; }',
          'export function hasNewTarget() { return { matched: new.target === hasNewTarget }; }',
        ].join('\n'),
      });
      const ns = runner.require('/a.mjs');
      expect(ns.topThis).toBeUndefined();
      expect(ns.arrowThis).toBeUndefined();
      expect(ns.isStrict).toBe(true);
      expect(ns.cjsTypes).toEqual([
        'undefined',
        'undefined',
        'undefined',
        'undefined',
        'undefined',
      ]);
      expect(ns.argsType).toBe('undefined');
      expect(ns.argsParenType).toBe('undefined');
      expect(() => (ns.readArgs as () => unknown)()).toThrow(ReferenceError);
      expect(() => (ns.newArgs as () => unknown)()).toThrow(ReferenceError);
      expect(() => (ns.shorthandArgs as () => unknown)()).toThrow(ReferenceError);
      expect((ns.fnArgs as (...a: unknown[]) => unknown)('hi', 2)).toEqual([2, 'hi']);
      expect((ns.obj as { m: (x: number) => number }).m(42)).toBe(42);
      expect(ns.propArgs).toBe(9);
      expect((ns.defaultParamArgs as (...a: unknown[]) => unknown)(undefined, 1)).toBe(2);
      expect(new (ns.hasNewTarget as new () => { matched: boolean })()).toEqual({ matched: true });
      expect((ns.hasNewTarget as () => { matched: boolean })()).toEqual({ matched: false });
    });

    it('picks collision-safe parameter and helper names including unicode escapes', () => {
      const src = [
        'import { v } from "./dep.mjs";',
        'const __ib_import = "mine";',
        'const __ib_m0 = "also-mine";',
        'const \\u005f_ib0_set = "escaped";',
        'const \\u{0000005f}_ib1_only = "escaped-long";',
        'export let count = v;',
        'export function inc() { return ++count; }',
        'export default function() { return [__ib_import, __ib_m0, \\u005f_ib0_set, \\u{0000005f}_ib1_only, import.meta.url]; }',
      ].join('\n');
      const compiled = compileSyncEsm(src);
      expect(compiled.params).toEqual([
        '__ib2_import',
        '__ib2_export',
        '__ib2_notify',
        '__ib2_meta',
        '__ib2_dyn_import',
      ]);
      const runner = createRunner({
        '/dep.mjs': 'export const v = 10;',
        '/a.mjs': src,
      });
      const ns = runner.require('/a.mjs');
      expect((ns.default as () => unknown)()).toEqual([
        'mine',
        'also-mine',
        'escaped',
        'escaped-long',
        'file:///a.mjs',
      ]);
      expect((ns.inc as () => number)()).toBe(11);
    });

    it('handles shadowed Object with anonymous default function and shadowed TypeError on import write', () => {
      const runner = createRunner({
        '/dep.mjs': 'export const x = 1;',
        '/a.mjs': [
          'import { x } from "./dep.mjs";',
          'export default function() { return 5; }',
          'const Object = null;',
          'const TypeError = null;',
          'export const shadowed = [Object, TypeError];',
          'export function mutate() { x = 2; }',
        ].join('\n'),
      });
      const ns = runner.require('/a.mjs');
      expect((ns.default as () => number)()).toBe(5);
      expect((ns.default as () => number).name).toBe('default');
      expect(ns.shadowed).toEqual([null, null]);
      expect(() => (ns.mutate as () => void)()).toThrow(TypeError);
    });
  });

  describe('imports, shadowing, this-binding, and immutability', () => {
    it('rewrites calls, optional calls, tagged templates, new, typeof, and preserves this semantics', () => {
      const runner = createRunner({
        '/dep.mjs': [
          'export function who(x) { return [this, x]; }',
          'export const maybe = undefined;',
          'export function tag(strings, ...vals) { return [this, strings.join("|"), vals]; }',
          'export class Box { constructor(v = 0) { this.v = v; } }',
          'export const obj = { name: "o", who() { return this.name; }, tag(s) { return [this.name, s[0]]; } };',
          'export let undef;',
          'export const num = 7;',
          'const dashed = function() { return this; };',
          'export { dashed as "who-dash" };',
        ].join('\n'),
        '/a.mjs': [
          'import { who, maybe, tag, Box, obj, undef, num, "who-dash" as whoDash } from "./dep.mjs";',
          'import * as ns from "./dep.mjs";',
          'export const direct = who(1);',
          'export const paren = ((who))(2);',
          'export const optHit = who?.(3);',
          'export const optMiss = maybe?.(4);',
          'export const optChain = maybe?.(4).nope;',
          'export const tagged = tag`a${num}b`;',
          'export const parenTagged = (tag)`c`;',
          'export const dashedCall = whoDash();',
          'export const objCall = obj.who();',
          'export const objOptCall = obj?.who();',
          'export const objTag = obj.tag`hi`;',
          'export const nsThisIsNs = ns.who(5)[0] === ns;',
          'export const box1 = new Box(9).v;',
          'export const box2 = (new Box).v;',
          'export const types = [typeof undef, typeof num, typeof who, typeof ns];',
          'export const shorthand = { num, ns, obj };',
          'export const selfArg = who(who)[1] === who;',
          // ASI regression cases: no semicolons before rewritten `(0, ...)` calls or blanked imports.
          'const prev = 1',
          'who(prev)',
          'tag`asi`',
          'who?.(prev)',
          'import "./noop.mjs"',
          'const afterArr = []',
          'export {}',
          '[1, 2].forEach((n) => afterArr.push(n))',
          'let condRan = false',
          'if (false) who(condRan = true)',
          'export const asi = [afterArr, condRan];',
        ].join('\n'),
        '/noop.mjs': '',
      });
      const ns = runner.require('/a.mjs');
      expect(ns.direct).toEqual([undefined, 1]);
      expect(ns.paren).toEqual([undefined, 2]);
      expect(ns.optHit).toEqual([undefined, 3]);
      expect(ns.optMiss).toBeUndefined();
      expect(ns.optChain).toBeUndefined();
      expect(ns.tagged).toEqual([undefined, 'a|b', [7]]);
      expect(ns.parenTagged).toEqual([undefined, 'c', []]);
      expect(ns.dashedCall).toBeUndefined();
      expect(ns.objCall).toBe('o');
      expect(ns.objOptCall).toBe('o');
      expect(ns.objTag).toEqual(['o', 'hi']);
      expect(ns.nsThisIsNs).toBe(true);
      expect(ns.box1).toBe(9);
      expect(ns.box2).toBe(0);
      expect(ns.types).toEqual(['undefined', 'number', 'function', 'object']);
      expect((ns.shorthand as Record<string, unknown>).num).toBe(7);
      expect((ns.shorthand as Record<string, unknown>).ns).toBe(runner.records.get('/dep.mjs')!.ns);
      expect(ns.selfArg).toBe(true);
      expect(ns.asi).toEqual([[1, 2], false]);
    });

    it('respects lexical, var, parameter, catch, switch, class, static-block, and non-reference shadowing', () => {
      const runner = createRunner({
        '/dep.mjs': 'export const x = "imp"; export const y = "Y"; export class Base {}',
        '/a.mjs': [
          'import { x, y, Base } from "./dep.mjs";',
          'export const blockShadow = (() => { let x = "blk"; return { x }; })();',
          'export const blockTdz = (() => { try { { const r = x; let x = 1; return r; } } catch (e) { return e.name; } })();',
          'export const blockFn = (() => { { function x() { return "bfn"; } return x(); } })();',
          'export const varHoist = (function() { const before = x; if (true) { var x = "vh"; } return [before, x]; })();',
          'export function defaultParamVsBodyVar(a = x) { var x = "body"; return [a, x]; }',
          'export function defaultParamTdz(a = x, x = 2) { return [a, x]; }',
          'export const fnExprName = (function x() { return typeof x; })();',
          'export const destrBind = (() => { const { x = y } = {}; return x; })();',
          'export const destrComputed = (() => { const { [x]: v } = { imp: 99 }; return v; })();',
          'export const catchShadow = (() => { try { throw "err"; } catch (x) { return x; } })();',
          'export const forShadow = (() => { const out = []; for (let x = 0; x < 2; x++) out.push(x); return [out, x]; })();',
          'export const forOfTdz = (() => { try { for (let x of x) return x; } catch (e) { return e.name; } })();',
          'export const switchShadow = (() => { switch (x) { case "imp": { break; } case "no": let x = 1; return x; } return "matched"; })();',
          'export const switchCaseTdz = (() => { try { switch (1) { case x: return 1; case 2: let x = 2; return x; } } catch (e) { return e.name; } })();',
          'export const classExprShadow = class x { static self() { return x; } };',
          'export class Sub extends Base {',
          '  x = x;',
          '  #x = "priv";',
          '  [y] = "comp";',
          '  static seen;',
          '  static { var x = "sb"; this.seen = x; }',
          '  getPriv(o) { return #x in o && o.#x; }',
          '}',
          'export const afterStaticBlock = x;',
          'export const nonRef = (() => {',
          '  const o = { x: 1, [x]: 2, y() { return 3; } };',
          '  let hit = 0;',
          '  x: for (let i = 0; i < 3; i++) { if (i === 1) break x; hit++; }',
          '  return [o.x, o.imp, o.y(), hit];',
          '})();',
        ].join('\n'),
      });
      const ns = runner.require('/a.mjs');
      expect(ns.blockShadow).toEqual({ x: 'blk' });
      expect(ns.blockTdz).toBe('ReferenceError');
      expect(ns.blockFn).toBe('bfn');
      expect(ns.varHoist).toEqual([undefined, 'vh']);
      expect((ns.defaultParamVsBodyVar as () => unknown)()).toEqual(['imp', 'body']);
      expect(() => (ns.defaultParamTdz as () => unknown)()).toThrow(ReferenceError);
      expect(ns.fnExprName).toBe('function');
      expect(ns.destrBind).toBe('Y');
      expect(ns.destrComputed).toBe(99);
      expect(ns.catchShadow).toBe('err');
      expect(ns.forShadow).toEqual([[0, 1], 'imp']);
      expect(ns.forOfTdz).toBe('ReferenceError');
      expect(ns.switchShadow).toBe('matched');
      expect(ns.switchCaseTdz).toBe('ReferenceError');
      const cls = ns.classExprShadow as { self: () => unknown };
      expect(cls.self()).toBe(cls);
      const Sub = ns.Sub as {
        new (): { x: string; Y: string; getPriv: (o: unknown) => unknown };
        seen: string;
      };
      const sub = new Sub();
      expect(sub.x).toBe('imp');
      expect(sub.Y).toBe('comp');
      expect(sub.getPriv(sub)).toBe('priv');
      expect(Sub.seen).toBe('sb');
      expect(ns.afterStaticBlock).toBe('imp');
      expect(ns.nonRef).toEqual([1, 2, 3, 1]);
    });

    it('throws TypeError on every imported binding mutation even for writable external objects', () => {
      const writable = { x: 1, zero: 0, box: { n: 10 } };
      const runner = createRunner(
        {
          '/a.mjs': [
            'import { x, zero, box } from "ext";',
            'import * as ns from "ext";',
            'export function assign() { let ran = false; try { x = (ran = true, 5); } catch (e) { return [e.name, e.message, ran]; } }',
            'export function parenAssign() { (x) = 5; }',
            'export function compound() { x += 2; }',
            'export function inc() { x++; }',
            'export function preInc() { ++x; }',
            'export function logicalSkip() { return x ||= 99; }',
            'export function logicalThrow() { zero ||= 99; }',
            'export function destr() { ({ a: x } = { a: 2 }); }',
            'export function destrShort() { ({ x } = { x: 2 }); }',
            'export function destrShortDefault() { ({ x = 3 } = {}); }',
            'export function destrArr() { [x] = [2]; }',
            'export function destrRest() { [...x] = [2]; }',
            'export function forOf() { for (x of [1]) {} }',
            'export function forOfEmpty() { for (x of []) {} return "ok"; }',
            'export function forIn() { for (x in { a: 1 }) {} }',
            'export function assignNs() { ns = {}; }',
            'export function destrNs() { ({ ns } = { ns: {} }); }',
            'export function forOfNs() { for (ns of [1]) {} }',
            'export function mutateProp() { box.n = 20; return box.n; }',
          ].join('\n'),
        },
        { externals: { ext: writable } },
      );
      const ns = runner.require('/a.mjs') as Record<string, () => unknown>;
      expect(ns.assign()).toEqual(['TypeError', 'Assignment to constant variable.', true]);
      for (const name of [
        'parenAssign',
        'compound',
        'inc',
        'preInc',
        'logicalThrow',
        'destr',
        'destrShort',
        'destrShortDefault',
        'destrArr',
        'destrRest',
        'forOf',
        'forIn',
        'assignNs',
        'destrNs',
        'forOfNs',
      ]) {
        expect(() => ns[name](), name).toThrow(TypeError);
      }
      expect(ns.logicalSkip()).toBe(1);
      expect(ns.forOfEmpty()).toBe('ok');
      expect(writable.x).toBe(1);
      expect(writable.zero).toBe(0);
      expect(ns.mutateProp()).toBe(20);
    });
  });

  describe('live bindings and notify semantics', () => {
    it('fires notify on mutable export writes with exact return values and updates importers', () => {
      const runner = createRunner({
        '/state.mjs': [
          'export let x = 1, y = 0;',
          'export var v = 10;',
          'export const c = 100;',
          'export let obj = { k: 1 };',
          'export function fn() { return "v1"; }',
          'export class Cls { static id = 1; static bad() { Cls = null; } }',
          'export const postInc = () => x++;',
          'export const preInc = () => ++x;',
          'export const setFive = () => (x = 5);',
          'export const addTwo = () => (x += 2);',
          'export const destrObj = (o) => ({ a: x } = o);',
          'export const destrShort = (o) => ({ x = 9 } = o);',
          'export const destrArr = (a) => ([x, ...y] = a);',
          'export const chain = () => (x = y = 42);',
          'export const loopOf = (xs) => { const seen = []; for (x of xs) { seen.push(x); } return seen; };',
          'export const loopOfSingle = (xs) => { for (x of xs) if (x === 2) break; };',
          'export const loopIn = (o) => { for (v in o) {} };',
          'export const setFn = () => { fn = () => "v2"; };',
          'export const setCls = () => { Cls = class { static id = 2; }; };',
          'export const setNamedArrow = () => { x = () => {}; return x.name; };',
          'export const mutateProp = () => { obj.k = 2; };',
          'export const shadowWrite = () => { let x = 0; x = 99; return x; };',
          'export const shadowFor = () => { for (let x of [1, 2]) { void x; } };',
          'export const shadowCatch = () => { try { throw 1; } catch (x) { x = 2; } };',
          'export const mutateConst = () => { c = 2; };',
          'export const powPostInc = () => x++ ** 2;',
        ].join('\n'),
        '/reader.mjs': [
          'import { x, y, v, fn, Cls } from "./state.mjs";',
          'export const snap = () => ({ x, y, v, fn: fn(), cls: Cls.id });',
        ].join('\n'),
      });
      const reader = runner.require('/reader.mjs') as { snap: () => Record<string, unknown> };
      const rec = runner.records.get('/state.mjs')!;
      const state = rec.ns as Record<string, (...a: unknown[]) => unknown>;

      // Initial evaluation triggers one trailing notify.
      expect(rec.notifyCount).toBe(1);
      const observedX: unknown[] = [];
      let facadeX = rec.ns.x;
      rec.listeners.add(() => {
        facadeX = rec.ns.x;
        observedX.push(facadeX);
      });

      expect(state.postInc()).toBe(1);
      expect(facadeX).toBe(2);
      expect(state.preInc()).toBe(3);
      expect(facadeX).toBe(3);
      expect(state.powPostInc()).toBe(9);
      expect(facadeX).toBe(4);
      expect(state.setFive()).toBe(5);
      expect(facadeX).toBe(5);
      expect(state.addTwo()).toBe(7);
      expect(facadeX).toBe(7);

      const input = { a: 11, extra: true };
      expect(state.destrObj(input)).toBe(input);
      expect(facadeX).toBe(11);
      expect(state.destrShort({})).toEqual({});
      expect(facadeX).toBe(9);
      expect(state.destrArr([20, 21, 22])).toEqual([20, 21, 22]);
      expect(reader.snap()).toEqual({ x: 20, y: [21, 22], v: 10, fn: 'v1', cls: 1 });

      expect(state.chain()).toBe(42);
      expect(facadeX).toBe(42);

      observedX.length = 0;
      expect(state.loopOf([100, 200, 300])).toEqual([100, 200, 300]);
      expect(observedX).toEqual([100, 200, 300]);

      observedX.length = 0;
      state.loopOfSingle([1, 2, 3]);
      expect(observedX).toEqual([1, 2]);

      const beforeIn = rec.notifyCount;
      state.loopIn({ p: 1, q: 2 });
      expect(rec.notifyCount).toBe(beforeIn + 2);
      expect(rec.ns.v).toBe('q');

      expect(() => (rec.ns.Cls as { bad: () => void }).bad()).toThrow(TypeError);
      state.setFn();
      state.setCls();
      expect(reader.snap()).toEqual({ x: 2, y: 42, v: 'q', fn: 'v2', cls: 2 });

      expect(state.setNamedArrow()).toBe('x');

      const beforeNoop = rec.notifyCount;
      state.mutateProp();
      state.shadowWrite();
      state.shadowFor();
      state.shadowCatch();
      expect(rec.notifyCount).toBe(beforeNoop);
      expect(() => state.mutateConst()).toThrow(TypeError);
      expect(rec.notifyCount).toBe(beforeNoop);
    });

    it('notifies for hoisted var exported from a block and top-level for-var loops', () => {
      const runner = createRunner({
        '/a.mjs': [
          'export { x, x as xAlias, k };',
          'export let y = 0;',
          'if (true) { var x = 1; }',
          'var x = 1;',
          'for (var k of ["a", "b"]) {}',
          'export function bump() { x = 2; }',
          'export function loopAssign(xs) { for (x of xs) y = x }',
        ].join('\n'),
      });
      const ns = runner.require('/a.mjs');
      const rec = runner.records.get('/a.mjs')!;
      expect([ns.x, ns.xAlias, ns.k]).toEqual([1, 1, 'b']);
      // 2 iterations of `for (var k of ...)` + 1 trailing notify.
      expect(rec.notifyCount).toBe(3);
      // Exported under two aliases, still wrapped only once.
      (ns.bump as () => void)();
      expect([ns.x, ns.xAlias]).toEqual([2, 2]);
      expect(rec.notifyCount).toBe(4);
      // Single-statement loop body mutating a second exported binding (2 notifies per item).
      (ns.loopAssign as (xs: number[]) => void)([7, 8]);
      expect([ns.x, ns.y]).toEqual([8, 8]);
      expect(rec.notifyCount).toBe(8);
    });
  });

  describe('circular ESM and TDZ', () => {
    it('supports hoisted export function and anonymous default function across cycles with TDZ on let/const/class', () => {
      const runner = createRunner({
        '/a.mjs': [
          'import { probe, fromB } from "./b.mjs";',
          'export function greet() { return "hello"; }',
          'export default function() { return 7; }',
          'export var hoistedVar = "ready";',
          'export let lateLet = "L";',
          'export const lateConst = "C";',
          'export class LateClass {}',
          'export const result = { probe, fromB: fromB() };',
        ].join('\n'),
        '/b.mjs': [
          'import def, { greet, hoistedVar, lateLet, lateConst, LateClass } from "./a.mjs";',
          'const attempt = (fn) => { try { return fn(); } catch (e) { return e.name; } };',
          'export const probe = {',
          '  greet: greet(),',
          '  def: def(),',
          '  defName: def.name,',
          '  hoistedVar,',
          '  letErr: attempt(() => lateLet),',
          '  typeofLetErr: attempt(() => typeof lateLet),',
          '  constErr: attempt(() => lateConst),',
          '  classErr: attempt(() => LateClass),',
          '};',
          'export function fromB() { return [lateLet, lateConst, LateClass.name, hoistedVar]; }',
        ].join('\n'),
      });
      const a = runner.require('/a.mjs');
      expect(a.result).toEqual({
        probe: {
          greet: 'hello',
          def: 7,
          defName: 'default',
          hoistedVar: undefined,
          letErr: 'ReferenceError',
          typeofLetErr: 'ReferenceError',
          constErr: 'ReferenceError',
          classErr: 'ReferenceError',
        },
        fromB: ['L', 'C', 'LateClass', 'ready'],
      });
    });

    it('keeps export default expression and anonymous class in TDZ during a cycle', () => {
      const runner = createRunner({
        '/a.mjs': 'import { err } from "./b.mjs"; export default class {} export { err };',
        '/b.mjs':
          'import d from "./a.mjs"; export const err = (() => { try { return d; } catch (e) { return e.name; } })();',
      });
      const a = runner.require('/a.mjs');
      expect(a.err).toBe('ReferenceError');
      expect((a.default as { name: string }).name).toBe('default');
    });
  });

  describe('export forms and re-exports', () => {
    it('supports all export default variants and matches Node 24 naming and mutability', async () => {
      const runner = createRunner({
        '/named-fn.mjs':
          'export default function f() { return 1; } export const swap = () => { f = () => 2; };',
        '/anon-fn-comment.mjs': 'export default function /* ( */ (a) { return a + 1; }',
        '/anon-async-gen.mjs': 'export default async function* () { yield 3; }',
        '/named-cls.mjs':
          'export default class C {} export const swap = () => { C = class D {}; };',
        '/anon-cls.mjs': 'export default class {}\n[1, 2];',
        '/anon-cls-custom.mjs': 'export default class { static name = "Custom"; }',
        '/anon-cls-self-name.mjs': 'export default class { static seen = this.name; }',
        '/anon-fn-line-comment.mjs': 'export default function // (\n(a) { return a * 2; }',
        '/anon-fn-expr.mjs': 'export default (function() { return 4; });',
        '/named-fn-expr.mjs': 'export default (function named() { return 5; });',
        '/arrow.mjs': 'export default () => 6',
        '/seq.mjs': 'export default (0, () => 7);',
        '/let-expr.mjs': 'let x = 1; export default x; x = 2; export { x };',
        '/assign-expr.mjs': 'export let x = 0; export default x = 9',
        '/obj-expr.mjs': 'export default { ok: true } // trailing comment',
      });

      const nf = runner.require('/named-fn.mjs');
      expect((nf.default as () => number)()).toBe(1);
      expect((nf.default as () => number).name).toBe('f');
      (nf.swap as () => void)();
      expect((nf.default as () => number)()).toBe(2);

      const af = runner.require('/anon-fn-comment.mjs').default as (a: number) => number;
      expect(af(4)).toBe(5);
      expect(af.name).toBe('default');

      const ag = runner.require('/anon-async-gen.mjs').default as () => AsyncGenerator<number>;
      expect(ag.name).toBe('default');
      expect((await ag().next()).value).toBe(3);

      const nc = runner.require('/named-cls.mjs');
      expect((nc.default as { name: string }).name).toBe('C');
      (nc.swap as () => void)();
      expect((nc.default as { name: string }).name).toBe('D');

      expect((runner.require('/anon-cls.mjs').default as { name: string }).name).toBe('default');
      expect((runner.require('/anon-cls-custom.mjs').default as { name: string }).name).toBe(
        'Custom',
      );
      expect((runner.require('/anon-cls-self-name.mjs').default as { seen: string }).seen).toBe(
        'default',
      );
      const afl = runner.require('/anon-fn-line-comment.mjs').default as (a: number) => number;
      expect([afl(5), afl.name]).toEqual([10, 'default']);
      const afe = runner.require('/anon-fn-expr.mjs').default as () => number;
      expect([afe(), afe.name]).toEqual([4, 'default']);
      const nfe = runner.require('/named-fn-expr.mjs').default as () => number;
      expect([nfe(), nfe.name]).toEqual([5, 'named']);
      const ar = runner.require('/arrow.mjs').default as () => number;
      expect([ar(), ar.name]).toEqual([6, 'default']);
      const sq = runner.require('/seq.mjs').default as () => number;
      expect([sq(), sq.name]).toEqual([7, '']);

      const le = runner.require('/let-expr.mjs');
      expect([le.default, le.x]).toEqual([1, 2]);

      const ae = runner.require('/assign-expr.mjs');
      expect([ae.default, ae.x]).toEqual([9, 9]);
      expect(runner.records.get('/assign-expr.mjs')!.notifyCount).toBe(2);

      expect(runner.require('/obj-expr.mjs').default).toEqual({ ok: true });
    });

    it('supports destructured exports, generators, async functions, module.exports, export * and export * as ns', async () => {
      const runner = createRunner({
        '/a.mjs': [
          'export const { p, q: [r, ...rest] = [2, 3] } = { p: 1 };',
          'export function* gen() { yield 10; yield 20; }',
          'export async function afn() { return 30; }',
          'export let dup = "a";',
          'export const bump = () => { dup = "a2"; };',
          'export default "ignored-by-star";',
        ].join('\n'),
        '/b.mjs': 'export const dup = "b"; export const onlyB = 99;',
        '/ambig.mjs': 'export * from "./a.mjs"; export * from "./b.mjs";',
        '/d1.mjs': 'export * from "./a.mjs";',
        '/d2.mjs': 'export * from "./a.mjs";',
        '/diamond.mjs': [
          'export * from "./d1.mjs";',
          'export * from "./d2.mjs";',
          'export * as aNs from "./a.mjs";',
          'export { onlyB as "only-b" } from "./b.mjs";',
          'const legacy = { cjs: true };',
          'export { legacy as "module.exports" };',
        ].join('\n'),
      });
      const ambig = runner.require('/ambig.mjs');
      expect('dup' in ambig).toBe(false);
      expect('default' in ambig).toBe(false);
      expect([ambig.p, ambig.r, ambig.rest, ambig.onlyB]).toEqual([1, 2, [3], 99]);
      expect([...(ambig.gen as () => Generator<number>)()]).toEqual([10, 20]);
      expect(await (ambig.afn as () => Promise<number>)()).toBe(30);

      const diamond = runner.require('/diamond.mjs');
      expect(runner.records.get('/diamond.mjs')!.compiled.hasModuleExports).toBe(true);
      expect(diamond.dup).toBe('a');
      (diamond.bump as () => void)();
      expect(diamond.dup).toBe('a2');
      expect((diamond.aNs as Record<string, unknown>).default).toBe('ignored-by-star');
      expect(diamond['only-b']).toBe(99);
      expect(diamond['module.exports']).toEqual({ cjs: true });
      expect(compileSyncEsm('export { "module.exports" } from "./a.mjs";').hasModuleExports).toBe(
        true,
      );
      expect(compileSyncEsm('export * as "module.exports" from "./a.mjs";').hasModuleExports).toBe(
        true,
      );
      expect(compileSyncEsm('export * from "./a.mjs";').hasModuleExports).toBe(false);
      // Zero-export modules omit the export hook call.
      const empty = compileSyncEsm('const x = 1;');
      expect(empty.code).not.toContain(empty.params[1]);
    });
  });

  describe('import.meta, dynamic import, BOM/shebang, and line preservation', () => {
    it('rewrites import.meta and dynamic import() including options and nested expressions', async () => {
      const calls: Array<[string, unknown, unknown]> = [];
      const runner = createRunner(
        {
          '/dep.mjs': 'export const target = "./lazy.json";',
          '/a.mjs': [
            'import { target } from "./dep.mjs";',
            'export const url = import.meta.url;',
            'export const resolved = import.meta.resolve("./x.mjs");',
            'export const load1 = () => import(target, { with: { type: "json" } });',
            'export const load2 = () => import /* note */ (import.meta.url);',
          ].join('\n'),
        },
        {
          makeMeta: (id) => ({
            url: `file://${id}`,
            resolve: (s: string) => `resolved:${s}`,
          }),
          onDynamicImport: (from, spec, opts) => {
            calls.push([from, spec, opts]);
            return Promise.resolve({ ok: spec });
          },
        },
      );
      const ns = runner.require('/a.mjs');
      expect(ns.url).toBe('file:///a.mjs');
      expect(ns.resolved).toBe('resolved:./x.mjs');
      expect(await (ns.load1 as () => Promise<unknown>)()).toEqual({ ok: './lazy.json' });
      expect(await (ns.load2 as () => Promise<unknown>)()).toEqual({ ok: 'file:///a.mjs' });
      expect(calls).toEqual([
        ['/a.mjs', './lazy.json', { with: { type: 'json' } }],
        ['/a.mjs', 'file:///a.mjs', undefined],
      ]);
    });

    it('strips BOM and shebang and preserves original line numbers across multi-line edits', () => {
      const src = [
        '\uFEFF#!/usr/bin/env node',
        'import {',
        '  a,',
        '} from "./dep.mjs";',
        'export default // note',
        '  42;',
        'export function boom() {',
        '  throw new Error("line8:" + a);',
        '}',
      ].join('\n');
      const compiled = compileSyncEsm(src);
      const lines = compiled.code!.split('\n');
      // Line 8 (1-based) in source remains line 8 (index 7) in the factory body.
      expect(lines[7]).toContain('throw new Error("line8:" +');
      // Total lines = source lines + 1 trailing notify line.
      expect(lines.length).toBe(src.split('\n').length + 1);

      const runner = createRunner({
        '/dep.mjs': 'export const a = "ok";',
        '/boom.mjs': src,
      });
      const ns = runner.require('/boom.mjs');
      expect(ns.default).toBe(42);
      expect(() => (ns.boom as () => void)()).toThrow('line8:ok');
    });
  });
});

describe('buildEsmNamespaceRegistration', () => {
  it('registers the real live module namespace including default, renamed, module.exports, and export *', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sync-esm-reg-'));
    const key = `__testReg_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const registered = new Map<string, Record<string, unknown>>();
    Reflect.set(globalThis, key, (id: string, ns: Record<string, unknown>) => {
      registered.set(id, ns);
    });
    try {
      const depPath = path.join(dir, 'dep.mjs');
      const modPath = path.join(dir, 'mod.mjs');
      writeFileSync(
        depPath,
        'export let shared = 1; export const incShared = () => { shared++; };',
      );
      const src = [
        'const __ib_self = "keep";',
        'export * from "./dep.mjs";',
        'let count = 10;',
        'export { count as total, __ib_self as "module.exports" };',
        'export const inc = () => { count++; };',
        'export default 1 + 2 // trailing comment',
      ].join('\n');
      const selfUrl = pathToFileURL(modPath).href;
      const snippet = buildEsmNamespaceRegistration(
        src,
        selfUrl,
        `globalThis[${JSON.stringify(key)}]`,
        selfUrl,
      );
      expect(snippet).toContain('__ib0_self');
      writeFileSync(modPath, src + snippet);
      const imported = (await import(selfUrl)) as Record<string, unknown>;
      const live = registered.get(selfUrl)!;
      expect(live).toBe(imported);
      expect(live.default).toBe(3);
      expect(live.total).toBe(10);
      expect(live.shared).toBe(1);
      expect(live['module.exports']).toBe('keep');
      (imported.inc as () => void)();
      (imported.incShared as () => void)();
      expect(live.total).toBe(11);
      expect(live.shared).toBe(2);
    } finally {
      Reflect.deleteProperty(globalThis, key);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
