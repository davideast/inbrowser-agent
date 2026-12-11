import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('sandbox burst output, streaming pipe past outputBytes, sync stdin > pipeBytes, ipc send+exit, and 2MB thread transfer all succeed cleanly', async ({
  page,
}) => {
  const sandboxPort = Number(process.env.SANDBOX_PORT);
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;
  await page.goto('/');
  const res = await page.evaluate(
    async ({ sbOrigin }) => {
      const { SandboxContainer, BrowserContainer } = (await import(
        '/runtime' + '.js'
      )) as typeof RuntimeModule;

      // Sandbox >1 MiB single write plus trailing write: lossless in stdoutText and streamed.
      const sb = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`);
      let burst: unknown;
      try {
        await sb.writeFile(
          '/burst.cjs',
          `process.stdout.write(""); process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 97)); process.stdout.write("END");`,
        );
        const sp = await sb.spawn('node', ['/burst.cjs']);
        let streamed = 0;
        const pump = (async () => {
          const reader = sp.stdoutStream.getReader();
          for (;;) {
            const r = await reader.read();
            if (r.done) break;
            streamed += r.value.byteLength;
          }
        })();
        const code = await sp.exit;
        await pump;
        burst = {
          code,
          len: sp.stdoutText.length,
          end: sp.stdoutText.slice(-3),
          trunc: sp.stdoutTruncatedBytes,
          streamed,
        };
      } finally {
        await sb.dispose();
      }

      // Small pipe/output overrides exercise backpressure rather than 40MB bulk.
      const bc = await BrowserContainer.boot({
        resources: {
          child: {
            pipeBytes: 64 * 1024,
            outputBytes: 128 * 1024,
            stdinChunkBytes: 4 * 1024 * 1024,
            inputQueueBytes: 256 * 1024,
          },
        },
      });
      let pipeOk = '';
      let syncOk = '';
      let ipcOk = '';
      let threadOk = '';
      try {
        await bc.mount({
          '/prod.cjs': `
          const buf = Buffer.alloc(1024 * 1024, 0x62);
          process.stdout.write(buf);
        `,
          '/cons.cjs': `
          let total = 0;
          process.stdin.on('data', (c) => { total += c.length; });
          process.stdin.on('end', () => console.log('got:' + total));
        `,
          '/sync-child.cjs': `
          const fs = require('node:fs');
          const all = fs.readFileSync(0);
          process.stdout.write('len:' + all.length + ':' + all[0] + ':' + all[all.length - 1]);
        `,
          '/sync-parent.cjs': `
          const cp = require('node:child_process');
          const input = Buffer.alloc(512 * 1024, 0x41);
          input[input.length - 1] = 0x5a;
          const r = cp.spawnSync(process.execPath, ['/sync-child.cjs'], { input });
          console.log(JSON.stringify({ status: r.status, err: r.error && r.error.code, out: r.stdout && r.stdout.toString() }));
          const big = cp.spawnSync(process.execPath, ['/sync-child.cjs'], { input: Buffer.alloc(5 * 1024 * 1024) });
          console.log('big:' + big.status + ':' + (big.error && big.error.code));
        `,
          '/ipc-child.cjs': `
          process.stdout.write('before');
          process.send({ final: true, n: 42 });
          process.exit(0);
        `,
          '/ipc-parent.cjs': `
          const cp = require('node:child_process');
          let ok = 0;
          (async () => {
            for (let i = 0; i < 6; i++) {
              await new Promise((resolve, reject) => {
                const c = cp.fork('/ipc-child.cjs', [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
                let got = false;
                let out = '';
                c.stdout.on('data', (d) => { out += d.toString(); });
                c.on('message', (m) => { if (m && m.final && m.n === 42 && out === 'before') got = true; });
                c.on('exit', (code) => {
                  if (code === 0 && got) { ok++; resolve(); }
                  else reject(new Error('missed:' + got + ':' + out + ':' + code));
                });
                c.on('error', reject);
              });
            }
            console.log('ipc:' + ok);
          })().catch((e) => { console.error(e.message); process.exit(1); });
        `,
          '/worker.cjs': `
          const { parentPort, workerData } = require('node:worker_threads');
          const ab = workerData.ab;
          const v = new Uint8Array(ab);
          v[0] = v[0] + 1;
          parentPort.postMessage({ ab, len: ab.byteLength }, [ab]);
        `,
          '/thread-main.cjs': `
          const { Worker } = require('node:worker_threads');
          const ab = new ArrayBuffer(2 * 1024 * 1024);
          new Uint8Array(ab)[0] = 7;
          const w = new Worker('/worker.cjs', { workerData: { ab }, transferList: [ab] });
          console.log('detached:' + ab.byteLength);
          w.on('message', (m) => {
            console.log('back:' + m.len + ':' + new Uint8Array(m.ab)[0]);
            w.terminate();
          });
        `,
        });

        const run = async (cmd: string, args: string[]) => {
          const p = await bc.spawn(cmd, args);
          const c = await p.exit;
          if (c !== 0) throw new Error(`${args.join(' ')} exited ${c}: ${p.stderrText}`);
          return p.stdoutText.trim();
        };
        pipeOk = await run('sh', ['-c', 'node /prod.cjs | node /cons.cjs']);
        syncOk = await run('node', ['/sync-parent.cjs']);
        ipcOk = await run('node', ['/ipc-parent.cjs']);
        threadOk = await run('node', ['/thread-main.cjs']);
      } finally {
        await bc.teardown();
      }

      return { burst, pipeOk, syncOk, ipcOk, threadOk };
    },
    { sbOrigin },
  );

  expect(res.burst).toEqual({
    code: 0,
    len: 2 * 1024 * 1024 + 3,
    end: 'END',
    trunc: 0,
    streamed: 2 * 1024 * 1024 + 3,
  });
  expect(res.pipeOk).toBe('got:1048576');
  expect(res.syncOk).toContain('"out":"len:524288:65:90"');
  expect(res.syncOk).toContain('big:null:E2BIG');
  expect(res.ipcOk).toBe('ipc:6');
  expect(res.threadOk).toBe('detached:0\nback:2097152:8');
});

test('rejects bad shapes/SAB/leaks; kill, unowned handshake timeout, and watch timeout cleanup are ordered and idempotent', async ({
  page,
}) => {
  const sandboxPort = Number(process.env.SANDBOX_PORT);
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;
  await page.goto('/');
  const res = await page.evaluate(
    async ({ sbOrigin }) => {
      const { SandboxContainer, BrowserContainer } = (await import(
        '/runtime' + '.js'
      )) as typeof RuntimeModule;
      const codeOf = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
          return 'ok';
        } catch (e) {
          const err = e as { code?: unknown; name?: string; kind?: string };
          return `${err.name}:${String(err.code)}${err.kind ? ':' + err.kind : ''}`;
        }
      };

      const bootBad = await codeOf(() =>
        SandboxContainer.boot(`${sbOrigin}/sandbox.html`, {
          bootOptions: { resources: (() => {}) as never },
        }),
      );

      const sb = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`, { rpcTimeoutMs: 5000 });
      let badSpawn = '';
      let sabWrite = '';
      let leakOk = false;
      let afterKillExited = false;
      let k2 = '';
      let killDispose = '';
      let restoreOk = '';
      let rc: unknown;
      try {
        badSpawn = await codeOf(() => sb.spawn('node', ['/x'], { bad: () => {} } as never));
        sabWrite = await codeOf(() =>
          sb.writeFile('/sab', new Uint8Array(new SharedArrayBuffer(4))),
        );

        // View-of-larger-buffer: only the view is written in sandbox.
        const big = new Uint8Array(128);
        big.fill(0x58);
        big.set([1, 2, 3], 10);
        await sb.writeFile('/view', big.subarray(10, 13));
        const rb = await sb.readFile('/view');
        leakOk =
          rb instanceof Uint8Array &&
          rb.byteLength === 3 &&
          rb.buffer.byteLength === 3 &&
          rb[1] === 2;

        rc = await sb.resources();

        await sb.writeFile('/hold.cjs', 'setInterval(() => {}, 1000);');
        const sp = await sb.spawn('node', ['/hold.cjs']);
        let exited = false;
        sp.exit.then(() => {
          exited = true;
        });
        await new Promise((r) => setTimeout(r, 150));
        await sp.kill();
        await Promise.resolve();
        afterKillExited = exited;
        k2 = await codeOf(() => sp.kill());

        // Out-of-band / timeout-style cancel: unwatch queued right after watch.
        const snap = await sb.snapshot();
        const ws = await sb.fs.watch('/');
        await ws.cancel();
        restoreOk = await codeOf(() => sb.restore(snap));

        const sp3 = await sb.spawn('node', ['/hold.cjs']);
        await new Promise((r) => setTimeout(r, 50));
        const kp = codeOf(() => sp3.kill());
        await sb.dispose();
        killDispose = await kp;
      } finally {
        await sb.dispose();
      }

      // Non-owned iframe: timed-out connect with dispose fallback does not wedge host.
      const ifr = document.createElement('iframe');
      ifr.allow = 'cross-origin-isolated';
      ifr.src = `${sbOrigin}/sandbox.html`;
      document.body.append(ifr);
      await new Promise<void>((r) => ifr.addEventListener('load', () => r(), { once: true }));
      await new Promise((r) => setTimeout(r, 200));
      const r1 = await codeOf(() => SandboxContainer.boot(ifr, { connectTimeoutMs: 1 }));
      await new Promise((r) => setTimeout(r, 1200));
      const sb2 = await SandboxContainer.boot(ifr);
      await sb2.dispose();
      ifr.remove();

      // Non-sandbox also rejects SAB on writeFile and uncloneable spawn before attach.
      const bc = await BrowserContainer.boot({});
      let bcBad = '';
      let bcSab = '';
      let bcRc: unknown;
      try {
        bcBad = await codeOf(() => bc.spawn('node', ['/x'], { bad: () => {} } as never));
        bcSab = await codeOf(() => bc.fs.writeFile('/s', new Uint8Array(new SharedArrayBuffer(4))));
        bcRc = await bc.resources();
      } finally {
        await bc.teardown();
      }

      return {
        bootBad,
        badSpawn,
        sabWrite,
        leakOk,
        rc,
        afterKillExited,
        k2,
        killDispose,
        restoreOk,
        r1,
        bcBad,
        bcSab,
        bcRc,
      };
    },
    { sbOrigin },
  );

  expect(res.bootBad).toBe('Error:EINVAL');
  expect(res.badSpawn).toBe('Error:EINVAL');
  expect(res.sabWrite).toBe('Error:EINVAL');
  expect(res.leakOk).toBe(true);
  expect(res.rc).toEqual({ processes: 0, descriptors: 0, listeners: 0 });
  expect(res.afterKillExited).toBe(true);
  expect(res.k2).toBe('ok');
  expect(res.killDispose).toBe('ok');
  expect(res.restoreOk).toBe('ok');
  expect(res.r1).toBe('Error:ETIMEDOUT:channel');
  expect(res.bcBad).toBe('Error:EINVAL');
  expect(res.bcSab).toBe('Error:EINVAL');
  expect(res.bcRc).toEqual({ processes: 0, descriptors: 0, listeners: 0 });
});
