import { Buffer } from 'buffer';
import { describe, expect, it } from 'vitest';
import { createCryptoBuiltin } from '../../src/builtins/crypto';
import { modPow } from '../../src/crypto-asn1';
import { checkServerIdentity, convertALPNProtocols } from '../../src/tls-identity';

const makeCrypto = () =>
  createCryptoBuiltin({
    retain: () => () => {},
    setImmediate: (cb) => queueMicrotask(cb),
    schedule: (cb) => queueMicrotask(cb),
  });

function encLen(n: number): Buffer {
  if (n < 128) return Buffer.from([n]);
  const b: number[] = [];
  let x = n;
  while (x > 0) {
    b.unshift(x & 255);
    x >>>= 8;
  }
  return Buffer.from([0x80 | b.length, ...b]);
}

function tlv(tag: number, ...parts: Array<Buffer | string>): Buffer {
  const c = Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p) : p)));
  return Buffer.concat([Buffer.from([tag]), encLen(c.length), c]);
}

const cnOid = Buffer.from('550403', 'hex');
const edAlg = tlv(0x30, tlv(6, Buffer.from('2b6570', 'hex')));
const ver3 = tlv(0xa0, tlv(2, Buffer.from([2])));
const validity = tlv(0x30, tlv(0x17, '240101000000Z'), tlv(0x17, '250101000000Z'));
const mkName = (val: string | Buffer, vt = 0x0c) =>
  tlv(0x30, tlv(0x31, tlv(0x30, tlv(6, cnOid), tlv(vt, val))));
const mkExt = (oidHex: string, body: Buffer) =>
  tlv(0x30, tlv(6, Buffer.from(oidHex, 'hex')), tlv(4, body));

interface KeyObj {
  export(opts?: unknown): Buffer | string | Record<string, string>;
  equals(other: unknown): boolean;
  asymmetricKeyDetails: Record<string, unknown>;
}

function makeEdCert(
  c: ReturnType<typeof makeCrypto>,
  opts: {
    ser?: Buffer;
    iss?: Buffer;
    sub?: Buffer;
    val?: Buffer;
    exts?: Buffer[];
    outerAlg?: Buffer;
  } = {},
) {
  const kp = c.generateKeyPairSync('ed25519') as { publicKey: KeyObj; privateKey: KeyObj };
  const spki = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const extra = opts.exts?.length ? [tlv(0xa3, tlv(0x30, ...opts.exts))] : [];
  const tbs = tlv(
    0x30,
    ver3,
    opts.ser ?? tlv(2, Buffer.from([1])),
    edAlg,
    opts.iss ?? mkName('issuer'),
    opts.val ?? validity,
    opts.sub ?? mkName('subject'),
    spki,
    ...extra,
  );
  const sig = c.sign(null, tbs, kp.privateKey) as Buffer;
  const der = tlv(0x30, tbs, opts.outerAlg ?? edAlg, tlv(3, Buffer.from([0]), sig));
  return { kp, der };
}

