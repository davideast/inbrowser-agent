import { describe, expect, it } from 'vitest';
import { buildPostEdits, createScriptMaps, formatStack } from '../../src/context-stack';

describe('createScriptMaps', () => {
  it('treats a script without edits as its own source behind the wrapper', () => {
    const scripts = createScriptMaps(1 << 20);
    scripts.register('guest:/plain.js', { lineOffset: 2 });
    expect(scripts.locate('guest:/plain.js', 9, 7)).toEqual({ line: 7, column: 7 });
  });

  it('maps positions across wrapper offset, compiler edits, and post-compile edits', () => {
    const scripts = createScriptMaps(1 << 20);
    const edits = buildPostEdits('first();\nsecond();', [
      { start: 0, end: 0, text: 'prologue();' },
      { start: 9, end: 9, text: 'pad' },
    ]);
    scripts.register('http://x/m.mjs', { lineOffset: 1, edits });
    // Line 2 is generated line 0 (behind 1-line wrapper).
    expect(scripts.locate('http://x/m.mjs', 2, 1)).toEqual({ line: 1, column: 1 });
    expect(scripts.locate('http://x/m.mjs', 2, 5)).toEqual({ line: 1, column: 1 });
    expect(scripts.locate('http://x/m.mjs', 2, 12)).toEqual({ line: 1, column: 1 });
    expect(scripts.locate('http://x/m.mjs', 3, 4)).toEqual({ line: 2, column: 1 });
    expect(scripts.locate('http://x/m.mjs', 3, 8)).toEqual({ line: 2, column: 5 });

    const compiled = 'prologue();first();\npadsecond();';
    scripts.adjust('http://x/m.mjs', compiled, [{ start: 0, end: 0, text: '/*h*/' }]);
    expect(scripts.locate('http://x/m.mjs', 2, 17)).toEqual({ line: 1, column: 1 });
    expect(scripts.locate('http://x/m.mjs', 3, 8)).toEqual({ line: 2, column: 5 });
  });

  it('handles LF, CRLF, bare CR, LS, and PS line breaks in edits', () => {
    for (const sep of ['\n', '\r\n', '\r', '\u2028', '\u2029']) {
      const before = `aa${sep}bb${sep}cc`;
      const edits = buildPostEdits(before, [{ start: 0, end: 2, text: `x${sep}y` }]);
      const scripts = createScriptMaps(1 << 20);
      scripts.register('guest:/lb.js', { lineOffset: 0, edits });
      expect(scripts.locate('guest:/lb.js', 3, 2)).toEqual({ line: 2, column: 2 });
      expect(scripts.locate('guest:/lb.js', 4, 1)).toEqual({ line: 3, column: 1 });
    }
  });

  it('does not register a script that would exceed the bound and leaves it unmapped', () => {
    const edits = buildPostEdits('abcd', [{ start: 0, end: 1, text: 'xy' }]);
    const scripts = createScriptMaps('guest:/a.js'.length + 10);
    scripts.register('guest:/a.js', { lineOffset: 0, edits });
    expect(scripts.locate('guest:/a.js', 1, 1)).toBeUndefined();
    // A script without edits costs only its name and still fits.
    scripts.register('guest:/b.js', { lineOffset: 0 });
    expect(scripts.locate('guest:/b.js', 4, 2)).toEqual({ line: 4, column: 2 });
    // The bound is on what is retained: re-registering a name replaces its cost.
    scripts.register('guest:/b.js', { lineOffset: 1 });
    expect(scripts.locate('guest:/b.js', 4, 2)).toEqual({ line: 3, column: 2 });
    expect(scripts.locate('guest:/unknown.js', 1, 1)).toBeUndefined();
  });

  it('builds and queries 10k edits on a 2 MiB single-line input in linear time', () => {
    const before = 'x'.repeat(2 * 1024 * 1024);
    const raw = Array.from({ length: 10_000 }, (_, i) => ({
      start: i * 200,
      end: i * 200 + 2,
      text: 'abcd',
    }));
    const t0 = performance.now();
    const edits = buildPostEdits(before, raw);
    const scripts = createScriptMaps(16 * 1024 * 1024);
    scripts.register('guest:/min.js', { lineOffset: 0, edits });
    // Each edit adds 2 columns; verify start, middle, inside-edit, and tail lookups.
    expect(scripts.locate('guest:/min.js', 1, 1)).toEqual({ line: 1, column: 1 });
    expect(scripts.locate('guest:/min.js', 1, 3)).toEqual({ line: 1, column: 1 });
    expect(scripts.locate('guest:/min.js', 1, 5)).toEqual({ line: 1, column: 3 });
    expect(scripts.locate('guest:/min.js', 1, 5000 * 200 + 5000 * 2 + 10)).toEqual({
      line: 1,
      column: 5000 * 200 + 8,
    });
    expect(scripts.locate('guest:/min.js', 1, 2_000_000 + 20_000 + 1)).toEqual({
      line: 1,
      column: 2_000_001,
    });
    // Adjacent deletion + insertion sharing the same generated (line, col).
    const adj = buildPostEdits('abcdef', [
      { start: 1, end: 3, text: '' },
      { start: 3, end: 3, text: 'XYZ' },
    ]);
    scripts.register('guest:/adj.js', { lineOffset: 0, edits: adj });
    expect(scripts.locate('guest:/adj.js', 1, 1)).toEqual({ line: 1, column: 1 });
    expect(scripts.locate('guest:/adj.js', 1, 2)).toEqual({ line: 1, column: 4 });
    expect(scripts.locate('guest:/adj.js', 1, 5)).toEqual({ line: 1, column: 4 });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1000);
  });
});

describe('formatStack', () => {
  const site = (
    text: string,
    name: string | undefined,
    line: number | null,
    column: number | null,
  ) => ({
    toString: () => text,
    getScriptNameOrSourceURL: () => name,
    getLineNumber: () => line,
    getColumnNumber: () => column,
  });
  const locate = (name: string, line: number) =>
    name === 'guest:/a.js'
      ? line === 7
        ? ('generated' as const)
        : { line: line - 20, column: 9 }
      : undefined;

  it('rewrites registered frames, drops compiler frames and keeps every other frame', () => {
    const error = new TypeError('failed');
    expect(
      formatStack(
        error,
        [
          site('eval (guest:/a.js:27:11)', 'guest:/a.js', 27, 11),
          site('Generator.next (<anonymous>)', undefined, null, null),
          site('fulfilled (guest:/a.js:7:24)', 'guest:/a.js', 7, 24),
          site('other (guest:/b.js:3:1)', 'guest:/b.js', 3, 1),
          site('guest:/a.js:30:5', 'guest:/a.js', 30, 5),
        ],
        locate,
      ),
    ).toBe(
      [
        'TypeError: failed',
        '    at eval (guest:/a.js:7:9)',
        '    at Generator.next (<anonymous>)',
        '    at other (guest:/b.js:3:1)',
        '    at guest:/a.js:10:9',
      ].join('\n'),
    );
  });

  it('formats the header as the engine does for objects that are not errors', () => {
    expect(formatStack({}, [], locate)).toBe('Error');
    expect(formatStack({ name: 'Custom', message: 'text' }, [], locate)).toBe('Custom: text');
    const hostile = {
      get name(): string {
        throw new Error('no name');
      },
    };
    expect(formatStack(hostile, [], locate)).toBe('<error>');
  });
});
