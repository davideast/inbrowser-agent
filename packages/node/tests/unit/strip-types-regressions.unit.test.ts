import { Buffer } from 'buffer';
import { parse as acornParse } from 'acorn';
import { describe, expect, it } from 'vitest';
import { SourceMap } from '../../src/source-map';
import { stripTypeScriptTypes } from '../../src/strip-types';

function assertModule(code: string): void {
  acornParse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
}

function stripOk(src: string): string {
  const out = stripTypeScriptTypes(src);
  expect(out.length).toBe(src.charCodeAt(0) === 0xfeff ? src.length - 1 : src.length);
  assertModule(out);
  return out;
}

describe('stripTypeScriptTypes correctness regressions', () => {
  it('uses UTF-16 code-unit offsets for non-BMP characters and strips BOM before shebang', () => {
    const out1 = stripOk('const s = "\u{1F600}"; const x: number = 1;\n');
    expect(out1).toBe('const s = "\u{1F600}"; const x         = 1;\n');

    const out2 = stripOk('// \u{1F600}\u{1F600}\u{1F600}\u{1F600}\nconst foo = 1; type X = 2;');
    expect(out2).not.toContain('type');
    expect(out2).toContain('const foo = 1;');

    const xf = stripTypeScriptTypes(
      '// \u{1F600}\nenum E { A = 1 }\ntype L = "\u{1F600}";\nreturn E.A;',
      { mode: 'transform' },
    );
    expect(new Function(xf)()).toBe(1);

    const shebang = stripOk('\uFEFF#!/usr/bin/env node\nconst x: number = 1;');
    expect(shebang).toBe('#!/usr/bin/env node\nconst x         = 1;');
  });

  it('does not mis-strip relational comparisons, negated calls, or as() after control headers', () => {
    for (const js of [
      'if (a < b && c > (d)) console.log(1);',
      'const ok = returnVal < 1 && x > (2);',
      'const ok = a < b && c > `x`.length;',
      'const ok = a < b || c > (d);',
      'const ok = a < { x: 1 + 2 } > (c);',
      'const ok = a < new B() > (c);',
      'if (x) !foo();',
      'if (x) as();',
      'if (x) {} as();',
    ]) {
      expect(stripOk(js)).toBe(js);
    }
  });

  it('preserves restricted-production ASI for multiline generic/async/return-typed arrows and erased statements', () => {
    const ret = stripOk('function f() {\n  return <\n    T\n  >() => 1;\n}');
    expect(new Function(`${ret}; return f()();`)()).toBe(1);

    const thr = stripOk('function f() { throw <\nT>() => 1; }');
    expect(thr).toContain('throw (');

    const arr = stripOk('const f = (x: number):\nstring => "ok";');
    expect(new Function(`${arr}; return f(1);`)()).toBe('ok');

    const asy = stripOk('const f = async <\nT>(x: T) => x;');
    expect(asy).toMatch(/async \(/);

    const asi = stripOk('const x = 1\ninterface A {}\n[2].forEach(f)');
    expect(asi).toContain('\n;');
  });

  it('parses keywords and modifiers by syntactic position (catch, export, readonly/override, for-await, ternary)', () => {
    expect(stripOk('p.catch(err => err as Error);')).not.toContain('as Error');
    expect(stripOk('p.catch(x as any);')).not.toContain('as any');
    expect(stripOk('p.catch(a ? b : c);')).toBe('p.catch(a ? b : c);');
    expect(stripOk('p.catch(fn<string>(1));')).toBe('p.catch(fn        (1));');
    expect(stripOk('obj.export = 1;')).toBe('obj.export = 1;');

    const rf = stripOk(
      'function f(readonly: boolean, override: string) { return [readonly, override]; }',
    );
    expect(new Function(`${rf}; return f(true, "x");`)()).toEqual([true, 'x']);

    const ov = stripTypeScriptTypes(
      'class C { v: any; constructor(override: number) { this.v = override; } } return new C(9).v;',
      {
        mode: 'transform',
      },
    );
    expect(new Function(ov)()).toBe(9);

    expect(() => stripTypeScriptTypes('function f(public x: number) {}')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' }),
    );

    expect(stripOk('foo(a ? b : c)\n{ bar(); }')).toBe('foo(a ? b : c)\n{ bar(); }');
    expect(stripOk('async function f() { for await (const x of y as any) {} }')).not.toContain(
      'as any',
    );
    expect(stripOk('const r = cond ? (x) : y => y;')).toBe('const r = cond ? (x) : y => y;');
    expect(stripOk('const r = cond ? (x): string => f() : g;')).toBe(
      'const r = cond ? (x)         => f() : g;',
    );
  });

  it('handles heritage/declare braces, anon extends, instantiation, generics, arrow fn-type returns, ASI fields, using, import type from/with', () => {
    expect(stripOk('interface A extends Pick<{ x: 1 }, "x"> { y: 2 }').trim()).toBe('');
    expect(stripOk('declare const x: { a: number } | null;').trim()).toBe('');
    expect(stripOk('declare class C<T extends { a: 1 }> { x: T }').trim()).toBe('');
    expect(stripOk('class C implements Pick<{ a: 1 }, "a"> { a = 1 as const; }')).not.toContain(
      'implements',
    );
    expect(stripOk('export default class extends Base<string> {}')).toBe(
      'export default class extends Base         {}',
    );
    expect(
      stripOk('const g = f<string>; const m = new Map<string, number>; a?.<string>(1);'),
    ).not.toContain('<');
    expect(stripOk('const o = { f<T>(x: T): T { return x; } };')).not.toContain(': T');

    const afn = stripOk('const f = (x: number): ((y: number) => number) => (y) => x + y;');
    expect(new Function(`${afn}; return f(2)(3);`)()).toBe(5);

    expect(stripOk('const x = y as Map<string, number>, z: number = 1;')).not.toContain('number');

    const cls = stripOk(
      'class C {\n  x = 1\n  private y: number = 2\n  readonly\n  z: number = 3\n}',
    );
    expect(
      new Function(`${cls}; const c = new C(); return [c.x, c.y, "readonly" in c, c.z];`)(),
    ).toEqual([1, 2, true, 3]);

    const cls2 = stripOk('class C {\n  set: number\n  foo() { return 1; }\n}');
    expect(new Function(`${cls2}; return new C().foo();`)()).toBe(1);

    expect(stripOk('using x: Disposable = getRes(); await using y: D = getRes();')).not.toMatch(
      /Disposable|: D/,
    );
    expect(stripOk("import type from from './x';").trim()).toBe('');
    expect(stripOk("import type from './x';")).toBe("import type from './x';");
    expect(stripOk("import type { A } from './x' with { type: 'json' };").trim()).toBe('');
  });

  it('disambiguates regex vs division and handles CRLF continuations, unicode whitespace/escapes, and number grammar', () => {
    expect(stripOk("if (x) /a'b/.test(y);")).toBe("if (x) /a'b/.test(y);");
    const div = stripOk("const a = function(){} / 2 + 'x'; const y: number = 3; /z/");
    expect(div).not.toContain(': number');

    expect(stripOk('const s = "a\\\r\nb";')).toBe('const s = "a\\\r\nb";');
    expect(() => stripTypeScriptTypes('const r = /a\\\nb/;')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' }),
    );

    expect(stripOk('const x:\u00a0number = 1; // hi\u2028const y: string = "a";')).not.toMatch(
      /number|string/,
    );
    const esc = stripOk('const \\u0061: number = 4;');
    expect(new Function(`${esc}; return a;`)()).toBe(4);

    const nums = stripOk('const out = [0x1e+5, 1..toString(), 0b10_10n];');
    expect(new Function(`${nums}; return out;`)()).toEqual([35, '1', 10n]);
    expect(() => stripTypeScriptTypes('const x = 1foo;')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' }),
    );
  });

  it('accepts type-only namespaces, unbound exports, decorators/accessor, and rejects prefix assertions in strip mode', () => {
    expect(stripOk('namespace N { export interface I { x: number } }').trim()).toBe('');
    expect(stripOk('namespace A.B { export type T = 1; }').trim()).toBe('');
    expect(() => stripTypeScriptTypes('namespace N { export const x = 1; }')).toThrowError(
      expect.objectContaining({ code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' }),
    );
    expect(() => stripTypeScriptTypes('const x = <number>y;')).toThrowError(
      expect.objectContaining({ code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' }),
    );

    expect(stripTypeScriptTypes('export { a, type B };')).toBe('export { a,        };');
    const dec = stripTypeScriptTypes('@dec(1 as any) class C { @m accessor x: number = 1; }');
    expect(dec).toContain('@dec(1');
    expect(dec).toContain('accessor x');
    expect(dec).not.toMatch(/as any|: number/);
  });

  it('lowers transform-mode enum expressions, namespaces, derived param props, export/import equals, prefix asserts, and accurate sourcemaps', () => {
    const run = (src: string) => new Function(stripTypeScriptTypes(src, { mode: 'transform' }))();

    expect(
      run(
        'enum E { A = 1 << 2, B, C = A | 8, D = "a" + "b", F = [10].map(A => A + 1)[0] } return [E.A, E.B, E.C, E.D, E.F, E[4], E.ab];',
      ),
    ).toEqual([4, 5, 12, 'ab', 11, 'A', undefined]);

    expect(
      run(
        'namespace N { export let v: number = 1; export function inc() { v++; return v; } } N.v = 10; return [N.inc(), N.v];',
      ),
    ).toEqual([11, 11]);

    expect(() =>
      stripTypeScriptTypes('namespace N { const f = () => { export const x = 1; }; }', {
        mode: 'transform',
      }),
    ).toThrowError(expect.objectContaining({ code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' }));

    expect(() => stripTypeScriptTypes('export default @dec 1;')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' }),
    );

    const nsJs = stripTypeScriptTypes('namespace N { export const x: number = 1; }', {
      mode: 'transform',
    });
    assertModule(nsJs);
    expect(nsJs).not.toMatch(/\{[^}]*export const/);

    expect(
      run(
        'namespace A.B { export const x: number = 2; export enum K { Z = 9 } export function f(y: number) { return x + y + K.Z; } } return A.B.f(1);',
      ),
    ).toBe(12);

    expect(
      run(
        'class B { v: any; constructor(v: any) { this.v = v; } } class D extends B { constructor(public x: number) { const y = x + 1; super(y); } } const d = new D(4); return [d.x, d.v];',
      ),
    ).toEqual([4, 5]);

    expect(stripTypeScriptTypes('export = 42;', { mode: 'transform' })).toContain(
      'module.exports = 42;',
    );
    const ie = stripTypeScriptTypes('export import x = ns.y;', { mode: 'transform' });
    assertModule(ie);
    expect(ie).toContain('export const x = ns.y;');
    expect(run('const y = 7; const x = <number>y; return x;')).toBe(7);

    const src =
      'const a: number = 1;\nnamespace M { export const b: number = 2; }\nconst c: number = 3;';
    const smOut = stripTypeScriptTypes(src, { mode: 'transform', sourceMap: true });
    const match = smOut.match(/sourceMappingURL=data:application\/json;base64,(.+)$/);
    expect(match).not.toBeNull();
    const payload = JSON.parse(Buffer.from(match![1], 'base64').toString('utf8'));
    expect(payload.sources).toEqual(['']);
    const sm = new SourceMap(payload);
    const cLine = smOut.split('\n').findIndex((line) => line.includes('const c'));
    expect(sm.findEntry(cLine, 0).originalLine).toBe(2);
  });

  it('bounds backtracking and depth, validates escapes/regex/unary-**, and handles merged/ambient/prefix/enum edge cases', () => {
    // Nested arrow-vs-paren and function-type lookaheads complete quickly.
    const nestedAssign = `${'(a='.repeat(30)}1${')'.repeat(30)};`;
    expect(stripTypeScriptTypes(nestedAssign)).toBe(nestedAssign);
    expect(
      stripTypeScriptTypes(`type X = ${'((x:'.repeat(30)}number${')=>void)'.repeat(30)};`).trim(),
    ).toBe('');
    expect(stripTypeScriptTypes(`${'(a = () => '.repeat(30)}1${')'.repeat(30)};`)).toContain('=>');
    expect(() =>
      stripTypeScriptTypes(`${'namespace N {'.repeat(1000)}${'}'.repeat(1000)}`),
    ).toThrowError(expect.objectContaining({ code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' }));

    for (const bad of [
      'enum E { A = "\\u{12" }',
      'enum E { "\\u{FFFFFF}" = 1 }',
      'const x = "\\xZZ";',
      'const x = `\\u{FFFFFF}`;',
      'const x = -2 ** 2;',
      'const x = typeof y ** 2;',
      '/a/xyz;',
      '/a/gg;',
      'abstract class C { abstract foo() {} }',
      'export { type "a" as "b" } from "m";',
      'declare function f(): void {}',
      'declare class C { m() {} }',
    ]) {
      expect(() => stripTypeScriptTypes(bad, { mode: 'transform' }), bad).toThrowError(
        expect.objectContaining({ code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' }),
      );
    }
    expect(stripTypeScriptTypes('tag`\\u{FFFFFF}`;')).toBe('tag`\\u{FFFFFF}`;');
    expect(stripTypeScriptTypes('2 ** -2; (-2) ** 2; ++y ** 2;')).toBe(
      '2 ** -2; (-2) ** 2; ++y ** 2;',
    );
    expect(stripTypeScriptTypes('const f = async => async + 1;')).toBe(
      'const f = async => async + 1;',
    );

    const asSemi = stripTypeScriptTypes('const x = 1 as any\n(function(){})();\nreturn x;');
    expect(asSemi).toContain(';');
    expect(new Function(asSemi)()).toBe(1);

    const run = (src: string) => new Function(stripTypeScriptTypes(src, { mode: 'transform' }))();
    expect(run('enum E { A = "hi", B = `${A}c` } return E.B;')).toBe('hic');
    expect(run('enum E { A = 7, B = /A/.test("A") ? A : 0 } return E.B;')).toBe(7);
    expect(run('const fn = (o: any) => o.A; enum E { A = 5, B = fn({ A }) } return E.B;')).toBe(5);
    expect(
      run(
        'const fn = (v: any) => v === true ? 42 : 0; enum E { "true" = 1, B = fn(true) } return E.B;',
      ),
    ).toBe(42);
    expect(run('const fn = (v: any) => v + 10; enum E { E = 1, B = fn(E) } return E.B;')).toBe(11);
    expect(run('enum E { A = 1 } enum E { B = A + 5 } return [E.A, E.B];')).toEqual([1, 6]);
    expect(run('enum E { public = 2 } enum E { B = public + 3 } return E.B;')).toBe(5);

    expect(run('const x = 3; function f(){return<number>x;} return f();')).toBe(3);
    expect(run('const y = 3; return typeof<number>y;')).toBe('number');
    expect(
      run(
        'const k = "m", y = 1; class C { x = y as any\n[k]() { return 7; } } return new C().m();',
      ),
    ).toBe(7);

    expect(
      run('class C {}\nconst z = 1\nnamespace C { export const x = 2; }\nreturn C.x + z;'),
    ).toBe(3);
    for (const mod of [
      'export class C {} export namespace C { export const x = 1; }',
      'export enum E { A } export enum E { B = 1 }',
      'export namespace A { export const x = 1; } export namespace A { export const y = 2; }',
    ]) {
      assertModule(stripTypeScriptTypes(mod, { mode: 'transform' }));
    }

    expect(() =>
      stripTypeScriptTypes('declare module Foo { export const x: number; }'),
    ).toThrowError(expect.objectContaining({ code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' }));
    expect(
      run(
        'class B {} class D extends B { constructor(public x: number) { { const x = 2; super(); } } } return new D(7).x;',
      ),
    ).toBe(7);
    expect(
      run(
        'class B {} class D extends B { constructor(public x: number) {super();} } return new D(9).x;',
      ),
    ).toBe(9);
    expect(run('class C { "constructor"(public x: number) {} } return new C(8).x;')).toBe(8);
  });
});
