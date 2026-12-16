import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('executes node:test suites, lifecycle hooks, subtests, mocks, timers, and TAP output', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/sample.test.mjs': `
          import { describe, it, before, after, beforeEach } from 'node:test';
          import assert from 'node:assert/strict';

          const log = [];
          describe('math suite', () => {
            before(() => log.push('before'));
            beforeEach(() => log.push('each'));
            after(() => log.push('after'));

            it('supports mocks and subtests', async (t) => {
              const fn = t.mock.fn((a, b) => a + b);
              assert.equal(fn(2, 3), 5);
              assert.equal(fn.mock.callCount(), 1);
              await t.test('nested check', () => {
                assert.deepEqual(log.slice(0, 2), ['before', 'each']);
              });
            });

            it('supports virtualized timers', (t) => {
              t.mock.timers.enable({ apis: ['setTimeout'] });
              let fired = false;
              setTimeout(() => { fired = true; }, 5000);
              assert.equal(fired, false);
              t.mock.timers.tick(5000);
              assert.equal(fired, true);
            });
          });
        `,
        '/runner.mjs': `
          import { run } from 'node:test';
          import { tap } from 'node:test/reporters';

          let tapText = '';
          const stream = run({ files: ['/sample.test.mjs'] }).compose(tap);
          for await (const chunk of stream) {
            tapText += String(chunk);
          }
          console.log(tapText);
        `,
      });

      const proc = await container.spawn('node', ['/runner.mjs']);
      return {
        exit: await proc.exit,
        stderr: proc.stderrText,
        stdout: proc.stdoutText,
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.stderr).toBe('');
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain('TAP version 13');
  expect(result.stdout).toContain('ok 1 - math suite');
  expect(result.stdout).toContain('# fail 0');
});

test('supports node:test v24 parity features (t.assert, getTestContext, expectFailure, filePath, MockDate, mock.property)', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/helper.cjs': `
          const { test } = require('node:test');
          const assert = require('node:assert/strict');
          test('helper filePath', (t) => {
            assert.equal(t.filePath, '/suite.test.cjs');
          });
        `,
        '/suite.test.cjs': `
          const assert = require('node:assert');
          const { test, getTestContext } = require('node:test');
          require('/helper.cjs');

          test('assert matchers, stacktrace, MockDate, property mock, and context', async (t) => {
            t.assert.throws(() => t.assert.ok(1 === 2), /t\\.assert\\.ok\\(1 === 2\\)/);
            const fn = t.mock.fn((x) => x * 2);
            fn(21);
            t.assert.called(fn);
            t.assert.callCount(fn, 1);
            t.assert.nthCalledWith(fn, 1, 21);
            t.assert.lastCalledWith(fn, 21);

            const ctxNow = await new Promise((resolve) => {
              setImmediate(() => resolve(getTestContext()));
            });
            t.assert.strictEqual(ctxNow, t);

            t.mock.timers.enable({ apis: ['Date'] });
            t.assert.strictEqual(Date.isMock, true);
            t.assert.strictEqual(Date.toString(), 'function Date() { [native code] }');

            const box = { val: 1 };
            const p = t.mock.property(box, 'val', 10);
            t.assert.strictEqual(box.val, 10);
            p.mock.mockImplementation(99);
            t.assert.strictEqual(box.val, 99);
            t.assert.strictEqual(p.mock.accessCount(), 3);
            p.mock.restore();
            t.assert.strictEqual(box.val, 1);
          });

          test('expected failure passes', { expectFailure: 'Bug #9' }, () => {
            throw new Error('known');
          });
        `,
        '/run.mjs': `
          import { run } from 'node:test';
          import { tap } from 'node:test/reporters';
          import assert from 'node:assert/strict';

          let seenEnv = false;
          let tapText = '';
          const stream = run({ files: ['/suite.test.cjs'] }).compose(tap);
          for await (const chunk of stream) tapText += String(chunk);
          assert.equal(process.env.NODE_TEST_CONTEXT, undefined);
          console.log(tapText);
        `,
      });
      const proc = await container.spawn('node', ['/run.mjs']);
      return {
        exit: await proc.exit,
        stderr: proc.stderrText,
        stdout: proc.stdoutText,
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.stderr).toBe('');
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain('ok 1 - helper filePath');
  expect(result.stdout).toContain('ok 3 - expected failure passes # EXPECTED FAILURE Bug \\#9');
  expect(result.stdout).toContain('# fail 0');
});

test('supports stdin scripts for node/node -/sh and pause-resume in piped child processes', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/child-pause.js': `
          process.stdin.resume();
          setTimeout(() => {
            process.stdin.pause();
            setTimeout(() => {
              process.stdin.resume();
              setTimeout(() => {
                process.stdin.pause();
              }, 1);
            }, 1);
          }, 1);
        `,
        '/driver.mjs': `
          import { spawn } from 'node:child_process';
          import assert from 'node:assert/strict';

          async function runChild(cmd, args, stdinData) {
            return await new Promise((resolve, reject) => {
              const cp = spawn(cmd, args, { stdio: 'pipe' });
              const expectedPid = cp.pid;
              assert.equal(typeof expectedPid, 'number');
              let out = '';
              let err = '';
              cp.stdout.setEncoding('utf8');
              cp.stderr.setEncoding('utf8');
              cp.stdout.on('data', (c) => { out += c; });
              cp.stderr.on('data', (c) => { err += c; });
              if (stdinData !== undefined) cp.stdin.end(stdinData);
              cp.on('error', reject);
              cp.on('close', (code) => resolve({ code, out, err, expectedPid }));
            });
          }

          const r1 = await runChild(process.execPath, [], 'console.log(process.pid)');
          assert.equal(r1.code, 0);
          assert.equal(r1.out.trim(), String(r1.expectedPid));

          const r2 = await runChild(process.execPath, ['-', '--custom-flag'], 'console.log(process.argv[2])');
          assert.equal(r2.code, 0);
          assert.equal(r2.out.trim(), '--custom-flag');

          const r3 = await runChild('/bin/sh', [], 'echo hello-stdin\\n');
          assert.equal(r3.code, 0);
          assert.equal(r3.out.trim(), 'hello-stdin');

          const r4 = await runChild(process.execPath, ['/child-pause.js']);
          assert.equal(r4.code, 0);
          console.log('ALL_STDIN_OK');
        `,
      });
      const proc = await container.spawn('node', ['/driver.mjs']);
      return {
        exit: await proc.exit,
        stderr: proc.stderrText,
        stdout: proc.stdoutText,
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.stderr).toBe('');
  expect(result.exit).toBe(0);
  expect(result.stdout.trim()).toBe('ALL_STDIN_OK');
});
