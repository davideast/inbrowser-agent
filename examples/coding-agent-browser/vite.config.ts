import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Plugin, defineConfig } from 'vite';

const nodeEntry = fileURLToPath(import.meta.resolve('@inbrowser/node'));
const nodeDistDir = dirname(nodeEntry);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function listRuntimeAssets(rootDir: string): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'types') continue;
        walk(full);
        continue;
      }
      if (entry.name.endsWith('.map') || entry.name === 'context-esbuild.wasm') continue;
      out.push(relative(rootDir, full).split('\\').join('/'));
    }
  }
  walk(rootDir);
  return out;
}

function inbrowserNodeAssetsPlugin(): Plugin {
  const assets = new Set(listRuntimeAssets(nodeDistDir));

  return {
    name: 'coding-agent-inbrowser-node-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
        const rel = pathname.replace(/^\/+/, '');
        if (!assets.has(rel)) {
          next();
          return;
        }
        const file = resolve(nodeDistDir, rel);
        if (!file.startsWith(`${nodeDistDir}/`) && file !== nodeDistDir) {
          next();
          return;
        }
        if (!existsSync(file) || !statSync(file).isFile()) {
          next();
          return;
        }
        res.setHeader('Content-Type', MIME_BY_EXT[extname(file)] ?? 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        createReadStream(file).pipe(res);
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((_req, res, next) => {
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        next();
      });
    },
    generateBundle() {
      for (const rel of assets) {
        const full = resolve(nodeDistDir, rel);
        if (!existsSync(full) || !statSync(full).isFile()) continue;
        this.emitFile({
          type: 'asset',
          fileName: rel,
          source: readFileSync(full),
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [inbrowserNodeAssetsPlugin()],
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
});
