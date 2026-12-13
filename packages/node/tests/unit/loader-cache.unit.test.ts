import { describe, expect, it } from 'vitest';
import { parseExecArgv } from '../../src/exec-argv';
import { createFs } from '../../src/fs';
import { createLoader, isMutatingFsSyscall } from '../../src/loader';
import {
  CAPACITY,
  HEADER_BYTES,
  Syscalls,
  createSyscallResponder,
  fault,
} from '../../src/protocol';

interface HarnessOptions {
  withVersion?: boolean;
  withScheduledReset?: boolean;
  statErrors?: Record<string, string>;
}

function createCountingLoader(
  initialFiles: Record<string, string>,
  initialRealpaths: Record<string, string> = {},
  options: HarnessOptions = {},
) {
  const files: Record<string, string> = { ...initialFiles };
  const realpaths: Record<string, string> = { ...initialRealpaths };
  const counts = { stat: 0, exists: 0, realpath: 0, readFile: 0 };
  const statErrors = options.statErrors ?? {};
  let fsVersion = 0;
  const scheduledResets: Array<() => void> = [];

  const computeDirs = () => {
    const dirs = new Set<string>(['/']);
    for (const filePath of Object.keys(files)) {
      let cur = filePath;
      while (cur.includes('/')) {
        const idx = cur.lastIndexOf('/');
        cur = idx <= 0 ? '/' : cur.slice(0, idx);
        dirs.add(cur);
        if (cur === '/') break;
      }
    }
    return dirs;
  };

  const shared = new SharedArrayBuffer(HEADER_BYTES + CAPACITY);
  const now = new Date(0);
  const responder = createSyscallResponder(shared, (op, args) => {
    const target = String(args[0] ?? '');
    const mapped = realpaths[target] ?? target;
    const dirs = computeDirs();
    if (op === 'fs.statSync' || op === 'fs.lstatSync') {
      counts.stat++;
      if (Object.hasOwn(statErrors, target)) {
        throw fault(statErrors[target] as string, `${statErrors[target]}: ${target}`);
      }
      if (dirs.has(mapped)) {
        return { mode: 0o040755, size: 0, atime: now, mtime: now, ctime: now, birthtime: now };
      }
      if (Object.hasOwn(files, mapped)) {
        return {
          mode: 0o100644,
          size: (files[mapped] as string).length,
          atime: now,
          mtime: now,
          ctime: now,
          birthtime: now,
        };
      }
      throw fault('ENOENT', `ENOENT: ${target}`);
    }
    if (op === 'fs.existsSync') {
      counts.exists++;
      return dirs.has(mapped) || Object.hasOwn(files, mapped);
    }
    if (op === 'fs.realpathSync') {
      counts.realpath++;
      if (target === '.') return '/';
      if (dirs.has(mapped) || Object.hasOwn(files, mapped)) return mapped;
      throw fault('ENOENT', `ENOENT: ${target}`);
    }
    if (op === 'fs.writeFileSync') {
      files[target] =
        args[1] instanceof Uint8Array ? new TextDecoder().decode(args[1]) : String(args[1] ?? '');
      return undefined;
    }
    if (op === 'fs.unlinkSync') {
      delete files[target];
      return undefined;
    }
    if (op === 'fs.renameSync') {
      const dest = String(args[1] ?? '');
      files[dest] = files[target] as string;
      delete files[target];
      return undefined;
    }
    throw fault('ENOSYS', `Unhandled syscall ${op}`);
  });

  const port = {
    postMessage: (data: unknown) => responder.handleMessage(data),
  } as unknown as MessagePort;
  const sys = new Syscalls(port, shared, 500, CAPACITY);
  const rawCall = sys.call.bind(sys);
  sys.call = (op: string, args: unknown[] = []) => {
    try {
      return rawCall(op, args);
    } finally {
      if (isMutatingFsSyscall(op, args)) fsVersion++;
    }
  };

  const fs = createFs(sys, () => '/');
  fs.readFileSync = ((filename: unknown) => {
    counts.readFile++;
    const key = realpaths[String(filename)] ?? String(filename);
    if (!Object.hasOwn(files, key)) throw fault('ENOENT', `ENOENT: ${String(filename)}`);
    return files[key] as string;
  }) as typeof fs.readFileSync;

  const builtins: Record<string, unknown> = { fs };
  const loader = createLoader(
    fs,
    builtins,
    {},
    {
      base: 'https://example.test/__modules__/',
      cwd: () => '/',
      ...(options.withVersion ? { getFsVersion: () => fsVersion } : {}),
      ...(options.withScheduledReset
        ? {
            scheduleCacheReset: (reset: () => void) => {
              scheduledResets.push(reset);
            },
          }
        : {}),
      publish: async () => {},
      retain: () => () => {},
    },
    parseExecArgv([]),
  );
  const moduleBuiltin = builtins.module as {
    _resolveFilename: (id: string, parent?: { filename?: string }) => string;
  };
  return {
    loader,
    fs,
    files,
    realpaths,
    counts,
    statErrors,
    moduleBuiltin,
    bumpVersion: () => {
      fsVersion++;
    },
    flushScheduledResets: () => {
      while (scheduledResets.length > 0) {
        const fn = scheduledResets.shift();
        fn?.();
      }
    },
    pendingResets: () => scheduledResets.length,
  };
}

