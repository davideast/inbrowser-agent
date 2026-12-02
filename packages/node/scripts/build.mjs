import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';
import {
  HOST_BUNDLE_ALIAS,
  PROCESS_BUNDLE_ALIAS,
  createNodeInternalPlugin,
} from './node-internal-plugin.mjs';
import { writeNotices } from './notices.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const distDir = path.join(pkgRoot, 'dist');
const req = createRequire(import.meta.url);
const nodeInternalPlugin = createNodeInternalPlugin(pkgRoot);

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

const sharedDefine = {
  'process.env.NODE_DEBUG': 'false',
  'process.env.NODE_ENV': '"production"',
};

const sharedBundleOptions = {
  absWorkingDir: pkgRoot,
  metafile: true,
  inject: ['src/browser-globals.ts'],
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  sourcemap: true,
  // Keep identifiers intact on sourcemap-bearing ESM bundles: this preserves
  // Node-faithful function/class `.name` metadata (e.g. ModuleHooks, Session,
  // NodeEnvironmentFlagsSet) and avoids Source Map v3 `names` + 5-tuple VLQ
  // growth that inflates shipped `.js.map` files more than JS gzip shrinks.
  minifyWhitespace: true,
  minifySyntax: true,
  legalComments: 'none',
  define: sharedDefine,
};

const [hostResult, processResult] = await Promise.all([
  build({
    ...sharedBundleOptions,
    splitting: true,
    chunkNames: 'chunk-[hash]',
    entryPoints: {
      runtime: 'src/index.ts',
      kernel: 'src/kernel.ts',
      'context-compiler-worker': 'src/context-compiler-worker.ts',
      sw: 'src/sw.ts',
      'service-worker': 'src/service-worker.ts',
    },
    alias: HOST_BUNDLE_ALIAS,
  }),
  build({
    ...sharedBundleOptions,
    entryPoints: {
      process: 'src/process.ts',
    },
    plugins: [nodeInternalPlugin],
    alias: PROCESS_BUNDLE_ALIAS,
  }),
]);

await copyFile(
  req.resolve('esbuild-wasm/esbuild.wasm'),
  path.join(distDir, 'context-esbuild.wasm'),
);
await copyFile(
  req.resolve('wasm-brotli/wasm_brotli_browser_bg.wasm'),
  path.join(distDir, 'zlib-brotli.wasm'),
);
await copyFile(
  req.resolve('node-sqlite3-wasm/dist/node-sqlite3-wasm.wasm'),
  path.join(distDir, 'sqlite.wasm'),
);

const zstdJsBundle = await readFile(req.resolve('@oneidentity/zstd-js/wasm/index.js'), 'utf8');
const zstdDataUrlMatch = /data:application\/octet-stream;base64,([A-Za-z0-9+/=]+)/.exec(
  zstdJsBundle,
);
if (!zstdDataUrlMatch?.[1]) {
  throw new Error('Unable to extract Zstandard WebAssembly payload from @oneidentity/zstd-js');
}
await writeFile(path.join(distDir, 'zlib-zstd.wasm'), Buffer.from(zstdDataUrlMatch[1], 'base64'));

const sharedPreviewOptions = {
  absWorkingDir: pkgRoot,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  metafile: true,
};

const preview = await build({
  ...sharedPreviewOptions,
  entryPoints: ['src/preview-socket.ts'],
  inject: ['src/browser-globals.ts'],
  outfile: 'dist/preview-socket.js',
  alias: { buffer: 'buffer/', stream: 'readable-stream/lib/stream.js', events: 'events/' },
  define: sharedDefine,
});

