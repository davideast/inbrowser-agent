import crypto from 'node:crypto';
import { Transform } from 'node:stream';

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? String(err);
  }
}

const sha = crypto.hash('sha256', 'node24-oracle', 'hex');
const hmac = crypto.createHmac('sha256', 'secret').update('msg').digest('hex');
const eq = crypto.timingSafeEqual(Buffer.from('abcd'), Buffer.from('abcd'));
const neq = crypto.timingSafeEqual(Buffer.from('abcd'), Buffer.from('abce'));

// Node 24 randomUUIDv7 (RFC 9562)
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tBefore = Date.now();
const u1 = crypto.randomUUIDv7();
const u2 = crypto.randomUUIDv7({ disableEntropyCache: true });
const tAfter = Date.now();
const ts1 = Number(BigInt(`0x${u1.slice(0, 8)}${u1.slice(9, 13)}`));
const uuidv7 = {
  len: crypto.randomUUIDv7.length,
  u1Valid: uuidRe.test(u1),
  u2Valid: uuidRe.test(u2),
  distinct: u1 !== u2,
  tsInRange: ts1 >= tBefore && ts1 <= tAfter,
  badStr: errCode(() => crypto.randomUUIDv7('x')),
  badNull: errCode(() => crypto.randomUUIDv7(null)),
  badArr: errCode(() => crypto.randomUUIDv7([])),
  badFn: errCode(() => crypto.randomUUIDv7(() => {})),
  badEntropy: errCode(() => crypto.randomUUIDv7({ disableEntropyCache: 'yes' })),
};

// Node 24 getMacs & createMac (HMAC)
const macs1 = crypto.getMacs();
const macs2 = crypto.getMacs();
const keyBuf = Buffer.from('secret');
const macObj = crypto.createMac('hmac', keyBuf, { digest: 'sha256' });
const macHex = macObj.update('msg').final('hex');
const macDoubleFinal = errCode(() => macObj.final('hex'));
const macUpdateAfterFinal = errCode(() => macObj.update('x'));

const macKeyObj = crypto
  .createMac('HMAC', crypto.createSecretKey(keyBuf), { digest: 'sha256' })
  .update('msg')
  .final('base64');
const macAb = crypto
  .createMac('hmac', new Uint8Array([107]).buffer, { digest: 'sha256' })
  .update('hello')
  .final('hex');
const macDv = crypto
  .createMac('hmac', new DataView(new Uint8Array([107]).buffer), { digest: 'sha256' })
  .update('hello')
  .final('hex');
const macStream = crypto.createMac('hmac', keyBuf, { digest: 'sha256' });
macStream.write('m');
macStream.end('sg');
const macStreamHex = macStream.read()?.toString('hex') ?? null;

const { publicKey } = await new Promise((resolve, reject) => {
  crypto.generateKeyPair('ed25519', (err, pub) => {
    if (err) reject(err);
    else resolve({ publicKey: pub });
  });
});
const mac = {
  createMacLen: crypto.createMac.length,
  hasHmac: Array.isArray(macs1) && macs1.includes('hmac'),
  returnsFreshArray: macs1 !== macs2,
  isTransform: macObj instanceof Transform,
  ctorName: macObj.constructor.name,
  matchesHmac: macHex === hmac,
  macKeyObj,
  macAbMatchesDv: macAb === macDv,
  macAb,
  macStreamMatches: macStreamHex === hmac,
  finalBufIsBuffer: Buffer.isBuffer(
    crypto.createMac('hmac', keyBuf, { digest: 'sha256' }).final('buffer'),
  ),
  macDoubleFinal,
  macUpdateAfterFinal,
  badAlgType: errCode(() => crypto.createMac(123, keyBuf)),
  badAlgName: errCode(() => crypto.createMac('nope', keyBuf)),
  badKeyStr: errCode(() => crypto.createMac('hmac', 'secret', { digest: 'sha256' })),
  badKeyPub: errCode(() => crypto.createMac('hmac', publicKey, { digest: 'sha256' })),
  missingDigest: errCode(() => crypto.createMac('hmac', keyBuf)),
  badDigestType: errCode(() => crypto.createMac('hmac', keyBuf, { digest: 123 })),
  badDigestName: errCode(() => crypto.createMac('hmac', keyBuf, { digest: 'not-a-hash' })),
  badOutputLength: errCode(() =>
    crypto.createMac('hmac', keyBuf, { digest: 'sha256', outputLength: 16 }),
  ),
  badUpdateArg: errCode(() => crypto.createMac('hmac', keyBuf, { digest: 'sha256' }).update(123)),
  emptyAlg: errCode(() => crypto.createMac('', keyBuf, { digest: 'sha256' })),
  nulAlg: errCode(() => crypto.createMac('hmac\0', keyBuf, { digest: 'sha256' })),
  emptyDigest: errCode(() => crypto.createMac('hmac', keyBuf, { digest: '' })),
  nulDigest: errCode(() => crypto.createMac('hmac', keyBuf, { digest: 'sha256\0' })),
  badFinalEncKeepsUsable: (() => {
    const m = crypto.createMac('hmac', keyBuf, { digest: 'sha256' }).update('msg');
    const badCode = errCode(() => m.final('bogus-enc'));
    const nullCode = errCode(() => m.final(null));
    const numCode = errCode(() => m.final(123));
    const okHex = m.final('hex');
    return { badCode, nullCode, numCode, okMatches: okHex === hmac };
  })(),
  createMacName: crypto.createMac.name,
  writeAfterFinalErr: await new Promise((resolve) => {
    const m = crypto.createMac('hmac', keyBuf, { digest: 'sha256' }).update('msg');
    m.final('hex');
    m.on('error', (err) => resolve(err?.code ?? err?.name));
    m.write('extra');
  }),
  endAfterFinalErr: await new Promise((resolve) => {
    const m = crypto.createMac('hmac', keyBuf, { digest: 'sha256' }).update('msg');
    m.final('hex');
    m.on('error', (err) => resolve(err?.code ?? err?.name));
    m.end();
  }),
};

console.log(JSON.stringify({ sha, hmac, eq, neq, uuidv7, mac }));
