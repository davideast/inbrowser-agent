import { afterEach, describe, expect, it, vi } from 'vitest';

const OrigModule = WebAssembly.Module;
const OrigInstance = WebAssembly.Instance;

afterEach(() => {
  vi.restoreAllMocks();
  WebAssembly.Module = OrigModule;
  WebAssembly.Instance = OrigInstance;
});

function expectCode(fn: () => unknown, ctor: ErrorConstructor, code: string) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ctor);
  expect((caught as { code?: string }).code).toBe(code);
}

describe('crypto-compare timingSafeEqual', () => {
  it('compiles the minimal WASM verifier lazily once and zeroes scratch after every call', async () => {
    vi.resetModules();
    let moduleCalls = 0;
    let instanceCalls = 0;
    let moduleByteLength = 0;
    let capturedMemory: WebAssembly.Memory | undefined;

    const TrackedModule = function TrackedModule(bytes: BufferSource) {
      moduleCalls++;
      moduleByteLength = bytes instanceof ArrayBuffer ? bytes.byteLength : bytes.byteLength;
      return new OrigModule(bytes);
    } as unknown as typeof WebAssembly.Module;

    const TrackedInstance = function TrackedInstance(
      mod: WebAssembly.Module,
      imports?: WebAssembly.Imports,
    ) {
      instanceCalls++;
      const inst = new OrigInstance(mod, imports);
      capturedMemory = inst.exports.m as WebAssembly.Memory;
      return inst;
    } as unknown as typeof WebAssembly.Instance;

    WebAssembly.Module = TrackedModule;
    WebAssembly.Instance = TrackedInstance;

    const { timingSafeEqual } = await import('../../src/crypto-compare');

    // No compilation on module import.
    expect(moduleCalls).toBe(0);
    expect(instanceCalls).toBe(0);

    // Validation errors do not trigger compilation.
    expectCode(() => timingSafeEqual('abc', 'abc'), TypeError, 'ERR_INVALID_ARG_TYPE');
    expectCode(
      () => timingSafeEqual(new Uint8Array(3), new Uint8Array(4)),
      RangeError,
      'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH',
    );
    expect(moduleCalls).toBe(0);

    // Guest tampering with globalThis.WebAssembly after load does not hijack calls.
    WebAssembly.Module = (() => {
      throw new Error('tampered');
    }) as unknown as typeof WebAssembly.Module;
    WebAssembly.Instance = (() => {
      throw new Error('tampered');
    }) as unknown as typeof WebAssembly.Instance;

    // First valid call compiles and instantiates once.
    const a = new Uint8Array(64).fill(0xa5);
    const b = new Uint8Array(64).fill(0xa5);
    expect(timingSafeEqual(a, b)).toBe(true);
    expect(moduleCalls).toBe(1);
    expect(instanceCalls).toBe(1);
    expect(moduleByteLength).toBeLessThanOrEqual(128);
    expect(capturedMemory).toBeDefined();

    const scratch = new Uint8Array((capturedMemory as WebAssembly.Memory).buffer, 0, 64);
    expect(scratch.every((byte) => byte === 0)).toBe(true);

    // Subsequent calls reuse the compiled instance and zero scratch on mismatch & short tail.
    b[63] ^= 0x01;
    expect(timingSafeEqual(a, b)).toBe(false);
    expect(scratch.every((byte) => byte === 0)).toBe(true);

    expect(
      timingSafeEqual(new Uint8Array([0xff, 0xee, 0xdd]), new Uint8Array([0xff, 0xee, 0xdd])),
    ).toBe(true);
    expect(scratch.every((byte) => byte === 0)).toBe(true);
    expect(moduleCalls).toBe(1);
    expect(instanceCalls).toBe(1);
  });

  it('detects every single-bit difference across all 256 bits of a 32-byte block', async () => {
    const { timingSafeEqual } = await import('../../src/crypto-compare');
    for (const fill of [0x00, 0xff]) {
      const base = new Uint8Array(32).fill(fill);
      const copy = new Uint8Array(32).fill(fill);
      expect(timingSafeEqual(base, copy)).toBe(true);

      for (let byteIndex = 0; byteIndex < 32; byteIndex++) {
        for (let bit = 0; bit < 8; bit++) {
          const flipped = new Uint8Array(base);
          flipped[byteIndex] ^= 1 << bit;
          expect(timingSafeEqual(base, flipped)).toBe(false);
          expect(timingSafeEqual(flipped, base)).toBe(false);
        }
      }
    }
  });

  it('handles empty, short-tail, aligned, and multi-block lengths without stale tail bleed', async () => {
    const { timingSafeEqual } = await import('../../src/crypto-compare');
    const lengths = [
      0, 1, 2, 7, 8, 15, 16, 24, 31, 32, 33, 47, 48, 63, 64, 65, 95, 96, 127, 128, 129, 1024, 4097,
    ];

    // Seed comparison with non-zero bytes before running shorter lengths.
    const full = new Uint8Array(64).fill(0x5c);
    expect(timingSafeEqual(full, new Uint8Array(64).fill(0x5c))).toBe(true);

    for (const length of lengths) {
      const left = new Uint8Array(length);
      for (let i = 0; i < length; i++) left[i] = (i * 37 + 11) & 0xff;
      const right = new Uint8Array(left);
      expect(timingSafeEqual(left, right)).toBe(true);

      if (length === 0) continue;
      const positions = new Set([
        0,
        length - 1,
        Math.floor(length / 2),
        ...(length > 31 ? [31] : []),
        ...(length > 32 ? [32] : []),
        ...(length > 63 ? [63] : []),
        ...(length > 64 ? [64] : []),
      ]);
      for (const pos of positions) {
        right[pos] ^= 0x80;
        expect(timingSafeEqual(left, right)).toBe(false);
        right[pos] ^= 0x80;
      }
    }
  });

  it('accepts Buffer, TypedArrays, DataView, ArrayBuffer, SharedArrayBuffer, and offset views', async () => {
    const { timingSafeEqual } = await import('../../src/crypto-compare');

    const backing = new Uint8Array(80);
    for (let i = 0; i < backing.length; i++) backing[i] = i;

    const sliceA = backing.subarray(3, 40);
    const sliceB = new Uint8Array(sliceA);
    expect(timingSafeEqual(sliceA, sliceB)).toBe(true);
    expect(timingSafeEqual(Buffer.from(sliceA), sliceB)).toBe(true);
    expect(timingSafeEqual(new DataView(backing.buffer, 3, 37), sliceB)).toBe(true);

    const ab1 = sliceB.buffer.slice(0);
    const ab2 = sliceB.buffer.slice(0);
    expect(timingSafeEqual(ab1, ab2)).toBe(true);

    const sab1 = new SharedArrayBuffer(37);
    const sab2 = new SharedArrayBuffer(37);
    new Uint8Array(sab1).set(sliceB);
    new Uint8Array(sab2).set(sliceB);
    expect(timingSafeEqual(sab1, sab2)).toBe(true);
    new Uint8Array(sab2)[36] ^= 1;
    expect(timingSafeEqual(sab1, sab2)).toBe(false);

    // Mixed view types with identical byte length and content.
    const u16 = new Uint16Array([0x0102, 0x0304]);
    const u8 = new Uint8Array(u16.buffer.slice(0));
    expect(timingSafeEqual(u16, u8)).toBe(true);
    expect(timingSafeEqual(new Int8Array(u8.buffer), new Uint32Array(u8.buffer))).toBe(true);
    expect(timingSafeEqual(new Float64Array([1.5, -2.25]), new Float64Array([1.5, -2.25]))).toBe(
      true,
    );
    expect(timingSafeEqual(new BigUint64Array([1n, 2n]), new BigUint64Array([1n, 2n]))).toBe(true);
  });

  it('throws exact Node error codes for invalid types, mismatched lengths, and E2BIG', async () => {
    const { timingSafeEqual } = await import('../../src/crypto-compare');
    const valid = new Uint8Array(4);

    for (const bad of [null, undefined, 'abcd', 123, {}, [1, 2, 3, 4], true]) {
      expectCode(() => timingSafeEqual(bad, valid), TypeError, 'ERR_INVALID_ARG_TYPE');
      expectCode(() => timingSafeEqual(valid, bad), TypeError, 'ERR_INVALID_ARG_TYPE');
    }

    expectCode(
      () => timingSafeEqual(new Uint8Array(0), new Uint8Array(1)),
      RangeError,
      'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH',
    );
    expectCode(
      () => timingSafeEqual(new Uint8Array(32), new Uint8Array(33)),
      RangeError,
      'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH',
    );

    const tooLarge = new Uint8Array(32 * 1024 * 1024 + 1);
    expectCode(() => timingSafeEqual(tooLarge, tooLarge), Error, 'E2BIG');
  });
});
