import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('propagates AsyncLocalStorage and AsyncResource across async/await, timers, and concurrent HTTP requests', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot({
      asyncContext: 'experimental',
    });
    try {
      await container.mount({
        '/store.cjs': `
          const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks');
          const store = new AsyncLocalStorage();
          module.exports = { store, AsyncResource };
        `,
        '/server.mjs': `
          import http from 'node:http';
          import { createRequire } from 'node:module';
          const req = createRequire(import.meta.url);
          const { store, AsyncResource } = req('./store.cjs');

          async function stepOne() {
            await new Promise((r) => setTimeout(r, 10));
            return store.getStore()?.reqId;
          }

          http.createServer((request, response) => {
            const url = new URL(request.url, 'http://localhost');
            const reqId = url.searchParams.get('id') || 'none';
            const delay = Number(url.searchParams.get('delay') || '5');
            store.run({ reqId }, async () => {
              const resource = new AsyncResource('DeferredCheck');
              const first = await stepOne();
              setTimeout(() => {
                const viaTimer = store.getStore()?.reqId;
                const viaResource = resource.runInAsyncScope(() => store.getStore()?.reqId);
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ reqId, first, viaTimer, viaResource }));
              }, delay);
            });
          }).listen(3000);
        `,
      });

      const proc = await container.spawn('node', ['/server.mjs']);
      const baseUrl = await container.preview(3000);

      const requests = [
        fetch(`${baseUrl}?id=req-A&delay=25`).then((r) => r.json()),
        fetch(`${baseUrl}?id=req-B&delay=5`).then((r) => r.json()),
        fetch(`${baseUrl}?id=req-C&delay=15`).then((r) => r.json()),
        fetch(`${baseUrl}?id=req-D&delay=10`).then((r) => r.json()),
      ];
      const replies = await Promise.all(requests);

      proc.kill();
      await proc.exit;
      return { stderr: proc.stderrText, replies };
    } finally {
      await container.teardown();
    }
  });

  expect(result.stderr).toBe('');
  expect(result.replies).toEqual([
    { reqId: 'req-A', first: 'req-A', viaTimer: 'req-A', viaResource: 'req-A' },
    { reqId: 'req-B', first: 'req-B', viaTimer: 'req-B', viaResource: 'req-B' },
    { reqId: 'req-C', first: 'req-C', viaTimer: 'req-C', viaResource: 'req-C' },
    { reqId: 'req-D', first: 'req-D', viaTimer: 'req-D', viaResource: 'req-D' },
  ]);
});

test('does not leak withScope/enterWith across reused http and interval resources, nor disable across request scopes', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot({
      asyncContext: 'experimental',
    });
    try {
      await container.mount({
        '/server.mjs': `
          import http from 'node:http';
          import { AsyncLocalStorage } from 'node:async_hooks';
          const store = new AsyncLocalStorage();
          const ivSeen = [];
          let ivCount = 0;
          const iv = setInterval(() => {
            ivSeen.push(store.getStore() ?? null);
            if (ivCount++ === 0) store.enterWith('iv-leak');
            if (ivCount >= 3) clearInterval(iv);
          }, 2);
          http.createServer(async (req, res) => {
            const url = new URL(req.url, 'http://localhost');
            if (url.pathname === '/iv') {
              while (ivCount < 3) await new Promise((r) => setTimeout(r, 5));
              res.end(JSON.stringify(ivSeen));
              return;
            }
            const pre = store.getStore() ?? null;
            const id = url.searchParams.get('id');
            let post;
            {
              using _sc = store.withScope(id);
              if (id === 'disable') store.disable();
              await new Promise((r) => setTimeout(r, id === 'slow' ? 40 : 5));
              post = store.getStore() ?? null;
            }
            res.end(JSON.stringify({ id, pre, post, after: store.getStore() ?? null }));
          }).listen(3001);
        `,
      });
      const proc = await container.spawn('node', ['/server.mjs']);
      const base = await container.preview(3001);
      const r1 = await fetch(`${base}?id=ctx-1`).then((r) => r.json());
      const slow = fetch(`${base}?id=slow`).then((r) => r.json());
      await new Promise((r) => setTimeout(r, 10));
      const dis = await fetch(`${base}?id=disable`).then((r) => r.json());
      const slowRes = await slow;
      const iv = await fetch(`${base}iv`).then((r) => r.json());
      proc.kill();
      await proc.exit;
      return { stderr: proc.stderrText, r1, dis, slowRes, iv };
    } finally {
      await container.teardown();
    }
  });

  expect(result.stderr).toBe('');
  expect(result.r1).toEqual({ id: 'ctx-1', pre: null, post: 'ctx-1', after: null });
  expect(result.dis).toEqual({ id: 'disable', pre: null, post: null, after: null });
  expect(result.slowRes).toEqual({ id: 'slow', pre: null, post: 'slow', after: null });
  expect(result.iv).toEqual([null, null, null]);
});

