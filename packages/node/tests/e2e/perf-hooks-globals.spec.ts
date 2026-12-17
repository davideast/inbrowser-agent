import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('eager perf_hooks globals, top-level imports, worker elu diffs, and advisory cpuUsage/resourceUsage', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/global-only.mjs': `
          import assert from 'node:assert/strict';

          // Before any perf_hooks import, globals expose Node surface and function observation.
          assert.equal(typeof performance.timerify, 'function');
          assert.equal(typeof performance.eventLoopUtilization, 'function');
          assert.equal(typeof performance.markResourceTiming, 'function');
          assert.equal(performance.nodeTiming.entryType, 'node');
          assert.deepEqual(performance.getEntriesByType('resource'), []);

          const seen = [];
          const obs = new PerformanceObserver((list) => {
            assert.ok(list instanceof PerformanceObserverEntryList);
            for (const e of list.getEntries()) seen.push(e.entryType + ':' + e.name);
          });
          obs.observe({ entryTypes: ['function', 'mark', 'gc'] });
          const fn = performance.timerify(function add(a, b) { return a + b; });
          assert.equal(fn(2, 3), 5);
          performance.mark('m1');
          assert.deepEqual(seen, []);
          await new Promise((r) => setImmediate(r));
          assert.deepEqual(seen.sort(), ['function:add', 'mark:m1']);
          obs.disconnect();

          const ph = await import('node:perf_hooks');
          assert.equal(globalThis.PerformanceObserver, ph.PerformanceObserver);
          assert.equal(globalThis.PerformanceObserverEntryList, ph.PerformanceObserverEntryList);
          assert.equal(performance.timerify, ph.timerify);
          assert.equal(performance.eventLoopUtilization, ph.eventLoopUtilization);
          const { timerify, eventLoopUtilization } = ph;
          assert.equal(typeof timerify, 'function');
          assert.equal(typeof eventLoopUtilization().utilization, 'number');

          // Advisory cpuUsage and resourceUsage.
          const c0 = process.cpuUsage();
          assert.deepEqual(Object.keys(c0), ['user', 'system']);
          assert.ok(c0.user >= 0 && c0.system === 0);
          const c1 = process.cpuUsage(c0);
          assert.ok(c1.user >= 0 && c1.system === 0);
          assert.ok(process.cpuUsage(null).user >= 0);
          assert.throws(() => process.cpuUsage(1), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.throws(() => process.cpuUsage({}), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.throws(() => process.cpuUsage({ user: -1, system: 0 }), {
            name: 'RangeError',
            code: 'ERR_INVALID_ARG_VALUE',
          });
          assert.throws(() => process.cpuUsage({ user: 0, system: Infinity }), {
            name: 'RangeError',
            code: 'ERR_INVALID_ARG_VALUE',
          });

          const ru = process.resourceUsage();
          assert.equal(Object.keys(ru).length, 16);
          assert.ok(ru.userCPUTime >= 0);
          assert.equal(ru.systemCPUTime, 0);
          assert.equal(ru.voluntaryContextSwitches, 0);

          // Worker elu math and falsy args.
          const { Worker } = await import('node:worker_threads');
          const w = new Worker('setTimeout(() => {}, 20)', { eval: true });
          const wu = w.performance.eventLoopUtilization(null);
          assert.ok(wu.active >= 0);
          const wneg = w.performance.eventLoopUtilization({ idle: 1, active: 2 }, { idle: 2, active: 7 });
          assert.equal(wneg.idle, -1);
          assert.equal(wneg.active, -5);
          assert.ok(Math.abs(wneg.utilization - 5 / 6) < 1e-9);
          await new Promise((r) => w.once('exit', r));

          // Overflow eld resolution must not busy-exceed and must unref.
          const eld = ph.monitorEventLoopDelay({ resolution: 3_000_000_000 });
          eld.enable();
          await new Promise((r) => setTimeout(r, 30));
          assert.equal(eld.exceeds, 0);
          assert.equal(eld.count, 0);
          eld[Symbol.dispose]();
          assert.equal(eld.disable(), false);

          // measure detail, milestone measure names, nodeTiming.uvMetricsInfoBigInt, and inspect.
          const util = await import('node:util');
          const dm = performance.measure('detail-only', { detail: 'trace-detail' });
          assert.ok(util.inspect(dm).includes('trace-detail'));
          const nm = performance.measure('boot-span', 'nodeStart', 'bootstrapComplete');
          assert.equal(nm.startTime, 0);
          assert.ok(performance.nodeTiming.v8Start > performance.nodeTiming.nodeStart);
          assert.ok(performance.nodeTiming.environment > performance.nodeTiming.v8Start);
          assert.ok(performance.nodeTiming.bootstrapComplete > performance.nodeTiming.environment);
          assert.equal(typeof performance.nodeTiming.uvMetricsInfoBigInt.loopCount, 'bigint');
          assert.equal(
            Object.hasOwn(JSON.parse(JSON.stringify(performance)).nodeTiming, 'uvMetricsInfoBigInt'),
            false,
          );

          // Worker timeOrigin matches parent process (including nested workers) and uvMetricsInfo increments.
          const tw = new Worker(\`
            const { parentPort, Worker } = require('node:worker_threads');
            const { performance } = require('node:perf_hooks');
            setImmediate(() => {
              const inner = new Worker("require('node:worker_threads').parentPort.postMessage(performance.timeOrigin);", { eval: true });
              inner.once('message', (innerOrigin) => {
                parentPort.postMessage({
                  timeOrigin: performance.timeOrigin,
                  innerOrigin,
                  loopCount: performance.nodeTiming.uvMetricsInfoBigInt.loopCount,
                });
              });
            });
          \`, { eval: true });
          const twInfo = await new Promise((resolve) => tw.once('message', resolve));
          assert.equal(twInfo.timeOrigin, performance.timeOrigin);
          assert.equal(twInfo.innerOrigin, performance.timeOrigin);
          assert.ok(twInfo.loopCount > 0n);
          await new Promise((r) => tw.once('exit', r));

          // Real eventLoopUtilization idle accumulation and Histogram cloning/QRDE/SWH checks.
          await new Promise((r) => setTimeout(r, 10));
          assert.ok(performance.eventLoopUtilization().idle > 0);
          const hist = ph.createHistogram({ highest: 1000, halfLife: 8, threshold: 50 });
          hist.record(42);
          const mc = new MessageChannel();
          const clonedHist = await new Promise((resolve) => {
            mc.port1.onmessage = (ev) => resolve(ev.data);
            mc.port2.postMessage(hist);
          });
          mc.port1.close();
          clonedHist.record(100);
          assert.equal(hist.max, 100);
          const snap = hist.snapshot();
          const snapClone = structuredClone(snap);
          assert.equal(snapClone.count, 2);
          assert.equal(snapClone.record, undefined);
          const restored = ph.importHistogram(hist.export());
          assert.equal(restored.max, 100);
          const qrdeRes = await hist.qrde({ bins: 4, dequantize: 'none' });
          assert.equal(qrdeRes.count, 2n);
          const swh = ph.createSlidingWindowHistogram({ chunks: 2, recordsPerChunk: 2, highest: 100 });
          assert.throws(() => structuredClone(swh), { name: 'DataCloneError' });
          assert.throws(() => new ph.PerformanceEntry(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });
          assert.throws(() => new ph.PerformanceResourceTiming(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });

          // process.env Proxy semantics.
          const sym = Symbol('env');
          process.env.ENV_TEST = undefined;
          assert.equal(process.env.ENV_TEST, 'undefined');
          delete process.env.ENV_TEST;
          assert.equal(process.env.ENV_TEST, undefined);
          assert.equal(process.env[sym], undefined);
          assert.throws(() => { process.env[sym] = '1'; }, TypeError);
          assert.throws(() => { process.env.ENV_TEST = sym; }, TypeError);
          assert.throws(() => Object.defineProperty(process.env, 'ENV_DEF', { value: 'x' }), {
            code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY',
          });

          // FileHandle.readableWebStream standard + BYOB reading.
          const { open } = await import('node:fs/promises');
          const fh = await open('/global-only.mjs', 'r');
          const dec = new TextDecoder();
          let streamed = '';
          for await (const chunk of fh.readableWebStream()) streamed += dec.decode(chunk);
          assert.ok(streamed.includes('PERF_OK'));
          assert.throws(() => fh.readableWebStream(), { code: 'ERR_INVALID_STATE' });
          await fh.close();

          console.log('PERF_OK');
        `,
      });

      const proc = await container.spawn('node', ['/global-only.mjs']);
      return {
        exit: await proc.exit,
        stdout: proc.stdoutText,
        stderr: proc.stderrText,
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.stderr).toBe('');
  expect(result.exit).toBe(0);
  expect(result.stdout.trim()).toBe('PERF_OK');
});
