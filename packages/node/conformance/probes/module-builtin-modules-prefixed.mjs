import { builtinModules, isBuiltin } from 'node:module';

const prefixed = builtinModules.filter((m) => m.startsWith('node:'));
console.log(
  JSON.stringify({
    count: builtinModules.length,
    isFrozen: Object.isFrozen(builtinModules),
    prefixed,
    tail: builtinModules.slice(-4),
    isSqlite: isBuiltin('node:sqlite'),
    isBareSqlite: isBuiltin('sqlite'),
    isDoublePrefixedSqlite: isBuiltin('node:node:sqlite'),
    isTest: isBuiltin('node:test'),
    isBareTest: isBuiltin('test'),
    isTestReporters: isBuiltin('node:test/reporters'),
    isBareTestReporters: isBuiltin('test/reporters'),
    isSea: isBuiltin('node:sea'),
    isBareSea: isBuiltin('sea'),
    isFs: isBuiltin('fs'),
    isPrefixedFs: isBuiltin('node:fs'),
    isDoublePrefixedFs: isBuiltin('node:node:fs'),
  }),
);
