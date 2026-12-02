import crypto from 'node:crypto';
import { promisify } from 'node:util';

const hkdfAsync = promisify(crypto.hkdf);
const pbkdf2Async = promisify(crypto.pbkdf2);
const scryptAsync = promisify(crypto.scrypt);

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code || err?.name || 'error';
  }
}

// RFC 5869 Test Case 1 (SHA-256) + empty salt/info + SHA-512
const ikm = Buffer.from('0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b', 'hex');
const salt = Buffer.from('000102030405060708090a0b0c', 'hex');
const info = Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex');
const hkdfSyncAb = crypto.hkdfSync('sha256', ikm, salt, info, 42);
const hkdfAsyncAb = await hkdfAsync('sha256', ikm, salt, info, 42);
const hkdfEmpty = Buffer.from(crypto.hkdfSync('sha256', ikm, '', '', 32)).toString('hex');
const hkdf512 = Buffer.from(crypto.hkdfSync('sha512', 'secret', 'salt', 'ctx', 64)).toString('hex');

// RFC 6070 PBKDF2 vectors (SHA-1, SHA-256, SHA-512)
const pbkdf2Sha1Sync = crypto.pbkdf2Sync('password', 'salt', 1, 20, 'sha1').toString('hex');
const pbkdf2Sha1Async = (await pbkdf2Async('password', 'salt', 2, 20, 'sha1')).toString('hex');
const pbkdf2Sha256Sync = crypto.pbkdf2Sync('password', 'salt', 16, 32, 'sha256').toString('hex');
const pbkdf2Sha256Async = (await pbkdf2Async('password', 'salt', 16, 32, 'sha256')).toString('hex');
const pbkdf2Sha512Sync = crypto.pbkdf2Sync('pass\0word', 'sa\0lt', 8, 48, 'sha512').toString('hex');

// RFC 7914 scrypt vectors (N=16, r=1, p=1 and N=1024, r=8, p=1) + long option names
const scryptV1Sync = crypto.scryptSync('', '', 64, { N: 16, r: 1, p: 1 }).toString('hex');
const scryptV1Async = (
  await scryptAsync('', '', 64, { cost: 16, blockSize: 1, parallelization: 1 })
).toString('hex');
const scryptV2Sync = crypto
  .scryptSync('password', 'NaCl', 64, { N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024 })
  .toString('hex');
const scryptV2Async = (await scryptAsync('password', 'NaCl', 64, { N: 1024, r: 8, p: 1 })).toString(
  'hex',
);

console.log(
  JSON.stringify({
    hkdf: {
      isArrayBufferSync: hkdfSyncAb instanceof ArrayBuffer,
      isArrayBufferAsync: hkdfAsyncAb instanceof ArrayBuffer,
      tc1Sync: Buffer.from(hkdfSyncAb).toString('hex'),
      tc1Async: Buffer.from(hkdfAsyncAb).toString('hex'),
      emptySaltInfo: hkdfEmpty,
      sha512: hkdf512,
      tooLongErr: catchCode(() => crypto.hkdfSync('sha256', ikm, salt, info, 255 * 32 + 1)),
      negLenErr: catchCode(() => crypto.hkdfSync('sha256', ikm, salt, info, -1)),
    },
    pbkdf2: {
      sha1Sync: pbkdf2Sha1Sync,
      sha1Async: pbkdf2Sha1Async,
      sha256Sync: pbkdf2Sha256Sync,
      sha256Async: pbkdf2Sha256Async,
      sha512Sync: pbkdf2Sha512Sync,
      zeroIterErr: catchCode(() => crypto.pbkdf2Sync('p', 's', 0, 16, 'sha256')),
      negLenErr: catchCode(() => crypto.pbkdf2Sync('p', 's', 1, -1, 'sha256')),
    },
    scrypt: {
      v1Sync: scryptV1Sync,
      v1Async: scryptV1Async,
      v2Sync: scryptV2Sync,
      v2Async: scryptV2Async,
      badNErr: catchCode(() => crypto.scryptSync('p', 's', 32, { N: 15, r: 1, p: 1 })),
      negLenErr: catchCode(() => crypto.scryptSync('p', 's', -1)),
    },
  }),
);