// Per-origin preview: the files an embedder serves on every preview origin
// (docs/guide/README.md). The bridge script is inlined so the bridge stays one document.
await mkdir(path.join(distDir, 'preview-origin/__inbrowser__'), { recursive: true });
const originSocket = await build({
  ...sharedPreviewOptions,
  entryPoints: ['src/preview-origin-socket.ts'],
  inject: ['src/browser-globals.ts'],
  write: false,
  alias: { buffer: 'buffer/', stream: 'readable-stream/lib/stream.js', events: 'events/' },
  define: sharedDefine,
});
const previewWorker = await build({
  ...sharedPreviewOptions,
  entryPoints: ['src/preview-origin-sw.ts'],
  inject: ['src/browser-globals.ts'],
  outfile: 'dist/preview-origin/__inbrowser_preview_sw.js',
  define: {
    ...sharedDefine,
    __PREVIEW_SOCKET_SOURCE__: JSON.stringify(originSocket.outputFiles[0].text),
  },
});
const bridge = await build({
  ...sharedPreviewOptions,
  entryPoints: ['src/preview-bridge-frame.ts'],
  write: false,
});
await writeFile(
  path.join(distDir, 'preview-origin/__inbrowser__/bridge.html'),
  `<!doctype html><meta charset="utf-8"><title>Preview bridge</title><script>${bridge.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>\n`,
);
await copyFile(
  path.join(pkgRoot, 'assets/preview-origin-unavailable.html'),
  path.join(distDir, 'preview-origin/__inbrowser__/unavailable.html'),
);

const noticeInputs = Object.fromEntries(
  Object.entries({
    ...hostResult.metafile.inputs,
    ...processResult.metafile.inputs,
    ...preview.metafile.inputs,
    ...originSocket.metafile.inputs,
    ...previewWorker.metafile.inputs,
    ...bridge.metafile.inputs,
  }).filter(([key]) => !key.startsWith('(disabled):')),
);
await writeNotices(noticeInputs, path.join(distDir, 'THIRD_PARTY_NOTICES.txt'));
await copyFile(path.join(pkgRoot, 'LICENSE'), path.join(distDir, 'LICENSE'));

await rm(path.join(distDir, 'types'), { recursive: true, force: true });
execFileSync(
  process.execPath,
  [req.resolve('typescript/bin/tsc'), '-p', path.join(pkgRoot, 'tsconfig.build.json')],
  { cwd: pkgRoot, stdio: 'inherit' },
);
await addJsExtensionsToDeclarations(path.join(distDir, 'types'));
await rm(path.join(distDir, 'tsconfig.build.tsbuildinfo'), { force: true });

async function addJsExtensionsToDeclarations(typesRoot) {
  const entries = await readdir(typesRoot, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(typesRoot, entry.name);
    if (entry.isDirectory()) {
      await addJsExtensionsToDeclarations(fullPath);
      continue;
    }
    if (!entry.name.endsWith('.d.ts')) continue;
    const text = await readFile(fullPath, 'utf8');
    const sourceFile = ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, true);
    const edits = [];
    const dir = path.dirname(fullPath);

    const recordSpecifier = (literal) => {
      const spec = literal.text;
      if (!spec.startsWith('./') && !spec.startsWith('../')) return;
      if (/\.(?:[cm]?js|json|[cm]?ts)$/i.test(spec)) return;
      let nextSpec = null;
      if (existsSync(path.join(dir, `${spec}.d.ts`))) {
        nextSpec = `${spec}.js`;
      } else if (existsSync(path.join(dir, spec, 'index.d.ts'))) {
        nextSpec = `${spec}/index.js`;
      } else {
        throw new Error(`Unresolved relative declaration specifier "${spec}" in ${fullPath}`);
      }
      const start = literal.getStart(sourceFile) + 1;
      const end = literal.getEnd() - 1;
      edits.push({ start, end, nextSpec });
    };

    const visit = (node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        recordSpecifier(node.moduleSpecifier);
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        recordSpecifier(node.argument.literal);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    if (edits.length === 0) continue;
    edits.sort((a, b) => b.start - a.start);
    let updated = text;
    for (const edit of edits) {
      updated = updated.slice(0, edit.start) + edit.nextSpec + updated.slice(edit.end);
    }
    await writeFile(fullPath, updated, 'utf8');
  }
}
