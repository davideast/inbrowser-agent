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

export async function ensureUpstream({ quiet = false } = {}) {
  const tree = upstreamTreeDir();
  const marker = path.join(tree, '.complete');
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === UPSTREAM_SHA256) {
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
    execFileSync('tar', [
      '-xzf',
      tmp,
      '-C',
      extractDir,
      `${base}/LICENSE`,
      `${base}/test/common`,
      `${base}/test/parallel`,
      `${base}/test/sqlite/next-db.js`,
    ]);
    fs.writeFileSync(path.join(extractDir, base, '.complete'), `${UPSTREAM_SHA256}\n`);
    try {
      fs.renameSync(path.join(extractDir, base), tree);
    } catch {
      // Lost a race to another fetcher, or partial prior tree.
      if (!(fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === UPSTREAM_SHA256)) {
        fs.rmSync(tree, { recursive: true, force: true });
        fs.renameSync(path.join(extractDir, base), tree);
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
  await ensureUpstream();
  console.log(upstreamTreeDir());
}
