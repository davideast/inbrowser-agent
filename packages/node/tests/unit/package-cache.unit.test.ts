import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FileStat } from '../../src/file-stat';
import {
  capturePackageCache,
  packageCachePath,
  validatePackageCache,
} from '../../src/package-cache';
import { installResourcePolicy, resolveResourcePolicy } from '../../src/resource-policy';

const enc = new TextEncoder();

function sha512Hex(bytes: Uint8Array): string {
  return createHash('sha512').update(bytes).digest('hex');
}

function sha512Sri(bytes: Uint8Array): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function contentKey(bytes: Uint8Array): string {
  const hex = sha512Hex(bytes);
  return `content-v2/sha512/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex.slice(4)}`;
}

function indexKey(key: string): string {
  const hex = createHash('sha256').update(key).digest('hex');
  return `index-v5/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex.slice(4)}`;
}

function indexLine(record: Record<string, unknown>): string {
  const json = JSON.stringify(record);
  const sha1 = createHash('sha1').update(json).digest('hex');
  return `${sha1}\t${json}\n`;
}

function makeFileStat(type: FileStat['type'], size: number): FileStat {
  return {
    type,
    size,
    mode: type === 'directory' ? 0o755 : 0o644,
  };
}

function buildMockFs(
  files: Record<string, Uint8Array | string>,
  options?: {
    statOverrides?: Record<string, Partial<FileStat>>;
    delayMs?: number;
    onOp?: (active: number) => void;
    extraDirs?: string[];
  },
) {
  const root = '/cache/_cacache';
  const dirChildren = new Map<string, Set<string>>();
  const ensureDir = (dir: string) => {
    if (!dirChildren.has(dir)) dirChildren.set(dir, new Set());
    if (dir === root) return;
    const parent = dir.slice(0, dir.lastIndexOf('/'));
    ensureDir(parent);
    dirChildren.get(parent)!.add(dir.slice(dir.lastIndexOf('/') + 1));
  };
  ensureDir(root);
  for (const extra of options?.extraDirs ?? []) ensureDir(`${root}/${extra}`);
  const fileMap = new Map<string, Uint8Array | string>();
  for (const [rel, data] of Object.entries(files)) {
    const full = `${root}/${rel}`;
    const parent = full.slice(0, full.lastIndexOf('/'));
    ensureDir(parent);
    dirChildren.get(parent)!.add(full.slice(full.lastIndexOf('/') + 1));
    fileMap.set(full, data);
  }

  let active = 0;
  const run = async <T>(fn: () => T): Promise<T> => {
    active++;
    options?.onOp?.(active);
    try {
      if (options?.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
      else await Promise.resolve();
      return fn();
    } finally {
      active--;
    }
  };

  return {
    root,
    fs: {
      readdir: (p: string) =>
        run(() => {
          const set = dirChildren.get(p);
          if (!set) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
          return [...set];
        }),
      lstat: (p: string) =>
        run(() => {
          const override = options?.statOverrides?.[p];
          if (dirChildren.has(p)) return { ...makeFileStat('directory', 0), ...override };
          const data = fileMap.get(p);
          if (data !== undefined) {
            const len = typeof data === 'string' ? enc.encode(data).byteLength : data.byteLength;
            return { ...makeFileStat('file', len), ...override };
          }
          if (override?.type) return { ...makeFileStat(override.type, 0), ...override };
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        }),
      readFile: (p: string) =>
        run(() => {
          const data = fileMap.get(p);
          if (data === undefined)
            throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
          return data;
        }),
    },
  };
}

async function failureCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  throw new Error('expected rejection');
}

function withPolicy<T>(
  overrides: Parameters<typeof resolveResourcePolicy>[0],
  fn: () => Promise<T>,
): Promise<T> {
  installResourcePolicy(resolveResourcePolicy(overrides));
  return fn().finally(() => {
    installResourcePolicy(resolveResourcePolicy());
  });
}

describe('packageCachePath', () => {
  it('accepts canonical absolute directories and rejects invalid inputs', () => {
    expect(packageCachePath({ path: '/cache' })).toBe('/cache/_cacache');
    expect(packageCachePath({ path: '/var/npm/cache' })).toBe('/var/npm/cache/_cacache');
    for (const bad of [
      null,
      {},
      { path: '/cache', extra: true },
      { path: 'relative' },
      { path: '/cache/../escape' },
      { path: '/cache/./dot' },
      { path: '/cache\\win' },
      { path: '/cache\0nul' },
    ]) {
      expect(() => packageCachePath(bad)).toThrow();
    }
  });
});

