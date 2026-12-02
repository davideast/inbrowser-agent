import { describe, expect, it } from 'vitest';
import { hash } from '../../src/crypto-hash';
import { KeyObject, createKeyGen, createSecretKey } from '../../src/crypto-keys';
import { createScrypt, scryptSync } from '../../src/crypto-scrypt';
import { Deserializer, deserialize } from '../../src/v8-serialize';

describe('Node v24.23.0 crypto.hash, generateKeySync, KeyObject, scrypt, and v8 polish', () => {
  it('supports base64url, case-insensitive encodings, empty-string utf8, and options object in crypto.hash', () => {
    expect(hash.length).toBe(3);
    expect(hash.name).toBe('hash');

    const expectedHex = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
    const expectedB64u = 'LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ';

    expect(hash('sha256', 'hello')).toBe(expectedHex);
    expect(hash('sha256', 'hello', undefined)).toBe(expectedHex);
    expect(hash('sha256', 'hello', 'HEX')).toBe(expectedHex);
    expect(hash('sha256', 'hello', 'base64url')).toBe(expectedB64u);
    expect(hash('sha256', 'hello', 'BASE64URL')).toBe(expectedB64u);
    expect(Buffer.isBuffer(hash('sha256', 'hello', 'BUFFER'))).toBe(true);
    expect(hash('sha256', 'hello', '')).toBe(hash('sha256', 'hello', 'utf8'));

    expect(hash('sha256', 'hello', {})).toBe(expectedHex);
    expect(hash('sha256', 'hello', { outputEncoding: undefined })).toBe(expectedHex);
    expect(hash('sha256', 'hello', { outputEncoding: null })).toBe(expectedHex);
    expect(hash('sha256', 'hello', { outputEncoding: 'base64url' })).toBe(expectedB64u);
    expect(Buffer.isBuffer(hash('sha256', 'hello', { outputEncoding: 'buffer' }))).toBe(true);
    expect(hash('sha256', 'hello', { outputEncoding: '' })).toBe(hash('sha256', 'hello', 'utf8'));
    expect(hash('sha256', 'hello', { outputEncoding: 'hex', outputLength: 32 })).toBe(expectedHex);

    expect(() => hash('sha256', 'hello', { outputLength: 16 })).toThrowError(
      'Output length 16 is invalid for sha256, which does not support XOF',
    );
    expect(() => hash('sha256', 'hello', { outputLength: -1 })).toThrowError(
      expect.objectContaining({ name: 'RangeError', code: 'ERR_OUT_OF_RANGE' }),
    );
    expect(() => hash('sha256', 'hello', { outputLength: 1.5 })).toThrowError(
      expect.objectContaining({ name: 'RangeError', code: 'ERR_OUT_OF_RANGE' }),
    );
    expect(() => hash('sha256', 'hello', { outputLength: '32' })).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => hash('sha256', 'hello', null)).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => hash('sha256', 'hello', [])).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => hash('sha256', 'hello', 'nope')).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() =>
      hash('sha256', 'hello', { outputEncoding: 'nope', outputLength: -1 }),
    ).toThrowError(expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' }));
    expect(() => hash('sha256', 'hello', { outputEncoding: 42 })).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => hash(123, 'hello')).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => hash('sha256', new ArrayBuffer(4))).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
  });

  it('generates symmetric hmac and aes keys synchronously via generateKeySync', () => {
    const { generateKeySync } = createKeyGen(
      () => () => {},
      (cb) => queueMicrotask(cb),
    );
    expect(generateKeySync.name).toBe('generateKeySync');
    expect(generateKeySync.length).toBe(2);

    const h8 = generateKeySync('hmac', { length: 8 });
    expect(h8.type).toBe('secret');
    expect(h8.symmetricKeySize).toBe(1);
    expect(generateKeySync('hmac', { length: 9 }).symmetricKeySize).toBe(1);
    expect(generateKeySync('hmac', { length: 256 }).symmetricKeySize).toBe(32);
    expect(generateKeySync('hmac', { length: 600000 }).symmetricKeySize).toBe(75000);

    expect(generateKeySync('aes', { length: 128 }).symmetricKeySize).toBe(16);
    expect(generateKeySync('aes', { length: 192 }).symmetricKeySize).toBe(24);
    expect(generateKeySync('aes', { length: 256 }).symmetricKeySize).toBe(32);

    expect(() => generateKeySync('hmac', { length: 7 })).toThrowError(
      expect.objectContaining({ name: 'RangeError', code: 'ERR_OUT_OF_RANGE' }),
    );
    expect(() => generateKeySync('hmac', { length: 2147483648 })).toThrowError(
      expect.objectContaining({ name: 'RangeError', code: 'ERR_OUT_OF_RANGE' }),
    );
    expect(() => generateKeySync('aes', { length: 64 })).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() => generateKeySync('des', { length: 64 })).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() => generateKeySync('des', null)).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => generateKeySync(123, { length: 128 })).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
  });

  it('exposes toCryptoKey directly on KeyObject.prototype without subclass shadowing', () => {
    const sk = createSecretKey(Buffer.alloc(16, 1));
    expect(Object.prototype.hasOwnProperty.call(KeyObject.prototype, 'toCryptoKey')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(sk), 'toCryptoKey')).toBe(
      false,
    );
    expect(KeyObject.prototype.toCryptoKey.length).toBe(3);

    expect(() =>
      KeyObject.prototype.toCryptoKey.call({}, { name: 'AES-GCM' }, true, ['encrypt']),
    ).toThrowError(expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_THIS' }));
    expect(() => KeyObject.prototype.toCryptoKey.call({}, 'nope', true, ['encrypt'])).toThrowError(
      expect.objectContaining({ name: 'NotSupportedError' }),
    );
  });

  it('throws ERR_INCOMPATIBLE_OPTION_PAIR for conflicting scrypt option aliases', () => {
    expect(() => scryptSync('p', 's', 16, { N: 64, cost: 64 })).toThrowError(
      expect.objectContaining({
        name: 'TypeError',
        code: 'ERR_INCOMPATIBLE_OPTION_PAIR',
        message: 'Option "N" cannot be used in combination with option "cost"',
      }),
    );
    expect(() => scryptSync('p', 's', 16, { r: 8, blockSize: 8 })).toThrowError(
      expect.objectContaining({
        name: 'TypeError',
        code: 'ERR_INCOMPATIBLE_OPTION_PAIR',
        message: 'Option "r" cannot be used in combination with option "blockSize"',
      }),
    );
    expect(() => scryptSync('p', 's', 16, { p: 1, parallelization: 1 })).toThrowError(
      expect.objectContaining({
        name: 'TypeError',
        code: 'ERR_INCOMPATIBLE_OPTION_PAIR',
        message: 'Option "p" cannot be used in combination with option "parallelization"',
      }),
    );
    expect(() => scryptSync('p', 's', 16, { N: 'x', cost: 64 })).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    const { scrypt } = createScrypt(
      () => () => {},
      (cb) => queueMicrotask(cb),
    );
    expect(() => scrypt('p', 's', 16, { N: 64, cost: 64 }, () => {})).toThrowError(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INCOMPATIBLE_OPTION_PAIR' }),
    );
  });

  it('matches Node 24 odd-byteLength alignment in v8 Deserializer and DefaultDeserializer', () => {
    const u16Bare = new Deserializer(Buffer.from('ff0f42030102035657000300', 'hex'));
    u16Bare.readHeader();
    expect(() => u16Bare.readValue()).toThrow('Unable to deserialize cloned data.');

    const f16Bare = new Deserializer(Buffer.from('ff0f42030102035668000300', 'hex'));
    f16Bare.readHeader();
    expect(() => f16Bare.readValue()).toThrow('Unable to deserialize cloned data.');

    const f16Misaligned = new Deserializer(Buffer.from('ff0f4204010203045668010200', 'hex'));
    f16Misaligned.readHeader();
    expect(() => f16Misaligned.readValue()).toThrow('Unable to deserialize cloned data.');

    const hostU16 = deserialize(Buffer.from('ff0f5c0303000102', 'hex')) as Int16Array;
    expect(Array.from(hostU16)).toEqual([256]);
    if (typeof (globalThis as { Float16Array?: unknown }).Float16Array === 'function') {
      const hostF16 = deserialize(Buffer.from('ff0f5c0d03003eff', 'hex')) as ArrayLike<number>;
      expect(Array.from(hostF16)).toEqual([1.5]);
      const hostF16Empty = deserialize(Buffer.from('ff0f5c0d01ff', 'hex')) as ArrayLike<number>;
      expect(Array.from(hostF16Empty)).toEqual([]);
    }
  });
});
