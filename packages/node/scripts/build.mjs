import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';
import { PROCESS_BUNDLE_ALIAS, createNodeInternalPlugin } from './node-internal-plugin.mjs';
import { writeNotices } from './notices.mjs';

const WASM_HEADER = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

/** Non-semantic WebAssembly custom sections safe to strip from lazy sidecars. */
export const STRIPPABLE_WASM_CUSTOM_SECTIONS = new Set(['name', 'producers']);

/** Marker written only into --instrument-counters output directories (never dist/). */
export const INSTRUMENTED_MARKER = '.inbrowser-instrumented.json';
export const DEFAULT_INSTRUMENTED_OUTDIR = '.dist-instrumented';

function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cursor = resolved;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

/** Parses build CLI flags and forbids writing instrumented builds into dist/. */
export function resolveBuildOptions(argv, env, pkgRoot, cwd = process.cwd()) {
  const defaultDistDir = path.join(pkgRoot, 'dist');
  let enableSourcemaps = env.INBROWSER_NODE_SOURCEMAPS === '1';
  let includeContextWasm = env.INBROWSER_NODE_CONTEXT_WASM === '1';
  let instrumentCounters = false;
  let outdirArg = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--sourcemap') enableSourcemaps = true;
    else if (arg === '--include-context-wasm') includeContextWasm = true;
    else if (arg === '--instrument-counters') instrumentCounters = true;
    else if (arg === '--outdir') {
      const next = argv[++i];
      if (!next) throw new Error('--outdir requires a directory path');
      outdirArg = next;
    } else if (arg.startsWith('--outdir=')) {
      const value = arg.slice('--outdir='.length);
      if (!value) throw new Error('--outdir requires a directory path');
      outdirArg = value;
    } else {
      throw new Error(`Unknown build argument: ${arg}`);
    }
  }

  const outDir = outdirArg
    ? path.resolve(cwd, outdirArg)
    : instrumentCounters
      ? path.join(pkgRoot, DEFAULT_INSTRUMENTED_OUTDIR)
      : defaultDistDir;

  const canonOut = canonicalizePath(outDir);
  const canonDist = canonicalizePath(defaultDistDir);
  const isDefaultDist = canonOut === canonDist;
  if (
    instrumentCounters &&
    (isDefaultDist ||
      canonOut.startsWith(canonDist + path.sep) ||
      canonDist.startsWith(canonOut + path.sep))
  ) {
    throw new Error(
      `Refusing to write an instrumented build to ${outDir}: instrumented builds must never target or overlap ${defaultDistDir}`,
    );
  }

  return {
    enableSourcemaps,
    includeContextWasm,
    instrumentCounters,
    outDir,
    isDefaultDist,
  };
}

function readVarUint32(bytes, start, limit) {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    const pos = start + i;
    if (pos >= limit) {
      throw new Error(`Truncated WebAssembly LEB128 uint32 at byte offset ${pos}`);
    }
    const byte = bytes[pos];
    if (i === 4 && (byte & 0xf0) !== 0) {
      throw new Error(`WebAssembly LEB128 uint32 overflow at byte offset ${pos}`);
    }
    result = (result | ((byte & 0x7f) << shift)) >>> 0;
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos + 1 };
    }
    shift += 7;
  }
  throw new Error(`Invalid WebAssembly LEB128 uint32 at byte offset ${start}`);
}

/**
 * Strips allowlisted non-semantic WebAssembly custom sections (section id 0)
 * while preserving every semantic section and non-allowlisted custom section
 * byte-for-byte, and validates the resulting module with `WebAssembly.validate`.
 */
