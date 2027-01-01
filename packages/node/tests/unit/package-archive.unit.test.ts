import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { boundedBytes, packageFiles } from '../../src/package-archive';

const enc = new TextEncoder();
const dec = new TextDecoder();

interface TarSpec {
  name: string;
  prefix?: string;
  type?: number;
  data?: Uint8Array | string;
  sizeField?: string;
  corruptChecksum?: boolean;
}

function makeHeader(spec: TarSpec, bodyLen: number): Uint8Array {
  const header = new Uint8Array(512);
  header.set(enc.encode(spec.name), 0);
  header.set(enc.encode('0000644\0'), 100);
  header.set(enc.encode('0000000\0'), 108);
  header.set(enc.encode('0000000\0'), 116);
  const sizeStr = spec.sizeField ?? `${bodyLen.toString(8).padStart(11, '0')}\0`;
  header.set(enc.encode(sizeStr), 124);
  header.set(enc.encode(`${(1700000000).toString(8).padStart(11, '0')}\0`), 136);
  header.fill(32, 148, 156);
  header[156] = spec.type ?? 48;
  header.set(enc.encode('ustar\0'), 257);
  header.set(enc.encode('00'), 263);
  if (spec.prefix) header.set(enc.encode(spec.prefix), 345);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  if (spec.corruptChecksum) sum += 1;
  header.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
  return header;
}

function buildRawTar(specs: TarSpec[], trailer: Uint8Array = new Uint8Array(1024)): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const spec of specs) {
    const raw = spec.data === undefined ? new Uint8Array(0) : spec.data;
    const body = typeof raw === 'string' ? enc.encode(raw) : raw;
    blocks.push(makeHeader(spec, body.byteLength));
    if (body.byteLength > 0) {
      const padded = Math.ceil(body.byteLength / 512) * 512;
      const chunk = new Uint8Array(padded);
      chunk.set(body, 0);
      blocks.push(chunk);
    }
  }
  blocks.push(trailer);
  const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.byteLength;
  }
  return out;
}

function tarGz(specs: TarSpec[], trailer?: Uint8Array): Uint8Array {
  return new Uint8Array(gzipSync(buildRawTar(specs, trailer)));
}

function paxRecord(keyword: string, value: string): Uint8Array {
  const tail = enc.encode(` ${keyword}=${value}\n`);
  let len = tail.byteLength + 1;
  while (String(len).length + tail.byteLength !== len) {
    len = String(len).length + tail.byteLength;
  }
  const prefix = enc.encode(String(len));
  const out = new Uint8Array(len);
  out.set(prefix, 0);
  out.set(tail, prefix.byteLength);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function failureCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  throw new Error('expected rejection');
}

describe('boundedBytes', () => {
  it('returns a single tightly-sized chunk without copying and compacts slices', async () => {
    const tight = new Uint8Array([1, 2, 3, 4]);
    const single = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(tight);
        controller.close();
      },
    });
    const out1 = await boundedBytes(single, new AbortController().signal);
    expect(out1).toBe(tight);

    const backing = new Uint8Array(64);
    backing.set([9, 8, 7], 10);
    const sub = backing.subarray(10, 13);
    const sliced = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(sub);
        controller.close();
      },
    });
    const out2 = await boundedBytes(sliced, new AbortController().signal);
    expect(out2).toEqual(new Uint8Array([9, 8, 7]));
    expect(out2.buffer.byteLength).toBe(3);
  });

  it('rejects on pre-aborted signal and cancels the stream', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const ac = new AbortController();
    const reason = Object.assign(new Error('stopped'), { code: 'ECANCELED' });
    ac.abort(reason);
    expect(await failureCode(boundedBytes(stream, ac.signal))).toBe('ECANCELED');
    expect(cancelled).toBe(true);
  });
});

