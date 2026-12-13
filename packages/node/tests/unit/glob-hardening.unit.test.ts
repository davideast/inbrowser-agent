import { describe, expect, it } from 'vitest';
import { Matcher, braceExpand, compileSegment } from '../../src/glob-match';

describe('glob-match hardening', () => {
  it('handles zero step and caps runaway expansion/optimization', () => {
    expect(braceExpand('{1..5..0}')).toEqual(['1', '2', '3', '4', '5']);
    expect(braceExpand('{5..3..-0}')).toEqual(['5', '4', '3']);
    expect(braceExpand('{a..c..0}')).toEqual(['a', 'b', 'c']);
    expect(() => braceExpand('{1..1000000}')).toThrow(RangeError);
    expect(() => braceExpand('{a,b}'.repeat(20))).toThrow(RangeError);
  });

  it('matches explicit leading dots in extglobs and single-char brackets but not classes or ./.. via wildcard', () => {
    expect(new Matcher('@(.foo|bar)').match('.foo')).toBe(true);
    expect(new Matcher('@(.foo|bar)').match('.bar')).toBe(false);
    expect(compileSegment('[.]foo')).toBe('.foo');
    expect(new Matcher('[.]foo').match('.foo')).toBe(true);
    expect(new Matcher('?(.)foo').match('.foo')).toBe(true);
    expect(new Matcher('?(.)foo').match('foo')).toBe(true);
    expect(new Matcher('@(.)').match('.')).toBe(true);
    expect(new Matcher('@(.env|.env.*)').match('.env.local')).toBe(true);
    // Multi-char class at start is still dot-guarded per minimatch.
    expect(new Matcher('[.a]bc').match('.bc')).toBe(false);
    expect(new Matcher('[.a]bc').match('abc')).toBe(true);
    // .* does not match . or .., but .?(a) can match ..
    expect(new Matcher('.*').match('.')).toBe(false);
    expect(new Matcher('.*').match('..')).toBe(false);
    expect(new Matcher('.*').match('.a')).toBe(true);
    expect(new Matcher('@(.*)').match('.')).toBe(false);
    expect(new Matcher('.?(a)').match('.')).toBe(true);
  });

  it('ignores inherited Object.prototype names in POSIX classes and rejects reversed ranges even negated', () => {
    const proto = new Matcher('[[:toString:]]');
    expect(proto.match('x')).toBe(false);
    expect(proto.match('t]')).toBe(true);
    expect(new Matcher('[[:__proto__:]]').match('x')).toBe(false);

    expect(new Matcher('[!b-a]').match('x')).toBe(false);
    expect(new Matcher('[!b-a]').match('')).toBe(false);
    expect(new Matcher('[b-a]').match('a')).toBe(false);
    expect(new Matcher('[b-a]foo').match('foo')).toBe(false);
    expect(new Matcher('[b-ac]').match('c')).toBe(true);
    expect(new Matcher('[!b-ac]').match('x')).toBe(true);
    expect(new Matcher('[!b-ac]').match('c')).toBe(false);
    expect(new Matcher('@([b-a]|ok)').match('ok')).toBe(true);
  });

  it('threads negation tails for nested !, bracket-aware extglob scanning, and empty *(a)', () => {
    const nested = new Matcher('@(!(a)|c)d');
    expect(nested.match('ad')).toBe(false);
    expect(nested.match('bd')).toBe(true);
    expect(nested.match('cd')).toBe(true);
    expect(nested.match('d')).toBe(true);
    expect(nested.match('.d')).toBe(false);

    expect(new Matcher('!(foo)*').match('foo')).toBe(true);
    expect(new Matcher('!(foo)*').match('bar')).toBe(true);
    expect(new Matcher('!(foo)*').match('.foo')).toBe(false);
    expect(new Matcher('!(a|b).js').match('.js')).toBe(false);
    expect(new Matcher('!(!(.a))').match('.a')).toBe(true);

    expect(new Matcher('@([)])').match(')')).toBe(true);
    expect(new Matcher('@([|]|a)').match('|')).toBe(true);
    expect(new Matcher('@((a|b))').match('b)')).toBe(true);
    expect(new Matcher('@(@(a)').match('@(@(a)')).toBe(true);

    expect(new Matcher('*(a)').match('')).toBe(true);
    expect(new Matcher('*(a)/b').match('a/b')).toBe(true);
  });

  it('memoizes globstar matching to avoid backtracking hangs', () => {
    const m = new Matcher('**/a'.repeat(12) + '/end');
    const p = 'a/'.repeat(30) + 'nope';
    expect(m.match(p)).toBe(false);
  });
});
