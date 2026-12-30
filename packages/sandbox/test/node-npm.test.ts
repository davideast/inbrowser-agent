import { describe, expect, test } from 'bun:test';
import {
  type NodeContainerLike,
  type NodeInstallOptionsLike,
  createNodeSandbox,
  createNpmPackageService,
} from '../src/node.js';
import { dirname, normalizeSandboxPath } from '../src/path.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

const VALID_INTEGRITY_A = `sha512-${btoa('a'.repeat(64))}`;
const VALID_INTEGRITY_B = `sha512-${btoa('b'.repeat(64))}`;
const VALID_INTEGRITY_C = `sha512-${btoa('c'.repeat(64))}`;

function makeMemoryContainer(
  initialFiles: Record<string, string> = {},
  onInstall?: (opts: NodeInstallOptionsLike, files: Map<string, Uint8Array>) => Promise<void>,
) {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/']);
  const installCalls: NodeInstallOptionsLike[] = [];

  for (const [k, v] of Object.entries(initialFiles)) {
    const p = normalizeSandboxPath(k);
    const parent = dirname(p);
    let cur = '';
    for (const seg of parent.split('/').filter(Boolean)) {
      cur += `/${seg}`;
      dirs.add(cur);
    }
    files.set(p, enc.encode(v));
  }

  const container: NodeContainerLike = {
    id: 'npm-unit',
    fs: {
      async readFile(p, encoding) {
        const key = normalizeSandboxPath(p);
        const data = files.get(key);
        if (!data) throw Object.assign(new Error(`ENOENT: ${key}`), { code: 'ENOENT' });
        return encoding === 'utf8' ? dec.decode(data) : data.slice();
      },
      async writeFile(p, data) {
        const key = normalizeSandboxPath(p);
        files.set(key, typeof data === 'string' ? enc.encode(data) : data.slice());
      },
      async readdir(p) {
        const prefix = p === '/' ? '/' : `${normalizeSandboxPath(p)}/`;
        const out = new Set<string>();
        for (const k of files.keys()) {
          if (k.startsWith(prefix)) {
            const seg = k.slice(prefix.length).split('/')[0];
            if (seg) out.add(seg);
          }
        }
        return Array.from(out).sort();
      },
      async stat(p) {
        const key = normalizeSandboxPath(p);
        if (dirs.has(key)) return { type: 'directory', mode: 0o755, size: 0 };
        const data = files.get(key);
        if (!data) throw Object.assign(new Error(`ENOENT: ${key}`), { code: 'ENOENT' });
        return { type: 'file', mode: 0o644, size: data.byteLength };
      },
      async lstat(p) {
        return container.fs.stat(p);
      },
      async mkdir(p) {
        let cur = '';
        for (const seg of normalizeSandboxPath(p).split('/').filter(Boolean)) {
          cur += `/${seg}`;
          dirs.add(cur);
        }
      },
      async rename(src, dst) {
        const s = normalizeSandboxPath(src);
        const d = normalizeSandboxPath(dst);
        const data = files.get(s);
        if (!data) throw Object.assign(new Error(`ENOENT: ${s}`), { code: 'ENOENT' });
        files.set(d, data);
        files.delete(s);
      },
      async rm(p) {
        files.delete(normalizeSandboxPath(p));
      },
    },
    async spawn() {
      return {
        pid: 1,
        exit: Promise.resolve(0),
        stdoutText: '',
        stderrText: '',
        stdoutTruncatedBytes: 0,
        stderrTruncatedBytes: 0,
        async kill() {},
      };
    },
    async install(opts) {
      installCalls.push(opts);
      if (onInstall) await onInstall(opts, files);
      return { omitted: [] };
    },
  };

  return { container, files, installCalls };
}

function mockFetch(packuments: Record<string, unknown>): typeof globalThis.fetch {
  const fn = async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.credentials).toBe('omit');
    expect(init?.redirect).toBe('error');
    const url = String(input);
    const prefix = 'https://registry.npmjs.org/';
    if (!url.startsWith(prefix)) throw new Error(`Unexpected URL: ${url}`);
    const encodedName = url.slice(prefix.length);
    const pkgName = encodedName.startsWith('@')
      ? `@${decodeURIComponent(encodedName.slice(1))}`
      : decodeURIComponent(encodedName);
    const doc = packuments[pkgName];
    if (!doc) return new Response('Not Found', { status: 404 });
    return new Response(JSON.stringify(doc), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return fn as unknown as typeof globalThis.fetch;
}

