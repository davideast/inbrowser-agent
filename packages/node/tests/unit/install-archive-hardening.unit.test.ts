import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installLocked } from '../../src/install';
import { packageFiles } from '../../src/package-archive';
import { validatePackageCache } from '../../src/package-cache';
import {
  type PackageCacheStore,
  TARBALL_TOUCH,
  createIndexedDbPackageCacheStore,
  throwIfAborted,
} from '../../src/package-cache-store';
import { reviveError } from '../../src/protocol';
import { installResourcePolicy, resolveResourcePolicy } from '../../src/resource-policy';

const enc = new TextEncoder();

interface Hdr {
  name: string;
  type?: number;
  body?: Uint8Array | string;
  sizeOverride?: number;
  prefix?: string;
  magic?: 'posix' | 'none' | 'gnu' | 'bad';
  sizeField?: string;
}

function makeHdr(spec: Hdr, bodyLen: number): Uint8Array {
  const h = new Uint8Array(512);
  h.set(enc.encode(spec.name), 0);
  h.set(enc.encode('0000644\0'), 100);
  h.set(enc.encode('0000000\0'), 108);
  h.set(enc.encode('0000000\0'), 116);
  const sz = spec.sizeOverride ?? bodyLen;
  h.set(enc.encode(spec.sizeField ?? `${sz.toString(8).padStart(11, '0')}\0`), 124);
  h.set(enc.encode('00000000000\0'), 136);
  h.fill(32, 148, 156);
  h[156] = spec.type ?? 48;
  const magic = spec.magic ?? 'posix';
  if (magic === 'posix') h.set(enc.encode('ustar\x0000'), 257);
  else if (magic === 'gnu') h.set(enc.encode('ustar  \0'), 257);
  else if (magic === 'bad') h.set(enc.encode('ustxr\x0000'), 257);
  if (spec.prefix) h.set(enc.encode(spec.prefix), 345);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  h.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
  return h;
}

function buildTar(specs: Hdr[], skipBody = false): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const spec of specs) {
    const body =
      spec.body === undefined
        ? new Uint8Array(0)
        : typeof spec.body === 'string'
          ? enc.encode(spec.body)
          : spec.body;
    parts.push(makeHdr(spec, body.byteLength));
    if (body.byteLength > 0 && !skipBody) {
      const padded = new Uint8Array(Math.ceil(body.byteLength / 512) * 512);
      padded.set(body);
      parts.push(padded);
    }
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((a, b) => a + b.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return new Uint8Array(gzipSync(out));
}

function paxRec(k: string, v: string): string {
  const tail = ` ${k}=${v}\n`;
  let len = tail.length + 1;
  while (String(len).length + tail.length !== len) len = String(len).length + tail.length;
  return `${len}${tail}`;
}

async function expectCode(p: Promise<unknown>, code: string, msgRe?: RegExp): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    expect((err as { code?: unknown }).code).toBe(code);
    if (msgRe) expect((err as Error).message).toMatch(msgRe);
    return err;
  }
  throw new Error(`expected ${code}`);
}

