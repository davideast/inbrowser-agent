import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const defaultSrcRoot = fileURLToPath(new URL('../src', import.meta.url));
const root = process.argv[2] ? path.resolve(process.argv[2]) : defaultSrcRoot;
const failures = [];
const graph = new Map();

// Bare builtin-colliding names supplied by dev-dep browser shims or
// `scripts/node-internal-plugin.mjs` aliases into the worker-side bundles.
const allowedBareShims = new Set([
  'buffer',
  'events',
  'process',
  'stream',
  'string_decoder',
  'url',
  'util',
]);
const nodeBuiltins = new Set(
  builtinModules.map((name) => name.replace(/^node:/, '').split('/')[0]),
);

function resolveLocal(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec).replace(/\.[cm]?[jt]s$/, '');
  for (const ext of ['.ts', '.mts', '.js', '.mjs']) {
    if (existsSync(base + ext))
      return path
        .relative(root, base + ext)
        .split(path.sep)
        .join('/');
  }
  for (const ext of ['.ts', '.js']) {
    const idx = path.join(base, `index${ext}`);
    if (existsSync(idx)) return path.relative(root, idx).split(path.sep).join('/');
  }
  return null;
}

async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walk(filename);
      continue;
    }
    if (!/\.[cm]?[jt]s$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
    const file = path.relative(root, filename).split(path.sep).join('/');
    const edges = new Set();
    graph.set(file, edges);
    const source = ts.createSourceFile(
      file,
      await readFile(filename, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    function checkImport(name) {
      if (name.startsWith('./') || name.startsWith('../')) {
        const local = resolveLocal(filename, name);
        if (local === null) failures.push(`${file}: unresolved relative import ${name}`);
        else if (local.startsWith('..')) failures.push(`${file}: import escapes src root ${name}`);
        else {
          edges.add(local);
          if (local === 'kernel.ts' && file !== 'kernel.ts')
            failures.push(`${file}: kernel must run across the worker boundary`);
        }
        return;
      }
      if (name.startsWith('node:')) {
        failures.push(`${file}: Node-host import ${name}`);
        return;
      }
      const head = name.split('/')[0];
      if (nodeBuiltins.has(head) && !allowedBareShims.has(head))
        failures.push(`${file}: bare Node builtin import ${name} lacks an approved shim`);
      if (head === 'memfs' && file !== 'kernel.ts')
        failures.push(`${file}: only kernel owns memfs`);
    }
    function visit(node) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        checkImport(node.moduleSpecifier.text);
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          node.expression.getText(source) === 'require')
      ) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) checkImport(arg.text);
        else if (!(file === 'loader.ts' && node.expression.kind === ts.SyntaxKind.ImportKeyword))
          failures.push(`${file}: nonliteral host imports cannot be checked`);
      }
      if (
        (ts.isCallExpression(node) &&
          (node.expression.getText(source) === 'eval' ||
            node.expression.getText(source) === 'Function')) ||
        (ts.isNewExpression(node) && node.expression.getText(source) === 'Function')
      ) {
        if (file !== 'loader.ts') failures.push(`${file}: guest evaluation belongs in loader.ts`);
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'globalThis' &&
        (node.name.text === 'eval' || node.name.text === 'Function') &&
        file !== 'loader.ts' &&
        file !== 'context-compiler.ts'
      ) {
        failures.push(`${file}: globalThis.${node.name.text} outside loader/context-compiler`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

await walk(root);

// Host/runtime, service-worker, and sandbox-host entry closures must not pull
// guest process or builtin/loader code into same-page or SW bundles (guest
// Workers are loaded as separate built chunks via `new Worker(new URL(...))`).
const guestInternal = (file) =>
  file === 'process.ts' ||
  file === 'loader.ts' ||
  file === 'sync-esm.ts' ||
  file === 'fs.ts' ||
  file === 'http.ts' ||
  file === 'child-process.ts' ||
  file === 'sync-wait-worker.ts' ||
  file === 'worker-threads.ts' ||
  file === 'context-compiler.ts' ||
  file === 'context-native-await.ts' ||
  file.startsWith('builtins/') ||
  file.startsWith('node-internal/') ||
  file.startsWith('test-runner/');
for (const entry of [
  'index.ts',
  'service-worker.ts',
  'sw.ts',
  'sandbox-host.ts',
  'sandbox-client.ts',
  'kernel.ts',
]) {
  if (!graph.has(entry)) continue;
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (guestInternal(cur)) failures.push(`${entry}: reachable guest-process internal ${cur}`);
    for (const next of graph.get(cur) ?? []) stack.push(next);
  }
}

// Keep the sync-wait helper Worker isolated from the full guest runtime so
// pre-booting it stays lightweight.
if (graph.has('sync-wait-worker.ts')) {
  const forbiddenInSyncWait = (file) =>
    file === 'process.ts' ||
    file === 'loader.ts' ||
    file === 'sync-esm.ts' ||
    file === 'fs.ts' ||
    file === 'http.ts' ||
    file === 'child-process.ts' ||
    file === 'worker-threads.ts' ||
    file === 'context-compiler.ts' ||
    file === 'context-compiler-worker.ts' ||
    file.startsWith('builtins/') ||
    file.startsWith('test-runner/');
  const seen = new Set();
  const stack = ['sync-wait-worker.ts'];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (forbiddenInSyncWait(cur))
      failures.push(`sync-wait-worker.ts: reachable guest-process runtime ${cur}`);
    for (const next of graph.get(cur) ?? []) stack.push(next);
  }
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('Architecture boundaries passed');
