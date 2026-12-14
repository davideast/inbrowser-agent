import type { Buffer as NodeBuffer } from 'buffer';
import { createRequire } from 'node:module';
import { inspect as nodeInspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  getAnyArrayBufferByteLength,
  isAnyArrayBuffer,
  isArrayBuffer,
  isAscii,
  isSharedArrayBuffer,
  isUtf8,
  viewAsUint8,
} from '../../src/buffer-checks';
import { patchBufferConstructor, stringLength } from '../../src/buffer-encoding';
import { resolveObjectURL, setInspectMaxBytes, transcode } from '../../src/buffer-extras';
import { createBufferBuiltin } from '../../src/builtins/buffer';
import { internalBinding } from '../../src/node-internal/internal-binding';
import { stringDecoderBinding } from '../../src/node-internal/string_decoder-binding';

const require = createRequire(import.meta.url);
const bufferPkg = require('buffer/') as { Buffer: typeof NodeBuffer };
const Buf = patchBufferConstructor(bufferPkg.Buffer);

describe('buffer encoding and v24 parity regressions', () => {
  it('stops hex decoding at the first malformed pair instead of loosely parsing digits', () => {
    expect(Buf.from('0z', 'hex').toString('hex')).toBe('');
    expect(Buf.from('f ', 'hex').toString('hex')).toBe('');
    expect(Buf.from('-1', 'hex').toString('hex')).toBe('');
    expect(Buf.from('0zff', 'hex').toString('hex')).toBe('');
    expect(Buf.from('ab0zff', 'hex').toString('hex')).toBe('ab');
    expect(Buf.from('abc', 'hex').toString('hex')).toBe('ab');
    expect(Buf.from('ab\u0161c', 'hex').toString('hex')).toBe('abac');

    const target = Buf.alloc(4, 0xaa);
    expect(target.write('cd0zff', 0, 'hex')).toBe(1);
    expect(target.toString('hex')).toBe('cdaaaaaa');
    expect(Buf.byteLength('0zff', 'hex')).toBe(2);
  });

  it('preserves leading and mid-stream U+FEFF across toString, transcode, and string_decoder', () => {
    const u8Bom = Buf.from([0xef, 0xbb, 0xbf, 0x61]);
    expect(u8Bom.toString('utf8')).toBe('\ufeffa');
    expect(u8Bom.toString()).toBe('\ufeffa');
    expect(stringLength(u8Bom)).toBe(2);

    const u16Bom = Uint8Array.of(0xff, 0xfe, 0x61, 0x00);
    expect(Buffer.from(transcode(u8Bom, 'utf8', 'utf8')).toString('hex')).toBe('efbbbf61');
    expect(Buffer.from(transcode(u8Bom, 'utf8', 'utf16le')).toString('hex')).toBe('fffe6100');
    expect(Buffer.from(transcode(u16Bom, 'utf16le', 'utf8')).toString('hex')).toBe('efbbbf61');
    expect(Buffer.from(transcode(u16Bom, 'utf16le', 'utf16le')).toString('hex')).toBe('fffe6100');

    // ICU FROM_U drops default-ignorable code points when mapping to ascii/latin1.
    expect(Buffer.from(transcode(u8Bom, 'utf8', 'ascii')).toString('hex')).toBe('61');
    expect(Buffer.from(transcode(u16Bom, 'utf16le', 'latin1')).toString('hex')).toBe('61');
    const midBom = Uint8Array.of(0x61, 0xef, 0xbb, 0xbf, 0x62);
    expect(Buffer.from(transcode(midBom, 'utf8', 'ascii')).toString('hex')).toBe('6162');

    const state = new Uint8Array(stringDecoderBinding.kSize);
    state[stringDecoderBinding.kEncodingField] = 1; // utf8
    const out1 = stringDecoderBinding.decode(state, Uint8Array.of(0xef, 0xbb));
    const out2 = stringDecoderBinding.decode(state, Uint8Array.of(0xbf, 0xef, 0xbb, 0xbf, 0x61));
    expect(out1).toBe('');
    expect(out2).toBe('\ufeff\ufeffa');
    expect(stringDecoderBinding.flush(state)).toBe('');
  });

  it('handles SharedArrayBuffer and odd-byte utf16le transcode plus detached/SAB isUtf8/isAscii', () => {
    const sab = new SharedArrayBuffer(5);
    new Uint8Array(sab).set([0x68, 0x65, 0x6c, 0x6c, 0x6f]);
    const sabView = new Uint8Array(sab);

    expect(isUtf8(sab)).toBe(true);
    expect(isUtf8(sabView)).toBe(true);
    expect(isAscii(sab)).toBe(true);
    expect(Buffer.from(transcode(sabView, 'utf8', 'utf16le')).toString('utf16le')).toBe('hello');
    expect(Buffer.from(transcode(sabView, 'utf8', 'latin1')).toString('latin1')).toBe('hello');
    expect(Buf.byteLength(sab)).toBe(5);
    expect(Buf.from(sab).toString('utf8')).toBe('hello');

    const detached = new ArrayBuffer(2);
    const detachedView = new Uint8Array(detached);
    detachedView[0] = 0xff;
    structuredClone(detached, { transfer: [detached] });
    expect(isUtf8(detached)).toBe(true);
    expect(isUtf8(detachedView)).toBe(true);
    expect(isAscii(detached)).toBe(true);
    expect(stringLength(detached)).toBe(0);

    expect(() => transcode(Uint8Array.of(0x62), 'utf16le', 'utf8')).toThrowError(
      expect.objectContaining({ code: 'U_INVALID_CHAR_FOUND', errno: 10 }),
    );
    expect(Buffer.from(transcode(Uint8Array.of(0x62), 'utf16le', 'utf16le')).toString('hex')).toBe(
      'fdff',
    );
    expect(
      Buffer.from(transcode(Uint8Array.of(0x61, 0x00, 0x62), 'utf16le', 'utf16le')).toString('hex'),
    ).toBe('6100fdff');
    expect(Buffer.from(transcode(Uint8Array.of(0x62), 'utf16le', 'ascii')).toString('hex')).toBe(
      '',
    );
    expect(
      Buffer.from(transcode(Uint8Array.of(0x00, 0xd8), 'utf16le', 'ascii')).toString('hex'),
    ).toBe('3f');
  });

  it('supports base64url end-to-end, live INSPECT_MAX_BYTES, coerced resolveObjectURL, and byte compare', () => {
    expect(Buf.isEncoding('base64url')).toBe(true);
    expect(Buf.isEncoding('BASE64URL')).toBe(true);
    expect(Buf.byteLength('abc', 'base64url')).toBe(2);
    expect(Buf.from('_-8', 'base64url').toString('hex')).toBe('ffef');
    expect(Buf.from([0xff, 0xef]).toString('BASE64URL' as BufferEncoding)).toBe('_-8');

    const dst = Buf.alloc(4);
    expect(dst.write('_-8', 1, 'base64url')).toBe(2);
    expect(dst.toString('hex')).toBe('00ffef00');
    expect(dst.indexOf('_-8', 'base64url')).toBe(1);
    expect(Buf.alloc(4, '_-8', 'base64url').toString('hex')).toBe('ffefffef');

    const builtin = createBufferBuiltin();
    builtin.INSPECT_MAX_BYTES = 2;
    try {
      const inspectFn = Reflect.get(Buf.prototype, Symbol.for('nodejs.util.inspect.custom')) as (
        this: Uint8Array,
      ) => string;
      expect(inspectFn.call(Buf.from('1234'))).toBe('<Buffer 31 32 ... 2 more bytes>');
      expect(inspectFn.call(Buf.from('123'))).toBe('<Buffer 31 32 ... 1 more byte>');
      // Large buffer inspect with ctx must not enumerate millions of index properties.
      const big = Buf.alloc(2_000_000);
      const sym = Symbol('tag');
      Reflect.set(big, sym, 42);
      const t0 = performance.now();
      const bigOut = Reflect.apply(inspectFn, big, [
        2,
        { showHidden: false, depth: 2 },
        nodeInspect,
      ]);
      expect(performance.now() - t0).toBeLessThan(500);
      expect(bigOut).toContain('... 1999998 more bytes');
      expect(bigOut).toContain('Symbol(tag)');
      expect(bigOut).toContain(': 42');
    } finally {
      setInspectMaxBytes(50);
    }

    // Legacy Buffer() deprecation probe must not leave an own undefined prepareStackTrace.
    const prevDesc = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
    Reflect.deleteProperty(Error, 'prepareStackTrace');
    try {
      expect(Reflect.construct(Buf, [2]).length).toBe(2);
      expect(Object.hasOwn(Error, 'prepareStackTrace')).toBe(false);
    } finally {
      if (prevDesc) Object.defineProperty(Error, 'prepareStackTrace', prevDesc);
    }

    const blob = new Blob(['ok'], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    try {
      const wrapper = { toString: () => url } as unknown as string;
      expect(resolveObjectURL(wrapper)?.size).toBe(2);
      expect(() => resolveObjectURL(Symbol('x') as unknown as string)).toThrow(TypeError);
    } finally {
      URL.revokeObjectURL(url);
    }

    const binding = internalBinding('buffer') as {
      compare: (a: ArrayBufferView, b: ArrayBufferView) => number;
    };
    expect(binding.compare(new Uint32Array(10), new Uint32Array(10))).toBe(0);
    expect(binding.compare(new Uint16Array([1, 2]), new Uint16Array([1, 3]))).toBe(-1);
  });

  it('keeps ArrayBuffer/SharedArrayBuffer brand checks exact across spoofed and swapped prototypes', () => {
    const ab = new ArrayBuffer(4);
    const sab = new SharedArrayBuffer(8);
    expect(isArrayBuffer(ab)).toBe(true);
    expect(isSharedArrayBuffer(ab)).toBe(false);
    expect(isAnyArrayBuffer(ab)).toBe(true);
    expect(getAnyArrayBufferByteLength(ab)).toBe(4);

    expect(isArrayBuffer(sab)).toBe(false);
    expect(isSharedArrayBuffer(sab)).toBe(true);
    expect(isAnyArrayBuffer(sab)).toBe(true);
    expect(getAnyArrayBufferByteLength(sab)).toBe(8);

    // Views, arrays, spoofed prototypes, and revoked/throwing proxies are rejected.
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const throwingProto = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('boom');
        },
      },
    );
    for (const bad of [
      new Uint8Array(4),
      new DataView(ab),
      [1, 2, 3],
      Object.create(ArrayBuffer.prototype),
      Object.create(SharedArrayBuffer.prototype),
      revoked.proxy,
      throwingProto,
      null,
      'x',
    ]) {
      expect(isArrayBuffer(bad)).toBe(false);
      expect(isSharedArrayBuffer(bad)).toBe(false);
      expect(isAnyArrayBuffer(bad)).toBe(false);
    }

    // Re-prototyped real buffers still match their intrinsic slot.
    const nullProtoAb = Object.setPrototypeOf(new ArrayBuffer(3), null) as ArrayBuffer;
    const swappedAb = Object.setPrototypeOf(
      new ArrayBuffer(5),
      SharedArrayBuffer.prototype,
    ) as ArrayBuffer;
    const swappedSab = Object.setPrototypeOf(
      new SharedArrayBuffer(6),
      ArrayBuffer.prototype,
    ) as SharedArrayBuffer;
    expect(isArrayBuffer(nullProtoAb)).toBe(true);
    expect(isArrayBuffer(swappedAb)).toBe(true);
    expect(isSharedArrayBuffer(swappedAb)).toBe(false);
    expect(isAnyArrayBuffer(swappedAb)).toBe(true);
    expect(getAnyArrayBufferByteLength(swappedAb)).toBe(5);
    expect(isSharedArrayBuffer(swappedSab)).toBe(true);
    expect(isArrayBuffer(swappedSab)).toBe(false);
    expect(isAnyArrayBuffer(swappedSab)).toBe(true);
    expect(getAnyArrayBufferByteLength(swappedSab)).toBe(6);

    const dv = new DataView(new Uint8Array([9, 8, 7, 6]).buffer, 1, 2);
    expect(Array.from(viewAsUint8(dv))).toEqual([8, 7]);
  });
});
