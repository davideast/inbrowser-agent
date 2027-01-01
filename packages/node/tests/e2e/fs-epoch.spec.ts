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

test('keeps loader lookup cache live across turns with zero further kernel calls in main, child process, and worker thread', async ({
  page,
  context,
}) => {
  let patchedKernel = false;
  await context.route(/\/kernel\.js(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const orig = await res.text();
    const withStat = orig.replace(
      /if\(([a-zA-Z_$][\w$]*)\s*===\s*"statSync"\s*\|\|\s*\1\s*===\s*"lstatSync"\)\{/,
      'if($1==="statSync")__kStat++;if($1==="statSync"||$1==="lstatSync"){',
    );
    const withReal = withStat.replace(
      /if\(([a-zA-Z_$][\w$]*)\s*===\s*"realpathSync"\)\{/,
      'if($1==="realpathSync"){__kReal++;',
    );
    const withProbe = withReal.replace(
      /else if\(([a-zA-Z_$][\w$]*)\.op==="fs"&&typeof \1\.method=="string"&&Array\.isArray\(\1\.args\)\)/,
      'else if($1.op==="fs"&&$1.method==="readFileSync"&&$1.args[0]==="/__kcount__")return self.postMessage({id:$1.id,ok:!0,value:JSON.stringify({stat:__kStat,real:__kReal})});else if($1.op==="fs"&&typeof $1.method=="string"&&Array.isArray($1.args))',
    );
    expect(withStat).not.toBe(orig);
    expect(withReal).not.toBe(withStat);
    expect(withProbe).not.toBe(withReal);
    patchedKernel = true;
    await route.fulfill({
      response: res,
      body: `let __kStat=0,__kReal=0;\n${withProbe}`,
    });
  });

  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    const readCounts = async () =>
      JSON.parse(String(await container.fs.readFile('/__kcount__', 'utf8'))) as {
        stat: number;
        real: number;
      };
    try {
      // Guest script that warms require.resolve('demo'), waits for host to snapshot
      // kernel counts, then repeats require.resolve('demo') across 5 separate macrotasks
      // (so a microtask-reset fallback would clear the cache and hit the kernel again).
      const probeLoop = [
        "const readline = require('node:readline');",
        'const rl = readline.createInterface({ input: process.stdin });',
        "require.resolve('demo');",
        "console.log('WARM');",
        "rl.on('line', (cmd) => {",
        "  if (cmd !== 'repeat') return;",
        '  let remaining = 5;',
        '  const step = () => {',
        "    for (let i = 0; i < 4; i++) require.resolve('demo');",
        '    if (--remaining > 0) setTimeout(step, 5);',
        "    else { console.log('DONE'); rl.close(); }",
        '  };',
        '  setTimeout(step, 5);',
        '});',
      ].join('\n');

      const childRunner = [
        "const { spawn } = require('node:child_process');",
        "const readline = require('node:readline');",
        'const child = spawn(process.execPath, ["/app/probe.cjs"], { cwd: "/app", stdio: ["pipe", "pipe", "inherit"] });',
        'const rl = readline.createInterface({ input: process.stdin });',
        "child.stdout.on('data', (d) => process.stdout.write(d));",
        "rl.on('line', (line) => {",
        "  child.stdin.write(line + '\\n');",
        "  if (line === 'repeat') rl.close();",
        '});',
      ].join('\n');

      const threadWorker = [
        "const { parentPort } = require('node:worker_threads');",
        "require.resolve('demo');",
        "parentPort.postMessage('WARM');",
        "parentPort.on('message', (cmd) => {",
        "  if (cmd !== 'repeat') return;",
        '  let remaining = 5;',
        '  const step = () => {',
        "    for (let i = 0; i < 4; i++) require.resolve('demo');",
        '    if (--remaining > 0) setTimeout(step, 5);',
        "    else parentPort.postMessage('DONE');",
        '  };',
        '  setTimeout(step, 5);',
        '});',
      ].join('\n');

      const threadRunner = [
        "const { Worker } = require('node:worker_threads');",
        "const readline = require('node:readline');",
        'const w = new Worker("/app/thread-worker.cjs");',
        'const rl = readline.createInterface({ input: process.stdin });',
        "w.on('message', (m) => {",
        '  console.log(m);',
        "  if (m === 'DONE') { w.terminate(); rl.close(); }",
        '});',
        "rl.on('line', (line) => w.postMessage(line));",
      ].join('\n');

      await container.mount({
        '/app/package.json': JSON.stringify({ name: 'live-cache-e2e', version: '1.0.0' }),
        '/app/node_modules/demo/package.json': JSON.stringify({
          name: 'demo',
          version: '1.0.0',
          main: './index.cjs',
        }),
        '/app/node_modules/demo/index.cjs': 'module.exports = "demo-ok";\n',
        '/app/probe.cjs': probeLoop,
        '/app/child-runner.cjs': childRunner,
        '/app/thread-worker.cjs': threadWorker,
        '/app/thread-runner.cjs': threadRunner,
      });

      const runRole = async (script: string) => {
        const proc = await container.spawn('node', [script], { cwd: '/app', stdin: 'pipe' });
        const waitFor = async (token: string) => {
          const deadline = Date.now() + 15000;
          while (!proc.stdoutText.includes(token)) {
            if (Date.now() > deadline) {
              throw new Error(`Timed out waiting for ${token} in ${script}: ${proc.stdoutText}`);
            }
            await new Promise((r) => setTimeout(r, 15));
          }
        };
        await waitFor('WARM');
        // Pause a tick so any microtask reset would fire before we snapshot.
        await new Promise((r) => setTimeout(r, 20));
        const before = await readCounts();
        const writer = proc.stdin!.getWriter();
        await writer.write(new TextEncoder().encode('repeat\n'));
        await waitFor('DONE');
        const after = await readCounts();
        await writer.close().catch(() => {});
        const code = await proc.exit;
        return {
          code,
          deltaStat: after.stat - before.stat,
          deltaReal: after.real - before.real,
        };
      };

      const main = await runRole('/app/probe.cjs');
      const child = await runRole('/app/child-runner.cjs');
      const thread = await runRole('/app/thread-runner.cjs');
      return { main, child, thread };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(patchedKernel).toBe(true);
  expect(result.main).toEqual({ code: 0, deltaStat: 0, deltaReal: 0 });
  expect(result.child).toEqual({ code: 0, deltaStat: 0, deltaReal: 0 });
  expect(result.thread).toEqual({ code: 0, deltaStat: 0, deltaReal: 0 });
});

test('falls back safely when kernel never writes the fsEpoch buffer', async ({ page, context }) => {
  let strippedStore = false;
  await context.route(/\/kernel\.js(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const orig = await res.text();
    const patched = orig.replace(/,\s*([a-zA-Z_$][\w$]*)\.fsEpoch\)/g, ',void 0)');
    expect(patched).not.toBe(orig);
    strippedStore = true;
    await route.fulfill({ response: res, body: patched });
  });

  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/app/package.json': JSON.stringify({ name: 'stale-kernel-e2e', version: '1.0.0' }),
        '/app/check.cjs': [
          "const fs = require('node:fs');",
          'let missCode = "none";',
          "try { require('./late.cjs'); } catch (e) { missCode = e.code; }",
          "fs.writeFileSync('/app/late.cjs', 'module.exports = \"local-ok\";\\n');",
          "const localLoaded = require('./late.cjs');",
          'let hostMiss = "none";',
          "try { require('./host-late.cjs'); } catch (e) { hostMiss = e.code; }",
          "console.log('WAIT_HOST');",
          'const waitHost = () => {',
          "  try { console.log('RESULT:' + JSON.stringify({ missCode, localLoaded, hostMiss, hostLoaded: require('./host-late.cjs') })); }",
          '  catch { setTimeout(waitHost, 20); }',
          '};',
          'setTimeout(waitHost, 20);',
        ].join('\n'),
      });
      const proc = await container.spawn('node', ['/app/check.cjs'], { cwd: '/app' });
      const deadline = Date.now() + 15000;
      while (!proc.stdoutText.includes('WAIT_HOST')) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for WAIT_HOST');
        await new Promise((r) => setTimeout(r, 15));
      }
      await container.fs.writeFile('/app/host-late.cjs', 'module.exports = "host-ok";\n');
      const code = await proc.exit;
      const line = proc.stdoutText.split('\n').find((l) => l.startsWith('RESULT:')) ?? '';
      return { code, parsed: JSON.parse(line.slice('RESULT:'.length)) };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(strippedStore).toBe(true);
  expect(result).toEqual({
    code: 0,
    parsed: {
      missCode: 'MODULE_NOT_FOUND',
      localLoaded: 'local-ok',
      hostMiss: 'MODULE_NOT_FOUND',
      hostLoaded: 'host-ok',
    },
  });
});
