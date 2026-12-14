import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('node:test defers root summary across TLA, supports async describe + implied only, and intercepts uncaught/unhandled', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/tla.mjs': `
          import { test, before, after } from 'node:test';
          before(() => console.error('TOP_BEFORE'));
          after(() => console.error('TOP_AFTER'));
          test('first', () => console.error('RUN_FIRST'));
          await new Promise((r) => setTimeout(r, 30));
          test('second', () => console.error('RUN_SECOND'));
        `,
        '/async-only.mjs': `
          import { describe, it, test } from 'node:test';
          describe('da', async () => {
            it('skipped-sib', () => console.error('BAD_SIB'));
            await new Promise((r) => setTimeout(r, 20));
            it.only('kept', () => console.error('KEPT'));
          });
          test('other-top', () => console.error('BAD_TOP'));
        `,
        '/uncaught.mjs': `
          import test from 'node:test';
          test('during', async () => {
            setTimeout(() => { throw new Error('boom-ue'); }, 5);
            await new Promise((r) => setTimeout(r, 200));
          });
          test('post', () => {
            setTimeout(() => { Promise.reject(new Error('boom-ur')); }, 10);
          });
        `,
        '/dtodo.mjs': `
          import { describe, it } from 'node:test';
          describe.todo('wip', () => {
            it('broken', () => { throw new Error('expected'); });
          });
        `,
      });

      const run = async (entry: string) => {
        const proc = await container.spawn('node', [entry]);
        return { exit: await proc.exit, stdout: proc.stdoutText, stderr: proc.stderrText };
      };

      return {
        tla: await run('/tla.mjs'),
        asyncOnly: await run('/async-only.mjs'),
        uncaught: await run('/uncaught.mjs'),
        dtodo: await run('/dtodo.mjs'),
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.tla.exit).toBe(0);
  expect(result.tla.stderr).toContain('TOP_BEFORE');
  expect(result.tla.stderr).toContain('TOP_AFTER');
  expect(result.tla.stderr.indexOf('TOP_BEFORE')).toBeLessThan(
    result.tla.stderr.indexOf('RUN_FIRST'),
  );
  expect(result.tla.stdout.match(/^1\.\.\d+$/gm)).toEqual(['1..2']);
  expect(result.tla.stdout.match(/# tests \d+/g)).toEqual(['# tests 2']);

  expect(result.asyncOnly.exit).toBe(0);
  expect(result.asyncOnly.stderr).toContain('KEPT');
  expect(result.asyncOnly.stderr).not.toContain('BAD_');
  expect(result.asyncOnly.stdout).toContain('# tests 1');
  expect(result.asyncOnly.stdout).toContain('# suites 1');

  expect(result.uncaught.exit).toBe(1);
  expect(result.uncaught.stdout).toContain("failureType: 'uncaughtException'");
  expect(result.uncaught.stdout).toContain('boom-ue');
  expect(result.uncaught.stdout).toContain('ok 2 - post');
  expect(result.uncaught.stdout).toContain('boom-ur');
  expect(result.uncaught.stdout).toContain('# fail 1');

  expect(result.dtodo.exit).toBe(0);
  expect(result.dtodo.stdout).toContain('not ok 1 - broken # TODO');
  expect(result.dtodo.stdout).toContain('ok 1 - wip # TODO');
  expect(result.dtodo.stdout).toContain('# fail 0');
  expect(result.dtodo.stdout).toContain('# todo 1');
});
