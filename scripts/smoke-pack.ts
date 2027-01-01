#!/usr/bin/env bun
/**
 * Pack-and-import smoke test for the published `@inbrowser/*` packages.
 *
 * Per the extraction plan's Phase 3 (extended to cover model when the
 * package landed), this script:
 *   1. builds each package
 *   2. `npm pack`s each → tarball
 *   3. asserts tarball contents (no `src/`, no `tsconfig.json`, no tests;
 *      yes `dist/`, README, the agent's `bin/` + `skills/`, model's
 *      `adapters/` and `worker.js`, etc.)
 *   4. performs a plain npm install of the packed agent dependency chain and
 *      proves the optional local-model runtime is absent
 *   5. installs all tarballs into a fresh scratch dir
 *   6. runs a `test.mjs` that imports a real entry from each package
 *      (root + sub-exports), verifying the published exports resolve
 *      and emit the expected values
 *   7. browser-bundles relay and the cloud-only model root, proving the model
 *      root has no reference to Transformers or ONNX
 *
 * The on-device model coverage imports its dedicated subpath and verifies its
 * missing-peer diagnostic. Constructed-runtime adapters are invoked with
 * structural fakes so their packed root exports and dependency seams are
 * exercised.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { $ } from 'bun';

const ROOT = resolve(import.meta.dir, '..');
const PACK_OUT = mkdtempSync(join(tmpdir(), 'inbrowser-pack-'));
const SCRATCH = mkdtempSync(join(tmpdir(), 'inbrowser-smoke-'));
const AGENT_INSTALL_SCRATCH = mkdtempSync(join(tmpdir(), 'inbrowser-agent-install-'));
const NODE_INSTALL_SCRATCH = mkdtempSync(join(tmpdir(), 'inbrowser-node-install-'));
const DRIVER_INSTALL_SCRATCH = mkdtempSync(join(tmpdir(), 'inbrowser-driver-install-'));
const NPM_CACHE = join(PACK_OUT, '.npm-cache');

interface PackSpec {
  name:
    | '@inbrowser/resumable'
    | '@inbrowser/relay'
    | '@inbrowser/workspace'
    | '@inbrowser/sandbox'
    | '@inbrowser/node'
    | '@inbrowser/driver'
    | '@inbrowser/agent'
    | '@inbrowser/model';
  dir: string;
  /** Must appear in tarball. */
  expectFiles: string[];
  /** Must NOT appear in tarball. */
  forbidFiles: RegExp[];
}

