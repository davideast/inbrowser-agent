import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';
import { init as initEsmLexer, parse as parseEsm } from 'es-module-lexer';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, '..');
const distDir = path.join(pkgRoot, 'dist');

const REQUIRED_DIST_FILES = [
  'runtime.js',
  'service-worker.js',
  'kernel.js',
  'process.js',
  'sw.js',
  'preview-socket.js',
  'context-compiler-worker.js',
  'sync-wait-worker.js',
  'preview-origin/__inbrowser_preview_sw.js',
  'preview-origin/__inbrowser__/bridge.html',
  'preview-origin/__inbrowser__/unavailable.html',
  'types/index.d.ts',
  'types/service-worker.d.ts',
  'types/sandbox-host.d.ts',
  'THIRD_PARTY_NOTICES.txt',
  'LICENSE',
];

const CORE_WASM_SIDECARS = ['sqlite.wasm', 'zlib-brotli.wasm', 'zlib-zstd.wasm'];
const OPTIONAL_WASM_SIDECARS = ['context-esbuild.wasm'];

function parseArgs(argv) {
  const opts = {
    skipBuild: false,
    jsonOut: null,
    requireContextWasm: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--allow-missing-context-wasm') opts.requireContextWasm = false;
    else if (arg === '--require-context-wasm') opts.requireContextWasm = true;
    else if (arg === '--json-out' && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
  }
  return opts;
}

async function walkFiles(root, prefix = '') {
  const entries = await readdir(root, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(full, rel)));
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function measureCompressed(buf) {
  const gz = gzipSync(buf, { level: 9 }).byteLength;
  const br = brotliCompressSync(buf, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
  }).byteLength;
  return { raw: buf.byteLength, gz, br };
}

async function checkDeclarationImports(typesRoot) {
  const files = await walkFiles(typesRoot);
  const bad = [];
  const bareImportRe = /(?:from|import)\s+['"]([^./'"][^'"]*)['"]/g;
  for (const { rel, full } of files) {
    if (!rel.endsWith('.d.ts')) continue;
    const text = await readFile(full, 'utf8');
    let match = bareImportRe.exec(text);
    while (match !== null) {
      bad.push(`types/${rel}: bare import "${match[1]}"`);
      match = bareImportRe.exec(text);
    }
    bareImportRe.lastIndex = 0;
  }
  return bad;
}

async function collectStaticEsmGraph(entryRels, textByRel) {
  await initEsmLexer;
  const visited = new Set();
  const queue = [...entryRels];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (!rel || visited.has(rel)) continue;
    const text = textByRel.get(rel);
    if (text === undefined) continue;
    visited.add(rel);
    const dir = path.posix.dirname(rel);
    const [imports] = parseEsm(text);
    for (const imp of imports) {
      // Follow static import/re-export edges (d === -1) to relative .js chunks.
      if (imp.d !== -1 || !imp.n || !imp.n.startsWith('.') || !imp.n.endsWith('.js')) continue;
      const target = path.posix.normalize(dir === '.' ? imp.n : `${dir}/${imp.n}`);
      if (!visited.has(target) && textByRel.has(target)) {
        queue.push(target);
      }
    }
  }
  return [...visited].sort();
}

function countInlineWasmBase64Bytes(text) {
  // WebAssembly magic "\0asm\x01\0\0\0" encodes in base64 starting with "AGFzbQE".
  const matches = text.match(/AGFzbQE[A-Za-z0-9+/=]{64,}/g) ?? [];
  return matches.reduce((sum, m) => sum + m.length, 0);
}