export function stripWasmCustomSections(bytes, allowedNames = STRIPPABLE_WASM_CUSTOM_SECTIONS) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < WASM_HEADER.length) {
    throw new Error('Invalid WebAssembly binary: shorter than 8-byte header');
  }
  for (let i = 0; i < WASM_HEADER.length; i++) {
    if (bytes[i] !== WASM_HEADER[i]) {
      throw new Error('Invalid WebAssembly binary: bad magic or version header');
    }
  }

  const kept = [bytes.subarray(0, WASM_HEADER.length)];
  let keptBytes = WASM_HEADER.length;
  let strippedAny = false;
  let pos = WASM_HEADER.length;

  while (pos < bytes.byteLength) {
    const sectionStart = pos;
    const sectionId = bytes[pos++];
    const { value: sectionSize, next: bodyStart } = readVarUint32(bytes, pos, bytes.byteLength);
    const sectionEnd = bodyStart + sectionSize;
    if (sectionEnd > bytes.byteLength) {
      throw new Error(
        `Truncated WebAssembly section (id=${sectionId}) ending at ${sectionEnd} > ${bytes.byteLength}`,
      );
    }
    if (sectionId === 0) {
      const { value: nameLen, next: nameStart } = readVarUint32(bytes, bodyStart, sectionEnd);
      const nameEnd = nameStart + nameLen;
      if (nameEnd > sectionEnd) {
        throw new Error(`Truncated WebAssembly custom section name at offset ${sectionStart}`);
      }
      const name = utf8FatalDecoder.decode(bytes.subarray(nameStart, nameEnd));
      if (allowedNames.has(name)) {
        strippedAny = true;
        pos = sectionEnd;
        continue;
      }
    }
    kept.push(bytes.subarray(sectionStart, sectionEnd));
    keptBytes += sectionEnd - sectionStart;
    pos = sectionEnd;
  }

  const output = strippedAny ? new Uint8Array(keptBytes) : bytes;
  if (strippedAny) {
    let offset = 0;
    for (const chunk of kept) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  if (!WebAssembly.validate(output)) {
    throw new Error('WebAssembly module failed validation after custom-section stripping');
  }
  return output;
}

