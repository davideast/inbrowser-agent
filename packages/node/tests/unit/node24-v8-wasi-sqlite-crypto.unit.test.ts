import { describe, expect, it } from 'vitest';
import { resolveDigest } from '../../src/crypto-args';
import { createHash, hash } from '../../src/crypto-hash';
import { Deserializer, Serializer, deserialize, serialize } from '../../src/v8-serialize';
import { type WasiHostDeps, createWasiClass } from '../../src/wasi';

const Float16Ctor = (
  globalThis as unknown as {
    Float16Array?: new (
      input: number[] | ArrayBuffer,
      offset?: number,
      len?: number,
    ) => Float32Array;
  }
).Float16Array;

describe('Node v24.23.0 runtime defect fixes (v8, wasi, crypto)', () => {
  it('serializes and deserializes Float16Array matching V8 13.6 wire format', () => {
    if (typeof Float16Ctor !== 'function') return;
    const arr = new Float16Ctor([1.5, -2.25, 0]);
    const wire = serialize(arr);
    // Exact bytes captured from pinned Node v24.23.0 v8.serialize(new Float16Array([1.5, -2.25, 0])).
    expect(Buffer.from(wire).toString('hex')).toBe('ff0f5c0d06003e80c00000');
    const back = deserialize(wire) as Float32Array;
    expect(back).toBeInstanceOf(Float16Ctor);
    expect(Array.from(back)).toEqual([1.5, -2.25, 0]);

    // Base Serializer / Deserializer ArrayBufferView sub-tag 0x68 ('h').
    const s = new Serializer();
    s.writeHeader();
    s.writeValue(new Float16Ctor([1.5]));
    const bareWire = s.releaseBuffer();
    expect(Buffer.from(bareWire).toString('hex')).toBe('ff0f4202003e5668000200');
    const d = new Deserializer(bareWire);
    d.readHeader();
    const bareBack = d.readValue() as Float32Array;
    expect(bareBack).toBeInstanceOf(Float16Ctor);
    expect(Array.from(bareBack)).toEqual([1.5]);

    // Subarray with non-zero byteOffset (unaligned buffer copy path covered by offset=2).
    const ab = new ArrayBuffer(10);
    const sub = new Float16Ctor(ab, 2, 2);
    sub[0] = 1.5;
    sub[1] = -2.25;
    const subWire = serialize(sub);
    expect(Buffer.from(subWire).toString('hex')).toBe('ff0f5c0d04003e80c0');
    const subBack = deserialize(subWire) as Float32Array;
    expect(Array.from(subBack)).toEqual([1.5, -2.25]);
  });

  it('implements WASI.prototype.finalizeBindings with exact validation and memory override', () => {
    const WASI = createWasiClass({
      fs: {} as WasiHostDeps['fs'],
      sys: {} as WasiHostDeps['sys'],
      cwd: () => '/work',
      hrtimeNs: () => 0n,
      exit: (code: number) => {
        throw new Error(`exit ${code}`);
      },
    });
    expect(WASI.prototype.finalizeBindings.length).toBe(1);

    const wasmMem = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x0a,
      0x01, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
    ]);
    const inst = new WebAssembly.Instance(new WebAssembly.Module(wasmMem));
    const wasi = new WASI({ version: 'preview1' });
    // Validation errors before binding do not consume the started flag.
    expect(() => wasi.finalizeBindings(null)).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => wasi.finalizeBindings({})).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(wasi.finalizeBindings(inst)).toBeUndefined();
    expect(() => wasi.finalizeBindings(inst)).toThrowError(
      expect.objectContaining({ code: 'ERR_WASI_ALREADY_STARTED' }),
    );
    expect(() => wasi.start(inst)).toThrowError(
      expect.objectContaining({ code: 'ERR_WASI_ALREADY_STARTED' }),
    );
    expect(() => wasi.initialize(inst)).toThrowError(
      expect.objectContaining({ code: 'ERR_WASI_ALREADY_STARTED' }),
    );

    const wasmNoMem = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const instNoMem = new WebAssembly.Instance(new WebAssembly.Module(wasmNoMem));
    const wasi2 = new WASI({ version: 'preview1' });
    expect(() => wasi2.finalizeBindings(instNoMem)).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    const customMem = new WebAssembly.Memory({ initial: 1 });
    expect(wasi2.finalizeBindings(instNoMem, { memory: customMem })).toBeUndefined();
  });

  it('resolves OpenSSL SHA-1 and SHA-2 aliases in resolveDigest, createHash, and crypto.hash', () => {
    const sha256Hello = hash('sha256', 'hello', 'hex');
    for (const alias of ['SHA-256', 'sha2-256', 'RSA-SHA256', 'sha256WithRSAEncryption']) {
      expect(resolveDigest(alias).name).toBe('sha256');
      expect(hash(alias, 'hello', 'hex')).toBe(sha256Hello);
      expect(
        (createHash(alias) as { update(s: string): { digest(e: string): string } })
          .update('hello')
          .digest('hex'),
      ).toBe(sha256Hello);
    }
    expect(hash('SHA-1', 'hello', 'hex')).toBe(hash('sha1', 'hello', 'hex'));
    expect(hash('ssl3-sha1', 'hello', 'hex')).toBe(hash('sha1', 'hello', 'hex'));
    expect(hash('rsa-sha512', 'hello', 'hex')).toBe(hash('sha512', 'hello', 'hex'));
    expect(hash('sha-384', 'hello', 'hex')).toBe(hash('sha384', 'hello', 'hex'));
    expect(hash('sha2-224', 'hello', 'hex')).toBe(hash('sha224', 'hello', 'hex'));

    expect(hash('md5', 'hello', 'hex')).toBe('5d41402abc4b2a76b9719d911017c592');

    // Truly unsupported OpenSSL digests still fail explicitly with ENOSYS.
    expect(() => hash('ripemd160', 'hello', 'hex')).toThrowError(
      expect.objectContaining({ code: 'ENOSYS' }),
    );
    // Unknown digest names fail with Node's "Digest method ... is not supported" message.
    expect(() => hash('bogus-digest', 'hello', 'hex')).toThrowError(
      'Digest method bogus-digest is not supported',
    );
  });
});