describe('crypto asymmetric / x509 / tls hardening', () => {
  it('non-extractable RSA generateKey honors requested async sign/verify hash', async () => {
    const c = makeCrypto();
    const pair = (await globalThis.crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-1',
      },
      false,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    expect(pair.privateKey.extractable).toBe(false);
    const priv = c.KeyObject.from(pair.privateKey);
    const pub = c.KeyObject.from(pair.publicKey);
    const sig = await new Promise<Buffer>((res, rej) =>
      c.sign('sha256', Buffer.from('payload'), priv, (e: Error | null, s?: Buffer) =>
        e ? rej(e) : res(s!),
      ),
    );
    expect(c.verify('sha256', 'payload', pub, sig)).toBe(true);
    expect(c.verify('sha1', 'payload', pub, sig)).toBe(false);
  });

  it('escapes SAN/DN injection and enforces checkServerIdentity IP/IDNA rules', () => {
    const c = makeCrypto();
    const san = mkExt(
      '551d11',
      tlv(
        0x30,
        tlv(0x86, 'http://attacker/, DNS:victim.com'),
        tlv(0x82, 'xn--mnchen-3ya.de'),
        tlv(0x87, Buffer.from('00000000000000000000000000000001', 'hex')),
      ),
    );
    const { der } = makeEdCert(c, {
      sub: mkName(' x\nCN=trusted;+# '),
      exts: [san],
    });
    const x = new c.X509Certificate(der);
    expect(x.subjectAltName).toContain('\\u002c');
    expect(x.subject).toBe('CN=\\ x\\0ACN=trusted\\;\\+#\\ ');
    const leg = x.toLegacyObject();
    expect(checkServerIdentity('victim.com', leg)).toBeInstanceOf(Error);
    expect(checkServerIdentity('m\u00fcnchen.de', leg)).toBeUndefined();
    expect(checkServerIdentity('::1%eth0', leg)).toBeUndefined();
    expect(
      checkServerIdentity('::1%eth0', { subjectaltname: 'IP Address:garbage' }),
    ).toBeInstanceOf(Error);
    expect(
      checkServerIdentity('a\u3002b.example.com', { subjectaltname: 'DNS:*.example.com' }),
    ).toBeInstanceOf(Error);
    expect(
      checkServerIdentity('a/.example.com', { subjectaltname: 'DNS:*.example.com' })?.message,
    ).toContain('forbidden host code point');
    expect(() => checkServerIdentity(Symbol('x'), {})).toThrow(TypeError);

    expect(() => convertALPNProtocols([''], {})).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
  });

  it('accepts CERTIFICATE PEM and ignores earlier EC PARAMETERS / spurious passphrase', () => {
    const c = makeCrypto();
    const { kp, der } = makeEdCert(c);
    const pem = new c.X509Certificate(der).toString();
    expect(c.createPublicKey(pem).equals(kp.publicKey)).toBe(true);
    const sig = c.sign(null, 'hello', kp.privateKey) as Buffer;
    expect(c.verify(null, 'hello', { key: pem, passphrase: '' }, sig)).toBe(true);

    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const bundle =
      '-----BEGIN EC PARAMETERS-----\nBggqhkjOPQMBBw==\n-----END EC PARAMETERS-----\n' + privPem;
    expect(c.createPrivateKey({ key: bundle, passphrase: 'ignored' }).equals(kp.privateKey)).toBe(
      true,
    );
    // Buffer prefixed with ASCII '0' (0x30) still locates PEM cert.
    expect(new c.X509Certificate(Buffer.from(`0\n${pem}`)).fingerprint256).toBe(
      new c.X509Certificate(der).fingerprint256,
    );
  });

  it('hardens checkHost/checkEmail/checkIP, ca/checkIssued, OID, serial, and outer sigAlg', () => {
    const c = makeCrypto();
    const san = mkExt('551d11', tlv(0x30, tlv(0x82, '*.example.com'), tlv(0x81, 'a@B@Evil.com')));
    const bc = mkExt('551d13', tlv(0x30, tlv(1, Buffer.from([0xff]))));
    const kuNoSign = mkExt('551d0f', tlv(3, Buffer.from([7, 0x80])));
    const eku = mkExt('551d25', tlv(0x30, tlv(6, Buffer.from('883701', 'hex'))));
    const { kp, der } = makeEdCert(c, {
      ser: tlv(2, Buffer.from([0x00, 0xff])),
      iss: mkName('CA', 0x13),
      sub: mkName('ca', 0x0c),
      exts: [bc, kuNoSign, san, eku],
    });
    const x = new c.X509Certificate(der);
    expect(x.serialNumber).toBe('FF');
    expect(x.keyUsage).toEqual(['2.999.1']);
    expect(x.ca).toBe(false);
    expect(x.checkIssued(x)).toBe(false);
    expect(x.checkHost('www.example.com', { subject: 'always' })).toBe('*.example.com');
    expect(x.checkHost('*.example.com', { wildcards: false })).toBe('*.example.com');
    expect(x.checkHost('a/?.example.com')).toBeUndefined();
    expect(x.checkHost('a.example.com.')).toBeUndefined();
    expect(() => x.checkHost('evil\0.example.com')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(x.checkEmail('a@B@evil.com')).toBe('a@B@evil.com');
    expect(x.checkEmail('a@b@evil.com')).toBeUndefined();
    expect(() => x.checkIP('::1%1')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() => x.checkIP('garbage')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(x.verify(kp.publicKey)).toBe(true);

    // Canonical name match + non-CA non-self issuer accepted, but AKI/SKI mismatch rejected.
    const issuer = new c.X509Certificate(
      makeEdCert(c, {
        sub: mkName('CA', 0x13),
        exts: [mkExt('551d0e', tlv(4, Buffer.from([1, 2])))],
      }).der,
    );
    const leafOk = new c.X509Certificate(makeEdCert(c, { iss: mkName(' ca ') }).der);
    const leafBad = new c.X509Certificate(
      makeEdCert(c, {
        iss: mkName('ca'),
        exts: [mkExt('551d23', tlv(0x30, tlv(0x80, Buffer.from([9, 9]))))],
      }).der,
    );
    expect(leafOk.checkIssued(issuer)).toBe(true);
    expect(leafBad.checkIssued(issuer)).toBe(false);

    // Negative / zero serials, outer-vs-inner sig alg tampering, bad dates, malformed OID.
    expect(
      new c.X509Certificate(makeEdCert(c, { ser: tlv(2, Buffer.from([0x80])) }).der).serialNumber,
    ).toBe('-80');
    expect(
      new c.X509Certificate(makeEdCert(c, { ser: tlv(2, Buffer.from([0x00])) }).der).serialNumber,
    ).toBe('0');
    const badOuter = makeEdCert(c, {
      outerAlg: tlv(0x30, tlv(6, Buffer.from('2b6570', 'hex')), tlv(5)),
    });
    expect(new c.X509Certificate(badOuter.der).verify(badOuter.kp.publicKey)).toBe(false);
    expect(
      () =>
        new c.X509Certificate(
          makeEdCert(c, {
            val: tlv(0x30, tlv(0x17, '240230000000Z'), tlv(0x17, '250101000000Z')),
          }).der,
        ),
    ).toThrowError(expect.objectContaining({ code: 'ERR_OSSL_PEM_NO_START_LINE' }));
    expect(
      () =>
        new c.X509Certificate(
          makeEdCert(c, { exts: [mkExt('551d25', tlv(0x30, tlv(6, Buffer.from([0x88, 0x81]))))] })
            .der,
        ),
    ).toThrowError(expect.objectContaining({ code: 'ERR_OSSL_PEM_NO_START_LINE' }));

    // Kelvin sign must not ascii-fold to k.
    const kelvin = new c.X509Certificate(makeEdCert(c, { sub: mkName('ban\u212a.com') }).der);
    expect(kelvin.checkHost('bank.com')).toBeUndefined();
  });

  it('bounds modPow/prime/tiny DH and rejects bad JWK d and small-order Ed25519 PoP', async () => {
    const c = makeCrypto();
    expect(modPow(5n, 0n, 1n)).toBe(0n);
    expect(() => c.generatePrimeSync(5, { safe: true, bigint: true })).toThrow(/bits too small/);
    expect(c.generatePrimeSync(8, { safe: true, bigint: true })).toBeTypeOf('bigint');
    expect(() => c.generatePrimeSync(16, { add: 6n, rem: 3n, bigint: true })).toThrow();
    expect(() => c.createDiffieHellman(Buffer.from([3])).generateKeys()).toThrow();
    expect(() => c.createDiffieHellman(2)).toThrowError(
      expect.objectContaining({ code: 'ERR_OSSL_DH_MODULUS_TOO_SMALL' }),
    );

    const ecKp = c.generateKeyPairSync('ec', { namedCurve: 'P-256' }) as { privateKey: KeyObj };
    const ecJwk = ecKp.privateKey.export({ format: 'jwk' }) as Record<string, string>;
    expect(() =>
      c.createPrivateKey({
        format: 'jwk',
        key: { ...ecJwk, d: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'ERR_CRYPTO_INVALID_JWK' }));

    const edKp = c.generateKeyPairSync('ed25519') as { privateKey: KeyObj };
    const edJwk = edKp.privateKey.export({ format: 'jwk' }) as Record<string, string>;
    expect(() => c.createPrivateKey({ format: 'jwk', key: { ...edJwk, x: '!!!' } })).toThrowError(
      expect.objectContaining({ code: 'ERR_CRYPTO_INVALID_JWK' }),
    );

    // Identity A and R with S=0 must be rejected sync and async.
    const idPt = Buffer.alloc(32);
    idPt[0] = 1;
    const idSpki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), idPt]);
    const idPub = c.createPublicKey({ key: idSpki, format: 'der', type: 'spki' });
    const idSig = Buffer.concat([idPt, Buffer.alloc(32)]);
    expect(c.verify(null, 'anything', idPub, idSig)).toBe(false);
    const asyncRes = await new Promise<boolean>((res, rej) =>
      c.verify(null, 'anything', idPub, idSig, (e: Error | null, ok?: boolean) =>
        e ? rej(e) : res(ok!),
      ),
    );
    expect(asyncRes).toBe(false);
  });

  it('supports sha224 and ArrayBuffer verify, correct big-salt/negative-maxSalt errors, and non-aliasing details', () => {
    const c = makeCrypto();
    const { publicKey, privateKey } = c.generateKeyPairSync('rsa', { modulusLength: 512 }) as {
      publicKey: KeyObj;
      privateKey: KeyObj;
    };
    const sig224 = c.sign('sha224', 'abc', privateKey) as Buffer;
    const ab = new Uint8Array([97, 98, 99]).buffer;
    const sab = Uint8Array.from(sig224).buffer;
    expect(c.verify('sha224', ab, publicKey, sab)).toBe(true);
    expect(() => c.sign('sha512', 'x', { key: privateKey, padding: 6 })).toThrowError(
      expect.objectContaining({ code: 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE' }),
    );
    expect(
      c.verify('sha256', 'x', { key: publicKey, padding: 6, saltLength: 100 }, Buffer.alloc(64)),
    ).toBe(false);
    expect(() => c.privateDecrypt({ key: privateKey, padding: 99 }, Buffer.alloc(3))).toThrowError(
      expect.objectContaining({ code: 'ERR_OSSL_RSA_UNKNOWN_PADDING_TYPE' }),
    );
    expect(() =>
      c.generateKeyPairSync('rsa-pss', { modulusLength: 512, hashAlgorithm: 'toString' }),
    ).toThrowError(expect.objectContaining({ code: 'ERR_CRYPTO_INVALID_DIGEST' }));

    const d1 = publicKey.asymmetricKeyDetails;
    d1.modulusLength = 9999;
    expect(publicKey.asymmetricKeyDetails.modulusLength).toBe(512);
  });

  it('snapshots buffers/usages for lazy toCryptoKey and clones synthetic keys inside class instances', async () => {
    const c = makeCrypto();
    const ko = c.createSecretKey(Buffer.alloc(32, 7));
    const ck = ko.toCryptoKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['verify', 'sign', 'sign']);
    expect(ck.usages).toEqual(['sign', 'verify']);
    (ck.usages as string[]).length = 0;
    (ck.algorithm as unknown as { hash: { name: string } }).hash.name = 'SHA-1';

    const msg = new Uint8Array([1, 2, 3, 4]);
    const sigPromise = globalThis.crypto.subtle.sign('HMAC', ck, msg);
    msg.fill(0);
    const sig = Buffer.from(await sigPromise);
    expect(sig.toString('hex')).toBe(
      (
        c.createHmac('sha256', ko) as unknown as {
          update(b: Buffer): { digest(e: string): string };
        }
      )
        .update(Buffer.from([1, 2, 3, 4]))
        .digest('hex'),
    );

    expect(c.KeyObject.from(ck)).not.toBe(c.KeyObject.from(ck));

    class Box {
      k: CryptoKey;
      constructor(k: CryptoKey) {
        this.k = k;
      }
    }
    const cloned = structuredClone(new Box(ck)) as { k: CryptoKey };
    expect(cloned.k.type).toBe('secret');
    expect(cloned.k.usages).toEqual(['sign', 'verify']);
    expect(
      await globalThis.crypto.subtle.verify('HMAC', cloned.k, sig, new Uint8Array([1, 2, 3, 4])),
    ).toBe(true);
  });
});
