import { Buffer } from 'buffer';
import * as nodeCrypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createCryptoBuiltin } from '../../src/builtins/crypto';

const makeCrypto = () =>
  createCryptoBuiltin({
    retain: () => () => {},
    setImmediate: (cb) => queueMicrotask(cb),
    schedule: (cb) => queueMicrotask(cb),
  });

describe('SubtleCrypto supports, getPublicKey, raw aliases, and illegal constructors', () => {
  it('reports honest algorithm support and enforces overloads', () => {
    makeCrypto();
    const supports = Reflect.get(SubtleCrypto, 'supports') as (...a: unknown[]) => boolean;
    expect(typeof supports).toBe('function');
    expect(supports('digest', 'sha-256')).toBe(true);
    expect(supports('digest', '\u017fha-256')).toBe(false);
    expect(supports('generateKey', { name: 'AES-GCM', length: 256 })).toBe(true);
    expect(supports('generateKey', { name: 'AES-GCM', length: 192 })).toBe(false);
    expect(supports('generateKey', 'ML-KEM-768')).toBe(false);
    expect(() => supports('digest')).toThrow(expect.objectContaining({ code: 'ERR_MISSING_ARGS' }));
    expect(() => supports('digest', 'SHA-256', 2 ** 32)).toThrow(
      expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }),
    );
    expect(() => Reflect.construct(CryptoKey, [])).toThrow(
      expect.objectContaining({ code: 'ERR_ILLEGAL_CONSTRUCTOR' }),
    );
  });

  it('derives public keys via getPublicKey and enforces raw-secret/raw-public pairing', async () => {
    makeCrypto();
    const subtle = globalThis.crypto.subtle;
    const gpk = Reflect.get(subtle, 'getPublicKey') as (
      this: SubtleCrypto,
      k: CryptoKey,
      u: KeyUsage[],
    ) => Promise<CryptoKey>;

    const pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const derived = await gpk.call(subtle, pair.privateKey, ['verify']);
    expect(derived.type).toBe('public');
    const a = new Uint8Array(await subtle.exportKey('raw-public' as 'raw', derived));
    const b = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
    expect(a).toEqual(b);

    await expect(gpk.call(subtle, pair.publicKey, ['verify'])).rejects.toThrow(/private key/);
    await expect(
      subtle.importKey('raw-secret' as 'raw', a, { name: 'ECDSA', namedCurve: 'P-256' }, true, [
        'verify',
      ]),
    ).rejects.toThrow(/raw-secret/);

    const hkdf = await subtle.importKey('raw-secret' as 'raw', new Uint8Array(8), 'HKDF', false, [
      'deriveBits',
    ]);
    expect(hkdf.algorithm.name).toBe('HKDF');
  });

  it('round-trips explicit standard-curve EC params with node and rejects tampered params', () => {
    const c = makeCrypto();
    for (const curve of ['P-256', 'secp256k1'] as const) {
      const kp = c.generateKeyPairSync('ec', { namedCurve: curve, paramEncoding: 'explicit' }) as {
        publicKey: {
          export(o: unknown): Buffer | Record<string, string>;
          equals(x: unknown): boolean;
        };
        privateKey: {
          export(o: unknown): Buffer;
          toCryptoKey(a: unknown, e: boolean, u: string[]): CryptoKey;
        };
      };
      const spki = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      expect(spki.byteLength).toBeGreaterThan(300);
      const npk = nodeCrypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
      expect(Buffer.from(npk.export({ type: 'spki', format: 'der' })).equals(spki)).toBe(true);
      const re = c.createPublicKey({ key: spki, format: 'der', type: 'spki' });
      expect(re.equals(kp.publicKey)).toBe(true);
      if (curve === 'P-256') {
        const bad = Buffer.from(spki);
        bad[108] ^= 0x01; // flip b coefficient
        expect(() => c.createPublicKey({ key: bad, format: 'der', type: 'spki' })).toThrow();
      }
    }
  });
});
