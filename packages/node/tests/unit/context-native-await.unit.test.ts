import { parse } from 'acorn';
import { describe, expect, it } from 'vitest';
import {
  compileNativeAwait,
  mayNeedContextRewrite,
  stripInlineSourceMaps,
} from '../../src/context-native-await';
import { createScriptMaps } from '../../src/context-stack';

const H = '__contextEval_unit';

function expectParses(code: string, isModule = false) {
  expect(() =>
    parse(code, {
      ecmaVersion: 'latest',
      sourceType: isModule ? 'module' : 'script',
      allowReturnOutsideFunction: !isModule,
      allowHashBang: true,
    }),
  ).not.toThrow();
}

describe('stripInlineSourceMaps', () => {
  it('strips large start-of-line base64 payloads and leaves small/inline ones alone', () => {
    const payload = 'A'.repeat(300) + '==';
    const src = `return (async function() {\nreturn 1;\n//# sourceMappingURL=data:application/json;base64,${payload}\n});`;
    const stripped = stripInlineSourceMaps(src);
    expect(stripped.maps).toHaveLength(1);
    expect(stripped.maps[0].len).toBe(payload.length);
    expect(stripped.text).not.toContain(payload);
    // Rewriting restores the exact payload verbatim.
    const compiled = compileNativeAwait(src, H, { generated: true });
    expect(compiled.source).toContain(`base64,${payload}\n`);
    expectParses(compiled.source);

    const short = 'const x = 1;\n//# sourceMappingURL=data:application/json;base64,AAAA\n';
    expect(stripInlineSourceMaps(short).maps).toHaveLength(0);
    const midLine = `const s = "//# sourceMappingURL=data:application/json;base64,${payload}";`;
    expect(stripInlineSourceMaps(midLine).maps).toHaveLength(0);
  });

  it('preserves a base64 payload embedded inside a multiline template literal', () => {
    const payload = 'async' + 'B'.repeat(280) + 'await';
    const src = `const t = \`\n//# sourceMappingURL=data:application/json;base64,${payload}\n\`;\nasync function f() { return await 1; }`;
    const compiled = compileNativeAwait(src, H);
    expect(compiled.source).toContain(payload);
    expectParses(compiled.source);
  });

  it('appends the TLA leave hook after an EOF inline source map without a trailing newline', () => {
    const payload = 'A'.repeat(300) + '==';
    const tlaNoNl = `await 1;\n//# sourceMappingURL=data:application/json;base64,${payload}`;
    const res = compileNativeAwait(tlaNoNl, H, { module: 1, trackEdits: true });
    expect(res.source.endsWith(`base64,${payload}\n;${H}.l(1);`)).toBe(true);
    expectParses(res.source, true);

    const tlaWithNl = `${tlaNoNl}\n`;
    const resNl = compileNativeAwait(tlaWithNl, H, { module: 1, trackEdits: true });
    expect(resNl.source.endsWith(`base64,${payload}\n\n;${H}.l(1);`)).toBe(true);
    expectParses(resNl.source, true);

    const multi =
      `const a = \`\r\n//# sourceMappingURL=data:application/json;base64,${payload}\r\n\`;\r\n` +
      `await 1;\r\n//# sourceMappingURL=data:application/json;base64,${payload}`;
    const resMulti = compileNativeAwait(multi, H, { module: 2, trackEdits: true });
    expect(resMulti.source.endsWith(`base64,${payload}\n;${H}.l(2);`)).toBe(true);
    expect(resMulti.source.split(payload)).toHaveLength(3);
    expectParses(resMulti.source, true);

    const bareCr = `await 1;\r//# sourceMappingURL=data:application/json;base64,${payload}`;
    const resCr = compileNativeAwait(bareCr, H, { module: 3, trackEdits: true });
    expect(resCr.source.endsWith(`base64,${payload}\n;${H}.l(3);`)).toBe(true);
    expectParses(resCr.source, true);
  });
});

