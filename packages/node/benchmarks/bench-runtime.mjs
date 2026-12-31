import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

const WORKER_CSP = "worker-src 'self' blob:; object-src 'none'; base-uri 'none'";
const HOST_HTML =
  '<!doctype html><meta charset="utf-8"><title>@inbrowser/node runtime bench</title><body></body>\n';

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT) || 4694,
    trials: Number(process.env.BENCH_TRIALS) || 3,
    distDir: path.join(pkgRoot, 'dist'),
    filter: null,
    compare: null,
    warnRatio: 1.5,
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--trials' && argv[i + 1]) opts.trials = Number(argv[++i]);
    else if (arg === '--dist' && argv[i + 1]) opts.distDir = path.resolve(argv[++i]);
    else if (arg === '--filter' && argv[i + 1]) opts.filter = new RegExp(argv[++i]);
    else if (arg === '--compare' && argv[i + 1]) opts.compare = path.resolve(argv[++i]);
    else if (arg === '--warn-ratio' && argv[i + 1]) opts.warnRatio = Number(argv[++i]);
    else if (arg === '--json-out' && argv[i + 1]) opts.jsonOut = path.resolve(argv[++i]);
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node bench-runtime.mjs [--dist DIR] [--trials N] [--port N] ' +
          '[--filter RE] [--compare BASELINE.json] [--warn-ratio R] [--json-out FILE]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown arg: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.trials) || opts.trials < 1) {
    throw new Error(`Invalid --trials value: ${opts.trials}`);
  }
  if (!Number.isFinite(opts.warnRatio) || opts.warnRatio <= 0) {
    throw new Error(`Invalid --warn-ratio value: ${opts.warnRatio}`);
  }
  return opts;
}

