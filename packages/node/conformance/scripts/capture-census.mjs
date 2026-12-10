import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET_BUILTINS = [
  'node:assert',
  'node:assert/strict',
  'node:async_hooks',
  'node:buffer',
  'node:child_process',
  'node:console',
  'node:constants',
  'node:crypto',
  'node:diagnostics_channel',
  'node:dns',
  'node:dns/promises',
  'node:events',
  'node:fs',
  'node:fs/promises',
  'node:http',
  'node:http2',
  'node:https',
  'node:module',
  'node:net',
  'node:os',
  'node:path',
  'node:path/posix',
  'node:path/win32',
  'node:perf_hooks',
  'node:process',
  'node:querystring',
  'node:readline',
  'node:readline/promises',
  'node:repl',
  'node:sqlite',
  'node:stream',
  'node:stream/consumers',
  'node:stream/promises',
  'node:stream/web',
  'node:string_decoder',
  'node:test',
  'node:test/reporters',
  'node:timers',
  'node:timers/promises',
  'node:tls',
  'node:tty',
  'node:url',
  'node:util',
  'node:util/types',
  'node:v8',
  'node:vm',
  'node:wasi',
  'node:worker_threads',
  'node:zlib',
];

const TRACKED_GLOBALS = [
  'AbortController',
  'AbortSignal',
  'AsyncDisposableStack',
  'Blob',
  'BroadcastChannel',
  'Buffer',
  'ByteLengthQueuingStrategy',
  'CloseEvent',
  'CompressionStream',
  'CountQueuingStrategy',
  'Crypto',
  'CryptoKey',
  'CustomEvent',
  'DecompressionStream',
  'DisposableStack',
  'DOMException',
  'Event',
  'EventTarget',
  'fetch',
  'File',
  'Float16Array',
  'FormData',
  'Headers',
  'MessageChannel',
  'MessageEvent',
  'MessagePort',
  'navigator',
  'performance',
  'ReadableStream',
  'Request',
  'Response',
  'SubtleCrypto',
  'TextDecoder',
  'TextDecoderStream',
  'TextEncoder',
  'TextEncoderStream',
  'TransformStream',
  'URL',
  'URLPattern',
  'URLSearchParams',
  'WebSocket',
  'WritableStream',
];

function sortedOwnNames(value) {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return [];
  }
  return Object.getOwnPropertyNames(value).sort();
}

function summarizeExports(mod) {
  const keys = Object.keys(mod).sort();
  const types = {};
  const prototypes = {};
  for (const key of keys) {
    if (key === 'default') continue;
    let val;
    try {
      val = mod[key];
    } catch {
      types[key] = 'getter-threw';
      continue;
    }
    types[key] = typeof val;
    if (typeof val === 'function' && val.prototype && typeof val.prototype === 'object') {
      const protoNames = sortedOwnNames(val.prototype).filter((n) => n !== 'constructor');
      const protoSymbols = Object.getOwnPropertySymbols(val.prototype)
        .map((s) => s.description ?? String(s))
        .sort();
      if (protoNames.length > 0 || protoSymbols.length > 0) {
        prototypes[key] = {
          methods: protoNames,
          symbols: protoSymbols,
        };
      }
    }
  }
  return { exports: types, prototypes };
}

function summarizeFeatures() {
  const out = {};
  for (const key of Object.getOwnPropertyNames(process.features).sort()) {
    const desc = Object.getOwnPropertyDescriptor(process.features, key);
    let value;
    try {
      value = process.features[key];
    } catch {
      value = null;
    }
    out[key] = {
      isGetter: Boolean(desc?.get),
      type: typeof value,
      value: typeof value === 'boolean' || typeof value === 'string' ? value : null,
    };
  }
  return out;
}

const EXPECTED_ORACLE_VERSION = 'v24.23.0';

async function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const allowAny = args.includes('--allow-any');
  const positional = args.filter((a) => !a.startsWith('--'));
  if (!allowAny && process.version !== EXPECTED_ORACLE_VERSION) {
    throw new Error(
      `capture-census must run under Node ${EXPECTED_ORACLE_VERSION} (got ${process.version}). Pass --allow-any to override.`,
    );
  }
  const outArg = positional[0];
  const outPath = outArg
    ? path.resolve(outArg)
    : path.resolve(scriptDir, `../oracle/census-${process.version}.json`);

  const modules = {};
  for (const spec of TARGET_BUILTINS) {
    try {
      const mod = await import(spec);
      modules[spec] = summarizeExports(mod);
    } catch (error) {
      modules[spec] = {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const globals = {};
  for (const name of TRACKED_GLOBALS) {
    globals[name] = typeof globalThis[name];
  }

  const census = {
    schemaVersion: 1,
    nodeVersion: process.version,
    versions: {
      node: process.versions.node,
      v8: process.versions.v8,
      openssl: process.versions.openssl,
      modules: process.versions.modules,
      zlib: process.versions.zlib,
      brotli: process.versions.brotli,
      zstd: process.versions.zstd ?? null,
      sqlite: process.versions.sqlite ?? null,
    },
    release: {
      name: process.release.name,
      lts: process.release.lts ?? null,
      sourceUrl: process.release.sourceUrl ?? null,
      headersUrl: process.release.headersUrl ?? null,
    },
    builtinModules: [...builtinModules].sort(),
    processFeatures: summarizeFeatures(),
    globals,
    esBuiltins: {
      'Error.isError': typeof Error.isError,
      'RegExp.escape': typeof RegExp.escape,
      'Symbol.dispose': typeof Symbol.dispose,
      'Symbol.asyncDispose': typeof Symbol.asyncDispose,
      'ReadableStream.from': typeof ReadableStream?.from,
    },
    modules,
  };

  if (check) {
    const existing = JSON.parse(await readFile(outPath, 'utf8'));
    if (JSON.stringify(existing) !== JSON.stringify(census)) {
      console.error(`Census drift detected vs ${outPath}`);
      process.exit(1);
    }
    console.log(`Census matches ${process.version} (${outPath}).`);
    return;
  }

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(census, null, 2)}\n`, 'utf8');
  console.log(
    `Captured ${process.version} census (${Object.keys(modules).length} modules, ${builtinModules.length} builtinModules) -> ${outPath}`,
  );
}

await main();