describe('mayNeedContextRewrite', () => {
  it('skips strings, comments, templates, regexes, non-keyword async/await, and non-global .eval', () => {
    const skipped = [
      'const a = "async function f() { await 1; }";',
      "const b = 'async-worker-init'; // await 1\n/* async () => {} */",
      'const c = `async ${1 + 2} await`;',
      'const r = /async\\s+await/;',
      'const o = { async: true, await: 1 };',
      'const x = obj.async + obj.await;',
      'const f = async => async + 1;',
      'const y = (a + b) / c; const z = "async";',
      'class C { async\n m() {} #async = 1; #await = 2; }',
      'const ret = g.eval(code); const s = "eval"; const k = a.globalThis.eval;',
      'const n = 0xe+1; const t = "async";',
      'const q = a ? .5 : 1; const t = "async";',
      'if (x) /async/.test(y);',
    ];
    for (const src of skipped) {
      expect(mayNeedContextRewrite(src, true, true), src).toBe(false);
    }
  });

  it('never misses real async, await, eval, global eval, or dynamic import', () => {
    const needed = [
      'async function f() {}',
      'async function* g() {}',
      'const f = async () => 1;',
      'const f = async x => x;',
      'const f = async/*c*/function() {};',
      'const o = { async m() {} };',
      'const o = { async .5() {} };',
      'const o = { async [k]() {} };',
      'class C { async #m() {} static async *g() {} }',
      'const t = `${async () => 1}`;',
      'const x = 0xe+async () => 1;',
      'await 1;',
      'for await (const x of xs) {}',
      'await using r = x;',
      'eval("1")',
      '({ eval })',
      'function eval() {}',
      'globalThis.eval("1")',
      'global.eval("1")',
      'self.eval("1")',
      'globalThis?.eval("1")',
      'globalThis["eval"]("1")',
      'globalThis?.["eval"]("1")',
      '(globalThis).eval("1")',
      'globalThis[("eval")]("1")',
      'import("./x.mjs")',
      'import /*c*/ ("./x.mjs")',
      'const x = 1; if (a) {} /async/;',
      'const r = /[\\p{ASCII}--[a-z]]/v; const s = "async";',
      '<!--\nasync function f() {}',
    ];
    for (const src of needed) {
      expect(mayNeedContextRewrite(src, true, true), src).toBe(true);
    }
    expect(mayNeedContextRewrite('eval("1")', false, false)).toBe(false);
    expect(mayNeedContextRewrite('import("./x.mjs")', true, false)).toBe(false);
    expect(mayNeedContextRewrite('obj.import("./x.mjs")', true, true)).toBe(false);
    expect(mayNeedContextRewrite('const x = 1.0.eval + 0x1.eval;', true, true)).toBe(false);
  });

  it('does not miss keywords after ASI regexes or numeric member accesses', () => {
    const cases = [
      "import foo from './foo.js'\n/[/*]/.test(foo)\nexport async function run() { return await foo() }\n/* end */",
      "import './x.js'\n/a'/.test(s); export async function f() { return await 1 } // '",
      "export { a } from './x.js'\n/[/*]/.test(s)\nexport async function f() { return await 1 }\n/* end */",
      'let x\n/[/*]/.test(s)\nasync function f() { return await 1 }\n/* end */',
      'let x\r\n/[/*]/.test(s)\r\nasync function f() { return await 1 }\r\n/* end */',
      'let x\r/[/*]/.test(s)\rasync function f() { return await 1 }\r/* end */',
      'let x\u2028/[/*]/.test(s)\nasync function f() { return await 1 }\n/* end */',
      'let x\u2029/[/*]/.test(s)\nasync function f() { return await 1 }\n/* end */',
      'let x // comment\n/[/*]/.test(s)\nasync function f() { return await 1 }\n/* end */',
      "var x\n/a'/.test(s); async function f() { return await 1 } // '",
      'let x /*\n*/ /[/*]/.test(s)\nasync function f() { return await 1 }\n/* end */',
      'let x /*\u2028*/ /[/*]/.test(s)\nasync function f() { return await 1 }\n/* end */',
      'let x\n/`/.test(s)\nasync function f() { return await 1 }\n// `',
      'debugger\n/[/*]/.test(s)\nasync function f() { return await 1 }\n/* end */',
      'while (1) { break\n/[/*]/.test(s)\n}\nasync function f() { return await 1 }\n/* end */',
      'lbl: while (1) { break lbl\n/[/*]/.test(s)\n}\nasync function f() { return await 1 }\n/* end */',
      'while (0) { continue\n/[/*]/.test(s)\n}\nasync function f() { return await 1 }\n/* end */',
      '1.0.value+eval(s)',
      '1..e+async function(){return 1}',
      '1.0.name+await x',
      '1.0.size-import("./x.mjs")',
      '1n.e+eval(s)',
      '1e2.e+eval(s)',
      '.5.e+eval(s)',
      '0x1.e+eval(s)',
      '0b1.e+eval(s)',
      '0o1.e+eval(s)',
      '0x1_fn.e+eval(s)',
      '1_0.0_0e+1_0.e+eval(s)',
      'import \u2000("./x.mjs")',
    ];
    for (const src of cases) {
      expect(mayNeedContextRewrite(src, true, true), src).toBe(true);
    }
  });
});