function startStaticServer(distDir, port) {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
      if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(HOST_HTML);
        return;
      }
      if (
        pathname === '/kernel.js' ||
        pathname === '/process.js' ||
        pathname === '/sync-wait-worker.js'
      ) {
        res.setHeader('Content-Security-Policy', WORKER_CSP);
      }
      const filename = path.resolve(distDir, `.${pathname}`);
      if (!filename.startsWith(distDir + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      const data = await readFile(filename);
      res.setHeader('Content-Type', MIME[path.extname(filename)] || 'application/octet-stream');
      res.end(data);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function round(n, digits = 3) {
  return Number(n.toFixed(digits));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function buildGuestBenchScript(filterSource) {
  return `'use strict';
const assert = require('node:assert');
const bufferMod = require('node:buffer');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const mod = require('node:module');
const { PassThrough, Readable } = require('node:stream');
const url = require('node:url');
const util = require('node:util');
const v8 = require('node:v8');
const { MessageChannel, Worker } = require('node:worker_threads');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const filter = ${filterSource ? `new RegExp(${JSON.stringify(filterSource)})` : 'null'};
const results = Object.create(null);
const errors = Object.create(null);
let sink = 0;

function want(name) {
  return !filter || filter.test(name);
}

function benchSync(name, ops, fn, warmup = 1) {
  if (!want(name)) return;
  console.log('__STEP__' + name);
  try {
    for (let w = 0; w < warmup; w++) fn();
    const t0 = performance.now();
    fn();
    const ms = performance.now() - t0;
    results[name] = { ms, ops };
  } catch (err) {
    errors[name] = err && err.message ? err.message : String(err);
  }
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout after ' + ms + 'ms in ' + label)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function benchAsync(name, ops, fn, warmup = 1) {
  if (!want(name)) return;
  console.log('__STEP__' + name);
  try {
    for (let w = 0; w < warmup; w++) await withTimeout(Promise.resolve().then(fn), 15000, name);
    const t0 = performance.now();
    await withTimeout(Promise.resolve().then(fn), 15000, name);
    const ms = performance.now() - t0;
    results[name] = { ms, ops };
  } catch (err) {
    errors[name] = err && err.message ? err.message : String(err);
  }
}

(async () => {
  // Prepare VFS fixtures.
  fs.mkdirSync('/bench/dir', { recursive: true });
  const smallBuf = Buffer.alloc(1024, 0x61);
  const oneMbBuf = Buffer.alloc(1024 * 1024, 0x62);
  fs.writeFileSync('/bench/file.txt', smallBuf);
  for (let i = 0; i < 200; i++) {
    fs.writeFileSync('/bench/dir/f-' + i + '.txt', 'item-' + i);
  }

  // VFS.
  benchSync('fs.stat_sync_1k', 1000, () => {
    for (let i = 0; i < 1000; i++) sink += fs.statSync('/bench/file.txt').size;
  });
  benchSync('fs.write_read_1k_200', 200, () => {
    for (let i = 0; i < 200; i++) {
      fs.writeFileSync('/bench/rw.bin', smallBuf);
      sink += fs.readFileSync('/bench/rw.bin').byteLength;
    }
  });
  benchSync('fs.write_read_1mb_10', 10, () => {
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync('/bench/big.bin', oneMbBuf);
      sink += fs.readFileSync('/bench/big.bin').byteLength;
    }
  });
  benchSync('fs.readdir_200_x20', 20, () => {
    for (let i = 0; i < 20; i++) {
      sink += fs.readdirSync('/bench/dir', { withFileTypes: true }).length;
    }
  });
  benchSync('fs.glob_sync_200_x20', 20, () => {
    for (let i = 0; i < 20; i++) {
      sink += fs.globSync('**/*.txt', { cwd: '/bench/dir' }).length;
    }
  });

  // Loader & TypeScript stripping (no warmup on uncached module loads).
  benchSync('loader.require_cjs_50', 50, () => {
    for (let i = 0; i < 50; i++) sink += require('/mods/cjs/m' + i + '.cjs').v;
  }, 0);
  await benchAsync('loader.import_esm_30', 30, async () => {
    const ns = await import('/mods/esm/entry.mjs');
    sink += ns.total;
  }, 0);
  const sampleTs = [
    'export interface User<T extends string = string> { readonly id: number; name: T; tags?: string[]; }',
    'type Result<T> = { ok: true; value: T } | { ok: false; error: Error };',
    'export function formatUser<T extends string>(u: User<T>, prefix: string = "u"): Result<string> {',
    '  const label: string = (prefix + ":" + u.name) as string;',
    '  const count = (u.tags?.length ?? 0) satisfies number;',
    '  return { ok: true, value: label + "#" + String(u.id + count) };',
    '}',
    'export class Box<T> { private value: T; constructor(v: T) { this.value = v; } get(): T { return this.value; } }',
    'export const sample: User = { id: 1, name: "ada", tags: ["a", "b"] };',
  ].join('\\n');
  benchSync('loader.strip_types_200', 200, () => {
    for (let i = 0; i < 200; i++) sink += mod.stripTypeScriptTypes(sampleTs).length;
  });

  // Buffer & encoding.
  const u8_64 = new Uint8Array(64).fill(0x41);
  const u8_256 = new Uint8Array(256).fill(0x63);
  const arr16 = Array.from({ length: 16 }, (_, i) => i);
  const str64 = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_-';
  const buf64 = Buffer.alloc(64, 0x42);
  const bufWrite = Buffer.alloc(64);
  const td = new TextDecoder('utf-8');
  benchSync('buffer.alloc_64_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += Buffer.alloc(64).byteLength;
  });
  benchSync('buffer.from_u8_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += Buffer.from(u8_64).byteLength;
  });
  benchSync('buffer.from_array_5k', 5000, () => {
    for (let i = 0; i < 5000; i++) sink += Buffer.from(arr16).byteLength;
  });
  benchSync('buffer.from_str_utf8_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += Buffer.from(str64, 'utf8').byteLength;
  });
  benchSync('buffer.write_utf8_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += bufWrite.write(str64, 0, 'utf8');
  });
  benchSync('buffer.tostring_utf8_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += buf64.toString('utf8').length;
  });
  benchSync('buffer.is_utf8_5k', 5000, () => {
    for (let i = 0; i < 5000; i++) if (bufferMod.isUtf8(u8_256)) sink++;
  });
  benchSync('encoding.text_decoder_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += td.decode(u8_256).length;
  });
  benchSync('encoding.text_decoder_new_2k', 2000, () => {
    for (let i = 0; i < 2000; i++) sink += new TextDecoder('utf-8').decode(u8_64).length;
  });

  // Util / inspect / types / assert.
  const inspectObj = { a: 1, b: 'hello', c: [1, 2, 3], d: { nested: true, k: 'v' }, e: null };
  const deepA = { id: 1, name: 'alpha', tags: ['x', 'y', 'z'], meta: { ok: true, count: 42, sub: { p: 1 } } };
  const deepB = { id: 1, name: 'alpha', tags: ['x', 'y', 'z'], meta: { ok: true, count: 42, sub: { p: 1 } } };
  const plain = { x: 1 };
  const ut = util.types;
  benchSync('util.inspect_obj_2k', 2000, () => {
    for (let i = 0; i < 2000; i++) sink += util.inspect(inspectObj).length;
  });
  benchSync('util.format_2k', 2000, () => {
    for (let i = 0; i < 2000; i++) sink += util.format('%s %d %O', 'msg', 42, inspectObj).length;
  });
  benchSync('util.types_plain_2k', 2000, () => {
    for (let i = 0; i < 2000; i++) {
      if (ut.isMap(plain)) sink++;
      if (ut.isSet(plain)) sink++;
      if (ut.isDate(plain)) sink++;
      if (ut.isRegExp(plain)) sink++;
      if (ut.isArrayBuffer(plain)) sink++;
      if (ut.isSharedArrayBuffer(plain)) sink++;
      if (ut.isDataView(plain)) sink++;
      if (ut.isUint8Array(plain)) sink++;
    }
  });
  benchSync('util.types_u8_2k', 2000, () => {
    for (let i = 0; i < 2000; i++) {
      if (ut.isArrayBuffer(u8_64)) sink++;
      if (ut.isSharedArrayBuffer(u8_64)) sink++;
      if (ut.isDataView(u8_64)) sink++;
      if (ut.isUint8Array(u8_64)) sink++;
      if (ut.isMap(u8_64)) sink++;
      if (ut.isSet(u8_64)) sink++;
    }
  });
  benchSync('assert.deep_strict_2k', 2000, () => {
    for (let i = 0; i < 2000; i++) assert.deepStrictEqual(deepA, deepB);
  });

  // URL.
  benchSync('url.new_whatwg_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += new URL('https://example.com/a/b/c?x=1&y=2#frag').pathname.length;
  });
  benchSync('url.search_params_5k', 5000, () => {
    for (let i = 0; i < 5000; i++) sink += new URLSearchParams('a=1&b=2&c=3&d=hello%20world').get('d').length;
  });
  benchSync('url.path_to_file_url_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += url.pathToFileURL('/app/node_modules/pkg/index.js').href.length;
  });
  benchSync('url.file_url_to_path_10k', 10000, () => {
    for (let i = 0; i < 10000; i++) sink += url.fileURLToPath('file:///app/node_modules/pkg/index.js').length;
  });

  // Crypto.
  const aesKey = Buffer.alloc(32, 7);
  const aesIv = Buffer.alloc(12, 9);
  benchSync('crypto.sha256_4k', 4096, () => {
    for (let i = 0; i < 4096; i++) sink += crypto.createHash('sha256').update(u8_64).digest().byteLength;
  });
  benchSync('crypto.hmac_sha256_2k', 2048, () => {
    for (let i = 0; i < 2048; i++) sink += crypto.createHmac('sha256', 'password').update(u8_64).digest().byteLength;
  });
  benchSync('crypto.pbkdf2_sync_4096', 1, () => {
    sink += crypto.pbkdf2Sync('password', 'salt', 4096, 20, 'sha256').byteLength;
  });
  benchSync('crypto.aes_gcm_1k_200', 200, () => {
    for (let i = 0; i < 200; i++) {
      const c = crypto.createCipheriv('aes-256-gcm', aesKey, aesIv);
      const enc = Buffer.concat([c.update(smallBuf), c.final()]);
      const tag = c.getAuthTag();
      const d = crypto.createDecipheriv('aes-256-gcm', aesKey, aesIv);
      d.setAuthTag(tag);
      sink += d.update(enc).byteLength + d.final().byteLength;
    }
  });
  benchSync('crypto.random_bytes_5k', 5000, () => {
    for (let i = 0; i < 5000; i++) sink += crypto.randomBytes(32).byteLength;
  });

  // Zlib (warmup compiles lazy WASM sidecars first).
  const text64k = Buffer.from('The quick brown fox jumps over the lazy dog. 0123456789!\\n'.repeat(1200)).subarray(0, 65536);
  benchSync('zlib.gzip_gunzip_64k_20', 20, () => {
    for (let i = 0; i < 20; i++) sink += zlib.gunzipSync(zlib.gzipSync(text64k)).byteLength;
  });
  benchSync('zlib.brotli_64k_5', 5, () => {
    const opts = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };
    for (let i = 0; i < 5; i++) sink += zlib.brotliDecompressSync(zlib.brotliCompressSync(text64k, opts)).byteLength;
  });
  benchSync('zlib.zstd_64k_10', 10, () => {
    for (let i = 0; i < 10; i++) sink += zlib.zstdDecompressSync(zlib.zstdCompressSync(text64k)).byteLength;
  });

  // SQLite.
  if (want('sqlite.insert_select_1k')) {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, val REAL)');
    const ins = db.prepare('INSERT INTO items (id, name, val) VALUES (?, ?, ?)');
    const sel = db.prepare('SELECT id, name, val FROM items');
    let base = 0;
    benchSync('sqlite.insert_select_1k', 1000, () => {
      db.exec('DELETE FROM items; BEGIN');
      for (let i = 0; i < 1000; i++) ins.run(base + i, 'row-' + i, i * 0.5);
      db.exec('COMMIT');
      sink += sel.all().length;
      base += 1000;
    });
    db.close();
  }

  // V8 serialize/deserialize.
  const v8Sample = {
    id: 42,
    label: 'payload',
    nums: [1, 2, 3, 4, 5],
    nested: { a: true, b: 'ok', c: 3.14 },
    bytes: new Uint8Array(32).fill(5),
    when: new Date(1700000000000),
    map: new Map([['k1', 1], ['k2', 2]]),
  };
  benchSync('v8.serialize_roundtrip_1k', 1000, () => {
    for (let i = 0; i < 1000; i++) {
      const raw = v8.serialize(v8Sample);
      const back = v8.deserialize(raw);
      sink += back.id;
    }
  });

  // Streams, events, timers.
  await benchAsync('stream.passthrough_2k', 2000, () => new Promise((resolve, reject) => {
    const pt = new PassThrough();
    let total = 0;
    pt.on('data', (c) => { total += c.byteLength; });
    pt.on('error', reject);
    pt.on('end', () => { sink += total; resolve(); });
    for (let i = 0; i < 2000; i++) pt.write(smallBuf);
    pt.end();
  }));
  await benchAsync('stream.toweb_fromweb_500', 500, async () => {
    let i = 0;
    const src = new Readable({
      read() {
        if (i++ < 500) this.push(smallBuf);
        else this.push(null);
      },
    });
    const back = Readable.fromWeb(Readable.toWeb(src));
    for await (const chunk of back) sink += chunk.byteLength;
  });
  const ee = new EventEmitter();
  ee.on('d', (v) => { sink += v; });
  ee.on('d', (v) => { sink += v; });
  benchSync('events.emit_50k', 50000, () => {
    for (let i = 0; i < 50000; i++) ee.emit('d', 1);
  });
  const et = new EventTarget();
  et.addEventListener('x', () => { sink++; });
  et.addEventListener('x', () => { sink++; });
  benchSync('events.event_target_5k', 5000, () => {
    for (let i = 0; i < 5000; i++) et.dispatchEvent(new Event('x'));
  });
  await benchAsync('timers.next_tick_20k', 20000, () => new Promise((resolve) => {
    let left = 20000;
    for (let i = 0; i < 20000; i++) {
      process.nextTick(() => { if (--left === 0) resolve(); });
    }
  }));
  await benchAsync('timers.set_immediate_500', 500, () => new Promise((resolve) => {
    let left = 500;
    const step = () => { if (--left === 0) resolve(); else setImmediate(step); };
    setImmediate(step);
  }));

  // Worker threads / MessageChannel (windowed to stay within thread delivery queue limit).
  await benchAsync('worker.message_channel_1k', 1000, () => new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const total = 1000;
    const windowSize = 32;
    let sent = 0;
    let got = 0;
    const pump = () => {
      try {
        while (sent < total && sent - got < windowSize) {
          port1.postMessage({ n: sent++, b: u8_64 });
        }
      } catch (err) {
        port1.close();
        port2.close();
        reject(err);
      }
    };
    port2.on('message', (m) => {
      sink += m.n;
      if (++got === total) {
        port1.close();
        port2.close();
        resolve();
      } else {
        pump();
      }
    });
    pump();
  }));
  if (want('worker.roundtrip_100')) {
    try {
      const w = new Worker(
        'const { parentPort } = require("node:worker_threads"); parentPort.on("message", (m) => parentPort.postMessage(m));',
        { eval: true },
      );
      await withTimeout(
        new Promise((resolve, reject) => {
          w.once('online', resolve);
          w.once('error', reject);
        }),
        10000,
        'worker.online',
      );
      await benchAsync('worker.roundtrip_100', 100, () => new Promise((resolve) => {
        let i = 0;
        const onMsg = (m) => {
          sink += m.n;
          if (++i === 100) {
            w.off('message', onMsg);
            resolve();
          } else {
            w.postMessage({ n: i, b: u8_64 });
          }
        };
        w.on('message', onMsg);
        w.postMessage({ n: 0, b: u8_64 });
      }));
      await withTimeout(w.terminate(), 5000, 'worker.terminate').catch(() => {});
    } catch (err) {
      errors['worker.roundtrip_100'] = err && err.message ? err.message : String(err);
    }
  }

  console.log('__BENCH__' + JSON.stringify({ results, errors, sink }));
  process.exit(0);
})();
`;
}

const HTTP_SERVER_SCRIPT = `'use strict';
const http = require('node:http');
const zlib = require('node:zlib');
const small = JSON.stringify({ ok: true, msg: 'x'.repeat(220) });
const chunk64k = Buffer.alloc(65536, 0x7a);
const gz1m = zlib.gzipSync(Buffer.from('hello preview streaming compression benchmark line!\\n'.repeat(20500)).subarray(0, 1024 * 1024));
const server = http.createServer((req, res) => {
  if (req.url === '/small') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(small);
  } else if (req.url === '/stream4m') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    for (let i = 0; i < 64; i++) res.write(chunk64k);
    res.end();
  } else if (req.url === '/gzip1m') {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
    res.end(gz1m);
  } else {
    res.writeHead(404).end();
  }
});
server.listen(3000, () => console.log('READY'));
`;

function buildMountFiles(filterSource) {
  const files = {
    '/noop.cjs': 'process.exitCode = 0;\n',
    '/noop.mjs': 'export const ok = true;\n',
    '/bench.cjs': buildGuestBenchScript(filterSource),
    '/server.cjs': HTTP_SERVER_SCRIPT,
  };
  for (let i = 0; i < 50; i++) {
    files[`/mods/cjs/m${i}.cjs`] = `module.exports = { v: ${i} };\n`;
  }
  const imports = [];
  const sum = [];
  for (let i = 0; i < 30; i++) {
    files[`/mods/esm/m${i}.mjs`] = `export const v = ${i};\n`;
    imports.push(`import { v as v${i} } from './m${i}.mjs';`);
    sum.push(`v${i}`);
  }
  files['/mods/esm/entry.mjs'] =
    `${imports.join('\n')}\nexport const total = ${sum.join(' + ')};\n`;
  return files;
}

function formatComparison(cases, baseline, warnRatio) {
  const lines = [];
  const baseCases = baseline.cases || {};
  lines.push('');
  lines.push(`Comparison vs ${baseline.version || 'baseline'} (warn > ${warnRatio.toFixed(2)}x):`);
  lines.push(
    `${'case'.padEnd(32)} ${'base ms'.padStart(9)} ${'curr ms'.padStart(9)} ${'ratio'.padStart(8)}  note`,
  );
  for (const [name, cur] of Object.entries(cases)) {
    const prev = baseCases[name];
    if (!prev || prev.median_ms == null || cur.median_ms == null) continue;
    const ratio = prev.median_ms > 0 ? cur.median_ms / prev.median_ms : 1;
    const note = ratio > warnRatio ? 'SLOWER' : ratio < 1 / warnRatio ? 'faster' : '';
    lines.push(
      `${name.padEnd(32)} ${prev.median_ms.toFixed(2).padStart(9)} ${cur.median_ms.toFixed(2).padStart(9)} ${(ratio.toFixed(2) + 'x').padStart(8)}  ${note}`,
    );
  }
  if (baseline.geomean_ms && cases) {
    const ratios = Object.keys(cases)
      .filter((k) => baseCases[k]?.median_ms > 0 && cases[k]?.median_ms > 0)
      .map((k) => Math.log(cases[k].median_ms / baseCases[k].median_ms));
    if (ratios.length > 0) {
      const gmRatio = Math.exp(ratios.reduce((a, b) => a + b, 0) / ratios.length);
      lines.push(`Shared-case geomean ratio (${ratios.length} cases): ${gmRatio.toFixed(3)}x`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(path.join(opts.distDir, 'runtime.js'))) {
    throw new Error(`${opts.distDir}/runtime.js missing. Build packages/node first.`);
  }
  let version = 'unknown';
  const pkgJsonPath = path.resolve(opts.distDir, '..', 'package.json');
  if (existsSync(pkgJsonPath)) {
    version = JSON.parse(await readFile(pkgJsonPath, 'utf8')).version || 'unknown';
  }

  const filterSource = opts.filter ? opts.filter.source : null;
  const mountFiles = buildMountFiles(filterSource);
  const server = await startStaticServer(opts.distDir, opts.port);
  const baseUrl = `http://127.0.0.1:${opts.port}`;
  const samples = new Map();
  const caseOps = new Map();
  const caseErrors = Object.create(null);

  const record = (name, ms, ops) => {
    if (!samples.has(name)) samples.set(name, []);
    samples.get(name).push(ms);
    caseOps.set(name, ops);
  };

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    for (let t = 0; t < opts.trials; t++) {
      const context = await browser.newContext({ baseURL: baseUrl });
      const page = await context.newPage();
      await page.goto('/');

      const trial = await page.evaluate(
        async ({ files, filterSrc }) => {
          const re = filterSrc ? new RegExp(filterSrc) : null;
          const want = (n) => !re || re.test(n);
          const out = {};
          const errs = {};
          const { BrowserContainer } = await import('/runtime.js');

          const tb0 = performance.now();
          const c = await BrowserContainer.boot();
          const bootCold = performance.now() - tb0;
          if (want('lifecycle.boot_cold')) out['lifecycle.boot_cold'] = { ms: bootCold, ops: 1 };

          try {
            if (want('lifecycle.boot_warm')) {
              const tw0 = performance.now();
              const c2 = await BrowserContainer.boot();
              out['lifecycle.boot_warm'] = { ms: performance.now() - tw0, ops: 1 };
              await c2.teardown();
            }

            await c.mount(files);

            if (want('lifecycle.spawn_cjs_noop')) {
              const ts0 = performance.now();
              const p = await c.spawn('node', ['/noop.cjs']);
              await p.exit;
              out['lifecycle.spawn_cjs_noop'] = { ms: performance.now() - ts0, ops: 1 };
            }
            if (want('lifecycle.spawn_esm_noop')) {
              const ts0 = performance.now();
              const p = await c.spawn('node', ['/noop.mjs']);
              await p.exit;
              out['lifecycle.spawn_esm_noop'] = { ms: performance.now() - ts0, ops: 1 };
            }

            const runGuest = !re || !/^\^\(?(?:lifecycle|http)\\\./.test(filterSrc);
            const raceMs = (promise, ms, label) => {
              let timer;
              return Promise.race([
                promise,
                new Promise((_, reject) => {
                  timer = setTimeout(() => reject(new Error(`timeout(${ms}ms): ${label}`)), ms);
                }),
              ]).finally(() => clearTimeout(timer));
            };
            if (runGuest) {
              const p = await c.spawn('node', ['/bench.cjs']);
              let code = null;
              let timedOut = false;
              try {
                code = await raceMs(p.exit, 90000, 'guest bench.cjs');
              } catch {
                timedOut = true;
                p.kill();
                await raceMs(p.exit, 2000, 'guest kill').catch(() => {});
              }
              const line = p.stdoutText.split('\n').find((l) => l.startsWith('__BENCH__'));
              if (line) {
                const parsed = JSON.parse(line.slice('__BENCH__'.length));
                Object.assign(out, parsed.results);
                Object.assign(errs, parsed.errors);
              } else {
                const lastStep = p.stdoutText
                  .split('\n')
                  .filter((l) => l.startsWith('__STEP__'))
                  .pop();
                errs.__guest__ = `timedOut=${timedOut} exit=${code} last=${lastStep || 'none'} stderr=${p.stderrText.slice(0, 500)}`;
              }
            }

            const wantHttp =
              want('http.preview_50_small') ||
              want('http.preview_4mb_stream') ||
              want('http.preview_1mb_gzip');
            if (wantHttp) {
              const srv = await c.spawn('node', ['/server.cjs']);
              try {
                const previewUrl = (await raceMs(c.preview(3000), 15000, 'preview')).replace(
                  /\/$/,
                  '',
                );
                // Warmup one request.
                await raceMs(
                  fetch(`${previewUrl}/small`).then((r) => r.text()),
                  10000,
                  'http warmup',
                );
                if (want('http.preview_50_small')) {
                  try {
                    const t0 = performance.now();
                    await raceMs(
                      (async () => {
                        for (let i = 0; i < 50; i++) {
                          const r = await fetch(`${previewUrl}/small`);
                          if (!r.ok) throw new Error(`small status ${r.status}`);
                          await r.text();
                        }
                      })(),
                      20000,
                      'http.preview_50_small',
                    );
                    out['http.preview_50_small'] = { ms: performance.now() - t0, ops: 50 };
                  } catch (e) {
                    errs['http.preview_50_small'] = String(e?.message || e);
                  }
                }
                if (want('http.preview_4mb_stream')) {
                  try {
                    const t0 = performance.now();
                    const buf = await raceMs(
                      fetch(`${previewUrl}/stream4m`).then((r) => r.arrayBuffer()),
                      20000,
                      'http.preview_4mb_stream',
                    );
                    if (buf.byteLength !== 4 * 1024 * 1024) {
                      throw new Error(`stream4m got ${buf.byteLength}`);
                    }
                    out['http.preview_4mb_stream'] = { ms: performance.now() - t0, ops: 1 };
                  } catch (e) {
                    errs['http.preview_4mb_stream'] = String(e?.message || e);
                  }
                }
                if (want('http.preview_1mb_gzip')) {
                  try {
                    const t0 = performance.now();
                    const buf = await raceMs(
                      fetch(`${previewUrl}/gzip1m`).then((r) => r.arrayBuffer()),
                      20000,
                      'http.preview_1mb_gzip',
                    );
                    if (buf.byteLength !== 1024 * 1024) {
                      throw new Error(`gzip1m got ${buf.byteLength}`);
                    }
                    out['http.preview_1mb_gzip'] = { ms: performance.now() - t0, ops: 1 };
                  } catch (e) {
                    errs['http.preview_1mb_gzip'] = String(e?.message || e);
                  }
                }
                await raceMs(c.unpreview(3000), 5000, 'unpreview').catch(() => {});
              } catch (e) {
                errs.__http__ = String(e?.message || e);
              } finally {
                srv.kill();
                await raceMs(srv.exit, 2000, 'srv kill').catch(() => {});
              }
            }
          } finally {
            const tt0 = performance.now();
            await c.teardown();
            if (want('lifecycle.teardown')) {
              out['lifecycle.teardown'] = { ms: performance.now() - tt0, ops: 1 };
            }
          }
          return { out, errs };
        },
        { files: mountFiles, filterSrc: filterSource },
      );

      for (const [name, { ms, ops }] of Object.entries(trial.out)) {
        record(name, ms, ops);
      }
      for (const [name, msg] of Object.entries(trial.errs)) {
        caseErrors[name] = msg;
      }
      console.error(
        `trial ${t + 1}/${opts.trials} complete (${Object.keys(trial.out).length} cases)`,
      );
      await context.close();
    }
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  const cases = Object.create(null);
  const logMedians = [];
  for (const [name, vals] of [...samples.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const med = median(vals);
    const ops = caseOps.get(name) ?? 1;
    cases[name] = {
      median_ms: round(med),
      min_ms: round(Math.min(...vals)),
      max_ms: round(Math.max(...vals)),
      ops,
      ops_per_sec: med > 0 ? round((ops / med) * 1000, 1) : null,
    };
    if (med > 0) logMedians.push(Math.log(med));
  }
  const geomeanMs =
    logMedians.length > 0
      ? round(Math.exp(logMedians.reduce((a, b) => a + b, 0) / logMedians.length))
      : null;

  const report = {
    schemaVersion: 1,
    version,
    trials: opts.trials,
    filtered: filterSource,
    primary_metric: 'geomean_ms',
    geomean_ms: geomeanMs,
    case_count: Object.keys(cases).length,
    cases,
    errors: caseErrors,
  };

  if (opts.jsonOut) {
    await writeFile(opts.jsonOut, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report, null, 2));

  if (opts.compare) {
    const baseline = JSON.parse(await readFile(opts.compare, 'utf8'));
    console.error(formatComparison(cases, baseline, opts.warnRatio));
  }
  if (Object.keys(caseErrors).length > 0) {
    console.error('Case errors:', JSON.stringify(caseErrors, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