test('preserves import attributes and esnext syntax through experimental async lowering', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot({
      asyncContext: 'experimental',
    });
    try {
      await container.mount({
        '/data.json': '{"answer": 42}',
        '/entry.mjs': `
          import data from './data.json' with { type: 'json' };
          import { AsyncLocalStorage } from 'node:async_hooks';
          const als = new AsyncLocalStorage();
          async function dynLoad() {
            const mod = await import('./data.json', { with: { type: 'json' } });
            return [mod.default.answer, als.getStore()];
          }
          class C {
            #v = data.answer;
            async #m() { await 0; return this.#v; }
            #f = async () => 2;
            static async #sm() { return 3; }
            static chk = Object.getPrototypeOf(this.#sm).constructor.name;
            async *[Symbol.asyncIterator]() { yield als.getStore(); }
            async run() {
              const out = [];
              for await (const val of this) out.push(val);
              return {
                m: await this.#m(),
                ctor: Object.getPrototypeOf(this.#m).constructor.name,
                gen: Object.getPrototypeOf(C.prototype[Symbol.asyncIterator]).constructor.name,
                names: [this.#f.name, this.#m.name],
                out,
              };
            }
          }
          let lf = null;
          lf ??= async () => /[\\p{ASCII}--[a-z]]/v.test('A');
          const badNew = (() => {
            try { new dynLoad(); return false; } catch (err) { return err instanceof TypeError; }
          })();
          const [dyn, inst] = await als.run('ok', () => Promise.all([dynLoad(), new C().run()]));
          process.stdout.write(JSON.stringify({
            staticVal: data.answer,
            dyn,
            chk: C.chk,
            inst,
            lfName: lf.name,
            vFlag: await lf(),
            badNew,
          }));
        `,
        '/cjs.cjs': `
          async function go() {
            const m = await import('./data.json', { with: { type: 'json' } });
            process.stdout.write(String(m.default.answer));
          }
          go();
        `,
      });
      const esm = await container.spawn('node', ['/entry.mjs']);
      const esmExit = await esm.exit;
      const cjs = await container.spawn('node', ['/cjs.cjs']);
      const cjsExit = await cjs.exit;
      return {
        esmExit,
        esmOut: esm.stdoutText,
        esmErr: esm.stderrText,
        cjsExit,
        cjsOut: cjs.stdoutText,
        cjsErr: cjs.stderrText,
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.esmErr).toBe('');
  expect(result.esmExit).toBe(0);
  expect(JSON.parse(result.esmOut)).toEqual({
    staticVal: 42,
    dyn: [42, 'ok'],
    chk: 'AsyncFunction',
    inst: {
      m: 42,
      ctor: 'AsyncFunction',
      gen: 'AsyncGeneratorFunction',
      names: ['#f', '#m'],
      out: ['ok'],
    },
    lfName: 'lf',
    vFlag: true,
    badNew: true,
  });
  expect(result.cjsErr).toBe('');
  expect(result.cjsExit).toBe(0);
  expect(result.cjsOut).toBe('42');
});

test('keeps Function and intrinsic function constructors constructible with new under experimental asyncContext', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot({
      asyncContext: 'experimental',
    });
    try {
      await container.mount({
        '/check.cjs': `
          const { AsyncLocalStorage } = require('node:async_hooks');
          const store = new AsyncLocalStorage();
          const sum = new Function('a', 'b', 'return a + b')(1, 2);
          const called = Function('a', 'b', 'return a + b')(1, 2);
          const viaContext = new Function(
            'store',
            'return store.run("ctx-ok", async () => { await Promise.resolve(); return store.getStore(); })',
          );
          const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
          const asyncConstructed = new AsyncFn(
            'store',
            'await Promise.resolve(); return store.getStore();',
          );
          Promise.all([
            viaContext(store),
            store.run('async-ctor-ok', () => asyncConstructed(store)),
          ]).then(([fromFunction, fromAsyncFunction]) => {
            process.stdout.write(
              JSON.stringify({ sum, called, fromFunction, fromAsyncFunction }),
            );
          });
        `,
      });

      const proc = await container.spawn('node', ['/check.cjs']);
      const exitCode = await proc.exit;
      return {
        exitCode,
        stdout: proc.stdoutText,
        stderr: proc.stderrText,
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    sum: 3,
    called: 3,
    fromFunction: 'ctx-ok',
    fromAsyncFunction: 'async-ctor-ok',
  });
});

