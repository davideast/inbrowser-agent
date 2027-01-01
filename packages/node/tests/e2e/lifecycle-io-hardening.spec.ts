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

test('exits on unconsumed touched pipe and throwing disconnect, bounds slow-consumer ratchet and tiny writes, keeps handled-SIGTERM output lossless, terminates unhandled SIGINT under handled SIGTERM, preserves async readv FIFO, and rejects spoofed SAB per-call', async ({
  page,
}) => {
  const sandboxPort = Number(process.env.SANDBOX_PORT);
  const sbOrigin = `http://sandbox.localhost:${sandboxPort}`;
  await page.goto('/');
  const res = await page.evaluate(
    async ({ sbOrigin }) => {
      const { BrowserContainer, SandboxContainer } = (await import(
        '/runtime' + '.js'
      )) as typeof RuntimeModule;
      const bc = await BrowserContainer.boot({
        resources: { child: { outputBytes: 128 * 1024 } },
      });
      const out: Record<string, string> = {};
      try {
        await bc.mount({
          '/hi.cjs': `console.log('hi');`,
          '/unconsumed.cjs': `
            const cp = require('node:child_process');
            const c = cp.spawn(process.execPath, ['/hi.cjs']);
            c.stdout.on('readable', () => {});
            c.on('exit', (code) => console.log('exit:' + code + ':' + c.stdout.readableLength));
          `,
          '/flood.cjs': `
            const b = Buffer.alloc(65536, 0x7a);
            for (let i = 0; i < 12; i++) process.stdout.write(b);
          `,
          '/slow-parent.cjs': `
            const cp = require('node:child_process');
            const c = cp.spawn(process.execPath, ['/flood.cjs']);
            let total = 0;
            let errCode = '';
            c.stdout.on('data', (chunk) => {
              total += chunk.length;
              c.stdout.pause();
              setTimeout(() => c.stdout.resume(), total === 65536 ? 600 : 10);
            });
            c.on('error', (e) => { errCode = e.code || 'err'; });
            c.on('close', (code) => console.log('slow:' + code + ':' + total + ':' + errCode));
          `,
          '/fork-child.cjs': `
            process.send({ ready: true });
            process.exit(0);
          `,
          '/fork-throw.cjs': `
            const cp = require('node:child_process');
            const order = [];
            process.on('uncaughtException', (e) => order.push('uncaught:' + e.message));
            const c = cp.fork('/fork-child.cjs', [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
            c.on('message', () => order.push('msg:' + c.exitCode));
            c.on('disconnect', () => { order.push('disc:' + c.exitCode); throw new Error('boom'); });
            c.on('exit', (code) => order.push('exit:' + code));
            c.on('close', () => console.log(order.join(',')));
          `,
          '/term-child.cjs': `
            process.on('SIGTERM', () => { process.stdout.write('TERM'); process.exit(0); });
            setTimeout(() => {
              const b = Buffer.alloc(32768, 0x61);
              const start = Date.now();
              let count = 0;
              while (Date.now() - start < 1800) {
                for (let j = 0; j < 8; j++) { process.stdout.write(b); count++; }
                const spin = Date.now();
                while (Date.now() - spin < 40) {}
              }
              process.stderr.write(String(count));
            }, 0);
            setInterval(() => {}, 10000);
          `,
          '/term-parent.cjs': `
            const cp = require('node:child_process');
            const c = cp.spawn(process.execPath, ['/term-child.cjs']);
            let outLen = 0, tail = '', err = '', killed = false;
            c.stdout.on('data', (d) => {
              outLen += d.length;
              tail = (tail + d.toString()).slice(-4);
              if (!killed) { killed = true; c.kill('SIGTERM'); }
            });
            c.stderr.on('data', (d) => { err += d.toString(); });
            c.on('close', (code) => {
              const expected = Number(err) * 32768 + 4;
              console.log('term:' + code + ':' + tail + ':' + (outLen === expected) + ':' + (Number(err) > 0));
            });
          `,
          '/dual-child.cjs': `
            const fs = require('node:fs');
            process.on('SIGTERM', () => {});
            process.stdout.write('go');
            fs.readSync(0, Buffer.alloc(1), 0, 1, null);
          `,
          '/dual-parent.cjs': `
            const cp = require('node:child_process');
            const c = cp.spawn(process.execPath, ['/dual-child.cjs']);
            c.stdout.once('data', () => {
              setTimeout(() => { c.kill('SIGTERM'); c.kill('SIGINT'); }, 20);
            });
            c.on('close', (code, sig) => console.log('dual:' + code + ':' + sig));
          `,
          '/tiny.cjs': `
            for (let i = 0; i < 4000; i++) process.stdout.write('x');
          `,
          '/readv-fifo.cjs': `
            const fs = require('node:fs');
            const b1 = Buffer.alloc(4);
            const b2 = Buffer.alloc(4);
            const got = [];
            fs.read(0, b1, 0, 4, null, (_e, n) => {
              got.push('r1:' + b1.subarray(0, n).toString());
              if (got.length === 2) console.log(got.join(','));
            });
            setTimeout(() => {
              process.stderr.write('R');
              const s = Date.now();
              while (Date.now() - s < 200) {}
              fs.readv(0, [b2], (_e, n) => {
                got.push('rv:' + b2.subarray(0, n).toString());
                if (got.length === 2) console.log(got.join(','));
              });
            }, 5);
          `,
        });

        const run = async (script: string) => {
          const p = await bc.spawn('node', [script]);
          const code = await p.exit;
          if (code !== 0) throw new Error(`${script} exit ${code}: ${p.stderrText}`);
          return p.stdoutText.trim();
        };
        out.unconsumed = await run('/unconsumed.cjs');
        out.slow = await run('/slow-parent.cjs');
        out.forkThrow = await run('/fork-throw.cjs');
        out.term = await run('/term-parent.cjs');
        out.dual = await run('/dual-parent.cjs');

        const tp = await bc.spawn('node', ['/tiny.cjs']);
        const tc = await tp.exit;
        out.tiny = `${tc}:${tp.stdoutText.length}`;

        const rp = await bc.spawn('node', ['/readv-fifo.cjs'], { stdin: 'pipe' });
        const errReader = rp.stderrStream.getReader();
        await errReader.read();
        errReader.releaseLock();
        const writer = rp.stdin!.getWriter();
        await writer.write(new TextEncoder().encode('abcdefgh'));
        await writer.close();
        const rc = await rp.exit;
        out.fifo = `${rc}:${rp.stdoutText.trim()}`;
      } finally {
        await bc.teardown();
      }

      const sb = await SandboxContainer.boot(`${sbOrigin}/sandbox.html`, { rpcTimeoutMs: 5000 });
      try {
        const spoofed = new Uint8Array(new SharedArrayBuffer(4));
        const fake = new ArrayBuffer(4);
        Object.defineProperty(spoofed, 'buffer', { get: () => fake });
        try {
          await sb.writeFile('/x', spoofed);
          out.spoof = 'ok';
        } catch (e) {
          out.spoof = String((e as { code?: unknown }).code);
        }
        // Session must still be usable after rejected spoofed write.
        await sb.writeFile('/ok', new Uint8Array([1, 2]));
        const rb = await sb.readFile('/ok');
        out.spoofAfter = rb instanceof Uint8Array ? `${rb.byteLength}:${rb[0]}` : 'bad';
      } finally {
        await sb.dispose();
      }
      return out;
    },
    { sbOrigin },
  );

  expect(res.unconsumed).toBe('exit:0:3');
  expect(res.slow).toBe(`slow:0:${12 * 65536}:`);
  expect(res.forkThrow).toBe('msg:null,disc:null,uncaught:boom,exit:0');
  expect(res.term).toBe('term:0:TERM:true:true');
  expect(res.dual).toBe('dual:null:SIGINT');
  expect(res.tiny).toBe('0:4000');
  expect(res.fifo).toBe('0:r1:abcd,rv:efgh');
  expect(res.spoof).toBe('EINVAL');
  expect(res.spoofAfter).toBe('2:1');
});

