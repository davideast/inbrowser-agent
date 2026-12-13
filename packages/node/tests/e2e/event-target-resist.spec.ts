import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('kResistStopPropagation protects once/addAbortListener and once cleanup survives stopImmediatePropagation', async ({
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
          import { EventEmitter, once, addAbortListener, getEventListeners, listenerCount } from 'node:events';

          const out = {};

          // 1. once(ee, ev, { signal }) still aborts and unhooks when earlier abort listener stops.
          const ee = new EventEmitter();
          const ac1 = new AbortController();
          let afterUnresisted = 0;
          ac1.signal.addEventListener('abort', (e) => e.stopImmediatePropagation());
          const p1 = once(ee, 'ping', { signal: ac1.signal }).then(() => 'ok', (err) => err.name);
          ac1.signal.addEventListener('abort', () => { afterUnresisted++; });
          ac1.abort();
          out.onceAbort = await p1;
          out.afterUnresisted = afterUnresisted;
          out.eeLeaked = ee.listenerCount('ping') + ee.listenerCount('error');
          out.abortCount = getEventListeners(ac1.signal, 'abort').length;

          // 2. addAbortListener survives prior stop and { handleEvent } / onabort ordering.
          const ac2 = new AbortController();
          const order = [];
          ac2.signal.addEventListener('abort', {
            handleEvent(e) { order.push('obj'); e.stopImmediatePropagation(); },
          });
          addAbortListener(ac2.signal, () => order.push('resisted'));
          ac2.signal.onabort = () => order.push('onabort');
          ac2.abort();
          out.order = order;

          // 3. once:true listener calling stopImmediate still cleans up listener + abort signal.
          const et = new EventTarget();
          const ac3 = new AbortController();
          let ran = 0;
          let later = 0;
          et.addEventListener('x', (e) => { ran++; e.stopImmediatePropagation(); }, { once: true, signal: ac3.signal });
          et.addEventListener('x', () => { later++; }, { once: true });
          const ev = new Event('x');
          et.dispatchEvent(ev);
          out.cancelBubble = ev.cancelBubble;
          out.afterFirst = [ran, later, listenerCount(et, 'x')];
          et.dispatchEvent(new Event('x'));
          out.afterSecond = [ran, later, listenerCount(et, 'x')];

          // 4. once(et, 'y') resists stop and pre-stopped event.
          const et2 = new EventTarget();
          et2.addEventListener('y', (e) => e.stopImmediatePropagation());
          const py = once(et2, 'y');
          const ev2 = new Event('y');
          et2.dispatchEvent(ev2);
          await py;
          const py2 = once(et2, 'y');
          et2.dispatchEvent(ev2);
          await py2;
          out.onceResist = true;

          // 5. Abort cleanup under stopped abort cleans { signal } listener.
          const et3 = new EventTarget();
          const ac4 = new AbortController();
          ac4.signal.addEventListener('abort', (e) => e.stopImmediatePropagation());
          let fired3 = 0;
          et3.addEventListener('z', () => { fired3++; }, { signal: ac4.signal });
          ac4.abort();
          et3.dispatchEvent(new Event('z'));
          out.abortedListener = [fired3, getEventListeners(et3, 'z').length];

          // 6. AbortSignal.timeout with unref behavior: fires when ref work present.
          const tsig = AbortSignal.any([AbortSignal.timeout(10)]);
          const keep = setTimeout(() => {}, 500);
          await once(tsig, 'abort');
          clearTimeout(keep);
          out.timeoutReason = tsig.reason?.name;

          console.log(JSON.stringify(out));
        `,
      });
      const proc = await container.spawn('node', ['/check.mjs']);
      return { exit: await proc.exit, stdout: proc.stdoutText, stderr: proc.stderrText };
    } finally {
      await container.teardown();
    }
  });
  expect(result.stderr).toBe('');
  expect(result.exit).toBe(0);
  expect(JSON.parse(result.stdout.trim())).toEqual({
    onceAbort: 'AbortError',
    afterUnresisted: 0,
    eeLeaked: 0,
    abortCount: 2,
    order: ['obj', 'resisted'],
    cancelBubble: true,
    afterFirst: [1, 0, 1],
    afterSecond: [1, 1, 0],
    onceResist: true,
    abortedListener: [0, 0],
    timeoutReason: 'TimeoutError',
  });
});