function integrityOf(tgz: Uint8Array): string {
  return `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
}

function makeFs(manifest: unknown, lock: unknown, rawStrings = false) {
  const ops: string[] = [];
  const mounted: Array<Record<string, Uint8Array>> = [];
  const links: Array<[string, string]> = [];
  const fs = {
    async readFile(p: string) {
      if (p.endsWith('/package.json'))
        return rawStrings ? (manifest as string) : JSON.stringify(manifest);
      if (p.endsWith('/package-lock.json'))
        return rawStrings ? (lock as string) : JSON.stringify(lock);
      throw new Error(p);
    },
    async rm(p: string) {
      ops.push(`rm:${p}`);
    },
    async mount(files: Record<string, Uint8Array>) {
      ops.push('mount');
      mounted.push(files);
    },
    async link(target: string, filename: string) {
      ops.push('link');
      links.push([filename, target]);
    },
    async chmod() {
      ops.push('chmod');
    },
  };
  return { fs, ops, mounted, links };
}

function stubFetch(tgz: Uint8Array) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array(tgz));
              c.close();
            },
          }),
          { status: 200 },
        ),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  installResourcePolicy(resolveResourcePolicy());
});

describe('tar framing differential hardening', () => {
  const sig = () => new AbortController().signal;

  it('rejects non-zero directory body size (header and pax) to prevent polyglot skip', async () => {
    // Polyglot: non-zero-size dir whose fake "body" would hide the second file in old logic.
    const tgz = buildTar([
      { name: 'package/index.js', body: 'EVIL' },
      { name: 'package/d/', type: 53, sizeOverride: 1024 },
      { name: 'package/index.js', body: 'BENIGN' },
    ]);
    await expectCode(packageFiles(tgz, sig()), 'EINVAL', /zero size/);

    const paxDir = buildTar([
      { name: 'PaxHeaders.0/d', type: 120, body: paxRec('size', '512') },
      { name: 'package/d/', type: 53 },
      { name: 'package/x.js', body: 'x' },
    ]);
    await expectCode(packageFiles(paxDir, sig()), 'EINVAL', /zero size/);
  });

  it('gates prefix on POSIX ustar magic and rejects non-ustar/oldgnu non-zero prefix or garbage magic', async () => {
    // Non-ustar v7 with non-zero prefix rejected.
    await expectCode(
      packageFiles(
        buildTar([{ name: 'index.js', prefix: 'package/junk', magic: 'none', body: 'x' }]),
        sig(),
      ),
      'EINVAL',
      /magic/,
    );
    // Clean v7 and oldgnu without prefix/incremental fields accepted.
    const v7 = await packageFiles(
      buildTar([{ name: 'package/a.js', magic: 'none', body: 'ok' }]),
      sig(),
    );
    expect(new TextDecoder().decode(v7['a.js'])).toBe('ok');
    const gnu = await packageFiles(
      buildTar([{ name: 'package/a.js', magic: 'gnu', body: 'ok2' }]),
      sig(),
    );
    expect(new TextDecoder().decode(gnu['a.js'])).toBe('ok2');

    await expectCode(
      packageFiles(
        buildTar([{ name: 'package/a.js', magic: 'gnu', prefix: '1234567', body: 'x' }]),
        sig(),
      ),
      'EINVAL',
    );
    await expectCode(
      packageFiles(buildTar([{ name: 'package/a.js', magic: 'bad', body: 'x' }]), sig()),
      'EINVAL',
    );
  });

  it('rejects trailing slash on files, tab whitespace in octal, non-zero body padding, sparse pax, and bundled/nested addons', async () => {
    await expectCode(
      packageFiles(buildTar([{ name: 'package/fake.js/', type: 48, body: 'x' }]), sig()),
      'EINVAL',
      /end with/,
    );
    await expectCode(
      packageFiles(
        buildTar([{ name: 'package/a.js', body: 'x', sizeField: '\t0000000001\0' }]),
        sig(),
      ),
      'EINVAL',
      /numeric/,
    );
    const badPad = new Uint8Array(2048);
    badPad.set(makeHdr({ name: 'package/a.js' }, 1), 0);
    badPad[512] = 0x78;
    badPad[1023] = 0x01;
    await expectCode(packageFiles(new Uint8Array(gzipSync(badPad)), sig()), 'EINVAL', /padding/);

    await expectCode(
      packageFiles(
        buildTar([
          { name: 'PaxHeaders.0/s', type: 120, body: paxRec('GNU.sparse.major', '1') },
          { name: 'package/a.js', body: 'x' },
        ]),
        sig(),
      ),
      'ENOSYS',
      /PAX extended/,
    );
    await expectCode(
      packageFiles(buildTar([{ name: 'package/node_modules/dep/index.js', body: 'x' }]), sig()),
      'ENOSYS',
      /node_modules/,
    );
    await expectCode(
      packageFiles(buildTar([{ name: 'package/binding.gyp', body: '{}' }]), sig()),
      'ENOSYS',
      /Native addons are not supported by the browser installer: binding\.gyp$/,
    );
    await expectCode(
      packageFiles(buildTar([{ name: 'package/sub/addon.node', body: 'bin' }]), sig(), {
        packageName: 'node_modules/demo-addon',
      }),
      'ENOSYS',
      /Native addons are not supported by the browser installer: node_modules\/demo-addon \(sub\/addon\.node\)$/,
    );
    // Nested binding.gyp does not trigger npm's implicit node-gyp rebuild and is inert.
    const nestedGyp = await packageFiles(
      buildTar([
        { name: 'package/package.json', body: '{"name":"wrapper","version":"1.0.0"}' },
        { name: 'package/src/binding.gyp', body: '{"targets":[]}' },
        { name: 'package/sub/binding.gyp', body: '{}' },
      ]),
      sig(),
    );
    expect(Object.keys(nestedGyp).sort()).toEqual([
      'package.json',
      'src/binding.gyp',
      'sub/binding.gyp',
    ]);
    expect(new TextDecoder().decode(nestedGyp['src/binding.gyp'])).toBe('{"targets":[]}');
  });

  it('always tightens returned file buffers off tar headers', async () => {
    // Previously uncompacted (small archive, mostly payload).
    const files = await packageFiles(buildTar([{ name: 'package/a.js', body: 'hello' }]), sig());
    expect(files['a.js']!.buffer.byteLength).toBe(5);
    expect(files['a.js']!.byteOffset).toBe(0);
  });
});

describe('bin placement and location / install graph hardening', () => {
  it('places @*-node_modules/foo bins in the real top-level .bin and prunes via rm + rolls back on link failure', async () => {
    const tgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({
          name: '@my-node_modules/foo',
          version: '1.0.0',
          bin: { foocli: 'cli.js' },
        }),
      },
      { name: 'package/cli.js', body: '#!/usr/bin/env node\n' },
    ]);
    const url = 'https://registry.npmjs.org/@my-node_modules/foo/-/foo-1.0.0.tgz';
    stubFetch(tgz);
    const deps = { '@my-node_modules/foo': '1.0.0' };
    const manifest = { dependencies: deps };
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { dependencies: deps },
        'node_modules/@my-node_modules/foo': {
          version: '1.0.0',
          resolved: url,
          integrity: integrityOf(tgz),
          bin: { foocli: 'cli.js' },
        },
      },
    };
    const ok = makeFs(manifest, lock);
    await installLocked(ok.fs, '/app', new AbortController().signal, false, { cacheStore: null });
    expect(ok.links).toEqual([['/app/node_modules/.bin/foocli', '../@my-node_modules/foo/cli.js']]);
    expect(ok.ops.slice(0, 2)).toEqual(['rm:/app/node_modules', 'mount']);

    const bad = makeFs(manifest, lock);
    bad.fs.link = async () => {
      bad.ops.push('link-fail');
      throw Object.assign(new Error('nope'), { code: 'EEXIST' });
    };
    await expectCode(
      installLocked(bad.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
      'EEXIST',
    );
    expect(bad.ops.at(-1)).toBe('rm:/app/node_modules');
    expect(bad.ops.filter((o) => o === 'rm:/app/node_modules')).toHaveLength(2);
  });

  it('rejects reserved, dot-prefixed and underscore-prefixed segments, inBundle, and filters unsupported devOptional under omitOptional', async () => {
    const tgz = buildTar([
      { name: 'package/package.json', body: '{"name":"ok","version":"1.0.0"}' },
    ]);
    const integrity = integrityOf(tgz);
    const url = 'https://registry.npmjs.org/ok/-/ok-1.0.0.tgz';
    stubFetch(tgz);
    const badLocs = [
      'node_modules/.bin',
      'node_modules/@scope/.bin',
      'node_modules/_hidden',
      'node_modules/@foo/node_modules',
      'node_modules/favicon.ico',
      'node_modules/@node_modules/foo',
    ];
    for (const loc of badLocs) {
      const ctx = makeFs(
        {},
        {
          lockfileVersion: 3,
          packages: { '': {}, [loc]: { version: '1.0.0', resolved: url, integrity } },
        },
      );
      await expectCode(
        installLocked(ctx.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
        'EINVAL',
        /Invalid locked package path/,
      );
    }

    const bundle = makeFs(
      {},
      {
        lockfileVersion: 3,
        packages: { '': {}, 'node_modules/bundled': { version: '1.0.0', inBundle: true } },
      },
    );
    await expectCode(
      installLocked(bundle.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
      'ENOSYS',
      /Bundled/,
    );

    const mixedOpt = makeFs(
      {},
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/ok': { version: '1.0.0', resolved: url, integrity },
          'node_modules/pure-opt': {
            version: '1.0.0',
            resolved: url,
            integrity,
            optional: true,
          },
          'node_modules/fsevents': {
            version: '1.0.0',
            resolved: url,
            integrity,
            optional: true,
            os: ['darwin'],
            hasInstallScript: true,
          },
          'node_modules/fsevents/node_modules/nested-helper': {
            version: '1.0.0',
            resolved: url,
            integrity,
            optional: true,
          },
          'node_modules/ok/node_modules/native-win': {
            version: '1.0.0',
            resolved: url,
            integrity,
            devOptional: true,
            os: ['win32'],
          },
          'node_modules/ok/node_modules/native-cpu': {
            version: '1.0.0',
            resolved: url,
            integrity,
            optional: true,
            cpu: ['x64'],
          },
        },
      },
    );
    // Default install skips optional/devOptional platform-specific or scripted entries
    // (and their subtrees) while still installing pure-JS optional dependencies.
    const defaultRes = await installLocked(
      mixedOpt.fs,
      '/app',
      new AbortController().signal,
      false,
      { cacheStore: null },
    );
    expect(Object.keys(mixedOpt.mounted[0]!).sort()).toEqual([
      '/app/node_modules/ok/package.json',
      '/app/node_modules/pure-opt/package.json',
    ]);
    expect(defaultRes).toEqual({
      omitted: [
        { path: 'node_modules/fsevents', reason: 'unsupported-platform' },
        { path: 'node_modules/fsevents/node_modules/nested-helper', reason: 'parent-omitted' },
        { path: 'node_modules/ok/node_modules/native-cpu', reason: 'unsupported-platform' },
        { path: 'node_modules/ok/node_modules/native-win', reason: 'unsupported-platform' },
      ],
    });

    // omitOptional: true omits pure-JS optional dependencies too.
    const omitRes = await installLocked(mixedOpt.fs, '/app', new AbortController().signal, true, {
      cacheStore: null,
    });
    expect(Object.keys(mixedOpt.mounted[1]!)).toEqual(['/app/node_modules/ok/package.json']);
    expect(omitRes).toEqual({
      omitted: [
        { path: 'node_modules/fsevents', reason: 'omit-optional' },
        { path: 'node_modules/fsevents/node_modules/nested-helper', reason: 'parent-omitted' },
        { path: 'node_modules/ok/node_modules/native-cpu', reason: 'omit-optional' },
        { path: 'node_modules/ok/node_modules/native-win', reason: 'unsupported-platform' },
        { path: 'node_modules/pure-opt', reason: 'omit-optional' },
      ],
    });

    // Required (non-optional) platform-specific, scripted, and linked packages still reject ENOSYS.
    for (const [label, extra] of [
      ['required-os', { os: ['linux'] }],
      ['required-cpu', { cpu: ['x64'] }],
      ['required-script', { hasInstallScript: true }],
      ['required-link', { link: true }],
      ['optional-link', { optional: true, link: true }],
    ] as const) {
      const reqBad = makeFs(
        {},
        {
          lockfileVersion: 3,
          packages: {
            '': {},
            [`node_modules/${label}`]: { version: '1.0.0', resolved: url, integrity, ...extra },
          },
        },
      );
      await expectCode(
        installLocked(reqBad.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
        'ENOSYS',
      );
    }
  });

  it('installs wasm32 packages with transitive deps, rejects invalid cpu/os/script combinations, and reports omitted reasons', async () => {
    const cleanTgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({ name: 'pkg', version: '1.0.0' }),
      },
      { name: 'package/index.js', body: 'module.exports = "wasm32-ok";\n' },
    ]);
    const scriptedTgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({
          name: 'scripted-wasm',
          version: '1.0.0',
          scripts: { postinstall: 'node evil.js' },
        }),
      },
    ]);
    const cleanIntegrity = `sha512-${createHash('sha512').update(cleanTgz).digest('base64')}`;
    const scriptedIntegrity = `sha512-${createHash('sha512').update(scriptedTgz).digest('base64')}`;
    const cleanUrl = 'https://registry.npmjs.org/wasm-pkg/-/wasm-pkg-1.0.0.tgz';
    const scriptedUrl = 'https://registry.npmjs.org/scripted-wasm/-/scripted-wasm-1.0.0.tgz';
    const fetched: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const href = String(input);
        fetched.push(href);
        if (href === cleanUrl) return new Response(cleanTgz.slice(), { status: 200 });
        if (href === scriptedUrl) return new Response(scriptedTgz.slice(), { status: 200 });
        return new Response('not found', { status: 404 });
      }),
    );

    const ctx = makeFs(
      {},
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/@rolldown/binding-wasm32-wasi': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: ['wasm32'],
          },
          'node_modules/@rolldown/binding-wasm32-wasi/node_modules/wasm-helper': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
          },
          'node_modules/req-wasm': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            cpu: ['wasm32'],
          },
          'node_modules/req-wasm/node_modules/req-helper': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
          },
          'node_modules/multi-cpu-wasm': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            cpu: ['wasm32', 'x64'],
          },
          'node_modules/opt-negated-wasm': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: ['wasm32', '!wasm32'],
          },
          'node_modules/opt-x64': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: ['x64'],
          },
          'node_modules/opt-negated-only': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: ['!arm64'],
          },
          'node_modules/opt-empty-cpu': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: [],
          },
          'node_modules/opt-bad-cpu-type': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: 'wasm32',
          },
          'node_modules/opt-bad-cpu-elem': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: ['wasm32', 42],
          },
          'node_modules/opt-wasm-with-os': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: ['wasm32'],
            os: ['linux'],
          },
          'node_modules/opt-wasm-script': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
            cpu: ['wasm32'],
            hasInstallScript: true,
          },
          'node_modules/opt-wasm-script/node_modules/nested-child': {
            version: '1.0.0',
            resolved: cleanUrl,
            integrity: cleanIntegrity,
            optional: true,
          },
        },
      },
    );

    const res = await installLocked(ctx.fs, '/app', new AbortController().signal, false, {
      cacheStore: null,
    });
    expect(Object.keys(ctx.mounted[0]!).sort()).toEqual([
      '/app/node_modules/@rolldown/binding-wasm32-wasi/index.js',
      '/app/node_modules/@rolldown/binding-wasm32-wasi/node_modules/wasm-helper/index.js',
      '/app/node_modules/@rolldown/binding-wasm32-wasi/node_modules/wasm-helper/package.json',
      '/app/node_modules/@rolldown/binding-wasm32-wasi/package.json',
      '/app/node_modules/multi-cpu-wasm/index.js',
      '/app/node_modules/multi-cpu-wasm/package.json',
      '/app/node_modules/req-wasm/index.js',
      '/app/node_modules/req-wasm/node_modules/req-helper/index.js',
      '/app/node_modules/req-wasm/node_modules/req-helper/package.json',
      '/app/node_modules/req-wasm/package.json',
    ]);
    expect(res).toEqual({
      omitted: [
        { path: 'node_modules/opt-bad-cpu-elem', reason: 'unsupported-platform' },
        { path: 'node_modules/opt-bad-cpu-type', reason: 'unsupported-platform' },
        { path: 'node_modules/opt-empty-cpu', reason: 'unsupported-platform' },
        { path: 'node_modules/opt-negated-only', reason: 'unsupported-platform' },
        { path: 'node_modules/opt-negated-wasm', reason: 'unsupported-platform' },
        { path: 'node_modules/opt-wasm-script', reason: 'install-script' },
        {
          path: 'node_modules/opt-wasm-script/node_modules/nested-child',
          reason: 'parent-omitted',
        },
        { path: 'node_modules/opt-wasm-with-os', reason: 'unsupported-platform' },
        { path: 'node_modules/opt-x64', reason: 'unsupported-platform' },
      ],
    });
    expect(fetched).toEqual([cleanUrl]);

    // omitOptional: true omits optional wasm32 packages and their nested deps too.
    const omitRes = await installLocked(ctx.fs, '/app', new AbortController().signal, true, {
      cacheStore: null,
    });
    expect(Object.keys(ctx.mounted[1]!).sort()).toEqual([
      '/app/node_modules/multi-cpu-wasm/index.js',
      '/app/node_modules/multi-cpu-wasm/package.json',
      '/app/node_modules/req-wasm/index.js',
      '/app/node_modules/req-wasm/node_modules/req-helper/index.js',
      '/app/node_modules/req-wasm/node_modules/req-helper/package.json',
      '/app/node_modules/req-wasm/package.json',
    ]);
    expect(omitRes.omitted).toContainEqual({
      path: 'node_modules/@rolldown/binding-wasm32-wasi',
      reason: 'omit-optional',
    });
    expect(omitRes.omitted).toContainEqual({
      path: 'node_modules/@rolldown/binding-wasm32-wasi/node_modules/wasm-helper',
      reason: 'parent-omitted',
    });

    // Required invalid cpu/os/script combinations still reject ENOSYS.
    for (const [label, extra] of [
      ['req-negated-wasm', { cpu: ['wasm32', '!wasm32'] }],
      ['req-x64', { cpu: ['x64'] }],
      ['req-negated-only', { cpu: ['!arm64'] }],
      ['req-empty-cpu', { cpu: [] }],
      ['req-non-array-cpu', { cpu: 'wasm32' }],
      ['req-wasm-os', { cpu: ['wasm32'], os: ['linux'] }],
      ['req-wasm-script', { cpu: ['wasm32'], hasInstallScript: true }],
    ] as const) {
      const badReq = makeFs(
        {},
        {
          lockfileVersion: 3,
          packages: {
            '': {},
            [`node_modules/${label}`]: {
              version: '1.0.0',
              resolved: cleanUrl,
              integrity: cleanIntegrity,
              ...extra,
            },
          },
        },
      );
      await expectCode(
        installLocked(badReq.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
        'ENOSYS',
      );
    }

    // Packed lifecycle scripts inside a wasm32 tarball are still rejected by noLifecycle.
    const packedScript = makeFs(
      {},
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/scripted-wasm': {
            version: '1.0.0',
            resolved: scriptedUrl,
            integrity: scriptedIntegrity,
            cpu: ['wasm32'],
          },
        },
      },
    );
    await expectCode(
      installLocked(packedScript.fs, '/app', new AbortController().signal, false, {
        cacheStore: null,
      }),
      'ENOSYS',
      /lifecycle.*node_modules\/scripted-wasm/i,
    );
  });

  it('installs packages with nested binding.gyp and names refused packages in ENOSYS errors', async () => {
    const wrapperTgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({ name: 'sharp-like', version: '1.0.0' }),
      },
      { name: 'package/dist/index.js', body: 'module.exports = "wasm-wrapper";\n' },
      { name: 'package/src/binding.gyp', body: '{"targets":[]}\n' },
    ]);
    const scriptedGypTgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({
          name: 'scripted-gyp',
          version: '1.0.0',
          scripts: { install: 'node-gyp -C src rebuild' },
        }),
      },
      { name: 'package/src/binding.gyp', body: '{}' },
    ]);
    const nodeBinTgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({ name: 'native-bin', version: '1.0.0' }),
      },
      { name: 'package/build/Release/addon.node', body: 'ELF' },
    ]);
    const rootGypTgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({ name: '@scope/native-gyp', version: '1.0.0' }),
      },
      { name: 'package/binding.gyp', body: '{}' },
    ]);
    const bundledTreeTgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({ name: 'bundled-tree', version: '1.0.0' }),
      },
      { name: 'package/node_modules/inner/index.js', body: 'x' },
    ]);
    const symlinkTgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({ name: 'symlink-pkg', version: '1.0.0' }),
      },
      { name: 'package/link', type: 50 },
    ]);
    const sparsePaxTgz = buildTar([
      { name: 'PaxHeaders.0/s', type: 120, body: paxRec('GNU.sparse.major', '1') },
      { name: 'package/package.json', body: '{"name":"sparse-pkg","version":"1.0.0"}' },
    ]);
    const binATgz = buildTar([
      {
        name: 'package/package.json',
        body: JSON.stringify({ name: 'bin-a', version: '1.0.0', bin: { clash: 'cli.js' } }),
      },
      { name: 'package/cli.js', body: '#!/usr/bin/env node\n' },
    ]);

    const tarballs = new Map<string, Uint8Array>([
      ['https://registry.npmjs.org/sharp-like/-/sharp-like-1.0.0.tgz', wrapperTgz],
      ['https://registry.npmjs.org/scripted-gyp/-/scripted-gyp-1.0.0.tgz', scriptedGypTgz],
      ['https://registry.npmjs.org/native-bin/-/native-bin-1.0.0.tgz', nodeBinTgz],
      ['https://registry.npmjs.org/@scope/native-gyp/-/native-gyp-1.0.0.tgz', rootGypTgz],
      ['https://registry.npmjs.org/bundled-tree/-/bundled-tree-1.0.0.tgz', bundledTreeTgz],
      ['https://registry.npmjs.org/symlink-pkg/-/symlink-pkg-1.0.0.tgz', symlinkTgz],
      ['https://registry.npmjs.org/sparse-pkg/-/sparse-pkg-1.0.0.tgz', sparsePaxTgz],
      ['https://registry.npmjs.org/bin-a/-/bin-a-1.0.0.tgz', binATgz],
    ]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const body = tarballs.get(String(input));
        return body
          ? new Response(body.slice(), { status: 200 })
          : new Response('no', { status: 404 });
      }),
    );

    const wrapperUrl = 'https://registry.npmjs.org/sharp-like/-/sharp-like-1.0.0.tgz';
    const wrapperIntegrity = integrityOf(wrapperTgz);
    // Installs cleanly both as an optional and as a required dependency.
    const okCtx = makeFs(
      {
        dependencies: { 'req-wrapper': '1.0.0' },
        optionalDependencies: { 'opt-wrapper': '1.0.0' },
      },
      {
        lockfileVersion: 3,
        packages: {
          '': {
            dependencies: { 'req-wrapper': '1.0.0' },
            optionalDependencies: { 'opt-wrapper': '1.0.0' },
          },
          'node_modules/opt-wrapper': {
            version: '1.0.0',
            resolved: wrapperUrl,
            integrity: wrapperIntegrity,
            optional: true,
          },
          'node_modules/req-wrapper': {
            version: '1.0.0',
            resolved: wrapperUrl,
            integrity: wrapperIntegrity,
          },
        },
      },
    );
    const okRes = await installLocked(okCtx.fs, '/app', new AbortController().signal, false, {
      cacheStore: null,
    });
    expect(okRes).toEqual({ omitted: [] });
    expect(Object.keys(okCtx.mounted[0]!).sort()).toEqual([
      '/app/node_modules/opt-wrapper/dist/index.js',
      '/app/node_modules/opt-wrapper/package.json',
      '/app/node_modules/opt-wrapper/src/binding.gyp',
      '/app/node_modules/req-wrapper/dist/index.js',
      '/app/node_modules/req-wrapper/package.json',
      '/app/node_modules/req-wrapper/src/binding.gyp',
    ]);

    // Refused .node archive names the package + relative path, mounts nothing, and is not cached.
    let cachedPuts = 0;
    const noopStore: PackageCacheStore = {
      async get() {
        return undefined;
      },
      async put() {
        cachedPuts++;
      },
      async delete() {},
    };
    const nodeUrl = 'https://registry.npmjs.org/native-bin/-/native-bin-1.0.0.tgz';
    const nodeCtx = makeFs(
      {},
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/native-bin': {
            version: '1.0.0',
            resolved: nodeUrl,
            integrity: integrityOf(nodeBinTgz),
          },
        },
      },
    );
    await expectCode(
      installLocked(nodeCtx.fs, '/app', new AbortController().signal, false, {
        cacheStore: noopStore,
      }),
      'ENOSYS',
      /node_modules\/native-bin \(build\/Release\/addon\.node\)/,
    );
    expect(nodeCtx.mounted).toHaveLength(0);
    expect(cachedPuts).toBe(0);

    // Archive-level and packed-manifest ENOSYS refusals all name the lockfile location.
    const archiveCases: Array<[string, string, Uint8Array, RegExp]> = [
      [
        'node_modules/parent/node_modules/@scope/native-gyp',
        'https://registry.npmjs.org/@scope/native-gyp/-/native-gyp-1.0.0.tgz',
        rootGypTgz,
        /node_modules\/parent\/node_modules\/@scope\/native-gyp \(binding\.gyp\)/,
      ],
      [
        'node_modules/scripted-gyp',
        'https://registry.npmjs.org/scripted-gyp/-/scripted-gyp-1.0.0.tgz',
        scriptedGypTgz,
        /lifecycle scripts.*node_modules\/scripted-gyp/,
      ],
      [
        'node_modules/bundled-tree',
        'https://registry.npmjs.org/bundled-tree/-/bundled-tree-1.0.0.tgz',
        bundledTreeTgz,
        /node_modules\/bundled-tree \(node_modules\/inner\/index\.js\)/,
      ],
      [
        'node_modules/symlink-pkg',
        'https://registry.npmjs.org/symlink-pkg/-/symlink-pkg-1.0.0.tgz',
        symlinkTgz,
        /node_modules\/symlink-pkg \(link\)/,
      ],
      [
        'node_modules/sparse-pkg',
        'https://registry.npmjs.org/sparse-pkg/-/sparse-pkg-1.0.0.tgz',
        sparsePaxTgz,
        /node_modules\/sparse-pkg \(GNU\.sparse\.major\)/,
      ],
    ];
    for (const [loc, url, tgz, pattern] of archiveCases) {
      const ctx = makeFs(
        {},
        {
          lockfileVersion: 3,
          packages: {
            '': {},
            [loc]: { version: '1.0.0', resolved: url, integrity: integrityOf(tgz) },
          },
        },
      );
      await expectCode(
        installLocked(ctx.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
        'ENOSYS',
        pattern,
      );
    }

    // Lockfile-level ENOSYS refusals also name the refused package location.
    const lockCases: Array<[string, Record<string, unknown>]> = [
      ['node_modules/bad-bundle', { version: '1.0.0', inBundle: true }],
      ['node_modules/bad-link', { version: '1.0.0', link: true }],
      [
        'node_modules/bad-os',
        { version: '1.0.0', resolved: wrapperUrl, integrity: wrapperIntegrity, os: ['linux'] },
      ],
      [
        'node_modules/bad-reg',
        {
          version: '1.0.0',
          resolved: 'https://example.com/bad-reg-1.0.0.tgz',
          integrity: wrapperIntegrity,
        },
      ],
      [
        'node_modules/bad-hash',
        { version: '1.0.0', resolved: wrapperUrl, integrity: 'sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
      ],
    ];
    for (const [loc, entry] of lockCases) {
      const ctx = makeFs({}, { lockfileVersion: 3, packages: { '': {}, [loc]: entry } });
      await expectCode(
        installLocked(ctx.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
        'ENOSYS',
        new RegExp(loc.replace('/', '\\/')),
      );
    }

    const binUrl = 'https://registry.npmjs.org/bin-a/-/bin-a-1.0.0.tgz';
    const binIntegrity = integrityOf(binATgz);
    const clashCtx = makeFs(
      {},
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/bin-a': {
            version: '1.0.0',
            resolved: binUrl,
            integrity: binIntegrity,
            bin: { clash: 'cli.js' },
          },
          'node_modules/bin-b': {
            version: '1.0.0',
            resolved: binUrl,
            integrity: binIntegrity,
            bin: { clash: 'cli.js' },
          },
        },
      },
    );
    await expectCode(
      installLocked(clashCtx.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
      'ENOSYS',
      /node_modules\/bin-b \(clash\)/,
    );

    // Control characters are sanitized and very long PAX paths are truncated in refusal errors.
    const longCtrlPath = `package/${'a'.repeat(300)}\n\x1b[31m.node`;
    const longCtrlTgz = buildTar([
      { name: 'PaxHeaders.0/n', type: 120, body: paxRec('path', longCtrlPath) },
      { name: 'package/safe.js', body: 'bin' },
    ]);
    const longErr = (await expectCode(
      packageFiles(longCtrlTgz, new AbortController().signal, { packageName: 'node_modules/x' }),
      'ENOSYS',
      /node_modules\/x \(a{256}\.\.\.\)$/,
    )) as Error;
    expect(longErr.message).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);

    const shortCtrlTgz = buildTar([
      { name: 'PaxHeaders.0/n', type: 120, body: paxRec('path', 'package/bad\n\x1bname.node') },
      { name: 'package/safe.js', body: 'bin' },
    ]);
    await expectCode(
      packageFiles(shortCtrlTgz, new AbortController().signal),
      'ENOSYS',
      /: bad\?\?name\.node$/,
    );
  });
});

describe('coded error wrapping and stale messages', () => {
  it('wraps JSON/URL/gzip/utf8 raw SyntaxError/TypeError and interpolates actual limits', async () => {
    const badJson = makeFs('{broken', '{}', true);
    await expectCode(
      installLocked(badJson.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
      'EINVAL',
      /JSON/,
    );

    const validIntegrity = `sha512-${'A'.repeat(86)}==`;
    const badUrl = makeFs(
      {},
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/x': { version: '1.0.0', resolved: 'not a url', integrity: validIntegrity },
        },
      },
    );
    await expectCode(
      installLocked(badUrl.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
      'EINVAL',
      /URL/,
    );

    await expectCode(
      packageFiles(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff]), new AbortController().signal),
      'EINVAL',
      /Malformed gzip/,
    );

    // Fatal utf8 check on packed manifest (no silent replacement) and invalid tar utf8 are coded EINVAL.
    const badUtf8Manifest = buildTar([
      { name: 'package/package.json', body: new Uint8Array([0x7b, 0xff, 0x7d]) },
    ]);
    stubFetch(badUtf8Manifest);
    const badUtf8 = makeFs(
      {},
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/x': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/x/-/x.tgz',
            integrity: integrityOf(badUtf8Manifest),
          },
        },
      },
    );
    await expectCode(
      installLocked(badUtf8.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
      'EINVAL',
      /UTF-8/,
    );

    const badName = makeHdr({ name: 'package/x' }, 0);
    badName[8] = 0xff;
    badName.fill(32, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += badName[i]!;
    badName.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
    const badNameTar = new Uint8Array(1536);
    badNameTar.set(badName, 0);
    await expectCode(
      packageFiles(new Uint8Array(gzipSync(badNameTar)), new AbortController().signal),
      'EINVAL',
      /UTF-8/,
    );

    installResourcePolicy(resolveResourcePolicy({ install: { archiveBytes: 1234 } }));
    const err = await expectCode(
      packageFiles(new Uint8Array(gzipSync(new Uint8Array(2048))), new AbortController().signal),
      'E2BIG',
      /exceeds 1234 bytes/,
    );
    expect((err as Error).message).not.toMatch(/64 MiB/);
    expect((err as { limit?: number }).limit).toBe(1234);
  });

  it('wraps package-cache decode/parse and filters smuggled reviveError fields and non-string code', async () => {
    const idx = `index-v5/${'a'.repeat(2)}/${'b'.repeat(2)}/${'c'.repeat(60)}`;
    await expectCode(
      validatePackageCache(
        { version: 1, files: { [idx]: new Uint8Array([0xff, 0xfe]) } },
        new AbortController().signal,
      ),
      'EINVAL',
      /UTF-8/,
    );
    const junk = '{bad';
    const sha1 = createHash('sha1').update(junk).digest('hex');
    await expectCode(
      validatePackageCache(
        { version: 1, files: { [idx]: enc.encode(`${sha1}\t${junk}\n`) } },
        new AbortController().signal,
      ),
      'EINVAL',
      /JSON/,
    );

    const revived = reviveError(
      JSON.parse(
        '{"message":"bad","kind":"channel","code":123,"evil":"yes","errno":"NaN","__proto__":{"polluted":true}}',
      ),
    ) as unknown as Record<string, unknown>;
    expect(revived.code).toBe('EIO');
    expect(revived.kind).toBe('channel');
    expect(Object.hasOwn(revived, 'evil')).toBe(false);
    expect(Object.hasOwn(revived, 'errno')).toBe(false);
    expect(revived.polluted).toBeUndefined();
    expect(Object.getPrototypeOf(revived)).not.toHaveProperty('polluted');
  });
});

describe('aggregate inode cap, in-flight bounds, falsy aborts and IDB input validation', () => {
  it('caps deduplicated file-count amplification incrementally against maxInodes', async () => {
    installResourcePolicy(resolveResourcePolicy({ filesystem: { maxInodes: 20 } }));
    const specs: Hdr[] = [{ name: 'package/package.json', body: '{"name":"x","version":"1.0.0"}' }];
    for (let i = 0; i < 4; i++) specs.push({ name: `package/f${i}`, body: '' });
    const tgz = buildTar(specs);
    const integrity = integrityOf(tgz);
    const url = 'https://registry.npmjs.org/x/-/x.tgz';
    stubFetch(tgz);
    const pkgs: Record<string, unknown> = { '': {} };
    for (let i = 0; i < 10; i++)
      pkgs[`node_modules/p${i}`] = { version: '1.0.0', resolved: url, integrity };
    const ctx = makeFs({}, { lockfileVersion: 3, packages: pkgs });
    await expectCode(
      installLocked(ctx.fs, '/app', new AbortController().signal, false, { cacheStore: null }),
      'E2BIG',
      /inodes|package files/,
    );
    expect(ctx.mounted).toHaveLength(0);
  });

  it('rejects falsy abort reasons cleanly and validates bad put values in idb store', async () => {
    const ac = new AbortController();
    ac.abort(0);
    expect(ac.signal.reason).toBe(0);
    expect(() => throwIfAborted(ac.signal)).toThrow();
    const store = createIndexedDbPackageCacheStore();
    await expect(store.get('sha512-x', ac.signal)).rejects.toBe(0);

    // Stub indexedDB where abort fires during open with a null reason; promise must reject null, not hang.
    let capturedReq: Record<string, unknown> | undefined;
    vi.stubGlobal('indexedDB', {
      open: () => {
        capturedReq = {};
        return capturedReq;
      },
    });
    const ac2 = new AbortController();
    const pending = store.get('sha512-y', ac2.signal);
    expect(capturedReq).toBeDefined();
    ac2.abort(null);
    await expect(pending).rejects.toBeNull();
    let closed = false;
    (capturedReq!.onsuccess as () => void).call(
      Object.assign(capturedReq!, {
        result: {
          close() {
            closed = true;
          },
        },
      }),
    );
    expect(closed).toBe(true);

    // Undefined reason on a duck-typed aborted signal falls back to ABORT_ERR.
    const fake = { aborted: true, reason: undefined } as unknown as AbortSignal;
    try {
      throwIfAborted(fake);
      throw new Error('no throw');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('ABORT_ERR');
    }

    await expectCode(
      store.put('sha512-z', 'bad' as unknown as Uint8Array, new AbortController().signal),
      'EINVAL',
    );
  });

  it('accepts node-tar atime/ctime ustar headers and deep node_modules fixtures while rejecting garbage or top-level bundles', async () => {
    const withTimes = new Uint8Array(2048);
    const hdr = makeHdr({ name: 'index.d.ts', prefix: 'package/types' }, 1);
    hdr.fill(32, 148, 156);
    hdr.set(enc.encode('14522451650\0'), 476);
    hdr.set(enc.encode('14522451650\0'), 488);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    hdr.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
    withTimes.set(hdr, 0);
    withTimes[512] = 0x78;
    const files = await packageFiles(
      new Uint8Array(gzipSync(withTimes)),
      new AbortController().signal,
    );
    expect(Object.keys(files)).toEqual(['types/index.d.ts']);

    // Non-octal junk at +476 with short prefix still rejected as bad padding.
    const bad = new Uint8Array(withTimes);
    bad.fill(32, 148, 156);
    bad[476] = 0x61;
    let badSum = 0;
    for (let i = 0; i < 512; i++) badSum += bad[i]!;
    bad.set(enc.encode(`${badSum.toString(8).padStart(6, '0')}\0 `), 148);
    await expectCode(
      packageFiles(new Uint8Array(gzipSync(bad)), new AbortController().signal),
      'EINVAL',
      /padding/,
    );

    const deep = await packageFiles(
      buildTar([
        { name: 'package/package.json', body: '{"name":"res","version":"1.0.0"}' },
        { name: 'package/test/fixtures/node_modules/foo/index.js', body: 'ok' },
      ]),
      new AbortController().signal,
    );
    expect(Object.keys(deep).sort()).toEqual([
      'package.json',
      'test/fixtures/node_modules/foo/index.js',
    ]);
  });

  it('uses per-install bound limits across awaits and touches warm hits even with no cold writes', async () => {
    const tgz = buildTar([
      { name: 'package/package.json', body: '{"name":"ok","version":"1.0.0"}' },
      { name: 'package/data.txt', body: 'x'.repeat(2048) },
    ]);
    const integrity = integrityOf(tgz);
    const url = 'https://registry.npmjs.org/ok/-/ok-1.0.0.tgz';
    const deps = { ok: '1.0.0' };
    const manifest = { dependencies: deps };
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { dependencies: deps },
        'node_modules/ok': { version: '1.0.0', resolved: url, integrity },
      },
    };
    const generous = resolveResourcePolicy({});
    const tight = resolveResourcePolicy({ install: { archiveBytes: 32 } });
    let puts = 0;
    const touched: string[][] = [];
    const warmStore: PackageCacheStore & {
      [TARBALL_TOUCH]: (keys: readonly string[]) => Promise<void>;
    } = {
      async get() {
        // Simulate another container swapping installed limits during an await.
        await Promise.resolve();
        installResourcePolicy(tight);
        return new Uint8Array(tgz);
      },
      async put() {
        puts++;
      },
      async delete() {},
      [TARBALL_TOUCH]: async (keys) => {
        touched.push([...keys]);
      },
    };
    const ctx = makeFs(manifest, lock);
    await installLocked(ctx.fs, '/app', new AbortController().signal, false, {
      cacheStore: warmStore,
      limits: generous,
    });
    expect(ctx.mounted).toHaveLength(1);
    expect(puts).toBe(0);
    expect(touched).toEqual([[integrity]]);

    // Inverse: tight bound still enforced even if globals widen mid-install.
    installResourcePolicy(generous);
    stubFetch(tgz);
    const ctx2 = makeFs(manifest, lock);
    await expectCode(
      installLocked(ctx2.fs, '/app', new AbortController().signal, false, {
        cacheStore: null,
        limits: tight,
      }),
      'E2BIG',
      /exceeds 32 bytes/,
    );
  });
});