const SPECS: PackSpec[] = [
  {
    name: '@inbrowser/resumable',
    dir: 'packages/resumable',
    expectFiles: [
      'package/dist/index.js',
      'package/dist/index.d.ts',
      'package/README.md',
      'package/dist/http.js',
      'package/dist/client.js',
    ],
    forbidFiles: [/^package\/src\//, /^package\/test\//, /tsconfig\.json$/],
  },
  {
    name: '@inbrowser/relay',
    dir: 'packages/relay',
    expectFiles: [
      'package/dist/index.js',
      'package/dist/relay.js',
      'package/dist/sse.js',
      // Providers moved to @inbrowser/model (stage 4) — relay no longer
      // ships them; the `forbidFiles` rule below pins that.
      'package/dist/adapters/astro.js',
      'package/dist/adapters/express.js',
      'package/dist/client/index.js',
      'package/dist/client/browser.js',
      'package/README.md',
    ],
    // ...plus no relay-side providers/ dir (clean break, stage 4).
    forbidFiles: [
      /^package\/src\//,
      /^package\/test\//,
      /tsconfig\.json$/,
      /^package\/dist\/providers\//,
    ],
  },
  {
    name: '@inbrowser/workspace',
    dir: 'packages/workspace',
    expectFiles: [
      'package/dist/index.js',
      'package/dist/index.d.ts',
      'package/dist/fs/index.js',
      'package/dist/preview/index.js',
      'package/dist/preview/react.js',
      'package/dist/shell/index.js',
      'package/dist/git/index.js',
      'package/dist/packages/index.js',
      'package/README.md',
      'package/AGENTS.md',
    ],
    forbidFiles: [/^package\/src\//, /^package\/test\//, /tsconfig\.json$/],
  },
  {
    name: '@inbrowser/sandbox',
    dir: 'packages/sandbox',
    expectFiles: [
      'package/dist/index.js',
      'package/dist/index.d.ts',
      'package/dist/workspace.js',
      'package/dist/workspace.d.ts',
      'package/dist/node.js',
      'package/dist/node.d.ts',
      'package/README.md',
      'package/AGENTS.md',
      'package/docs/overview.md',
      'package/docs/how-to-wire-an-agent.md',
      'package/docs/reference.md',
    ],
    forbidFiles: [/^package\/src\//, /^package\/test\//, /tsconfig\.json$/],
  },
  {
    name: '@inbrowser/node',
    dir: 'packages/node',
    expectFiles: [
      'package/dist/runtime.js',
      'package/dist/kernel.js',
      'package/dist/process.js',
      'package/dist/sw.js',
      'package/dist/service-worker.js',
      'package/dist/sync-wait-worker.js',
      'package/dist/sqlite.wasm',
      'package/dist/zlib-brotli.wasm',
      'package/dist/zlib-zstd.wasm',
      'package/dist/preview-origin/__inbrowser_preview_sw.js',
      'package/dist/types/index.d.ts',
      'package/dist/types/service-worker.d.ts',
      'package/dist/THIRD_PARTY_NOTICES.txt',
      'package/README.md',
      'package/AGENTS.md',
    ],
    forbidFiles: [
      /^package\/src\//,
      /^package\/tests?\//,
      /^package\/vendor\//,
      /^package\/dist\/context-compiler-worker\.js$/,
      /^package\/dist\/context-esbuild\.wasm$/,
      /\.js\.map$/,
      /tsconfig.*\.json$/,
    ],
  },
  {
    name: '@inbrowser/driver',
    dir: 'packages/driver',
    expectFiles: [
      'package/dist/index.js',
      'package/dist/preload.js',
      'package/dist/preload.iife.js',
      'package/dist/tools.js',
      'package/dist/puppeteer.js',
      'package/dist/types/index.d.ts',
      'package/dist/types/preload/export.d.ts',
      'package/dist/types/tools/index.d.ts',
      'package/dist/types/puppeteer/index.d.ts',
      'package/dist/THIRD_PARTY_NOTICES.txt',
      'package/LICENSE',
      'package/THIRD_PARTY_NOTICES.txt',
      'package/README.md',
      'package/AGENTS.md',
    ],
    forbidFiles: [
      /^package\/src\//,
      /^package\/tests?\//,
      /^package\/scripts\//,
      /tsconfig.*\.json$/,
      /playwright\.config\.ts$/,
      /vitest\.config\.ts$/,
    ],
  },
  {
    name: '@inbrowser/agent',
    dir: 'packages/agent',
    expectFiles: [
      'package/dist/index.js',
      'package/dist/index.d.ts',
      'package/dist/cli/index.js',
      'package/dist/node.js',
      'package/dist/sandbox/index.js',
      'package/bin/agent.ts',
      'package/README.md',
      'package/AGENTS.md',
    ],
    forbidFiles: [/^package\/src\//, /^package\/test\//, /tsconfig\.json$/],
  },
  {
    name: '@inbrowser/model',
    dir: 'packages/model',
    expectFiles: [
      'package/dist/index.js',
      'package/dist/index.d.ts',
      'package/dist/local.js',
      'package/dist/local.d.ts',
      'package/dist/contract.js',
      'package/dist/contract.d.ts',
      'package/dist/engine-client.js',
      'package/dist/presets.js',
      'package/dist/worker.js',
      'package/dist/think.js',
      'package/dist/parse-tool-calls.js',
      // The cloud provider factories + the retry decorator now live here
      // (stage 4).
      'package/dist/with-retry.js',
      'package/dist/providers/gemini.js',
      'package/dist/providers/gemini-protocol.js',
      'package/dist/providers/firebase-ai-logic.js',
      'package/dist/providers/openrouter.js',
      'package/dist/providers/openrouter-oauth.js',
      'package/dist/providers/requesty.js',
      'package/dist/providers/anthropic.js',
      'package/dist/providers/oai-compat.js',
      'package/dist/providers/ollama.js',
      'package/dist/providers/llama-server.js',
      'package/dist/providers/claude-cli.js',
      'package/dist/providers/claude-code.js',
      'package/README.md',
      'package/AGENTS.md',
    ],
    forbidFiles: [/^package\/src\//, /^package\/test\//, /tsconfig\.json$/],
  },
];

let passed = 0;
let failed = 0;

function step(name: string): void {
  console.log(`\n━━━ ${name} ━━━`);
}

function ok(msg: string): void {
  console.log(`  ✓ ${msg}`);
  passed++;
}

function fail(msg: string): never {
  console.error(`  ✗ ${msg}`);
  failed++;
  throw new Error(msg);
}

async function build(): Promise<void> {
  step('build all packages');
  // `tsc` does not delete stale outputs. Providers moved out of relay long
  // ago; clear any leftover dist/providers so the pack forbid rule stays honest.
  const staleRelayProviders = join(ROOT, 'packages/relay/dist/providers');
  if (existsSync(staleRelayProviders)) {
    await $`find ${staleRelayProviders} -type f -delete`.quiet();
    await $`rmdir ${staleRelayProviders}`.quiet().nothrow();
  }
  await $`bun run build`.cwd(ROOT);
  ok('bun run build');
}

async function pack(spec: PackSpec): Promise<string> {
  const pkgDir = join(ROOT, spec.dir);
  // `bun pm pack` rewrites `workspace:*` → resolved version; `npm pack`
  // does not, which makes the tarball uninstallable. `--quiet` prints
  // the tarball's full path as a single line.
  const out = await $`bun pm pack --destination ${PACK_OUT} --quiet`.cwd(pkgDir).text();
  return out.trim();
}

async function verifyTarball(spec: PackSpec, tarball: string): Promise<void> {
  step(`verify ${spec.name} tarball`);
  const contents = (await $`tar -tzf ${tarball}`.text()).split('\n').filter(Boolean);
  for (const expected of spec.expectFiles) {
    if (!contents.includes(expected)) fail(`missing in tarball: ${expected}`);
    ok(`contains ${expected}`);
  }
  for (const forbid of spec.forbidFiles) {
    const hits = contents.filter((c) => forbid.test(c));
    if (hits.length > 0)
      fail(`forbidden in tarball: ${forbid} (${hits.length} hits, e.g. ${hits[0]})`);
    ok(`no ${forbid}`);
  }
  const manifestText = await $`tar -xOzf ${tarball} package/package.json`.text();
  const manifest = JSON.parse(manifestText) as Record<string, unknown>;
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    const entries = manifest[section] as Record<string, string> | undefined;
    if (!entries) continue;
    for (const [dep, range] of Object.entries(entries)) {
      if (range.startsWith('workspace:')) {
        fail(`${spec.name} tarball still contains unresolved ${section}.${dep}: ${range}`);
      }
    }
  }
  ok('no unresolved workspace: specifiers in packed package.json');
}

async function scratchInstall(tarballs: string[]): Promise<void> {
  step('scratch install');
  await $`npm init -y`.cwd(SCRATCH).quiet();
  // npm needs the tarballs by path; pass all packages at once so peer
  // resolution sees them together.
  await $`npm install --silent --no-audit --no-fund --cache ${NPM_CACHE} ${tarballs}`.cwd(SCRATCH);
  ok(`installed ${tarballs.length} packages into ${SCRATCH}`);

  // Optional peers must stay out of a plain install across all tarballs.
  const unexpectedPeers =
    await $`npm ls @huggingface/transformers onnxruntime-node @modelcontextprotocol/sdk @opentui/core @opentui/react react --all --parseable`
      .cwd(SCRATCH)
      .nothrow()
      .text();
  if (unexpectedPeers.trim()) {
    fail(`default install pulled optional peer dependencies:\n${unexpectedPeers.trim()}`);
  }
  ok('default install excludes transformers, MCP SDK, OpenTUI, and react');

  // Install the explicit opt-in peers needed for exercising `@inbrowser/agent/cli`
  // and `@inbrowser/agent/node` during `importTest()`.
  await $`npm install --silent --no-save --no-audit --no-fund --cache ${NPM_CACHE} @modelcontextprotocol/sdk@^1.0.0 react@^19.0.0`.cwd(
    SCRATCH,
  );
  ok('installed explicit optional peers for CLI/node import checks');
}

async function verifyDefaultAgentInstall(
  tarballs: ReadonlyMap<PackSpec['name'], string>,
): Promise<void> {
  step('default agent install has zero heavy third-party deps and clean .d.ts');
  await $`npm init -y`.cwd(AGENT_INSTALL_SCRATCH).quiet();

  // Supply only the browser-pure agent dependency chain (`model`, `sandbox`,
  // `agent`). Optional workspace/CLI/MCP/TUI/local-model peers must stay out.
  const localPackages = ['@inbrowser/model', '@inbrowser/sandbox', '@inbrowser/agent'] as const;
  const localTarballs = localPackages.map((name) => {
    const tarball = tarballs.get(name);
    if (!tarball) fail(`missing packed dependency for default agent install: ${name}`);
    return tarball;
  });
  await $`npm install --silent --no-audit --no-fund --cache ${NPM_CACHE} ${localTarballs}`.cwd(
    AGENT_INSTALL_SCRATCH,
  );

  const topEntries = readdirSync(join(AGENT_INSTALL_SCRATCH, 'node_modules')).filter(
    (entry) => !entry.startsWith('.'),
  );
  if (topEntries.length !== 1 || topEntries[0] !== '@inbrowser') {
    fail(
      `default @inbrowser/agent install pulled unexpected third-party packages: ${topEntries.join(', ')}`,
    );
  }
  const scopedEntries = readdirSync(join(AGENT_INSTALL_SCRATCH, 'node_modules/@inbrowser')).sort();
  if (JSON.stringify(scopedEntries) !== JSON.stringify(['agent', 'model', 'sandbox'])) {
    fail(`unexpected @inbrowser packages installed: ${scopedEntries.join(', ')}`);
  }
  ok('plain npm install contains only @inbrowser/{agent,model,sandbox} with zero heavy peers');

  // Verify strict TypeScript checks pass on packed browser entrypoints without
  // optional peers (`@modelcontextprotocol/sdk`, `@inbrowser/workspace`, `ws`, `react`, `@types/node`).
  await Bun.write(
    join(AGENT_INSTALL_SCRATCH, 'browser-check.ts'),
    `import {
  createAgentSession,
  createReactLoopStrategy,
  createToolRegistry,
  type ModelClient,
  type ReasoningEffort,
} from '@inbrowser/agent';
import { createSandboxAgentTools } from '@inbrowser/agent/sandbox';
import type { ContextWindowTraceHostContext } from '@inbrowser/agent/usage';
import { emptyModelUsage, withRetry, type ModelRequest } from '@inbrowser/model';
import { createSandbox, standardSandboxTools, type Sandbox } from '@inbrowser/sandbox';
import { createNodeSandbox, createNpmPackageService, nodeSandboxTools, previewPortTool, type NodeSandbox } from '@inbrowser/sandbox/node';

export const surface = {
  createAgentSession,
  createReactLoopStrategy,
  createToolRegistry,
  createSandboxAgentTools,
  emptyModelUsage,
  withRetry,
  createSandbox,
  standardSandboxTools,
  createNodeSandbox,
  createNpmPackageService,
  nodeSandboxTools,
  previewPortTool,
};
export type CheckTypes = {
  client: ModelClient;
  effort: ReasoningEffort;
  req: ModelRequest;
  sandbox: Sandbox;
  nodeSandbox: NodeSandbox;
  ctx: ContextWindowTraceHostContext;
};
`,
  );
  await Bun.write(
    join(AGENT_INSTALL_SCRATCH, 'tsconfig.browser.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
      include: ['browser-check.ts'],
    }),
  );
  const tscBin = join(ROOT, 'node_modules/.bin/tsc');
  await $`${tscBin} -p tsconfig.browser.json`.cwd(AGENT_INSTALL_SCRATCH);
  ok('browser @inbrowser/{model,sandbox,agent} typecheck cleanly with skipLibCheck: false');
}

async function verifyZeroDepsNodeInstall(
  tarballs: ReadonlyMap<PackSpec['name'], string>,
): Promise<void> {
  step('standalone @inbrowser/node install has zero third-party deps and clean .d.ts');
  await $`npm init -y`.cwd(NODE_INSTALL_SCRATCH).quiet();
  const nodeTarball = tarballs.get('@inbrowser/node');
  if (!nodeTarball) fail('missing packed @inbrowser/node tarball');
  await $`npm install --silent --no-audit --no-fund --cache ${NPM_CACHE} ${nodeTarball}`.cwd(
    NODE_INSTALL_SCRATCH,
  );
  const topEntries = readdirSync(join(NODE_INSTALL_SCRATCH, 'node_modules')).filter(
    (entry) => !entry.startsWith('.'),
  );
  if (topEntries.length !== 1 || topEntries[0] !== '@inbrowser') {
    fail(`@inbrowser/node installed unexpected third-party packages: ${topEntries.join(', ')}`);
  }
  const scopedEntries = readdirSync(join(NODE_INSTALL_SCRATCH, 'node_modules/@inbrowser'));
  if (scopedEntries.length !== 1 || scopedEntries[0] !== 'node') {
    fail(`@inbrowser/node installed unexpected @inbrowser packages: ${scopedEntries.join(', ')}`);
  }
  ok('standalone @inbrowser/node installs zero third-party packages');

  await Bun.write(
    join(NODE_INSTALL_SCRATCH, 'consumer-dom.ts'),
    `import { BrowserContainer, SandboxContainer, DEFAULT_RESOURCE_POLICY, RuntimeError } from '@inbrowser/node';
import { installSandboxHost } from '@inbrowser/node/sandbox-host';
export const surface = {
  BrowserContainer,
  SandboxContainer,
  DEFAULT_RESOURCE_POLICY,
  RuntimeError,
  installSandboxHost,
};
`,
  );
  await Bun.write(
    join(NODE_INSTALL_SCRATCH, 'consumer-sw.ts'),
    `import { installRuntimeServiceWorker, isRuntimeRequest } from '@inbrowser/node/service-worker';
export const swSurface = {
  installRuntimeServiceWorker,
  isRuntimeRequest,
};
`,
  );
  await Bun.write(
    join(NODE_INSTALL_SCRATCH, 'tsconfig.dom.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
      include: ['consumer-dom.ts'],
    }),
  );
  await Bun.write(
    join(NODE_INSTALL_SCRATCH, 'tsconfig.sw.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'WebWorker'],
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
      include: ['consumer-sw.ts'],
    }),
  );
  const tscBin = join(ROOT, 'node_modules/.bin/tsc');
  await $`${tscBin} -p tsconfig.dom.json`.cwd(NODE_INSTALL_SCRATCH);
  await $`${tscBin} -p tsconfig.sw.json`.cwd(NODE_INSTALL_SCRATCH);
  await Bun.write(
    join(NODE_INSTALL_SCRATCH, 'consumer-dom.mts'),
    `import { BrowserContainer, SandboxContainer, DEFAULT_RESOURCE_POLICY, RuntimeError } from '@inbrowser/node';
import { installSandboxHost } from '@inbrowser/node/sandbox-host';
export const surface = {
  BrowserContainer,
  SandboxContainer,
  DEFAULT_RESOURCE_POLICY,
  RuntimeError,
  installSandboxHost,
};
`,
  );
  await Bun.write(
    join(NODE_INSTALL_SCRATCH, 'consumer-sw.mts'),
    `import { installRuntimeServiceWorker, isRuntimeRequest } from '@inbrowser/node/service-worker';
export const swSurface = {
  installRuntimeServiceWorker,
  isRuntimeRequest,
};
`,
  );
  await Bun.write(
    join(NODE_INSTALL_SCRATCH, 'tsconfig.nodenext.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
      include: ['consumer-dom.mts'],
    }),
  );
  await Bun.write(
    join(NODE_INSTALL_SCRATCH, 'tsconfig.sw-nodenext.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2022', 'WebWorker'],
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
      include: ['consumer-sw.mts'],
    }),
  );
  await $`${tscBin} -p tsconfig.nodenext.json`.cwd(NODE_INSTALL_SCRATCH);
  await $`${tscBin} -p tsconfig.sw-nodenext.json`.cwd(NODE_INSTALL_SCRATCH);
  ok(
    '@inbrowser/node .d.ts passes strict DOM and WebWorker consumer tsc (Bundler + NodeNext) with skipLibCheck: false',
  );
}