describe('isMutatingFsSyscall', () => {
  it('allows known read-only ops and fails closed on mutations and unknown fs ops', () => {
    for (const op of [
      'fs.constants',
      'fs.statSync',
      'fs.lstatSync',
      'fs.fstatSync',
      'fs.statfsSync',
      'fs.existsSync',
      'fs.accessSync',
      'fs.realpathSync',
      'fs.readlinkSync',
      'fs.readdirSync',
      'fs.readFileSync',
      'fs.readSync',
      'fs.readvSync',
      'fs.closeSync',
      'fs.opendirSync',
    ]) {
      expect(isMutatingFsSyscall(op, ['/a'])).toBe(false);
    }

    // openSync is read-only strictly for plain read flags.
    expect(isMutatingFsSyscall('fs.openSync', ['/a'])).toBe(false);
    expect(isMutatingFsSyscall('fs.openSync', ['/a', 'r'])).toBe(false);
    expect(isMutatingFsSyscall('fs.openSync', ['/a', 'rs'])).toBe(false);
    expect(isMutatingFsSyscall('fs.openSync', ['/a', 'sr'])).toBe(false);
    expect(isMutatingFsSyscall('fs.openSync', ['/a', 0])).toBe(false);
    for (const flag of ['r+', 'w', 'w+', 'a', 'a+', 'wx', 'ax', 1, 2, 64, 512]) {
      expect(isMutatingFsSyscall('fs.openSync', ['/a', flag])).toBe(true);
    }

    for (const op of [
      'fs.writeFileSync',
      'fs.appendFileSync',
      'fs.writeSync',
      'fs.writevSync',
      'fs.unlinkSync',
      'fs.renameSync',
      'fs.mkdirSync',
      'fs.rmdirSync',
      'fs.rmSync',
      'fs.symlinkSync',
      'fs.linkSync',
      'fs.copyFileSync',
      'fs.chmodSync',
      'fs.ftruncateSync',
      'fs.utimesSync',
      'fs.futureMutatorSync',
    ]) {
      expect(isMutatingFsSyscall(op, ['/a'])).toBe(true);
    }

    // Non-fs syscalls do not trigger fs invalidation.
    expect(isMutatingFsSyscall('listen', [3000])).toBe(false);
    expect(isMutatingFsSyscall('stdin.read', [1024])).toBe(false);
  });
});

