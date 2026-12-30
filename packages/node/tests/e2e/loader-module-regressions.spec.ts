import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

const nodeRequire = createRequire(import.meta.url);
const distContextWasmPath = fileURLToPath(
  new URL('../../dist/context-esbuild.wasm', import.meta.url),
);
const externalContextWasmPath = '/__test__/context-esbuild.wasm';

async function resolveContextCompilerWasmURL(context: BrowserContext): Promise<string | undefined> {
  if (existsSync(distContextWasmPath)) return undefined;
  const wasmBytes = await readFile(nodeRequire.resolve('esbuild-wasm/esbuild.wasm'));
  await context.route(`**${externalContextWasmPath}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/wasm',
      headers: { 'Cross-Origin-Resource-Policy': 'same-origin' },
      body: wasmBytes,
    });
  });
  return externalContextWasmPath;
}

test('exports/imports ordering, self-ref, shadows, format autodetect, and BOM/query canonicalization', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/node_modules/pat/package.json': JSON.stringify({
          name: 'pat',
          exports: { './a/*.mjs': './generic.cjs', './a/b/*': './specific.cjs' },
        }),
        '/node_modules/pat/generic.cjs': 'module.exports = "generic";',
        '/node_modules/pat/specific.cjs': 'module.exports = "specific";',
        '/node_modules/nest/package.json': JSON.stringify({
          name: 'nest',
          exports: { '.': { node: { browser: './bad.cjs' }, default: './ok.cjs' } },
        }),
        '/node_modules/nest/ok.cjs': 'module.exports = "nest-ok";',
        '/node_modules/arr/package.json': JSON.stringify({
          name: 'arr',
          exports: ['https://example.com/x.js', './ok.cjs'],
        }),
        '/node_modules/arr/ok.cjs': 'module.exports = "arr-ok";',
        '/node_modules/rx/package.json': JSON.stringify({
          name: 'rx',
          exports: { './f*.js': './*.js' },
        }),
        '/node_modules/rx/oo.js': 'module.exports = "rx";',
        '/node_modules/rx/$&.js': 'module.exports = "dollar";',
        '/node_modules/enull/package.json': JSON.stringify({
          name: 'enull',
          main: './idx.cjs',
          exports: null,
        }),
        '/node_modules/enull/idx.cjs': 'module.exports = "enull-ok";',
        '/node_modules/efalse/package.json': JSON.stringify({
          name: 'efalse',
          main: './idx.cjs',
          exports: false,
        }),
        '/node_modules/efalse/idx.cjs': 'module.exports = "efalse-ok";',
        '/node_modules/nm/package.json': JSON.stringify({
          name: 'nm',
          exports: { './x': './node_modules/y.js', './*': './lib/*.js' },
        }),
        '/node_modules/nm/node_modules/y.js': 'module.exports = "bad";',
        '/node_modules/nm/secret.js': 'module.exports = "secret";',
        '/node_modules/bad/package.json': '{not json',
        '/node_modules/stray.js': 'export default "stray";',
        '/node_modules/shadow/package.json': JSON.stringify({ name: 'shadow', main: './ok.cjs' }),
        '/node_modules/shadow/ok.cjs': 'module.exports = "outer";',
        '/node_modules/sib.js': 'module.exports = "sib-file";',
        '/node_modules/sib/package.json': JSON.stringify({ name: 'sib', main: './missing.cjs' }),
        '/node_modules/sib2.js': 'module.exports = "sib2-file";',
        '/node_modules/sib2/index.js': 'module.exports = "sib2-dir";',
        '/node_modules/qpkg/package.json': JSON.stringify({
          name: 'qpkg',
          exports: { './q': './a.mjs?from=exp#frag', './*': './*' },
        }),
        '/node_modules/qpkg/a.mjs': 'export const url = import.meta.url;',
        '/node_modules/bar/x.mjs': 'export const url = import.meta.url;',
        '/sub/node_modules/shadow/package.json': JSON.stringify({
          name: 'shadow',
          main: './missing.cjs',
        }),
        '/sub/x.cjs': 'module.exports = () => require("shadow");',
        '/sub/x.mjs': 'export const go = () => import("shadow");',
        '/imp/package.json': JSON.stringify({
          name: 'imp',
          exports: { '.': './a.cjs', './sub': './a.cjs' },
          imports: {
            '#ok': { node: { import: './esm.mjs' }, default: './a.cjs' },
            '#/slash': './a.cjs',
            '#p': 'path',
            '#np': 'node:path',
            '#bad': '#ok',
            '#w/*': '*/x',
            '#inj/*': '*fs',
            '#qok': './esm.mjs?q=1#h',
            '#qbare': 'qpkg/q',
          },
        }),
        '/imp/a.cjs': 'module.exports = "imp-a";',
        '/imp/esm.mjs': 'export default "imp-esm"; export const url = import.meta.url;',
        '/imp/run.cjs': `
          const assert = require('node:assert');
          assert.strictEqual(require('imp'), 'imp-a');
          assert.strictEqual(require('imp/sub'), 'imp-a');
          assert.strictEqual(require('#ok'), 'imp-a');
          assert.strictEqual(require('#/slash'), 'imp-a');
          for (const [spec, code] of [
            ['#', 'ERR_INVALID_MODULE_SPECIFIER'],
            ['#/', 'ERR_INVALID_MODULE_SPECIFIER'],
            ['#p', 'ERR_INVALID_URL_SCHEME'],
            ['#np', 'ERR_INVALID_PACKAGE_TARGET'],
            ['#bad', 'MODULE_NOT_FOUND'],
            ['#w/..', 'ERR_INVALID_MODULE_SPECIFIER'],
            ['#inj/node:', 'MODULE_NOT_FOUND'],
            ['#missing', 'ERR_PACKAGE_IMPORT_NOT_DEFINED'],
          ]) {
            assert.throws(() => require(spec), { code }, spec);
          }
          module.exports = async () => {
            assert.strictEqual((await import('imp')).default, 'imp-a');
            assert.strictEqual((await import('#ok')).default, 'imp-esm');
            assert.strictEqual((await import('#p')).sep, '/');
            assert.ok((await import('#qok')).url.endsWith('/imp/esm.mjs?q=1#h'));
            assert.ok((await import('#qbare')).url.endsWith('/qpkg/a.mjs?from=exp#frag'));
            await assert.rejects(import('#inj/node:'), { code: 'ERR_MODULE_NOT_FOUND' });
            await assert.rejects(import('#np'), { code: 'ERR_INVALID_PACKAGE_TARGET' });
          };
        `,
        '/foo.js': 'module.exports = "foo-file";',
        '/.hidden.js': 'module.exports = "hidden";',
        '/notype/a.js': 'export const x = 42;',
        '/notype/tla.ts': 'const p: number = await Promise.resolve(9); export default p;',
        '/notype/cjsish.js': 'const await = (v) => v + 1; module.exports = await(4);',
        '/notype/data.txt': 'module.exports = 1;',
        '/notype/side.mjs':
          'globalThis.__side = (globalThis.__side || 0) + 1; export const v = globalThis.__side;',
        '/cjsts/package.json': '{"type":"commonjs"}',
        '/cjsts/a.ts': 'import path from "node:path"; export const s: string = path.sep;',
        '/bom/b.json': '\ufeff{"a":1}',
        '/bom/package.json': '\ufeff{"type":"module"}',
        '/bom/mod.js': '\ufeff#!/usr/bin/env node\nexport const ok = true;',
        '/bom/c.cjs': '\ufeffexports.named = 7;',
        '/bin.cjs': '#!/usr/bin/env -S node --import foo "\nmodule.exports = "bin-ok";',
        '/reexp.cjs': 'if (false) module.exports = require("./nope.cjs"); exports.y = 2;',
        '/inherit.cjs': 'exports.call = 1; module.exports = function hello() {};',
        '/nullish.cjs': 'exports.x = 1; module.exports = null;',
        '/main.mjs': `
          import assert from 'node:assert';
          import { createRequire, _resolveFilename, _nodeModulePaths, _resolveLookupPaths } from 'node:module';
          import { Worker } from 'node:worker_threads';

          const req = createRequire(import.meta.url);
          assert.strictEqual(typeof _resolveFilename, 'function');
          assert.strictEqual(typeof _nodeModulePaths, 'function');
          assert.strictEqual(typeof _resolveLookupPaths, 'function');

          // Package exports resolution.
          assert.strictEqual(req('pat/a/b/c.mjs'), 'specific');
          assert.strictEqual((await import('pat/a/b/c.mjs')).default, 'specific');
          assert.strictEqual(req('nest'), 'nest-ok');
          assert.strictEqual((await import('nest')).default, 'nest-ok');
          assert.strictEqual(req('arr'), 'arr-ok');
          assert.throws(() => req('rx/fooXjs'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
          assert.strictEqual(req('rx/foo.js'), 'rx');
          assert.strictEqual(req('rx/f$&.js'), 'dollar');
          assert.strictEqual(req('enull'), 'enull-ok');
          assert.strictEqual((await import('enull')).default, 'enull-ok');
          assert.strictEqual(req('efalse'), 'efalse-ok');
          assert.throws(() => req('nm/x'), { code: 'ERR_INVALID_PACKAGE_TARGET' });
          assert.throws(() => req('nm/../secret'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });
          await assert.rejects(import('nm/%2e%2e/secret'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });

          // Sibling foo.js beats non-exports foo/ directory in CJS bare lookup.
          assert.strictEqual(req('sib'), 'sib-file');
          assert.strictEqual(req('sib2'), 'sib2-file');

          // Search/hash preserved on exports and no-exports bare subpath imports.
          assert.ok((await import('qpkg/q')).url.endsWith('/qpkg/a.mjs?from=exp#frag'));
          const qa1 = await import('qpkg/a.mjs?x=1');
          const qa2 = await import('qpkg/a.mjs?x=2');
          assert.notStrictEqual(qa1, qa2);
          assert.ok(qa1.url.endsWith('/qpkg/a.mjs?x=1'));
          assert.ok((await import('bar/x.mjs?y=2')).url.endsWith('/bar/x.mjs?y=2'));

          // Malformed / shadow / stray / specifier checks.
          assert.throws(() => req('bad'), (e) => e.code === 'ERR_INVALID_PACKAGE_CONFIG' && !(e instanceof SyntaxError));
          assert.throws(() => req('./sub/x.cjs')(), { code: 'MODULE_NOT_FOUND' });
          await assert.rejects((await import('./sub/x.mjs')).go(), { code: 'ERR_MODULE_NOT_FOUND' });
          await assert.rejects(import('stray'), { code: 'ERR_MODULE_NOT_FOUND' });
          assert.throws(() => req('./foo/'), { code: 'MODULE_NOT_FOUND' });
          assert.throws(() => req('.hidden'), { code: 'MODULE_NOT_FOUND' });
          assert.throws(() => req('@bad'), { code: 'MODULE_NOT_FOUND' });
          assert.throws(() => req('#none'), { code: 'MODULE_NOT_FOUND' });
          assert.throws(() => req('#'), { code: 'MODULE_NOT_FOUND' });
          assert.throws(() => req('#/'), { code: 'MODULE_NOT_FOUND' });
          assert.throws(() => req('#x/'), { code: 'MODULE_NOT_FOUND' });
          await assert.rejects(import('#'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });
          await assert.rejects(import('.hidden'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });
          await assert.rejects(import('@bad'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });
          await assert.rejects(import('@s/..'), { code: 'ERR_INVALID_MODULE_SPECIFIER' });
          await assert.rejects(import('#none'), { code: 'ERR_PACKAGE_IMPORT_NOT_DEFINED' });
          assert.throws(() => req('node:garbage'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
          await assert.rejects(import('node:garbage'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
          assert.strictEqual(import.meta.resolve('node:garbage'), 'node:garbage');

          // Self-ref and imports.
          await req('./imp/run.cjs')();

          // Format detection and require-esm.
          assert.strictEqual((await import('./notype/a.js')).x, 42);
          assert.strictEqual(req('./notype/a.js').x, 42);
          assert.throws(() => req('./main.mjs'), { code: 'ERR_REQUIRE_ASYNC_MODULE' });
          assert.strictEqual((await import('./notype/tla.ts')).default, 9);
          assert.strictEqual(req('./notype/cjsish.js'), 5);
          await assert.rejects(import('./notype/data.txt'), { code: 'ERR_UNKNOWN_FILE_EXTENSION' });
          assert.throws(() => req('./cjsts/a.ts'), SyntaxError);
          await assert.rejects(import('./cjsts/a.ts'), SyntaxError);

          // Worker eval TLA + import.meta shape ignores surrounding type.
          const evalMsg = await new Promise((resolve, reject) => {
            const w = new Worker(
              'const { parentPort } = await import("node:worker_threads"); parentPort.postMessage({ url: import.meta.url, main: import.meta.main });',
              { eval: true },
            );
            w.once('message', resolve);
            w.once('error', reject);
          });
          assert.strictEqual(evalMsg.url.endsWith('/[eval1]'), true);
          assert.strictEqual(evalMsg.main, false);

          // Query/hash/localhost dedup.
          const m1 = await import('./notype/side.mjs');
          const m2 = await import('./notype/side.mjs?');
          const m3 = await import('./notype/side.mjs#');
          const m4 = await import('file://localhost/notype/side.mjs');
          assert.strictEqual(m1, m2);
          assert.strictEqual(m1, m3);
          assert.strictEqual(m1, m4);
          assert.strictEqual(globalThis.__side, 1);

          // BOM and shebang handling.
          assert.deepStrictEqual(req('./bom/b.json'), { a: 1 });
          assert.deepStrictEqual((await import('./bom/b.json', { with: { type: 'json' } })).default, { a: 1 });
          assert.strictEqual((await import('./bom/mod.js')).ok, true);
          assert.strictEqual((await import('./bom/c.cjs')).named, 7);
          assert.strictEqual(req('./bin.cjs'), 'bin-ok');

          // CJS facade: optional reexport, module.exports binding, no inherited leak, null throw.
          const rns = await import('./reexp.cjs');
          assert.deepStrictEqual(Object.keys(rns).sort(), ['default', 'module.exports', 'y']);
          assert.strictEqual(rns['module.exports'], rns.default);
          const ins = await import('./inherit.cjs');
          assert.strictEqual(typeof ins.default, 'function');
          assert.strictEqual(ins.call, undefined);
          await assert.rejects(import('./nullish.cjs'), TypeError);

          // Concurrent attribute bypass/poison, __proto__ attr, symbol specifier.
          const p1 = import('./bom/b.json?race1', { with: { type: 'json' } });
          const p2 = import('./bom/b.json?race1');
          assert.deepStrictEqual((await p1).default, { a: 1 });
          await assert.rejects(p2, { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' });
          const p3 = import('./bom/b.json?race2');
          const p4 = import('./bom/b.json?race2', { with: { type: 'json' } });
          await assert.rejects(p3, { code: 'ERR_IMPORT_ATTRIBUTE_MISSING' });
          assert.deepStrictEqual((await p4).default, { a: 1 });
          await assert.rejects(
            import('./notype/side.mjs?proto', { with: JSON.parse('{"__proto__":"bad"}') }),
            { code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' },
          );
          let withTouched = false;
          await assert.rejects(
            import(Symbol('x'), { get with() { withTouched = true; return {}; } }),
            (e) => e instanceof TypeError && /Symbol/.test(e.message),
          );
          assert.strictEqual(withTouched, false);
          assert.throws(() => import.meta.resolve(Symbol('y')), TypeError);

          // Bridge global is non-enumerable.
          assert.strictEqual(Object.keys(globalThis).some((k) => k.startsWith('__guestModules_')), false);

          console.log('OK1');
        `,
      });
      const proc = await container.spawn('node', ['/main.mjs']);
      const code = await proc.exit;
      return { code, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('OK1');
});

test('registerHooks conditions/strip/strict load, entrypoint guards, getBuiltinModule, mock.module, cache staleness and module extras', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/node_modules/cond/package.json': JSON.stringify({
          name: 'cond',
          exports: { custom: './c.cjs', default: './d.cjs' },
        }),
        '/node_modules/cond/c.cjs': 'module.exports = "custom";',
        '/node_modules/cond/d.cjs': 'module.exports = "default";',
        '/bad.ts': 'enum E { A = 1 } export const v = E.A;',
        '/a.mjs': 'export const z = 1;',
        '/plain.cjs': 'module.exports = "plain";',
        '/remap.js': 'module.exports = "not-esm";',
        '/preload.cjs': `
          const mod = require('node:module');
          globalThis.__calls = [];
          globalThis.__preloadArgv1 = process.argv[1];
          mod.registerHooks({
            resolve(spec, ctx, next) {
              if (spec.endsWith('remap.js') || spec.endsWith('entry-main.mjs')) {
                globalThis.__calls.push([ctx.conditions.includes('import') ? 'imp' : 'req', ctx.parentURL === undefined]);
              }
              return next(spec, ctx);
            },
            load(url, ctx, next) {
              if (url.endsWith('/remap.js')) {
                return { format: 'module', source: 'globalThis.__remapped = import.meta.main; console.log(JSON.stringify({ calls: globalThis.__calls, remapped: globalThis.__remapped, preloadArgv1: globalThis.__preloadArgv1 }));', shortCircuit: true };
              }
              return next(url, ctx);
            },
          });
        `,
        '/entry-main.mjs': `
          import { pathToFileURL } from 'node:url';
          console.log(JSON.stringify({
            calls: globalThis.__calls,
            main: import.meta.main,
            match: import.meta.url === pathToFileURL(process.argv[1]).href,
            argv1: process.argv[1],
          }));
        `,
        '/app/entry.js': `
          console.log(JSON.stringify({
            isMain: require.main === module,
            id: module.id,
            pm: process.mainModule === module,
            argv1: process.argv[1],
            fn: __filename,
          }));
        `,
        '/selfmain.js': `
          globalThis.__runs = (globalThis.__runs || 0) + 1;
          process.on('exit', () => console.log('RUNS:' + globalThis.__runs + ':' + (process.mainModule === undefined)));
        `,
        '/forced.js': 'export const z = 1;',
        '/hooks.mjs': `
          import assert from 'node:assert';
          import mod, { createRequire } from 'node:module';
          import { Buffer } from 'node:buffer';

          const req = createRequire(import.meta.url);

          // Conditions override flows into resolve for require and import.
          const h1 = mod.registerHooks({
            resolve(spec, ctx, next) {
              if (spec === 'cond') return next(spec, { ...ctx, conditions: [...ctx.conditions, 'custom'] });
              return next(spec, ctx);
            },
          });
          assert.strictEqual(req('cond'), 'custom');
          assert.strictEqual((await import('cond')).default, 'custom');
          h1.deregister();

          // Ambiguous .ts with unsupported syntax is not stripped before resolve/load hooks.
          const h2 = mod.registerHooks({
            resolve(spec, ctx, next) { return next(spec, ctx); },
            load(url, ctx, next) {
              if (url.endsWith('/bad.ts')) {
                return { format: 'module', source: 'export const v = 123;', shortCircuit: true };
              }
              return next(url, ctx);
            },
          });
          assert.ok(import.meta.resolve('./bad.ts').endsWith('/bad.ts'));
          assert.strictEqual((await import('./bad.ts')).v, 123);
          h2.deregister();

          // Strict require load: short-circuit without source rejected; passthrough on .mjs loads once.
          let aLoads = 0;
          const h3 = mod.registerHooks({
            load(url, ctx, next) {
              if (url.endsWith('/plain.cjs')) return { format: 'commonjs', shortCircuit: true };
              if (url.endsWith('/a.mjs')) {
                aLoads++;
                assert.strictEqual(ctx.conditions.includes('require'), true);
                assert.strictEqual(ctx.conditions.includes('module-sync'), true);
              }
              return next(url, ctx);
            },
          });
          assert.throws(() => req('./plain.cjs'), { code: 'ERR_INVALID_RETURN_PROPERTY_VALUE' });
          assert.strictEqual(req('./a.mjs').z, 1);
          assert.strictEqual(aLoads, 1);
          h3.deregister();

          // Import default load yields Buffer even for commonjs; bogus format with binary rejects.
          let sawBuf = false;
          const h4 = mod.registerHooks({
            resolve(spec, ctx, next) {
              if (spec === 'bogus:x') return { url: 'bogus:x', shortCircuit: true };
              return next(spec, ctx);
            },
            load(url, ctx, next) {
              if (url === 'bogus:x') {
                return { format: 'bogus', source: new Uint8Array([97, 98]), shortCircuit: true };
              }
              const res = next(url, ctx);
              if (url.endsWith('/plain.cjs')) sawBuf = Buffer.isBuffer(res.source) && res.format === 'commonjs';
              return res;
            },
          });
          assert.strictEqual((await import('./plain.cjs')).default, 'plain');
          assert.strictEqual(sawBuf, true);
          await assert.rejects(import('bogus:x'), { code: 'ERR_UNKNOWN_MODULE_FORMAT' });
          h4.deregister();

          // CJS query/hash preserved into load hook; resolve-only passthrough keeps custom extension.
          let queryUrl = '';
          const h5 = mod.registerHooks({
            resolve(spec, ctx, next) {
              const r = next(spec, ctx);
              if (r.url.endsWith('/plain.cjs')) return { ...r, url: r.url + '?q=1#h' };
              return r;
            },
            load(url, ctx, next) {
              if (url.includes('plain.cjs')) queryUrl = url;
              return next(url, ctx);
            },
          });
          delete req.cache['/plain.cjs'];
          assert.strictEqual(req('./plain.cjs'), 'plain');
          assert.ok(queryUrl.endsWith('/plain.cjs?q=1#h'), queryUrl);
          h5.deregister();

          // getBuiltinModule bypasses hooks and require.cache; import override doesn't pollute require.
          let builtinHookHits = 0;
          const h6 = mod.registerHooks({
            resolve(spec, ctx, next) { if (spec.includes('path')) builtinHookHits++; return next(spec, ctx); },
            load(url, ctx, next) {
              if (url === 'node:path') builtinHookHits++;
              if (url === 'node:os' && ctx.conditions.includes('import')) {
                return { format: 'commonjs', source: 'exports.arch = () => "esm-only";', shortCircuit: true };
              }
              return next(url, ctx);
            },
          });
          req.cache['node:path'] = { exports: { fake: 1 } };
          const bp = process.getBuiltinModule('node:path');
          assert.strictEqual(bp.sep, '/');
          assert.strictEqual(builtinHookHits, 0);
          assert.strictEqual(req('node:path').sep, '/');
          assert.ok(builtinHookHits > 0);
          delete req.cache['node:path'];
          assert.strictEqual((await import('node:os')).arch(), 'esm-only');
          assert.notStrictEqual(req('node:os').arch(), 'esm-only');
          h6.deregister();

          // _cache and _load exposed; createRequire/resolve edge validation.
          assert.strictEqual(mod._cache, req.cache);
          assert.strictEqual(typeof mod._load, 'function');
          assert.throws(() => req(123), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.throws(() => req(''), { code: 'ERR_INVALID_ARG_VALUE' });
          assert.strictEqual(req.resolve('/plain.cjs', { paths: [] }), '/plain.cjs');
          const fakeOwner = { children: [] };
          req.cache['/ghost.cjs'] = fakeOwner;
          createRequire('/ghost.cjs')('./plain.cjs');
          assert.strictEqual(fakeOwner.children.length, 0);
          delete req.cache['/ghost.cjs'];

          // Resolve hook forcing commonjs on ambiguous .js with export syntax yields SyntaxError, not ESM fallback.
          const h7 = mod.registerHooks({
            resolve(spec, ctx, next) {
              const r = next(spec, ctx);
              if (r.url.endsWith('/forced.js')) return { ...r, format: 'commonjs' };
              return r;
            },
          });
          assert.throws(() => req('./forced.js'), (e) => e instanceof SyntaxError && e.code !== 'ERR_REQUIRE_ESM');
          await assert.rejects(import('./forced.js'), SyntaxError);
          h7.deregister();

          // Relative parent.filename does not loop; empty parent.paths honored in _resolveLookupPaths; inaccessible HOME skipped.
          assert.strictEqual(mod._resolveFilename('./plain.cjs', { filename: 'hooks.mjs' }), '/plain.cjs');
          assert.deepStrictEqual(mod._resolveLookupPaths('pkg', { filename: '/hooks.mjs', paths: [] }), [...mod.globalPaths]);
          const fsMod = req('node:fs');
          fsMod.mkdirSync('/nohome', 0);
          const prevHome = process.env.HOME;
          process.env.HOME = '/nohome';
          mod._initPaths();
          try {
            assert.throws(() => req('totally-missing-pkg'), { code: 'MODULE_NOT_FOUND' });
          } finally {
            if (prevHome === undefined) delete process.env.HOME;
            else process.env.HOME = prevHome;
            mod._initPaths();
            fsMod.chmodSync('/nohome', 0o755);
          }

          console.log('HOOKS_OK');
        `,
        '/node_modules/sqlite/index.js': 'module.exports = "pkg-sqlite";',
        '/mock.mjs': `
          import assert from 'node:assert';
          import { mock } from 'node:test';
          import { createRequire } from 'node:module';
          const req = createRequire(import.meta.url);

          // Bare sqlite mocks package, not node:sqlite.
          const m1 = mock.module('sqlite', { defaultExport: 'mocked-pkg' });
          assert.strictEqual(req('sqlite'), 'mocked-pkg');
          assert.strictEqual(typeof req('node:sqlite').DatabaseSync, 'function');
          m1.restore();
          assert.strictEqual(req('sqlite'), 'pkg-sqlite');

          // Mocking a builtin before first ESM import isolates the mock namespace and restores cleanly.
          const m2 = mock.module('node:os', { namedExports: { arch: () => 'fake' } });
          assert.notStrictEqual(process.getBuiltinModule('node:os').arch(), 'fake');
          const ns = await import('node:os');
          assert.strictEqual(ns.arch(), 'fake');
          assert.strictEqual('platform' in ns, false);
          m2.restore();
          assert.strictEqual(ns.arch(), 'fake');
          const ns2 = await import('node:os');
          assert.notStrictEqual(ns2.arch(), 'fake');
          assert.strictEqual(typeof ns2.platform, 'function');
          console.log('MOCK_OK');
        `,
        '/cache.cjs': `
          const assert = require('node:assert');
          const { Worker } = require('node:worker_threads');
          const fs = require('node:fs');

          const sab = new SharedArrayBuffer(4);
          const i32 = new Int32Array(sab);
          const w = new Worker(
            'const fs = require("node:fs"); const { workerData, parentPort } = require("node:worker_threads");' +
            'const i32 = new Int32Array(workerData);' +
            'setTimeout(() => { fs.writeFileSync("/gen.cjs", "module.exports = 11;"); Atomics.store(i32, 0, 1); Atomics.notify(i32, 0); }, 20);' +
            'parentPort.on("message", () => { fs.writeFileSync("/gen2.cjs", "module.exports = 22;"); parentPort.postMessage("ready"); });',
            { eval: true, workerData: sab },
          );
          assert.throws(() => require('./gen.cjs'), { code: 'MODULE_NOT_FOUND' });
          Atomics.wait(i32, 0, 0, 5000);
          assert.strictEqual(require('./gen.cjs'), 11);

          assert.throws(() => require('./gen2.cjs'), { code: 'MODULE_NOT_FOUND' });
          w.on('message', async () => {
            assert.strictEqual(require('./gen2.cjs'), 22);
            await w.terminate();
            console.log('CACHE_OK');
          });
          w.postMessage('go');
        `,
        '/proj/package.json': JSON.stringify({ name: 'proj', exports: './main.mjs' }),
        '/proj/main.mjs': '',
        '/proj/node_modules/pkg/package.json': '{"name":"pkg"}',
        '/proj/node_modules/bare/x.mjs': '',
        '/ambig.js': 'const v = await Promise.resolve("ambig-ok"); console.log(v);',
        '/ambig.ts': 'const v: string = await Promise.resolve("ts-ok"); console.log(v);',
        '/fork.cjs': `
          const cp = require('node:child_process');
          const [script, ...execArgv] = process.argv.slice(2);
          const child = cp.fork(script, [], { execArgv, silent: true });
          child.stdout.pipe(process.stdout);
          child.stderr.pipe(process.stderr);
          child.on('exit', (code) => { process.exitCode = code ?? 1; });
        `,
        '/extras.mjs': `
          import assert from 'node:assert';
          import mod from 'node:module';
          assert.strictEqual(mod.findPackageJSON('pkg', 'file:///proj/'), '/proj/node_modules/pkg/package.json');
          assert.strictEqual(mod.findPackageJSON('.', 'file:///proj/main.mjs'), '/proj/package.json');
          assert.throws(
            () => mod.findPackageJSON('proj', 'file:///proj/node_modules/bare/x.mjs'),
            { code: 'ERR_MODULE_NOT_FOUND' },
          );
          assert.strictEqual(mod.findPackageJSON('./x.mjs', 'file:///proj/node_modules/bare/x.mjs'), undefined);
          assert.throws(() => mod.findPackageJSON('', 'file:///proj/main.mjs'), { code: 'ERR_MODULE_NOT_FOUND' });
          assert.throws(() => mod.findPackageJSON('@s/..', 'file:///proj/main.mjs'), { code: 'ERR_MODULE_NOT_FOUND' });
          const cc = mod.enableCompileCache({ directory: '/tmp/cc', portable: true });
          assert.strictEqual(cc.status, mod.constants.compileCacheStatus.DISABLED);
          assert.throws(() => mod.enableCompileCache({ portable: 'yes' }), { code: 'ERR_INVALID_ARG_TYPE' });
          console.log('EXTRAS_OK');
        `,
      });

      const run = async (args: string[], opts?: { cwd?: string }) => {
        const proc = await container.spawn('node', args, opts);
        const code = await proc.exit;
        return { code, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
      };

      return {
        hooks: await run(['/hooks.mjs']),
        remap: await run(['/fork.cjs', 'remap.js', '--require', './preload.cjs']),
        esmEntry: await run(['/fork.cjs', './entry-main.mjs', '--require', './preload.cjs']),
        cjsEntry: await run(['entry'], { cwd: '/app' }),
        selfMain: await run(['/fork.cjs', './selfmain.js', '--require', './selfmain.js']),
        ambigJs: await run(['ambig.js']),
        ambigTs: await run(['ambig.ts']),
        mock: await run(['/fork.cjs', '/mock.mjs', '--experimental-test-module-mocks']),
        cache: await run(['/cache.cjs']),
        extras: await run(['/extras.mjs']),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  for (const [k, v] of Object.entries(result)) {
    if (k !== 'mock') expect(v.stderr, k).toBe('');
    expect(v.code, k).toBe(0);
  }
  expect(result.hooks.stdout).toBe('HOOKS_OK');
  expect(JSON.parse(result.remap.stdout)).toEqual({
    calls: [
      ['req', true],
      ['imp', true],
    ],
    remapped: true,
    preloadArgv1: '/remap.js',
  });
  expect(JSON.parse(result.esmEntry.stdout)).toEqual({
    calls: [['imp', true]],
    main: true,
    match: true,
    argv1: '/entry-main.mjs',
  });
  expect(JSON.parse(result.cjsEntry.stdout)).toEqual({
    isMain: true,
    id: '.',
    pm: true,
    argv1: '/app/entry',
    fn: '/app/entry.js',
  });
  expect(result.selfMain.stdout).toBe('RUNS:1:true');
  expect(result.ambigJs.stdout).toBe('ambig-ok');
  expect(result.ambigTs.stdout).toBe('ts-ok');
  expect(result.mock.stdout).toBe('MOCK_OK');
  expect(result.cache.stdout).toBe('CACHE_OK');
  expect(result.extras.stdout).toBe('EXTRAS_OK');
});

test('child node -e/-p CLI flags and diagnostics_channel module/child/worker hooks', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/driver.cjs': `
          const assert = require('node:assert');
          const { spawn } = require('node:child_process');
          const dc = require('node:diagnostics_channel');
          const { Worker } = require('node:worker_threads');

          function runNode(args) {
            return new Promise((resolve, reject) => {
              const child = spawn(process.execPath, args);
              let stdout = '';
              let stderr = '';
              child.stdout.setEncoding('utf8');
              child.stderr.setEncoding('utf8');
              child.stdout.on('data', (d) => { stdout += d; });
              child.stderr.on('data', (d) => { stderr += d; });
              child.on('error', reject);
              child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
            });
          }

          (async () => {
            const evalRes = await runNode([
              '--disable-warning=ExperimentalWarning',
              '-e',
              'process.emitWarning("hi", "ExperimentalWarning"); console.log(JSON.stringify({ argv: process.argv.slice(1), execArgv: process.execArgv }));',
              'arg1',
            ]);
            assert.strictEqual(evalRes.code, 0);
            assert.strictEqual(evalRes.stderr, '');
            assert.deepStrictEqual(JSON.parse(evalRes.stdout), {
              argv: ['arg1'],
              execArgv: ['--disable-warning=ExperimentalWarning', '-e', 'process.emitWarning("hi", "ExperimentalWarning"); console.log(JSON.stringify({ argv: process.argv.slice(1), execArgv: process.execArgv }));'],
            });

            const printRes = await runNode(['-p', 'const x: number = 40; x + 2']);
            assert.strictEqual(printRes.code, 0);
            assert.strictEqual(printRes.stdout, '42');

            const esmEvalRes = await runNode([
              '--input-type=module',
              '-e',
              'import path from "node:path"; console.log(path.posix.join("a", "b"));',
            ]);
            assert.strictEqual(esmEvalRes.code, 0);
            assert.strictEqual(esmEvalRes.stdout, 'a/b');

            const reqEvents = [];
            const reqTrace = dc.tracingChannel('module.require');
            const reqSubs = {
              start: (e) => reqEvents.push(['start', e.id]),
              end: (e) => reqEvents.push(['end', e.id, typeof e.result?.join]),
            };
            reqTrace.subscribe(reqSubs);
            require('node:path');
            reqTrace.unsubscribe(reqSubs);
            assert.deepStrictEqual(reqEvents, [
              ['start', 'node:path'],
              ['end', 'node:path', 'function'],
            ]);

            const impEvents = [];
            const impTrace = dc.tracingChannel('module.import');
            const impSubs = {
              start: (e) => impEvents.push(['start', e.url]),
              asyncStart: (e) => impEvents.push(['asyncStart', e.url]),
              asyncEnd: (e) => impEvents.push(['asyncEnd', e.url]),
            };
            impTrace.subscribe(impSubs);
            await import('node:path');
            impTrace.unsubscribe(impSubs);
            assert.deepStrictEqual(impEvents, [
              ['start', 'node:path'],
              ['asyncStart', 'node:path'],
              ['asyncEnd', 'node:path'],
            ]);

            let seenSpawn = false;
            const spawnTrace = dc.tracingChannel('child_process.spawn');
            const spawnSubs = {
              start: ({ options }) => {
                if (options.file === process.execPath) seenSpawn = true;
              },
            };
            spawnTrace.subscribe(spawnSubs);
            const r2 = await runNode(['-e', 'process.exit(0)']);
            spawnTrace.unsubscribe(spawnSubs);
            assert.strictEqual(r2.code, 0);
            assert.strictEqual(seenSpawn, true);

            let seenWorker = false;
            const onWorker = ({ worker }) => {
              if (worker instanceof Worker) seenWorker = true;
            };
            dc.subscribe('worker_threads', onWorker);
            await new Promise((resolve, reject) => {
              const w = new Worker('const { parentPort } = require("worker_threads"); const v: string = "ok"; parentPort.postMessage(v);', { eval: true });
              w.once('message', (m) => {
                assert.strictEqual(m, 'ok');
                resolve();
              });
              w.once('error', reject);
            });
            dc.unsubscribe('worker_threads', onWorker);
            assert.strictEqual(seenWorker, true);

            console.log('PR1_OK');
          })().catch((err) => {
            console.error(err);
            process.exit(1);
          });
        `,
      });
      const proc = await container.spawn('node', ['/driver.cjs']);
      const code = await proc.exit;
      return { code, stdout: proc.stdoutText.trim(), stderr: proc.stderrText.trim() };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('PR1_OK');
});

test('Function constructors route dynamic import() through guest module loader in main and Worker threads', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/target.mjs':
          'export const value = "from-esm"; export function getAnswer() { return 42; }\n',
        '/main.mjs': `
          import assert from 'node:assert/strict';
          import { pathToFileURL } from 'node:url';
          import { Worker } from 'node:worker_threads';

          const importer = new Function('spec', 'return import(spec)');
          const mod = await importer('/target.mjs');
          assert.strictEqual(mod.value, 'from-esm');

          const AsyncFunction = (async () => {}).constructor;
          const asyncImporter = new AsyncFunction('spec', 'const m = await import(spec); return m.getAnswer();');
          assert.strictEqual(await asyncImporter('./target.mjs'), 42);

          // Pure non-import Function remains intact with no rewrite overhead.
          const add = new Function('a', 'b', 'return a + b;');
          assert.strictEqual(add(2, 3), 5);

          // Tinypool-style worker dynamic import via Function("specifier", "return import(specifier)").
          const workerRes = await new Promise((resolve, reject) => {
            const w = new Worker(\`
              const { parentPort } = require('node:worker_threads');
              const { pathToFileURL } = require('node:url');
              const fn = new Function('specifier', 'return import(specifier)');
              fn(pathToFileURL('/target.mjs').href)
                .then((m) => parentPort.postMessage({ ok: true, answer: m.getAnswer() }))
                .catch((e) => parentPort.postMessage({ ok: false, err: String(e) }));
            \`, { eval: true });
            w.once('message', resolve);
            w.once('error', reject);
          });
          assert.deepStrictEqual(workerRes, { ok: true, answer: 42 });
          console.log('FN_IMPORT_OK');
        `,
      });
      const proc = await container.spawn('node', ['/main.mjs']);
      return {
        code: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('FN_IMPORT_OK');
});

test('require() of ES modules shares live instances across load orders, mocks, and worker_threads', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/node_modules/dual/package.json': JSON.stringify({
          name: 'dual',
          type: 'module',
          exports: { '.': { 'module-sync': './index.js', require: './bad.cjs' } },
        }),
        '/node_modules/dual/index.js': 'export let v = 1; export const inc = () => ++v;',
        '/node_modules/dual/bad.cjs': 'throw new Error("should pick module-sync");',
        '/re.mjs': 'export * from "dual";',
        '/reader.mjs': 'import { v } from "./re.mjs"; export const read = () => v;',
        '/if.mjs': 'export let n = 10; export const bump = () => ++n;',
        '/if-bridge.mjs': 'export { n } from "./if.mjs";',
        '/if-reader.mjs': 'import { n } from "./if-bridge.mjs"; export const read = () => n;',
        '/def.mjs': 'export default function() { return 7; } export const x = 2;',
        '/me.mjs': 'const obj = { ok: true }; export { obj as "module.exports" };',
        '/me-star.mjs': 'export * from "./me.mjs";',
        '/tla.mjs': 'await Promise.resolve(); export const t = 1;',
        '/sib-c.mjs': 'globalThis.__sibC = (globalThis.__sibC || 0) + 1; export const c = 3;',
        '/sib-b.mjs': `
          import { createRequire } from 'node:module';
          const r = createRequire(import.meta.url);
          try { r('./sib-c.mjs'); } catch (e) { globalThis.__sibErr = e.code; }
        `,
        '/sib-a.mjs': 'import "./sib-b.mjs"; import "./sib-c.mjs";',
        '/worker.cjs': `
          const assert = require('node:assert/strict');
          const { parentPort } = require('node:worker_threads');
          (async () => {
            assert.strictEqual(process.features.require_module, true);
            const dual = require('dual');
            const dualImp = await import('dual');
            assert.strictEqual(dual, dualImp);
            dual.inc();
            const reader = await import('./reader.mjs');
            assert.strictEqual(reader.read(), 2);
            dual.inc();
            parentPort.postMessage({ v: reader.read(), me: require('./me-star.mjs') });
          })().catch((err) => {
            parentPort.postMessage({ err: String(err) });
          });
        `,
        '/run.cjs': `
          const assert = require('node:assert/strict');
          const { types } = require('node:util');
          const { Worker } = require('node:worker_threads');
          (async () => {
            assert.strictEqual(process.features.require_module, true);
            const dual = require('dual');
            const re = require('./re.mjs');
            assert.strictEqual(types.isModuleNamespaceObject(dual), true);
            assert.strictEqual(types.isProxy(dual), false);
            assert.strictEqual(await import('dual'), dual);
            const reader = await import('./reader.mjs');
            assert.strictEqual(reader.read(), 1);
            dual.inc();
            assert.strictEqual(re.v, 2);
            assert.strictEqual(reader.read(), 2);

            const ifImp = await import('./if.mjs');
            assert.strictEqual(require('./if.mjs'), ifImp);
            const ifBridge = require('./if-bridge.mjs');
            const ifReader = await import('./if-reader.mjs');
            ifImp.bump();
            assert.strictEqual(ifBridge.n, 11);
            assert.strictEqual(ifReader.read(), 11);

            const def = require('./def.mjs');
            assert.strictEqual(def.__esModule, true);
            assert.strictEqual(def.default.name, 'default');
            assert.notStrictEqual(def, await import('./def.mjs'));
            assert.strictEqual(require('./me-star.mjs'), require('./me.mjs'));

            assert.throws(() => require('./tla.mjs'), { code: 'ERR_REQUIRE_ASYNC_MODULE' });
            assert.strictEqual((await import('./tla.mjs')).t, 1);
            assert.throws(() => require('./tla.mjs'), { code: 'ERR_REQUIRE_ASYNC_MODULE' });

            await import('./sib-a.mjs');
            assert.strictEqual(globalThis.__sibErr, 'ERR_REQUIRE_CYCLE_MODULE');
            assert.strictEqual(globalThis.__sibC, 1);
            assert.strictEqual(require('./sib-c.mjs').c, 3);

            const wMsg = await new Promise((resolve, reject) => {
              const w = new Worker('/worker.cjs');
              w.once('message', resolve);
              w.once('error', reject);
            });
            assert.deepStrictEqual(wMsg, { v: 3, me: { ok: true } });
            // Main thread instance stays isolated from the worker thread.
            assert.strictEqual(dual.v, 2);
            console.log('REQ_ESM_OK');
          })().catch((err) => {
            console.error(err);
            process.exit(1);
          });
        `,
        '/mock-esm.mjs': `
          import assert from 'node:assert/strict';
          import { mock } from 'node:test';
          import { createRequire } from 'node:module';
          const req = createRequire(import.meta.url);
          const m = mock.module('./if.mjs', { exports: { n: 99 } });
          assert.deepStrictEqual(req('./if.mjs'), { n: 99 });
          assert.strictEqual(req('./if-bridge.mjs').n, 99);
          m.restore();
          assert.strictEqual(req('./if.mjs').n, 10);
          console.log('REQ_ESM_MOCK_OK');
        `,
        '/fork.cjs': `
          const cp = require('node:child_process');
          const [script, ...execArgv] = process.argv.slice(2);
          const child = cp.fork(script, [], { execArgv, silent: true });
          child.stdout.pipe(process.stdout);
          child.stderr.pipe(process.stderr);
          child.on('exit', (code) => { process.exitCode = code ?? 1; });
        `,
      });
      const main = await container.spawn('node', ['/run.cjs']);
      const mocked = await container.spawn('node', [
        '/fork.cjs',
        '/mock-esm.mjs',
        '--experimental-test-module-mocks',
      ]);
      return {
        main: { code: await main.exit, stdout: main.stdoutText.trim(), stderr: main.stderrText },
        mocked: {
          code: await mocked.exit,
          stdout: mocked.stdoutText.trim(),
          stderr: mocked.stderrText,
        },
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.main.stderr).toBe('');
  expect(result.main.code).toBe(0);
  expect(result.main.stdout).toBe('REQ_ESM_OK');
  expect(result.mocked.code, result.mocked.stderr).toBe(0);
  expect(result.mocked.stdout).toBe('REQ_ESM_MOCK_OK');
});

test('require() of ES modules preserves AsyncLocalStorage, live bindings, and stack lines under experimental asyncContext', async ({
  context,
  page,
}) => {
  const contextCompilerWasmURL = await resolveContextCompilerWasmURL(context);
  await page.goto('/');
  const result = await page.evaluate(async (wasmURL) => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot({
      asyncContext: 'experimental',
      ...(wasmURL ? { contextCompilerWasmURL: wasmURL } : {}),
    });
    try {
      await container.mount({
        '/store.cjs': `
          const { AsyncLocalStorage } = require('node:async_hooks');
          module.exports = { als: new AsyncLocalStorage() };
        `,
        '/async-mod.mjs': [
          'import { als } from "./store.cjs";',
          'export const atLoad = als.getStore();',
          'export let last = "init";',
          'export default async function(tag) {',
          '  await Promise.resolve();',
          '  last = tag + ":" + als.getStore();',
          '  return [this, last];',
          '}',
          'export async function fail() {',
          '  await Promise.resolve();',
          '  throw new Error("boom-line-11");',
          '}',
        ].join('\n'),
        '/reader.mjs': 'import { last } from "./async-mod.mjs"; export const get = () => last;',
        '/if-async.mjs': [
          'import { als } from "./store.cjs";',
          'export async function who() { await Promise.resolve(); return als.getStore(); }',
        ].join('\n'),
        '/run.cjs': `
          const assert = require('node:assert/strict');
          const { types } = require('node:util');
          const { als } = require('./store.cjs');
          (async () => {
            const mod = als.run('load-ctx', () => require('./async-mod.mjs'));
            assert.strictEqual(mod.atLoad, 'load-ctx');
            assert.strictEqual(mod.default.name, 'default');
            assert.strictEqual(types.isAsyncFunction(mod.default), true);
            const reader = await import('./reader.mjs');
            const out = await als.run('call-ctx', () => mod.default.call(undefined, 'ok'));
            assert.deepStrictEqual(out, [undefined, 'ok:call-ctx']);
            assert.strictEqual(reader.get(), 'ok:call-ctx');

            let stack = '';
            try { await mod.fail(); } catch (e) { stack = e.stack; }
            assert.match(stack, /guest:\\/async-mod\\.mjs:11:/);

            const ifImp = await import('./if-async.mjs');
            const ifReq = require('./if-async.mjs');
            assert.strictEqual(ifReq, ifImp);
            assert.strictEqual(await als.run('if-ctx', () => ifReq.who()), 'if-ctx');
            console.log('REQ_ESM_ALS_OK');
          })().catch((err) => {
            console.error(err);
            process.exit(1);
          });
        `,
      });
      const proc = await container.spawn('node', ['/run.cjs']);
      return {
        code: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  }, contextCompilerWasmURL);
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('REQ_ESM_ALS_OK');
});
