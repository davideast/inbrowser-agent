import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

const require = createRequire(import.meta.url);
const distContextWasmPath = fileURLToPath(
  new URL('../../dist/context-esbuild.wasm', import.meta.url),
);
const externalContextWasmPath = '/__test__/context-esbuild.wasm';

async function resolveContextCompilerWasmURL(context: BrowserContext): Promise<string | undefined> {
  if (existsSync(distContextWasmPath)) return undefined;
  const wasmBytes = await readFile(require.resolve('esbuild-wasm/esbuild.wasm'));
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

const VM_SCRIPT = `
const assert = require('node:assert');
const vm = require('node:vm');

// Undeclared reads in sloppy context throw ReferenceError; typeof stays safe.
assert.throws(() => vm.runInNewContext('undeclaredName'), ReferenceError);
assert.throws(() => vm.runInNewContext('process'), ReferenceError);
assert.strictEqual(vm.runInNewContext('typeof undeclaredName'), 'undefined');
assert.strictEqual(vm.runInNewContext('typeof process'), 'undefined');
// typeof on a getter whose body hits an undeclared var must propagate ReferenceError.
assert.throws(
  () => vm.runInNewContext('Object.defineProperty(globalThis, "boom", { get() { return nope; } }); typeof boom'),
  ReferenceError,
);

// Non-configurable globalThis definitions honor defaults and do not violate proxy invariants.
const defCtx = vm.createContext({});
assert.deepStrictEqual(
  vm.runInContext('Object.defineProperty(globalThis, "nx", { value: 1 }); Object.getOwnPropertyDescriptor(globalThis, "nx")', defCtx),
  { value: 1, writable: false, enumerable: false, configurable: false },
);
assert.strictEqual(Object.getOwnPropertyDescriptor(defCtx, 'nx').configurable, false);
assert.strictEqual(vm.runInContext('delete globalThis.nx', defCtx), false);
assert.throws(() => vm.runInContext('"use strict"; nx = 2', defCtx), TypeError);
assert.strictEqual(
  vm.runInContext('Object.defineProperty(globalThis, "nw", { value: 3, writable: true, configurable: false }); nw = 4; nw', defCtx),
  4,
);
assert.strictEqual(vm.runInNewContext('globalThis.a + typeof Array', Object.freeze({ a: 1 })), '1function');

// Sequence-expression initializers preserve grouping parens under strict var rewrite.
assert.strictEqual(vm.runInNewContext('"use strict"; var x = (1, 2); x'), 2);
assert.strictEqual(vm.runInThisContext('"use strict"; var __vmSeq = (10, 20); __vmSeq'), 20);
delete globalThis.__vmSeq;

// Direct eval cannot target leaked holder identifiers via fn.toString() probing.
const probeFn = vm.runInNewContext('(function(){ return eval("1"); })');
const holderMatch = String(probeFn).match(/__vmScope_[0-9a-f]+/);
assert.ok(holderMatch);
assert.throws(() => vm.runInNewContext(holderMatch[0] + '.scope'), /ENOSYS|Reserved/);
assert.throws(
  () => vm.runInNewContext('eval(h + ".scope")', { h: holderMatch[0] }),
  /ENOSYS|Reserved/,
);

// Strict IIFE in sloppy script enforces undeclared assignment rejection and order.
const order = [];
const badCtx = { tick: () => { order.push('rhs'); return 1; } };
assert.throws(
  () => vm.runInNewContext('(function(){ "use strict"; bad = tick(); })()', badCtx),
  ReferenceError,
);
assert.deepStrictEqual(order, ['rhs']);
assert.strictEqual('bad' in badCtx, false);

// Strict create-in-rhs succeeds like V8 and destructuring undeclared fails.
const rhsCtx = {};
assert.strictEqual(vm.runInNewContext('"use strict"; x = (globalThis.x = 1, 2)', rhsCtx), 2);
assert.strictEqual(rhsCtx.x, 2);
assert.throws(() => vm.runInNewContext('"use strict"; [missing] = [1]'), ReferenceError);
assert.throws(() => vm.runInNewContext('"use strict"; ({ miss } = { miss: 1 })'), ReferenceError);
assert.strictEqual(
  vm.runInNewContext('"use strict"; var fn; fn = () => 1; fn.name'),
  'fn',
);

// Builtin shadowing writes to context and does not pollute outer realm.
const origParseInt = globalThis.parseInt;
const c1 = {};
vm.runInNewContext('parseInt = "local"; Math = 5;', c1);
assert.strictEqual(c1.parseInt, 'local');
assert.strictEqual(c1.Math, 5);
assert.strictEqual(globalThis.parseInt, origParseInt);
assert.strictEqual(typeof globalThis.Math.floor, 'function');

const c2 = {};
vm.runInNewContext('var parseInt = 42;', c2);
assert.strictEqual(c2.parseInt, 42);
assert.strictEqual(globalThis.parseInt, origParseInt);

const c3 = vm.createContext({});
const cf = vm.compileFunction('parseInt = 99; return typeof nowhere;', [], { parsingContext: c3 });
assert.strictEqual(cf(), 'undefined');
assert.strictEqual(c3.parseInt, 99);
assert.strictEqual(globalThis.parseInt, origParseInt);
assert.throws(
  () => vm.compileFunction('return nowhere;', [], { parsingContext: c3 })(),
  ReferenceError,
);

// Uninitialized var persists in globalThis but not sandbox; builtin var doesn't clobber.
const c4 = vm.createContext({});
vm.runInContext('var q;', c4);
assert.strictEqual(Object.hasOwn(c4, 'q'), false);
assert.deepStrictEqual(vm.runInContext('["q" in globalThis, q, delete q]', c4), [true, undefined, false]);
vm.runInContext('q = 7;', c4);
assert.strictEqual(c4.q, 7);
const c4b = {};
assert.strictEqual(vm.runInNewContext('var parseInt; typeof parseInt', c4b), 'function');
assert.strictEqual(Object.hasOwn(c4b, 'parseInt'), false);

// delete builtin and non-writable guards.
assert.deepStrictEqual(
  vm.runInNewContext('[delete Math, typeof Math, "Math" in globalThis, delete nope]'),
  [true, 'undefined', false, true],
);
assert.deepStrictEqual(
  vm.runInNewContext('[undefined, globalThis.undefined, Math]', { undefined: 42, Math: 'hi' }),
  [undefined, 42, 'hi'],
);
assert.throws(() => vm.runInNewContext('"use strict"; undefined = 1'), TypeError);
assert.strictEqual(vm.runInNewContext('typeof toString', Object.create(null)), 'function');

// Bare-call this binding: strict gets undefined, sloppy gets context global.
const c6 = { f() { 'use strict'; return this === undefined ? 'undef' : 'bound'; } };
assert.strictEqual(vm.runInNewContext('f()', c6), 'undef');
assert.strictEqual(
  vm.runInNewContext('function g(){ return this === globalThis; } g()'),
  true,
);
assert.strictEqual(
  vm.runInNewContext('function s(){ "use strict"; return this === undefined; } s()'),
  true,
);
assert.deepStrictEqual(
  vm.runInNewContext('function g(){ return ["process" in this, "Math" in this]; } g()'),
  [false, true],
);
assert.strictEqual(
  vm.compileFunction('return this === globalThis', [], { parsingContext: vm.createContext({}) })(),
  true,
);
// Sandbox sloppy fn inherits outer global this on bare call.
const sloppyBox = {
  x: 1,
  f() { return [this === globalThis, this.x]; },
};
assert.deepStrictEqual(vm.runInNewContext('f()', sloppyBox), [true, undefined]);
assert.deepStrictEqual(vm.runInNewContext('globalThis.f()', sloppyBox), [false, 1]);

// arguments does not leak wrapper holder.
assert.throws(() => vm.runInNewContext('"use strict"; arguments[1]'), ReferenceError);
assert.throws(() => vm.runInNewContext('arguments'), ReferenceError);
assert.strictEqual(vm.runInNewContext('typeof arguments'), 'undefined');
assert.strictEqual(vm.runInNewContext('"use strict"; arguments', { arguments: 5 }), 5);
assert.strictEqual(vm.runInNewContext('function h(){ return arguments[0]; } h(9)'), 9);

// eval / Function stay inside context and reject imports and honor codeGeneration.
globalThis.__vmLeakProbe = 'leaked';
try {
  assert.throws(() => vm.runInNewContext('(0, eval)("__vmLeakProbe")'), ReferenceError);
  assert.throws(() => vm.runInNewContext('eval("process")'), ReferenceError);
  assert.throws(() => vm.runInNewContext('Function("return __vmLeakProbe")()'), ReferenceError);
  assert.throws(() => vm.runInNewContext('new Function("return process")()'), ReferenceError);
  assert.strictEqual(vm.runInNewContext('(0, eval)("typeof process")'), 'undefined');
  assert.strictEqual(vm.runInNewContext('Function("a", "return a + x")(2)', { x: 40 }), 42);
  assert.strictEqual(vm.runInNewContext('function d(){ var loc = 11; return eval("loc"); } d()'), 11);
  assert.strictEqual(vm.runInNewContext('eval("var ev = 3;"); ev'), 3);
  assert.strictEqual(vm.runInNewContext('"use strict"; eval("var ev = 3;"); typeof ev'), 'undefined');
  assert.strictEqual(vm.runInNewContext('eval("1+2")', { eval: (s) => 'fake:' + s }), 'fake:1+2');
  assert.strictEqual(vm.runInNewContext('function d(){ var loc = 2; return (eval /*(*/)("loc", 99); } d()'), 2);
  assert.throws(() => vm.runInNewContext('function d(){ var loc = 2; return eval(...["loc"]); } d()'), ReferenceError);
  assert.strictEqual(vm.runInNewContext('function d(){ "use strict"; return eval("this"); } var o = { fn(){ return this === o; } }; with (o) { if (!fn()) throw new Error("bad with this"); if (d() !== undefined) throw new Error("bad strict with this"); } "ok"'), 'ok');
  assert.strictEqual(vm.runInNewContext('function d(){ return eval("\\'use strict\\'; this === globalThis"); } d()'), true);
  assert.throws(() => vm.runInNewContext('eval("import(\\'node:fs\\')")'), /ENOSYS|dynamic import/i);
  assert.throws(() => vm.runInNewContext('(0, eval)("import(\\'node:fs\\')")'), /ENOSYS|dynamic import/i);
  assert.throws(() => vm.runInNewContext('Function("return import(\\'node:fs\\')")'), /ENOSYS|dynamic import/i);
} finally {
  delete globalThis.__vmLeakProbe;
}

const noGen = { contextCodeGeneration: { strings: false, wasm: false } };
assert.throws(() => vm.runInNewContext('eval("1")', {}, noGen), EvalError);
assert.throws(() => vm.runInNewContext('eval(42)', {}, noGen), EvalError);
assert.throws(() => vm.runInNewContext('(0, eval)("1")', {}, noGen), EvalError);
assert.throws(() => vm.runInNewContext('Function("return 1")', {}, noGen), EvalError);
assert.throws(
  () => vm.runInNewContext('new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]))', {}, noGen),
  WebAssembly.CompileError,
);

// globalThis own keys and descriptors expose builtins.
assert.deepStrictEqual(
  vm.runInNewContext(
    '[Object.keys(globalThis), Object.getOwnPropertyNames(globalThis).includes("Math"), Object.getOwnPropertyNames(globalThis).includes("globalThis"), Object.getOwnPropertyDescriptor(globalThis, "Math").enumerable]',
    { aaa: 1 },
  ),
  [['aaa'], true, true, false],
);

// Strict context declarations hoist correctly.
assert.strictEqual(vm.runInNewContext('"use strict"; var r = f(); function f(){ return 3; } r'), 3);
assert.strictEqual(vm.runInNewContext('"use strict"; function f(){}'), 'use strict');

// runInThisContext accepts statements, strict vars, and coerces non-strings; symbol throws.
assert.strictEqual(vm.runInThisContext('if (true) 2;'), 2);
assert.strictEqual(vm.runInThisContext('var __thisZ = 1; __thisZ'), 1);
delete globalThis.__thisZ;
vm.runInThisContext('"use strict"; var __strictZ = 77;');
assert.strictEqual(globalThis.__strictZ, 77);
delete globalThis.__strictZ;
assert.strictEqual(vm.runInThisContext(1), 1);
assert.throws(() => vm.runInNewContext(Symbol('a')), /Cannot convert a Symbol value to a string/);
assert.throws(() => vm.runInThisContext(Symbol('a')), /Cannot convert a Symbol value to a string/);

// Undefined and benign options accepted; Script snapshots options.
assert.strictEqual(vm.runInNewContext('1', {}, { timeout: undefined, displayErrors: true, breakOnSigint: false }), 1);
const opts = { filename: 'a.js' };
const scr = new vm.Script('if (true) 1 + 2', opts);
opts.filename = 123;
assert.strictEqual(scr.runInNewContext(), 3);
assert.strictEqual(scr.runInThisContext({ timeout: undefined, displayErrors: false }), 3);
assert.deepStrictEqual(new vm.runInNewContext('({ k: 1 })'), { k: 1 });

// compileFunction sparse arrays fail instead of skipping holes.
const sparse = new Array(2);
sparse[1] = 'a';
assert.throws(() => vm.compileFunction('return 1', sparse), { code: 'ERR_INVALID_ARG_TYPE' });
const sparseExt = new Array(1);
assert.throws(
  () => vm.compileFunction('return 1', [], { contextExtensions: sparseExt }),
  { code: 'ERR_INVALID_ARG_TYPE' },
);

console.log('VM_OK');
`;

test('vm context semantics, option validation, and runInThisContext parity', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async (script) => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({ '/vm.cjs': script });
      const proc = await container.spawn('node', ['/vm.cjs']);
      const code = await proc.exit;
      return { code, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown().catch(() => {});
    }
  }, VM_SCRIPT);
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('VM_OK');
});