async function verifyZeroDepsDriverInstall(
  tarballs: ReadonlyMap<PackSpec['name'], string>,
): Promise<void> {
  step('standalone @inbrowser/driver install has zero third-party deps and clean .d.ts');
  await $`npm init -y`.cwd(DRIVER_INSTALL_SCRATCH).quiet();
  const driverTarball = tarballs.get('@inbrowser/driver');
  if (!driverTarball) fail('missing packed @inbrowser/driver tarball');
  await $`npm install --silent --no-audit --no-fund --cache ${NPM_CACHE} ${driverTarball}`.cwd(
    DRIVER_INSTALL_SCRATCH,
  );
  const topEntries = readdirSync(join(DRIVER_INSTALL_SCRATCH, 'node_modules')).filter(
    (entry) => !entry.startsWith('.'),
  );
  if (topEntries.length !== 1 || topEntries[0] !== '@inbrowser') {
    fail(`@inbrowser/driver installed unexpected third-party packages: ${topEntries.join(', ')}`);
  }
  const scopedEntries = readdirSync(join(DRIVER_INSTALL_SCRATCH, 'node_modules/@inbrowser'));
  if (scopedEntries.length !== 1 || scopedEntries[0] !== 'driver') {
    fail(`@inbrowser/driver installed unexpected @inbrowser packages: ${scopedEntries.join(', ')}`);
  }
  ok('standalone @inbrowser/driver installs zero third-party or optional peer packages');

  await Bun.write(
    join(DRIVER_INSTALL_SCRATCH, 'consumer-dom.ts'),
    `import {
  DriverError,
  buildContainerPreviewClientScript,
  connectContainerPreview,
  connectIframe,
  connectPort,
  connectSandboxPreview,
} from '@inbrowser/driver';
import { DRIVER_PRELOAD_BYTE_LENGTH, DRIVER_PRELOAD_SOURCE } from '@inbrowser/driver/preload';
import { createDriverTools } from '@inbrowser/driver/tools';
export const driverSurface = {
  DriverError,
  buildContainerPreviewClientScript,
  connectContainerPreview,
  connectIframe,
  connectPort,
  connectSandboxPreview,
  DRIVER_PRELOAD_BYTE_LENGTH,
  DRIVER_PRELOAD_SOURCE,
  createDriverTools,
};
`,
  );
  await Bun.write(
    join(DRIVER_INSTALL_SCRATCH, 'tsconfig.dom.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
      include: ['consumer-dom.ts'],
    }),
  );
  const tscBin = join(ROOT, 'node_modules/.bin/tsc');
  await $`${tscBin} -p tsconfig.dom.json`.cwd(DRIVER_INSTALL_SCRATCH);
  ok('@inbrowser/driver .d.ts passes strict DOM consumer tsc with skipLibCheck: false');
}