async function runBuild() {
  const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
  const {
    enableSourcemaps,
    includeContextWasm,
    instrumentCounters,
    outDir: distDir,
    isDefaultDist,
  } = resolveBuildOptions(process.argv.slice(2), process.env, pkgRoot);
  const req = createRequire(import.meta.url);
  const nodeInternalPlugin = createNodeInternalPlugin(pkgRoot);

  await rm(distDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });

  const sharedDefine = {
    'process.env.NODE_DEBUG': 'false',
    'process.env.NODE_ENV': '"production"',
    __INBROWSER_BENCH_COUNTERS__: instrumentCounters ? 'true' : 'false',
  };

  const sharedBundleOptions = {
    absWorkingDir: pkgRoot,
    metafile: true,
    inject: ['src/browser-globals.ts'],
    outdir: isDefaultDist ? 'dist' : distDir,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    sourcemap: enableSourcemaps,
    // Mangle identifiers only when sourcemaps are omitted: under `sourcemap: true`
    // (--sourcemap / build:debug), identifier mangling emits Source Map v3 `names`
    // and 5-tuple VLQ mappings that inflate `.js.map` gzip more than JS shrinks.
    // keepNames preserves Node-faithful function/class `.name` metadata (e.g.
    // ModuleHooks, Session, NodeEnvironmentFlagsSet) and host class names.
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: !enableSourcemaps,
    keepNames: !enableSourcemaps,
    legalComments: 'none',
    define: sharedDefine,
  };

  const kernelShimRoot = path.join(pkgRoot, 'src/kernel-shims');
  const isMemfsImporter = (importer) => /[\\/]memfs[\\/]/.test(importer);
  const hostPathImporters = new Set([
    path.join(pkgRoot, 'src/install.ts'),
    path.join(pkgRoot, 'src/kernel.ts'),
  ]);

  const memfsShimPlugin = {
    name: 'kernel-memfs-shims',
    setup(pluginBuild) {
      // Keep host/memfs events and path resolution isolated from process.js's
      // nodeInternalPlugin so runtime, sw, service-worker, and kernel chunks
      // never pull in vendored Node internals (e.g. inspect.js / acorn).
      pluginBuild.onResolve({ filter: /^events$/ }, (args) => {
        if (isMemfsImporter(args.importer)) {
          return { path: req.resolve('events/') };
        }
        return undefined;
      });
      pluginBuild.onResolve({ filter: /^(path|path-browserify)$/ }, (args) => {
        if (isMemfsImporter(args.importer) || hostPathImporters.has(args.importer)) {
          return { path: req.resolve('path-browserify') };
        }
        return undefined;
      });
      pluginBuild.onResolve({ filter: /^(assert|stream|url|util)$/ }, (args) => {
        if (args.namespace === 'kernel-assert-cjs') return undefined;
        if (!isMemfsImporter(args.importer)) return undefined;
        if (args.path === 'assert') {
          return { path: 'assert', namespace: 'kernel-assert-cjs' };
        }
        return { path: path.join(kernelShimRoot, `${args.path}.ts`) };
      });
      pluginBuild.onLoad({ filter: /^assert$/, namespace: 'kernel-assert-cjs' }, () => ({
        contents: "module.exports = require('./assert.ts').default;",
        loader: 'js',
        resolveDir: kernelShimRoot,
      }));
      // Volume.prototype.toTree is never called by kernel.ts; stubbing ./print
      // drops tree-dump (plus its Apache-2.0 notice) and tslib.
      pluginBuild.onResolve({ filter: /^\.\/print$/ }, (args) => {
        if (!isMemfsImporter(args.importer)) return undefined;
        return { path: 'memfs-print-stub', namespace: 'memfs-print-stub' };
      });
      pluginBuild.onLoad({ filter: /.*/, namespace: 'memfs-print-stub' }, () => ({
        contents:
          'exports.toTreeSync = function toTreeSync() { throw new Error("Volume.prototype.toTree is not bundled in kernel worker"); };',
        loader: 'js',
      }));
    },
  };

  // Eliminate 2 dead transitive polyfills on ES2022 browsers + buffer@6.0.3:
  // - abort-controller: only behind globalThis fallback in readable-stream
  //   (.AbortController / .AbortSignal property reads).
  // - safe-buffer: no-op re-export of buffer@6.0.3 (used only by sha.js).
  const deadDepShimsPlugin = {
    name: 'dead-transitive-dep-shims',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^abort-controller(\/.*)?$/ }, () => ({
        path: 'native-abort-controller',
        namespace: 'native-abort-controller',
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: 'native-abort-controller' }, () => ({
        contents:
          'module.exports = { AbortController: globalThis.AbortController, AbortSignal: globalThis.AbortSignal, default: globalThis.AbortController };',
        loader: 'js',
      }));
      pluginBuild.onResolve({ filter: /^safe-buffer$/ }, () => ({
        path: req.resolve('buffer/'),
      }));
      if (!instrumentCounters) {
        pluginBuild.onResolve({ filter: /^\.\/bench-counters$/ }, (args) => ({
          path: path.resolve(args.resolveDir, 'bench-counters.ts'),
          sideEffects: false,
        }));
      }
    },
  };

  // Bundle the 6 ESM entries together with chunk splitting so shared code
  // (buffer, base64-js, ieee754, process/browser.js, protocol, errors,
  // resource-policy, snapshot, service-worker) is emitted once.
  const esmResult = await build({
    ...sharedBundleOptions,
    splitting: true,
    chunkNames: 'chunk-[hash]',
    entryPoints: {
      runtime: 'src/index.ts',
      kernel: 'src/kernel.ts',
      'context-compiler-worker': 'src/context-compiler-worker.ts',
      'sync-wait-worker': 'src/sync-wait-worker.ts',
      'service-worker': 'src/service-worker.ts',
      process: 'src/process.ts',
    },
    plugins: [memfsShimPlugin, deadDepShimsPlugin, nodeInternalPlugin],
    alias: PROCESS_BUNDLE_ALIAS,
  });

  // Bundle standalone sw.js as a classic self-contained IIFE script so
  // browsers that reject module service workers (e.g. Firefox) can register it.
  const { outdir: _esmOutdir, ...classicSwBase } = sharedBundleOptions;
  const swResult = await build({
    ...classicSwBase,
    format: 'iife',
    splitting: false,
    entryPoints: ['src/sw.ts'],
    outfile: path.join(distDir, 'sw.js'),
    plugins: [memfsShimPlugin, deadDepShimsPlugin, nodeInternalPlugin],
    alias: PROCESS_BUNDLE_ALIAS,
  });

  const writeStrippedWasmFile = async (sourcePath, destPath) => {
    const raw = await readFile(sourcePath);
    await writeFile(destPath, stripWasmCustomSections(raw));
  };

  if (includeContextWasm) {
    await writeStrippedWasmFile(
      req.resolve('esbuild-wasm/esbuild.wasm'),
      path.join(distDir, 'context-esbuild.wasm'),
    );
  }
  await writeStrippedWasmFile(
    req.resolve('wasm-brotli/wasm_brotli_browser_bg.wasm'),
    path.join(distDir, 'zlib-brotli.wasm'),
  );
  await writeStrippedWasmFile(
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
  await writeFile(
    path.join(distDir, 'zlib-zstd.wasm'),
    stripWasmCustomSections(Buffer.from(zstdDataUrlMatch[1], 'base64')),
  );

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

  // Wrap the preview WebSocket shim in a named function expression so it can
  // serialize itself via Function.prototype.toString into wrapped blob: workers
  // (including nested workers) without doubling bundle size or using eval.
  const previewSocketWrapper = {
    banner: { js: '(function __inbrowserPreviewSocket(__inbrowserScriptUrl,__inbrowserScope){' },
    footer: { js: '})();' },
  };

  const preview = await build({
    ...sharedPreviewOptions,
    ...previewSocketWrapper,
    entryPoints: ['src/preview-socket.ts'],
    outfile: path.join(distDir, 'preview-socket.js'),
  });

  // Per-origin preview: the files an embedder serves on every preview origin
  // (docs/guide/README.md). The bridge script is inlined so the bridge stays one document.
  await mkdir(path.join(distDir, 'preview-origin/__inbrowser__'), { recursive: true });
  const originSocket = await build({
    ...sharedPreviewOptions,
    ...previewSocketWrapper,
    entryPoints: ['src/preview-origin-socket.ts'],
    write: false,
  });
  const previewWorker = await build({
    ...sharedPreviewOptions,
    entryPoints: ['src/preview-origin-sw.ts'],
    outfile: path.join(distDir, 'preview-origin/__inbrowser_preview_sw.js'),
    define: {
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
    `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Preview bridge</title><script>${bridge.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>\n`,
  );
  await copyFile(
    path.join(pkgRoot, 'assets/preview-origin-unavailable.html'),
    path.join(distDir, 'preview-origin/__inbrowser__/unavailable.html'),
  );

  const noticeInputs = Object.fromEntries(
    Object.entries({
      ...esmResult.metafile.inputs,
      ...swResult.metafile.inputs,
      ...preview.metafile.inputs,
      ...originSocket.metafile.inputs,
      ...previewWorker.metafile.inputs,
      ...bridge.metafile.inputs,
    }).filter(([key]) => !key.startsWith('(disabled):')),
  );
  await writeNotices(noticeInputs, path.join(distDir, 'THIRD_PARTY_NOTICES.txt'));
  await copyFile(path.join(pkgRoot, 'LICENSE'), path.join(distDir, 'LICENSE'));

  if (instrumentCounters) {
    await writeFile(
      path.join(distDir, INSTRUMENTED_MARKER),
      `${JSON.stringify({ instrumented: true, countersVersion: 1, define: '__INBROWSER_BENCH_COUNTERS__' }, null, 2)}\n`,
    );
    return;
  }

  await rm(path.join(distDir, 'types'), { recursive: true, force: true });
  const tscArgs = [
    req.resolve('typescript/bin/tsc'),
    '-p',
    path.join(pkgRoot, 'tsconfig.build.json'),
    ...(isDefaultDist ? [] : ['--outDir', path.join(distDir, 'types')]),
  ];
  execFileSync(process.execPath, tscArgs, { cwd: pkgRoot, stdio: 'inherit' });
  await addJsExtensionsToDeclarations(path.join(distDir, 'types'));
  await rm(path.join(distDir, 'types/bench-counters.d.ts'), { force: true });
  await rm(path.join(distDir, 'tsconfig.build.tsbuildinfo'), { force: true });
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  existsSync(process.argv[1]) &&
  realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (isMainModule) {
  await runBuild();
}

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
