import { als, cur } from './store.mjs';

const tlaLog = [];
for await (const x of [Promise.resolve('t1'), 't2']) {
  tlaLog.push(x + ':' + cur());
}

const dyn = await als.run('importer', async () => {
  const m = await import('./tla-child.mjs');
  const afterImport = cur();
  const defRes = await m.default();
  return {
    child: m.recorded,
    defName: m.default.name,
    defCtor: Object.getPrototypeOf(m.default).constructor.name,
    defRes,
    afterImport,
  };
});

console.log(JSON.stringify({ tlaLog, dyn, outside: cur() }));