describe('packageFiles', () => {
  it('extracts USTAR files, prefixes, directories, and __proto__ safely', async () => {
    const tgz = tarGz([
      { name: 'package/', type: 53 },
      { name: 'package/package.json', data: '{"name":"demo","version":"1.0.0"}\n' },
      { name: 'nested.js', prefix: 'package/lib/deep', data: 'export default 1;\n' },
      { name: 'package/__proto__', type: 0, data: 'proto-data' },
    ]);
    const files = await packageFiles(tgz, new AbortController().signal);
    expect(Object.getPrototypeOf(files)).toBeNull();
    expect(dec.decode(files['package.json'])).toBe('{"name":"demo","version":"1.0.0"}\n');
    expect(dec.decode(files['lib/deep/nested.js'])).toBe('export default 1;\n');
    expect(dec.decode(files['__proto__'])).toBe('proto-data');
  });

  it('accepts SharedArrayBuffer-backed compressed input and subarray slices', async () => {
    const tgz = tarGz([{ name: 'package/index.js', data: 'ok' }]);
    const sab = new SharedArrayBuffer(tgz.byteLength + 8);
    const sharedView = new Uint8Array(sab, 4, tgz.byteLength);
    sharedView.set(tgz);
    const fromShared = await packageFiles(sharedView, new AbortController().signal);
    expect(dec.decode(fromShared['index.js'])).toBe('ok');

    const padded = new Uint8Array(tgz.byteLength + 16);
    padded.set(tgz, 7);
    const fromSub = await packageFiles(
      padded.subarray(7, 7 + tgz.byteLength),
      new AbortController().signal,
    );
    expect(dec.decode(fromSub['index.js'])).toBe('ok');
  });

  it('supports PAX global (103) and per-entry (120) extended headers including long UTF-8 paths and size', async () => {
    const longRel = `deep/${'segment-'.repeat(18)}caf\u00e9/index.js`;
    const body = 'export const value = 42;\n';
    const tgz = tarGz([
      {
        name: 'pax_global_header',
        type: 103,
        data: concatBytes(paxRecord('comment', 'deadbeef'), paxRecord('mtime', '1700000000.5')),
      },
      {
        name: 'PaxHeaders.0/index.js',
        type: 120,
        data: concatBytes(
          paxRecord('path', `package/${longRel}`),
          paxRecord('size', String(enc.encode(body).byteLength)),
        ),
      },
      {
        name: 'package/truncated-name',
        type: 48,
        data: body,
        sizeField: '00000000000\0',
      },
      {
        name: 'package/normal.js',
        type: 48,
        data: 'plain',
      },
    ]);
    const files = await packageFiles(tgz, new AbortController().signal);
    expect(dec.decode(files[longRel])).toBe(body);
    expect(dec.decode(files['normal.js'])).toBe('plain');
    expect(files['truncated-name']).toBeUndefined();
  });

  it('does not leak PAX per-entry (120) headers across directory entries', async () => {
    const longDir = `package/${'dir-'.repeat(30)}sub/`;
    const tgz = tarGz([
      { name: 'PaxHeaders.0/sub', type: 120, data: paxRecord('path', longDir) },
      { name: 'package/short/', type: 53 },
      { name: 'package/after.js', type: 48, data: 'after' },
    ]);
    const files = await packageFiles(tgz, new AbortController().signal);
    expect(Object.keys(files)).toEqual(['after.js']);
    expect(dec.decode(files['after.js'])).toBe('after');
  });

  it('supports GNU long-name (76) headers with or without trailing NUL', async () => {
    const longRelA = `gnu/${'a'.repeat(120)}/one.js`;
    const longRelB = `gnu/${'b'.repeat(120)}/two.js`;
    const tgz = tarGz([
      { name: '././@LongLink', type: 76, data: `package/${longRelA}\0` },
      { name: 'package/placeholder-a', type: 48, data: 'one' },
      { name: '././@LongLink', type: 76, data: `package/${longRelB}` },
      { name: 'package/placeholder-b', type: 48, data: 'two' },
    ]);
    const files = await packageFiles(tgz, new AbortController().signal);
    expect(dec.decode(files[longRelA])).toBe('one');
    expect(dec.decode(files[longRelB])).toBe('two');
  });

  it('rejects path escapes, embedded NULs, duplicates, and native addons via PAX and GNU headers', async () => {
    const signal = new AbortController().signal;
    const escapes = [
      'package/../escape.js',
      'package/./dot.js',
      '/etc/passwd',
      'other/index.js',
      'package/win\\slash.js',
      'package/double//slash.js',
      'package/nul\0byte.js',
    ];
    for (const bad of escapes) {
      const paxTgz = tarGz([
        { name: 'package/package.json', data: '{}' },
        { name: 'PaxHeaders.0/bad', type: 120, data: paxRecord('path', bad) },
        { name: 'package/safe.js', data: 'x' },
      ]);
      expect(await failureCode(packageFiles(paxTgz, signal))).toBe('EINVAL');

      const gnuTgz = tarGz([
        { name: 'package/package.json', data: '{}' },
        { name: '././@LongLink', type: 76, data: `${bad}\0` },
        { name: 'package/safe.js', data: 'x' },
      ]);
      expect(await failureCode(packageFiles(gnuTgz, signal))).toBe('EINVAL');
    }

    const dupPax = tarGz([
      { name: 'package/dup.js', data: 'first' },
      { name: 'PaxHeaders.0/dup', type: 120, data: paxRecord('path', 'package/dup.js') },
      { name: 'package/other.js', data: 'second' },
    ]);
    expect(await failureCode(packageFiles(dupPax, signal))).toBe('EINVAL');

    const dupGnu = tarGz([
      { name: 'package/dup.js', data: 'first' },
      { name: '././@LongLink', type: 76, data: 'package/dup.js\0' },
      { name: 'package/other.js', data: 'second' },
    ]);
    expect(await failureCode(packageFiles(dupGnu, signal))).toBe('EINVAL');

    const nativeNodePax = tarGz([
      { name: 'PaxHeaders.0/n', type: 120, data: paxRecord('path', 'package/build/addon.node') },
      { name: 'package/safe.js', data: 'bin' },
    ]);
    await expect(packageFiles(nativeNodePax, signal)).rejects.toMatchObject({
      code: 'ENOSYS',
      message: 'Native addons are not supported by the browser installer: build/addon.node',
    });
    await expect(
      packageFiles(nativeNodePax, signal, { packageName: 'node_modules/demo' }),
    ).rejects.toMatchObject({
      code: 'ENOSYS',
      message:
        'Native addons are not supported by the browser installer: node_modules/demo (build/addon.node)',
    });

    const bindingGypGnu = tarGz([
      { name: '././@LongLink', type: 76, data: 'package/binding.gyp\0' },
      { name: 'package/safe.js', data: '{}' },
    ]);
    await expect(packageFiles(bindingGypGnu, signal)).rejects.toMatchObject({
      code: 'ENOSYS',
      message: 'Native addons are not supported by the browser installer: binding.gyp',
    });
    await expect(
      packageFiles(bindingGypGnu, signal, { packageName: 'node_modules/demo' }),
    ).rejects.toMatchObject({
      code: 'ENOSYS',
      message:
        'Native addons are not supported by the browser installer: node_modules/demo (binding.gyp)',
    });

    const nestedGypExtended = tarGz([
      { name: '././@LongLink', type: 76, data: 'package/src/binding.gyp\0' },
      { name: 'package/placeholder-a', data: '{"targets":[]}' },
      {
        name: 'PaxHeaders.0/g',
        type: 120,
        data: paxRecord('path', 'package/test/fixtures/binding.gyp'),
      },
      { name: 'package/placeholder-b', data: '{}' },
    ]);
    const nestedFiles = await packageFiles(nestedGypExtended, signal);
    expect(dec.decode(nestedFiles['src/binding.gyp'])).toBe('{"targets":[]}');
    expect(dec.decode(nestedFiles['test/fixtures/binding.gyp'])).toBe('{}');
  });

  it('rejects malformed, dangling, duplicate, and oversized extended headers and unsupported types', async () => {
    const signal = new AbortController().signal;

    // Malformed PAX length / missing newline / leading zero / empty path
    for (const bad of [
      '05 a=\n',
      '99 path=package/a.js\n',
      '18 path=package/a.jsX',
      '7 path=\n',
      '6 noeq\n',
      '7 size=\n',
      '10 size=-1\n',
    ]) {
      const tgz = tarGz([
        { name: 'PaxHeaders.0/x', type: 120, data: bad },
        { name: 'package/a.js', data: 'x' },
      ]);
      expect(await failureCode(packageFiles(tgz, signal))).toBe('EINVAL');
    }

    // Dangling PAX or GNU header at EOF
    expect(
      await failureCode(
        packageFiles(
          tarGz([{ name: 'PaxHeaders.0/x', type: 120, data: paxRecord('path', 'package/a.js') }]),
          signal,
        ),
      ),
    ).toBe('EINVAL');
    expect(
      await failureCode(
        packageFiles(tarGz([{ name: '././@LongLink', type: 76, data: 'package/a.js\0' }]), signal),
      ),
    ).toBe('EINVAL');

    // Duplicate consecutive PAX or GNU headers
    expect(
      await failureCode(
        packageFiles(
          tarGz([
            { name: 'PaxHeaders.0/1', type: 120, data: paxRecord('path', 'package/a.js') },
            { name: 'PaxHeaders.0/2', type: 120, data: paxRecord('path', 'package/b.js') },
            { name: 'package/c.js', data: 'x' },
          ]),
          signal,
        ),
      ),
    ).toBe('EINVAL');
    expect(
      await failureCode(
        packageFiles(
          tarGz([
            { name: '././@LongLink', type: 76, data: 'package/a.js\0' },
            { name: '././@LongLink', type: 76, data: 'package/b.js\0' },
            { name: 'package/c.js', data: 'x' },
          ]),
          signal,
        ),
      ),
    ).toBe('EINVAL');

    // Global header appearing after a pending per-entry header
    expect(
      await failureCode(
        packageFiles(
          tarGz([
            { name: 'PaxHeaders.0/1', type: 120, data: paxRecord('path', 'package/a.js') },
            { name: 'pax_global_header', type: 103, data: paxRecord('comment', 'x') },
            { name: 'package/c.js', data: 'x' },
          ]),
          signal,
        ),
      ),
    ).toBe('EINVAL');

    // Oversized extended header (> 256 KiB)
    expect(
      await failureCode(
        packageFiles(
          tarGz([
            { name: '././@LongLink', type: 76, data: 'package/' + 'x'.repeat(256 * 1024) },
            { name: 'package/c.js', data: 'x' },
          ]),
          signal,
        ),
      ),
    ).toBe('E2BIG');

    // Symlink (type 50), hardlink (type 49), GNU long link target (type 75)
    for (const type of [49, 50, 75]) {
      const tgz = tarGz([{ name: 'package/link', type }]);
      expect(await failureCode(packageFiles(tgz, signal))).toBe('ENOSYS');
    }

    // Bad checksum, truncated end marker, trailing non-zero bytes
    expect(
      await failureCode(
        packageFiles(tarGz([{ name: 'package/a.js', data: 'x', corruptChecksum: true }]), signal),
      ),
    ).toBe('EINVAL');
    expect(
      await failureCode(
        packageFiles(tarGz([{ name: 'package/a.js', data: 'x' }], new Uint8Array(512)), signal),
      ),
    ).toBe('EINVAL');
    const badTrailer = new Uint8Array(1024);
    badTrailer[1023] = 1;
    expect(
      await failureCode(
        packageFiles(tarGz([{ name: 'package/a.js', data: 'x' }], badTrailer), signal),
      ),
    ).toBe('EINVAL');
    expect(
      await failureCode(
        packageFiles(tarGz([{ name: 'package/a.js', data: 'x' }], new Uint8Array(0)), signal),
      ),
    ).toBe('EINVAL');
  });

  it('handles PAX global path reset cleanly and rejects archives over 10000 files quickly', async () => {
    const signal = new AbortController().signal;
    const resetTgz = tarGz([
      { name: 'pax_global_header', type: 103, data: paxRecord('path', 'package/from-global.js') },
      { name: 'package/ignored.js', data: 'g' },
      { name: 'pax_global_header', type: 103, data: paxRecord('path', '') },
      { name: 'package/from-ustar.js', data: 'u' },
    ]);
    const files = await packageFiles(resetTgz, signal);
    expect(dec.decode(files['from-global.js'])).toBe('g');
    expect(dec.decode(files['from-ustar.js'])).toBe('u');

    const many: TarSpec[] = [];
    for (let i = 0; i < 10001; i++) {
      many.push({ name: `package/f${i}`, data: '' });
    }
    const manyTgz = tarGz(many);
    expect(await failureCode(packageFiles(manyTgz, signal))).toBe('E2BIG');
  });

  it('rejects oversized decompressed streams (gzip bomb) and corrupt/aborted gzip cleanly', async () => {
    const ac = new AbortController();
    ac.abort(Object.assign(new Error('aborted'), { code: 'ECANCELED' }));
    expect(await failureCode(packageFiles(new Uint8Array([1, 2, 3]), ac.signal))).toBe('ECANCELED');

    await expect(
      packageFiles(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff]), new AbortController().signal),
    ).rejects.toThrow();

    await expect(packageFiles(new Uint8Array(0), new AbortController().signal)).rejects.toThrow();

    // 65 MiB of zeros compresses to ~65 KiB and must trip archiveBytes (64 MiB).
    const bomb = new Uint8Array(gzipSync(new Uint8Array(65 * 1024 * 1024)));
    expect(await failureCode(packageFiles(bomb, new AbortController().signal))).toBe('E2BIG');
  });

  it('compacts sparse archives, handles multi-chunk compressed input, and rejects oversized PAX sizes', async () => {
    const signal = new AbortController().signal;

    // 150 directory entries (~76 KiB of headers) + one 4-byte file triggers compaction.
    const sparse: TarSpec[] = [];
    for (let i = 0; i < 150; i++) {
      sparse.push({ name: `package/dir-${i}/`, type: 53 });
    }
    sparse.push({ name: 'package/tiny.txt', data: 'tiny' });
    const sparseFiles = await packageFiles(tarGz(sparse), signal);
    expect(dec.decode(sparseFiles['tiny.txt'])).toBe('tiny');
    expect(sparseFiles['tiny.txt'].buffer.byteLength).toBe(4);

    // Pseudo-random incompressible payload (> 256 KiB compressed) exercises multi-chunk writer feed.
    const large = new Uint8Array(320 * 1024);
    let state = 0x12345678;
    for (let i = 0; i < large.length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      large[i] = state >>> 24;
    }
    const largeTgz = tarGz([{ name: 'package/blob.bin', data: large }]);
    expect(largeTgz.byteLength).toBeGreaterThan(256 * 1024);
    const largeFiles = await packageFiles(largeTgz, signal);
    expect(Buffer.compare(largeFiles['blob.bin'], large)).toBe(0);

    // Leading zeros in PAX size (other than "0") fail with EINVAL.
    const leadingZeroSize = tarGz([
      { name: 'PaxHeaders.0/lz', type: 120, data: paxRecord('size', '01') },
      { name: 'package/a.js', data: 'x' },
    ]);
    expect(await failureCode(packageFiles(leadingZeroSize, signal))).toBe('EINVAL');

    const zeroSize = tarGz([
      { name: 'PaxHeaders.0/z', type: 120, data: paxRecord('size', '0') },
      { name: 'package/empty.js', data: '' },
    ]);
    expect((await packageFiles(zeroSize, signal))['empty.js'].byteLength).toBe(0);

    // PAX size exceeding Number.MAX_SAFE_INTEGER fails with E2BIG.
    const hugeSize = tarGz([
      { name: 'PaxHeaders.0/huge', type: 120, data: paxRecord('size', '99999999999999999999') },
      { name: 'package/a.js', data: 'x' },
    ]);
    expect(await failureCode(packageFiles(hugeSize, signal))).toBe('E2BIG');

    // PAX size exceeding 4 GiB (32-bit wrap guard) fails cleanly with EINVAL (truncated), never looping.
    const wrapSize = tarGz([
      { name: 'PaxHeaders.0/wrap', type: 120, data: paxRecord('size', '4294967296') },
      { name: 'package/a.js', data: 'x' },
    ]);
    expect(await failureCode(packageFiles(wrapSize, signal))).toBe('EINVAL');

    // PAX record length near MAX_SAFE_INTEGER fails without float64 addition overflow.
    const hugeRecLen = tarGz([
      { name: 'PaxHeaders.0/reclen', type: 120, data: '9007199254740991 path=package/a.js\n' },
      { name: 'package/a.js', data: 'x' },
    ]);
    expect(await failureCode(packageFiles(hugeRecLen, signal))).toBe('EINVAL');

    // Combined PAX (120) + GNU long-name (76) precedence:
    // - PAX metadata without path preserves GNU long-name path.
    // - PAX path takes precedence over GNU long-name path.
    const gnuOnlyPath = `gnu/${'m'.repeat(110)}/kept.js`;
    const paxWinsPath = `pax/${'p'.repeat(110)}/winner.js`;
    const combinedTgz = tarGz([
      { name: 'PaxHeaders.0/mtime', type: 120, data: paxRecord('mtime', '1700000001') },
      { name: '././@LongLink', type: 76, data: `package/${gnuOnlyPath}\0` },
      { name: 'package/placeholder-1', data: 'from-gnu' },
      { name: '././@LongLink', type: 76, data: 'package/gnu-loser.js\0' },
      { name: 'PaxHeaders.0/path', type: 120, data: paxRecord('path', `package/${paxWinsPath}`) },
      { name: 'package/placeholder-2', data: 'from-pax' },
    ]);
    const combinedFiles = await packageFiles(combinedTgz, signal);
    expect(dec.decode(combinedFiles[gnuOnlyPath])).toBe('from-gnu');
    expect(dec.decode(combinedFiles[paxWinsPath])).toBe('from-pax');
    expect(combinedFiles['gnu-loser.js']).toBeUndefined();
  });
});
