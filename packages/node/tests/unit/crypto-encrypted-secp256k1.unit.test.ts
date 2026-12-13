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

interface KeyObj {
  export(opts?: unknown): Buffer | string | Record<string, string>;
  equals(other: unknown): boolean;
  asymmetricKeyDetails: Record<string, unknown>;
}

describe('encrypted private keys, secp256k1, and webcrypto brand/usages parity', () => {
  it('round-trips encrypted pkcs8 PEM/DER and legacy sec1 PEM with node:crypto', () => {
    const c = makeCrypto();
    const { publicKey, privateKey } = c.generateKeyPairSync('ec', { namedCurve: 'P-256' }) as {
      publicKey: KeyObj;
      privateKey: KeyObj;
    };
    const msg = Buffer.from('payload');
    for (const [type, cipher, passphrase] of [
      ['pkcs8', 'aes-256-cbc', 'hunter2'],
      ['pkcs8', '2.16.840.1.101.3.4.1.42', Buffer.from([0x61, 0x00, 0x62])],
      ['pkcs8', 'aes-128-ecb', ''],
      ['sec1', 'aes-128-cbc', 'secret'],
    ] as const) {
      const pem = privateKey.export({ type, format: 'pem', cipher, passphrase }) as string;
      const nodePriv = nodeCrypto.createPrivateKey({ key: pem, passphrase });
      const sig = nodeCrypto.sign('sha256', msg, nodePriv);
      expect(c.verify('sha256', msg, { key: pem, passphrase }, sig)).toBe(true);
      expect(c.createPublicKey({ key: pem, passphrase }).equals(publicKey)).toBe(true);
    }

    // node -> ours (DER and PEM), plus missing/wrong passphrase errors and iteration bound.
    const nodePem = nodeCrypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-192-cbc', passphrase: 'pw' });
    expect(c.createPrivateKey({ key: nodePem, passphrase: 'pw' }).asymmetricKeyType).toBe(
      'ed25519',
    );
    expect(() => c.createPrivateKey(nodePem)).toThrow(
      expect.objectContaining({ code: 'ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED' }),
    );
    expect(() => c.createPrivateKey({ key: nodePem, passphrase: 'wrong' })).toThrow(
      /bad decrypt|unsupported/,
    );

    const der = privateKey.export({
      type: 'pkcs8',
      format: 'der',
      cipher: 'aes-128-cbc',
      passphrase: 'pw',
    }) as Buffer;
    expect(() => c.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).toThrow(
      expect.objectContaining({ code: 'ERR_MISSING_PASSPHRASE' }),
    );
    // Reject out-of-bounds iteration counts from untrusted DER (inflate 0x0800 -> 0x7fffffff).
    const needle = Buffer.from('02020800300c0608', 'hex');
    const marker = der.indexOf(needle);
    expect(marker).toBeGreaterThan(0);
    const bigIter = Buffer.concat([
      der.subarray(0, marker),
      Buffer.from('02047fffffff', 'hex'),
      der.subarray(marker + 4),
    ]);
    // Adjust enclosing short-form and outer long-form lengths by +2.
    expect(bigIter[1]).toBe(0x81);
    bigIter[2] += 2;
    for (const off of [4, 17, 19, 32]) bigIter[off] += 2;
    expect(() =>
      c.createPrivateKey({ key: bigIter, format: 'der', type: 'pkcs8', passphrase: 'pw' }),
    ).toThrow(expect.objectContaining({ code: 'ERR_OSSL_UNSUPPORTED' }));
    expect(() =>
      privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-128-ctr', passphrase: 'pw' }),
    ).toThrow(expect.objectContaining({ code: 'ERR_OSSL_ASN1_CIPHER_HAS_NO_OBJECT_IDENTIFIER' }));
    expect(() =>
      privateKey.export({ type: 'sec1', format: 'pem', cipher: 'aes-128-ecb', passphrase: 'pw' }),
    ).toThrow(expect.objectContaining({ code: 'ERR_OSSL_PEM_UNSUPPORTED_CIPHER' }));
    expect(() =>
      privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'nope', passphrase: 'pw' }),
    ).toThrow(expect.objectContaining({ code: 'ERR_CRYPTO_UNKNOWN_CIPHER' }));
    expect(() => privateKey.export({ type: 'pkcs8', format: 'pem', passphrase: 'pw' })).toThrow(
      /required when a passphrase is specified/,
    );
  });

  it('supports secp256k1 keygen/JWK/PEM/sign/verify/diffieHellman and async sign fallback', async () => {
    const c = makeCrypto();
    const a = c.generateKeyPairSync('ec', { namedCurve: 'secp256k1' }) as {
      publicKey: KeyObj;
      privateKey: KeyObj;
    };
    const b = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    expect(a.publicKey.asymmetricKeyDetails).toEqual({ namedCurve: 'secp256k1' });
    const jwk = a.privateKey.export({ format: 'jwk' }) as Record<string, string>;
    expect(jwk.crv).toBe('secp256k1');
    expect(c.createPrivateKey({ key: jwk, format: 'jwk' }).equals(a.privateKey)).toBe(true);

    const msg = Buffer.from('secp256k1-msg');
    const sig = c.sign('sha256', msg, a.privateKey) as Buffer;
    const pubPem = a.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    expect(nodeCrypto.verify('sha256', msg, pubPem, sig)).toBe(true);

    const asyncSig = await new Promise<Buffer>((resolve, reject) => {
      c.sign('sha256', msg, a.privateKey, (err: Error | null, out?: Buffer) => {
        if (err) reject(err);
        else resolve(out!);
      });
    });
    const asyncOk = await new Promise<boolean>((resolve, reject) => {
      c.verify('sha256', msg, a.publicKey, asyncSig, (err: Error | null, ok?: boolean) => {
        if (err) reject(err);
        else resolve(Boolean(ok));
      });
    });
    expect(asyncOk).toBe(true);

    const bPub = c.createPublicKey(b.publicKey.export({ type: 'spki', format: 'pem' }));
    const ourShared = c.diffieHellman({ privateKey: a.privateKey, publicKey: bPub }) as Buffer;
    const nodeShared = nodeCrypto.diffieHellman({
      privateKey: b.privateKey,
      publicKey: nodeCrypto.createPublicKey(pubPem),
    });
    expect(Buffer.from(ourShared).equals(nodeShared)).toBe(true);
  });

  it('memoizes native CryptoKey usages and brand-checks subtle/crypto receivers', async () => {
    makeCrypto();
    const key = await globalThis.crypto.subtle.importKey(
      'raw',
      new Uint8Array(16),
      'AES-GCM',
      true,
      ['encrypt'],
    );
    expect(key.usages).toBe(key.usages);
    const { getRandomValues } = globalThis.crypto;
    expect(() => getRandomValues(new Uint8Array(4))).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_THIS' }),
    );
    await expect(
      globalThis.crypto.subtle.digest.call({}, 'SHA-256', new Uint8Array(0)),
    ).rejects.toMatchObject({
      code: 'ERR_INVALID_THIS',
    });
  });
});
