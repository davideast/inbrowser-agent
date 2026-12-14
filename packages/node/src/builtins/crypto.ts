import type { EventEmitter } from 'events';
import * as stream from 'readable-stream/lib/stream.js';
import { invalidArgType, received, setCryptoProcess } from '../crypto-args';
import { createCipherClasses } from '../crypto-cipher';
import { timingSafeEqual } from '../crypto-compare';
import {
  type DhKeyGenPlan,
  createDiffieHellmanExports,
  runDhKeyGen,
  validateDhKeyGenOptions,
} from '../crypto-dh';
import { installFips } from '../crypto-fips';
import { createHashClass, getHashes, hash } from '../crypto-hash';
import { createHkdf } from '../crypto-hkdf';
import { createHmacClass, createMacExports } from '../crypto-hmac';
import {
  KeyObject,
  createKeyGen,
  createPrivateKey,
  createPublicKey,
  createSecretKey,
  installSubtleCryptoKeyCapture,
} from '../crypto-keys';
import { createPbkdf2 } from '../crypto-pbkdf2';
import { createPrimes } from '../crypto-prime';
import { createRandomBytes, createRandomFill, createRandomInt } from '../crypto-random';
import { createRsaCipher, createStreamingSignVerify } from '../crypto-rsa-sync';
import { createScrypt } from '../crypto-scrypt';
import { createCryptoConstants, createSignVerify } from '../crypto-sign';
import { Certificate, X509Certificate } from '../crypto-x509';
import { fault } from '../protocol';

const browserCrypto = globalThis.crypto;
const browserRandomUUID = browserCrypto.randomUUID.bind(browserCrypto);
const browserGetRandomValues = browserCrypto.getRandomValues.bind(browserCrypto);

function getRandomValues<T extends ArrayBufferView>(array: T): T {
  return browserGetRandomValues(array);
}

const HEX_BYTES = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function validateUuidOptions(options: unknown): void {
  if (options === undefined) return;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw invalidArgType('options', 'of type object', options);
  }
  const disableEntropyCache = (options as Record<string, unknown>).disableEntropyCache;
  if (disableEntropyCache !== undefined && typeof disableEntropyCache !== 'boolean') {
    throw Object.assign(
      new TypeError(
        `The "options.disableEntropyCache" property must be of type boolean. ${received(disableEntropyCache)}`,
      ),
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
  }
}

function randomUUID(options?: unknown): string {
  validateUuidOptions(options);
  return browserRandomUUID();
}

function randomUUIDv7(options?: unknown): string {
  validateUuidOptions(options);
  const bytes = new Uint8Array(16);
  browserGetRandomValues(bytes);
  const ts = BigInt(Date.now());
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return (
    `${HEX_BYTES[bytes[0]!]!}${HEX_BYTES[bytes[1]!]!}${HEX_BYTES[bytes[2]!]!}${HEX_BYTES[bytes[3]!]!}-` +
    `${HEX_BYTES[bytes[4]!]!}${HEX_BYTES[bytes[5]!]!}-` +
    `${HEX_BYTES[bytes[6]!]!}${HEX_BYTES[bytes[7]!]!}-` +
    `${HEX_BYTES[bytes[8]!]!}${HEX_BYTES[bytes[9]!]!}-` +
    `${HEX_BYTES[bytes[10]!]!}${HEX_BYTES[bytes[11]!]!}${HEX_BYTES[bytes[12]!]!}${HEX_BYTES[bytes[13]!]!}${HEX_BYTES[bytes[14]!]!}${HEX_BYTES[bytes[15]!]!}`
  );
}

function enosysStub(name: string, length: number, msg: string): (...args: unknown[]) => never {
  const fn = (..._args: unknown[]): never => {
    throw fault('ENOSYS', msg);
  };
  Object.defineProperties(fn, {
    name: { value: name, configurable: true },
    length: { value: length, configurable: true },
  });
  return fn;
}

const argon2 = enosysStub('argon2', 3, 'crypto.argon2 is unsupported in browser Workers');
const argon2Sync = enosysStub(
  'argon2Sync',
  2,
  'crypto.argon2Sync is unsupported in browser Workers',
);
const encapsulate = enosysStub('encapsulate', 2, 'crypto.encapsulate (KEM/PQC) is unsupported');
const decapsulate = enosysStub('decapsulate', 3, 'crypto.decapsulate (KEM/PQC) is unsupported');
const parsePKCS12 = enosysStub('parsePKCS12', 1, 'crypto.parsePKCS12 is unsupported');

export interface CryptoBuiltinDeps {
  retain: () => () => void;
  setImmediate: (callback: () => void) => unknown;
  schedule: (callback: () => void) => void;
  process?: EventEmitter;
  stream?: unknown;
}

