import { describe, expect, it } from 'vitest';
import { markLowered } from '../../src/context-lowered';
import { prepareContextSource } from '../../src/context-source';
import { createScriptMaps } from '../../src/context-stack';

describe('prepareContextSource and markLowered edge handling', () => {
  it('leaves non-reference eval identifiers intact and parses sloppy scripts', () => {
    expect(prepareContextSource('class C { eval() { return 1; } }', '__h')).toBe(
      'class C { eval() { return 1; } }',
    );
    expect(prepareContextSource('class C { eval = 1 }', '__h')).toBe('class C { eval = 1 }');
    expect(prepareContextSource('eval: while (false) break eval;', '__h')).toBe(
      'eval: while (false) break eval;',
    );
    expect(
      prepareContextSource('import { eval as ev } from "./x"; export { ev as eval };', '__h', true),
    ).toBe('import { eval as ev } from "./x"; export { ev as eval };');
    expect(prepareContextSource('var implements = 1; eval("1");', '__h')).toBe(
      'var implements = 1; eval(__h(eval,"1"));',
    );
    expect(prepareContextSource('with (o) { eval("1"); }', '__h')).toBe(
      'with (o) { eval(__h(eval,"1")); }',
    );
    expect(prepareContextSource('({ eval })', '__h')).toBe('({ eval: __h.indirect })');
    expect(prepareContextSource('eval(eval)', '__h')).toBe('eval(__h(eval,__h.indirect))');
    expect(prepareContextSource('arr[eval("0")] = 1;', '__h')).toBe(
      'arr[eval(__h(eval,"0"))] = 1;',
    );
    expect(() => prepareContextSource('function eval(){}', '__h')).toThrow(/Shadowed eval/);
    expect(() => prepareContextSource('function f(eval){}', '__h')).toThrow(/Shadowed eval/);
  });

  it('inserts missing semicolon after directives and ignores __async comments/props/locals', () => {
    const helper =
      'var __async = (__this, __arguments, generator) => {\n  return generator.apply(__this, __arguments);\n};\n';
    const out =
      '"use strict"\n' +
      helper +
      'function bar() {\n  return __async(this, null, function* () {});\n}\n';
    const res = markLowered(out, '// __async\nasync function bar() {}', '__rt', false);
    expect(res.source.startsWith('"use strict";__rt.a(bar);\n')).toBe(true);

    const propRes = markLowered(
      helper +
        'var o = { __async: 1 };\nfunction h() {\n  return __async(this, null, function* () {});\n}\n',
      'var o = { __async: 1 }; async function h() {}',
      '__rt',
      false,
    );
    expect(propRes.source).toContain('__rt.a(h);');

    const anonOut =
      helper + 'export default function() {\n  return __async(this, null, function* () {});\n}\n';
    const anonRes = markLowered(anonOut, 'export default async function () {}', '__rt', true);
    expect(anonRes.source).toContain('__rt.a(__rt_d, "default", true);');
    expect(anonRes.source).toContain('export default function __rt_d()');
  });

  it('adjusts stack columns and lines for post-compile rewrites', () => {
    const maps = createScriptMaps(4096);
    const before =
      "import x from 'a' with {\n  type: 'json'\n}; throw 1;\nimport.meta.url; boom();";
    maps.register('m.mjs', before, { lineOffset: 0, firstLineShift: 0 });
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