describe('compileNativeAwait', () => {
  it('rewrites empty bodies, nested concise arrows, minified syntax, and edge cases cleanly', () => {
    const cases: [string, boolean][] = [
      ['async function f(){}', false],
      ['const f = async()=>{}', false],
      ['const f = async function*(){}', false],
      ['class C{async m(){}async*g(){}}', false],
      ['class C{a = 1\nasync [k](){await 1}}', false],
      ['class C{a = 1\nasync *[k](){yield 1}}', false],
      ['class C{a = 1\nasync in(){return 1}}', false],
      ['class C{a = 1\nasync instanceof(){return 1}}', false],
      ['class C{a = 1\nasync *in(){yield 1}}', false],
      ['class C{a = 1\nstatic async in(){return 1}}', false],
      ['class C{static\u2000async m(){return 1}}', false],
      ['export default async\u2000function(){return 1}', true],
      ['async\u3000function f(a = 1){return a}', false],
      ['class C{async m /*c*/ (a = 1){return a}}', false],
      ['const o = {async m /*c*/ (a = 1){await a;return a}}', false],
      ['new {async m(){}, C: class {}}.C()', false],
      ['new async function(){}.foo()', false],
      ['class C extends B{async *m(){foo()\nsuper.x\nsuper.y()\nyield new super.X(1)}}', false],
      ['async function f(){"use strict"}', false],
      ['async function f(){"use strict"\nawait 1;return}', false],
      ['async()=>await x', false],
      ['async(a=1)=>await x', false],
      ['async()=>async()=>await x', false],
      ['async function f(){return async()=>await x}', false],
      ['async function f(){await 1;return{async m(){await 2}}}', false],
      ['async function f(){for await(const x of xs)for await(const y of x)await y}', false],
      ['async function f(){outer:inner:for await(const x of xs){continue outer}}', false],
      ['async function f(){for await(await using x of xs){await x}}', false],
      ['async function f(){for(await using x of xs){void x}}', false],
      ['async function f(){for(await using x=g();x;){break}}', false],
      ['async function f(){await using a=await g();using b=h();return a}', false],
      ['async function f(a=1)\n{await a;return a}', false],
      ['async function*toIterator(c,l=!0){yield*await c}', false],
      ['class C extends B{async*m(){yield super.x();yield super[await k];super.y=1}}', false],
      [
        'async function f(){function g(){return 1}function g(){return 2}var g;await 0;return g()}',
        false,
      ],
      ['async function f(a=1){var a;await 0;return a}', false],
      ['async function f(a){var a;return a}', false],
      ['const o={[k]:async(a,b=1)=>await a}', false],
      ['async function f(){return(await 1,await 2)}', false],
      ['async function f(){await 1;return a,b}', false],
      ['async function f(){return eval(await x)}', false],
      ['#!/usr/bin/env node\nexport default async function(){await 1}', true],
      ['export default async function*(){yield await 1}', true],
      ['export default async(a=1)=>await a', true],
      ['const x = await 1;\nexport { x };', true],
    ];
    for (const [src, isMod] of cases) {
      const res = compileNativeAwait(
        src,
        H,
        isMod ? { module: 7, trackEdits: true } : { trackEdits: true },
      );
      expectParses(res.source, isMod);
    }
  });

  it('keeps hashbang first and preserves eval/import/TLA contracts', () => {
    const hb = compileNativeAwait('#!/usr/bin/env node\nexport const x = 1;\n', H, { module: 3 });
    expect(hb.source).toBe(`#!/usr/bin/env node\n${H}.m(3);export const x = 1;\n`);
    expect(hb.skipped).toBe(true);
    expect(hb.topLevelAwait).toBe(false);

    const tla = compileNativeAwait('await 1;', H, { module: 4 });
    expect(tla.topLevelAwait).toBe(true);
    expect(tla.source).toContain(`${H}.l(4);`);

    const gen = compileNativeAwait('return import("./a.mjs");', H, { generated: true });
    expect(gen.source).toBe(`return ${H}.import("./a.mjs");`);

    expect(compileNativeAwait('({ eval })', H).source).toBe(`({ eval: ${H}.indirect })`);
    expect(compileNativeAwait('(globalThis).eval', H).source).toBe(`${H}.indirect`);
    // Named async function expression IIFE can observe itself, so it stays marked.
    expect(compileNativeAwait('(async function self(){return self})()', H).source).toContain(
      `${H}.a(`,
    );
    expect(compileNativeAwait('(async function(){return 1})()', H).source).not.toContain(`${H}.a(`);
    expect(() => compileNativeAwait('function eval(){}', H)).toThrow(/Shadowed eval/);
    expect(() => compileNativeAwait('eval(1, 2)', H)).toThrow(/one argument/);
    expect(() => compileNativeAwait('await 1', H, { generated: true })).toThrow(SyntaxError);
    expect(() => compileNativeAwait('await using x = 1;', H, { module: 1 })).toThrow(
      /Top-level await using/,
    );
    expect(() => compileNativeAwait('lbl: for await (const x of xs) {}', H, { module: 1 })).toThrow(
      /Labeled top-level for await/,
    );
    expect(() =>
      compileNativeAwait('class C extends B { async *m() { super.x += 1; } }', H),
    ).toThrow(/Compound super/);
    for (const bad of [
      'class C extends B { async *m() { [super.x] = [1]; } }',
      'class C extends B { async *m() { ({ a: super.x } = o); } }',
      'class C extends B { async *m() { for (super.x of [1]) {} } }',
      'class C extends B { async *m() { for await (super.x of [1]) {} } }',
    ]) {
      expect(() => compileNativeAwait(bad, H), bad).toThrow(/Destructuring or for-loop/);
      expect(() => compileNativeAwait(bad, H, { skipEval: true }), bad).toThrow(
        /Destructuring or for-loop/,
      );
    }

    // Hashbangs with bare CR, CRLF, LS, PS, and EOF without a trailing newline.
    for (const sep of ['\r', '\r\n', '\u2028', '\u2029']) {
      const src = `#!/usr/bin/env node${sep}const x =\n1;\nexport async function f() { return x; }`;
      const out = compileNativeAwait(src, H, { module: 9 });
      expect(out.source.startsWith(`#!/usr/bin/env node${sep}${H}.m(9);`)).toBe(true);
      expectParses(out.source, true);
    }
    const hbEof = compileNativeAwait('#!/usr/bin/env node', H, { module: 10 });
    expect(hbEof.source).toBe(`#!/usr/bin/env node\n${H}.m(10);`);
    expectParses(hbEof.source, true);

    // Wrapper-escape inputs must still fail to parse under the CJS fallback.
    expect(() => compileNativeAwait('using r = x; }); (function(){ async () => 1', H)).toThrow(
      SyntaxError,
    );
    expect(() => compileNativeAwait('using r = x; await 1;', H)).toThrow(SyntaxError);
  });

  it('maps rewritten lines and columns back to exact original positions via edits', () => {
    const src = [
      'async function run(a, b = 1) {',
      '  const x = (await a) ? MARK1 : null;',
      '  const y = await wrap(MARK2);',
      '  for await (const item of [1]) {',
      '    MARK3(item);',
      '  }',
      '  return x ?? y;',
      '}',
    ].join('\n');
    const res = compileNativeAwait(src, H, { trackEdits: true });
    const maps = createScriptMaps(1 << 20);
    maps.register('guest:/t.cjs', '', { lineOffset: 2, firstLineShift: 0, edits: res.edits });

    const posOf = (text: string, needle: string) => {
      const idx = text.indexOf(needle);
      const before = text.slice(0, idx);
      const lines = before.split('\n');
      return { line: lines.length, column: lines[lines.length - 1].length + 1 };
    };
    for (const marker of ['MARK1', 'MARK2', 'MARK3']) {
      const orig = posOf(src, marker);
      const gen = posOf(res.source, marker);
      expect(maps.locate('guest:/t.cjs', gen.line + 2, gen.column), marker).toEqual(orig);
    }

    // Multiline for-await iterable expression stays in place with exact coordinates.
    const faSrc =
      'async function f() {\n  for await (const x of\n    BOOM()\n  ) {\n    OK();\n  }\n}';
    const faRes = compileNativeAwait(faSrc, H, { trackEdits: true });
    maps.register('guest:/fa.cjs', '', { lineOffset: 0, firstLineShift: 0, edits: faRes.edits });
    for (const marker of ['BOOM', 'OK']) {
      const g = posOf(faRes.source, marker);
      expect(maps.locate('guest:/fa.cjs', g.line, g.column), marker).toEqual(posOf(faSrc, marker));
    }

    // Bare CR, CRLF, LS, and PS line terminators map accurately.
    for (const sep of ['\r', '\r\n', '\u2028', '\u2029']) {
      const lbSrc = `async function f() {${sep}  const x = await 1; MARK();${sep}}`;
      const lbRes = compileNativeAwait(lbSrc, H, { trackEdits: true });
      maps.register('guest:/lb.cjs', '', { lineOffset: 0, firstLineShift: 0, edits: lbRes.edits });
      const posLb = (t: string, needle: string) => {
        const ls = t.slice(0, t.indexOf(needle)).split(/\r\n|\r|\n|\u2028|\u2029/);
        return { line: ls.length, column: ls[ls.length - 1].length + 1 };
      };
      const g = posLb(lbRes.source, 'MARK');
      expect(maps.locate('guest:/lb.cjs', g.line, g.column)).toEqual(posLb(lbSrc, 'MARK'));
    }
  });
});
