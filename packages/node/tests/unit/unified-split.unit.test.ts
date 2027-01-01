import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { init, parse } from 'es-module-lexer';
import { describe, expect, it } from 'vitest';

const pkgRoot = fileURLToPath(new URL('../..', import.meta.url));
const distDir = path.join(pkgRoot, 'dist');
const req = createRequire(import.meta.url);

const DROPPED_PACKAGES = ['tree-dump', 'tslib', 'abort-controller', 'safe-buffer'] as const;

function readMapSources(jsFilename: string): string[] {
  const mapPath = path.join(distDir, `${jsFilename}.map`);
  const parsed = JSON.parse(readFileSync(mapPath, 'utf8')) as { sources?: string[] };
  return parsed.sources ?? [];
}

function npmPackageFromSource(source: string): string | null {
  const marker = 'node_modules/';
  const idx = source.lastIndexOf(marker);
  if (idx === -1) return null;
  const parts = source.slice(idx + marker.length).split('/');
  if (parts[0]?.startsWith('@') && parts[1]) return `${parts[0]}/${parts[1]}`;
  return parts[0] || null;
}

async function collectStaticClosure(entryFile: string): Promise<Set<string>> {
  await init;
  const seen = new Set<string>();
  const stack = [entryFile];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    const code = readFileSync(path.join(distDir, current), 'utf8');
    const [imports] = parse(code);
    for (const imp of imports) {
      if (imp.d !== -1 || !imp.n) continue;
      if (!imp.n.startsWith('./')) continue;
      const target = path.posix.normalize(imp.n);
      if (existsSync(path.join(distDir, target))) {
        stack.push(target);
      }
    }
  }
  return seen;
}

describe('unified ESM splitting and dead transitive dependency shims', () => {
  it('excludes dropped transitive packages from THIRD_PARTY_NOTICES.txt', () => {
    const notices = readFileSync(path.join(distDir, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
    const headers = [...notices.matchAll(/^=== (.+?) ===$/gm)].map((m) => m[1] ?? '');
    for (const pkg of DROPPED_PACKAGES) {
      expect(headers.some((h) => h.startsWith(`${pkg}@`))).toBe(false);
    }
  });

  it('keeps readable-stream abort-controller usage limited to property reads', () => {
    const rsDir = path.dirname(req.resolve('readable-stream/package.json'));
    const files = [
      'lib/ours/util.js',
      'lib/internal/streams/duplexify.js',
      'lib/internal/streams/pipeline.js',
      'lib/internal/streams/operators.js',
    ];
    for (const rel of files) {
      const text = readFileSync(path.join(rsDir, rel), 'utf8');
      const matches = [...text.matchAll(/require\(['"]abort-controller['"]\)(\.\w+)?/g)];
      expect(matches.length).toBeGreaterThan(0);
      for (const match of matches) {
        expect(['.AbortController', '.AbortSignal']).toContain(match[1]);
      }
    }
  });

  it.skipIf(!existsSync(path.join(distDir, 'runtime.js.map')))(
    'isolates host, worker, and process chunk closures with zero cross-boundary leaks',
    async () => {
      const mapFiles = readdirSync(distDir).filter((f) => f.endsWith('.js.map'));
      const bundledPackages = new Set<string>();
      const bufferOwners: string[] = [];

      for (const mapFile of mapFiles) {
        const jsFile = mapFile.slice(0, -4);
        const sources = readMapSources(jsFile);
        for (const src of sources) {
          const pkg = npmPackageFromSource(src);
          if (pkg) bundledPackages.add(pkg);
          if (src.includes('node_modules/buffer/index.js')) {
            bufferOwners.push(jsFile);
          }
        }
      }

      for (const pkg of DROPPED_PACKAGES) {
        expect(bundledPackages.has(pkg)).toBe(false);
      }
      // buffer is emitted once in a single shared chunk for kernel.js and process.js.
      expect(bufferOwners).toHaveLength(1);
      expect(bufferOwners[0]).toMatch(/^chunk-.*\.js$/);

      const sourcesFor = async (entry: string) => {
        const closure = await collectStaticClosure(entry);
        return [...closure].flatMap((file) => readMapSources(file));
      };

      const assertNoLeak = (entry: string, sources: string[], forbidden: string[]) => {
        for (const pattern of forbidden) {
          const hit = sources.find((s) => s.includes(pattern));
          expect(hit, `${entry} unexpectedly pulls in ${pattern} via ${hit}`).toBeUndefined();
        }
      };

      const runtimeSources = await sourcesFor('runtime.js');
      assertNoLeak('runtime.js', runtimeSources, [
        'node_modules/memfs/',
        'node_modules/acorn/',
        'node_modules/esbuild-wasm/',
        'node_modules/buffer/',
        'vendor/node-v24.23.0/',
      ]);

      for (const swEntry of ['sw.js', 'service-worker.js']) {
        const swSources = await sourcesFor(swEntry);
        assertNoLeak(swEntry, swSources, [
          'node_modules/memfs/',
          'node_modules/acorn/',
          'node_modules/esbuild-wasm/',
          'node_modules/buffer/',
          'vendor/node-v24.23.0/',
        ]);
      }

      const kernelSources = await sourcesFor('kernel.js');
      assertNoLeak('kernel.js', kernelSources, [
        'node_modules/acorn/',
        'node_modules/esbuild-wasm/',
        'vendor/node-v24.23.0/',
      ]);

      const compilerSources = await sourcesFor('context-compiler-worker.js');
      assertNoLeak('context-compiler-worker.js', compilerSources, [
        'node_modules/memfs/',
        'node_modules/acorn/',
        'node_modules/buffer/',
        'vendor/node-v24.23.0/',
      ]);

      const syncWaitSources = await sourcesFor('sync-wait-worker.js');
      assertNoLeak('sync-wait-worker.js', syncWaitSources, [
        'node_modules/memfs/',
        'node_modules/acorn/',
        'node_modules/esbuild-wasm/',
        'node_modules/buffer/',
        'node_modules/readable-stream/',
        'vendor/node-v24.23.0/',
      ]);

      const processSources = await sourcesFor('process.js');
      assertNoLeak('process.js', processSources, [
        'node_modules/memfs/',
        'node_modules/esbuild-wasm/',
      ]);

      // Every npm package referenced in dist/*.js.map has a matching header in THIRD_PARTY_NOTICES.txt.
      const notices = readFileSync(path.join(distDir, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
      const headerPkgs = new Set(
        [...notices.matchAll(/^=== (.+?) ===$/gm)].map((m) => {
          const raw = m[1] ?? '';
          const at = raw.lastIndexOf('@');
          return at > 0 ? raw.slice(0, at) : raw;
        }),
      );
      const missing = [...bundledPackages].filter((pkg) => !headerPkgs.has(pkg));
      expect(missing).toEqual([]);
    },
  );
});
