import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('chdir realpaths and checks perms; failed import reclaims and rejects non-script module GET; burst watch drains', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot({
      resources: { modules: { countPerProcess: 8 } },
    });
    try {
      await container.mount({
        '/main.mjs': `
          import fs from 'node:fs';
          fs.mkdirSync('/a/b/c', { recursive: true });
          fs.symlinkSync('/a/b/c', '/lnk');
          process.chdir('/lnk');
          const p1 = process.cwd();
          process.chdir('..');
          const p2 = process.cwd();
          const codes = [];
          for (const bad of ['', '/missing/../a', 123]) {
            try { process.chdir(bad); codes.push('OK'); } catch (e) { codes.push(e.code + ':' + (e.syscall ?? '')); }
          }
          fs.mkdirSync('/z', 0);
          try { process.chdir('/z'); codes.push('OK'); } catch (e) { codes.push(e.code); }

          let caught = 0;
          for (let i = 0; i < 6; i++) {
            fs.writeFileSync('/b.mjs', 'export const v = ' + i + ';');
            fs.writeFileSync('/bad.mjs', "import './b.mjs'; const dup = 1; const dup = 2;");
            try { await import('/bad.mjs?q=' + i); } catch { caught++; }
          }
          fs.writeFileSync('/bad.mjs', "export const fixed = 'yes';");
          const mod = await import('/bad.mjs?q=0');

          fs.mkdirSync('/w');
          let renameSeen = 0;
          const done = new Promise((resolve) => {
            const w = fs.watch('/w', { recursive: true }, (ev, nm) => {
              if (ev === 'rename' && typeof nm === 'string' && nm.startsWith('f')) renameSeen++;
              if (renameSeen >= 200) { w.close(); resolve(); }
            });
          });
          for (let i = 0; i < 200; i++) fs.writeFileSync('/w/f' + i, 'x');
          await done;

          console.log(JSON.stringify({ p1, p2, codes, caught, fixed: mod.fixed, renameSeen }));
        `,
      });
      const cid = (container as unknown as { id: string }).id;
      const resp = await fetch(`/__modules__/${cid}/1/@load/1`);
      const badStatus = resp.status;
      const proc = await container.spawn('node', ['/main.mjs']);
      const code = await proc.exit;
      return { code, stderr: proc.stderrText, out: JSON.parse(proc.stdoutText.trim()), badStatus };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.stderr).toBe('');
  expect(result.code).toBe(0);
  expect(result.badStatus).toBe(400);
  expect(result.out).toEqual({
    p1: '/a/b/c',
    p2: '/a/b',
    codes: ['ENOENT:chdir', 'ENOENT:chdir', 'ERR_INVALID_ARG_TYPE:', 'EACCES'],
    caught: 6,
    fixed: 'yes',
    renameSeen: 200,
  });
});
