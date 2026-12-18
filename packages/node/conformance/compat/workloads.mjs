// Pinned real-world npm workloads exercised through BrowserContainer.install(),
// spawn(), and (for server workloads) preview(). Excluded from the published
// @inbrowser/node tarball and CI; executed via `bun run conformance:compat`.

export const WORKLOADS = [
  {
    id: 'zod',
    tier: 'core',
    dependencies: { zod: '4.6.7' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import { z } from 'zod';
const User = z.object({ id: z.number().int().positive(), name: z.string().min(1), tags: z.array(z.string()).default([]) });
assert.deepEqual(User.parse({ id: 7, name: 'ada' }), { id: 7, name: 'ada', tags: [] });
assert.equal(User.safeParse({ id: -1, name: '' }).success, false);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'ajv',
    tier: 'core',
    dependencies: { ajv: '8.20.0' },
    entry: 'index.cjs',
    files: {
      'index.cjs': `
'use strict';
const assert = require('node:assert/strict');
const Ajv = require('ajv');
const ajv = new Ajv();
const validate = ajv.compile({
  type: 'object',
  properties: { foo: { type: 'integer' }, bar: { type: 'string' } },
  required: ['foo'],
  additionalProperties: false,
});
assert.equal(validate({ foo: 1, bar: 'abc' }), true);
assert.equal(validate({ foo: 'bad' }), false);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'dotenv',
    tier: 'core',
    dependencies: { dotenv: '18.0.10' },
    entry: 'index.cjs',
    files: {
      '.env': 'APP_MODE=browser\nAPP_PORT=4321\nGREETING="hello world"\n',
      'index.cjs': `
'use strict';
const assert = require('node:assert/strict');
const dotenv = require('dotenv');
const res = dotenv.config({ path: '/app/.env', quiet: true });
assert.equal(res.error, undefined);
assert.equal(process.env.APP_MODE, 'browser');
assert.equal(process.env.APP_PORT, '4321');
assert.equal(process.env.GREETING, 'hello world');
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'commander',
    tier: 'core',
    dependencies: { commander: '15.1.0' },
    type: 'module',
    entry: 'index.mjs',
    args: ['greet', 'ada', '--count', '3', '--loud'],
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import { Command } from 'commander';
let seen;
const program = new Command();
program
  .command('greet <name>')
  .option('-c, --count <n>', 'repeat count', (v) => Number.parseInt(v, 10), 1)
  .option('--loud', 'uppercase', false)
  .action((name, opts) => { seen = { name, ...opts }; });
program.parse(process.argv);
assert.deepEqual(seen, { name: 'ada', count: 3, loud: true });
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'marked',
    tier: 'core',
    dependencies: { marked: '18.4.1' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import { marked } from 'marked';
const html = await marked.parse('# Title\\n\\nHello **world** and \`code\`.');
assert.match(html, /<h1>Title<\\/h1>/);
assert.match(html, /<strong>world<\\/strong>/);
assert.match(html, /<code>code<\\/code>/);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'cheerio',
    tier: 'core',
    dependencies: { cheerio: '1.2.0' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
const $ = cheerio.load('<ul id="list"><li class="a">one</li><li>two</li></ul>');
$('li.a').text('ONE');
$('#list').append('<li>three</li>');
assert.deepEqual($('li').map((_, el) => $(el).text()).get(), ['ONE', 'two', 'three']);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'date-fns',
    tier: 'core',
    dependencies: { 'date-fns': '4.4.0' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import { addDays, differenceInCalendarDays, format } from 'date-fns';
const d = new Date(2026, 0, 15, 12, 0, 0);
const next = addDays(d, 10);
assert.equal(format(next, 'yyyy-MM-dd'), '2026-01-25');
assert.equal(differenceInCalendarDays(next, d), 10);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'chalk',
    tier: 'core',
    dependencies: { chalk: '6.0.1' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import { Chalk } from 'chalk';
const c = new Chalk({ level: 1 });
assert.equal(c.green.bold('ok'), '\\x1b[32m\\x1b[1mok\\x1b[22m\\x1b[39m');
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'resolve',
    tier: 'core',
    dependencies: { resolve: '1.22.14' },
    entry: 'index.cjs',
    files: {
      'lib/helper.js': 'module.exports = 123;\n',
      'index.cjs': `
'use strict';
const assert = require('node:assert/strict');
const resolve = require('resolve');
assert.equal(resolve.sync('./lib/helper', { basedir: '/app' }), '/app/lib/helper.js');
assert.equal(resolve.sync('resolve', { basedir: '/app' }), '/app/node_modules/resolve/index.js');
resolve('./lib/helper', { basedir: '/app' }, (err, found) => {
  assert.ifError(err);
  assert.equal(found, '/app/lib/helper.js');
  console.log('COMPAT_OK');
});
`,
    },
  },
  {
    id: 'types-node',
    tier: 'core',
    dependencies: { '@types/node': '24.19.5' },
    entry: 'index.cjs',
    files: {
      'index.cjs': `
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const idx = fs.readFileSync('/app/node_modules/@types/node/index.d.ts', 'utf8');
const fsDts = fs.readFileSync('/app/node_modules/@types/node/fs.d.ts', 'utf8');
assert.match(idx, /reference path="fs\\.d\\.ts"/);
assert.match(fsDts, /statfsSync/);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'tar',
    tier: 'core',
    dependencies: { tar: '8.1.8' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'src/hello.txt': 'hello tar\n',
      'src/sub/data.json': '{"n":42}\n',
      'index.mjs': `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as tar from 'tar';
fs.mkdirSync('/app/out', { recursive: true });
await tar.create({ gzip: true, file: '/app/archive.tgz', cwd: '/app/src' }, ['hello.txt', 'sub/data.json']);
await tar.extract({ file: '/app/archive.tgz', cwd: '/app/out' });
assert.equal(fs.readFileSync('/app/out/hello.txt', 'utf8'), 'hello tar\\n');
assert.equal(fs.readFileSync('/app/out/sub/data.json', 'utf8'), '{"n":42}\\n');
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'jose',
    tier: 'core',
    dependencies: { jose: '6.3.1' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import { SignJWT, generateKeyPair, jwtVerify } from 'jose';
for (const alg of ['ES256', 'EdDSA']) {
  const { publicKey, privateKey } = await generateKeyPair(alg);
  const jwt = await new SignJWT({ role: 'tester' })
    .setProtectedHeader({ alg })
    .setIssuer('urn:inbrowser:test')
    .setExpirationTime('2h')
    .sign(privateKey);
  const { payload, protectedHeader } = await jwtVerify(jwt, publicKey, { issuer: 'urn:inbrowser:test' });
  assert.equal(protectedHeader.alg, alg);
  assert.equal(payload.role, 'tester');
}
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'pino',
    tier: 'core',
    dependencies: { pino: '10.4.0' },
    entry: 'index.cjs',
    files: {
      'index.cjs': `
'use strict';
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const pino = require('pino');
const lines = [];
const sink = new Writable({
  write(chunk, _enc, cb) { lines.push(chunk.toString('utf8').trim()); cb(); },
});
const log = pino({ level: 'info', base: { svc: 'demo' } }, sink);
log.info({ reqId: 9 }, 'started');
log.child({ step: 2 }).warn('careful');
const parsed = lines.map((l) => JSON.parse(l));
assert.equal(parsed.length, 2);
assert.equal(parsed[0].msg, 'started');
assert.equal(parsed[0].svc, 'demo');
assert.equal(parsed[1].step, 2);
assert.equal(parsed[1].level, 40);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'express',
    tier: 'core',
    dependencies: { express: '5.3.0' },
    entry: 'server.cjs',
    preview: {
      port: 3000,
      kind: 'http',
    },
    files: {
      'server.cjs': `
'use strict';
const express = require('express');
const app = express();
app.use(express.json());
app.get('/', (_req, res) => res.json({ framework: 'express', ok: true }));
app.post('/echo', (req, res) => res.status(201).json({ echo: req.body }));
app.listen(3000, () => console.log('LISTENING'));
`,
    },
  },
  {
    id: 'hono',
    tier: 'core',
    dependencies: { hono: '5.0.3', '@hono/node-server': '2.1.12' },
    type: 'module',
    entry: 'server.mjs',
    preview: {
      port: 3000,
      kind: 'http',
    },
    files: {
      'server.mjs': `
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
const app = new Hono();
app.get('/', (c) => c.json({ framework: 'hono', ok: true }));
app.post('/echo', async (c) => c.json({ echo: await c.req.json() }, 201));
serve({ fetch: app.fetch, port: 3000 }, () => console.log('LISTENING'));
`,
    },
  },
  {
    id: 'fastify',
    tier: 'core',
    dependencies: { fastify: '5.12.9' },
    type: 'module',
    entry: 'server.mjs',
    preview: {
      port: 3000,
      kind: 'http',
    },
    files: {
      'server.mjs': `
import Fastify from 'fastify';
const app = Fastify({ logger: false });
app.get('/', async () => ({ framework: 'fastify', ok: true }));
app.post('/echo', {
  schema: { body: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } },
}, async (req, reply) => {
  reply.code(201);
  return { echo: req.body };
});
await app.listen({ port: 3000, host: '127.0.0.1' });
console.log('LISTENING');
`,
    },
  },
  {
    id: 'ws',
    tier: 'core',
    dependencies: { ws: '8.23.2' },
    entry: 'server.cjs',
    preview: {
      port: 3000,
      kind: 'ws',
    },
    files: {
      'server.cjs': `
'use strict';
const http = require('node:http');
const { WebSocketServer } = require('ws');
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><script>' +
      'const ws = new WebSocket(location.href);' +
      'ws.onopen = () => ws.send("ping-ws");' +
      'ws.onmessage = (e) => { document.body.dataset.ws = String(e.data); ws.close(); };' +
      'ws.onerror = () => { document.body.dataset.ws = "ERR"; };' +
      '</script><body>ws</body>'
    );
    return;
  }
  res.writeHead(404).end();
});
const wss = new WebSocketServer({ server });
wss.on('connection', (socket) => {
  socket.on('message', (data) => socket.send('pong:' + data.toString('utf8')));
});
server.listen(3000, () => console.log('LISTENING'));
`,
    },
  },
  {
    id: 'typescript',
    tier: 'core',
    // Latest pure-JS TypeScript (7.x ships native platform binaries).
    dependencies: { typescript: '6.0.3' },
    entry: 'index.cjs',
    timeoutMs: 60000,
    files: {
      'tsconfig.json': JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
      'src/math.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
      'src/bad.ts': 'import { add } from "./math";\nexport const x: number = add(1, "nope");\n',
      'index.cjs': `
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
assert.equal(fs.lstatSync('/app/node_modules/.bin/tsc').isSymbolicLink(), true);
const out = ts.transpileModule('const n: number = 40 + 2; export default n;', {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
assert.match(out.outputText, /const n = 40 \\+ 2/);
const cfg = ts.readConfigFile('/app/tsconfig.json', ts.sys.readFile);
assert.equal(cfg.error, undefined);
const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, '/app');
const program = ts.createProgram(parsed.fileNames, parsed.options);
const diags = ts.getPreEmitDiagnostics(program);
assert.equal(diags.length, 1);
assert.equal(diags[0].code, 2345);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'prettier',
    tier: 'core',
    dependencies: { prettier: '3.10.3' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import * as prettier from 'prettier';
const formatted = await prettier.format('const   x:number={a:1,b:"hi"}', { parser: 'typescript', singleQuote: true });
assert.equal(formatted, "const x: number = { a: 1, b: 'hi' };\\n");
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'eslint',
    tier: 'core',
    dependencies: { eslint: '10.17.0' },
    type: 'module',
    entry: 'index.mjs',
    timeoutMs: 60000,
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';
const eslint = new ESLint({
  cwd: '/app',
  overrideConfigFile: true,
  overrideConfig: [{ rules: { 'no-unused-vars': 'error', 'prefer-const': 'warn' } }],
});
const [res] = await eslint.lintText('let x = 1;\\nconst y = 2;\\nconsole.log(x);\\n', { filePath: '/app/sample.js' });
assert.equal(res.errorCount, 1);
assert.equal(res.warningCount, 1);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'drizzle-orm',
    tier: 'core',
    dependencies: { 'drizzle-orm': '0.45.4' },
    type: 'module',
    entry: 'index.mjs',
    files: {
      'index.mjs': `
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { eq } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { drizzle } from 'drizzle-orm/sqlite-proxy';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
const users = sqliteTable('users', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
});
const db = drizzle(async (sql, params, method) => {
  const stmt = sqlite.prepare(sql);
  if (method === 'run') {
    stmt.run(...params);
    return { rows: [] };
  }
  stmt.setReturnArrays(true);
  if (method === 'get') {
    const row = stmt.get(...params);
    return { rows: row ?? [] };
  }
  return { rows: stmt.all(...params) };
});
await db.insert(users).values([{ id: 1, name: 'ada' }, { id: 2, name: 'grace' }]);
const found = await db.select().from(users).where(eq(users.id, 2));
assert.deepEqual(found, [{ id: 2, name: 'grace' }]);
sqlite.close();
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'vite6',
    tier: 'core',
    dependencies: {
      vite: '6.4.6',
    },
    overrides: {
      rollup: 'npm:@rollup/wasm-node@4.71.1',
      esbuild: 'npm:esbuild-wasm@0.25.12',
    },
    type: 'module',
    entry: 'index.mjs',
    timeoutMs: 90000,
    files: {
      'index.html': '<!doctype html><script type="module" src="/main.js"></script>\n',
      'main.js': 'import { x } from "./dep.js"; console.log("vite-ok", x);\n',
      'dep.js': 'export const x = 42;\n',
      'index.mjs': `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'vite';
await build({ root: '/app', logLevel: 'silent' });
assert.equal(fs.existsSync('/app/dist/index.html'), true);
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'vitest3',
    tier: 'core',
    dependencies: {
      vitest: '3.2.7',
      vite: '6.4.6',
    },
    overrides: {
      rollup: 'npm:@rollup/wasm-node@4.71.1',
      esbuild: 'npm:esbuild-wasm@0.25.12',
    },
    type: 'module',
    entry: 'index.mjs',
    timeoutMs: 90000,
    files: {
      'sum.test.mjs': `
import { expect, test } from 'vitest';
test('adds', () => { expect(1 + 2).toBe(3); });
`,
      'index.mjs': `
import assert from 'node:assert/strict';
import { startVitest } from 'vitest/node';
const ctx = await startVitest('test', [], {
  root: '/app',
  run: true,
  watch: false,
  pool: 'threads',
  reporters: ['default'],
});
try {
  const files = ctx.state.getFiles();
  assert.equal(files.length, 1);
  assert.equal(files[0].result?.state, 'pass');
  assert.deepEqual(ctx.state.getUnhandledErrors(), []);
} finally {
  await ctx?.close();
}
console.log('COMPAT_OK');
`,
    },
  },
  {
    id: 'vite6-dev-and-test',
    tier: 'core',
    dependencies: {
      vitest: '3.2.7',
      vite: '6.4.6',
    },
    overrides: {
      rollup: 'npm:@rollup/wasm-node@4.71.1',
      esbuild: 'npm:esbuild-wasm@0.25.12',
    },
    type: 'module',
    entry: 'dev-server.mjs',
    testEntry: 'run-tests.mjs',
    preview: {
      port: 3000,
      kind: 'vite-dev',
    },
    timeoutMs: 90000,
    files: {
      'index.html':
        '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>\n',
      'src/math.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
      'src/main.ts': [
        "import { add } from './math.ts';",
        'const answer: number = add(20, 22);',
        'document.body.dataset.answer = String(answer);',
        '',
      ].join('\n'),
      'src/math.test.ts': [
        "import { expect, test } from 'vitest';",
        "import { add } from './math.ts';",
        "test('adds two numbers', () => { expect(add(20, 22)).toBe(42); });",
        '',
      ].join('\n'),
      'dev-server.mjs': [
        "import { createServer } from 'vite';",
        'const server = await createServer({',
        "  root: '/app',",
        "  logLevel: 'silent',",
        "  server: { host: '127.0.0.1', port: 3000, strictPort: true, hmr: false },",
        '});',
        'await server.listen();',
        "console.log('LISTENING');",
        '',
      ].join('\n'),
      'run-tests.mjs': [
        "import assert from 'node:assert/strict';",
        "import { startVitest } from 'vitest/node';",
        "const ctx = await startVitest('test', [], {",
        "  root: '/app',",
        '  run: true,',
        '  watch: false,',
        "  pool: 'threads',",
        "  reporters: ['default'],",
        '});',
        'try {',
        '  const files = ctx.state.getFiles();',
        '  assert.equal(files.length, 1);',
        "  assert.equal(files[0].result?.state, 'pass');",
        '  assert.deepEqual(ctx.state.getUnhandledErrors(), []);',
        '} finally {',
        '  await ctx?.close();',
        '}',
        "console.log('COMPAT_OK');",
        '',
      ].join('\n'),
    },
  },
  {
    id: 'vite',
    tier: 'stretch',
    // Stretch boundary probe: Vite 8 depends on native rolldown/lightningcss binaries.
    dependencies: { vite: '8.4.3' },
    type: 'module',
    entry: 'index.mjs',
    timeoutMs: 60000,
    files: {
      'index.html': '<!doctype html><script type="module" src="/main.js"></script>\n',
      'main.js': 'console.log("vite-ok");\n',
      'index.mjs': `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'vite';
await build({ root: '/app', logLevel: 'silent' });
assert.equal(fs.existsSync('/app/dist/index.html'), true);
console.log('COMPAT_OK');
`,
    },
  },
];
