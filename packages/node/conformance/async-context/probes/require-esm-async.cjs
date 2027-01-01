'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const mod = require('./async-mod.mjs');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const [a, b] = await Promise.all([
    als.run('rA', async () => ({
      def: await mod.default(cur),
      named: await mod.runNamed(cur),
      hoisted: mod.hoistedCtor,
      defName: mod.default.name,
    })),
    als.run('rB', async () => ({
      def: await mod.default(cur),
      named: await mod.runNamed(cur),
    })),
  ]);
  console.log(JSON.stringify({ a, b, count: mod.count }));
}

main();