async function importTest(): Promise<void> {
  step('import + invoke from scratch dir');
  const testFile = join(SCRATCH, 'test.mjs');
  await Bun.write(
    testFile,
    `
import assert from 'node:assert/strict';

// === @inbrowser/resumable (ROOT-ONLY barrel) ===
// Stores, the SSE HTTP binding, and the reconnecting client all hang off
// the single root export now (no /memory, /rtdb, /http, /client subpaths).
import {
  createMemoryJobStore,
  sseFromJob,
  createResumableClient as createResumableJobClient,
  installBrowserLifecycle as installResumableLifecycle,
} from '@inbrowser/resumable';
const store = createMemoryJobStore();
assert.equal(typeof store.create, 'function');
assert.equal(typeof store.append, 'function');
console.log('  ✓ resumable: createMemoryJobStore wired (root barrel)');
assert.equal(typeof sseFromJob, 'function', 'resumable: sseFromJob');
assert.equal(typeof createResumableJobClient, 'function', 'resumable: createResumableClient');
assert.equal(typeof installResumableLifecycle, 'function', 'resumable: installBrowserLifecycle');
console.log('  ✓ resumable: http binding + client lifted to root barrel');

// === @inbrowser/relay ===
// Providers moved to @inbrowser/model (stage 4) — relay no longer exports
// them; it exposes the transport + client + SSE utilities.
import {
  createRelay,
  createResumableClient,
  installBrowserLifecycle,
  encodeSseEvent,
  readSseDataLines,
  SSE_DONE_LINE,
  createAstroRoutes,
  createExpressHandlers,
} from '@inbrowser/relay';
assert.equal(typeof createRelay, 'function');
console.log('  ✓ relay: createRelay exported (providers moved to @inbrowser/model)');

// Client + SSE utilities + framework adapters all on the ROOT barrel now
// (no /client, /sse, /adapters/* subpaths).
assert.equal(typeof createResumableClient, 'function');
assert.equal(typeof installBrowserLifecycle, 'function');
assert.equal(typeof encodeSseEvent, 'function');
assert.equal(typeof readSseDataLines, 'function');
assert.equal(typeof SSE_DONE_LINE, 'string');
console.log('  ✓ relay: client + SSE utilities on root barrel');

assert.equal(typeof createAstroRoutes, 'function', 'relay: createAstroRoutes');
assert.equal(typeof createExpressHandlers, 'function', 'relay: createExpressHandlers');
console.log('  ✓ relay: astro + express adapters on root barrel');

// === @inbrowser/agent ===
import {
  createAgentSession,
  createAgentTools,
  createReactLoopStrategy,
  createToolRegistry,
} from '@inbrowser/agent';
assert.equal(typeof createAgentSession, 'function');
assert.equal(typeof createAgentTools, 'function');
assert.equal(typeof createToolRegistry, 'function');
assert.equal(typeof createReactLoopStrategy, 'function');
console.log('  ✓ agent: createAgentSession + tool registry + strategy exported');

// === sub-exports resolve ===
import * as agentCli from '@inbrowser/agent/cli';
assert.equal(typeof agentCli.main, 'function');
console.log('  ✓ agent/cli: main exported');

import * as agentNode from '@inbrowser/agent/node';
assert.equal(typeof agentNode.openEventLog, 'function');
console.log('  ✓ agent/node: openEventLog exported');

import * as sandboxBridge from '@inbrowser/agent/sandbox';
assert.equal(typeof sandboxBridge.createSandboxAgentTools, 'function');
console.log('  ✓ agent/sandbox: sandbox bridge exported');

// === @inbrowser/workspace + @inbrowser/sandbox ===
import { createBrowserWorkspace } from '@inbrowser/workspace';
import {
  createRuntimeAdapter,
  createSandbox,
  standardSandboxTools,
} from '@inbrowser/sandbox';
import * as sandboxRoot from '@inbrowser/sandbox';
import { createWorkspaceSandbox } from '@inbrowser/sandbox/workspace';
assert.equal(typeof createBrowserWorkspace, 'function');
assert.equal(typeof createWorkspaceSandbox, 'function');
assert.equal(sandboxRoot.createWorkspaceSandbox, undefined, 'createWorkspaceSandbox belongs on /workspace subpath');
assert.equal(typeof standardSandboxTools, 'function');
assert.equal(typeof createSandbox, 'function');
assert.equal(typeof createRuntimeAdapter, 'function');

const workspace = await createBrowserWorkspace({ id: 'smoke-pack', storage: 'memory' });
const sandbox = await createWorkspaceSandbox({ workspace });
assert.ok(sandbox.tools.get('write'), 'sandbox should install standard write tool');
const write = await sandbox.tools.run('write', { path: 'notes.txt', content: 'one' });
assert.equal(write.ok, true, 'sandbox write should succeed');
const checkpoint = await sandbox.checkpoints.create('before edit');
await sandbox.tools.run('write', { path: 'notes.txt', content: 'two' });
await sandbox.checkpoints.restore(checkpoint.id);
const read = await sandbox.tools.run('read', { path: 'notes.txt' });
assert.equal(read.ok, true, 'sandbox read should succeed');
assert.equal(read.data.content, 'one');
const sandboxTools = sandboxBridge.createSandboxAgentTools(sandbox, { names: ['read'] });
assert.equal(sandboxTools.list().length, 1);
assert.equal(sandboxTools.list()[0].name, 'read');
const dispatchRead = await sandboxTools.execute(
  { id: 'read-notes', name: 'read', args: { path: 'notes.txt' } },
  { signal: new AbortController().signal },
);
assert.equal(dispatchRead.ok, true);
console.log('  ✓ workspace+sandbox: memory workspace, tools, checkpoints, and agent bridge work');

// === @inbrowser/sandbox/node ===
import { createNodeSandbox, createNpmPackageService, nodeSandboxTools, previewPortTool } from '@inbrowser/sandbox/node';
assert.equal(typeof createNodeSandbox, 'function');
assert.equal(typeof createNpmPackageService, 'function');
assert.equal(typeof nodeSandboxTools, 'function');
assert.equal(typeof previewPortTool, 'function');
assert.equal(sandboxRoot.createNodeSandbox, undefined, 'createNodeSandbox belongs on /node subpath');
assert.equal(sandboxRoot.createNpmPackageService, undefined, 'createNpmPackageService belongs on /node subpath');
const fakeFiles = new Map([['/app', { dir: true }]]);
const fakeNodeSandbox = await createNodeSandbox({
  container: {
    id: 'smoke-node',
    fs: {
      async readFile(p) { return fakeFiles.get(p)?.data ?? ''; },
      async writeFile(p, d) { fakeFiles.set(p, { dir: false, data: typeof d === 'string' ? d : new TextDecoder().decode(d) }); },
      async readdir() { return []; },
      async stat(p) { return { type: fakeFiles.get(p)?.dir ? 'directory' : 'file', mode: 0o644, size: 0 }; },
      async lstat(p) { return { type: fakeFiles.get(p)?.dir ? 'directory' : 'file', mode: 0o644, size: 0 }; },
      async mkdir(p) { fakeFiles.set(p, { dir: true }); },
      async rename() {},
      async rm(p) { fakeFiles.delete(p); },
    },
    async spawn() {
      return { pid: 1, exit: Promise.resolve(0), stdoutText: 'ok', stderrText: '', stdoutTruncatedBytes: 0, stderrTruncatedBytes: 0, async kill() {} };
    },
    async preview(port) { return \`/__preview__/smoke-node/\${port}/\`; },
    unpreview() {},
  },
  cwd: '/app',
  watch: false,
});
const nodePort = await fakeNodeSandbox.tools.run('preview_port', { port: 3000 });
assert.equal(nodePort.ok, true);
assert.equal(nodePort.data.port, 3000);
assert.equal(fakeNodeSandbox.capabilities.packages, false);
assert.equal(fakeNodeSandbox.tools.get('package_install'), undefined);
fakeNodeSandbox.destroy();
console.log('  \\u2713 sandbox/node: createNodeSandbox, preview_port, and structural container seam work');

// === @inbrowser/model/local ===
// Import shape only — createEngine() needs the optional
// @huggingface/transformers peer and a real model to do useful inference.
// Keeping this surface on /local lets cloud-only consumers avoid loading it.
import {
  createEngine,
  definePreset,
  splitThinking,
  parseToolCalls,
  gemma4_E2B,
  gemma4_E4B,
  smollm2_360m,
  qwen2_5_coder_1_5b,
  qwen3_1_7b,
  deepseek_r1_qwen_1_5b,
} from '@inbrowser/model/local';
assert.equal(typeof createEngine, 'function');
assert.equal(typeof definePreset, 'function');
assert.equal(typeof splitThinking, 'function');
assert.equal(typeof parseToolCalls, 'function');
for (const [name, p] of [
  ['gemma4_E2B', gemma4_E2B],
  ['gemma4_E4B', gemma4_E4B],
  ['smollm2_360m', smollm2_360m],
  ['qwen2_5_coder_1_5b', qwen2_5_coder_1_5b],
  ['qwen3_1_7b', qwen3_1_7b],
  ['deepseek_r1_qwen_1_5b', deepseek_r1_qwen_1_5b],
]) {
  assert.equal(typeof p.model.modelId, 'string', \`preset \${name} should have model.modelId\`);
  assert.equal(typeof p.dtype, 'string', \`preset \${name} should have dtype\`);
}
console.log('  ✓ model/local: createEngine + utilities + six presets exported');

// Calling the local surface without its optional runtime should fail with an
// actionable message, not a raw module-resolution stack.
const missingPeerEngine = createEngine(smollm2_360m);
await assert.rejects(
  missingPeerEngine.ensureReady(),
  (error) => {
    assert.equal(error instanceof Error, true);
    assert.ok(
      error.message.includes(
        'Local inference requires the optional peer @huggingface/transformers',
      ),
    );
    return true;
  },
);
console.log('  ✓ model/local: missing optional peer reports an actionable install error');

// Worker host/connect helpers belong to the opt-in local entrypoint too.
import * as localModel from '@inbrowser/model/local';
assert.equal(typeof localModel.hostEngineInWorker, 'function');
assert.equal(typeof localModel.connectWorkerEngine, 'function');
console.log('  ✓ model/local: worker host/connect helpers exported');

// === @inbrowser/model root stays free of provider factories ===
import { withRetry } from '@inbrowser/model';
import * as modelRoot from '@inbrowser/model';
assert.equal(typeof withRetry, 'function', 'model root: withRetry');
assert.equal('geminiModelClient' in modelRoot, false, 'model root must not export geminiModelClient');
assert.equal('createEngine' in modelRoot, false, 'model root must not export createEngine');
console.log('  ✓ model root: withRetry only; no provider/engine factories');

// === @inbrowser/model/providers/* ===
import { geminiModelClient } from '@inbrowser/model/providers/gemini';
import { ollamaModelClient } from '@inbrowser/model/providers/ollama';
import { openaiCompatModelClient } from '@inbrowser/model/providers/oai-compat';
import { llamaServerModelClient } from '@inbrowser/model/providers/llama-server';
import { anthropicModelClient } from '@inbrowser/model/providers/anthropic';
import { claudeCliModelClient } from '@inbrowser/model/providers/claude-cli';
import { createFirebaseAiLogicModelClient } from '@inbrowser/model/providers/firebase-ai-logic';
for (const [name, fn] of [
  ['geminiModelClient', geminiModelClient],
  ['ollamaModelClient', ollamaModelClient],
  ['openaiCompatModelClient', openaiCompatModelClient],
  ['llamaServerModelClient', llamaServerModelClient],
  ['anthropicModelClient', anthropicModelClient],
  ['claudeCliModelClient', claudeCliModelClient],
  ['createFirebaseAiLogicModelClient', createFirebaseAiLogicModelClient],
]) {
  assert.equal(typeof fn, 'function', \`model providers: \${name} should be a function\`);
}
// Constructing a factory yields a ModelClient (id + supportsTools + chat).
const geminiClient = geminiModelClient({ apiKey: 'sk-test', model: 'gemini-3-flash-preview' });
assert.equal(geminiClient.id, 'gemini:gemini-3-flash-preview');
assert.equal(typeof geminiClient.chat, 'function');
const llamaClient = llamaServerModelClient({ model: 'qwen2.5-coder' });
assert.equal(llamaClient.id, 'llama:qwen2.5-coder');
assert.equal(typeof llamaClient.chat, 'function');

// Firebase itself is deliberately absent from this scratch install. A
// caller-constructed structural model is enough to use the adapter.
const firebaseClient = createFirebaseAiLogicModelClient({
  model: 'models/gemini-3.5-flash',
  async generateContentStream(request, options) {
    assert.equal(request.contents[0].parts[0].text, 'smoke');
    assert.equal(options.signal.aborted, false);
    return {
      stream: (async function* () {
        yield {
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
        };
      })(),
      response: Promise.resolve({}),
    };
  },
});
assert.equal(firebaseClient.id, 'firebase-ai-logic:models/gemini-3.5-flash');
assert.equal(firebaseClient.supportsTools, true);
const firebaseEvents = [];
for await (const event of firebaseClient.chat(
  {
    messages: [{ role: 'user', text: 'smoke' }],
    tools: [],
    toolUseEnabled: false,
  },
  new AbortController().signal,
)) {
  firebaseEvents.push(event);
}
assert.deepEqual(firebaseEvents, [
  { kind: 'text', text: 'ok' },
  { kind: 'usage', usage: { promptTokens: 1, outputTokens: 1 } },
]);
console.log('  ✓ model/providers: factories + Firebase adapter resolve from subpaths');

// The engine→ModelClient adapter resolves from /local and is a function
// (the on-device engine is now a ModelClient).
import { createEngineModelClient } from '@inbrowser/model/local';
assert.equal(typeof createEngineModelClient, 'function', 'model/local: createEngineModelClient');
console.log('  ✓ model/local: createEngineModelClient resolves');

// === @inbrowser/node + @inbrowser/node/service-worker + @inbrowser/node/sandbox-host ===
import {
  BrowserContainer,
  SandboxContainer,
  installSandboxHost,
  DEFAULT_RESOURCE_POLICY,
  resolveResourcePolicy,
  UNBOUNDED,
  RuntimeError,
} from '@inbrowser/node';
import { installRuntimeServiceWorker, isRuntimeRequest } from '@inbrowser/node/service-worker';
import { installSandboxHost as sandboxHostSubpath } from '@inbrowser/node/sandbox-host';
assert.equal(typeof BrowserContainer, 'function');
assert.equal(typeof BrowserContainer.boot, 'function');
assert.equal(typeof SandboxContainer, 'function');
assert.equal(typeof SandboxContainer.boot, 'function');
assert.equal(typeof installSandboxHost, 'function');
assert.equal(installSandboxHost, sandboxHostSubpath);
assert.equal(typeof DEFAULT_RESOURCE_POLICY.filesystem.maxTotalBytes, 'number');
assert.equal(typeof resolveResourcePolicy, 'function');
assert.equal(UNBOUNDED, Infinity);
assert.equal(typeof RuntimeError, 'function');
assert.equal(typeof installRuntimeServiceWorker, 'function');
assert.equal(typeof isRuntimeRequest, 'function');
globalThis.self = { location: new URL('https://example.test/') };
assert.equal(isRuntimeRequest(new Request('https://example.test/__preview__/abc/3000/')), true);
assert.equal(isRuntimeRequest(new Request('https://example.test/index.html')), false);
delete globalThis.self;
console.log('  ✓ node: BrowserContainer, SandboxContainer, policies, errors, and service-worker resolve');

// === @inbrowser/driver + /preload + /tools ===
import {
  DriverError,
  buildContainerPreviewClientScript,
  connectContainerPreview,
  connectIframe,
  connectPort,
  connectSandboxPreview,
} from '@inbrowser/driver';
import { DRIVER_PRELOAD_BYTE_LENGTH, DRIVER_PRELOAD_SOURCE } from '@inbrowser/driver/preload';
import { createDriverTools } from '@inbrowser/driver/tools';
assert.equal(typeof DriverError, 'function');
assert.equal(typeof connectContainerPreview, 'function');
assert.equal(connectContainerPreview, connectSandboxPreview);
assert.equal(typeof connectIframe, 'function');
assert.equal(typeof connectPort, 'function');
assert.equal(typeof DRIVER_PRELOAD_SOURCE, 'string');
assert.ok(DRIVER_PRELOAD_BYTE_LENGTH > 0 && DRIVER_PRELOAD_BYTE_LENGTH <= 45_056);
assert.ok(buildContainerPreviewClientScript('window.__extra = 1;').includes('window.__extra = 1;'));
const driverRegistry = createToolRegistry();
const stubTools = createDriverTools({
  capabilities: {
    trustedInput: false,
    shadowDom: 'open',
    capture: { silent: true, gpu: false, video: true },
    eval: false,
  },
  observe: async () => { throw new DriverError('DRIVER_DISPOSED', 'stub'); },
  act: async () => { throw new DriverError('DRIVER_DISPOSED', 'stub'); },
  capture: async () => { throw new DriverError('DRIVER_DISPOSED', 'stub'); },
  eval: async () => { throw new DriverError('DRIVER_EVAL_DISABLED', 'stub'); },
  dispose() {},
});
for (const tool of stubTools) {
  driverRegistry.register(tool);
}
assert.deepEqual(
  driverRegistry.list().map((t) => t.name),
  ['ui_observe', 'ui_act', 'ui_capture'],
);
console.log('  ✓ driver: core, preload bundle, and agent tool registration resolve');
`,
  );
  await $`node test.mjs`.cwd(SCRATCH);
  ok('scratch dir import test passed');

  await Bun.write(
    join(SCRATCH, 'cross-ecosystem-check.ts'),
    `import { createToolRegistry, type ToolHandler } from '@inbrowser/agent';
import { createSandboxAgentTools } from '@inbrowser/agent/sandbox';
import { connectContainerPreview, type PageDriver } from '@inbrowser/driver';
import { createDriverTools } from '@inbrowser/driver/tools';
import type { BrowserContainer, SandboxContainer } from '@inbrowser/node';
import type { SandboxTool } from '@inbrowser/sandbox';
import { createNodeSandbox } from '@inbrowser/sandbox/node';

export async function verifyEcosystemSeams(
  browserContainer: BrowserContainer,
  sandboxContainer: SandboxContainer,
  driver: PageDriver,
): Promise<{ agentTools: ToolHandler[]; sandboxTools: SandboxTool[] }> {
  await connectContainerPreview(browserContainer, 3000);
  await connectContainerPreview(sandboxContainer, 3000);
  const browserSandbox = await createNodeSandbox({ container: browserContainer });
  const isolatedSandbox = await createNodeSandbox({ container: sandboxContainer });
  const nodeAgentTools = createSandboxAgentTools(browserSandbox);
  const isolatedAgentTools = createSandboxAgentTools(isolatedSandbox);
  const tools = createDriverTools(driver);
  const registry = createToolRegistry();
  for (const tool of [...tools, ...nodeAgentTools.list(), ...isolatedAgentTools.list()]) {
    registry.register(tool);
  }
  const agentTools: ToolHandler[] = [...tools, ...nodeAgentTools.list()];
  const sandboxTools: SandboxTool[] = [...tools];
  return { agentTools, sandboxTools };
}
`,
  );
  await Bun.write(
    join(SCRATCH, 'tsconfig.ecosystem.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
        noEmit: true,
        types: [],
      },
      include: ['cross-ecosystem-check.ts'],
    }),
  );
  const tscBin = join(ROOT, 'node_modules/.bin/tsc');
  await $`${tscBin} -p tsconfig.ecosystem.json`.cwd(SCRATCH);
  ok(
    '@inbrowser/driver typechecks cleanly against packed @inbrowser/node, @inbrowser/agent, and @inbrowser/sandbox without casts',
  );
}

