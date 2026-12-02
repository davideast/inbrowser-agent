import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'pkg-conds');
const pkgDir = path.join(base, 'node_modules', 'demo-pkg');
fs.mkdirSync(path.join(pkgDir, 'features'), { recursive: true });
fs.mkdirSync(path.join(base, 'src'), { recursive: true });

fs.writeFileSync(
  path.join(base, 'package.json'),
  JSON.stringify({
    name: 'consumer',
    type: 'module',
    imports: {
      '#priv': {
        node: {
          import: './src/priv-esm.mjs',
          require: './src/priv-cjs.cjs',
        },
        default: './src/priv-default.mjs',
      },
      '#util/*': './src/*.mjs',
    },
  }),
  'utf8',
);
fs.writeFileSync(path.join(base, 'src', 'priv-esm.mjs'), "export const kind = 'esm';\n", 'utf8');
fs.writeFileSync(
  path.join(base, 'src', 'priv-cjs.cjs'),
  "module.exports = { kind: 'cjs' };\n",
  'utf8',
);
fs.writeFileSync(
  path.join(base, 'src', 'priv-default.mjs'),
  "export const kind = 'default';\n",
  'utf8',
);
fs.writeFileSync(
  path.join(base, 'src', 'math.mjs'),
  'export const double = (n) => n * 2;\n',
  'utf8',
);

fs.writeFileSync(
  path.join(pkgDir, 'package.json'),
  JSON.stringify({
    name: 'demo-pkg',
    exports: {
      '.': {
        node: {
          import: './esm.mjs',
          require: './cjs.cjs',
        },
        default: './fallback.cjs',
      },
      './feat/*': './features/*.mjs',
    },
  }),
  'utf8',
);
fs.writeFileSync(path.join(pkgDir, 'esm.mjs'), "export const mode = 'pkg-esm';\n", 'utf8');
fs.writeFileSync(path.join(pkgDir, 'cjs.cjs'), "module.exports = { mode: 'pkg-cjs' };\n", 'utf8');
fs.writeFileSync(
  path.join(pkgDir, 'fallback.cjs'),
  "module.exports = { mode: 'fallback' };\n",
  'utf8',
);
fs.writeFileSync(path.join(pkgDir, 'secret.mjs'), 'export const hidden = true;\n', 'utf8');
fs.writeFileSync(
  path.join(pkgDir, 'features', 'alpha.mjs'),
  "export const feat = 'alpha';\n",
  'utf8',
);

fs.writeFileSync(
  path.join(base, 'runner.mjs'),
  [
    "import { createRequire } from 'node:module';",
    "import { mode } from 'demo-pkg';",
    "import { feat } from 'demo-pkg/feat/alpha';",
    "import { kind } from '#priv';",
    "import { double } from '#util/math';",
    'const req = createRequire(import.meta.url);',
    'const cjsPkg = req("demo-pkg");',
    'const cjsPriv = req("#priv");',
    'async function errCode(fn) {',
    '  try { await fn(); return null; } catch (e) { return e?.code ?? e?.name ?? null; }',
    '}',
    'export const result = {',
    '  esmPkgMode: mode,',
    '  cjsPkgMode: cjsPkg.mode,',
    '  subpathFeat: feat,',
    '  esmPrivKind: kind,',
    '  cjsPrivKind: cjsPriv.kind,',
    '  privPattern: double(21),',
    '  unexportedEsm: await errCode(() => import("demo-pkg/secret.mjs")),',
    '  unexportedCjs: await errCode(() => req("demo-pkg/secret.mjs")),',
    '  missingImportEsm: await errCode(() => import("#missing")),',
    '  missingImportCjs: await errCode(() => req("#missing")),',
    '};',
  ].join('\n'),
  'utf8',
);

const { result } = await import(pathToFileURL(path.join(base, 'runner.mjs')).href);
console.log(JSON.stringify(result));