test('experimental asyncContext handles non-reference eval, sloppy eval, vm async hoist, __async comments, and anon default export', async ({
  context,
  page,
}) => {
  const wasmURL = await resolveContextCompilerWasmURL(context);
  await page.goto('/');
  const result = await page.evaluate(
    async ({ wasmURL, vmScript }) => {
      const runtimeUrl = '/runtime.js';
      const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
      const container = await BrowserContainer.boot({
        asyncContext: 'experimental',
        ...(wasmURL ? { contextCompilerWasmURL: wasmURL } : {}),
      });
      try {
        await container.mount({
          '/vm.cjs': vmScript,
          '/sloppy.cjs': `
            const assert = require('node:assert');
            const vm = require('node:vm');
            var implements = 41;
            assert.strictEqual(eval('implements + 1'), 42);
            var obj = { z: 9 };
            with (obj) { assert.strictEqual(eval('z'), 9); }
            class C {
              eval = 7;
              m() { return this.eval; }
            }
            class D { eval() { return 8; } }
            assert.strictEqual(new C().m(), 7);
            assert.strictEqual(new D().eval(), 8);
            var done = false;
            eval: while (!done) { done = true; break eval; }
            assert.strictEqual(done, true);
            assert.strictEqual(Object.getOwnPropertyDescriptor(Function.prototype, 'constructor').writable, true);

            // __async in comment must not disable marking.
            // __async
            async function marked() { return await 5; }
            assert.strictEqual(marked.constructor.name, 'AsyncFunction');
            assert.throws(() => new marked(), TypeError);

            // vm hoisted async function gets marked correctly (and does not mutate stale foo).
            function stale() { return 'sync'; }
            const ctx = vm.createContext({ foo: stale });
            const p = vm.runInContext('async function foo(){ return await 123; } foo()', ctx);
            assert.strictEqual(stale.constructor.name, 'Function');
            assert.strictEqual(ctx.foo.constructor.name, 'AsyncFunction');
            assert.strictEqual(ctx.foo.name, 'foo');
            assert.throws(() => new ctx.foo(), TypeError);

            // runInThisContext async IIFE doesn't pollute globalThis with __async.
            const p2 = vm.runInThisContext('(async () => await 9)()');
            assert.strictEqual('__async' in globalThis, false);

            Promise.all([marked(), p, p2]).then((vals) => {
              assert.deepStrictEqual(vals, [5, 123, 9]);
              console.log('SLOPPY_OK');
            });
          `,
          '/ev.mjs': `const ev = 55; export { ev as eval };\n`,
          '/anon.mjs': `export default async function () { return await 66; }\n`,
          '/main.mjs': `
            import assert from 'node:assert';
            import { eval as ev } from './ev.mjs';
            import anon from './anon.mjs';
            assert.strictEqual(ev, 55);
            assert.strictEqual(anon.constructor.name, 'AsyncFunction');
            assert.strictEqual(anon.name, 'default');
            assert.strictEqual(await anon(), 66);
            // Column after import.meta on the same line maps back through loader rewrite adjustment.
            void import.meta.url; const locErr = new Error('col');
            const frame = locErr.stack.split('\\n').find((l) => l.includes('main.mjs'));
            assert.ok(frame && frame.includes(':50'), frame);
            console.log('ESM_OK');
          `,
        });
        const run = async (entry: string) => {
          const proc = await container.spawn('node', [entry]);
          const code = await proc.exit;
          return { code, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
        };
        return {
          vm: await run('/vm.cjs'),
          sloppy: await run('/sloppy.cjs'),
          esm: await run('/main.mjs'),
        };
      } finally {
        await container.teardown().catch(() => {});
      }
    },
    { wasmURL, vmScript: VM_SCRIPT },
  );
  expect(result.vm.stderr).toBe('');
  expect(result.vm.stdout).toBe('VM_OK');
  expect(result.sloppy.stderr).toBe('');
  expect(result.sloppy.stdout).toBe('SLOPPY_OK');
  expect(result.esm.stderr).toBe('');
  expect(result.esm.stdout).toBe('ESM_OK');
});

test('repl useGlobal crypto, multiline/editor/load recovery, TLA/strict bindings, and falsy/wrapped errors', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/repl.cjs': `
          const assert = require('node:assert');
          const fs = require('node:fs');
          const repl = require('node:repl');
          const cryptoMod = require('node:crypto');
          const { PassThrough } = require('node:stream');

          function run(lines, opts = {}) {
            return new Promise((resolve) => {
              const input = new PassThrough();
              const output = new PassThrough();
              let buf = '';
              output.on('data', (c) => { buf += String(c); });
              const r = repl.start({ input, output, terminal: false, useColors: false, ...opts });
              let i = 0;
              const step = () => {
                if (i < lines.length) {
                  const cur = lines[i++];
                  if (typeof cur === 'string') input.write(cur);
                  else r.write(cur[0], cur[1]);
                  setTimeout(step, 5);
                } else {
                  setTimeout(() => { r.close(); resolve({ buf, editorMode: r.editorMode }); }, 20);
                }
              };
              setTimeout(step, 0);
            });
          }

          (async () => {
            // Non-global context globals and require metadata and writer isolation.
            const beforeColors = repl.writer.options.colors;
            const ng = await run([
              'typeof globalThis.Array\\n',
              'typeof global.JSON\\n',
              'global === globalThis\\n',
              'typeof crypto.subtle\\n',
              'typeof crypto.createHash\\n',
              'typeof require.resolve\\n',
              'typeof require.cache\\n',
              'typeof fs.readFileSync\\n',
              'let Map = 123;\\n',
              'Map\\n',
            ]);
            assert.strictEqual(
              ng.buf,
              "> 'function'\\n> 'object'\\n> true\\n> 'object'\\n> 'undefined'\\n> 'function'\\n> 'object'\\n> 'function'\\n> undefined\\n> 123\\n> ",
            );
            assert.strictEqual(repl.writer.options.colors, beforeColors);

            // useGlobal does not hijack crypto into recursion.
            const ug = await run(
              ['typeof crypto.subtle\\n', 'typeof crypto.createHash\\n', 'crypto.getRandomValues(new Uint8Array(2)).length\\n'],
              { useGlobal: true },
            );
            assert.strictEqual(ug.buf, "> 'object'\\n> 'undefined'\\n> 2\\n> ");
            assert.strictEqual(typeof cryptoMod.subtle.digest, 'function');
            assert.strictEqual(cryptoMod.getRandomValues(new Uint8Array(4)).length, 4);
            assert.strictEqual(cryptoMod.randomUUIDv7().length, 36);
            await new Promise((resolve, reject) => {
              cryptoMod.pbkdf2('pw', 'salt', 2, 16, 'sha256', (err, dk) =>
                err ? reject(err) : resolve(assert.strictEqual(dk.length, 16)),
              );
            });

            // Multiline recoverable with | continuation and non-continued string rejected.
            const ml = await run([
              'function f() {\\n', 'return 7;\\n', '}\\n', 'f()\\n',
              'const s = \`hi\\n', 'there\`; s\\n',
              '/* open\\n', '*/ 9\\n',
              '"ab\\\\\\n', 'cd"\\n',
              'await Promise.resolve(\\n', '5)\\n',
            ]);
            assert.strictEqual(
              ml.buf,
              "> | | undefined\\n> 7\\n> | 'hi\\\\nthere'\\n> | 9\\n> | 'abcd'\\n> | 5\\n> ",
            );
            const badStr = await run(['const bad = "hi\\n', '1+1\\n']);
            assert.match(badStr.buf, /Uncaught SyntaxError/);
            assert.match(badStr.buf, /> 2\\n> $/);

            // Editor Ctrl+D finishes, Ctrl+C cancels, failed .load unwedges.
            const stripAnsi = (s) => s.replace(/\\x1b\\[[0-9;]*[A-Za-z]/g, '');
            const ed = await run(
              ['.editor\\n', '1 + 2\\n', ['', { ctrl: true, name: 'd' }]],
              { terminal: true },
            );
            assert.match(stripAnsi(ed.buf), /\\n3\\n> $/);
            assert.strictEqual(ed.editorMode, false);

            const edC = await run(
              ['.editor\\n', 'garbage here', ['', { ctrl: true, name: 'c' }], '3 + 4\\n'],
              { terminal: true },
            );
            assert.match(stripAnsi(edC.buf), /\\n7\\n> $/);
            assert.strictEqual(edC.editorMode, false);

            const edBad = await run(
              ['.editor\\n', 'function f(){\\n', ['', { ctrl: true, name: 'd' }], '6\\n'],
              { terminal: true },
            );
            assert.match(stripAnsi(edBad.buf), /Uncaught SyntaxError/);
            assert.match(stripAnsi(edBad.buf), /\\n6\\n> $/);

            fs.writeFileSync('/loaded.js', 'var loadedVal = 88;\\nloadedVal + 1');
            const ld = await run(['.load /no-such-file.js\\n', '2 + 2\\n', '.load /loaded.js\\n']);
            assert.match(ld.buf, /Failed to load/);
            assert.match(ld.buf, /> 4\\n/);
            assert.match(ld.buf, /89\\n> $/);
            assert.strictEqual(ld.editorMode, false);

            // TLA parsing, hoisting, nested var, object form, stray return, wrapper escape.
            const tla = await run([
              'await(Promise.resolve(7))\\n',
              'await [1, 2]\\n',
              'await +1\\n',
              'await \`hello\`\\n',
              '{ a: await Promise.resolve(1) }\\n',
              'hi(); await 1; function hi(){ return 42; }\\n',
              'hi()\\n',
              'if (true) { await 1; var nz = 9; }\\n',
              'nz\\n',
              'for (var vx of [3, 4]) { await vx; }\\n',
              'vx\\n',
              'var box = { p: Promise.resolve(8) }; (await 1, box.p)\\n',
            ]);
            assert.match(tla.buf, /^> 7\\n> \\[ 1, 2 \\]\\n> 1\\n> 'hello'\\n> \\{ a: 1 \\}\\n> undefined\\n> 42\\n> undefined\\n> 9\\n> undefined\\n> 4\\n> Promise/);

            const tlaBad = await run(['await 1; return 2;\\n', 'var await = 5;\\n', 'await 1; })()\\n', '10\\n']);
            assert.strictEqual((tlaBad.buf.match(/Uncaught SyntaxError/g) || []).length, 3);
            assert.match(tlaBad.buf, /> 10\\n> $/);

            // Strict mode with declarations and TLA rejects undeclared writes.
            const st = await run(
              ['let sx = 1; sy = 2\\n', 'sx\\n', 'var sq = 5;\\n', 'sq\\n', 'function sf(){ return 6; }\\n', 'sf()\\n', 'await 1; sz = 3\\n'],
              { replMode: repl.REPL_MODE_STRICT },
            );
            assert.match(st.buf, /ReferenceError: sy is not defined/);
            assert.match(st.buf, /> 1\\n> undefined\\n> 5\\n> undefined\\n> 6\\n/);
            assert.match(st.buf, /ReferenceError: sz is not defined/);

            const dirSt = await run(["'use strict'; let dx = 1; dy = 2\\n"]);
            assert.match(dirSt.buf, /ReferenceError: dy is not defined/);

            const seq = await run([
              'let sa = (1, 2); sa\\n',
              'const sb = (await 3, 4); sb\\n',
            ]);
            assert.match(seq.buf, /^> 2\\n> 4\\n> $/);

            // Falsy throws and unwrapped outer errors; cb not invoked on thrown eval.
            const falsy = await run([
              'throw 0\\n', '_error\\n',
              'throw ""\\n', '_error === ""\\n',
              'throw false\\n', '_error === false\\n',
              'throw null\\n', '_error === null\\n',
              'throw undefined\\n', '_error === undefined\\n',
              'throw Object.assign(new Error("outer"), { err: new Error("inner") })\\n',
              '_error.message\\n',
            ]);
            assert.match(falsy.buf, /Uncaught 0\\n> 0\\n/);
            assert.match(falsy.buf, /Uncaught ''\\n> true\\n/);
            assert.match(falsy.buf, /Uncaught false\\n> true\\n/);
            assert.match(falsy.buf, /Uncaught null\\n> true\\n/);
            assert.match(falsy.buf, /Uncaught undefined\\n> true\\n/);
            assert.match(falsy.buf, /outer/);
            assert.match(falsy.buf, /inner/);
            assert.match(falsy.buf, /'outer'\\n> $/);

            {
              const input = new PassThrough();
              const output = new PassThrough();
              let ob = '';
              output.on('data', (c) => { ob += String(c); });
              const rr = repl.start({ input, output, terminal: false, useColors: false });
              let calls = 0;
              rr.eval('throw 0\\n', rr.context, 'REPL1', () => { calls++; });
              assert.strictEqual(calls, 0);
              assert.match(ob, /Uncaught 0/);
              assert.throws(() => {
                rr.eval('1 + 1\\n', rr.context, 'REPL2', () => { calls++; throw new Error('cb-boom'); });
              }, /cb-boom/);
              assert.strictEqual(calls, 1);
              rr.close();
            }

            console.log('REPL_OK');
          })().catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; });
        `,
      });
      const proc = await container.spawn('node', ['/repl.cjs']);
      const code = await proc.exit;
      return { code, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('REPL_OK');
});

test('REPLServer supports setPrompt, complete/completer, computed props, optional chains, editor mode, and side-effect safety', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/repl-complete.cjs': `
          const assert = require('node:assert/strict');
          const { PassThrough } = require('node:stream');
          const repl = require('node:repl');

          const input = new PassThrough();
          const output = new PassThrough();
          let out = '';
          output.on('data', (chunk) => { out += String(chunk); });

          const r = repl.start({ prompt: 'foo.. ', input, output, terminal: false, useColors: false });
          r.context.r = r;

          const callComplete = (line, useMethod = true) => new Promise((resolve, reject) => {
            const cb = (err, data) => (err ? reject(err) : resolve(data));
            if (useMethod) r.complete(line, cb);
            else r.completer(line, cb);
          });

          (async () => {
            input.write('r.setPrompt("bar.. ");\\n');
            input.write('1 + 1\\n');
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.ok(out.includes('bar.. 2\\nbar.. '));

            assert.deepStrictEqual(await callComplete('.b'), [['break'], 'b']);
            assert.deepStrictEqual(await callComplete('require("node:f'), [['node:fs', 'node:fs/promises'], 'node:f']);
            assert.deepStrictEqual(await callComplete('console?.lo'), [['console?.log'], 'console?.lo']);

            input.write([
              'const keyVar = "one";',
              'const obj = { one: 1, "inner obj": { three: 3 }, barBar: 1, BARbuz: 2, barBLA: 3 };',
              'const proto = Object.assign(Object.create(null), { a: 1, b: 2 });',
              'const shadowed = Object.assign(Object.create(proto), { a: 3, c: 4 });',
              'globalThis.sideEffects = 0;',
              'const getterObj = { get bad() { globalThis.sideEffects += 1; return { x: 1 }; }, good: { ok: 1 } };',
              'const evilProxy = new Proxy({}, { ownKeys() { throw new Error("boom"); }, get() { throw new Error("boom"); } });',
              'const bigU8 = new Uint8Array(1000001); bigU8.biu = 1;',
              'function bump() { globalThis.sideEffects += 1; return { k: 1 }; }',
              '',
            ].join('\\n'));
            await new Promise((resolve) => setTimeout(resolve, 40));

            assert.deepStrictEqual(await callComplete('obj["one"].toFi'), [['obj["one"].toFixed'], 'obj["one"].toFi']);
            assert.deepStrictEqual(await callComplete('obj[\`one\`].toFi'), [['obj[\`one\`].toFixed'], 'obj[\`one\`].toFi']);
            assert.deepStrictEqual(await callComplete('obj[keyVar].toFi'), [['obj[keyVar].toFixed'], 'obj[keyVar].toFi']);
            assert.deepStrictEqual(await callComplete("obj['inner obj'].th"), [["obj['inner obj'].three"], "obj['inner obj'].th"]);
            assert.deepStrictEqual(await callComplete("obj['o' + 'ne'].toFi"), [["obj['o' + 'ne'].toFixed"], "obj['o' + 'ne'].toFi"]);
            assert.deepStrictEqual(await callComplete('obj.b'), [['obj.BARbuz', 'obj.barBLA', 'obj.barBar'], 'obj.b']);
            assert.deepStrictEqual(await callComplete('shadowed.'), [['shadowed.b', '', 'shadowed.a', 'shadowed.c'], 'shadowed.']);
            assert.ok((await callComplete('[].a'))[0].includes('[].at'));
            assert.deepStrictEqual(await callComplete('1..toFi'), [['1..toFixed'], '1..toFi']);
            assert.deepStrictEqual((await callComplete('{}.a'))[0], []);

            assert.deepStrictEqual(await callComplete('getterObj.bad.'), [[], 'getterObj.bad.']);
            assert.deepStrictEqual(await callComplete('getterObj["bad"].'), [[], 'getterObj["bad"].']);
            assert.ok((await callComplete('getterObj.good.'))[0].includes('getterObj.good.ok'));
            assert.deepStrictEqual(await callComplete('evilProxy.'), [[], 'evilProxy.']);
            assert.deepStrictEqual((await callComplete('bump().'))[0], []);
            assert.strictEqual(r.context.sideEffects, 0);

            const [bigHits] = await callComplete('bigU8.');
            assert.ok(bigHits.includes('bigU8.biu'));
            assert.ok(!bigHits.includes('bigU8.0'));

            r.editorMode = true;
            assert.deepStrictEqual(await callComplete('Uin', false), [['Uint'], 'Uin']);
            assert.deepStrictEqual(await callComplete('var log = console.lo'), [['console.log'], 'console.lo']);

            r.close();
            console.log('REPL_PARITY_OK');
          })().catch((err) => { console.error(err && err.stack || err); process.exitCode = 1; });
        `,
      });
      const proc = await container.spawn('node', ['/repl-complete.cjs']);
      return { code: await proc.exit, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('REPL_PARITY_OK');
});

test('interactive CLI REPL (-i/--interactive), replDefaults, uncaught handling, and domain fs/abort parity', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/repl-domain-check.cjs': `
          const assert = require('node:assert/strict');
          const { spawn, spawnSync } = require('node:child_process');
          const repl = require('node:repl');
          const { Readable, Writable } = require('node:stream');
          const domain = require('node:domain');
          const fs = require('node:fs');

          const bad = spawnSync(process.execPath, ['-i', '--input-type=module']);
          assert.equal(bad.stderr.toString(), 'Cannot specify --input-type for REPL\\n');
          assert.notEqual(bad.status, 0);

          assert.throws(() => process.setUncaughtExceptionCaptureCallback(() => {}), (err) => {
            assert.equal(err.code, 'ERR_DOMAIN_CANNOT_SET_UNCAUGHT_EXCEPTION_CAPTURE');
            assert.ok(err.stack.includes('-'.repeat(40)));
            return true;
          });

          (async () => {
            // Standalone CLI REPL with --interactive -e 42 and replDefaults.
            const child = spawn(process.execPath, ['--interactive', '-e', '42']);
            let out = '';
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (d) => { out += d; });
            child.stdin.write('module.id\\n');
            child.stdin.write('[42, 23]\\n');
            child.stdin.write('util.inspect.replDefaults.maxArrayLength = 1\\n');
            child.stdin.write('[42, 23]\\n');
            child.stdin.write('process.on("uncaughtException", () => console.log("CAUGHT_CLI")); console.log("short")\\n');
            child.stdin.write('missingVar\\n');
            child.stdin.end();
            await new Promise((resolve) => child.once('exit', resolve));
            assert.ok(out.includes("'<repl>'"), out);
            assert.ok(out.includes('[ 42, ... 1 more item ]'), out);
            assert.ok(out.includes('short'), out);
            assert.ok(out.includes('CAUGHT_CLI'), out);

            // Non-global REPL blocks uncaughtException listeners, restores newListener, and emits async exit.
            const before = process.listenerCount('newListener');
            let acc = '';
            const inp = new Readable({ read() {} });
            const ws = new Writable({ write(c, _e, cb) { acc += c.toString(); cb(); } });
            const r = repl.start({ prompt: '', input: inp, output: ws, terminal: true });
            assert.equal(r.useColors, false);
            r.write('process.on("uncaughtException", () => {})\\n');
            assert.match(acc, /TypeError \\[ERR_INVALID_REPL_INPUT\\]/);
            let exitAsync = false;
            const exitDone = new Promise((resolve) => {
              r.once('exit', () => {
                assert.equal(exitAsync, true);
                resolve();
              });
            });
            r.close();
            exitAsync = true;
            await exitDone;
            assert.equal(process.listenerCount('newListener'), before);

            // Implicit domain binding through fs callback.
            const d = domain.create();
            await new Promise((resolve, reject) => {
              d.on('error', (err) => {
                try {
                  assert.equal(err.message, 'fs-domain-boom');
                  assert.equal(err.domain, d);
                  assert.equal(err.domainThrown, true);
                  resolve();
                } catch (e) {
                  reject(e);
                }
              });
              d.run(() => {
                fs.stat('/does-not-exist-domain', () => {
                  throw new Error('fs-domain-boom');
                });
              });
            });

            console.log('REPL_DOMAIN_OK');
          })().catch((err) => { console.error(err && err.stack || err); process.exitCode = 1; });
        `,
      });
      const proc = await container.spawn('node', ['/repl-domain-check.cjs']);
      return { code: await proc.exit, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('REPL_DOMAIN_OK');
});

test('vm parity: persistent lexical bindings, sourceMapURL, global identity, non-writable errors, and stack formatting', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/vm-parity.cjs': `
          const assert = require('node:assert/strict');
          const vm = require('node:vm');

          const sandbox = {};
          const ctx = vm.createContext(sandbox);
          vm.runInContext('let x = 2; const y = 5; class Item { constructor(v) { this.v = v; } }', ctx);
          assert.strictEqual(sandbox.x, undefined);
          assert.strictEqual(sandbox.y, undefined);
          assert.strictEqual(sandbox.Item, undefined);
          assert.strictEqual(vm.runInContext('x += 3; new Item(x * y).v', ctx), 25);
          assert.throws(() => vm.runInContext('y = 9', ctx), TypeError);
          assert.throws(() => vm.runInContext('let x = 1', ctx), SyntaxError);

          ctx.window = ctx;
          assert.strictEqual(vm.runInContext('window === this', ctx), true);
          assert.notStrictEqual(vm.runInContext('window', ctx), ctx);

          Object.defineProperty(ctx, 'ro', { value: 7, writable: false, configurable: false });
          assert.throws(() => vm.runInContext('"use strict"; ro = 1', ctx), /Cannot assign to read only property 'ro'/);
          assert.throws(
            () => vm.runInContext('"use strict"; Object.defineProperty(this, "ro", { value: 2 })', ctx),
            /Cannot redefine property: ro/,
          );

          assert.strictEqual(new vm.Script('1\\n//# sourceMappingURL=app.js.map').sourceMapURL, 'app.js.map');
          assert.strictEqual(new vm.Script('// sourceMappingURL=ignored.map').sourceMapURL, undefined);
          assert.throws(
            () => new vm.Script('void 0').runInNewContext.call('bad'),
            /^TypeError: this\\.runInContext is not a function$/,
          );

          assert.throws(
            () => vm.runInContext(' throw new Error()', ctx, { filename: 'expected.js', lineOffset: 32, columnOffset: 123 }),
            (err) => /^ \\^/m.test(err.stack) && /expected\\.js:33:131/.test(err.stack),
          );

          assert.strictEqual(vm.runInThisContext('var _vmNd = 1; delete _vmNd; typeof _vmNd;'), 'number');
          console.log('VM_PARITY_OK');
        `,
      });
      const proc = await container.spawn('node', ['/vm-parity.cjs']);
      return { code: await proc.exit, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('VM_PARITY_OK');
});
