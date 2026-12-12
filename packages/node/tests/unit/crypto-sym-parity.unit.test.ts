import { Buffer } from 'buffer';
import { describe, expect, it } from 'vitest';
import { createCryptoBuiltin } from '../../src/builtins/crypto';
import { encodeText } from '../../src/crypto-args';

const makeCrypto = () =>
  createCryptoBuiltin({
    retain: () => () => {},
    setImmediate: (cb) => {
      queueMicrotask(cb);
    },
    schedule: (cb) => queueMicrotask(cb),
  });

describe('crypto symmetric/hash/random defect fixes', () => {
  it('async hkdf snapshots ikm/salt/info before caller wipes them', async () => {
    const c = makeCrypto();
    const ikm = Buffer.from('secret-ikm');
    const salt = Buffer.from('salt-data');
    const info = Buffer.from('info');
    const expected = Buffer.from(c.hkdfSync('sha256', ikm, salt, info, 32)).toString('hex');
    const got = await new Promise<string>((resolve, reject) => {
      c.hkdf('sha256', ikm, salt, info, 32, (err: Error | null, key?: ArrayBuffer) => {
        if (err) reject(err);
        else resolve(Buffer.from(key!).toString('hex'));
      });
      ikm.fill(0);
      salt.fill(0);
      info.fill(0);
    });
    expect(got).toBe(expected);
  });

  it('rejects bad hkdf key-object kind with ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', async () => {
    const c = makeCrypto();
    const pub = await new Promise<unknown>((res, rej) =>
      c.generateKeyPair('ed25519', (e: Error | null, p: unknown) => (e ? rej(e) : res(p))),
    );
    expect(() => c.hkdfSync('sha256', pub, '', '', 8)).toThrowError(
      expect.objectContaining({ code: 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE' }),
    );
  });

  it('stops hex decode at first non-hex pair and preserves leading BOM in encodeText', () => {
    const c = makeCrypto();
    expect(c.createHash('sha256').update('ff0z', 'hex').digest('hex')).toBe(
      c
        .createHash('sha256')
        .update(Buffer.from([0xff]))
        .digest('hex'),
    );
    expect(c.createHash('sha256').update('0zff', 'hex').digest('hex')).toBe(
      c.createHash('sha256').update('').digest('hex'),
    );
    expect(encodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x61]), 'utf8')).toBe('\ufeffa');
  });

  it('handles SAB in randomFill/mac and detached buffers as empty', () => {
    const c = makeCrypto();
    const sab = new SharedArrayBuffer(32);
    c.randomFillSync(sab);
    expect(new Uint8Array(sab).some((b) => b !== 0)).toBe(true);
    const mac = c.createMac('hmac', sab, { digest: 'sha256', encoding: 'buffer' }) as {
      update(d: unknown, e?: unknown): unknown;
      final(e: string): string;
    };
    expect(() => mac.update('hi', 'bogus')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(typeof mac.final('hex')).toBe('string');

    const ab = new ArrayBuffer(4);
    const view = new Uint8Array(ab);
    structuredClone(ab, { transfer: [ab] });
    expect(c.timingSafeEqual(view, ab)).toBe(true);
    expect(c.hash('sha256', view)).toBe(c.hash('sha256', ''));
    const dec = c.createDecipheriv('aes-128-ctr', Buffer.alloc(16), Buffer.alloc(16)) as {
      update(d: unknown): Buffer;
    };
    expect(dec.update(view).length).toBe(0);
  });

  it('AEAD empty update permits setAAD; getAuthTag fresh; CBC wrong block length on autopad', () => {
    const c = makeCrypto();
    const enc = c.createCipheriv('aes-128-gcm', Buffer.alloc(16), Buffer.alloc(12)) as {
      update(d: Buffer): Buffer;
      setAAD(d: Buffer): unknown;
      final(): Buffer;
      getAuthTag(): Buffer;
    };
    enc.update(Buffer.alloc(0));
    enc.setAAD(Buffer.from('aad'));
    enc.final();
    const t1 = enc.getAuthTag();
    const first = t1[0]!;
    t1[0] ^= 0xff;
    expect(enc.getAuthTag()[0]).toBe(first);

    const cbc = c.createCipheriv('aes-128-cbc', Buffer.alloc(16), Buffer.alloc(16)) as {
      setAutoPadding(v?: unknown): unknown;
      final(): Buffer;
    };
    cbc.setAutoPadding(undefined);
    expect(cbc.final().length).toBe(0);

    const dcbc = c.createDecipheriv('aes-128-cbc', Buffer.alloc(16), Buffer.alloc(16)) as {
      update(d: Buffer): Buffer;
      final(): Buffer;
    };
    dcbc.update(Buffer.alloc(3));
    expect(() => dcbc.final()).toThrowError(
      expect.objectContaining({ code: 'ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH' }),
    );
  });

  it('rejects bad outputLength on copy and update after hmac end', async () => {
    const c = makeCrypto();
    expect(() => c.createHash('sha256').copy({ outputLength: 5 })).toThrowError(
      expect.objectContaining({ code: 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH' }),
    );
    const h = c.createHmac('sha256', 'k') as unknown as {
      end(cb: () => void): void;
      update(d: string): unknown;
      digest(enc?: string): string | Buffer;
      resume(): void;
    };
    h.resume();
    await new Promise<void>((res) => h.end(res));
    expect(() => h.update('more')).toThrowError(
      expect.objectContaining({ code: 'ERR_CRYPTO_HASH_FINALIZED' }),
    );
    expect(() => h.update('')).toThrowError(
      expect.objectContaining({ code: 'ERR_CRYPTO_HASH_FINALIZED' }),
    );
    expect(h.digest('bogus')).toBe('');
    expect(Buffer.isBuffer(h.digest())).toBe(true);
    expect(c.getCipherInfo('aes-256-ecb')).toBeUndefined();
    expect(c.constants.OPENSSL_VERSION_NUMBER).toBe(810549392);
    expect(() => c.argon2Sync()).toThrowError(expect.objectContaining({ code: 'ENOSYS' }));
  });
});