async function packTarballBytes() {
  const baseTmp = process.env.BENCH_TMP_DIR || os.tmpdir();
  const tmpDir = await mkdtemp(path.join(baseTmp, 'inbrowser-node-pack-'));
  try {
    execFileSync('bun', ['pm', 'pack', '--destination', tmpDir], {
      cwd: pkgRoot,
      stdio: 'pipe',
    });
    const packed = (await readdir(tmpDir)).filter((f) => f.endsWith('.tgz'));
    if (packed.length !== 1) {
      throw new Error(`Expected 1 packed tarball in ${tmpDir}, found ${packed.length}`);
    }
    const tgzPath = path.join(tmpDir, packed[0]);
    const tgzSize = (await stat(tgzPath)).size;
    return { filename: packed[0], bytes: tgzSize };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkgJson = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));

  if (pkgJson.dependencies && Object.keys(pkgJson.dependencies).length > 0) {
    throw new Error(
      `Zero runtime dependencies invariant violated: ${Object.keys(pkgJson.dependencies).join(', ')}`,
    );
  }

  let buildMs = null;
  if (!opts.skipBuild) {
    const start = performance.now();
    execFileSync('bun', ['run', 'build'], { cwd: pkgRoot, stdio: 'inherit' });
    buildMs = Number((performance.now() - start).toFixed(2));
  }

  if (!existsSync(distDir)) {
    throw new Error('dist/ directory missing. Run bun run --cwd packages/node build first.');
  }

  const required = [
    ...REQUIRED_DIST_FILES,
    ...CORE_WASM_SIDECARS,
    ...(opts.requireContextWasm ? OPTIONAL_WASM_SIDECARS : []),
  ];
  const missing = required.filter((rel) => !existsSync(path.join(distDir, rel)));
  if (missing.length > 0) {
    throw new Error(`Missing required dist artifacts: ${missing.join(', ')}`);
  }

  const badTypeImports = await checkDeclarationImports(path.join(distDir, 'types'));
  if (badTypeImports.length > 0) {
    throw new Error(`Bare declaration imports detected:\n${badTypeImports.join('\n')}`);
  }

  const allFiles = await walkFiles(distDir);
  const files = {};
  const jsTextByRel = new Map();

  let unpackedDistBytes = 0;
  let totalJsRaw = 0;
  let totalJsGz = 0;
  let totalJsBr = 0;
  let totalMapRaw = 0;
  let totalMapGz = 0;
  let totalWasmRaw = 0;
  let totalWasmGz = 0;
  let totalWasmBr = 0;

  for (const { rel, full } of allFiles) {
    const buf = await readFile(full);
    const m = measureCompressed(buf);
    files[rel] = m;
    unpackedDistBytes += m.raw;
    if (rel.endsWith('.js')) {
      totalJsRaw += m.raw;
      totalJsGz += m.gz;
      totalJsBr += m.br;
      jsTextByRel.set(rel, buf.toString('utf8'));
    } else if (rel.endsWith('.js.map')) {
      totalMapRaw += m.raw;
      totalMapGz += m.gz;
    } else if (rel.endsWith('.wasm')) {
      totalWasmRaw += m.raw;
      totalWasmGz += m.gz;
      totalWasmBr += m.br;
    }
  }

  const coldBootGraph = await collectStaticEsmGraph(
    ['runtime.js', 'kernel.js', 'process.js', 'sw.js'],
    jsTextByRel,
  );
  const coldBootJsRaw = coldBootGraph.reduce((s, rel) => s + files[rel].raw, 0);
  const coldBootJsGz = coldBootGraph.reduce((s, rel) => s + files[rel].gz, 0);
  const coldBootJsBr = coldBootGraph.reduce((s, rel) => s + files[rel].br, 0);

  const previewGraph = [
    'preview-socket.js',
    'preview-origin/__inbrowser_preview_sw.js',
    'preview-origin/__inbrowser__/bridge.html',
  ].filter((rel) => files[rel]);
  const previewRaw = previewGraph.reduce((s, rel) => s + files[rel].raw, 0);
  const previewGz = previewGraph.reduce((s, rel) => s + files[rel].gz, 0);

  const inlineWasmProcessB64 = countInlineWasmBase64Bytes(jsTextByRel.get('process.js') ?? '');
  const packed = await packTarballBytes();

  const report = {
    schemaVersion: 1,
    version: pkgJson.version,
    build_ms: buildMs,
    primary_metric: 'packed_tgz_bytes',
    packed_tgz_bytes: packed.bytes,
    unpacked_dist_bytes: unpackedDistBytes,
    dist_file_count: allFiles.length,
    cold_boot_js_raw_bytes: coldBootJsRaw,
    cold_boot_js_gzip_bytes: coldBootJsGz,
    cold_boot_js_brotli_bytes: coldBootJsBr,
    cold_boot_graph: coldBootGraph,
    total_js_raw_bytes: totalJsRaw,
    total_js_gzip_bytes: totalJsGz,
    total_js_brotli_bytes: totalJsBr,
    preview_raw_bytes: previewRaw,
    preview_gzip_bytes: previewGz,
    sourcemaps_raw_bytes: totalMapRaw,
    sourcemaps_gzip_bytes: totalMapGz,
    wasm_raw_bytes: totalWasmRaw,
    wasm_gzip_bytes: totalWasmGz,
    wasm_brotli_bytes: totalWasmBr,
    process_inline_wasm_base64_chars: inlineWasmProcessB64,
    key_files: {
      'runtime.js': files['runtime.js'],
      'kernel.js': files['kernel.js'],
      'process.js': files['process.js'],
      'sw.js': files['sw.js'],
      'service-worker.js': files['service-worker.js'],
      'context-compiler-worker.js': files['context-compiler-worker.js'],
      'sync-wait-worker.js': files['sync-wait-worker.js'],
      'preview-socket.js': files['preview-socket.js'],
      'preview-origin/__inbrowser_preview_sw.js': files['preview-origin/__inbrowser_preview_sw.js'],
      'context-esbuild.wasm': files['context-esbuild.wasm'] ?? null,
      'zlib-brotli.wasm': files['zlib-brotli.wasm'],
      'sqlite.wasm': files['sqlite.wasm'],
      'zlib-zstd.wasm': files['zlib-zstd.wasm'],
      'THIRD_PARTY_NOTICES.txt': files['THIRD_PARTY_NOTICES.txt'],
    },
  };

  if (opts.jsonOut) {
    await writeFile(opts.jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
}

await main();
