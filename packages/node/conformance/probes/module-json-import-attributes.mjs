import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CONFORMANCE_ROOT || '/work';
const dir = path.join(root, 'json-attrs');
fs.mkdirSync(dir, { recursive: true });

fs.writeFileSync(
  path.join(dir, 'config.json'),
  JSON.stringify({ name: 'demo', count: 3, nested: { ok: true } }),
  'utf8',
);
fs.writeFileSync(path.join(dir, 'bad.json'), '{invalid', 'utf8');
fs.writeFileSync(path.join(dir, 'proto.json'), '{"__proto__":{"polluted":1},"a":2}', 'utf8');
fs.writeFileSync(path.join(dir, 'fresh.json'), '{"ok":true}', 'utf8');
fs.writeFileSync(path.join(dir, 'mod.mjs'), 'export const value = 7;\n', 'utf8');
fs.writeFileSync(path.join(dir, 'fresh.mjs'), 'export const z = 9;\n', 'utf8');
fs.writeFileSync(
  path.join(dir, 'bad-unicode.mjs'),
  "import x from './config.json' with { type: '\\u{110000}' };\nexport default x;\n",
  'utf8',
);
fs.writeFileSync(
  path.join(dir, 'consumer.mjs'),
  [
    "import cfg from './config.json' with { type: 'json' };",
    "import * as ns from './config.json' with { type: \"json\", extra: 'ignored' };",
    "export { default as reexported } from './config.json' with { type: 'json' };",
    'export const sameRef = cfg === ns.default;',
    'export const data = cfg;',
    'export const nsKeys = Object.keys(ns);',
  ].join('\n'),
  'utf8',
);

async function tryImport(file, opts) {
  const url = pathToFileURL(path.join(dir, file)).href;
  try {
    const mod = opts === undefined ? await import(url) : await import(url, opts);
    return { ok: true, def: mod.default };
  } catch (err) {
    return { ok: false, name: err?.name ?? null, code: err?.code ?? null };
  }
}

// Fail first without attribute, then succeed with attribute (ensures failed rejection is not stuck cached).
const missingBefore = await tryImport('config.json');
const emptyWith = await tryImport('config.json', { with: {} });
const wrongType = await tryImport('config.json', { with: { type: 'css' } });
const dynOk = await tryImport('config.json', { with: { type: 'json' } });
const dynExtra = await tryImport('config.json', { with: { type: 'json', custom: 'v' } });
// Fail after successful cache entry when attribute is omitted!
const missingAfter = await tryImport('config.json');
const mjsWithJson = await tryImport('mod.mjs', { with: { type: 'json' } });
const freshMjsExtra = await tryImport('fresh.mjs', { with: { foo: 'bar' } });
const freshJsonExtra = await tryImport('fresh.json', { with: { type: 'json', extra: '1' } });
const protoMod = (
  await import(pathToFileURL(path.join(dir, 'proto.json')).href, { with: { type: 'json' } })
).default;
const protoShape = {
  hasOwnProto: Object.hasOwn(protoMod, '__proto__'),
  protoIsObjectProto: Object.getPrototypeOf(protoMod) === Object.prototype,
  polluted: protoMod.polluted ?? null,
  a: protoMod.a,
};
const badUnicode = await tryImport('bad-unicode.mjs');
const badJson = await tryImport('bad.json', { with: { type: 'json' } });
const nullOpts = await tryImport('config.json', null);
const badWith = await tryImport('config.json', { with: 123 });
const nonStrVal = await tryImport('config.json', { with: { type: 123 } });

const consumer = await import(pathToFileURL(path.join(dir, 'consumer.mjs')).href);
const dynAgain = await import(pathToFileURL(path.join(dir, 'config.json')).href, {
  with: { type: 'json' },
});

console.log(
  JSON.stringify({
    missingBefore,
    emptyWith,
    wrongType,
    dynOk,
    dynExtra,
    missingAfter,
    mjsWithJson,
    freshMjsExtra,
    freshJsonExtra,
    protoShape,
    badUnicode,
    badJson,
    nullOpts,
    badWith,
    nonStrVal,
    staticData: consumer.data,
    reexported: consumer.reexported,
    sameStaticRef: consumer.sameRef,
    sameStaticDynRef: consumer.data === dynAgain.default,
    nsKeys: consumer.nsKeys,
  }),
);
