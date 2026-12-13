import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('node:test module mocks, flags, --test entry, snapshots and locations run end-to-end', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/app/dep.mjs': `export const x = 1;\nexport default { orig: true };\n`,
        '/app/user.mjs': `
          import d, { x } from './dep.mjs';
          import * as os from 'node:os';
          export const got = { d, x, host: os.hostname(), extra: os.extra, defExtra: os.default.extra };
        `,
        '/app/cjsdep.cjs': `module.exports = { a: 1, b: 2 };\n`,
        '/app/data.json': `{"orig":true}\n`,
        '/app/mocks.mjs': `
          import test, { mock } from 'node:test';
          import assert from 'node:assert/strict';
          import { createRequire } from 'node:module';
          import { performance, PerformanceObserver } from 'node:perf_hooks';
          const req = createRequire(import.meta.url);

          test('mock.module cjs/esm/builtin/json and cache/restore', async (t) => {
            assert.equal(t.filePath, '/app/mocks.mjs');
            const osBefore = await import('node:os');
            const def = { hello: 1 };
            const mDep = t.mock.module('./dep.mjs', { defaultExport: def, namedExports: { x: 42 } });
            const mOs = t.mock.module('node:os', { namedExports: { hostname: () => 'fake', extra: 'hi' } });
            const u = await import('./user.mjs');
            assert.deepEqual(u.got, { d: { hello: 1 }, x: 42, host: 'fake', extra: 'hi', defExtra: 'hi' });
            assert.equal(u.got.d, def);
            assert.deepEqual(Object.keys(def), ['hello']);
            assert.equal(req('os').extra, 'hi');
            assert.equal(typeof process.getBuiltinModule('node:os').extra, 'undefined');

            assert.throws(() => mock.module('os', {}), { code: 'ERR_INVALID_STATE' });
            assert.throws(() => mock.module('node:notreal', {}), { code: 'ERR_MODULE_NOT_FOUND' });
            assert.throws(
              () => mock.module('./dep.mjs?fresh=1', { exports: {}, namedExports: {} }),
              { code: 'ERR_INVALID_ARG_VALUE' },
            );

            mDep.restore();
            mOs.restore();
            const depAfter = await import('./dep.mjs');
            assert.equal(depAfter.x, 1);
            assert.equal(await import('node:os'), osBefore);
            assert.equal(req('os').extra, undefined);

            const namedOnly = t.mock.module('./dep.mjs', { exports: { z: 9 } });
            const i1 = await import('./dep.mjs');
            const i2 = await import('./dep.mjs');
            assert.equal('default' in i1, false);
            assert.notEqual(i1, i2);
            namedOnly.restore();

            const cached = t.mock.module('./dep.mjs', { cache: true, exports: { z: 10 } });
            assert.equal(await import('./dep.mjs'), await import('./dep.mjs'));
            cached.restore();
            assert.equal((await import('./dep.mjs')).x, 1);

            const beforeCjs = req('./cjsdep.cjs');
            const mc = t.mock.module('./cjsdep.cjs', { cache: true, namedExports: { a: 77 } });
            const r1 = req('./cjsdep.cjs');
            assert.deepEqual(r1, { a: 77 });
            const ce = req.cache[req.resolve('./cjsdep.cjs')];
            assert.equal(ce.exports, r1);
            assert.equal(typeof ce.require, 'function');
            assert.ok(Array.isArray(ce.paths));
            const ci = await import('./cjsdep.cjs');
            assert.equal(ci.default, r1);
            assert.equal(ci.a, 77);
            mc.restore();
            assert.equal(req('./cjsdep.cjs'), beforeCjs);

            const bad = t.mock.module('./cjsdep.cjs', { defaultExport: 5, namedExports: { a: 1 } });
            assert.throws(() => req('./cjsdep.cjs'), /named exports cannot be applied/);
            bad.restore();

            const mj = t.mock.module('./data.json', { exports: { default: { ok: 1 } } });
            const ji = await import('./data.json', { with: { type: 'json' } });
            assert.deepEqual(ji.default, { ok: 1 });
            mj.restore();
          });

          test('mock timers do not stall perf_hooks unmocked flush and promisify works', async (t) => {
            t.mock.timers.enable({ apis: ['setImmediate', 'setTimeout'] });
            const util = req('node:util');
            const pp = util.promisify(setTimeout)(10, 'done');
            t.mock.timers.tick(10);
            assert.equal(await pp, 'done');
            let fired = false;
            const obs = new PerformanceObserver((list) => {
              if (list.getEntries().some((e) => e.name === 'probe')) fired = true;
            });
            obs.observe({ entryTypes: ['mark'] });
            performance.mark('probe');
            t.mock.timers.reset();
            await new Promise((r) => setTimeout(r, 20));
            obs.disconnect();
            assert.equal(fired, true);
          });
        `,
        '/app/unflagged-child.mjs': `
          import { mock, test } from 'node:test';
          import assert from 'node:assert/strict';
          assert.deepEqual(process.argv.slice(1), ['/app/unflagged-child.mjs']);
          mock.module('node:os', { namedExports: { tmpdir: () => '/fake' } });
          const os = await import('node:os');
          test('mocked in child', () => { assert.equal(os.tmpdir(), '/fake'); });
        `,
        '/app/unflagged.mjs': `
          import { mock, run } from 'node:test';
          console.log('has:' + ('module' in mock));
          let ok = false;
          for await (const ev of run({
            files: ['/app/unflagged-child.mjs'],
            execArgv: ['--experimental-test-module-mocks'],
          })) {
            if (ev.type === 'test:summary' && ev.data.file === undefined) ok = ev.data.success;
          }
          const os = await import('node:os');
          if (os.tmpdir() === '/fake') throw new Error('leaked module mock');
          console.log('child:' + ok + ' after:' + ('module' in mock));
        `,
        '/app/snap.cjs': `
          const test = require('node:test');
          const assert = require('node:assert/strict');
          test('direct snap', (t) => {
            assert.equal(t.filePath, '/app/snap.cjs');
            t.assert.snapshot({ k: 1 });
          });
        `,
        '/app/fail-loc.cjs': `const test = require('node:test');\ntest('boom', () => { throw new Error('bad'); });\n`,
        '/suite/one.test.mts': `
          import test from 'node:test';
          const n: number = 1;
          test('alpha', () => { if (n !== 1) throw new Error(); });
          test('Beta', () => {});
        `,
        '/suite/two.test.cjs': `
          const test = require('node:test');
          const assert = require('node:assert/strict');
          assert.equal(process.argv[1], '/suite/two.test.cjs');
          assert.equal(process.execArgv.includes('--test'), false);
          test('gamma', () => {});
        `,
        '/app/hang.mjs': `
          import test from 'node:test';
          test('leaks', () => { setInterval(() => {}, 10000); });
        `,
      });

      const run = async (args: string[], cwd?: string) => {
        const proc = await container.spawn('node', args, cwd ? { cwd } : {});
        return { exit: await proc.exit, stdout: proc.stdoutText, stderr: proc.stderrText };
      };

      const mocks = await run([
        '--experimental-test-module-mocks',
        '--test-reporter=tap',
        '/app/mocks.mjs',
      ]);
      const unflagged = await run(['/app/unflagged.mjs']);
      const snapWrite = await run(['--test-update-snapshots', '/app/snap.cjs']);
      const snapRead = await run(['/app/snap.cjs']);
      const failLoc = await run(['/app/fail-loc.cjs']);
      const cli = await run(
        ['--test', '--test-reporter=tap', '--test-name-pattern=/^(beta|gamma)$/i'],
        '/suite',
      );
      const dotFile = await run(
        ['--test', '--test-reporter=dot', '--test-reporter-destination=out.txt', 'two.test.cjs'],
        '/suite',
      );
      const dotText = await container.fs.readFile('/suite/out.txt', 'utf8');
      const force = await run(['--test-force-exit', '/app/hang.mjs']);
      const shProc = await container.spawn('sh', [
        '-c',
        'node --test-only --test-reporter=tap /suite/two.test.cjs',
      ]);
      const shOnly = {
        exit: await shProc.exit,
        stdout: shProc.stdoutText,
        stderr: shProc.stderrText,
      };

      return {
        mocks,
        unflagged,
        snapWrite,
        snapRead,
        failLoc,
        cli,
        dotFile,
        dotText,
        force,
        shOnly,
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.mocks.stderr).toBe('');
  expect(result.mocks.exit).toBe(0);
  expect(result.mocks.stdout).toContain('# pass 2');

  expect(result.unflagged.stderr).toBe('');
  expect(result.unflagged.stdout).toContain('has:false');
  expect(result.unflagged.stdout).toContain('child:true after:false');

  expect(result.snapWrite.exit).toBe(0);
  expect(result.snapRead.exit).toBe(0);
  expect(result.snapRead.stdout).toContain('ok 1 - direct snap');

  expect(result.failLoc.exit).toBe(1);
  expect(result.failLoc.stdout).toContain("location: '/app/fail-loc.cjs:2:1'");

  expect(result.cli.exit).toBe(0);
  expect(result.cli.stdout).toContain('ok 1 - Beta');
  expect(result.cli.stdout).toContain('ok 2 - gamma');
  expect(result.cli.stdout).not.toContain('alpha');
  expect(result.cli.stdout).toContain('1..2');

  expect(result.dotFile.exit).toBe(0);
  expect(result.dotText).toBe('.\n');

  expect(result.force.exit).toBe(0);
  expect(result.force.stdout).toContain('ok 1 - leaks');

  expect(result.shOnly.exit).toBe(0);
  expect(result.shOnly.stdout).toContain('# tests 0');
});
