import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('fs.glob followSymlinks/cycles, null-safe async, validation, and withFileTypes parity', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/sub/deep/a.js': 'a',
        '/sub/.env.local': 'e',
        '/ext/e.js': 'ext',
        '/root.js': 'r',
        '/sib/a/x/b': '1',
        '/sib/a/y/b': '2',
        '/sib/z/a/b': '3',
        '/run.mjs': `
          import assert from 'node:assert/strict';
          import fs from 'node:fs';
          import path from 'node:path';

          fs.symlinkSync('deep/a.js', '/sub/flnk');
          fs.symlinkSync('..', '/sub/uplnk');
          fs.symlinkSync('missing', '/sub/broken');
          fs.symlinkSync('../ext', '/sub/extlnk');

          const collect = async (pat, opts) => {
            const out = [];
            for await (const e of fs.promises.glob(pat, opts)) out.push(e);
            return out;
          };

          // Default no-follow vs followSymlinks with cycle broken by realpath tracking.
          assert.deepEqual(fs.globSync('**/*.js', { cwd: '/sub' }).sort(), ['deep/a.js']);
          assert.deepEqual(
            fs.globSync('**/*.js', { cwd: '/sub', followSymlinks: true }).sort(),
            ['deep/a.js', 'extlnk/e.js', 'uplnk/ext/e.js', 'uplnk/root.js'],
          );
          assert.deepEqual(
            (await collect('**/*.js', { cwd: '/sub', followSymlinks: true })).sort(),
            ['deep/a.js', 'extlnk/e.js', 'uplnk/ext/e.js', 'uplnk/root.js'],
          );

          // Async over symlink-to-file / broken symlink with deeper pattern does not crash.
          assert.deepEqual(await collect('**/flnk/*', { cwd: '/sub' }), []);
          assert.ok((await collect('**/*', { cwd: '/' })).length > 0);

          // Explicit hidden-file extglob + dot class via glob.
          assert.deepEqual(fs.globSync('@(.env|.env.*)', { cwd: '/sub' }), ['.env.local']);
          assert.deepEqual(fs.globSync('[.]env.*', { cwd: '/sub' }), ['.env.local']);

          // Overlapping ** must not drop later siblings.
          assert.deepEqual(
            fs.globSync('**/a/**/b', { cwd: '/sib' }).sort(),
            ['a/x/b', 'a/y/b', 'z/a/b'],
          );
          assert.deepEqual(
            (await collect('**/a/**/b', { cwd: '/sib' })).sort(),
            ['a/x/b', 'a/y/b', 'z/a/b'],
          );

          // Relative cwd + withFileTypes: absolute parentPath, no deprecated own .path, no .. mutation.
          process.chdir('/');
          const rel = fs.globSync('**/*.js', { cwd: 'sub', withFileTypes: true });
          assert.equal(rel.length, 1);
          assert.equal(rel[0].name, 'a.js');
          assert.equal(rel[0].parentPath, '/sub/deep');
          assert.equal(rel[0].path, undefined);

          const dd = fs.globSync(['**', '../../ext/*.js'], { cwd: '/sub/deep', withFileTypes: true });
          const ddNames = dd.map((d) => d.name + '@' + d.parentPath).sort();
          assert.deepEqual(ddNames, ['a.js@/sub/deep', 'deep@/sub', 'e.js@/ext']);

          const ddAsync = await collect('../root.js', { cwd: 'sub', withFileTypes: true });
          assert.equal(ddAsync.length, 1);
          assert.equal(ddAsync[0].name, 'root.js');
          assert.equal(ddAsync[0].parentPath, '/');
          assert.equal(ddAsync[0].path, undefined);

          // withFileTypes exclude sees dirents resolved against cwd.
          const seenExcl = [];
          const exRes = fs.globSync('*/*.js', {
            cwd: '/sub',
            withFileTypes: true,
            exclude: (d) => { seenExcl.push(d.name + '@' + d.parentPath); return d.name === 'deep'; },
          });
          assert.equal(exRes.length, 0);
          assert.ok(seenExcl.includes('deep@/sub'));

          // Callback: async on empty pattern, sync throw on bad options, no double-call.
          let sync = true;
          const emptyRes = await new Promise((resolve, reject) => {
            fs.glob('', (err, res) => {
              if (err) reject(err);
              else resolve({ sync, res });
            });
            sync = false;
          });
          assert.deepEqual(emptyRes, { sync: false, res: [] });

          assert.throws(() => fs.globSync('*', { followSymlinks: 'yes' }), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.throws(() => fs.glob('*', { followSymlinks: 1 }, () => {}), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.throws(() => fs.globSync('*', { cwd: 123, exclude: ['a'] }), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.throws(() => fs.globSync('', { cwd: Buffer.from('sub') }), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.ok(fs.globSync('*.js', { cwd: null }).includes('root.js'));

          // matchesGlob through node-internal bridge also handles {..0} and [.] and proto names.
          assert.equal(path.matchesGlob('3', '{1..5..0}'), true);
          assert.equal(path.matchesGlob('.foo', '[.]foo'), true);
          assert.equal(path.matchesGlob('x', '[!b-a]'), false);

          console.log('GLOB_OK');
        `,
      });
      const proc = await container.spawn('node', ['/run.mjs']);
      return { exit: await proc.exit, out: proc.stdoutText.trim(), err: proc.stderrText };
    } finally {
      await container.teardown();
    }
  });

  expect(result.err).toBe('');
  expect(result.exit).toBe(0);
  expect(result.out).toBe('GLOB_OK');
});
