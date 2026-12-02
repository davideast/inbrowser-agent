import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import assertShim, { assert, strictEqual } from '../../src/kernel-shims/assert';
import { Readable, Writable } from '../../src/kernel-shims/stream';
import { URL as ShimURL } from '../../src/kernel-shims/url';
import { format, inherits, inspect } from '../../src/kernel-shims/util';

const pkgRoot = fileURLToPath(new URL('../..', import.meta.url));
const req = createRequire(import.meta.url);

describe('kernel-shims', () => {
  it('re-exports globalThis.URL', () => {
    expect(ShimURL).toBe(globalThis.URL);
    expect(new URL('file:///tmp/example.txt')).toBeInstanceOf(ShimURL);
  });

  it('provides constructible Readable/Writable bases for util.inherits that fail loudly if instantiated', () => {
    function ChildRead(this: unknown) {
      Readable.call(this);
    }
    function ChildWrite(this: unknown) {
      Writable.call(this);
    }
    inherits(ChildRead, Readable);
    inherits(ChildWrite, Writable);
    expect(Object.getPrototypeOf(ChildRead.prototype)).toBe(Readable.prototype);
    expect(Object.getPrototypeOf(ChildWrite.prototype)).toBe(Writable.prototype);
    expect((ChildRead as unknown as { super_: unknown }).super_).toBe(Readable);
    expect((ChildWrite as unknown as { super_: unknown }).super_).toBe(Writable);
    expect(() => new (ChildRead as unknown as new () => unknown)()).toThrow(/not supported/i);
    expect(() => new (ChildWrite as unknown as new () => unknown)()).toThrow(/not supported/i);
  });

  it('implements assert and strictEqual with ERR_ASSERTION metadata and Object.is semantics', () => {
    expect(assertShim).toBe(assert);
    expect(assertShim.strictEqual).toBe(strictEqual);
    expect(assertShim.ok).toBe(assert);

    assertShim(true);
    assertShim.strictEqual(1, 1);
    assertShim.strictEqual(Number.NaN, Number.NaN);

    expect(() => assertShim(false, 'custom failure')).toThrowError(
      expect.objectContaining({
        name: 'AssertionError [ERR_ASSERTION]',
        code: 'ERR_ASSERTION',
        message: 'custom failure',
        generatedMessage: false,
      }),
    );

    const customErr = new RangeError('boom');
    expect(() => assertShim(0, customErr)).toThrow(customErr);

    expect(() => assertShim.strictEqual(0, -0)).toThrowError(
      expect.objectContaining({
        code: 'ERR_ASSERTION',
        operator: 'strictEqual',
        generatedMessage: true,
      }),
    );
  });

  it('formats placeholders, null-prototype objects, symbols, and circular values safely', () => {
    expect(format()).toBe('');
    expect(format('100%%')).toBe('100%%');
    expect(format('100%% %s', 'done')).toBe('100% done');
    expect(format('%s %d %i %f %j %o', 'hi', 3.5, '42px', '1.25x', { a: 1 }, 'q')).toBe(
      'hi 3.5 42 1.25 {"a":1} "q"',
    );
    expect(format('extra', 1, 'two')).toBe('extra 1 two');
    expect(format('missing %s')).toBe('missing %s');
    expect(format('unknown %z', 7)).toBe('unknown %z 7');
    expect(format('%s', Symbol('tok'))).toBe('Symbol(tok)');
    expect(format('%d', Symbol('tok'))).toBe('NaN');

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.k = 1;
    expect(format('%s', nullProto)).toBe('{"k":1}');

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(inspect(circular)).toBe('[object Object]');
    expect(format('%j', circular)).toBe('[Circular]');
    expect(inspect(-0)).toBe('-0');
    expect(inspect(12n)).toBe('12n');
    expect(inspect(function sample() {})).toBe('[Function: sample]');

    expect(() => inherits(null, Object)).toThrow(TypeError);
    expect(() => inherits(() => {}, null)).toThrow(TypeError);
    expect(() =>
      inherits(
        () => {},
        () => {},
      ),
    ).toThrow(TypeError);
  });

  it('runs bundled memfs Volume operations, file:// URLs, and ERR_* formatting without Node polyfill bloat', async () => {
    const { build } = req('esbuild') as typeof import('esbuild');
    const kernelShimRoot = path.join(pkgRoot, 'src/kernel-shims');
    const result = await build({
      absWorkingDir: pkgRoot,
      stdin: {
        contents: `
          import { Volume, createFsFromVolume } from 'memfs';
          export { Volume, createFsFromVolume };
        `,
        resolveDir: pkgRoot,
        loader: 'js',
      },
      inject: ['src/browser-globals.ts'],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: 'es2022',
      write: false,
      metafile: true,
      alias: {
        buffer: 'buffer/',
        events: 'events/',
        path: 'path-browserify',
      },
      plugins: [
        {
          name: 'kernel-memfs-shims-test',
          setup(pb) {
            pb.onResolve({ filter: /^(assert|stream|url|util)$/ }, (args) => {
              if (args.namespace === 'kernel-assert-cjs') return undefined;
              if (!/[\\/]memfs[\\/]/.test(args.importer)) return undefined;
              if (args.path === 'assert') {
                return { path: 'assert', namespace: 'kernel-assert-cjs' };
              }
              return { path: path.join(kernelShimRoot, `${args.path}.ts`) };
            });
            pb.onLoad({ filter: /^assert$/, namespace: 'kernel-assert-cjs' }, () => ({
              contents: "module.exports = require('./assert.ts').default;",
              loader: 'js',
              resolveDir: kernelShimRoot,
            }));
          },
        },
      ],
    });

    const inputKeys = Object.keys(result.metafile.inputs);
    for (const forbidden of [
      'readable-stream',
      '/assert/',
      '/qs/',
      'object-inspect',
      '/url/url.js',
    ]) {
      expect(inputKeys.some((k) => k.includes(forbidden))).toBe(false);
    }

    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function('exports', 'module', result.outputFiles[0].text);
    fn(mod.exports, mod);
    const { Volume, createFsFromVolume } = mod.exports as {
      Volume: typeof import('memfs').Volume;
      createFsFromVolume: typeof import('memfs').createFsFromVolume;
    };

    const vol = Volume.fromJSON({ '/dir/hello.txt': 'world' });
    const fs = createFsFromVolume(vol);
    expect(fs.readFileSync('/dir/hello.txt', 'utf8')).toBe('world');
    expect(fs.readFileSync(new URL('file:///dir/hello.txt'), 'utf8')).toBe('world');
    expect(() => fs.readFileSync({} as unknown as string)).toThrow(TypeError);
    expect(() => fs.readFileSync(new URL('file://other-host/dir/hello.txt'))).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_FILE_URL_HOST' }),
    );
    expect(() => fs.readFileSync(new URL('file:///dir%2Fhello.txt'))).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_FILE_URL_PATH' }),
    );
    expect(() =>
      fs.readFileSync('/dir/hello.txt', 'not-an-encoding' as BufferEncoding),
    ).toThrowError(
      expect.objectContaining({
        code: 'ERR_INVALID_OPT_VALUE_ENCODING',
        message: 'The value "not-an-encoding" is invalid for option "encoding"',
      }),
    );
    expect(() => fs.createReadStream('/dir/hello.txt')).toThrow(/not supported/i);
    expect(() => fs.createWriteStream('/dir/out.txt')).toThrow(/not supported/i);

    // Ensure built dist/kernel.js (when present) also omits those polyfills.
    const distKernel = path.join(pkgRoot, 'dist/kernel.js');
    if (existsSync(distKernel)) {
      const kernelText = readFileSync(distKernel, 'utf8');
      expect(kernelText).not.toContain('readable-stream/lib/stream.js');
      expect(kernelText).not.toContain('object-inspect/index.js');
    }
  });
});
