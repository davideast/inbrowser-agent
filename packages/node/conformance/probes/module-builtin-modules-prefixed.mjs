import { builtinModules, isBuiltin } from 'node:module';
const prefixed = builtinModules.filter((m) => m.startsWith('node:')).sort();
console.log(
  JSON.stringify({
    prefixed,
    isSqlite: isBuiltin('node:sqlite'),
    isTest: isBuiltin('node:test'),
    isBareSqlite: isBuiltin('sqlite'),
  }),
);