test('boots experimental asyncContext in-process with no wasm or compiler worker', async ({
  context,
  page,
}) => {
  const unexpectedRequests: string[] = [];
  const workerUrls: string[] = [];
  context.on('request', (req) => {
    const url = req.url();
    if (/\.wasm(?:\?|$)/.test(url) || url.includes('context-compiler-worker')) {
      unexpectedRequests.push(url);
    }
  });
  page.on('worker', (w) => workerUrls.push(w.url()));
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const runtime = (await import(runtimeUrl)) as typeof RuntimeModule & Record<string, unknown>;
    const { BrowserContainer } = runtime;
    let removedOptCode: string | null = null;
    try {
      await BrowserContainer.boot({
        asyncContext: 'experimental',
        contextCompilerWasmURL: '/unused.wasm',
      } as never);
    } catch (err) {
      removedOptCode = (err as { code?: string })?.code ?? 'ERR';
    }
    const container = await BrowserContainer.boot({ asyncContext: 'experimental' });
    try {
      await container.mount({
        '/check.mjs': `
          import { AsyncLocalStorage } from 'node:async_hooks';
          const als = new AsyncLocalStorage();
          async function* gen() {
            await using _r = null;
            yield als.getStore();
          }
          const out = await als.run('in-proc', async () => (await gen().next()).value);
          console.log(out);
        `,
      });
      const proc = await container.spawn('node', ['/check.mjs']);
      const exitCode = await proc.exit;
      return {
        exitCode,
        stdout: proc.stdoutText.trim(),
        stderr: proc.stderrText,
        hasVersionExport: 'CONTEXT_ESBUILD_WASM_VERSION' in runtime,
        removedOptCode,
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.hasVersionExport).toBe(false);
  expect(result.removedOptCode).toBe('EINVAL');
  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe('in-proc');
  expect(unexpectedRequests).toEqual([]);
  expect(workerUrls.filter((u) => u.includes('context-compiler'))).toEqual([]);
  expect(workerUrls.map((u) => new URL(u).pathname).sort()).toEqual(['/kernel.js', '/process.js']);
});

test('survives async stack overflow without hangs, unhandled rejections, or ALS leaks', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot({ asyncContext: 'experimental' });
    try {
      await container.mount({
        '/overflow.cjs': `
          const { AsyncLocalStorage } = require('node:async_hooks');
          const als = new AsyncLocalStorage();
          const unhandled = [];
          process.on('unhandledRejection', (r) => unhandled.push(r?.name || String(r)));

          async function arec() { return arec(); }
          async function awrec() { return await awrec(); }
          async function awrecParam(a = 1) { return await awrecParam(a); }
          async function leaf() { await 0; return 1; }
          async function leafUndef() { await undefined; return 1; }
          async function leafThrow() { if (false) await 0; throw new Error('x'); }
          async function leafParam(a = 1) { await 0; return a; }
          async function leafParamThrow(a = (() => { throw new Error('p'); })()) { await 0; return a; }
          async function leafPending(p) { return await p; }

          function dive(n, fn, arg) {
            if (n <= 0) return fn(arg);
            return dive(n - 1, fn, arg);
          }

          async function main() {
            const direct = [];
            for (const fn of [arec, awrec, awrecParam]) {
              const p = als.run('D', () => fn());
              const name = await Promise.race([
                p.then(() => 'ok', (e) => e.name),
                new Promise((r) => setTimeout(() => r('HUNG'), 1000)),
              ]);
              direct.push(name);
            }
            function measureEdge(name, fn) {
              let lo = 0, hi = 40000;
              while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                let rel;
                const arg = name === 'leafPending' ? new Promise((r) => { rel = r; }) : undefined;
                try {
                  const p = dive(mid, fn, arg);
                  p.then(() => {}, () => {});
                  lo = mid;
                } catch {
                  hi = mid - 1;
                }
                if (rel) rel(1);
              }
              return lo;
            }
            // Warm up dive so each sweep straddles the compiled stack boundary.
            for (let i = 0; i < 40; i++) {
              try { dive(2000, () => 1); } catch {}
            }
            await new Promise((r) => setTimeout(r, 10));

            let hung = 0;
            let alsLeaks = 0;
            let syncThrows = 0;
            let settledCount = 0;
            const cases = [
              ['leaf', leaf],
              ['leafUndef', leafUndef],
              ['leafThrow', leafThrow],
              ['leafParam', leafParam],
              ['leafParamThrow', leafParamThrow],
              ['leafPending', leafPending],
              ['arec', arec],
              ['awrec', awrec],
              ['awrecParam', awrecParam],
            ];
            for (const [name, fn] of cases) {
              const edge = measureEdge(name, fn);
              for (let d = Math.max(0, edge - 25); d <= edge + 25; d++) {
                const useAls = d % 2 === 0;
                let rel;
                const arg = name === 'leafPending' ? new Promise((r) => { rel = r; }) : undefined;
                let p;
                try {
                  p = useAls ? als.run('S', () => dive(d, fn, arg)) : dive(d, fn, arg);
                } catch {
                  syncThrows++;
                  if (rel) rel(1);
                  if (als.getStore() !== undefined) alsLeaks++;
                  continue;
                }
                if (als.getStore() !== undefined) alsLeaks++;
                let settled = false;
                p.then(() => { settled = true; }, () => { settled = true; });
                if (rel) rel(1);
                await new Promise((r) => setTimeout(r, 0));
                if (settled) settledCount++;
                else hung++;
              }
            }
            await new Promise((r) => setTimeout(r, 30));
            console.log(JSON.stringify({ direct, hung, alsLeaks, syncThrows, settledCount, unhandled }));
          }
          main();
        `,
      });
      const proc = await container.spawn('node', ['/overflow.cjs']);
      const exitCode = await proc.exit;
      return { exitCode, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown();
    }
  });

  expect(pageErrors).toEqual([]);
  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  const parsed = JSON.parse(result.stdout) as {
    direct: string[];
    hung: number;
    alsLeaks: number;
    syncThrows: number;
    settledCount: number;
    unhandled: string[];
  };
  expect(parsed.direct).toEqual(['RangeError', 'RangeError', 'RangeError']);
  expect(parsed.hung).toBe(0);
  expect(parsed.alsLeaks).toBe(0);
  expect(parsed.syncThrows).toBeGreaterThan(0);
  expect(parsed.settledCount).toBeGreaterThan(0);
  expect(parsed.unhandled).toEqual([]);
});