test('runs chained setImmediate without 4ms clamp while preserving microtask order, clear/unref, refTimerCount, and nextTick recovery', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/check.mjs': `
          const trace = [];
          const t0 = performance.now();
          let n = 0;
          const step = () => {
            if (++n < 200) { setImmediate(step); return; }
            const immMs = performance.now() - t0;

            // Sibling immediates must interleave microtasks, and clearImmediate must skip canceled work.
            setImmediate(() => {
              trace.push('i1');
              Promise.resolve().then(() => trace.push('m1'));
            });
            const canceled = setImmediate(() => trace.push('bad'));
            setImmediate(() => {
              trace.push('i2');
              // Verify ref/unref/clear keeps refTimerCount balanced so the process exits cleanly.
              const t = setTimeout(() => trace.push('late-timer'), 5000);
              t.unref();
              t.ref();
              clearTimeout(t);
              setImmediate(() => {}).unref();

              // Verify batched nextTick drains remaining ticks after a handled throw.
              const errors = [];
              process.once('uncaughtException', (err) => errors.push(err.message));
              process.nextTick(() => { trace.push('nt1'); throw new Error('tick-boom'); });
              process.nextTick((v) => {
                trace.push('nt2:' + v);
                console.log(JSON.stringify({ immMs, trace, errors }));
              }, 42);
            });
            clearImmediate(canceled);
          };
          setImmediate(step);
        `,
      });
      const proc = await container.spawn('node', ['/check.mjs']);
      const exitCode = await proc.exit;
      return { exitCode, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown();
    }
  });

  expect(res.exitCode, res.stderr).toBe(0);
  const parsed = JSON.parse(res.stdout) as { immMs: number; trace: string[]; errors: string[] };
  expect(parsed.immMs).toBeLessThan(500);
  expect(parsed.trace).toEqual(['i1', 'm1', 'i2', 'nt1', 'nt2:42']);
  expect(parsed.errors).toEqual(['tick-boom']);
});

test('supports AbortSignal cancellation and validation across spawn, fork, exec, and execFile', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/stay.cjs': 'setInterval(() => {}, 1000);\n',
        '/fast.cjs': 'setTimeout(() => {}, 10);\n',
        '/check.mjs': `
          import assert from 'node:assert/strict';
          import { exec, execFile, fork, spawn } from 'node:child_process';
          import { promisify } from 'node:util';

          const execAsync = promisify(exec);
          const execFileAsync = promisify(execFile);

          assert.throws(() => execAsync('echo hi', { signal: {} }), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
          });
          assert.throws(() => execAsync('echo hi', { signal: () => {} }), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
          });

          await assert.rejects(
            () => execAsync('node /stay.cjs', { signal: AbortSignal.abort('pre-boom') }),
            { name: 'AbortError', cause: 'pre-boom' },
          );

          {
            const ac = new AbortController();
            const p = execFileAsync(process.execPath, ['/stay.cjs'], { signal: ac.signal });
            ac.abort(new Error('mid-boom'));
            await assert.rejects(p, (err) => err?.name === 'AbortError' && err?.cause?.message === 'mid-boom');
          }

          {
            const cp = fork('/stay.cjs', {
              signal: AbortSignal.abort(),
              killSignal: 'SIGKILL',
            });
            const [err, exitArgs] = await Promise.all([
              new Promise((resolve) => cp.once('error', resolve)),
              new Promise((resolve) => cp.once('exit', (code, sig) => resolve([code, sig]))),
            ]);
            assert.strictEqual(err.name, 'AbortError');
            assert.deepStrictEqual(exitArgs, [null, 'SIGKILL']);
          }

          {
            const ac = new AbortController();
            const cp = spawn(process.execPath, ['/stay.cjs'], { signal: ac.signal });
            const errP = new Promise((resolve) => cp.once('error', resolve));
            const exitP = new Promise((resolve) => cp.once('exit', (code, sig) => resolve([code, sig])));
            setTimeout(() => ac.abort('spawn-abort'), 20);
            const [err, exitArgs] = await Promise.all([errP, exitP]);
            assert.strictEqual(err.name, 'AbortError');
            assert.strictEqual(err.cause, 'spawn-abort');
            assert.deepStrictEqual(exitArgs, [null, 'SIGTERM']);
          }

          // Aborting after normal exit does not emit a post-exit error.
          {
            const ac = new AbortController();
            const cp = fork('/fast.cjs', { signal: ac.signal });
            let gotError = false;
            cp.on('error', () => { gotError = true; });
            await new Promise((resolve) => cp.once('exit', () => {
              ac.abort();
              resolve();
            }));
            await new Promise((r) => setTimeout(r, 20));
            assert.strictEqual(gotError, false);
          }

          console.log('ABORT_OK');
        `,
      });
      const proc = await container.spawn('node', ['/check.mjs']);
      return {
        exitCode: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(res.stderr).toBe('');
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe('ABORT_OK');
});

test('process exposes prototype, uptime, ppid, _rawDebug, env.hasOwnProperty, kill/_kill, reallyExit, and numeric spawn args', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/child-info.cjs': `
          if (process.argv[2] === 'rawdebug') {
            process.nextTick = () => { throw new Error('tick-blocked'); };
            process.stderr.write = () => { throw new Error('stderr-write-blocked'); };
            process._rawDebug('raw %s %d', 'ok', 7);
          } else if (process.argv[2] === 'really-exit') {
            process.reallyExit = () => { console.log('really-exited'); };
            process.exit();
          } else if (process.argv[2] === 'self-sigint') {
            process.on('SIGINT', () => {
              process.removeAllListeners('SIGINT');
              process.kill(process.pid, 'SIGINT');
            });
            process.stdin.resume();
            process.kill(process.pid, 'SIGINT');
          } else if (process.argv[2] === 'stay') {
            process.stdout.write('READY\\n');
            setInterval(() => {}, 1000);
          } else {
            console.log(JSON.stringify({
              ppid: process.ppid,
              argvTail: process.argv.slice(2),
              hasOwnEnv: process.env.hasOwnProperty,
              hasOwnFlag: Object.hasOwn(process.env, 'hasOwnProperty'),
            }));
          }
        `,
        '/check.mjs': `
          import assert from 'node:assert/strict';
          import EventEmitter from 'node:events';
          import { spawn, spawnSync } from 'node:child_process';
          import { Worker } from 'node:worker_threads';

          // Prototype, constructor, and non-deletable exitCode error string
          const proto = Object.getPrototypeOf(process);
          assert.ok(process instanceof process.constructor);
          assert.ok(proto instanceof EventEmitter);
          const ctorDesc = Object.getOwnPropertyDescriptor(proto, 'constructor');
          assert.strictEqual(ctorDesc?.value, process.constructor);
          assert.strictEqual(ctorDesc?.writable, true);
          assert.strictEqual(ctorDesc?.enumerable, false);
          assert.strictEqual(ctorDesc?.configurable, true);
          assert.throws(() => { delete process.exitCode; }, /Cannot delete property 'exitCode' of #<process>/);

          // Uptime progression
          const t0 = process.uptime();
          assert.ok(typeof t0 === 'number' && t0 >= 0 && t0 <= 15);
          await new Promise((r) => setTimeout(r, 20));
          assert.ok(process.uptime() > t0);

          // env.hasOwnProperty fallback + child propagation + numeric spawnSync args
          assert.strictEqual(process.env.hasOwnProperty, Object.prototype.hasOwnProperty);
          assert.strictEqual(Object.hasOwn(process.env, 'hasOwnProperty'), false);
          process.env.hasOwnProperty = 'custom-val';
          const syncOut = spawnSync(process.execPath, ['/child-info.cjs', 42, undefined]);
          assert.strictEqual(syncOut.status, 0);
          assert.deepStrictEqual(JSON.parse(syncOut.stdout.toString().trim()), {
            ppid: process.pid,
            argvTail: ['42', 'undefined'],
            hasOwnEnv: 'custom-val',
            hasOwnFlag: true,
          });
          delete process.env.hasOwnProperty;

          // Worker thread shares process.pid and process.ppid
          const workerInfo = await new Promise((resolve, reject) => {
            const w = new Worker("require('worker_threads').parentPort.postMessage({ pid: process.pid, ppid: process.ppid });", { eval: true });
            w.once('message', resolve);
            w.once('error', reject);
          });
          assert.deepStrictEqual(workerInfo, { pid: process.pid, ppid: process.ppid });

          // _rawDebug and reallyExit
          const rawOut = spawnSync(process.execPath, ['/child-info.cjs', 'rawdebug']);
          assert.strictEqual(rawOut.status, 0);
          assert.strictEqual(rawOut.stderr.toString(), 'raw ok 7\\n');

          const reallyOut = spawnSync(process.execPath, ['/child-info.cjs', 'really-exit']);
          assert.strictEqual(reallyOut.status, 0);
          assert.strictEqual(reallyOut.stdout.toString().trim(), 'really-exited');

          // process.kill + process._kill + self SIGINT + child SIGKILL/0
          assert.throws(() => process.kill('SIGTERM'), { code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' });
          assert.throws(() => process.kill(0, 'NOPE'), { code: 'ERR_UNKNOWN_SIGNAL', name: 'TypeError' });
          assert.throws(() => process.kill(0, 987), { code: 'EINVAL', message: 'kill EINVAL' });

          const origKill = process._kill;
          let seen = null;
          process._kill = (pid, sig) => { seen = [pid, sig]; process._kill = origKill; };
          assert.strictEqual(process.kill('0', 'SIGHUP'), true);
          assert.deepStrictEqual(seen, [0, 1]);

          const selfSig = spawn(process.execPath, ['/child-info.cjs', 'self-sigint']);
          const selfSigExit = await new Promise((resolve) => selfSig.once('exit', (code, signal) => resolve({ code, signal })));
          assert.deepStrictEqual(selfSigExit, { code: null, signal: 'SIGINT' });

          const stay = spawn(process.execPath, ['/child-info.cjs', 'stay']);
          await new Promise((resolve) => stay.stdout.once('data', resolve));
          assert.strictEqual(process.kill(stay.pid, 0), true);
          assert.strictEqual(process.kill(stay.pid, 'SIGKILL'), true);
          const stayExit = await new Promise((resolve) => stay.once('exit', (code, signal) => resolve({ code, signal })));
          assert.deepStrictEqual(stayExit, { code: null, signal: 'SIGKILL' });
          assert.throws(() => process.kill(stay.pid, 0), { code: 'ESRCH' });

          console.log('PROCESS_PARITY_OK');
        `,
      });
      const proc = await container.spawn('node', ['/check.mjs']);
      return {
        exitCode: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(res.stderr).toBe('');
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe('PROCESS_PARITY_OK');
});

test('shell expansion, ulimit, --abort-on-uncaught-exception, maxBuffer, and child validation parity', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const { BrowserContainer } = (await import('/runtime' + '.js')) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/abort-child.cjs': `
          process.on('exit', () => {
            console.log('EXIT_HANDLER_RAN');
          });
          throw new Error('boom-abort');
        `,
        '/domain-abort.cjs': `
          const domain = require('domain');
          const d = domain.create();
          d.run(() => {
            throw new Error('domain-unhandled');
          });
        `,
        '/domain-handled.cjs': `
          const domain = require('domain');
          const d = domain.create();
          d.on('error', () => {
            console.log('DOMAIN_CAUGHT');
          });
          d.run(() => {
            throw new Error('domain-handled');
          });
        `,
        '/ipc-echo.cjs': `
          process.on('message', (msg) => {
            if (msg === 'ping') process.exit(0);
          });
        `,
        '/driver.mjs': `
          import assert from 'node:assert/strict';
          import cp from 'node:child_process';

          // 1. Shell variable expansion + ulimit -c 0 + --abort-on-uncaught-exception -> exit 134, no exit listener
          await new Promise((resolve) => {
            cp.exec(
              'ulimit -c 0 && "\${ESCAPED_0}" --abort-on-uncaught-exception "\${ESCAPED_1}" child',
              { env: { ...process.env, ESCAPED_0: process.execPath, ESCAPED_1: '/abort-child.cjs' } },
              (err, stdout, stderr) => {
                assert.ok(err);
                assert.strictEqual(err.code, 134);
                assert.ok(!stdout.includes('EXIT_HANDLER_RAN'));
                assert.match(stderr, /boom-abort/);
                resolve();
              },
            );
          });

          // 2. Direct spawn with --abort_on_uncaught_exception -> null / SIGABRT
          const directAbort = cp.spawn(process.execPath, ['--abort_on_uncaught_exception', '/domain-abort.cjs']);
          const directExit = await new Promise((resolve) =>
            directAbort.once('exit', (code, signal) => resolve({ code, signal })),
          );
          assert.deepStrictEqual(directExit, { code: null, signal: 'SIGABRT' });

          // 3. Domain error handler catches under --abort-on-uncaught-exception cleanly
          const domHandled = cp.spawnSync(process.execPath, ['--abort-on-uncaught-exception', '/domain-handled.cjs'], {
            encoding: 'utf8',
          });
          assert.strictEqual(domHandled.status, 0);
          assert.strictEqual(domHandled.stdout.trim(), 'DOMAIN_CAUGHT');

          // 4. Sync maxBuffer delivers full overflowing chunk on ENOBUFS, and 0 disables limit
          const syncOverflow = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write("abcdefghij")'], {
            maxBuffer: 4,
            encoding: 'utf8',
          });
          assert.strictEqual(syncOverflow.error.code, 'ENOBUFS');
          assert.strictEqual(syncOverflow.stdout, 'abcdefghij');

          const syncZero = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write("abcdefghij")'], {
            maxBuffer: 0,
            encoding: 'utf8',
          });
          assert.strictEqual(syncZero.error, undefined);
          assert.strictEqual(syncZero.stdout, 'abcdefghij');

          // 5. Async exec maxBuffer slices UTF-16 strings without broken surrogates
          await new Promise((resolve) => {
            cp.exec(
              '"\${BIN}" -e "\${CODE}"',
              {
                maxBuffer: 4,
                env: {
                  ...process.env,
                  BIN: process.execPath,
                  CODE: "process.stdout.write('\\\\u4e2d\\\\u6587\\\\u6d4b\\\\u8bd5\\\\n')",
                },
              },
              (err, stdout) => {
                assert.strictEqual(err.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
                assert.strictEqual(stdout, '\\u4e2d\\u6587\\u6d4b\\u8bd5');
                resolve();
              },
            );
          });

          // 6. spawnSync validation + uid EPERM + detached non-existent ENOENT
          const missingDetached = cp.spawnSync('/no/such/cmd', [], { detached: true });
          assert.strictEqual(missingDetached.error.code, 'ENOENT');
          assert.throws(() => cp.spawn('echo', [], { uid: 0 }), /\\bEPERM\\b/);
          assert.strictEqual(cp.spawnSync('echo', [], { uid: 0 }).error.code, 'EPERM');
          assert.throws(() => cp.fork('bad\\0mod'), { code: 'ERR_INVALID_ARG_VALUE' });
          assert.throws(() => cp.fork('/ipc-echo.cjs', [], { argv0: 'x\\0y' }), { code: 'ERR_INVALID_ARG_VALUE' });

          // 7. IPC send handle/options TypeError parity + ChildProcess.prototype.spawn
          const ipcChild = cp.fork('/ipc-echo.cjs');
          assert.throws(() => ipcChild.send(1, {}), { code: 'ERR_INVALID_HANDLE_TYPE' });
          assert.throws(() => ipcChild.send(1, null, 'bad'), { code: 'ERR_INVALID_ARG_TYPE' });
          ipcChild.send('ping');
          const ipcCode = await new Promise((resolve) => ipcChild.once('exit', resolve));
          assert.strictEqual(ipcCode, 0);

          const rawChild = new cp.ChildProcess();
          assert.throws(
            () => rawChild.spawn({ envPairs: null, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }),
            { code: 'ERR_INVALID_ARG_TYPE' },
          );
          rawChild.spawn({ file: process.execPath, args: [process.execPath, '/domain-handled.cjs'], stdio: 'pipe' });
          let rawOut = '';
          rawChild.stdout.setEncoding('utf8');
          rawChild.stdout.on('data', (c) => {
            rawOut += c;
          });
          const rawCode = await new Promise((resolve) => rawChild.once('close', resolve));
          assert.strictEqual(rawCode, 0);
          assert.strictEqual(rawOut.trim(), 'DOMAIN_CAUGHT');

          console.log('SHELL_CHILD_ABORT_PARITY_OK');
        `,
      });
      const proc = await container.spawn('node', ['/driver.mjs']);
      return {
        exitCode: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(res.stderr).toBe('');
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe('SHELL_CHILD_ABORT_PARITY_OK');
});

test('POSIX builtins, argv0 forwarding, Symbol.dispose, advanced serialization, DEP0190, and fork shell parity in Chromium', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const { BrowserContainer } = (await import('/runtime' + '.js')) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      let publicPosixRejected = false;
      try {
        await container.spawn('posix', ['pwd']);
      } catch (err) {
        publicPosixRejected =
          err instanceof Error && (err as Error & { code?: string }).code === 'ENOSYS';
      }

      await container.mount({
        '/tmp/.keep': '',
        '/work/alpha.txt': 'hello ',
        '/work/beta.txt': 'posix\n',
        '/work/argv0-child.cjs': `
          console.log(JSON.stringify({
            argv0: process.argv0,
            execPath: process.execPath,
            title: process.title,
          }));
        `,
        '/work/fork-child.cjs': `
          console.log(JSON.stringify({ arg: process.argv[2], foo: process.env.foo }));
        `,
        '/work/adv-child.cjs': `
          process.on('message', (msg) => {
            process.send(msg);
          });
        `,
        '/work/driver.mjs': `
          import assert from 'node:assert/strict';
          import cp from 'node:child_process';
          import { once } from 'node:events';

          // 1. POSIX builtins directly and via spawnSync / execFile / exec pipelines
          assert.strictEqual(
            cp.spawnSync('pwd', [], { cwd: '/tmp', encoding: 'utf8' }).stdout.trim(),
            '/tmp',
          );
          assert.strictEqual(
            cp.spawnSync('sleep', ['0']).status,
            0,
          );
          const lsOut = cp.spawnSync('ls', [], { cwd: '/work', encoding: 'utf8' }).stdout.trim();
          assert.ok(lsOut.includes('alpha.txt') && lsOut.includes('beta.txt'));
          assert.strictEqual(
            cp.spawnSync('cat', ['alpha.txt', 'beta.txt'], { cwd: '/work', encoding: 'utf8' }).stdout,
            'hello posix\\n',
          );
          assert.strictEqual(
            cp.spawnSync('cat', [], { input: 'sync-stdin' }).stdout.toString('utf8'),
            'sync-stdin',
          );

          await new Promise((resolve, reject) => {
            cp.exec('echo bar | cat', (err, stdout) => {
              if (err) reject(err);
              else {
                assert.strictEqual(stdout.trim(), 'bar');
                resolve();
              }
            });
          });

          // 2. Prototype env + /usr/bin/env
          const protoEnv = Object.setPrototypeOf(
            { ...process.env, HELLO: 'WORLD', NULL: null, UNDEF: undefined },
            { PROTO_VAR: 'FROM_PROTO' },
          );
          const envRes = cp.spawnSync('/usr/bin/env', [], { env: protoEnv, encoding: 'utf8' });
          assert.strictEqual(envRes.status, 0);
          assert.ok(envRes.stdout.includes('HELLO=WORLD\\n'));
          assert.ok(envRes.stdout.includes('PROTO_VAR=FROM_PROTO\\n'));
          assert.ok(envRes.stdout.includes('NULL=null\\n'));
          assert.ok(!envRes.stdout.includes('UNDEF='));

          // 3. cat stdin.readable === false, kill(0) liveness, and [Symbol.dispose]() -> SIGTERM
          const catProc = cp.spawn('cat');
          assert.strictEqual(catProc.stdin.writable, true);
          assert.strictEqual(catProc.stdin.readable, false);
          assert.strictEqual(catProc.kill(0), true);
          assert.strictEqual(typeof catProc[Symbol.dispose], 'function');
          const catExit = new Promise((resolve) =>
            catProc.once('exit', (code, signal) => resolve({ code, signal })),
          );
          catProc[Symbol.dispose]();
          assert.strictEqual(catProc.killed, true);
          assert.deepStrictEqual(await catExit, { code: null, signal: 'SIGTERM' });
          assert.strictEqual(catProc.kill(0), false);

          // 3b. node -pe string output and exec with encoding: null + setEncoding('utf-8')
          const peRes = cp.spawnSync(process.execPath, ['-pe', 'process.env.BAZ'], {
            env: { ...process.env, BAZ: 'buzz' },
            encoding: 'utf8',
          });
          assert.strictEqual(peRes.stdout.trim(), 'buzz');

          await new Promise((resolve) => {
            const c = cp.exec(
              process.execPath +
                ' -e "console.log(Buffer.from([228,184,173,230,150,135,230,181,139,232,175,149]).toString())"',
              { encoding: null, maxBuffer: 10 },
              (err, stdout) => {
                assert.strictEqual(err.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
                assert.strictEqual(stdout, '\\u4e2d\\u6587\\u6d4b\\u8bd5\\n');
                resolve();
              },
            );
            c.stdout.setEncoding('utf8');
          });

          // 4. argv0 forwarding on spawnSync and spawn
          const defaultArgv0 = JSON.parse(
            cp.spawnSync(process.execPath, ['/work/argv0-child.cjs'], { encoding: 'utf8' }).stdout,
          );
          assert.strictEqual(defaultArgv0.argv0, '/bin/node');
          const customArgv0 = JSON.parse(
            cp.spawnSync(process.execPath, ['/work/argv0-child.cjs'], {
              argv0: 'customArgv0',
              encoding: 'utf8',
            }).stdout,
          );
          assert.deepStrictEqual(customArgv0, {
            argv0: 'customArgv0',
            execPath: '/bin/node',
            title: 'customArgv0',
          });

          // 5. spawn DEP0190 + encoding + spawnargs
          const warnings = [];
          process.on('warning', (w) => warnings.push({ name: w.name, code: w.code }));
          const shEcho = cp.spawn('echo', ['quoted'], { encoding: 'utf8', shell: true });
          assert.notStrictEqual(shEcho.spawnfile, 'echo');
          assert.strictEqual(
            shEcho.spawnargs[shEcho.spawnargs.length - 1].replace(/"/g, ''),
            'echo quoted',
          );
          let shEchoOut = '';
          shEcho.stdout.on('data', (d) => {
            shEchoOut += d;
          });
          await once(shEcho, 'close');
          assert.strictEqual(shEchoOut.trim(), 'quoted');
          assert.ok(warnings.some((w) => w.name === 'DeprecationWarning' && w.code === 'DEP0190'));

          // 6. fork({ shell: true }) ignores shell
          const forked = cp.fork('/work/fork-child.cjs', ['$foo'], {
            shell: true,
            env: { ...process.env, foo: 'bar' },
            stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
          });
          let forkOut = '';
          forked.stdout.on('data', (c) => {
            forkOut += c.toString('utf8');
          });
          const [forkCode] = await once(forked, 'close');
          assert.strictEqual(forkCode, 0);
          assert.deepStrictEqual(JSON.parse(forkOut), { arg: '$foo', foo: 'bar' });

          // 7. options.serialization on spawn + validation parity
          assert.throws(
            () => cp.spawn(process.execPath, [], { serialization: 'invalid' }),
            { code: 'ERR_INVALID_ARG_VALUE' },
          );
          assert.throws(
            () => cp.fork('/work/adv-child.cjs', [], { serialization: 'invalid' }),
            { code: 'ERR_INVALID_ARG_VALUE' },
          );
          const adv = cp.spawn(process.execPath, ['/work/adv-child.cjs'], {
            stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
            serialization: 'advanced',
          });
          const circ = { label: 'loop' };
          circ.self = circ;
          adv.send({ buf: Buffer.from('abc'), big: 99n, map: new Map([['k', 1]]), circ });
          const [echoed] = await once(adv, 'message');
          assert.strictEqual(echoed.big, 99n);
          assert.strictEqual(echoed.map.get('k'), 1);
          assert.strictEqual(echoed.circ.self, echoed.circ);
          adv.disconnect();
          await once(adv, 'exit');

          console.log('POSIX_AND_CHILD_PARITY_OK');
        `,
      });
      const proc = await container.spawn('node', ['/work/driver.mjs']);
      return {
        publicPosixRejected,
        exitCode: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(res.publicPosixRejected).toBe(true);
  expect(res.stderr).toContain('[DEP0190] DeprecationWarning:');
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe('POSIX_AND_CHILD_PARITY_OK');
});

test('process env cloning, active resources/requests, kill(0) startup, sourceMapsEnabled, and threadCpuUsage parity', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const { BrowserContainer } = (await import('/runtime' + '.js')) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/work/process-parity.cjs': `
          'use strict';
          const assert = require('node:assert');
          const fs = require('node:fs');
          const { spawn } = require('node:child_process');

          // 1. structuredClone(process.env) and strict empty env key ignore
          process.env.PARITY_KEY = 'hello';
          process.env[''] = 'ignored';
          assert.strictEqual(process.env[''], undefined);
          assert.strictEqual(Object.hasOwn(process.env, ''), false);
          const clonedEnv = structuredClone(process.env);
          assert.strictEqual(Object.getPrototypeOf(clonedEnv), Object.prototype);
          assert.strictEqual(clonedEnv.PARITY_KEY, 'hello');
          assert.deepEqual(clonedEnv, process.env);
          const nestedClone = structuredClone({ env: process.env });
          assert.strictEqual(nestedClone.env.PARITY_KEY, 'hello');
          clonedEnv.PARITY_KEY = 'mutated';
          assert.strictEqual(process.env.PARITY_KEY, 'hello');

          // 2. process._getActiveRequests() and FSReqCallback resource tracking
          const pendingOpens = [];
          for (let i = 0; i < 4; i++) {
            pendingOpens.push(new Promise((resolve, reject) => {
              fs.open(__filename, 'r', (err, fd) => {
                if (err) return reject(err);
                fs.close(fd, (closeErr) => (closeErr ? reject(closeErr) : resolve()));
              });
            }));
          }
          assert.strictEqual(process._getActiveRequests().length, 4);
          assert.strictEqual(
            process.getActiveResourcesInfo().filter((name) => name === 'FSReqCallback').length,
            4,
          );

          // 3. process.getActiveResourcesInfo() tracks Timeout and Immediate lifetimes
          const timeoutCheck = new Promise((resolve) => {
            const t = setTimeout(() => {
              assert.strictEqual(
                process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length >= 1,
                true,
              );
              clearTimeout(t);
              assert.strictEqual(
                process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length,
                0,
              );
              resolve();
            }, 0);
            assert.strictEqual(
              process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length,
              1,
            );
          });
          const immediateCheck = new Promise((resolve) => {
            const im = setImmediate(() => {
              assert.strictEqual(
                process.getActiveResourcesInfo().filter((name) => name === 'Immediate').length,
                0,
              );
              clearImmediate(im);
              resolve();
            });
            assert.strictEqual(
              process.getActiveResourcesInfo().filter((name) => name === 'Immediate').length,
              1,
            );
          });

          // 4. process.sourceMapsEnabled and process.setSourceMapsEnabled validation
          assert.strictEqual(process.sourceMapsEnabled, false);
          assert.strictEqual(process.setSourceMapsEnabled(false), undefined);
          for (const bad of [undefined, null, 1, 'true', {}, () => {}]) {
            assert.throws(() => process.setSourceMapsEnabled(bad), {
              name: 'TypeError',
              code: 'ERR_INVALID_ARG_TYPE',
            });
          }
          // Accepted as a no-op without rewriting stack traces; stays false.
          assert.strictEqual(process.setSourceMapsEnabled(true), undefined);
          assert.strictEqual(process.sourceMapsEnabled, false);
          assert.strictEqual(process.setSourceMapsEnabled(false), undefined);
          assert.strictEqual(process.sourceMapsEnabled, false);

          // 5. process.threadCpuUsage validation and monotonic readings
          const first = process.threadCpuUsage();
          const second = process.threadCpuUsage(first);
          assert.ok(Number.isFinite(first.user) && first.user >= 0 && first.system === 0);
          assert.ok(Number.isFinite(second.user) && second.user >= 0 && second.system === 0);
          assert.ok(Number.isFinite(process.threadCpuUsage(null).user));
          assert.throws(() => process.threadCpuUsage(123), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
          });
          assert.throws(() => process.threadCpuUsage([]), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
          });
          assert.throws(() => process.threadCpuUsage({ user: -1 }), {
            name: 'RangeError',
            code: 'ERR_INVALID_ARG_VALUE',
          });
          assert.throws(() => process.threadCpuUsage({ user: 0, system: 'bad' }), {
            name: 'TypeError',
            code: 'ERR_INVALID_ARG_TYPE',
          });

          // 6. Immediate process.kill(child.pid, 0) succeeds before spawn event, ESRCH after exit
          const cat = spawn('cat');
          assert.strictEqual(process.kill(cat.pid, 0), true);
          const exitCheck = new Promise((resolve, reject) => {
            cat.on('exit', () => {
              try {
                assert.throws(() => process.kill(cat.pid, 0), { code: 'ESRCH' });
                resolve();
              } catch (err) {
                reject(err);
              }
            });
            cat.stdout.on('data', () => {
              process.kill(cat.pid, 'SIGKILL');
            });
            cat.stdin.write('ping');
          });

          Promise.all([...pendingOpens, timeoutCheck, immediateCheck, exitCheck]).then(() => {
            assert.strictEqual(process._getActiveRequests().length, 0);
            console.log('PROCESS_PARITY_OK');
          });
        `,
      });
      const proc = await container.spawn('node', ['/work/process-parity.cjs']);
      return {
        exitCode: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(res.stderr).toBe('');
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe('PROCESS_PARITY_OK');
});

test('child_process stdio ipc slots, handle-stream piping, kill validation, and missing cwd error parity', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const { BrowserContainer } = (await import('/runtime' + '.js')) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/work/ipc-echo.cjs': `
          'use strict';
          process.on('message', (msg) => process.send(msg));
        `,
        '/work/ipc-send.cjs': `
          'use strict';
          process.send('from-stdout-ipc');
        `,
        '/work/child-parity.cjs': `
          'use strict';
          const assert = require('node:assert');
          const { spawn, ChildProcess } = require('node:child_process');
          const { once } = require('node:events');

          (async () => {
            // 1. ChildProcess.kill signal validation
            const k = new ChildProcess();
            k.spawn({
              file: process.execPath,
              args: ['--interactive'],
              cwd: process.cwd(),
              stdio: 'pipe',
            });
            assert.throws(() => k.kill('NOPE'), { name: 'TypeError', code: 'ERR_UNKNOWN_SIGNAL' });
            assert.throws(() => k.kill(999), { name: 'TypeError', code: 'ERR_UNKNOWN_SIGNAL' });
            assert.throws(() => k.kill('SIGWINCH'), { code: 'ENOSYS' });
            assert.strictEqual(k.kill(0), true);
            assert.strictEqual(k.kill(), true);
            await once(k, 'close');

            // 2. Missing cwd emits error and close without exit, leaving pid undefined
            const bad = spawn('pwd', { cwd: 'does-not-exist' });
            assert.strictEqual(bad.pid, undefined);
            let badExited = false;
            bad.on('exit', () => {
              badExited = true;
            });
            const [badErr] = await once(bad, 'error');
            assert.strictEqual(badErr.code, 'ENOENT');
            assert.strictEqual(badExited, false);

            // 3. stdio: ['ipc', 'inherit', 'inherit'] with advanced serialization
            const ipcIn = spawn(process.execPath, ['/work/ipc-echo.cjs'], {
              stdio: ['ipc', 'inherit', 'inherit'],
              serialization: 'advanced',
            });
            assert.strictEqual(ipcIn.stdin, null);
            assert.strictEqual(ipcIn.stdio.length, 3);
            const circ = { ok: true };
            circ.self = circ;
            ipcIn.send({ map: new Map([['k', 1]]), big: 42n, circ });
            const [echoed] = await once(ipcIn, 'message');
            assert.strictEqual(echoed.map.get('k'), 1);
            assert.strictEqual(echoed.big, 42n);
            assert.strictEqual(echoed.circ.self, echoed.circ);
            ipcIn.disconnect();
            const [ipcInCode] = await once(ipcIn, 'exit');
            assert.strictEqual(ipcInCode, 0);

            // 4. stdio: ['inherit', 'ipc', 'inherit'] child-to-parent IPC
            const ipcOut = spawn(process.execPath, ['/work/ipc-send.cjs'], {
              stdio: ['inherit', 'ipc', 'inherit'],
            });
            assert.strictEqual(ipcOut.stdout, null);
            const [sent] = await once(ipcOut, 'message');
            assert.strictEqual(sent, 'from-stdout-ipc');
            const [ipcOutCode] = await once(ipcOut, 'exit');
            assert.strictEqual(ipcOutCode, 0);

            // 5. Merging two child stdouts into a third child's stdin (end: false)
            const sink = spawn('cat', { stdio: ['pipe', 'pipe', 'inherit'] });
            sink.stdout.setEncoding('utf8');
            const src1 = spawn('cat', { stdio: ['pipe', sink.stdin, 'inherit'] });
            const src2 = spawn('cat', { stdio: ['pipe', sink.stdin, 'inherit'] });
            assert.strictEqual(src1.stdout, null);
            assert.strictEqual(src1.stdio[1], null);
            src1.stdin.end('one\\n');
            const [chunk1] = await once(sink.stdout, 'data');
            assert.strictEqual(chunk1, 'one\\n');
            src2.stdin.end('two\\n');
            const [chunk2] = await once(sink.stdout, 'data');
            assert.strictEqual(chunk2, 'two\\n');
            sink.stdin.end('three\\n');
            const [chunk3] = await once(sink.stdout, 'data');
            assert.strictEqual(chunk3, 'three\\n');

            // 6. Piping a readable child stdout directly into another child's stdin
            const upstream = spawn('cat', { stdio: ['pipe', 'pipe', 'inherit'] });
            const downstream = spawn('cat', { stdio: [upstream.stdout, 'pipe', 'inherit'] });
            assert.strictEqual(downstream.stdin, null);
            downstream.stdout.setEncoding('utf8');
            upstream.stdin.end('chained\\n');
            const [chained] = await once(downstream.stdout, 'data');
            assert.strictEqual(chained, 'chained\\n');

            console.log('CHILD_PARITY_OK');
          })().catch((err) => {
            console.error(err);
            process.exit(1);
          });
        `,
      });
      const proc = await container.spawn('node', ['/work/child-parity.cjs']);
      return {
        exitCode: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(res.stderr).toBe('');
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe('CHILD_PARITY_OK');
});

test('os immutability, buffer btoa/atob identity, messaging tags/inspect, structuredClone, queueMicrotask, require cache, and URLPattern parity', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const { BrowserContainer } = (await import('/runtime' + '.js')) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/work/os-globals-parity.cjs': `
          'use strict';
          const assert = require('node:assert');
          const os = require('node:os');
          const buffer = require('node:buffer');
          const fs = require('node:fs');
          const { inspect } = require('node:util');
          const { StringDecoder } = require('node:string_decoder');

          // 1. os.EOL non-writable but configurable, and os.constants.signals immutable
          assert.strictEqual(os.EOL, '\\n');
          assert.throws(() => { os.EOL = 123; }, TypeError);
          Object.defineProperty(os, 'EOL', {
            configurable: true,
            enumerable: true,
            writable: false,
            value: 'custom',
          });
          assert.strictEqual(os.EOL, 'custom');
          assert.throws(() => { os.constants.signals.FOOBAR = 1337; }, TypeError);

          // 2. buffer.atob / btoa identity with globalThis
          assert.strictEqual(buffer.atob, globalThis.atob);
          assert.strictEqual(buffer.btoa, globalThis.btoa);
          assert.throws(() => buffer.atob(), TypeError);
          assert.throws(() => buffer.btoa(), TypeError);

          // 3. BroadcastChannel inspect + messaging Symbol.toStringTag descriptors
          for (const cls of [MessageChannel, MessagePort, BroadcastChannel]) {
            assert.strictEqual(cls.prototype[Symbol.toStringTag], cls.name);
            assert.deepStrictEqual(
              Object.getOwnPropertyDescriptor(cls.prototype, Symbol.toStringTag),
              { configurable: true, enumerable: false, value: cls.name, writable: false },
            );
          }
          const ch = new MessageChannel();
          assert.strictEqual(Object.prototype.toString.call(ch), '[object MessageChannel]');
          assert.strictEqual(Object.prototype.toString.call(ch.port1), '[object MessagePort]');
          ch.port1.close();
          ch.port2.close();
          const bc = new BroadcastChannel('parity');
          assert.strictEqual(Object.prototype.toString.call(bc), '[object BroadcastChannel]');
          assert.throws(() => bc[inspect.custom].call(), { code: 'ERR_INVALID_THIS' });
          assert.strictEqual(inspect(bc, { depth: -1 }), 'BroadcastChannel');
          assert.strictEqual(inspect(bc), "BroadcastChannel { name: 'parity', active: true }");
          bc.close();

          // 4. structuredClone argument validation
          assert.throws(() => structuredClone(), { code: 'ERR_MISSING_ARGS' });
          assert.throws(() => structuredClone(undefined, ''), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.throws(() => structuredClone(undefined, { transfer: null }), {
            code: 'ERR_INVALID_ARG_TYPE',
          });
          assert.strictEqual(structuredClone(undefined, null), undefined);

          // 5. require('fs') honors require.cache while require('node:fs') bypasses it
          const fakeFs = {};
          require.cache.fs = { exports: fakeFs };
          assert.strictEqual(require('fs'), fakeFs);
          assert.strictEqual(require('node:fs'), fs);
          delete require.cache.fs;

          // 6. StringDecoder.prototype.write ERR_INVALID_THIS and URLPattern call guard
          assert.throws(() => StringDecoder.prototype.write(Buffer.from('abc')), {
            code: 'ERR_INVALID_THIS',
          });
          if (typeof URLPattern === 'function') {
            assert.throws(() => URLPattern(), {
              name: 'TypeError',
              code: 'ERR_CONSTRUCT_CALL_REQUIRED',
            });
          }

          // 7. queueMicrotask validation, zero-arg invocation, and uncaughtException routing
          for (const bad of [undefined, null, 0, 'x = 5']) {
            assert.throws(() => queueMicrotask(bad), { code: 'ERR_INVALID_ARG_TYPE' });
          }
          const uncaught = [];
          process.on('uncaughtException', (err) => uncaught.push(err.message));
          queueMicrotask(function () {
            assert.strictEqual(arguments.length, 0);
          }, 'ignored');
          queueMicrotask(() => {
            throw new Error('qm-boom');
          });
          process.on('exit', () => {
            assert.deepStrictEqual(uncaught, ['qm-boom']);
          });
          console.log('OS_AND_GLOBALS_PARITY_OK');
        `,
      });
      const proc = await container.spawn('node', ['/work/os-globals-parity.cjs']);
      return {
        exitCode: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(res.stderr).toBe('');
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe('OS_AND_GLOBALS_PARITY_OK');
});

test('IncomingMessage _addHeaderLines merge, duplexPair destroy, outOfRange separators, console diagnostics channels, and ReadableStream.from parity', async ({
  page,
}) => {
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const { BrowserContainer } = (await import('/runtime' + '.js')) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/work/tail-parity.cjs': `
          'use strict';
          const assert = require('node:assert');
          const { IncomingMessage } = require('node:http');
          const { duplexPair } = require('node:stream');
          const fs = require('node:fs');
          const { channel } = require('node:diagnostics_channel');

          // 1. IncomingMessage._addHeaderLines merges into existing headers
          const im = new IncomingMessage();
          im.headers = { key1: 'value1' };
          im._addHeaderLines(['key2', 'value2'], 2);
          assert.deepStrictEqual(im.headers, { key1: 'value1', key2: 'value2' });

          // 2. duplexPair destroys peer without forwarding error
          const [sideA, sideB] = duplexPair();
          let sideAErr;
          let sideBErr = false;
          let sideBClosed = false;
          sideA.on('error', (err) => {
            sideAErr = err.message;
          });
          sideB.on('error', () => {
            sideBErr = true;
          });
          sideB.on('close', () => {
            sideBClosed = true;
          });
          sideA.resume();
          sideB.resume();
          sideA.destroy(new Error('pair-boom'));

          // 3. outOfRange uses numeric separators for integers > 2**32
          assert.throws(
            () => fs.createWriteStream('/work/unused.txt', { start: Number.MAX_SAFE_INTEGER + 1 }),
            {
              code: 'ERR_OUT_OF_RANGE',
              message:
                'The value of "start" is out of range. It must be >= 0 && <= 9007199254740991. Received 9_007_199_254_740_992',
            },
          );

          // 4. ReadableStream.from iterator validation
          assert.throws(
            () => ReadableStream.from({ [Symbol.iterator]: () => 42 }),
            { name: 'TypeError', code: 'ERR_INVALID_STATE' },
          );
          ReadableStream.from({ [Symbol.iterator]: () => function iterFn() {} });

          // 5. console.* publishes mutable args to diagnostics_channel before formatting
          const seen = [];
          for (const method of ['log', 'info', 'debug', 'warn', 'error']) {
            const payload = { ok: false };
            channel('console.' + method).subscribe((args) => {
              seen.push(method);
              args[0].ok = true;
            });
            console[method](payload);
            assert.strictEqual(payload.ok, true);
          }
          assert.deepStrictEqual(seen, ['log', 'info', 'debug', 'warn', 'error']);

          setImmediate(() => {
            assert.strictEqual(sideAErr, 'pair-boom');
            assert.strictEqual(sideBErr, false);
            assert.strictEqual(sideA.destroyed, true);
            assert.strictEqual(sideB.destroyed, true);
            assert.strictEqual(sideBClosed, true);
            process.stdout.write('TAIL_PARITY_OK\\n');
          });
        `,
      });
      const proc = await container.spawn('node', ['/work/tail-parity.cjs']);
      return {
        exitCode: await proc.exit,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });

  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain('TAIL_PARITY_OK');
  expect(res.stdout).toContain('{ ok: true }');
  expect(res.stderr).toContain('{ ok: true }');
});

test('missing or failing sync-wait-worker.js surfaces a fast EASSET naming the file', async ({
  page,
}) => {
  await page.route('**/sync-wait-worker.js', (route) =>
    route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }),
  );
  await page.goto('/');
  const missing = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/sync-caller.cjs': "require('node:child_process').spawnSync('node', ['-e', '1']);\n",
      });
      const started = performance.now();
      const proc = await container.spawn('node', ['/sync-caller.cjs']);
      const exitCode = await proc.exit;
      return {
        exitCode,
        elapsedMs: performance.now() - started,
        stderr: proc.stderrText,
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(missing.exitCode).not.toBe(0);
  expect(missing.elapsedMs).toBeLessThan(3000);
  expect(missing.stderr).toContain('EASSET');
  expect(missing.stderr).toContain('sync-wait-worker.js');

  await page.unroute('**/sync-wait-worker.js');
  await page.route('**/sync-wait-worker.js', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/javascript; charset=utf-8',
      body: 'throw new Error("sync-helper-pre-handshake-boom");\n',
    }),
  );
  const broken = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/sync-caller.cjs': "require('node:child_process').spawnSync('node', ['-e', '1']);\n",
      });
      const started = performance.now();
      const proc = await container.spawn('node', ['/sync-caller.cjs']);
      const exitCode = await proc.exit;
      return {
        exitCode,
        elapsedMs: performance.now() - started,
        stderr: proc.stderrText,
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(broken.exitCode).not.toBe(0);
  expect(broken.elapsedMs).toBeLessThan(3000);
  expect(broken.stderr).toContain('EASSET');
  expect(broken.stderr).toContain('sync-wait-worker.js');

  // An uncaught async error inside sync-wait-worker.js while the parent is
  // blocked in Atomics.wait must still wake the parent with a fault error.
  await page.unroute('**/sync-wait-worker.js');
  await page.route('**/sync-wait-worker.js', async (route) => {
    const resp = await route.fetch();
    const body = await resp.text();
    await route.fulfill({
      response: resp,
      body:
        body +
        "\nself.addEventListener('message', (ev) => { if (ev.data && ev.data.type === 'run') setTimeout(() => { throw new Error('helper-mid-run-boom'); }, 20); });\n",
    });
  });
  const midRunCrash = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/sync-mid-crash.cjs': `
          const { spawnSync } = require('node:child_process');
          const r = spawnSync('node', ['-e', 'setTimeout(() => {}, 10000)']);
          console.log(JSON.stringify({ status: r.status, code: r.error && r.error.code, msg: r.error && r.error.message }));
        `,
      });
      const started = performance.now();
      const proc = await container.spawn('node', ['/sync-mid-crash.cjs']);
      const exitCode = await proc.exit;
      return {
        exitCode,
        elapsedMs: performance.now() - started,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText.trim(),
      };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(midRunCrash.exitCode).toBe(0);
  expect(midRunCrash.elapsedMs).toBeLessThan(3000);
  const parsedCrash = JSON.parse(midRunCrash.stdout) as {
    status: number | null;
    code: string;
    msg: string;
  };
  expect(parsedCrash.status).toBeNull();
  expect(parsedCrash.code).toBe('EIO');
  expect(parsedCrash.msg).toContain('helper-mid-run-boom');
});