describe('loader statSync, package.json, and realpathSync caching', () => {
  it('reuses cached stats, negative lookups, manifests, and realpaths across resolutions', () => {
    const h = createCountingLoader(
      {
        '/app/src/deep/entry.cjs': 'module.exports = 1;',
        '/app/node_modules/pkg/package.json': JSON.stringify({
          name: 'pkg',
          exports: { '.': './dist/index.cjs', './sub': './dist/sub.cjs' },
        }),
        '/app/node_modules/pkg/dist/index.cjs': 'module.exports = "root";',
        '/app/node_modules/pkg/dist/sub.cjs': 'module.exports = "sub";',
      },
      {},
      { withVersion: true },
    );

    const parent = { filename: '/app/src/deep/entry.cjs' };
    expect(h.moduleBuiltin._resolveFilename('pkg', parent)).toBe(
      '/app/node_modules/pkg/dist/index.cjs',
    );
    const afterFirst = { ...h.counts };
    expect(afterFirst.stat).toBeGreaterThan(0);
    expect(afterFirst.readFile).toBe(1);
    expect(afterFirst.realpath).toBe(1);

    // Repeating the same resolution hits all three caches with zero syscalls.
    for (let i = 0; i < 10; i++) {
      expect(h.moduleBuiltin._resolveFilename('pkg', parent)).toBe(
        '/app/node_modules/pkg/dist/index.cjs',
      );
    }
    expect(h.counts).toEqual(afterFirst);

    // Resolving a second subpath reuses negative ancestor node_modules stats and parsed package.json.
    expect(h.moduleBuiltin._resolveFilename('pkg/sub', parent)).toBe(
      '/app/node_modules/pkg/dist/sub.cjs',
    );
    expect(h.counts.readFile).toBe(1);
    expect(h.counts.stat).toBe(afterFirst.stat + 1);
    expect(h.counts.realpath).toBe(afterFirst.realpath + 1);
  });

  it('invalidates immediately on write, unlink, rename, symlink change, and macrotask reset', () => {
    const h = createCountingLoader(
      {
        '/app/entry.cjs': 'module.exports = 1;',
        '/app/node_modules/lib/package.json': JSON.stringify({ main: './v1.cjs' }),
        '/app/node_modules/lib/v1.cjs': 'module.exports = 1;',
        '/app/node_modules/lib/v2.cjs': 'module.exports = 2;',
      },
      {},
      { withVersion: true, withScheduledReset: true },
    );

    const parent = { filename: '/app/entry.cjs' };
    expect(h.moduleBuiltin._resolveFilename('lib', parent)).toBe('/app/node_modules/lib/v1.cjs');
    expect(() => h.moduleBuiltin._resolveFilename('./fresh', parent)).toThrow();
    expect(h.pendingResets()).toBe(1);

    // Writing a previously missing file invalidates the negative stat entry.
    h.fs.writeFileSync('/app/fresh.js', 'module.exports = 42;');
    expect(h.moduleBuiltin._resolveFilename('./fresh', parent)).toBe('/app/fresh.js');

    // Updating package.json invalidates the parsed manifest cache.
    h.fs.writeFileSync('/app/node_modules/lib/package.json', JSON.stringify({ main: './v2.cjs' }));
    expect(h.moduleBuiltin._resolveFilename('lib', parent)).toBe('/app/node_modules/lib/v2.cjs');

    // Renaming and unlinking invalidate cached positive stats and realpaths.
    h.fs.renameSync('/app/fresh.js', '/app/renamed.js');
    expect(() => h.moduleBuiltin._resolveFilename('./fresh', parent)).toThrow();
    expect(h.moduleBuiltin._resolveFilename('./renamed', parent)).toBe('/app/renamed.js');
    h.fs.unlinkSync('/app/renamed.js');
    expect(() => h.moduleBuiltin._resolveFilename('./renamed', parent)).toThrow();

    // Simulated external/host mutation becomes visible after scheduled macrotask reset.
    h.files['/app/host-added.js'] = 'module.exports = 99;';
    h.flushScheduledResets();
    expect(h.moduleBuiltin._resolveFilename('./host-added', parent)).toBe('/app/host-added.js');

    // Simulated symlink retarget becomes visible on version bump (e.g. spawnSync / symlinkSync).
    h.realpaths['/app/host-added.js'] = '/app/real-target.js';
    h.files['/app/real-target.js'] = 'module.exports = 100;';
    h.bumpVersion();
    expect(h.moduleBuiltin._resolveFilename('./host-added', parent)).toBe('/app/real-target.js');
  });

  it('does not cache malformed package.json or non-ENOENT stat errors', () => {
    const h = createCountingLoader(
      {
        '/app/entry.cjs': 'module.exports = 1;',
        '/app/node_modules/bad/package.json': '{not json',
        '/app/secret.js': 'module.exports = 1;',
      },
      {},
      { withVersion: true, statErrors: { '/app/secret.js': 'EACCES' } },
    );

    const parent = { filename: '/app/entry.cjs' };
    expect(() => h.moduleBuiltin._resolveFilename('bad', parent)).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_PACKAGE_CONFIG' }),
    );
    expect(() => h.moduleBuiltin._resolveFilename('bad', parent)).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_PACKAGE_CONFIG' }),
    );
    expect(h.counts.readFile).toBe(2);

    expect(() => h.moduleBuiltin._resolveFilename('./secret.js', parent)).toThrow();
    delete h.statErrors['/app/secret.js'];
    expect(h.moduleBuiltin._resolveFilename('./secret.js', parent)).toBe('/app/secret.js');
  });

  it('scopes cache to individual walks when getFsVersion is omitted', () => {
    const h = createCountingLoader({
      '/app/entry.cjs': 'module.exports = 1;',
    });
    const parent = { filename: '/app/entry.cjs' };
    expect(() => h.moduleBuiltin._resolveFilename('./later', parent)).toThrow();

    // Direct mutation without version bumping is still seen immediately on the next resolve.
    h.files['/app/later.js'] = 'module.exports = 7;';
    expect(h.moduleBuiltin._resolveFilename('./later', parent)).toBe('/app/later.js');
  });

  it('rejects ESM directory imports without a second existsSync syscall and honors invalidateFsCache', async () => {
    const h = createCountingLoader(
      {
        '/app/entry.mjs': 'export const ok = 1;',
        '/app/dir/index.mjs': 'export const x = 1;',
      },
      {},
      { withVersion: true },
    );

    await expect(h.loader.import('/app/entry.mjs', './dir')).rejects.toMatchObject({
      code: 'ERR_UNSUPPORTED_DIR_IMPORT',
    });
    expect(h.counts.exists).toBe(0);

    // Explicit invalidateFsCache clears cached entries without requiring a version bump.
    const parent = { filename: '/app/entry.mjs' };
    expect(() => h.moduleBuiltin._resolveFilename('./manual', parent)).toThrow();
    const statsBefore = h.counts.stat;
    h.files['/app/manual.js'] = 'module.exports = 3;';
    h.loader.invalidateFsCache();
    expect(h.moduleBuiltin._resolveFilename('./manual', parent)).toBe('/app/manual.js');
    expect(h.counts.stat).toBeGreaterThan(statsBefore);
  });
});
