import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CONFORMANCE_ROOT || '/work';
const dir = path.join(root, 'direct-ts');
fs.mkdirSync(dir, { recursive: true });

const warnings = [];
process.on('warning', (w) => warnings.push(`${w.name}:${w.message}`));

fs.writeFileSync(
  path.join(dir, 'esm-auto.ts'),
  [
    'export interface Pair { a: number; b: number; }',
    'export type Label = string;',
    'const offset: number = 10;',
    'export function sum(p: Pair): number { return p.a + p.b + offset; }',
  ].join('\n'),
  'utf8',
);

fs.writeFileSync(
  path.join(dir, 'mod.mts'),
  [
    "import { sum, type Pair } from './esm-auto.ts';",
    'const pair: Pair = { a: 15, b: 17 };',
    'export const total: number = sum(pair);',
  ].join('\n'),
  'utf8',
);

fs.writeFileSync(
  path.join(dir, 'helper.cts'),
  [
    'interface Opts { factor: number }',
    'function scale(n: number, opts: Opts): number { return n * opts.factor; }',
    'exports.scale = scale;',
  ].join('\n'),
  'utf8',
);

fs.writeFileSync(
  path.join(dir, 'cjs-auto.ts'),
  'const base: number = 5;\nmodule.exports = { val: base * 3 };\n',
  'utf8',
);

fs.writeFileSync(
  path.join(dir, 'entry.ts'),
  [
    '#!/usr/bin/env node',
    "import { total } from './mod.mts';",
    'const msg: string = `entry:${total}`;',
    'console.log(msg);',
  ].join('\n'),
  'utf8',
);

fs.writeFileSync(
  path.join(dir, 'unsupported-enum.ts'),
  'enum Color { Red = 1 }\nexport const c = Color.Red;\n',
  'utf8',
);

const req = createRequire(path.join(dir, 'probe-caller.cjs'));
const esmAuto = await import(pathToFileURL(path.join(dir, 'esm-auto.ts')).href);
const mts = await import(pathToFileURL(path.join(dir, 'mod.mts')).href);
const ctsReq = req('./helper.cts');
const ctsImp = await import(pathToFileURL(path.join(dir, 'helper.cts')).href);
const cjsAuto = req('./cjs-auto.ts');

let enumErr = null;
try {
  await import(pathToFileURL(path.join(dir, 'unsupported-enum.ts')).href);
} catch (err) {
  enumErr = err?.code ?? err?.name ?? null;
}

let extensionlessErr = null;
try {
  await import(pathToFileURL(path.join(dir, 'esm-auto')).href);
} catch (err) {
  extensionlessErr = err?.code ?? err?.name ?? null;
}

const nmDir = path.join(dir, 'node_modules', 'ts-dep');
fs.mkdirSync(nmDir, { recursive: true });
fs.writeFileSync(path.join(nmDir, 'index.ts'), 'export const n: number = 7;\n', 'utf8');
fs.writeFileSync(
  path.join(nmDir, 'cjs.cts'),
  'const n: number = 8;\nmodule.exports = { n };\n',
  'utf8',
);
fs.writeFileSync(
  path.join(nmDir, 'plain.ts'),
  'const n: number = 9;\nmodule.exports = { n };\n',
  'utf8',
);

let nmEsmErr = null;
try {
  await import(pathToFileURL(path.join(nmDir, 'index.ts')).href);
} catch (err) {
  nmEsmErr = err?.code ?? err?.name ?? null;
}

let nmCtsErr = null;
try {
  req('./node_modules/ts-dep/cjs.cts');
} catch (err) {
  nmCtsErr = err?.code ?? err?.name ?? null;
}

let nmTsCjsErr = null;
try {
  req('./node_modules/ts-dep/plain.ts');
} catch (err) {
  nmTsCjsErr = err?.code ?? err?.name ?? null;
}

const child = spawnSync(process.execPath, [path.join(dir, 'entry.ts')], { encoding: 'utf8' });

console.log(
  JSON.stringify({
    featureTypescript: process.features.typescript,
    esmAutoSum: esmAuto.sum({ a: 1, b: 2 }),
    mtsTotal: mts.total,
    ctsReqScaled: ctsReq.scale(6, { factor: 4 }),
    ctsImpNamed: ctsImp.scale(3, { factor: 7 }),
    ctsImpDefault: ctsImp.default.scale(2, { factor: 9 }),
    cjsAutoVal: cjsAuto.val,
    enumErr,
    extensionlessErr,
    nmEsmErr,
    nmCtsErr,
    nmTsCjsErr,
    childExit: child.status,
    childStdout: (child.stdout ?? '').trim(),
    warningCount: warnings.length,
  }),
);
