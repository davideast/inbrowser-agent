import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'glob-edge');
fs.mkdirSync(path.join(base, 'src', 'nested'), { recursive: true });
fs.mkdirSync(path.join(base, 'src', '.dotdir'), { recursive: true });
fs.mkdirSync(path.join(base, 'ignored'), { recursive: true });
fs.mkdirSync(path.join(base, '.dotdir'), { recursive: true });

for (const rel of [
  'a.txt',
  'b.txt',
  'c.log',
  'aa.txt',
  'ab.txt',
  'skip.txt',
  '.hidden',
  '.dotdir/secret.txt',
  'src/index.js',
  'src/types.ts',
  'src/nested/util.ts',
  'src/nested/.env',
  'src/.dotdir/secret.txt',
  'ignored/drop.js',
]) {
  fs.writeFileSync(path.join(base, rel), rel);
}

const norm = (list) => list.map((p) => p.replaceAll('\\', '/')).sort();

const braces = norm(fs.globSync('**/*.{js,ts}', { cwd: base }));
const nestedBraces = norm(fs.globSync('{a,{b,c}}.{txt,log}', { cwd: base }));
const extNeg = norm(fs.globSync('!(skip).txt', { cwd: base }));
const extAt = norm(fs.globSync('@(a|b).txt', { cwd: base }));
const extPlus = norm(fs.globSync('+(a).txt', { cwd: base }));
const extOpt = norm(fs.globSync('?(a)b.txt', { cwd: base }));
const charClass = norm(fs.globSync('[ab].txt', { cwd: base }));
const charNeg = norm(fs.globSync('[!a].txt', { cwd: base }));
const qmark = norm(fs.globSync('?.txt', { cwd: base }));
const starNoDot = norm(fs.globSync('*', { cwd: base }));
const explicitDot = norm(fs.globSync('.*', { cwd: base }));
const nestedDot = norm(fs.globSync('**/.env', { cwd: base }));
const nestedDotDir = norm(fs.globSync('**/.dotdir/secret.txt', { cwd: base }));
const hiddenNotMatchedByGlobstar = norm(fs.globSync('**/secret.txt', { cwd: base }));
const dirsOnly = norm(fs.globSync('*/', { cwd: base }));
const patternArray = norm(fs.globSync(['*.log', 'src/*.js'], { cwd: base }));
const excludeFn = norm(
  fs.globSync('**/*.{js,ts}', {
    cwd: base,
    exclude: (p) => p.startsWith('ignored'),
  }),
);
const excludeArr = norm(
  fs.globSync('**/*.{js,ts}', {
    cwd: base,
    exclude: ['ignored/**', '**/util.ts'],
  }),
);
const cwdUrl = norm(fs.globSync('src/*.ts', { cwd: pathToFileURL(base) }));

const dirents = fs
  .globSync('src/*', { cwd: base, withFileTypes: true })
  .map((d) => ({
    name: d.name,
    relParent: path.relative(base, d.parentPath).replaceAll('\\', '/'),
    isFile: d.isFile(),
    isDir: d.isDirectory(),
  }))
  .sort((a, b) => a.name.localeCompare(b.name));

const cbResults = await new Promise((resolve, reject) => {
  fs.glob('**/*.ts', { cwd: base }, (err, matches) => (err ? reject(err) : resolve(norm(matches))));
});

const asyncResults = [];
for await (const match of fs.promises.glob('**/*.{js,ts}', {
  cwd: base,
  exclude: ['ignored/**'],
})) {
  asyncResults.push(match);
}

console.log(
  JSON.stringify({
    braces,
    nestedBraces,
    extNeg,
    extAt,
    extPlus,
    extOpt,
    charClass,
    charNeg,
    qmark,
    starNoDot,
    explicitDot,
    nestedDot,
    nestedDotDir,
    hiddenNotMatchedByGlobstar,
    dirsOnly,
    patternArray,
    excludeFn,
    excludeArr,
    cwdUrl,
    dirents,
    cbResults,
    asyncResults: norm(asyncResults),
  }),
);