describe('validatePackageCache', () => {
  it('validates content and index files in parallel, isolating caller mutations (TOCTOU)', async () => {
    const signal = new AbortController().signal;
    const files: Record<string, Uint8Array> = {};
    const originals: Uint8Array[] = [];
    for (let i = 0; i < 12; i++) {
      const payload = enc.encode(`tarball-payload-${i}`);
      originals.push(payload);
      const key = `make-fetch-happen:request-cache:https://registry.npmjs.org/p-${i}.tgz`;
      files[contentKey(payload)] = payload;
      files[indexKey(key)] = enc.encode(
        indexLine({ key, integrity: sha512Sri(payload), size: payload.byteLength }),
      );
    }

    const promise = validatePackageCache({ version: 1, files }, signal);
    // Mutate caller buffers immediately before awaiting to verify synchronous snapshotting.
    for (const buf of originals) buf[0] ^= 0xff;
    const validated = await promise;
    expect(Object.getPrototypeOf(validated.files)).toBeNull();
    expect(Object.keys(validated.files)).toHaveLength(24);
    for (let i = 0; i < 12; i++) {
      const expected = enc.encode(`tarball-payload-${i}`);
      expect(validated.files[contentKey(expected)]).toEqual(expected);
    }
  });

  it('accepts SharedArrayBuffer-backed and subarray views while tightening backing buffers', async () => {
    const payload = enc.encode('shared-tarball');
    const sab = new SharedArrayBuffer(payload.byteLength + 8);
    const shared = new Uint8Array(sab, 4, payload.byteLength);
    shared.set(payload);

    const key = 'make-fetch-happen:request-cache:https://registry.npmjs.org/shared.tgz';
    const rawIdx = enc.encode(
      indexLine({ key, integrity: sha512Sri(payload), size: payload.byteLength }),
    );
    const padded = new Uint8Array(rawIdx.byteLength + 16);
    padded.set(rawIdx, 5);

    const validated = await validatePackageCache(
      {
        version: 1,
        files: {
          [contentKey(payload)]: shared,
          [indexKey(key)]: padded.subarray(5, 5 + rawIdx.byteLength),
        },
      },
      new AbortController().signal,
    );
    const storedContent = validated.files[contentKey(payload)];
    expect(storedContent.buffer).toBeInstanceOf(ArrayBuffer);
    expect(storedContent.buffer.byteLength).toBe(payload.byteLength);
  });

  it('preserves strict original line order for index-v5 updates and integrity: null tombstones', async () => {
    const signal = new AbortController().signal;
    const missing = enc.encode('evicted-blob');
    const live = enc.encode('live-blob');
    const key = 'make-fetch-happen:request-cache:https://registry.npmjs.org/ordered.tgz';

    // Older missing entry shadowed by null tombstone must succeed.
    const tombstoned =
      indexLine({ key, integrity: sha512Sri(missing), size: missing.byteLength }) +
      indexLine({ key, integrity: sha512Sri(live), size: live.byteLength }) +
      indexLine({ key, integrity: null, size: 0 });
    await expect(
      validatePackageCache(
        { version: 1, files: { [indexKey(key)]: enc.encode(tombstoned) } },
        signal,
      ),
    ).resolves.toMatchObject({ version: 1 });

    // Null tombstone followed by a missing entry must fail with EINTEGRITY.
    const resurrectedMissing =
      indexLine({ key, integrity: null, size: 0 }) +
      indexLine({ key, integrity: sha512Sri(missing), size: missing.byteLength });
    expect(
      await failureCode(
        validatePackageCache(
          { version: 1, files: { [indexKey(key)]: enc.encode(resurrectedMissing) } },
          signal,
        ),
      ),
    ).toBe('EINTEGRITY');

    // Many duplicate lines: last live entry wins even when earlier entries point to missing blobs.
    let manyLines = '';
    for (let i = 0; i < 20; i++) {
      const gone = enc.encode(`gone-${i}`);
      manyLines += indexLine({ key, integrity: sha512Sri(gone), size: gone.byteLength });
    }
    manyLines += indexLine({ key, integrity: sha512Sri(live), size: live.byteLength });
    await expect(
      validatePackageCache(
        {
          version: 1,
          files: {
            [contentKey(live)]: live,
            [indexKey(key)]: enc.encode(manyLines),
          },
        },
        signal,
      ),
    ).resolves.toMatchObject({ version: 1 });
  });

  it('rejects tampered digests, bad JSON checksums, key mismatches, missing/sized content, and bad names', async () => {
    const signal = new AbortController().signal;
    const payload = enc.encode('good-bytes');
    const key = 'make-fetch-happen:request-cache:https://registry.npmjs.org/pkg.tgz';

    // Bad content SHA-512
    const badPayload = new Uint8Array(payload);
    badPayload[0] ^= 1;
    expect(
      await failureCode(
        validatePackageCache({ version: 1, files: { [contentKey(payload)]: badPayload } }, signal),
      ),
    ).toBe('EINTEGRITY');

    // Corrupt non-JSON index line throws EINTEGRITY (not SyntaxError) because SHA-1 runs first.
    const badSha1Line = `${'a'.repeat(40)}\t{not-valid-json\n`;
    expect(
      await failureCode(
        validatePackageCache(
          { version: 1, files: { [indexKey(key)]: enc.encode(badSha1Line) } },
          signal,
        ),
      ),
    ).toBe('EINTEGRITY');

    // Wrong tab position
    expect(
      await failureCode(
        validatePackageCache(
          { version: 1, files: { [indexKey(key)]: enc.encode('short\t{}\n') } },
          signal,
        ),
      ),
    ).toBe('EINTEGRITY');

    // Index SHA-256 key mismatch
    const otherKey = 'make-fetch-happen:request-cache:https://registry.npmjs.org/other.tgz';
    expect(
      await failureCode(
        validatePackageCache(
          {
            version: 1,
            files: {
              [contentKey(payload)]: payload,
              [indexKey(key)]: enc.encode(
                indexLine({
                  key: otherKey,
                  integrity: sha512Sri(payload),
                  size: payload.byteLength,
                }),
              ),
            },
          },
          signal,
        ),
      ),
    ).toBe('EINTEGRITY');

    // Size mismatch
    expect(
      await failureCode(
        validatePackageCache(
          {
            version: 1,
            files: {
              [contentKey(payload)]: payload,
              [indexKey(key)]: enc.encode(
                indexLine({ key, integrity: sha512Sri(payload), size: payload.byteLength + 1 }),
              ),
            },
          },
          signal,
        ),
      ),
    ).toBe('EINTEGRITY');

    // Unsupported integrity algorithm
    expect(
      await failureCode(
        validatePackageCache(
          {
            version: 1,
            files: {
              [indexKey(key)]: enc.encode(indexLine({ key, integrity: 'sha256-abc=', size: 1 })),
            },
          },
          signal,
        ),
      ),
    ).toBe('ENOSYS');

    // Unsupported filenames and invalid top-level records
    expect(
      await failureCode(
        validatePackageCache({ version: 1, files: { 'tmp/junk': new Uint8Array(1) } }, signal),
      ),
    ).toBe('EINVAL');
    expect(await failureCode(validatePackageCache({ version: 2, files: {} }, signal))).toBe(
      'EINVAL',
    );
  });
});

