import { describe, expect, it } from 'vitest';
import { HeadInjector, ScriptInjector, bindPreviewSocketSource } from '../../src/preview-inject';

const SCRIPT = '<script src="/preview-socket.js"></script>';
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (parts: Uint8Array[]) =>
  parts.map((part) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(part)).join('');

describe('HeadInjector', () => {
  it('injects directly after the head start tag', () => {
    const injector = new HeadInjector(SCRIPT);
    expect(text(injector.write(bytes('<!doctype html><html><head><title>x</title>')))).toBe(
      '<!doctype html><html><head>' + SCRIPT + '<title>x</title>',
    );
    expect(text(injector.end())).toBe('');
  });

  it('accepts attributes and any letter case on the head tag', () => {
    const injector = new HeadInjector(SCRIPT);
    expect(text(injector.write(bytes('<HTML><HEAD data-a="1">rest')))).toBe(
      '<HTML><HEAD data-a="1">' + SCRIPT + 'rest',
    );
  });

  it('holds an undecided prefix across writes until the head tag completes', () => {
    const injector = new HeadInjector(SCRIPT);
    expect(injector.write(bytes('<!doctype html>\n<html lang="en">\n<he'))).toEqual([]);
    expect(injector.held).toBe(36);
    expect(text(injector.write(bytes('ad><meta charset="utf-8">')))).toBe(
      '<!doctype html>\n<html lang="en">\n<head>' + SCRIPT + '<meta charset="utf-8">',
    );
    expect(injector.held).toBe(0);
  });

  it('skips comments, including ones containing ">", before the head tag', () => {
    const injector = new HeadInjector(SCRIPT);
    expect(injector.write(bytes('<!-- a > b '))).toEqual([]);
    expect(text(injector.write(bytes('--><html><head>x')))).toBe(
      '<!-- a > b --><html><head>' + SCRIPT + 'x',
    );
  });

  it('falls back to after the doctype as soon as body content rules a head tag out', () => {
    const injector = new HeadInjector(SCRIPT);
    expect(text(injector.write(bytes('<!doctype html><p>one</p>')))).toBe(
      '<!doctype html>' + SCRIPT + '<p>one</p>',
    );
  });

  it('falls back to the start when there is neither a doctype nor a head tag', () => {
    const injector = new HeadInjector(SCRIPT);
    expect(text(injector.write(bytes('<p>hello')))).toBe(SCRIPT + '<p>hello');
    const header = new HeadInjector(SCRIPT);
    expect(header.write(bytes('<hea'))).toEqual([]);
    expect(text(header.write(bytes('der>x</header>')))).toBe(SCRIPT + '<header>x</header>');
    const plain = new HeadInjector(SCRIPT);
    expect(text(plain.write(bytes('just text')))).toBe(SCRIPT + 'just text');
  });

  it('does not use an unanchored head past body content, comments, or inline script', () => {
    expect(text(new HeadInjector(SCRIPT).write(bytes('<p>early</p><head>late')))).toBe(
      SCRIPT + '<p>early</p><head>late',
    );
    expect(
      text(new HeadInjector(SCRIPT).write(bytes('<!doctype html><!-- <head> --><html><head>x'))),
    ).toBe('<!doctype html><!-- <head> --><html><head>' + SCRIPT + 'x');
    expect(
      text(
        new HeadInjector(SCRIPT).write(
          bytes('<!doctype html><script>const t="<head>";</script><body>'),
        ),
      ),
    ).toBe('<!doctype html>' + SCRIPT + '<script>const t="<head>";</script><body>');
    expect(text(new HeadInjector(SCRIPT).write(bytes('<!--><html><head>x')))).toBe(
      '<!--><html><head>' + SCRIPT + 'x',
    );
    expect(
      text(new HeadInjector(SCRIPT).write(bytes('<!doctype html><base href="http://x/"><head>'))),
    ).toBe('<!doctype html>' + SCRIPT + '<base href="http://x/"><head>');
    expect(text(new HeadInjector(SCRIPT).write(bytes('<html data-x=">"><head>y')))).toBe(
      '<html data-x=">"><head>' + SCRIPT + 'y',
    );
  });

  it('buffers a partial UTF-8 BOM until disambiguated', () => {
    const injector = new HeadInjector(SCRIPT);
    expect(injector.write(new Uint8Array([0xef, 0xbb]))).toEqual([]);
    const out = injector.write(new Uint8Array([0xbf, ...bytes('<head>z')]));
    expect(Array.from(out[0].subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(out[0].subarray(3))).toBe('<head>' + SCRIPT + 'z');
  });

  it('flushes an undecided prefix at the end of the stream', () => {
    const injector = new HeadInjector(SCRIPT);
    expect(injector.write(bytes('<!doctype html>'))).toEqual([]);
    expect(text(injector.end())).toBe('<!doctype html>' + SCRIPT);
    const empty = new HeadInjector(SCRIPT);
    expect(text(empty.end())).toBe(SCRIPT);
  });

  it('stops holding at its bound and falls back', () => {
    const injector = new HeadInjector(SCRIPT, 1024);
    expect(injector.write(bytes(' '.repeat(1000)))).toEqual([]);
    expect(injector.held).toBe(1000);
    expect(text(injector.write(bytes(' '.repeat(100))))).toBe(SCRIPT + ' '.repeat(1100));
    expect(injector.held).toBe(0);
  });

  it('passes later writes through untouched once decided', () => {
    const injector = new HeadInjector(SCRIPT);
    injector.write(bytes('<head>'));
    const later = bytes('<head>again');
    const output = injector.write(later);
    expect(output).toHaveLength(1);
    expect(output[0]).toBe(later);
    expect(injector.end()).toEqual([]);
  });

  it('preserves non-ASCII bytes exactly, including a split multi-byte character', () => {
    const injector = new HeadInjector(SCRIPT);
    const document = bytes('<html><head><title>é漢字</title>');
    const split = document.length - 12;
    const output = [
      ...injector.write(document.subarray(0, split)),
      ...injector.write(document.subarray(split)),
    ];
    const joined = new Uint8Array(output.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of output) {
      joined.set(part, offset);
      offset += part.length;
    }
    expect(new TextDecoder().decode(joined)).toBe('<html><head>' + SCRIPT + '<title>é漢字</title>');
  });

  it('keeps a UTF-8 byte order mark in front of a start-of-document fallback', () => {
    const injector = new HeadInjector(SCRIPT);
    const output = injector.write(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('<p>x')]));
    expect(Array.from(output[0].subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(text(output).replace('﻿', '')).toBe(SCRIPT + '<p>x');
  });
});

describe('ScriptInjector and bindPreviewSocketSource', () => {
  const PRELUDE = ';/*shim*/\n';
  const run = (
    input: string | Uint8Array,
    opts?: { skipDirectives?: boolean; holdBytes?: number },
    chunkSize?: number,
  ) => {
    const injector = new ScriptInjector(PRELUDE, opts);
    const raw = typeof input === 'string' ? bytes(input) : input;
    const out: Uint8Array[] = [];
    if (chunkSize) {
      for (let i = 0; i < raw.length; i += chunkSize) {
        out.push(...injector.write(raw.subarray(i, i + chunkSize)));
      }
    } else {
      out.push(...injector.write(raw));
    }
    out.push(...injector.end());
    const joined = new Uint8Array(out.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of out) {
      joined.set(p, off);
      off += p.length;
    }
    return joined;
  };
  const decode = (buf: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf);

  it('prepends before ordinary code and empty scripts', () => {
    expect(decode(run('const x = 1;'))).toBe(PRELUDE + 'const x = 1;');
    expect(decode(run(''))).toBe(PRELUDE);
  });

  it('preserves UTF-8 BOM, hashbang, comments, and directive prologues across 1-byte chunks', () => {
    const cases: Array<[string, string]> = [
      ['"use strict";\nconst x = 1;', `"use strict";${PRELUDE}\nconst x = 1;`],
      ["'use strict'\nconst x = 1;", `'use strict'\n${PRELUDE}const x = 1;`],
      [
        '/* lic */\n// c\n"use strict";\nfoo();',
        `/* lic */\n// c\n"use strict";${PRELUDE}\nfoo();`,
      ],
      ['"use asm"; "use strict";\nfoo();', `"use asm"; "use strict";${PRELUDE}\nfoo();`],
      [
        '#!/usr/bin/env node\n"use strict";\nfoo();',
        `#!/usr/bin/env node\n"use strict";${PRELUDE}\nfoo();`,
      ],
      ['#!/usr/bin/env node\r\nfoo();', `#!/usr/bin/env node\r\n${PRELUDE}foo();`],
      ['"use strict" // comment\nfoo();', `"use strict" // comment\n${PRELUDE}foo();`],
      ['"use strict" /* c */;\nfoo();', `"use strict" /* c */;${PRELUDE}\nfoo();`],
      ['"use strict"', `"use strict"${PRELUDE}`],
      // Non-directive string expressions must stay after the prelude.
      ['"hello".toUpperCase();', `${PRELUDE}"hello".toUpperCase();`],
      ['"use strict"\n.length;', `${PRELUDE}"use strict"\n.length;`],
      ['"use\\x20strict"\nfoo();', `${PRELUDE}"use\\x20strict"\nfoo();`],
      ['"other"\nfoo();', `${PRELUDE}"other"\nfoo();`],
    ];
    for (const [input, expected] of cases) {
      expect(decode(run(input))).toBe(expected);
      expect(decode(run(input, undefined, 1))).toBe(expected);
    }

    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('"use strict";x()')]);
    const bomOut = run(withBom, undefined, 1);
    expect(Array.from(bomOut.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(decode(bomOut.subarray(3))).toBe(`"use strict";${PRELUDE}x()`);
  });

  it('passes UTF-16 BOM, unterminated hashbang, and over-bound hashbang through untouched', () => {
    const u16le = new Uint8Array([0xff, 0xfe, 0x61, 0x00]);
    expect(run(u16le, undefined, 1)).toEqual(u16le);
    const u16be = new Uint8Array([0xfe, 0xff, 0x00, 0x61]);
    expect(run(u16be, undefined, 1)).toEqual(u16be);
    expect(decode(run('#!/usr/bin/env node'))).toBe('#!/usr/bin/env node');
    const longHb = '#!' + 'a'.repeat(40) + '\nx();';
    expect(decode(run(longHb, { holdBytes: 16 }, 4))).toBe(longHb);
  });

  it('falls back before an oversized leading comment and respects skipDirectives: false', () => {
    const bigComment = '/*' + 'a'.repeat(40) + '*/"use strict";x();';
    expect(decode(run(bigComment, { holdBytes: 16 }, 5))).toBe(PRELUDE + bigComment);
    expect(
      decode(run('#!/bin/sh\n"use strict";\nimport "./a.js";', { skipDirectives: false })),
    ).toBe(`#!/bin/sh\n${PRELUDE}"use strict";\nimport "./a.js";`);
  });

  it('binds scriptUrl and scope into a wrapped preview-socket IIFE', () => {
    const wrapped = '(function __inbrowserPreviewSocket(u,s){return [u,s];})();\n';
    expect(bindPreviewSocketSource(wrapped)).toBe(
      ';(function __inbrowserPreviewSocket(u,s){return [u,s];})();\n',
    );
    expect(
      bindPreviewSocketSource(
        wrapped,
        'http://localhost/preview-socket.js',
        '/__preview__/c1/3000/',
      ),
    ).toBe(
      ';(function __inbrowserPreviewSocket(u,s){return [u,s];})("http://localhost/preview-socket.js","/__preview__/c1/3000/");\n',
    );
  });
});
