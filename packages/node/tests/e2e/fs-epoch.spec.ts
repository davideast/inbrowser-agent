import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('loader and WASI see mutations from another process, worker thread, and host container.fs immediately', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/app/package.json': JSON.stringify({ name: 'epoch-e2e', version: '1.0.0' }),
        '/app/host-target.cjs': 'module.exports = "v1";\n',
        '/app/worker-script.cjs': [
          "const fs = require('node:fs');",
          "const { parentPort } = require('node:worker_threads');",
          "fs.writeFileSync('/app/from-thread.cjs', 'module.exports = \"thread-ok\";\\n');",
          "parentPort.postMessage('written');",
        ].join('\n'),
        '/app/cross-thread.cjs': [
          "const { Worker } = require('node:worker_threads');",
          'let missingBefore = false;',
          "try { require('./from-thread.cjs'); } catch (e) { missingBefore = e.code === 'MODULE_NOT_FOUND'; }",
          "const w = new Worker('/app/worker-script.cjs');",
          "w.on('message', () => {",
          "  const loaded = require('./from-thread.cjs');",
          '  console.log(JSON.stringify({ missingBefore, loaded }));',
          '  w.terminate();',
          '});',
        ].join('\n'),
        '/app/cross-proc-reader.cjs': [
          "const readline = require('node:readline');",
          'const rl = readline.createInterface({ input: process.stdin });',
          "rl.on('line', (cmd) => {",
          "  if (cmd === 'check-missing') {",
          '    let code = "ok";',
          "    try { require('./from-proc.cjs'); } catch (e) { code = e.code; }",
          "    console.log('R1:' + code);",
          "  } else if (cmd === 'check-proc') {",
          "    console.log('R2:' + require('./from-proc.cjs'));",
          "  } else if (cmd === 'check-host-1') {",
          "    console.log('H1:' + require('./host-target.cjs'));",
          "  } else if (cmd === 'check-host-2') {",
          "    delete require.cache[require.resolve('./host-target.cjs')];",
          "    console.log('H2:' + require('./host-target.cjs'));",
          '    rl.close();',
          '  }',
          '});',
        ].join('\n'),
        '/app/cross-proc-writer.cjs': [
          "const fs = require('node:fs');",
          "fs.writeFileSync('/app/from-proc.cjs', 'module.exports = \"proc-ok\";\\n');",
        ].join('\n'),
      });

      // 1. Worker thread creates a file after main thread cached ENOENT.
      const threadProc = await container.spawn('node', ['/app/cross-thread.cjs'], { cwd: '/app' });
      const threadCode = await threadProc.exit;
      const threadOut = JSON.parse(threadProc.stdoutText.trim());

      // 2. Another process and host container.fs mutate files while reader stays alive.
      const reader = await container.spawn('node', ['/app/cross-proc-reader.cjs'], {
        cwd: '/app',
        stdin: 'pipe',
      });
      const waitLine = async (prefix: string) => {
        const deadline = Date.now() + 15000;
        while (!reader.stdoutText.includes(prefix)) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${prefix}; got: ${reader.stdoutText}`);
          }
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      const stdinWriter = reader.stdin!.getWriter();
      const sendLine = (line: string) => stdinWriter.write(new TextEncoder().encode(`${line}\n`));
      await sendLine('check-missing');
      await waitLine('R1:');

      const writer = await container.spawn('node', ['/app/cross-proc-writer.cjs'], { cwd: '/app' });
      const writerCode = await writer.exit;

      await sendLine('check-proc');
      await waitLine('R2:');

      await sendLine('check-host-1');
      await waitLine('H1:');

      await container.fs.writeFile('/app/host-target.cjs', 'module.exports = "v2-host";\n');
      await sendLine('check-host-2');
      await waitLine('H2:');
      await stdinWriter.close().catch(() => {});
      const readerCode = await reader.exit;

      return {
        threadCode,
        threadOut,
        writerCode,
        readerCode,
        readerLines: reader.stdoutText.trim().split('\n'),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(result.threadCode).toBe(0);
  expect(result.threadOut).toEqual({ missingBefore: true, loaded: 'thread-ok' });
  expect(result.writerCode).toBe(0);
  expect(result.readerCode).toBe(0);
  expect(result.readerLines).toEqual(['R1:MODULE_NOT_FOUND', 'R2:proc-ok', 'H1:v1', 'H2:v2-host']);
});
