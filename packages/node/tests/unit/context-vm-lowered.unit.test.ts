import { describe, expect, it } from 'vitest';
import { compileNativeAwait } from '../../src/context-native-await';
import { createScriptMaps } from '../../src/context-stack';

describe('compileNativeAwait eval, directive, and post-edit edge handling', () => {
  it('leaves non-reference eval identifiers intact and parses sloppy scripts', () => {
    expect(compileNativeAwait('class C { eval() { return 1; } }', '__h').source).toBe(
      'class C { eval() { return 1; } }',
    );
    expect(compileNativeAwait('class C { eval = 1 }', '__h').source).toBe('class C { eval = 1 }');
    expect(compileNativeAwait('eval: while (false) break eval;', '__h').source).toBe(
      'eval: while (false) break eval;',
    );
    expect(
      compileNativeAwait('import { eval as ev } from "./x"; export { ev as eval };', '__h', {
        module: 1,
      }).source,
    ).toBe('__h.m(1);import { eval as ev } from "./x"; export { ev as eval };');
    expect(compileNativeAwait('var implements = 1; eval("1");', '__h').source).toBe(
      'var implements = 1; eval(__h(eval,"1"));',
    );
    expect(compileNativeAwait('with (o) { eval("1"); }', '__h').source).toBe(
      'with (o) { eval(__h(eval,"1")); }',
    );
    expect(compileNativeAwait('({ eval })', '__h').source).toBe('({ eval: __h.indirect })');
    expect(compileNativeAwait('eval(eval)', '__h').source).toBe('eval(__h(eval,__h.indirect))');
    expect(compileNativeAwait('arr[eval("0")] = 1;', '__h').source).toBe(
      'arr[eval(__h(eval,"0"))] = 1;',
    );
    expect(() => compileNativeAwait('function eval(){}', '__h')).toThrow(/Shadowed eval/);
    expect(() => compileNativeAwait('function f(eval){}', '__h')).toThrow(/Shadowed eval/);
  });

  it('inserts missing semicolon after directives and handles __async comments/props and anon default', () => {
    const res = compileNativeAwait('"use strict"\n// __async\nasync function bar() {}', '__rt');
    expect(res.source.startsWith('"use strict";void __rt.a(bar);\n')).toBe(true);

    const propRes = compileNativeAwait('var o = { __async: 1 }; async function h() {}', '__rt');
    expect(propRes.source).toContain('void __rt.a(h);');

    const anonRes = compileNativeAwait('export default async function () {}', '__rt', {
      module: 2,
    });
    expect(anonRes.source).toContain('void __rt.a(__rt_d,"default",true);');
    expect(anonRes.source).toContain('function __rt_d');
  });

  it('adjusts stack columns and lines for post-compile rewrites', () => {
    const maps = createScriptMaps(4096);
    const before =
      "import x from 'a' with {\n  type: 'json'\n}; throw 1;\nimport.meta.url; boom();";
    maps.register('m.mjs', { lineOffset: 0 });
    const start1 = before.indexOf("'a'");
    const end1 = before.indexOf('};') + 1;
    const start2 = before.indexOf('import.meta');
    const edits = [
      { start: start1, end: end1, text: '"/@/1"' },
      { start: start2, end: start2 + 11, text: '__b.meta("file:///m.mjs")' },
    ];
    maps.adjust('m.mjs', before, edits);
    // final line 1: import x from "/@/1"; throw 1;  -> throw at col 23 (1-based)
    expect(maps.locate('m.mjs', 1, 23)).toEqual({ line: 3, column: 4 });
    // final line 2: __b.meta("file:///m.mjs").url; boom(); -> boom at col 32 (1-based)
    expect(maps.locate('m.mjs', 2, 32)).toEqual({ line: 4, column: 18 });
  });
});
