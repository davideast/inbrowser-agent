import { existsSync, readFileSync, readdirSync } from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { process as browserProcess } from '../../src/browser-globals';
import { EventEmitter } from '../../src/kernel-shims/events';
import pathShim from '../../src/kernel-shims/path';

const pkgRoot = fileURLToPath(new URL('../..', import.meta.url));
const distDir = nodePath.join(pkgRoot, 'dist');
const posixOracle = nodePath.posix;

describe('kernel-shims part 2 (events, path, browser-globals)', () => {
  it('matches node:path.posix across edge cases', () => {
    const samples = [
      '',
      '.',
      '..',
      '/',
      '//',
      '///',
      '/a/b/c',
      '/a/b/c/',
      '/a//b///c',
      '/a/./b/../c',
      '/../../a',
      'a/b/c',
      'a/b/c/',
      'a/../../b',
      '../../a/b',
      './file.txt',
      '.hidden',
      '.hidden.tar.gz',
      'dir.with.dot/file',
      'dir/file.',
      'dir/..',
      '/file.js',
      '/dir/index.d.ts',
    ];

    expect(pathShim.sep).toBe('/');
    expect(pathShim.delimiter).toBe(':');
    expect(pathShim.posix).toBe(pathShim);

    for (const s of samples) {
      expect(pathShim.isAbsolute(s), `isAbsolute(${JSON.stringify(s)})`).toBe(
        posixOracle.isAbsolute(s),
      );
      expect(pathShim.normalize(s), `normalize(${JSON.stringify(s)})`).toBe(
        posixOracle.normalize(s),
      );
      expect(pathShim.dirname(s), `dirname(${JSON.stringify(s)})`).toBe(posixOracle.dirname(s));
      expect(pathShim.basename(s), `basename(${JSON.stringify(s)})`).toBe(posixOracle.basename(s));
      expect(pathShim.extname(s), `extname(${JSON.stringify(s)})`).toBe(posixOracle.extname(s));
    }

    expect(pathShim.basename('/dir/file.tar.gz', '.gz')).toBe(
      posixOracle.basename('/dir/file.tar.gz', '.gz'),
    );
    expect(pathShim.basename('/dir/.js', '.js')).toBe(posixOracle.basename('/dir/.js', '.js'));
    expect(pathShim.basename('/dir/file.js', '.ts')).toBe(
      posixOracle.basename('/dir/file.js', '.ts'),
    );
    expect(pathShim.basename('/dir/file.js/', '.js')).toBe(
      posixOracle.basename('/dir/file.js/', '.js'),
    );

    const joinCases: string[][] = [
      [],
      [''],
      ['', ''],
      ['/', 'a', 'b'],
      ['/a', '../b', 'c/'],
      ['a', './b', '..', 'd'],
      ['foo', '', 'bar'],
      ['..', '..', 'a'],
    ];
    for (const parts of joinCases) {
      expect(pathShim.join(...parts), `join(${JSON.stringify(parts)})`).toBe(
        posixOracle.join(...parts),
      );
    }

    const resolveCases: string[][] = [
      [],
      [''],
      ['/a/b', 'c'],
      ['/a/b', '/c/d'],
      ['/a/b/', '../c', './d'],
      ['a', 'b', 'c'],
      ['/', '..'],
    ];
    for (const parts of resolveCases) {
      // browser resolve defaults cwd to '/'
      const expected = posixOracle.resolve('/', ...parts);
      expect(pathShim.resolve(...parts), `resolve(${JSON.stringify(parts)})`).toBe(expected);
    }

    const relCases: Array<[string, string]> = [
      ['/', '/'],
      ['/', '/a/b'],
      ['/a/b', '/'],
      ['/a/b/c', '/a/b/c'],
      ['/a/b/c', '/a/b/d/e'],
      ['/a/b', '/c/d'],
      ['/data/orandea/test/aaa', '/data/orandea/impl/bbb'],
      ['a/b', 'a/c'],
    ];
    for (const [from, to] of relCases) {
      const expected = posixOracle.relative(
        posixOracle.resolve('/', from),
        posixOracle.resolve('/', to),
      );
      expect(pathShim.relative(from, to), `relative(${from}, ${to})`).toBe(expected);
    }

    expect(() => pathShim.normalize(123 as unknown as string)).toThrow(TypeError);
    expect(() => pathShim.basename('/a', 42 as unknown as string)).toThrow(TypeError);
  });

  it('implements lazy EventEmitter semantics for memfs watchers', () => {
    const ee = new EventEmitter();
    // No listeners attached -> returns false without allocating Map entries.
    expect(ee.emit('change', 'a')).toBe(false);
    expect(ee.listenerCount('change')).toBe(0);
    expect(ee.listeners('change')).toEqual([]);
    expect(ee.getMaxListeners()).toBe(10);
    ee.setMaxListeners(25);
    expect(ee.getMaxListeners()).toBe(25);
    expect(() => ee.setMaxListeners(-1)).toThrow(RangeError);

    const seen: string[] = [];
    const onChange = (name: unknown) => seen.push(`on:${String(name)}`);
    const onceChange = (name: unknown) => seen.push(`once:${String(name)}`);
    ee.addListener('change', onChange);
    ee.once('change', onceChange);
    expect(ee.listenerCount('change')).toBe(2);
    expect(ee.emit('change', 'first')).toBe(true);
    expect(ee.emit('change', 'second')).toBe(true);
    expect(seen).toEqual(['on:first', 'once:first', 'on:second']);
    expect(ee.listenerCount('change')).toBe(1);

    // Can remove a once listener by original function reference before firing.
    const neverFired = () => seen.push('bad');
    ee.once('change', neverFired);
    ee.off('change', neverFired);
    ee.emit('change', 'third');
    expect(seen).toEqual(['on:first', 'once:first', 'on:second', 'on:third']);

    // Unhandled error throws exact Error instance.
    const boom = new Error('watch-boom');
    expect(() => ee.emit('error', boom)).toThrow(boom);
    expect(() => ee.emit('error', 'text')).toThrow('Unhandled error. (text)');

    ee.removeAllListeners('change');
    expect(ee.listenerCount('change')).toBe(0);
  });

  it('provides browser-globals process shim with FIFO nextTick', async () => {
    expect(browserProcess.title).toBe('browser');
    expect(browserProcess.browser).toBe(true);
    expect(browserProcess.cwd()).toBe('/');
    expect(browserProcess.umask()).toBe(0);
    expect(browserProcess.listeners('exit')).toEqual([]);
    expect(() => browserProcess.chdir('/tmp')).toThrow('process.chdir is not supported');
    expect(() => browserProcess.binding('fs')).toThrow('process.binding is not supported');

    const order: string[] = [];
    await new Promise<void>((resolve) => {
      browserProcess.nextTick((tag: unknown) => {
        order.push(String(tag));
        browserProcess.nextTick(() => {
          order.push('nested');
          resolve();
        });
      }, 'first');
      browserProcess.nextTick(
        (a: unknown, b: unknown) => {
          order.push(`${String(a)}:${String(b)}`);
        },
        'second',
        2,
      );
      order.push('sync');
    });
    expect(order).toEqual(['sync', 'first', 'second:2', 'nested']);
  });

  it('removes events, path-browserify, and process packages from dist notices and maps', () => {
    const notices = readFileSync(nodePath.join(distDir, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
    const headers = [...notices.matchAll(/^=== (.+?) ===$/gm)].map((m) => m[1] ?? '');
    for (const dropped of ['events', 'path-browserify', 'process']) {
      expect(headers.some((h) => h.startsWith(`${dropped}@`))).toBe(false);
    }

    if (existsSync(nodePath.join(distDir, 'runtime.js.map'))) {
      for (const file of readdirSync(distDir).filter((f) => f.endsWith('.js.map'))) {
        const parsed = JSON.parse(readFileSync(nodePath.join(distDir, file), 'utf8')) as {
          sources?: string[];
        };
        for (const src of parsed.sources ?? []) {
          expect(src).not.toMatch(/node_modules\/(events|path-browserify|process)\//);
        }
      }
    }
  });
});