async function browserBundle(): Promise<void> {
  step('browser-target bundles');
  // The scratch dir already has @inbrowser/relay installed. Resolve
  // through node_modules so the test uses the *packed* output, not the
  // local source. Bundling the ROOT barrel for the browser proves the
  // whole flattened entrypoint is browser-import-safe: the Express
  // adapter's `node:stream` is lazy-`import()`ed inside its handler and
  // its `node:http` imports are type-only, so a browser-target bundle of
  // the root must succeed with NO static `node:` reference.
  const entry = join(SCRATCH, 'node_modules/@inbrowser/relay/dist/index.js');
  if (!existsSync(entry)) fail(`browser entry missing: ${entry}`);
  const out = join(SCRATCH, 'browser-bundle');
  await $`bun build --target=browser --outdir=${out} ${entry}`.cwd(SCRATCH);
  ok(`bundled @inbrowser/relay root barrel for the browser (output: ${out})`);

  // Bundle the packed cloud-only model root in the same HF-free installation.
  // This catches accidental root re-exports of the local engine even though a
  // dynamic import might otherwise make ordinary runtime import tests pass.
  const packedModelEntry = join(SCRATCH, 'node_modules/@inbrowser/model/dist/index.js');
  if (!existsSync(packedModelEntry)) fail(`model browser entry missing: ${packedModelEntry}`);
  // Bundle through a consumer entry. Passing a file inside node_modules
  // directly makes Bun treat its relative re-exports as external, which can
  // produce a tiny but invalid bundle and would not exercise the provider
  // graph we want to keep free of the local runtime.
  const modelEntry = join(SCRATCH, 'model-cloud-entry.mjs');
  await Bun.write(modelEntry, "export * from '@inbrowser/model';\n");
  const modelOut = join(SCRATCH, 'model-browser-bundle');
  await $`bun build --target=browser --outdir=${modelOut} ${modelEntry}`.cwd(SCRATCH);
  for (const file of readdirSync(modelOut)) {
    const output = await Bun.file(join(modelOut, file)).text();
    if (output.includes('@huggingface/transformers') || output.includes('onnxruntime')) {
      fail(`cloud-only @inbrowser/model browser bundle includes local runtime reference: ${file}`);
    }
  }
  ok('packed @inbrowser/model root browser bundle has no Transformers or ONNX reference');

  const nodeConsumerEntry = join(SCRATCH, 'node-browser-entry.mjs');
  await Bun.write(
    nodeConsumerEntry,
    "export { BrowserContainer, SandboxContainer, DEFAULT_RESOURCE_POLICY, RuntimeError } from '@inbrowser/node';\nexport { installRuntimeServiceWorker, isRuntimeRequest } from '@inbrowser/node/service-worker';\n",
  );
  const nodeOut = join(SCRATCH, 'node-browser-bundle');
  await $`bun build --target=browser --outdir=${nodeOut} ${nodeConsumerEntry}`.cwd(SCRATCH);
  ok(`bundled @inbrowser/node + service-worker for the browser (output: ${nodeOut})`);

  const driverConsumerEntry = join(SCRATCH, 'driver-browser-entry.mjs');
  await Bun.write(
    driverConsumerEntry,
    "export { connectContainerPreview, connectIframe, connectPort, DriverError } from '@inbrowser/driver';\nexport { DRIVER_PRELOAD_SOURCE, DRIVER_PRELOAD_BYTE_LENGTH } from '@inbrowser/driver/preload';\nexport { createDriverTools } from '@inbrowser/driver/tools';\n",
  );
  const driverOut = join(SCRATCH, 'driver-browser-bundle');
  await $`bun build --target=browser --outdir=${driverOut} ${driverConsumerEntry}`.cwd(SCRATCH);
  for (const file of readdirSync(driverOut)) {
    const output = await Bun.file(join(driverOut, file)).text();
    if (output.includes('puppeteer-core')) {
      fail(`browser @inbrowser/driver bundle includes puppeteer-core reference: ${file}`);
    }
  }
  ok(`bundled @inbrowser/driver + preload + tools for the browser with zero puppeteer refs`);

  const agentConsumerEntry = join(AGENT_INSTALL_SCRATCH, 'agent-browser-entry.mjs');
  await Bun.write(
    agentConsumerEntry,
    "export * from '@inbrowser/agent';\nexport { createSandboxAgentTools } from '@inbrowser/agent/sandbox';\nexport { createSandbox, standardSandboxTools } from '@inbrowser/sandbox';\nexport { createNodeSandbox, nodeSandboxTools, previewPortTool } from '@inbrowser/sandbox/node';\n",
  );
  const agentOut = join(AGENT_INSTALL_SCRATCH, 'agent-browser-bundle');
  await $`bun build --target=browser --outdir=${agentOut} ${agentConsumerEntry}`.cwd(
    AGENT_INSTALL_SCRATCH,
  );
  for (const file of readdirSync(agentOut)) {
    const output = await Bun.file(join(agentOut, file)).text();
    for (const forbidden of [
      '@inbrowser/workspace',
      '@inbrowser/node',
      'esbuild-wasm',
      'just-bash',
      '@modelcontextprotocol/sdk',
      '@opentui',
    ]) {
      if (output.includes(forbidden)) {
        fail(`browser @inbrowser/agent bundle references optional peer ${forbidden}: ${file}`);
      }
    }
  }
  ok(
    'bundled @inbrowser/agent + /sandbox + @inbrowser/sandbox for the browser with zero Node/TUI/workspace refs',
  );
}

