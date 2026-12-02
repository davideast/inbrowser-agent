import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultPkgRoot = fileURLToPath(new URL('..', import.meta.url));
const req = createRequire(import.meta.url);
const cjsModuleLexerJsPath = req.resolve('cjs-module-lexer');

export const HOST_BUNDLE_ALIAS = {
  buffer: 'buffer/',
  stream: 'readable-stream/lib/stream.js',
  events: 'events/',
  path: 'path-browserify',
  assert: 'assert/',
};

export const PROCESS_BUNDLE_ALIAS = {
  buffer: 'buffer/',
  stream: 'readable-stream/lib/stream.js',
  path: 'path-browserify',
  assert: 'assert/',
};

export function createNodeInternalPlugin(projectRoot = defaultPkgRoot) {
  const upstreamNodeLibRoot = path.resolve(projectRoot, 'vendor/node-v24.23.0/lib');
  const nodeInternalRoot = path.resolve(projectRoot, 'src/node-internal');

  return {
    name: 'node-internal-nodelib',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^internal\// }, (args) => {
        if (args.path === 'internal/bootstrap/node-bridge') {
          return { path: path.join(nodeInternalRoot, 'node-bridge.ts') };
        }
        if (args.path.startsWith('internal/nodelib/')) {
          const subpath = args.path.slice('internal/nodelib/'.length);
          const direct = path.join(upstreamNodeLibRoot, `${subpath}.js`);
          if (existsSync(direct)) return { path: direct };
          return { path: path.join(upstreamNodeLibRoot, 'internal', `${subpath}.js`) };
        }
        const subpath = args.path.slice('internal/'.length);
        const localShim = path.join(nodeInternalRoot, `${subpath}.ts`);
        if (existsSync(localShim)) {
          return { path: localShim };
        }
        const upstreamInternal = path.join(upstreamNodeLibRoot, 'internal', `${subpath}.js`);
        if (existsSync(upstreamInternal)) {
          return { path: upstreamInternal };
        }
        return undefined;
      });

      pluginBuild.onResolve(
        { filter: /^(assert|buffer|async_hooks|string_decoder|timers|readline\/promises)$/ },
        (args) => {
          const normalizedImporter = args.importer.replaceAll('\\', '/');
          const normalizedUpstream = upstreamNodeLibRoot.replaceAll('\\', '/');
          if (!normalizedImporter.startsWith(`${normalizedUpstream}/`)) {
            return undefined;
          }
          if (args.path === 'assert') {
            return { path: path.join(upstreamNodeLibRoot, 'assert.js') };
          }
          if (args.path === 'buffer') {
            return { path: path.join(nodeInternalRoot, 'buffer.ts') };
          }
          if (args.path === 'async_hooks') {
            return { path: path.join(nodeInternalRoot, 'async_hooks.ts') };
          }
          if (args.path === 'string_decoder') {
            return { path: path.join(upstreamNodeLibRoot, 'string_decoder.js') };
          }
          if (args.path === 'timers') {
            return { path: path.join(nodeInternalRoot, 'timers.ts') };
          }
          if (args.path === 'readline/promises') {
            return { path: path.join(upstreamNodeLibRoot, 'readline', 'promises.js') };
          }
          return undefined;
        },
      );

      pluginBuild.onResolve({ filter: /^cjs-module-lexer$/ }, () => ({
        path: cjsModuleLexerJsPath,
      }));

      // Deduplicate process.js polyfills onto already-bundled Node v24.23.0 lib modules and src/.
      pluginBuild.onResolve({ filter: /^qs$/ }, () => ({
        path: path.join(nodeInternalRoot, 'qs-shim.ts'),
      }));
      pluginBuild.onResolve({ filter: /^punycode\/?$/ }, () => ({
        path: path.join(nodeInternalRoot, 'punycode-shim.ts'),
      }));
      pluginBuild.onResolve({ filter: /^string_decoder\/?$/ }, () => ({
        path: path.join(upstreamNodeLibRoot, 'string_decoder.js'),
      }));
      pluginBuild.onResolve({ filter: /^path-browserify$/ }, () => ({
        path: path.join(upstreamNodeLibRoot, 'path.js'),
      }));
      pluginBuild.onResolve({ filter: /^util\/?$/ }, () => ({
        path: path.join(nodeInternalRoot, 'util-pkg-shim.ts'),
      }));
      pluginBuild.onResolve({ filter: /^strip-ansi$/ }, () => ({
        path: path.join(nodeInternalRoot, 'strip-ansi-shim.ts'),
      }));
      pluginBuild.onResolve({ filter: /^to-buffer$/ }, (args) => {
        if (args.namespace === 'node-to-buffer-cjs') return undefined;
        return { path: 'to-buffer', namespace: 'node-to-buffer-cjs' };
      });
      pluginBuild.onLoad({ filter: /^to-buffer$/, namespace: 'node-to-buffer-cjs' }, () => ({
        contents: "module.exports = require('./to-buffer-shim.ts').toBuffer;",
        loader: 'js',
        resolveDir: nodeInternalRoot,
      }));

      pluginBuild.onResolve({ filter: /^inherits$/ }, (args) => {
        if (args.namespace === 'node-inherits-cjs') return undefined;
        return { path: 'inherits', namespace: 'node-inherits-cjs' };
      });

      pluginBuild.onLoad({ filter: /^inherits$/, namespace: 'node-inherits-cjs' }, () => ({
        contents:
          'module.exports = function inherits(ctor, superCtor) {' +
          ' if (superCtor) {' +
          ' ctor.super_ = superCtor;' +
          ' ctor.prototype = Object.create(superCtor.prototype, {' +
          ' constructor: { value: ctor, enumerable: false, writable: true, configurable: true }' +
          ' });' +
          ' }' +
          '};',
        loader: 'js',
      }));

      // Deduplicate readable-stream internal copies onto already-bundled Node v24.23.0 lib modules.
      pluginBuild.onResolve({ filter: /^\./ }, (args) => {
        if (!/[\\/]readable-stream[\\/]lib[\\/]/.test(args.importer)) return undefined;
        const resolved = path.resolve(args.resolveDir, args.path).replaceAll('\\', '/');
        if (/\/readable-stream\/lib\/internal\/validators(?:\.js)?$/.test(resolved)) {
          return { path: path.join(upstreamNodeLibRoot, 'internal', 'validators.js') };
        }
        if (/\/readable-stream\/lib\/internal\/streams\/utils(?:\.js)?$/.test(resolved)) {
          return { path: path.join(upstreamNodeLibRoot, 'internal', 'streams', 'utils.js') };
        }
        if (/\/readable-stream\/lib\/ours\/util\/inspect(?:\.js)?$/.test(resolved)) {
          return { path: 'readable-stream-inspect', namespace: 'node-rs-inspect-cjs' };
        }
        return undefined;
      });

      pluginBuild.onLoad(
        { filter: /^readable-stream-inspect$/, namespace: 'node-rs-inspect-cjs' },
        () => ({
          contents:
            'module.exports = {' +
            " format: (...args) => require('internal/nodelib/util/inspect').format(...args)," +
            " inspect: (value, opts) => require('internal/nodelib/util/inspect').inspect(value, opts)" +
            '};',
          loader: 'js',
          resolveDir: nodeInternalRoot,
        }),
      );
      pluginBuild.onResolve({ filter: /^events$/ }, (args) => {
        if (args.namespace === 'node-events-cjs') return undefined;
        return { path: 'events', namespace: 'node-events-cjs' };
      });

      pluginBuild.onLoad({ filter: /^events$/, namespace: 'node-events-cjs' }, () => ({
        contents: "module.exports = require('internal/events-entry').EventEmitter;",
        loader: 'js',
        resolveDir: nodeInternalRoot,
      }));

      pluginBuild.onLoad(
        { filter: /vendor[\\/]node-v24\.23\.0[\\/]lib[\\/].*\.js$/ },
        async (args) => {
          const raw = await readFile(args.path, 'utf8');
          const contents = raw.replace(
            /^((?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*'use strict';)/,
            "$1 const { primordials, internalBinding, process } = require('internal/bootstrap/node-bridge');",
          );
          return { contents, loader: 'js' };
        },
      );
    },
  };
}