describe('createNpmPackageService', () => {
  test('resolves transitive deps, hoists with conflict nesting, skips optional platform deps, and writes v3 lockfile', async () => {
    const { container, files, installCalls } = makeMemoryContainer();
    const packuments = {
      'alpha-pkg': {
        name: 'alpha-pkg',
        'dist-tags': { latest: '1.2.0' },
        versions: {
          '1.2.0': {
            name: 'alpha-pkg',
            version: '1.2.0',
            dependencies: { 'shared-lib': '^2.0.0' },
            optionalDependencies: { 'native-addon': '^1.0.0' },
            bin: './cli.js',
            dist: {
              tarball: 'https://registry.npmjs.org/alpha-pkg/-/alpha-pkg-1.2.0.tgz',
              integrity: VALID_INTEGRITY_A,
            },
          },
        },
      },
      'shared-lib': {
        name: 'shared-lib',
        'dist-tags': { latest: '2.1.0' },
        versions: {
          '1.0.0': {
            name: 'shared-lib',
            version: '1.0.0',
            dist: {
              tarball: 'https://registry.npmjs.org/shared-lib/-/shared-lib-1.0.0.tgz',
              integrity: VALID_INTEGRITY_B,
            },
          },
          '2.1.0': {
            name: 'shared-lib',
            version: '2.1.0',
            dist: {
              tarball: 'https://registry.npmjs.org/shared-lib/-/shared-lib-2.1.0.tgz',
              integrity: VALID_INTEGRITY_C,
            },
          },
        },
      },
      'native-addon': {
        name: 'native-addon',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'native-addon',
            version: '1.0.0',
            os: ['darwin'],
            cpu: ['arm64'],
            dist: {
              tarball: 'https://registry.npmjs.org/native-addon/-/native-addon-1.0.0.tgz',
              integrity: VALID_INTEGRITY_B,
            },
          },
        },
      },
      '@scope/beta': {
        name: '@scope/beta',
        'dist-tags': { latest: '0.3.0' },
        versions: {
          '0.3.0': {
            name: '@scope/beta',
            version: '0.3.0',
            dependencies: { 'shared-lib': '^1.0.0' },
            dist: {
              tarball: 'https://registry.npmjs.org/@scope/beta/-/beta-0.3.0.tgz',
              integrity: VALID_INTEGRITY_B,
            },
          },
        },
      },
    };

    const packages = createNpmPackageService({
      container,
      cwd: '/app',
      fetch: mockFetch(packuments),
      cacheBackend: 'indexeddb',
    });
    const sandbox = await createNodeSandbox({
      container,
      cwd: '/app',
      services: { packages },
    });

    expect(sandbox.capabilities.packages).toBe(true);
    expect(sandbox.tools.get('package_install')).toBeDefined();

    // First install on a lockfile-less /app resolves alpha-pkg + shared-lib@2.1.0 and skips native-addon.
    const r1 = await sandbox.tools.run('package_install', { name: 'alpha-pkg' });
    expect(r1.ok).toBe(true);
    expect(installCalls).toHaveLength(1);
    expect(installCalls[0]).toEqual({ cwd: '/app', cacheBackend: 'indexeddb' });

    const manifest1 = JSON.parse(dec.decode(files.get('/app/package.json')!)) as {
      dependencies: Record<string, string>;
    };
    expect(manifest1.dependencies).toEqual({ 'alpha-pkg': '^1.2.0' });

    const lock1 = JSON.parse(dec.decode(files.get('/app/package-lock.json')!)) as {
      lockfileVersion: number;
      packages: Record<string, Record<string, unknown>>;
    };
    expect(lock1.lockfileVersion).toBe(3);
    expect(lock1.packages['node_modules/alpha-pkg']?.bin).toEqual({ 'alpha-pkg': './cli.js' });
    expect(lock1.packages['node_modules/shared-lib']?.version).toBe('2.1.0');
    expect(lock1.packages['node_modules/native-addon']).toBeUndefined();

    // Second install adds scoped @scope/beta requiring shared-lib@^1.0.0 -> nested under @scope/beta.
    const r2 = await sandbox.tools.run('package_install', {
      name: '@scope/beta',
      version: '^0.3.0',
    });
    expect(r2.ok).toBe(true);
    const lock2 = JSON.parse(dec.decode(files.get('/app/package-lock.json')!)) as {
      packages: Record<string, Record<string, unknown>>;
    };
    expect(lock2.packages['node_modules/shared-lib']?.version).toBe('2.1.0');
    expect(lock2.packages['node_modules/@scope/beta/node_modules/shared-lib']?.version).toBe(
      '1.0.0',
    );
    sandbox.destroy();
  });

  test('enforces registry origin, canonical SHA-512 integrity, and lifecycle-script checks', async () => {
    const { container } = makeMemoryContainer();
    expect(() =>
      createNpmPackageService({
        container,
        registryUrl: 'https://evil.example.test',
      }),
    ).toThrow('Only https://registry.npmjs.org is supported');

    const badUrl = createNpmPackageService({
      container,
      fetch: mockFetch({
        evil: {
          name: 'evil',
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: 'evil',
              version: '1.0.0',
              dist: {
                tarball: 'https://evil.example.test/evil-1.0.0.tgz',
                integrity: VALID_INTEGRITY_A,
              },
            },
          },
        },
      }),
    });
    await expect(badUrl.install({ name: 'evil' })).rejects.toThrow('Refusing non-registry');

    const weakIntegrity = createNpmPackageService({
      container,
      fetch: mockFetch({
        weak: {
          name: 'weak',
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: 'weak',
              version: '1.0.0',
              dist: {
                tarball: 'https://registry.npmjs.org/weak/-/weak-1.0.0.tgz',
                integrity: 'sha1-abcdef',
              },
            },
          },
        },
      }),
    });
    await expect(weakIntegrity.install({ name: 'weak' })).rejects.toThrow('SHA-512');

    const scripted = createNpmPackageService({
      container,
      fetch: mockFetch({
        scripted: {
          name: 'scripted',
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: 'scripted',
              version: '1.0.0',
              scripts: { postinstall: 'node evil.js' },
              dist: {
                tarball: 'https://registry.npmjs.org/scripted/-/scripted-1.0.0.tgz',
                integrity: VALID_INTEGRITY_A,
              },
            },
          },
        },
      }),
    });
    await expect(scripted.install({ name: 'scripted' })).rejects.toThrow(
      'unsupported platform bindings or install scripts',
    );
  });

  test('rolls back package.json and package-lock.json when container.install() fails', async () => {
    // Case 1: lockfile-less /app with no package.json -> both removed on failure.
    const empty = makeMemoryContainer({}, async () => {
      throw new Error('SHA-512 integrity mismatch');
    });
    const svc1 = createNpmPackageService({
      container: empty.container,
      cwd: '/app',
      fetch: mockFetch({
        zod: {
          name: 'zod',
          'dist-tags': { latest: '3.24.0' },
          versions: {
            '3.24.0': {
              name: 'zod',
              version: '3.24.0',
              dist: {
                tarball: 'https://registry.npmjs.org/zod/-/zod-3.24.0.tgz',
                integrity: VALID_INTEGRITY_A,
              },
            },
          },
        },
      }),
    });
    await expect(svc1.install({ name: 'zod' })).rejects.toThrow('SHA-512 integrity mismatch');
    expect(empty.files.has('/app/package.json')).toBe(false);
    expect(empty.files.has('/app/package-lock.json')).toBe(false);

    // Case 2: pre-existing package.json + lockfile -> exact prior contents restored.
    const origPkg = '{"name":"existing","version":"1.0.0","dependencies":{}}\n';
    const origLock =
      '{"name":"existing","version":"1.0.0","lockfileVersion":3,"packages":{"":{}}}\n';
    const existing = makeMemoryContainer(
      { '/app/package.json': origPkg, '/app/package-lock.json': origLock },
      async () => {
        throw new Error('tarball corrupt');
      },
    );
    const svc2 = createNpmPackageService({
      container: existing.container,
      cwd: '/app',
      fetch: mockFetch({
        zod: {
          name: 'zod',
          'dist-tags': { latest: '3.24.0' },
          versions: {
            '3.24.0': {
              name: 'zod',
              version: '3.24.0',
              dist: {
                tarball: 'https://registry.npmjs.org/zod/-/zod-3.24.0.tgz',
                integrity: VALID_INTEGRITY_A,
              },
            },
          },
        },
      }),
    });
    await expect(svc2.install({ name: 'zod' })).rejects.toThrow('tarball corrupt');
    expect(dec.decode(existing.files.get('/app/package.json')!)).toBe(origPkg);
    expect(dec.decode(existing.files.get('/app/package-lock.json')!)).toBe(origLock);
  });

  test('resolves wasm32 packages with transitive deps while skipping unsupported cpu, os, and scripted optionals', async () => {
    const { container, files } = makeMemoryContainer();
    const packuments = {
      'bundler-pkg': {
        name: 'bundler-pkg',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'bundler-pkg',
            version: '1.0.0',
            dependencies: { 'req-wasm': '1.0.0' },
            optionalDependencies: {
              '@rolldown/binding-wasm32-wasi': '1.0.0',
              'native-x64': '1.0.0',
              'negated-wasm': '1.0.0',
              'negated-only': '1.0.0',
              'wasm-with-os': '1.0.0',
              'wasm-scripted': '1.0.0',
            },
            dist: {
              tarball: 'https://registry.npmjs.org/bundler-pkg/-/bundler-pkg-1.0.0.tgz',
              integrity: VALID_INTEGRITY_A,
            },
          },
        },
      },
      'req-wasm': {
        name: 'req-wasm',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'req-wasm',
            version: '1.0.0',
            cpu: ['wasm32'],
            dependencies: { 'wasm-dep': '1.0.0' },
            dist: {
              tarball: 'https://registry.npmjs.org/req-wasm/-/req-wasm-1.0.0.tgz',
              integrity: VALID_INTEGRITY_B,
            },
          },
        },
      },
      'wasm-dep': {
        name: 'wasm-dep',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'wasm-dep',
            version: '1.0.0',
            dist: {
              tarball: 'https://registry.npmjs.org/wasm-dep/-/wasm-dep-1.0.0.tgz',
              integrity: VALID_INTEGRITY_C,
            },
          },
        },
      },
      '@rolldown/binding-wasm32-wasi': {
        name: '@rolldown/binding-wasm32-wasi',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: '@rolldown/binding-wasm32-wasi',
            version: '1.0.0',
            cpu: ['wasm32'],
            dependencies: { 'wasi-helper': '1.0.0' },
            dist: {
              tarball:
                'https://registry.npmjs.org/@rolldown/binding-wasm32-wasi/-/binding-wasm32-wasi-1.0.0.tgz',
              integrity: VALID_INTEGRITY_B,
            },
          },
        },
      },
      'wasi-helper': {
        name: 'wasi-helper',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'wasi-helper',
            version: '1.0.0',
            dist: {
              tarball: 'https://registry.npmjs.org/wasi-helper/-/wasi-helper-1.0.0.tgz',
              integrity: VALID_INTEGRITY_C,
            },
          },
        },
      },
      'native-x64': {
        name: 'native-x64',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'native-x64',
            version: '1.0.0',
            cpu: ['x64'],
            dist: {
              tarball: 'https://registry.npmjs.org/native-x64/-/native-x64-1.0.0.tgz',
              integrity: VALID_INTEGRITY_A,
            },
          },
        },
      },
      'negated-wasm': {
        name: 'negated-wasm',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'negated-wasm',
            version: '1.0.0',
            cpu: ['wasm32', '!wasm32'],
            dist: {
              tarball: 'https://registry.npmjs.org/negated-wasm/-/negated-wasm-1.0.0.tgz',
              integrity: VALID_INTEGRITY_A,
            },
          },
        },
      },
      'negated-only': {
        name: 'negated-only',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'negated-only',
            version: '1.0.0',
            cpu: ['!arm64'],
            dist: {
              tarball: 'https://registry.npmjs.org/negated-only/-/negated-only-1.0.0.tgz',
              integrity: VALID_INTEGRITY_A,
            },
          },
        },
      },
      'wasm-with-os': {
        name: 'wasm-with-os',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'wasm-with-os',
            version: '1.0.0',
            cpu: ['wasm32'],
            os: ['linux'],
            dist: {
              tarball: 'https://registry.npmjs.org/wasm-with-os/-/wasm-with-os-1.0.0.tgz',
              integrity: VALID_INTEGRITY_A,
            },
          },
        },
      },
      'wasm-scripted': {
        name: 'wasm-scripted',
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: 'wasm-scripted',
            version: '1.0.0',
            cpu: ['wasm32'],
            scripts: { postinstall: 'node setup.js' },
            dist: {
              tarball: 'https://registry.npmjs.org/wasm-scripted/-/wasm-scripted-1.0.0.tgz',
              integrity: VALID_INTEGRITY_A,
            },
          },
        },
      },
    };

    const svc = createNpmPackageService({ container, cwd: '/app', fetch: mockFetch(packuments) });
    const res = await svc.install({ name: 'bundler-pkg' });
    expect(res.packagesResolved).toBe(5);

    const lock = JSON.parse(dec.decode(files.get('/app/package-lock.json')!)) as {
      packages: Record<string, { cpu?: string[]; optional?: boolean }>;
    };
    expect(Object.keys(lock.packages).sort()).toEqual([
      '',
      'node_modules/@rolldown/binding-wasm32-wasi',
      'node_modules/bundler-pkg',
      'node_modules/req-wasm',
      'node_modules/wasi-helper',
      'node_modules/wasm-dep',
    ]);
    expect(lock.packages['node_modules/req-wasm']?.cpu).toEqual(['wasm32']);
    expect(lock.packages['node_modules/@rolldown/binding-wasm32-wasi']?.cpu).toEqual(['wasm32']);
    expect(lock.packages['node_modules/@rolldown/binding-wasm32-wasi']?.optional).toBe(true);

    // Required unsupported cpu/os/script combinations reject.
    for (const badPkg of ['native-x64', 'negated-wasm', 'wasm-with-os', 'wasm-scripted']) {
      await expect(svc.install({ name: badPkg })).rejects.toThrow(
        'unsupported platform bindings or install scripts',
      );
    }
  });
});
