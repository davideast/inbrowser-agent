'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const vm = require('node:vm');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor;
const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;

async function main() {
  const out = {};

  // 1. Direct eval creating an async function capturing local binding.
  out.directEval = await als.run('de', async () => {
    const local = 'L';
    // biome-ignore lint/security/noGlobalEval: intentionally tests direct eval
    const fn = eval('(async () => { await null; return local + ":" + cur(); })');
    return await fn();
  });

  // 2. Indirect eval and globalThis.eval.
  globalThis.__probeCur = cur;
  try {
    out.indirectEval = await als.run('ie', async () => {
      // biome-ignore lint/security/noGlobalEval: intentionally tests indirect eval
      // biome-ignore lint/style/noCommaOperator: (0, eval) is the standard indirect eval form
      const fn1 = (0, eval)('(async () => { await null; return globalThis.__probeCur(); })');
      // biome-ignore lint/security/noGlobalEval: intentionally tests globalThis.eval
      const fn2 = globalThis.eval('(async () => { await null; return globalThis.__probeCur(); })');
      return [await fn1(), await fn2()];
    });
  } finally {
    delete globalThis.__probeCur;
  }

  // 3. new Function, new AsyncFunction (with strict, for-await, try/catch, trailing comment/map).
  const viaFn = new Function(
    'cur',
    'return (async () => { await Promise.resolve(); return cur(); })();',
  );
  const viaAf = new AsyncFunction(
    'cur',
    [
      '"use strict";',
      'const acc = [];',
      'for await (const x of [1, Promise.resolve(2)]) acc.push(x + ":" + cur());',
      'try { await Promise.reject(new Error("e")); } catch (e) { acc.push(e.message + ":" + cur()); }',
      'return acc;',
      '//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbXSwibWFwcGluZ3MiOiIifQ==',
    ].join('\n'),
  );
  const viaAgf = new AsyncGeneratorFunction(
    'cur',
    'await null; yield "g1:" + cur(); yield "g2:" + cur();',
  );
  const viaGf = new GeneratorFunction('x', 'yield x + 1;');

  out.ctors = await als.run('ct', async () => {
    const g = [];
    for await (const v of viaAgf(cur)) g.push(v);
    return {
      fn: await viaFn(cur),
      af: await viaAf(cur),
      agf: g,
      gf: [...viaGf(4)],
      afCtor: Object.getPrototypeOf(viaAf).constructor.name,
      agfCtor: Object.getPrototypeOf(viaAgf).constructor.name,
    };
  });

  // 4. vm.runInThisContext and vm.runInNewContext.
  out.vmThis = await als.run('vmt', async () => {
    const fn = vm.runInThisContext('(async (cur) => { await null; return cur(); })');
    return await fn(cur);
  });
  try {
    out.vmNew = await als.run('vmn', async () => {
      const fn = vm.runInNewContext('(async (cur) => { await null; return cur(); })', {});
      return await fn(cur);
    });
  } catch (err) {
    out.vmNewErr = { name: err?.name ?? null, code: err?.code ?? null };
  }

  console.log(JSON.stringify(out));
}

main();
