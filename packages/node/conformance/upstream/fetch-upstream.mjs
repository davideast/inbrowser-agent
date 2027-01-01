import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const UPSTREAM_VERSION = 'v24.23.0';
export const UPSTREAM_SHA256 = '5b45260afda3f73fa69f312ad0dc832884b8ee19b4c2197a84f495db785ad71e';

export function upstreamCacheRoot() {
  return (
    process.env.INBROWSER_UPSTREAM_CACHE || path.join(os.homedir(), '.cache', 'inbrowser-upstream')
  );
}

export function upstreamTreeDir() {
  return path.join(upstreamCacheRoot(), `node-${UPSTREAM_VERSION}`);
}

const REQUIRED_SUBPATHS = [
  'LICENSE',
  'test/common',
  'test/parallel',
  'test/async-hooks',
  'test/sqlite/next-db.js',
];

function hasMarker(marker) {
  return fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === UPSTREAM_SHA256;
}

function missingSubpaths(tree, subpaths) {
  return subpaths.filter((rel) => !fs.existsSync(path.join(tree, rel)));
}

export async function ensureUpstream({ quiet = false, includeAsyncHooks = false } = {}) {
  const tree = upstreamTreeDir();
  const marker = path.join(tree, '.complete');
  const needed = includeAsyncHooks
    ? REQUIRED_SUBPATHS
    : REQUIRED_SUBPATHS.filter((rel) => rel !== 'test/async-hooks');
  const markerOk = hasMarker(marker);
  const missing = markerOk ? missingSubpaths(tree, needed) : REQUIRED_SUBPATHS;
  if (markerOk && missing.length === 0) {
    return tree;
  }
  const cache = upstreamCacheRoot();
  fs.mkdirSync(cache, { recursive: true });
  const tmp = path.join(cache, `download-${process.pid}-${Date.now()}.tar.gz`);
  const extractDir = path.join(cache, `extract-${process.pid}-${Date.now()}`);
  const url = `https://nodejs.org/download/release/${UPSTREAM_VERSION}/node-${UPSTREAM_VERSION}.tar.gz`;
  try {
    if (!quiet) console.error(`Fetching ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const actual = createHash('sha256').update(buf).digest('hex');
    if (actual !== UPSTREAM_SHA256) {
      throw new Error(`SHA-256 mismatch: expected ${UPSTREAM_SHA256} got ${actual}`);
    }
    fs.writeFileSync(tmp, buf);
    fs.mkdirSync(extractDir, { recursive: true });
    const base = `node-${UPSTREAM_VERSION}`;
    const toExtract = markerOk ? missing : REQUIRED_SUBPATHS;
    execFileSync('tar', [
      '-xzf',
      tmp,
      '-C',
      extractDir,
      ...toExtract.map((rel) => `${base}/${rel}`),
    ]);
    if (markerOk) {
      // Populate only the missing subpaths in place so concurrent readers of
      // an existing cached test/parallel tree are not disturbed.
      for (const rel of toExtract) {
        const dest = path.join(tree, rel);
        if (fs.existsSync(dest)) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        try {
          fs.renameSync(path.join(extractDir, base, rel), dest);
        } catch (err) {
          if (!fs.existsSync(dest)) throw err;
        }
      }
    } else {
      fs.writeFileSync(path.join(extractDir, base, '.complete'), `${UPSTREAM_SHA256}\n`);
      try {
        fs.renameSync(path.join(extractDir, base), tree);
      } catch {
        // Lost a race to another fetcher, or partial prior tree.
        if (!hasMarker(marker)) {
          fs.rmSync(tree, { recursive: true, force: true });
          fs.renameSync(path.join(extractDir, base), tree);
        }
      }
    }
    if (!quiet) console.error(`Extracted to ${tree}`);
    return tree;
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await ensureUpstream({ includeAsyncHooks: true });
  console.log(upstreamTreeDir());
}