export function createCryptoBuiltin({
  retain,
  setImmediate,
  schedule,
  process,
}: CryptoBuiltinDeps) {
  setCryptoProcess(process);
  installSubtleCryptoKeyCapture(retain);
  const warned = new Set<string>();
  const warnOnce = (code: string, msg: string) => () => {
    const key = `${code}:${msg}`;
    if (warned.has(key) || !process) return;
    warned.add(key);
    const emitWarning = Reflect.get(process, 'emitWarning');
    if (typeof emitWarning === 'function') {
      Reflect.apply(emitWarning, process, [msg, 'DeprecationWarning', code]);
    }
  };
  const { Hash, createHash } = createHashClass(
    stream.Transform,
    warnOnce('DEP0179', 'crypto.Hash constructor is deprecated.'),
  );
  const { Hmac, createHmac } = createHmacClass(
    stream.Transform,
    warnOnce('DEP0181', 'crypto.Hmac constructor is deprecated.'),
  );
  const { createMac, getMacs } = createMacExports(stream.Transform);
  const ciphers = createCipherClasses(
    stream.Transform,
    warnOnce(
      'DEP0182',
      'Using AES-GCM authentication tags of less than 128 bits without specifying the authTagLength option when initializing decryption is deprecated.',
    ),
  );
  const streamingSignVerify = createStreamingSignVerify(stream.Writable);
  const rsaCipher = createRsaCipher();
  const dhExports = createDiffieHellmanExports();
  const randomBytes = createRandomBytes(retain);
  const randomInt = createRandomInt(retain);

  let prngFn: unknown = randomBytes;
  let pseudoRandomBytesFn: unknown = randomBytes;
  let rngFn: unknown = randomBytes;

  const base = {
    constants: createCryptoConstants(),
    KeyObject,
    X509Certificate,
    Certificate,
    createSecretKey,
    createPublicKey,
    createPrivateKey,
    ...createKeyGen(retain, schedule, (msg, code) => warnOnce(code, msg)(), {
      validate: validateDhKeyGenOptions,
      run: (plan) => runDhKeyGen(plan as DhKeyGenPlan),
    }),
    ...createSignVerify(retain),
    ...streamingSignVerify,
    ...rsaCipher,
    ...dhExports,
    ...ciphers,
    Hash,
    createHash,
    createHmac,
    Hmac,
    createMac,
    getMacs,
    getHashes,
    hash,
    ...createHkdf(setImmediate),
    ...createPbkdf2(retain, schedule),
    ...createScrypt(retain, schedule),
    timingSafeEqual,
    randomBytes,
    randomInt,
    ...createPrimes(retain, schedule),
    ...createRandomFill(retain),
    randomUUID,
    randomUUIDv7,
    argon2,
    argon2Sync,
    encapsulate,
    decapsulate,
    parsePKCS12,
    // Invariant: Object.defineProperties below defines webcrypto, subtle, getRandomValues, prng, pseudoRandomBytes, and rng.
  } as {
    readonly webcrypto: Crypto;
    readonly subtle: SubtleCrypto;
    readonly getRandomValues: typeof getRandomValues;
    constants: ReturnType<typeof createCryptoConstants>;
    KeyObject: typeof KeyObject;
    X509Certificate: typeof X509Certificate;
    Certificate: typeof Certificate;
    createSecretKey: typeof createSecretKey;
    createPublicKey: typeof createPublicKey;
    createPrivateKey: typeof createPrivateKey;
    Hash: typeof Hash;
    createHash: typeof createHash;
    createHmac: typeof createHmac;
    Hmac: typeof Hmac;
    createMac: typeof createMac;
    getMacs: typeof getMacs;
    getHashes: typeof getHashes;
    hash: typeof hash;
    timingSafeEqual: typeof timingSafeEqual;
    randomBytes: typeof randomBytes;
    randomInt: typeof randomInt;
    randomUUID: (options?: unknown) => string;
    randomUUIDv7: typeof randomUUIDv7;
    argon2: typeof argon2;
    argon2Sync: typeof argon2Sync;
    encapsulate: typeof encapsulate;
    decapsulate: typeof decapsulate;
    parsePKCS12: typeof parsePKCS12;
    prng: typeof randomBytes;
    pseudoRandomBytes: typeof randomBytes;
    rng: typeof randomBytes;
  } & ReturnType<typeof createKeyGen> &
    ReturnType<typeof createSignVerify> &
    ReturnType<typeof createStreamingSignVerify> &
    ReturnType<typeof createRsaCipher> &
    ReturnType<typeof createDiffieHellmanExports> &
    ReturnType<typeof createCipherClasses> &
    ReturnType<typeof createHkdf> &
    ReturnType<typeof createPbkdf2> &
    ReturnType<typeof createScrypt> &
    ReturnType<typeof createPrimes> &
    ReturnType<typeof createRandomFill>;

  Object.defineProperties(base, {
    webcrypto: {
      get() {
        return browserCrypto;
      },
      set: undefined,
      enumerable: true,
      configurable: false,
    },
    subtle: {
      get() {
        return browserCrypto.subtle;
      },
      set: undefined,
      enumerable: true,
      configurable: false,
    },
    getRandomValues: {
      get() {
        return getRandomValues;
      },
      set: undefined,
      enumerable: true,
      configurable: false,
    },
    prng: {
      get() {
        return prngFn;
      },
      set(val: unknown) {
        prngFn = val;
      },
      enumerable: false,
      configurable: true,
    },
    pseudoRandomBytes: {
      get() {
        return pseudoRandomBytesFn;
      },
      set(val: unknown) {
        pseudoRandomBytesFn = val;
      },
      enumerable: false,
      configurable: true,
    },
    rng: {
      get() {
        return rngFn;
      },
      set(val: unknown) {
        rngFn = val;
      },
      enumerable: false,
      configurable: true,
    },
  });

  return installFips(base);
}