function showTarballSizes(): void {
  step('tarball sizes');
  for (const file of readdirSync(PACK_OUT)) {
    const path = join(PACK_OUT, file);
    const size = statSync(path).size;
    const kb = (size / 1024).toFixed(1);
    console.log(`  ${file.padEnd(40)} ${kb.padStart(8)} KB`);
  }
}

const KEEP_TMP = process.env['KEEP_TMP'] === '1';

let exitCode = 0;

try {
  await build();
  const tarballs: string[] = [];
  const tarballsByName = new Map<PackSpec['name'], string>();
  for (const spec of SPECS) {
    const tar = await pack(spec);
    tarballs.push(tar);
    tarballsByName.set(spec.name, tar);
    await verifyTarball(spec, tar);
  }
  showTarballSizes();
  await verifyDefaultAgentInstall(tarballsByName);
  await verifyZeroDepsNodeInstall(tarballsByName);
  await verifyZeroDepsDriverInstall(tarballsByName);
  await scratchInstall(tarballs);
  await importTest();
  await browserBundle();
  console.log(`\n✓ smoke pack passed — ${passed} checks`);
} catch (err) {
  console.error(`\n✗ smoke pack failed: ${err instanceof Error ? err.message : String(err)}`);
  if (KEEP_TMP) {
    console.error(`  tarballs kept: ${PACK_OUT}`);
    console.error(`  scratch dir kept: ${SCRATCH}`);
  }
  exitCode = 1;
} finally {
  if (!KEEP_TMP) {
    rmSync(PACK_OUT, { recursive: true, force: true });
    rmSync(SCRATCH, { recursive: true, force: true });
    rmSync(AGENT_INSTALL_SCRATCH, { recursive: true, force: true });
    rmSync(NODE_INSTALL_SCRATCH, { recursive: true, force: true });
    rmSync(DRIVER_INSTALL_SCRATCH, { recursive: true, force: true });
  } else {
    console.log(
      `\n(KEEP_TMP=1: tarballs at ${PACK_OUT}, scratch at ${SCRATCH}, agent install at ${AGENT_INSTALL_SCRATCH})`,
    );
  }
}

if (exitCode !== 0) {
  process.exit(exitCode);
}
