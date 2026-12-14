import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('console and format route through v24 inspect: sparse truncation, bigint/map/cause, spoof/hook/revoked safety', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/check.cjs': `
          const util = require('node:util');
          console.log(new Array(1_000_000_000));
          console.log(123n, -0, [Symbol('x')], new Map([[1, 2]]));
          const err = new Error('top', { cause: new Error('inner-cause-marker') });
          console.log(err);
          const ar = [1]; ar['01'] = 'non-index';
          console.log(ar);
          console.log({ [Symbol.toStringTag]: 'Date' });
          const legacy = { inspect() { return this; }, ok: true };
          console.log(legacy);
          const custom = Symbol.for('nodejs.util.inspect.custom');
          console.log(util.inspect({ c: { [custom]() { return this; }, x: { y: 1 } } }, { depth: 0 }));
          const a = {}; const b = { [custom]() { return a; } }; a[custom] = () => b;
          try { console.log(a); } catch (e) { console.log('cycle-caught', e.name); }
          const circ = { inner: { [custom]() { return this; } } };
          circ.inner.back = circ;
          console.log(circ);
          const bad = { get constructor() { throw new Error('boom'); } };
          console.log(bad);
          const rev = Proxy.revocable(() => {}, {});
          rev.revoke();
          console.log(rev.proxy, util.types.isAsyncFunction(rev.proxy), util.types.isProxy(rev.proxy));
          console.table([{ big: new Uint8Array(100) }]);
          console.log('DONE');
        `,
      });
      const proc = await container.spawn('node', ['/check.cjs']);
      const code = await proc.exit;
      return { code, out: proc.stdoutText, err: proc.stderrText };
    } finally {
      await container.teardown();
    }
  });
  expect(result.err).toBe('');
  expect(result.code).toBe(0);
  expect(result.out).toContain('<1000000000 empty items>');
  expect(result.out).toContain('123n -0 [ Symbol(x) ] Map(1) { 1 => 2 }');
  expect(result.out).toContain('inner-cause-marker');
  expect(result.out).toContain('[cause]:');
  expect(result.out).toContain('at Object.eval');
  expect(result.out).toContain("'01': 'non-index'");
  expect(result.out).toContain("Symbol(Symbol.toStringTag): 'Date'");
  expect(result.out).toContain('ok: true');
  expect(result.out).toContain('{ c: [Object] }');
  expect(result.out).toContain('[Circular *1]');
  expect(result.out).toContain('<Revoked Proxy> false true');
  expect(result.out).toContain('more items');
  expect(result.out).toContain('DONE\n');
});
