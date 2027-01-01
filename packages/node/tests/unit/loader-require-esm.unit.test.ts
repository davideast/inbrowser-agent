import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire, registerHooks as registerHostHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  PROCESS_BUNDLE_ALIAS,
  createNodeInternalPlugin,
} from '../../scripts/node-internal-plugin.mjs';
import { createAsyncContext } from '../../src/async-context';
import { createLoweredMarks } from '../../src/context-lowered';
import { compileNativeAwait } from '../../src/context-native-await';
import { createScriptMaps } from '../../src/context-stack';
import { parseExecArgv } from '../../src/exec-argv';
import { createFs } from '../../src/fs';
import type { createLoader as CreateLoaderFn } from '../../src/loader';
import { isModuleNamespaceObject, isProxy } from '../../src/node-internal/util/types';
import {
  CAPACITY,
  HEADER_BYTES,
  Syscalls,
  createSyscallResponder,
  fault,
} from '../../src/protocol';

const cleanups: Array<() => void> = [];
let nextHarnessId = 1;
let bundleDir = '';
let createLoader: typeof CreateLoaderFn;

// Bundle loader.ts with the real browser plugin so `await import(href)` uses
// Node's native ESM loader (not Vitest's SSR runner) and exercises the pure-JS
// cjs-module-lexer alias used in dist/process.js.
beforeAll(async () => {
  const pkgRoot = fileURLToPath(new URL('../..', import.meta.url));
  bundleDir = mkdtempSync(path.join(tmpdir(), 'loader-req-esm-'));
  const outfile = path.join(bundleDir, 'loader.mjs');
  await build({
    absWorkingDir: pkgRoot,
    entryPoints: ['src/loader.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    plugins: [createNodeInternalPlugin(pkgRoot)],
    alias: PROCESS_BUNDLE_ALIAS,
    outfile,
  });
  ({ createLoader } = createRequire(import.meta.url)(outfile) as {
    createLoader: typeof CreateLoaderFn;
  });
});

afterAll(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
});

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createEsmLoaderHarness(
  initialFiles: Record<string, string>,
  options?: {
    builtins?: Record<string, unknown>;
    compileContext?: Parameters<typeof CreateLoaderFn>[3]['compileContext'];
    moduleContext?: Parameters<typeof CreateLoaderFn>[3]['moduleContext'];
    oneShot?: boolean;
  },
) {
  const files: Record<string, string> = { ...initialFiles };
  const published = new Map<string, string>();
  const served = new Map<string, number>();
  const scheme = `ibtest${nextHarnessId++}`;
  const base = `${scheme}://host/__modules__/`;
  const oneShot = options?.oneShot !== false;

  // Mirrors the Service Worker's one-shot module transport using Node's native ESM loader.
  const hostHook = registerHostHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(`${scheme}://`)) {
        return { url: specifier, format: 'module', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith(`${scheme}://`)) {
        const pathname = new URL(url).pathname;
        served.set(pathname, (served.get(pathname) ?? 0) + 1);
        const source = published.get(pathname);
        if (source === undefined) {
          throw new Error(`Missing or already-consumed published module: ${pathname}`);
        }
        if (oneShot) published.delete(pathname);
        return { format: 'module', source, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  cleanups.push(() => hostHook.deregister());

  const computeDirs = () => {
    const dirs = new Set<string>(['/']);
    for (const filePath of Object.keys(files)) {
      let cur = filePath;
      while (cur.includes('/')) {
        const idx = cur.lastIndexOf('/');
        cur = idx <= 0 ? '/' : cur.slice(0, idx);
        dirs.add(cur);
        if (cur === '/') break;
      }
    }
    return dirs;
  };

  const shared = new SharedArrayBuffer(HEADER_BYTES + CAPACITY);
  const now = new Date(0);
  const responder = createSyscallResponder(shared, (op, args) => {
    const target = String(args[0] ?? '');
    const dirs = computeDirs();
    if (op === 'fs.statSync' || op === 'fs.lstatSync') {
      if (dirs.has(target)) {
        return { mode: 0o040755, size: 0, atime: now, mtime: now, ctime: now, birthtime: now };
      }
      if (Object.hasOwn(files, target)) {
        return {
          mode: 0o100644,
          size: files[target].length,
          atime: now,
          mtime: now,
          ctime: now,
          birthtime: now,
        };
      }
      throw fault('ENOENT', `ENOENT: ${target}`);
    }
    if (op === 'fs.existsSync') return dirs.has(target) || Object.hasOwn(files, target);
    if (op === 'fs.realpathSync') {
      if (target === '.') return '/';
      if (dirs.has(target) || Object.hasOwn(files, target)) return target;
      throw fault('ENOENT', `ENOENT: ${target}`);
    }
    throw fault('ENOSYS', `Unhandled syscall ${op}`);
  });

  const port = {
    postMessage: (data: unknown) => responder.handleMessage(data),
  } as unknown as MessagePort;
  const sys = new Syscalls(port, shared, 500, CAPACITY);
  const fs = createFs(sys, () => '/');
  fs.readFileSync = ((filename: unknown) => {
    const key = String(filename);
    if (!Object.hasOwn(files, key)) throw fault('ENOENT', `ENOENT: ${key}`);
    return files[key];
  }) as typeof fs.readFileSync;

  const builtins: Record<string, unknown> = {
    fs,
    path: { sep: '/', join: (...parts: string[]) => parts.join('/') },
    os: { arch: () => 'browser', platform: () => 'browser' },
    punycode: { version: '2.1.0' },
    ...options?.builtins,
  };
  const loader = createLoader(
    fs,
    builtins,
    {},
    {
      base,
      cwd: () => '/',
      compileContext: options?.compileContext,
      moduleContext: options?.moduleContext,
      publish: async (batch) => {
        for (const [pathname, source] of batch) published.set(pathname, source);
      },
      unpublish: (paths) => {
        for (const p of paths) published.delete(p);
      },
      retain: () => () => {},
    },
    parseExecArgv([]),
  );
  const mod = builtins.module as {
    _cache: Record<string, { exports: unknown }>;
    _extensions: Record<string, unknown>;
    createRequire: (from: string) => NodeJS.Require;
    registerHooks: (hooks: {
      resolve?: (
        spec: string,
        ctx: { conditions: string[]; parentURL?: string },
        next: (spec: string, ctx?: unknown) => unknown,
      ) => unknown;
      load?: (
        url: string,
        ctx: { conditions: string[]; format?: string | null },
        next: (url: string, ctx?: unknown) => unknown,
      ) => unknown;
    }) => { deregister: () => void };
    syncBuiltinESMExports: () => void;
  };
  return { loader, files, builtins, mod, served, published };
}

describe('loader require(esm) integration', () => {
  it('shares instances and live bindings in both load orders with one-shot module transport', async () => {
    const log: string[] = [];
    const h = createEsmLoaderHarness(
      {
        '/rf.mjs': [
          'import { push } from "node:os";',
          'push("rf");',
          'export let count = 1;',
          'export const inc = () => ++count;',
          'export const selfImp = import("./rf.mjs");',
        ].join('\n'),
        '/rf-re.mjs': 'export { count as total } from "./rf.mjs";',
        '/rf-re2.mjs': 'export * from "./rf-re.mjs";',
        '/rf-reader.mjs':
          'import * as ns from "./rf.mjs"; import { total } from "./rf-re2.mjs"; export const read = () => [ns.count, total]; export { ns };',
        '/if.mjs': [
          'import { push } from "node:os";',
          'push("if");',
          'export let n = 10;',
          'export const bump = () => ++n;',
          '//# sourceURL=custom-if.mjs',
        ].join('\n'),
        '/if-bridge.mjs': 'export { n as bridged } from "./if.mjs";',
        '/if-reader.mjs':
          'import { bridged } from "./if-bridge.mjs"; export const read = () => bridged;',
        '/if-def.mjs': 'export default 5; export let k = 1; export const inc = () => ++k;',
        '/race.mjs': 'export const ok = 1;',
        '/data.json': '{"v": 42}',
        '/json-rf.mjs': 'import d from "./data.json" with { type: "json" }; export { d };',
        '/data2.json': '{"w": 7}',
        '/json-if.mjs': 'import d from "./data2.json" with { type: "json" }; export { d };',
        '/os-static.mjs': 'import * as os from "node:os"; export { os };',
      },
      { builtins: { os: { push: (v: string) => log.push(v), tag: 'v1' } } },
    );
    const req = h.mod.createRequire('/entry.cjs');

    // require()-first
    const rfReq = req('./rf.mjs') as {
      count: number;
      inc: () => number;
      selfImp: Promise<unknown>;
    };
    const rfRe2 = req('./rf-re2.mjs') as { total: number };
    expect(await rfReq.selfImp).toBe(rfReq);
    const rfImp = (await h.loader.import('/entry.mjs', './rf.mjs')) as typeof rfReq;
    expect(rfImp).toBe(rfReq);
    const rfReader = (await h.loader.import('/entry.mjs', './rf-reader.mjs')) as {
      read: () => [number, number];
      ns: Record<string, unknown>;
    };
    expect(rfReader.read()).toEqual([1, 1]);
    expect(rfReader.ns).not.toBe(rfReq);
    rfReq.inc();
    expect([rfReq.count, rfRe2.total, rfImp.count, ...rfReader.read()]).toEqual([2, 2, 2, 2, 2]);
    // Builtin dynamic import still matches static import * as after require(esm) used it.
    const osStatic = (await h.loader.import('/entry.mjs', './os-static.mjs')) as { os: unknown };
    expect(await h.loader.import('/entry.mjs', 'node:os')).toBe(osStatic.os);

    // Same-tick import() then require() race resolves to the single sync namespace.
    const raceP = h.loader.import('/entry.mjs', './race.mjs');
    const raceR = req('./race.mjs');
    expect(await raceP).toBe(raceR);

    // import()-first (including trailing //# sourceURL and native->sync->native live bridge)
    const ifImp = (await h.loader.import('/entry.mjs', './if.mjs')) as {
      n: number;
      bump: () => number;
    };
    const ifReq = req('./if.mjs') as typeof ifImp;
    expect(ifReq).toBe(ifImp);
    const ifBridge = req('./if-bridge.mjs') as { bridged: number };
    const ifReader = (await h.loader.import('/entry.mjs', './if-reader.mjs')) as {
      read: () => number;
    };
    expect([ifBridge.bridged, ifReader.read()]).toEqual([10, 10]);
    ifImp.bump();
    expect([ifReq.n, ifBridge.bridged, ifReader.read()]).toEqual([11, 11, 11]);

    const ifDefImp = (await h.loader.import('/entry.mjs', './if-def.mjs')) as {
      k: number;
      inc: () => number;
    };
    const ifDefReq = req('./if-def.mjs') as Record<string, unknown>;
    expect(ifDefReq).not.toBe(ifDefImp);
    expect(Object.keys(ifDefReq)).toEqual(['__esModule', 'default', 'inc', 'k']);
    expect(ifDefReq.__esModule).toBe(true);
    ifDefImp.inc();
    expect(ifDefReq.k).toBe(2);

    // JSON module sharing between require(esm) and import() in both directions.
    const jrf = req('./json-rf.mjs') as { d: unknown };
    const jrfImp = (await h.loader.import('/entry.mjs', './data.json', {
      with: { type: 'json' },
    })) as { default: unknown };
    expect(jrf.d).toBe(jrfImp.default);
    const jifImp = (await h.loader.import('/entry.mjs', './data2.json', {
      with: { type: 'json' },
    })) as { default: unknown };
    const jif = req('./json-if.mjs') as { d: unknown };
    expect(jif.d).toBe(jifImp.default);

    // Import attributes still validated on sync-cached ESM.
    await expect(
      h.loader.import('/entry.mjs', './rf.mjs', { with: { type: 'json' } }),
    ).rejects.toMatchObject({ code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' });

    // Every published module was fetched at most once (self-import hits module map cache).
    expect([...h.served.values()].every((n) => n === 1)).toBe(true);
    expect(log).toEqual(['rf', 'if']);
  });

  it('matches Node 24 namespace descriptors, __esModule, module.exports, and syncBuiltinESMExports', async () => {
    const h = createEsmLoaderHarness({
      '/ns.mjs': 'export let a = 1; export const b = 2; export const inc = () => ++a;',
      '/def.mjs': 'export default function() {}; export const x = 1;',
      '/def-own.mjs': 'export default 1; export const __esModule = false;',
      '/def-true.mjs': 'export default 1; export const __esModule = true;',
      '/me.mjs':
        'let v = { n: 1 }; export default 9; export { v as "module.exports" }; export const set = (x) => { v = x; };',
      '/me-star.mjs': 'export * from "./me.mjs";',
      '/me-undef.mjs': 'const u = undefined; export { u as "module.exports" };',
      '/cjs.cjs': 'exports.x = 1;',
      '/cjs-star.mjs': 'export * from "./cjs.cjs"; export const y = 2;',
      '/cjs-null.cjs': 'exports.x = 1; module.exports = null;',
      '/imp-null.mjs': 'import { x } from "./cjs-null.cjs"; export { x };',
      '/cjs-null-def.cjs': 'module.exports = null;',
      '/imp-null-def.mjs': 'import d from "./cjs-null-def.cjs"; export { d };',
      '/re-builtin.mjs': 'export { sep } from "node:path";',
      '/read-builtin.mjs': 'import { sep } from "./re-builtin.mjs"; export const get = () => sep;',
      '/num.mjs': 'const a = 1, b = 2, c = 3; export { a as "10", b as "2", c as "a" };',
    });
    const req = h.mod.createRequire('/entry.cjs');

    const origProxy = globalThis.Proxy;
    let wrappedProxyCalls = 0;
    globalThis.Proxy = new origProxy(origProxy, {
      construct(target, args, newTarget) {
        wrappedProxyCalls++;
        return Reflect.construct(target, args, newTarget);
      },
    });
    let ns: Record<string, unknown>;
    try {
      ns = req('./ns.mjs') as Record<string, unknown>;
    } finally {
      globalThis.Proxy = origProxy;
    }
    expect(wrappedProxyCalls).toBe(0);
    expect(isModuleNamespaceObject(ns)).toBe(true);
    expect(isProxy(ns)).toBe(false);
    expect(Object.getPrototypeOf(ns)).toBeNull();
    expect(Object.isExtensible(ns)).toBe(false);
    expect(Object.isSealed(ns)).toBe(true);
    expect(Object.isFrozen(ns)).toBe(false);
    expect(Object.getOwnPropertyDescriptor(ns, 'a')).toEqual({
      value: 1,
      writable: true,
      enumerable: true,
      configurable: false,
    });
    expect(Reflect.set(ns, 'a', 5)).toBe(false);
    expect(Reflect.deleteProperty(ns, 'a')).toBe(false);
    expect(Reflect.deleteProperty(ns, 'nope')).toBe(true);
    expect(
      Reflect.defineProperty(ns, 'a', {
        value: 1,
        writable: true,
        enumerable: true,
        configurable: false,
      }),
    ).toBe(true);
    expect(Reflect.defineProperty(ns, 'a', {})).toBe(true);
    expect(Reflect.defineProperty(ns, 'a', { value: 2 })).toBe(false);
    expect(Reflect.defineProperty(ns, 'a', { get() {} })).toBe(false);
    expect(Reflect.defineProperty(ns, 'z', { value: 1 })).toBe(false);
    expect(Reflect.setPrototypeOf(ns, null)).toBe(true);
    expect(Reflect.setPrototypeOf(ns, {})).toBe(false);
    (ns.inc as () => number)();
    expect(Object.getOwnPropertyDescriptor(ns, 'a')?.value).toBe(2);

    const defReq = req('./def.mjs') as Record<string, unknown>;
    const defImp = (await h.loader.import('/entry.mjs', './def.mjs')) as Record<string, unknown>;
    expect(defReq).not.toBe(defImp);
    expect(Object.keys(defReq)).toEqual(['__esModule', 'default', 'x']);
    expect('__esModule' in defImp).toBe(false);
    delete req.cache['/def.mjs'];
    expect(req('./def.mjs')).toBe(defReq);

    expect((req('./def-own.mjs') as Record<string, unknown>).__esModule).toBe(false);
    expect(req('./def-true.mjs')).toBe(await h.loader.import('/entry.mjs', './def-true.mjs'));
    expect(Object.keys(req('./num.mjs') as object)).toEqual(['2', '10', 'a']);

    const me1 = req('./me.mjs');
    expect(me1).toEqual({ n: 1 });
    expect(req('./me-star.mjs')).toBe(me1);
    const meImp = (await h.loader.import('/entry.mjs', './me.mjs')) as {
      set: (v: unknown) => void;
    };
    meImp.set({ n: 2 });
    expect(req('./me.mjs')).toBe(me1);
    delete req.cache['/me.mjs'];
    expect(req('./me.mjs')).toEqual({ n: 2 });
    expect(req('./me-undef.mjs')).toBeUndefined();
    expect(req('./cjs-star.mjs')).toBe(req('./cjs.cjs'));
    expect(() => req('./imp-null.mjs')).toThrow(TypeError);
    expect((req('./imp-null-def.mjs') as { d: unknown }).d).toBeNull();

    const rb = req('./re-builtin.mjs') as { sep: string };
    const rbr = (await h.loader.import('/entry.mjs', './read-builtin.mjs')) as {
      get: () => string;
    };
    expect([rb.sep, rbr.get()]).toEqual(['/', '/']);
    (h.builtins.path as { sep: string }).sep = '\\';
    expect([rb.sep, rbr.get()]).toEqual(['/', '/']);
    h.mod.syncBuiltinESMExports();
    expect([rb.sep, rbr.get()]).toEqual(['\\', '\\']);
  });

  it('handles TLA, cycles, sibling-during-import, failed retries, and SCC rollback', async () => {
    const events: string[] = [];
    const h = createEsmLoaderHarness(
      {
        '/tla-leaf.mjs': 'await Promise.resolve(); export const v = 9;',
        '/tla-mid.mjs': 'import { v } from "./tla-leaf.mjs"; export const w = v + 1;',
        '/tla-side.mjs': 'import { push } from "node:os"; push("side");',
        '/tla-parent.mjs': 'import "./tla-side.mjs"; import "./tla-leaf.mjs";',
        '/tla-missing.mjs': 'import "./nope.mjs"; await 1;',
        '/tla-self.mjs':
          'import { createRequire } from "node:module"; import { push } from "node:os"; const r = createRequire(import.meta.url); try { r("./tla-self.mjs"); } catch (e) { push("ts:" + e.code); } await Promise.resolve();',
        '/sib-c.mjs': 'import { push } from "node:os"; push("c"); export const cv = 42;',
        '/sib-b.mjs': [
          'import { createRequire } from "node:module";',
          'import { push } from "node:os";',
          'const r = createRequire(import.meta.url);',
          'for (const s of ["./sib-a.mjs", "./sib-b.mjs", "./sib-c.mjs"]) {',
          '  try { r(s); push("ok:" + s); } catch (e) { push(s + ":" + e.code); }',
          '}',
        ].join('\n'),
        '/sib-a.mjs': 'import "./sib-b.mjs"; import "./sib-c.mjs";',
        '/sync-sib-c.mjs': 'import { push } from "node:os"; push("sc"); export const cv = 7;',
        '/sync-sib-b.mjs':
          'import { createRequire } from "node:module"; export const got = createRequire(import.meta.url)("./sync-sib-c.mjs").cv;',
        '/sync-sib-a.mjs':
          'import { got } from "./sync-sib-b.mjs"; import { cv } from "./sync-sib-c.mjs"; export { got, cv };',
        '/nested-a.mjs':
          'import { createRequire } from "node:module"; export function hi() {} export let code; try { createRequire(import.meta.url)("./nested-x.mjs"); } catch (e) { code = e.code; }',
        '/nested-x.mjs': 'import { hi } from "./nested-a.mjs"; export { hi };',
        '/linked-cyc-a.mjs':
          'import { code } from "./linked-cyc-b.mjs"; import "./linked-cyc-c.mjs"; export function hi() {} export { code };',
        '/linked-cyc-b.mjs':
          'import { createRequire } from "node:module"; export let code; try { createRequire(import.meta.url)("./linked-cyc-c.mjs"); } catch (e) { code = e.code; }',
        '/linked-cyc-c.mjs': 'import { hi } from "./linked-cyc-a.mjs"; export { hi };',
        '/cjs-nlf.cjs': 'exports.x = 1; module.loaded = true; require("./esm-nlf.mjs");',
        '/esm-nlf.mjs': 'import { x } from "./cjs-nlf.cjs"; export { x };',
        '/fail-req.mjs': 'import { push } from "node:os"; push("fr"); throw new Error("boom-fr");',
        '/fail-req-parent.mjs': 'import "./fail-req.mjs"; export const ok = 1;',
        '/fail-imp-ok.mjs': 'export const ok = 7;',
        '/fail-imp-bad.mjs':
          'import { push } from "node:os"; push("fib"); throw new Error("boom-fib");',
        '/fail-imp-after.mjs': 'export const after = 8;',
        '/fail-imp-root.mjs':
          'import "./fail-imp-ok.mjs"; import "./fail-imp-bad.mjs"; import "./fail-imp-after.mjs";',
        '/scc-ok.mjs': 'export const ok = 1;',
        '/scc-a.mjs': 'import "./scc-ok.mjs"; import "./scc-b.mjs"; throw new Error("scc-boom");',
        '/scc-b.mjs': 'import "./scc-a.mjs"; export const b = 2;',
        '/fix.mjs': 'export const = ;',
        '/ref-req.mjs': 'require("node:path");',
        '/alias-src.mjs': 'const x = 5; export { x as p, x as q };',
        '/alias-1.mjs': 'export { p as z } from "./alias-src.mjs";',
        '/alias-2.mjs': 'export { q as z } from "./alias-src.mjs";',
        '/alias-top.mjs': 'export * from "./alias-1.mjs"; export * from "./alias-2.mjs";',
        '/self-reexp.mjs': 'export { a } from "./self-reexp.mjs";',
      },
      { builtins: { os: { push: (v: string) => events.push(v) } } },
    );
    const req = h.mod.createRequire('/entry.cjs');

    expect(() => req('./tla-missing.mjs')).toThrow(
      expect.objectContaining({ code: 'ERR_MODULE_NOT_FOUND' }),
    );
    expect(() => req('./tla-parent.mjs')).toThrow(
      expect.objectContaining({ code: 'ERR_REQUIRE_ASYNC_MODULE' }),
    );
    expect(events).toEqual([]);
    expect(((await h.loader.import('/entry.mjs', './tla-mid.mjs')) as { w: number }).w).toBe(10);
    expect(() => req('./tla-leaf.mjs')).toThrow(
      expect.objectContaining({ code: 'ERR_REQUIRE_ASYNC_MODULE' }),
    );
    expect(() => req('./tla-mid.mjs')).toThrow(
      expect.objectContaining({ code: 'ERR_REQUIRE_ASYNC_MODULE' }),
    );
    await h.loader.import('/entry.mjs', './tla-self.mjs');
    expect(events).toContain('ts:ERR_REQUIRE_ASYNC_MODULE');

    // Native import() in-flight parent/self/sibling refuse double-evaluation.
    events.length = 0;
    await h.loader.import('/entry.mjs', './sib-a.mjs');
    expect(events).toEqual([
      './sib-a.mjs:ERR_REQUIRE_CYCLE_MODULE',
      './sib-b.mjs:ERR_REQUIRE_CYCLE_MODULE',
      './sib-c.mjs:ERR_REQUIRE_CYCLE_MODULE',
      'c',
    ]);
    expect((req('./sib-c.mjs') as { cv: number }).cv).toBe(42);

    // Sync require() sibling evaluates once in place.
    events.length = 0;
    const ssa = req('./sync-sib-a.mjs') as { got: number; cv: number };
    expect([ssa.got, ssa.cv, events]).toEqual([7, 7, ['sc']]);

    expect((req('./nested-a.mjs') as { code: string }).code).toBe('ERR_REQUIRE_CYCLE_MODULE');
    expect((req('./linked-cyc-a.mjs') as { code: string }).code).toBe('ERR_REQUIRE_CYCLE_MODULE');
    expect(() => req('./cjs-nlf.cjs')).toThrow(
      expect.objectContaining({ code: 'ERR_REQUIRE_CYCLE_MODULE' }),
    );

    // Failed require() caches exact error across require() and import() (including parent).
    events.length = 0;
    let fr1: unknown;
    let fr2: unknown;
    let fr3: unknown;
    let fr4: unknown;
    try {
      req('./fail-req.mjs');
    } catch (e) {
      fr1 = e;
    }
    try {
      req('./fail-req.mjs');
    } catch (e) {
      fr2 = e;
    }
    try {
      await h.loader.import('/entry.mjs', './fail-req.mjs');
    } catch (e) {
      fr3 = e;
    }
    try {
      await h.loader.import('/entry.mjs', './fail-req-parent.mjs');
    } catch (e) {
      fr4 = e;
    }
    expect(fr1).toBeInstanceOf(Error);
    expect(fr2).toBe(fr1);
    expect(fr3).toBe(fr1);
    expect(fr4).toBe(fr1);
    expect(events).toEqual(['fr']);
    expect(req.cache['/fail-req.mjs']).toBeUndefined();

    // Failed import() marks failing dep and parent, leaves ok sibling intact and after importable.
    events.length = 0;
    let fi1: unknown;
    let fi2: unknown;
    try {
      await h.loader.import('/entry.mjs', './fail-imp-root.mjs');
    } catch (e) {
      fi1 = e;
    }
    expect((req('./fail-imp-ok.mjs') as { ok: number }).ok).toBe(7);
    try {
      req('./fail-imp-bad.mjs');
    } catch (e) {
      fi2 = e;
    }
    expect(fi2).toBe(fi1);
    expect(events).toEqual(['fib']);
    expect(
      ((await h.loader.import('/entry.mjs', './fail-imp-after.mjs')) as { after: number }).after,
    ).toBe(8);
    expect((req('./fail-imp-after.mjs') as { after: number }).after).toBe(8);

    // SCC failure marks cyclic peer failed while keeping non-cyclic dep evaluated.
    let scc1: unknown;
    let scc2: unknown;
    try {
      req('./scc-a.mjs');
    } catch (e) {
      scc1 = e;
    }
    try {
      req('./scc-b.mjs');
    } catch (e) {
      scc2 = e;
    }
    expect(scc2).toBe(scc1);
    expect((req('./scc-ok.mjs') as { ok: number }).ok).toBe(1);

    // Syntax error is not cached; fixing the file succeeds.
    expect(() => req('./fix.mjs')).toThrow(SyntaxError);
    h.files['/fix.mjs'] = 'export const fixed = 1;';
    expect((req('./fix.mjs') as { fixed: number }).fixed).toBe(1);

    expect(() => req('./ref-req.mjs')).toThrow(
      'require is not defined in ES module scope, you can use import instead',
    );
    expect((req('./alias-top.mjs') as { z: number }).z).toBe(5);
    expect(() => req('./self-reexp.mjs')).toThrow(SyntaxError);
  });

  it('supports module-sync, registerHooks (single root load + hooked builtin ESM), and moduleMocks', async () => {
    const h = createEsmLoaderHarness({
      '/node_modules/pkg/package.json': JSON.stringify({
        name: 'pkg',
        exports: { '.': { 'module-sync': './s.mjs', import: './i.mjs', require: './r.cjs' } },
      }),
      '/node_modules/pkg/s.mjs': 'export const which = "sync";',
      '/node_modules/pkg/i.mjs': 'export const which = "imp";',
      '/node_modules/pkg/r.cjs': 'module.exports = { which: "req" };',
      '/dep.mjs': 'export const d = 3;',
      '/root.mjs': 'import { d } from "./dep.mjs"; export const r = d * 2;',
      '/mock-target.mjs': 'export const real = 1;',
      '/mock-user.mjs':
        'import { real } from "./mock-target.mjs"; export { real }; export * as ns from "./mock-target.mjs";',
      '/pkg/package.json': '{"type":"module"}',
      '/pkg/noext': 'module.exports = "cjs";',
      '/pkg/noext-esm': 'export const k = 1;',
      '/typed.ts': 'export const n: number = 12;',
    });
    const req = h.mod.createRequire('/entry.cjs');

    expect((req('pkg') as { which: string }).which).toBe('sync');
    expect(((await h.loader.import('/entry.mjs', 'pkg')) as { which: string }).which).toBe('sync');
    expect(req('./pkg/noext')).toBe('cjs');
    expect((req('./pkg/noext-esm') as { k: number }).k).toBe(1);
    expect((req('./typed.ts') as { n: number }).n).toBe(12);

    const seen: Array<[string, string[]]> = [];
    const hook = h.mod.registerHooks({
      resolve(spec, ctx, next) {
        if (spec === 'virtual:tla') return { url: 'virtual:tla', shortCircuit: true };
        return next(spec, ctx);
      },
      load(url, ctx, next) {
        if (url.endsWith('/root.mjs') || url.endsWith('/dep.mjs')) {
          seen.push([url, [...ctx.conditions]]);
        }
        if (url === 'node:punycode') {
          return { format: 'module', source: 'export const hi = 7;', shortCircuit: true };
        }
        if (url === 'virtual:tla') {
          return {
            format: 'module',
            source: 'await Promise.resolve(); export const v = 1;',
            shortCircuit: true,
          };
        }
        return next(url, ctx);
      },
    });
    expect((req('./root.mjs') as { r: number }).r).toBe(6);
    expect(seen).toEqual([
      ['file:///root.mjs', ['node', 'require', 'module-sync']],
      ['file:///dep.mjs', ['node', 'import', 'module-sync']],
    ]);
    expect((req('node:punycode') as { hi: number }).hi).toBe(7);
    await h.loader.import('/entry.mjs', 'virtual:tla');
    expect(() => req('virtual:tla')).toThrow(
      expect.objectContaining({ code: 'ERR_REQUIRE_ASYNC_MODULE' }),
    );
    hook.deregister();

    // Hooked CJS-root builtin ESM did not pollute unhooked ESM import of node:punycode.
    expect(
      ((await h.loader.import('/entry.mjs', 'node:punycode')) as { version: string }).version,
    ).toBe('2.1.0');

    // moduleMocks: direct require uses loadCjs; transitive ESM import uses getEsm.
    const mockId = 'test-mock:///1/m/0';
    const uninstall = h.loader.moduleMocks.install(['file:///mock-target.mjs'], {
      cache: true,
      loadCjs: () => ({ real: 99 }),
      getEsm: () => ({
        identity: mockId,
        keys: ['real'],
        cjsLike: false,
        load: () => ({ real: 77 }),
      }),
    });
    expect(req('./mock-target.mjs')).toEqual({ real: 99 });
    const mockUser = req('./mock-user.mjs') as { real: number; ns: { real: number } };
    expect(mockUser.real).toBe(77);
    uninstall();
    h.loader.moduleMocks.cleanupEsm([mockId]);
    expect(mockUser.ns.real).toBe(77);
    expect((req('./mock-target.mjs') as { real: number }).real).toBe(1);
  });

  it('keeps strict mode, hoisted async default name, lineOffset: 2, and moduleContext links under compileContext', async () => {
    const SavedPromise = globalThis.Promise;
    const savedPromiseDesc = Object.getOwnPropertyDescriptor(globalThis, 'Promise')!;
    const savedThenDesc = Object.getOwnPropertyDescriptor(SavedPromise.prototype, 'then')!;
    const savedQueueMicrotask = globalThis.queueMicrotask;
    const savedMcDesc = Object.getOwnPropertyDescriptor(globalThis, 'MessageChannel');
    const savedBcDesc = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
    const ac = createAsyncContext();
    const helper = `__testCtx_${nextHarnessId++}`;
    Reflect.set(globalThis, helper, {
      ...createLoweredMarks(helper),
      m: ac.modules.enter,
      l: ac.modules.leave,
      s: ac.modules.suspend,
      r: ac.modules.resume,
      f: ac.modules.forAwait,
      ...ac.modules.nativeAwait,
    });
    ac.install();
    cleanups.push(() => {
      Reflect.deleteProperty(globalThis, helper);
      Object.defineProperty(globalThis, 'Promise', savedPromiseDesc);
      Object.defineProperty(SavedPromise.prototype, 'then', savedThenDesc);
      globalThis.queueMicrotask = savedQueueMicrotask;
      if (savedMcDesc) Object.defineProperty(globalThis, 'MessageChannel', savedMcDesc);
      if (savedBcDesc) Object.defineProperty(globalThis, 'BroadcastChannel', savedBcDesc);
    });
    const scripts = createScriptMaps(1024 * 1024);
    const links: Array<[number, number[]]> = [];
    const seenOpts: Array<{ filename: string; lineOffset?: number; startsStrict: boolean }> = [];

    const compileContext = Object.assign(
      (
        source: string,
        filename: string,
        opts?: { module?: number; script?: { name: string; lineOffset: number } },
      ) => {
        if (!/\b(?:async|await)\b/.test(source)) return source;
        const compiled = compileNativeAwait(source, helper, {
          module: opts?.module,
          trackEdits: opts?.script !== undefined,
        });
        seenOpts.push({
          filename,
          lineOffset: opts?.script?.lineOffset,
          startsStrict: /^['"]use strict['"];/.test(compiled.source),
        });
        if (opts?.script) {
          scripts.register(opts.script.name, {
            lineOffset: opts.script.lineOffset,
            edits: compiled.edits,
          });
        }
        return compiled.source;
      },
      { adjust: scripts.adjust },
    );

    const h = createEsmLoaderHarness(
      {
        '/async-mod.mjs': [
          'export let x = 0;',
          'export default async function(v) {',
          '  x = await Promise.resolve(v);',
          '  return [this, x];',
          '}',
          'export async function boom() {',
          '  await Promise.resolve();',
          '  throw new Error("line8");',
          '}',
        ].join('\n'),
        '/async-arrow.mjs': 'export default async () => await 123;',
        '/reader.mjs': 'import { x } from "./async-mod.mjs"; export const get = () => x;',
      },
      {
        compileContext,
        moduleContext: {
          open() {},
          begin() {},
          close() {},
          link(id, deps) {
            links.push([id, deps]);
          },
        },
      },
    );
    const req = h.mod.createRequire('/entry.cjs');
    const m = req('./async-mod.mjs') as {
      default: (v: number) => Promise<[unknown, number]>;
      boom: () => Promise<void>;
    };
    const reader = (await h.loader.import('/entry.mjs', './reader.mjs')) as { get: () => number };
    expect(m.default.name).toBe('default');
    expect(m.default.constructor.name).toBe('AsyncFunction');
    expect(() => new (m.default as unknown as new () => unknown)()).toThrow(TypeError);
    expect(await m.default.call(undefined, 5)).toEqual([undefined, 5]);
    expect(reader.get()).toBe(5);

    const arrow = req('./async-arrow.mjs') as { default: () => Promise<number> };
    expect(arrow.default.name).toBe('default');
    expect(arrow.default.constructor.name).toBe('AsyncFunction');
    expect(await arrow.default()).toBe(123);

    expect(seenOpts).toEqual([
      { filename: '/async-mod.mjs', lineOffset: 2, startsStrict: true },
      { filename: '/reader.mjs', lineOffset: 0, startsStrict: false },
      { filename: '/async-arrow.mjs', lineOffset: 2, startsStrict: true },
    ]);
    // Self-import registration must not add a self-edge to moduleContext.link.
    expect(links.every(([id, deps]) => !deps.includes(id))).toBe(true);

    let caught: Error | undefined;
    try {
      await m.boom();
    } catch (e) {
      caught = e as Error;
    }
    const match = /guest:\/async-mod\.mjs:(\d+):(\d+)/.exec(caught?.stack ?? '');
    expect(match).not.toBeNull();
    const mapped = scripts.locate('guest:/async-mod.mjs', Number(match![1]), Number(match![2]));
    expect(mapped).toMatchObject({ line: 8 });
  });

  it('computes TLA eagerly past per-module and aggregate caps and preserves __proto__ exports', async () => {
    const bigPad = `// ${'x'.repeat(1024 * 1024 + 32)}\n`;
    const chunkPad = `// ${'y'.repeat(950 * 1024)}\n`;
    const initial: Record<string, string> = {
      '/big-tla-dep.mjs': `${bigPad}await Promise.resolve();\nexport const v = 1;\n`,
      '/big-tla-entry.mjs': 'import { v } from "./big-tla-dep.mjs";\nexport { v };\n',
      '/big-sync.mjs': `${bigPad}export async function f() { return await 7; }\n`,
      '/proto.mjs': 'const p = { tag: 9 };\nexport { p as "__proto__" };\n',
    };
    for (let i = 0; i < 10; i++) {
      initial[`/cap-${i}.mjs`] =
        i === 9
          ? `${chunkPad}await Promise.resolve();\nexport const n = ${i};\n`
          : `${chunkPad}export async function g() { return await ${i}; }\n`;
    }
    const h = createEsmLoaderHarness(initial);
    const req = h.mod.createRequire('/entry.cjs');

    await h.loader.import('/entry.mjs', './big-tla-entry.mjs');
    const bigSyncImp = await h.loader.import('/entry.mjs', './big-sync.mjs');
    // Delete the >1 MiB TLA dep and overwrite the >1 MiB non-TLA module with TLA.
    Reflect.deleteProperty(h.files, '/big-tla-dep.mjs');
    h.files['/big-sync.mjs'] = 'await Promise.resolve();\nexport const v = 2;\n';

    expect(() => req('./big-tla-entry.mjs')).toThrow(
      expect.objectContaining({ code: 'ERR_REQUIRE_ASYNC_MODULE' }),
    );
    expect(req('./big-sync.mjs')).toBe(bigSyncImp);

    // Push past the 8 MiB aggregate retained-source budget and mutate the last file.
    for (let i = 0; i < 10; i++) {
      await h.loader.import('/entry.mjs', `./cap-${i}.mjs`);
    }
    h.files['/cap-9.mjs'] = 'export const n = 99;\n';
    expect(() => req('./cap-9.mjs')).toThrow(
      expect.objectContaining({ code: 'ERR_REQUIRE_ASYNC_MODULE' }),
    );

    // Literal "__proto__" export stays an own property on a null-prototype namespace.
    const protoNs = req('./proto.mjs') as Record<string, unknown>;
    expect(Object.getPrototypeOf(protoNs)).toBeNull();
    expect(Object.hasOwn(protoNs, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(protoNs, '__proto__')?.value).toEqual({ tag: 9 });
    expect(await h.loader.import('/entry.mjs', './proto.mjs')).toBe(protoNs);
  });
});