test('exposes passthrough AsyncResource and EventEmitterAsyncResource in default mode while rejecting ALS activation and createHook with ENOSYS', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/check.mjs': `
          import { AsyncLocalStorage, AsyncResource, createHook } from 'node:async_hooks';
          import { EventEmitterAsyncResource } from 'node:events';

          class CustomRes extends AsyncResource {
            constructor() { super('CustomRes'); }
          }
          const res = new CustomRes();
          const scoped = res.runInAsyncScope(function (x) { return this.base + x; }, { base: 10 }, 5);
          const bound = AsyncResource.bind((a, b) => a * b, 'Mul');
          const ee = new EventEmitterAsyncResource({ name: 'DemoEE' });
          let seen = null;
          ee.on('ping', (v) => { seen = v; });
          ee.emit('ping', 'pong');
          ee.emitDestroy();

          const als = new AsyncLocalStorage({ defaultValue: 7, name: 'def' });
          const catchCode = (fn) => {
            try { fn(); return null; } catch (e) { return e?.code ?? e?.name ?? 'ERR'; }
          };
          console.log(JSON.stringify({
            scoped,
            bound: bound(3, 4),
            seen,
            eeIdOk: typeof ee.asyncId === 'number' && ee.asyncId >= 2,
            alsDefault: als.getStore(),
            alsRun: catchCode(() => als.run(1, () => {})),
            alsBind: catchCode(() => AsyncLocalStorage.bind(() => {})),
            alsSnapshot: catchCode(() => AsyncLocalStorage.snapshot()),
            createHook: catchCode(() => createHook({})),
          }));
        `,
      });
      const proc = await container.spawn('node', ['/check.mjs']);
      const exitCode = await proc.exit;
      return { exitCode, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown();
    }
  });

  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    scoped: 15,
    bound: 12,
    seen: 'pong',
    eeIdOk: true,
    alsDefault: 7,
    alsRun: 'ENOSYS',
    alsBind: 'ENOSYS',
    alsSnapshot: 'ENOSYS',
    createHook: 'ENOSYS',
  });
});

test('preserves constructing AsyncLocalStorage for Response AsyncIterable bodies', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot({
      asyncContext: 'experimental',
    });
    try {
      await container.mount({
        '/check.mjs': `
          import { AsyncLocalStorage } from 'node:async_hooks';
          const als = new AsyncLocalStorage();
          const r1 = als.run('ctor', () => new Response({
            async *[Symbol.asyncIterator]() {
              yield String(als.getStore());
              await Promise.resolve();
              yield ':' + String(als.getStore());
            },
          }));
          const inOther = await als.run('read', () => r1.text());
          const r2 = als.run('ctor', () => new Response({
            [Symbol.asyncIterator]() {
              let i = 0;
              return {
                async next() {
                  return i++ ? { done: true } : { value: String(als.getStore()), done: false };
                },
              };
            },
          }));
          const outside = await r2.text();
          console.log(JSON.stringify({ inOther, outside, ct: r1.headers.get('content-type') }));
        `,
      });
      const proc = await container.spawn('node', ['/check.mjs']);
      const exitCode = await proc.exit;
      return { exitCode, stdout: proc.stdoutText.trim(), stderr: proc.stderrText };
    } finally {
      await container.teardown();
    }
  });

  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    inOther: 'ctor:ctor',
    outside: 'ctor',
    ct: null,
  });
});