describe('capturePackageCache', () => {
  it('walks content-v2 and index-v5 concurrently, ignores tmp, and skips extra copy for tight buffers', async () => {
    const rawFiles: Record<string, Uint8Array> = {
      'tmp/in-flight': enc.encode('ignore-me'),
    };
    const tightPayloads = new Map<string, Uint8Array>();
    for (let i = 0; i < 10; i++) {
      const payload = enc.encode(`captured-${i}`);
      const cKey = contentKey(payload);
      tightPayloads.set(cKey, payload);
      const key = `make-fetch-happen:request-cache:https://registry.npmjs.org/c-${i}.tgz`;
      rawFiles[cKey] = payload;
      rawFiles[indexKey(key)] = enc.encode(
        indexLine({ key, integrity: sha512Sri(payload), size: payload.byteLength }),
      );
    }

    let maxActive = 0;
    const { root, fs } = buildMockFs(rawFiles, {
      delayMs: 2,
      onOp: (active) => {
        if (active > maxActive) maxActive = active;
      },
    });
    const cache = await capturePackageCache(fs, root, new AbortController().signal);
    expect(maxActive).toBeGreaterThan(1);
    expect(Object.keys(cache.files)).toHaveLength(20);
    for (const [cKey, orig] of tightPayloads) {
      expect(cache.files[cKey]).toBe(orig);
    }
  });

  it('enforces symlink, string-read, count, stat.size, actual byteLength, and AbortSignal guards', async () => {
    const signal = new AbortController().signal;
    const payload = enc.encode('0123456789');
    const cKey = contentKey(payload);

    // Symlink rejection
    const sym = buildMockFs(
      { [cKey]: payload },
      { statOverrides: { [`/cache/_cacache/${cKey}`]: { type: 'symlink' } } },
    );
    expect(await failureCode(capturePackageCache(sym.fs, sym.root, signal))).toBe('ENOSYS');

    // String read rejection
    const str = buildMockFs({ [cKey]: 'not-binary' });
    expect(await failureCode(capturePackageCache(str.fs, str.root, signal))).toBe('EPROTO');

    // Dishonest stat.size (smaller than actual bytes.byteLength) still rejected with E2BIG.
    await withPolicy({ snapshot: { packageCacheBytes: 8 } }, async () => {
      const lied = buildMockFs(
        { [cKey]: payload },
        { statOverrides: { [`/cache/_cacache/${cKey}`]: { size: 1 } } },
      );
      expect(await failureCode(capturePackageCache(lied.fs, lied.root, signal))).toBe('E2BIG');
    });

    // Entry count limit enforced with E2BIG.
    await withPolicy({ snapshot: { packageCacheFiles: 2 } }, async () => {
      const tiny = buildMockFs({ [cKey]: payload });
      expect(await failureCode(capturePackageCache(tiny.fs, tiny.root, signal))).toBe('E2BIG');
    });

    // AbortSignal cancels mid-walk immediately even if an fs call hangs.
    const ac = new AbortController();
    const hangingFs = {
      readdir: async () => ['content-v2'],
      lstat: () => new Promise<FileStat>(() => {}),
      readFile: () => new Promise<Uint8Array>(() => {}),
    };
    const pending = capturePackageCache(hangingFs, '/cache/_cacache', ac.signal);
    setTimeout(() => ac.abort(Object.assign(new Error('aborted'), { code: 'ECANCELED' })), 10);
    expect(await failureCode(pending)).toBe('ECANCELED');
  });
});
