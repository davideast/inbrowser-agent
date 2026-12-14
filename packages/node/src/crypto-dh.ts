// Pure TypeScript / BigInt Diffie-Hellman (DiffieHellman, DiffieHellmanGroup,
// createDiffieHellman, createDiffieHellmanGroup, getDiffieHellman,
// diffieHellman) and Elliptic-Curve Diffie-Hellman (ECDH, createECDH,
// ECDH.convertKey, getCurves) matching Node 22.18.0.
import { Buffer } from 'buffer';
import {
  invalidArgType,
  stringBytes,
  textEncoding,
  typeList,
  validateInteger,
  validateString,
  viewBytes,
} from './crypto-args';
import { bigIntToUnsignedBytes, bitLengthBigInt, bytesToBigInt, modPow } from './crypto-asn1';
import { inspectKeyObjectSlot, isKeyObject } from './crypto-keys';
import { isProbablePrime } from './crypto-prime';
import {
  EC_FULL_CURVES,
  type FullEcCurveName,
  decodeEcPointAnyCurve,
  encodeEcPointBytes,
  encodeStrictOutput as encodeOutput,
  jacobianMul,
  mod,
  modInvPrime,
} from './crypto-rsa-sync';
import { invalidArgValue, nodeError, validateObject } from './node-errors';

const DH_CHECK_P_NOT_PRIME = 1;
const DH_CHECK_P_NOT_SAFE_PRIME = 2;
const DH_UNABLE_TO_CHECK_GENERATOR = 4;
const DH_NOT_SUITABLE_GENERATOR = 8;

const P25519 = (1n << 255n) - 19n;

const MODP_GROUP_PRIMES_HEX: Record<string, string> = {
  modp1:
    'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a63a3620ffffffffffffffff',
  modp2:
    'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece65381ffffffffffffffff',
  modp5:
    'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca237327ffffffffffffffff',
  modp14:
    'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3be39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf6955817183995497cea956ae515d2261898fa051015728e5a8aacaa68ffffffffffffffff',
  modp15:
    'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3be39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf6955817183995497cea956ae515d2261898fa051015728e5a8aaac42dad33170d04507a33a85521abdf1cba64ecfb850458dbef0a8aea71575d060c7db3970f85a6e1e4c7abf5ae8cdb0933d71e8c94e04a25619dcee3d2261ad2ee6bf12ffa06d98a0864d87602733ec86a64521f2b18177b200cbbe117577a615d6c770988c0bad946e208e24fa074e5ab3143db5bfce0fd108e4b82d120a93ad2caffffffffffffffff',
  modp16:
    'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3be39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf6955817183995497cea956ae515d2261898fa051015728e5a8aaac42dad33170d04507a33a85521abdf1cba64ecfb850458dbef0a8aea71575d060c7db3970f85a6e1e4c7abf5ae8cdb0933d71e8c94e04a25619dcee3d2261ad2ee6bf12ffa06d98a0864d87602733ec86a64521f2b18177b200cbbe117577a615d6c770988c0bad946e208e24fa074e5ab3143db5bfce0fd108e4b82d120a92108011a723c12a787e6d788719a10bdba5b2699c327186af4e23c1a946834b6150bda2583e9ca2ad44ce8dbbbc2db04de8ef92e8efc141fbecaa6287c59474e6bc05d99b2964fa090c3a2233ba186515be7ed1f612970cee2d7afb81bdd762170481cd0069127d5b05aa993b4ea988d8fddc186ffb7dc90a6c08f4df435c934063199ffffffffffffffff',
  modp17:
    'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3be39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf6955817183995497cea956ae515d2261898fa051015728e5a8aaac42dad33170d04507a33a85521abdf1cba64ecfb850458dbef0a8aea71575d060c7db3970f85a6e1e4c7abf5ae8cdb0933d71e8c94e04a25619dcee3d2261ad2ee6bf12ffa06d98a0864d87602733ec86a64521f2b18177b200cbbe117577a615d6c770988c0bad946e208e24fa074e5ab3143db5bfce0fd108e4b82d120a92108011a723c12a787e6d788719a10bdba5b2699c327186af4e23c1a946834b6150bda2583e9ca2ad44ce8dbbbc2db04de8ef92e8efc141fbecaa6287c59474e6bc05d99b2964fa090c3a2233ba186515be7ed1f612970cee2d7afb81bdd762170481cd0069127d5b05aa993b4ea988d8fddc186ffb7dc90a6c08f4df435c93402849236c3fab4d27c7026c1d4dcb2602646dec9751e763dba37bdf8ff9406ad9e530ee5db382f413001aeb06a53ed9027d831179727b0865a8918da3edbebcf9b14ed44ce6cbaced4bb1bdb7f1447e6cc254b332051512bd7af426fb8f401378cd2bf5983ca01c64b92ecf032ea15d1721d03f482d7ce6e74fef6d55e702f46980c82b5a84031900b1c9e59e7c97fbec7e8f323a97a7e36cc88be0f1d45b7ff585ac54bd407b22b4154aacc8f6d7ebf48e1d814cc5ed20f8037e0a79715eef29be32806a1d58bb7c5da76f550aa3d8a1fbff0eb19ccb1a313d55cda56c9ec2ef29632387fe8d76e3c0468043e8f663f4860ee12bf2d5b0b7474d6e694f91e6dcc4024ffffffffffffffff',
  modp18:
    'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3be39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf6955817183995497cea956ae515d2261898fa051015728e5a8aaac42dad33170d04507a33a85521abdf1cba64ecfb850458dbef0a8aea71575d060c7db3970f85a6e1e4c7abf5ae8cdb0933d71e8c94e04a25619dcee3d2261ad2ee6bf12ffa06d98a0864d87602733ec86a64521f2b18177b200cbbe117577a615d6c770988c0bad946e208e24fa074e5ab3143db5bfce0fd108e4b82d120a92108011a723c12a787e6d788719a10bdba5b2699c327186af4e23c1a946834b6150bda2583e9ca2ad44ce8dbbbc2db04de8ef92e8efc141fbecaa6287c59474e6bc05d99b2964fa090c3a2233ba186515be7ed1f612970cee2d7afb81bdd762170481cd0069127d5b05aa993b4ea988d8fddc186ffb7dc90a6c08f4df435c93402849236c3fab4d27c7026c1d4dcb2602646dec9751e763dba37bdf8ff9406ad9e530ee5db382f413001aeb06a53ed9027d831179727b0865a8918da3edbebcf9b14ed44ce6cbaced4bb1bdb7f1447e6cc254b332051512bd7af426fb8f401378cd2bf5983ca01c64b92ecf032ea15d1721d03f482d7ce6e74fef6d55e702f46980c82b5a84031900b1c9e59e7c97fbec7e8f323a97a7e36cc88be0f1d45b7ff585ac54bd407b22b4154aacc8f6d7ebf48e1d814cc5ed20f8037e0a79715eef29be32806a1d58bb7c5da76f550aa3d8a1fbff0eb19ccb1a313d55cda56c9ec2ef29632387fe8d76e3c0468043e8f663f4860ee12bf2d5b0b7474d6e694f91e6dbe115974a3926f12fee5e438777cb6a932df8cd8bec4d073b931ba3bc832b68d9dd300741fa7bf8afc47ed2576f6936ba424663aab639c5ae4f5683423b4742bf1c978238f16cbe39d652de3fdb8befc848ad922222e04a4037c0713eb57a81a23f0c73473fc646cea306b4bcbc8862f8385ddfa9d4b7fa2c087e879683303ed5bdd3a062b3cf5b3a278a66d2a13f83f44f82ddf310ee074ab6a364597e899a0255dc164f31cc50846851df9ab48195ded7ea1b1d510bd7ee74d73faf36bc31ecfa268359046f4eb879f924009438b481c6cd7889a002ed5ee382bc9190da6fc026e479558e4475677e9aa9e3050e2765694dfc81f56e880b96e7160c980dd98edd3dfffffffffffffffff',
};

const browserGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
const MAX_DH_BITS = 10000;
const MAX_DH_GEN_BITS = 4096;

// Avoid re-running expensive Miller-Rabin on standard MODP or generated safe primes.
const KNOWN_SAFE_PRIMES = new Set<bigint>(
  Object.values(MODP_GROUP_PRIMES_HEX).map((hex) => BigInt(`0x${hex}`)),
);
const RECENT_SAFE_PRIMES = new Set<bigint>();
function rememberSafePrime(p: bigint): void {
  if (RECENT_SAFE_PRIMES.size >= 8) RECENT_SAFE_PRIMES.clear();
  RECENT_SAFE_PRIMES.add(p);
}

const bufOrStringTypes = typeList(['string'], ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView']);

function toInputBytes(value: unknown, name: string, encoding?: unknown): Uint8Array {
  if (typeof value === 'string') {
    if (value.length > MAX_DH_BITS * 2) {
      throw Object.assign(new Error('modulus or value too large'), {
        code: 'ERR_OSSL_DH_MODULUS_TOO_LARGE',
      });
    }
    return stringBytes(value, encoding);
  }
  const view = viewBytes(value);
  if (view !== undefined) {
    if (view.byteLength > Math.ceil(MAX_DH_BITS / 8) + 8) {
      // Allow leading-zero padding but still bounded overall work.
      let nz = 0;
      while (nz < view.byteLength && view[nz] === 0) nz++;
      if (view.byteLength - nz > Math.ceil(MAX_DH_BITS / 8)) {
        throw Object.assign(new Error('modulus or value too large'), {
          code: 'ERR_OSSL_DH_MODULUS_TOO_LARGE',
        });
      }
      return nz === view.byteLength ? new Uint8Array(0) : view.subarray(nz);
    }
    return view;
  }
  throw invalidArgType(name, bufOrStringTypes, value);
}

function checkDhParams(p: bigint, g: bigint): number {
  let flags = 0;
  if (!KNOWN_SAFE_PRIMES.has(p) && !RECENT_SAFE_PRIMES.has(p)) {
    if (p < 3n || (p & 1n) === 0n || !isProbablePrime(p, 0)) {
      flags |= DH_CHECK_P_NOT_PRIME;
    } else if (!isProbablePrime((p - 1n) >> 1n, 0)) {
      flags |= DH_CHECK_P_NOT_SAFE_PRIME;
    } else {
      rememberSafePrime(p);
    }
  }
  if (g <= 1n || g >= p - 1n) {
    flags |= DH_NOT_SUITABLE_GENERATOR;
  }
  if (bitLengthBigInt(p) < 512) flags |= 128;
  return flags;
}

const SMALL_ODD_PRIMES: readonly bigint[] = [
  3n,
  5n,
  7n,
  11n,
  13n,
  17n,
  19n,
  23n,
  29n,
  31n,
  37n,
  41n,
  43n,
  47n,
  53n,
  59n,
  61n,
  67n,
  71n,
  73n,
  79n,
  83n,
  89n,
  97n,
  101n,
  103n,
  107n,
  109n,
  113n,
  127n,
  131n,
  137n,
  139n,
];

// Cached table for fast safe-prime window sieving.
let sievePrimes: Int32Array | undefined;
function getSievePrimes(): Int32Array {
  if (sievePrimes) return sievePrimes;
  const lim = 131072;
  const sv = new Uint8Array(lim + 1);
  const out: number[] = [];
  for (let i = 3; i <= lim; i += 2) {
    if (sv[i] === 0) {
      out.push(i);
      for (let j = i * i; j <= lim; j += i + i) sv[j] = 1;
    }
  }
  sievePrimes = Int32Array.from(out);
  return sievePrimes;
}

function invModSmall(a: number, m: number): number {
  let t = 0;
  let nt = 1;
  let r = m;
  let nr = a % m;
  while (nr !== 0) {
    const q = (r / nr) | 0;
    const tmpT = nt;
    nt = t - q * nt;
    t = tmpT;
    const tmpR = nr;
    nr = r - q * nr;
    r = tmpR;
  }
  return t < 0 ? t + m : t;
}

function modTooSmall(): Error {
  return Object.assign(new Error('error:0280007E:Diffie-Hellman routines::modulus too small'), {
    code: 'ERR_OSSL_DH_MODULUS_TOO_SMALL',
  });
}

function badGenerator(): Error {
  return Object.assign(new Error('error:02800065:Diffie-Hellman routines::bad generator'), {
    code: 'ERR_OSSL_DH_BAD_GENERATOR',
  });
}

function generateDhSafePrime(bits: number, g: bigint): bigint {
  // OpenSSL 3 enforces >= 512 for DH operations; we allow down to 16 for
  // internal/lightweight usage but 16 still guarantees non-degenerate 11-mod-24 safe primes and private exponents.
  if (bits < 16) throw modTooSmall();
  if (bits > MAX_DH_GEN_BITS) {
    throw Object.assign(new Error('modulus too large for sync JS safe-prime generation'), {
      code: 'ERR_OSSL_DH_MODULUS_TOO_LARGE',
    });
  }
  if (g >= 1n << BigInt(bits - 1)) throw badGenerator();

  let modulus = 4n;
  let targetRem = 3n;
  if (g === 2n) {
    modulus = 24n;
    targetRem = 11n;
  } else if (g === 5n) {
    modulus = 20n;
    targetRem = 3n;
  }

  const upper = 1n << BigInt(bits);
  const minVal = (1n << BigInt(bits - 1)) | (1n << BigInt(bits - 2));
  const byteLen = Math.ceil(bits / 8);
  const topMask = (1 << (((bits - 1) % 8) + 1)) - 1;
  const buf = new Uint8Array(byteLen);
  const spn = bits >= 64 ? getSievePrimes() : null;
  const modNum = Number(modulus);
  // Limit sieve work on small bit sizes where candidates clear quickly.
  const spLen = spn ? (bits < 256 ? Math.min(spn.length, 512) : spn.length) : 0;
  const invs = spn ? new Int32Array(spLen) : null;
  if (spn && invs) {
    for (let i = 0; i < spLen; i++) {
      const sp = spn[i]!;
      invs[i] = modNum % sp === 0 ? -1 : invModSmall(modNum, sp);
    }
  }
  const winSize = bits < 256 ? 8192 : 131072;
  const bad = spn ? new Uint8Array(winSize) : null;

  for (let outer = 0; outer < 10000; outer++) {
    browserGetRandomValues(buf);
    buf[0]! &= topMask;
    let p0 = bytesToBigInt(buf) | minVal;
    const rem = p0 % modulus;
    p0 += targetRem >= rem ? targetRem - rem : modulus - (rem - targetRem);
    if (p0 >= upper) continue;
    if (spn && invs && bad) {
      bad.fill(0);
      for (let i = 0; i < spLen; i++) {
        const inv = invs[i]!;
        if (inv < 0) continue; // targetRem already guarantees 2 mod 3 for g=2 or 3 mod 5 for g=5.
        const sp = spn[i]!;
        const r = Number(p0 % BigInt(sp));
        const k0 = r === 0 ? 0 : ((sp - r) * inv) % sp;
        for (let k = k0; k < winSize; k += sp) bad[k] = 1;
        let d = 1 - r;
        if (d < 0) d += sp;
        const k1 = (d * inv) % sp;
        for (let k = k1; k < winSize; k += sp) bad[k] = 1;
      }
      for (let k = 0; k < winSize; k++) {
        if (bad[k] !== 0) continue;
        const p = p0 + BigInt(k) * modulus;
        if (p >= upper) break;
        const q = p >> 1n;
        // Cheap base-2 Fermat prefilter on both avoids running 28 full MR rounds on prime q with composite p.
        if (modPow(2n, q - 1n, q) !== 1n) continue;
        if (modPow(2n, p - 1n, p) !== 1n) continue;
        if (isProbablePrime(q, 0) && isProbablePrime(p, 0)) {
          rememberSafePrime(p);
          return p;
        }
      }
    } else {
      let p = p0;
      while (p < upper) {
        if (isProbablePrime((p - 1n) >> 1n, 0) && isProbablePrime(p, 0)) {
          rememberSafePrime(p);
          return p;
        }
        p += modulus;
      }
    }
  }
  throw modTooSmall();
}

function recommendedExpBits(pBits: number): number {
  // NIST SP 800-56A / OpenSSL ifc_ffc private-key lengths (twice target security bits), well under p-1 but cryptographically sufficient.
  if (pBits >= 7680) return 384;
  if (pBits >= 3072) return 275;
  if (pBits >= 2048) return 225;
  if (pBits >= 1024) return 160;
  return pBits;
}

function randomPrivateExponent(p: bigint): bigint {
  if (p <= 4n) {
    throw Object.assign(new Error('Key generation failed'), {
      code: 'ERR_CRYPTO_OPERATION_FAILED',
    });
  }
  const bits = Math.min(bitLengthBigInt(p), recommendedExpBits(bitLengthBigInt(p)));
  const byteLen = Math.ceil(bits / 8);
  const topBits = byteLen * 8 - bits;
  const topMask = topBits > 0 ? 0xff >>> topBits : 0xff;
  const buf = new Uint8Array(byteLen);
  for (;;) {
    browserGetRandomValues(buf);
    buf[0]! &= topMask;
    const x = bytesToBigInt(buf);
    if (x >= 2n && x < p - 1n) return x;
  }
}

function bigIntFixedPaddedBuffer(value: bigint, byteLen: number): Buffer {
  const out = new Uint8Array(byteLen);
  let rem = value;
  for (let i = byteLen - 1; i >= 0; i--) {
    out[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }
  return Buffer.from(out);
}

export interface DhKeyGenPlan {
  group?: string;
  prime?: bigint;
  primeLength?: number;
  generator: bigint;
}

const dhPrimeTypes = typeList([], ['Buffer', 'TypedArray', 'DataView']);

export function validateDhKeyGenOptions(options: Record<string, unknown>): DhKeyGenPlan {
  const { group, primeLength, prime, generator } = options;
  if (group != null) {
    if (prime != null) {
      throw nodeError(
        TypeError,
        'ERR_INCOMPATIBLE_OPTION_PAIR',
        'Option "group" cannot be used in combination with option "prime"',
      );
    }
    if (primeLength != null) {
      throw nodeError(
        TypeError,
        'ERR_INCOMPATIBLE_OPTION_PAIR',
        'Option "group" cannot be used in combination with option "primeLength"',
      );
    }
    if (generator != null) {
      throw nodeError(
        TypeError,
        'ERR_INCOMPATIBLE_OPTION_PAIR',
        'Option "group" cannot be used in combination with option "generator"',
      );
    }
    const gName = validateString(group, 'options.group');
    if (!Object.hasOwn(MODP_GROUP_PRIMES_HEX, gName)) {
      throw nodeError(Error, 'ERR_CRYPTO_UNKNOWN_DH_GROUP', 'Unknown DH group');
    }
    return { group: gName, generator: 2n };
  }
  if (prime != null) {
    if (primeLength != null) {
      throw nodeError(
        TypeError,
        'ERR_INCOMPATIBLE_OPTION_PAIR',
        'Option "prime" cannot be used in combination with option "primeLength"',
      );
    }
    if (!ArrayBuffer.isView(prime)) {
      throw invalidArgType('options.prime', dhPrimeTypes, prime);
    }
  } else if (primeLength != null) {
    validateInteger(primeLength, 'options.primeLength', 0, 0x7fffffff);
  } else {
    throw nodeError(
      TypeError,
      'ERR_MISSING_OPTION',
      'At least one of the group, prime, or primeLength options is required',
    );
  }
  const gen =
    generator == null ? 2 : validateInteger(generator, 'options.generator', 0, 0x7fffffff);
  if (prime != null) {
    const vb = viewBytes(prime) ?? new Uint8Array(0);
    let nz = 0;
    while (nz < vb.byteLength && vb[nz] === 0) nz++;
    if (vb.byteLength - nz > Math.ceil(MAX_DH_BITS / 8)) {
      throw Object.assign(new Error('modulus or value too large'), {
        code: 'ERR_OSSL_DH_MODULUS_TOO_LARGE',
      });
    }
    const p = nz === vb.byteLength ? 0n : bytesToBigInt(vb.subarray(nz));
    return { prime: p, generator: BigInt(gen) };
  }
  return { primeLength: primeLength as number, generator: BigInt(gen) };
}

export function runDhKeyGen(plan: DhKeyGenPlan): { p: bigint; g: bigint; x: bigint; y: bigint } {
  const g = plan.generator;
  if (g < 2n) throw badGenerator();
  let p: bigint;
  if (plan.group !== undefined) {
    p = BigInt(`0x${MODP_GROUP_PRIMES_HEX[plan.group]!}`);
  } else if (plan.prime !== undefined) {
    p = plan.prime;
    if (bitLengthBigInt(p) < 512) throw modTooSmall();
    if (bitLengthBigInt(p) > MAX_DH_BITS) {
      throw Object.assign(new Error('modulus too large'), {
        code: 'ERR_OSSL_DH_MODULUS_TOO_LARGE',
      });
    }
    if (g >= p - 1n) throw badGenerator();
  } else {
    const bits = plan.primeLength!;
    if (bits < 512) throw modTooSmall();
    p = generateDhSafePrime(bits, g);
  }
  for (let tries = 0; tries < 16; tries++) {
    const x = randomPrivateExponent(p);
    const y = modPow(g, x, p);
    if (y > 1n && y < p - 1n) return { p, g, x, y };
  }
  throw Object.assign(new Error('Key generation failed'), { code: 'ERR_CRYPTO_OPERATION_FAILED' });
}

interface DhSlot {
  p: bigint;
  g: bigint;
  priv: bigint | undefined;
  pub: bigint | undefined;
  verifyError: number;
}

export interface DiffieHellmanGroupInstance {
  readonly verifyError: number;
  generateKeys(): Buffer;
  generateKeys(encoding: BufferEncoding): string;
  generateKeys(encoding?: unknown): Buffer | string;
  computeSecret(otherPublicKey: ArrayBufferView): Buffer;
  computeSecret(otherPublicKey: string, inputEncoding: BufferEncoding): Buffer;
  computeSecret(
    otherPublicKey: ArrayBufferView,
    inputEncoding: undefined | null,
    outputEncoding: BufferEncoding,
  ): string;
  computeSecret(
    otherPublicKey: string,
    inputEncoding: BufferEncoding,
    outputEncoding: BufferEncoding,
  ): string;
  computeSecret(
    otherPublicKey: unknown,
    inputEncoding?: unknown,
    outputEncoding?: unknown,
  ): Buffer | string;
  getPrime(): Buffer;
  getPrime(encoding: BufferEncoding): string;
  getPrime(encoding?: unknown): Buffer | string;
  getGenerator(): Buffer;
  getGenerator(encoding: BufferEncoding): string;
  getGenerator(encoding?: unknown): Buffer | string;
  getPublicKey(): Buffer;
  getPublicKey(encoding: BufferEncoding): string;
  getPublicKey(encoding?: unknown): Buffer | string;
  getPrivateKey(): Buffer;
  getPrivateKey(encoding: BufferEncoding): string;
  getPrivateKey(encoding?: unknown): Buffer | string;
}

export interface DiffieHellmanInstance extends DiffieHellmanGroupInstance {
  setPublicKey(publicKey: ArrayBufferView): this;
  setPublicKey(publicKey: string, encoding?: BufferEncoding): this;
  setPublicKey(publicKey: unknown, encoding?: unknown): this;
  setPrivateKey(privateKey: ArrayBufferView): this;
  setPrivateKey(privateKey: string, encoding?: BufferEncoding): this;
  setPrivateKey(privateKey: unknown, encoding?: unknown): this;
}

export interface DiffieHellmanGroupConstructor {
  new (name: string): DiffieHellmanGroupInstance;
  (name: string): DiffieHellmanGroupInstance;
  prototype: DiffieHellmanGroupInstance;
}

export interface DiffieHellmanConstructor {
  new (
    sizeOrKey: number | string | ArrayBufferView,
    keyEncoding?: unknown,
    generator?: unknown,
    genEncoding?: unknown,
  ): DiffieHellmanInstance;
  (
    sizeOrKey: number | string | ArrayBufferView,
    keyEncoding?: unknown,
    generator?: unknown,
    genEncoding?: unknown,
  ): DiffieHellmanInstance;
  prototype: DiffieHellmanInstance;
}

function dhComputeSecret(
  slot: DhSlot,
  otherPublicKey: unknown,
  inputEncoding?: unknown,
  outputEncoding?: unknown,
): Buffer | string {
  const peerBytes = toInputBytes(otherPublicKey, 'otherPublicKey', inputEncoding);
  const peerY = bytesToBigInt(peerBytes);
  if (peerY <= 1n) {
    throw Object.assign(new Error('Supplied key is too small'), {
      code: 'ERR_CRYPTO_INVALID_KEYLEN',
    });
  }
  if (peerY >= slot.p - 1n) {
    throw Object.assign(new Error('Supplied key is too large'), {
      code: 'ERR_CRYPTO_INVALID_KEYLEN',
    });
  }
  if (slot.priv === undefined || slot.p <= 4n) {
    throw Object.assign(new Error('Failed to compute shared secret'), {
      code: 'ERR_CRYPTO_OPERATION_FAILED',
    });
  }
  const secret = modPow(peerY, slot.priv, slot.p);
  const pByteLen = Math.ceil(bitLengthBigInt(slot.p) / 8);
  const buf = bigIntFixedPaddedBuffer(secret, pByteLen);
  return encodeOutput(buf, outputEncoding || undefined);
}

// --- X25519 Scalar Multiplication (RFC 7748 §5) for stateless crypto.diffieHellman ---

function x25519SharedSecret(seed: Uint8Array, peerUBytes: Uint8Array): Buffer {
  const kBytes = Uint8Array.from(seed);
  kBytes[0] &= 248;
  kBytes[31] &= 127;
  kBytes[31] |= 64;
  let scalar = 0n;
  for (let i = 0; i < 32; i++) scalar |= BigInt(kBytes[i]) << BigInt(8 * i);

  const uCopy = Uint8Array.from(peerUBytes);
  uCopy[31] &= 127;
  let u = 0n;
  for (let i = 0; i < 32; i++) u |= BigInt(uCopy[i]) << BigInt(8 * i);
  const x1 = mod(u, P25519);

  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0n;
  for (let bit = 254n; bit >= 0n; bit--) {
    const kt = (scalar >> bit) & 1n;
    swap ^= kt;
    if (swap) {
      [x2, x3] = [x3, x2];
      [z2, z3] = [z3, z2];
    }
    swap = kt;
    const a = mod(x2 + z2, P25519);
    const aa = mod(a * a, P25519);
    const b = mod(x2 - z2, P25519);
    const bb = mod(b * b, P25519);
    const e = mod(aa - bb, P25519);
    const c = mod(x3 + z3, P25519);
    const d = mod(x3 - z3, P25519);
    const da = mod(d * a, P25519);
    const cb = mod(c * b, P25519);
    x3 = mod((da + cb) * (da + cb), P25519);
    z3 = mod(x1 * mod((da - cb) * (da - cb), P25519), P25519);
    x2 = mod(aa * bb, P25519);
    z2 = mod(e * mod(aa + 121665n * e, P25519), P25519);
  }
  if (swap) {
    [x2, x3] = [x3, x2];
    [z2, z3] = [z3, z2];
  }
  const shared = mod(x2 * modInvPrime(z2, P25519), P25519);
  const out = Buffer.alloc(32);
  let rem = shared;
  let allZero = true;
  for (let i = 0; i < 32; i++) {
    const byte = Number(rem & 0xffn);
    if (byte !== 0) allZero = false;
    out[i] = byte;
    rem >>= 8n;
  }
  if (allZero) {
    throw Object.assign(new Error('error:1C8000A4:Provider routines::failed during derivation'), {
      code: 'ERR_OSSL_FAILED_DURING_DERIVATION',
    });
  }
  return out;
}

// --- ECDH (createECDH, ECDH, ECDH.convertKey, getCurves) ---

const SUPPORTED_ECDH_CURVES: readonly FullEcCurveName[] = [
  'prime256v1',
  'secp256k1',
  'secp384r1',
  'secp521r1',
];

function resolveStrictEcdhCurve(curveName: unknown): FullEcCurveName {
  const raw = validateString(curveName, 'curve');
  for (const c of SUPPORTED_ECDH_CURVES) {
    if (c === raw) return c;
  }
  throw Object.assign(new TypeError('Invalid EC curve name'), {
    code: 'ERR_CRYPTO_INVALID_CURVE',
  });
}

function resolvePointFormat(format: unknown): 'uncompressed' | 'compressed' | 'hybrid' {
  if (format === undefined || format === 'uncompressed') return 'uncompressed';
  if (format === 'compressed' || format === 'hybrid') return format;
  throw Object.assign(new TypeError(`Invalid ECDH format: ${String(format)}`), {
    code: 'ERR_CRYPTO_ECDH_INVALID_FORMAT',
  });
}

interface EcdhSlot {
  curveName: FullEcCurveName;
  priv: bigint | undefined;
  pub: [bigint, bigint] | undefined;
}

export interface ECDHInstance {
  generateKeys(
    encoding?: BufferEncoding,
    format?: 'uncompressed' | 'compressed' | 'hybrid',
  ): Buffer | string;
  computeSecret(
    otherPublicKey: string | ArrayBufferView,
    inputEncoding?: BufferEncoding,
    outputEncoding?: BufferEncoding,
  ): Buffer | string;
  getPublicKey(
    encoding?: BufferEncoding | null,
    format?: 'uncompressed' | 'compressed' | 'hybrid',
  ): Buffer | string;
  getPrivateKey(encoding?: BufferEncoding): Buffer | string;
  setPublicKey(publicKey: string | ArrayBufferView, encoding?: BufferEncoding): this;
  setPrivateKey(privateKey: string | ArrayBufferView, encoding?: BufferEncoding): this;
}

export interface ECDHConstructor {
  new (curve: string): ECDHInstance;
  (curve: string): ECDHInstance;
  prototype: ECDHInstance;
  convertKey(
    key: string | ArrayBufferView,
    curve: string,
    inputEncoding?: BufferEncoding,
    outputEncoding?: BufferEncoding | 'buffer',
    format?: 'uncompressed' | 'compressed' | 'hybrid',
  ): Buffer | string;
}

export function createDiffieHellmanExports() {
  const dhSlots = new WeakMap<object, DhSlot>();
  const dhgSlots = new WeakMap<object, DhSlot>();

  const requireDh = (map: WeakMap<object, DhSlot>, self: object, cls: string): DhSlot => {
    const s = map.get(self);
    if (!s) {
      throw Object.assign(new TypeError(`The "this" argument must be an instance of ${cls}`), {
        code: 'ERR_INVALID_THIS',
      });
    }
    return s;
  };

  function installSharedDhPrototype(
    proto: object,
    map: WeakMap<object, DhSlot>,
    clsName: string,
  ): void {
    Object.defineProperties(proto, {
      generateKeys: {
        writable: true,
        configurable: true,
        value: function generateKeys(this: object, encoding?: unknown) {
          const slot = requireDh(map, this, clsName);
          if (slot.p <= 4n || slot.g <= 1n || slot.g >= slot.p - 1n) {
            throw Object.assign(new Error('Key generation failed'), {
              code: 'ERR_CRYPTO_OPERATION_FAILED',
            });
          }
          if (slot.priv === undefined) {
            slot.priv = randomPrivateExponent(slot.p);
          }
          slot.pub = modPow(slot.g, slot.priv, slot.p);
          const pubBuf = Buffer.from(bigIntToUnsignedBytes(slot.pub));
          return encodeOutput(pubBuf, encoding || undefined);
        },
      },
      computeSecret: {
        writable: true,
        configurable: true,
        value: function computeSecret(
          this: object,
          otherPublicKey: unknown,
          inputEncoding?: unknown,
          outputEncoding?: unknown,
        ) {
          const slot = requireDh(map, this, clsName);
          return dhComputeSecret(slot, otherPublicKey, inputEncoding, outputEncoding);
        },
      },
      getPrime: {
        writable: true,
        configurable: true,
        value: function getPrime(this: object, encoding?: unknown) {
          const slot = requireDh(map, this, clsName);
          return encodeOutput(Buffer.from(bigIntToUnsignedBytes(slot.p)), encoding || undefined);
        },
      },
      getGenerator: {
        writable: true,
        configurable: true,
        value: function getGenerator(this: object, encoding?: unknown) {
          const slot = requireDh(map, this, clsName);
          return encodeOutput(Buffer.from(bigIntToUnsignedBytes(slot.g)), encoding || undefined);
        },
      },
      getPublicKey: {
        writable: true,
        configurable: true,
        value: function getPublicKey(this: object, encoding?: unknown) {
          const slot = requireDh(map, this, clsName);
          if (slot.pub === undefined) {
            throw Object.assign(new Error('No public key - did you forget to generate one?'), {
              code: 'ERR_CRYPTO_INVALID_STATE',
            });
          }
          return encodeOutput(Buffer.from(bigIntToUnsignedBytes(slot.pub)), encoding || undefined);
        },
      },
      getPrivateKey: {
        writable: true,
        configurable: true,
        value: function getPrivateKey(this: object, encoding?: unknown) {
          const slot = requireDh(map, this, clsName);
          if (slot.priv === undefined) {
            throw Object.assign(new Error('No private key - did you forget to generate one?'), {
              code: 'ERR_CRYPTO_INVALID_STATE',
            });
          }
          return encodeOutput(Buffer.from(bigIntToUnsignedBytes(slot.priv)), encoding || undefined);
        },
      },
    });
  }

  const DiffieHellmanGroupFn = function DiffieHellmanGroup(this: unknown, name: unknown) {
    if (!(this instanceof DiffieHellmanGroupFn)) {
      // Invariant: DiffieHellmanGroupFn is a callable constructor function.
      return new (
        DiffieHellmanGroupFn as unknown as new (
          n: unknown,
        ) => DiffieHellmanGroupInstance
      )(name);
    }
    const groupName = validateString(name, 'groupName');
    if (!Object.prototype.hasOwnProperty.call(MODP_GROUP_PRIMES_HEX, groupName)) {
      throw Object.assign(new Error('Unknown DH group'), {
        code: 'ERR_CRYPTO_UNKNOWN_DH_GROUP',
      });
    }
    const p = BigInt(`0x${MODP_GROUP_PRIMES_HEX[groupName]}`);
    dhgSlots.set(this, { p, g: 2n, priv: undefined, pub: undefined, verifyError: 0 });
    Object.defineProperty(this, 'verifyError', {
      value: 0,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  };
  installSharedDhPrototype(DiffieHellmanGroupFn.prototype, dhgSlots, 'DiffieHellmanGroup');

  // Invariant: prototype methods defined above match DiffieHellmanGroupInstance.
  const DiffieHellmanGroup = DiffieHellmanGroupFn as unknown as DiffieHellmanGroupConstructor;

  const DiffieHellmanFn = function DiffieHellman(
    this: unknown,
    sizeOrKey: unknown,
    keyEncoding?: unknown,
    generator?: unknown,
    genEncoding?: unknown,
  ) {
    if (!(this instanceof DiffieHellmanFn)) {
      // Invariant: DiffieHellmanFn is a callable constructor function.
      return new (
        DiffieHellmanFn as unknown as new (
          s: unknown,
          ke?: unknown,
          g?: unknown,
          ge?: unknown,
        ) => DiffieHellmanInstance
      )(sizeOrKey, keyEncoding, generator, genEncoding);
    }

    if (
      typeof sizeOrKey !== 'number' &&
      typeof sizeOrKey !== 'string' &&
      viewBytes(sizeOrKey) === undefined
    ) {
      throw invalidArgType(
        'sizeOrKey',
        typeList(['number', 'string'], ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView']),
        sizeOrKey,
      );
    }

    let actualKeyEnc = keyEncoding;
    let actualGen = generator;
    let actualGenEnc = genEncoding;

    if (typeof sizeOrKey === 'number') {
      validateInteger(sizeOrKey, 'sizeOrKey', -0x80000000, 0x7fffffff);
      actualGen = actualKeyEnc;
      actualKeyEnc = undefined;
      actualGenEnc = undefined;
      if (actualGen !== undefined && typeof actualGen !== 'number') {
        throw Object.assign(new TypeError('Second argument must be an int32'), {
          code: 'ERR_INVALID_ARG_TYPE',
        });
      }
    } else if (
      actualKeyEnc !== undefined &&
      (typeof actualKeyEnc !== 'string' ||
        (actualKeyEnc !== 'buffer' &&
          (textEncoding(actualKeyEnc) === undefined || textEncoding(actualKeyEnc) === 'buffer')))
    ) {
      actualGenEnc = actualGen;
      actualGen = actualKeyEnc;
      actualKeyEnc = undefined;
    }

    let g = 2n;
    if (actualGen !== undefined) {
      if (typeof actualGen === 'number') {
        validateInteger(actualGen, 'generator', -0x80000000, 0x7fffffff);
        // Historical node/openssl: numeric 0 (and -0) defaults to DH_GENERATOR_2.
        g = actualGen === 0 ? 2n : BigInt(actualGen);
      } else if (typeof actualGen === 'string' || viewBytes(actualGen) !== undefined) {
        g = bytesToBigInt(toInputBytes(actualGen, 'generator', actualGenEnc));
      } else {
        throw invalidArgType(
          'generator',
          typeList(['number', 'string'], ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView']),
          actualGen,
        );
      }
    }

    let p: bigint;
    let verifyError: number;
    if (typeof sizeOrKey === 'number') {
      if (sizeOrKey < 16) throw modTooSmall();
      if (g < 2n) throw badGenerator();
      p = generateDhSafePrime(sizeOrKey, g);
      verifyError = sizeOrKey < 512 ? 128 : 0;
    } else {
      const pBytes = toInputBytes(sizeOrKey, 'sizeOrKey', actualKeyEnc);
      if (g < 2n) throw badGenerator();
      p = bytesToBigInt(pBytes);
      if (bitLengthBigInt(p) > MAX_DH_BITS || bitLengthBigInt(g) > MAX_DH_BITS) {
        throw Object.assign(new Error('modulus or value too large'), {
          code: 'ERR_OSSL_DH_MODULUS_TOO_LARGE',
        });
      }
      if (bitLengthBigInt(p) >= 512 && g >= p) throw badGenerator();
      verifyError = checkDhParams(p, g);
    }

    dhSlots.set(this, { p, g, priv: undefined, pub: undefined, verifyError });
    Object.defineProperty(this, 'verifyError', {
      value: verifyError,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  };

  installSharedDhPrototype(DiffieHellmanFn.prototype, dhSlots, 'DiffieHellman');
  Object.defineProperties(DiffieHellmanFn.prototype, {
    setPublicKey: {
      writable: true,
      configurable: true,
      value: function setPublicKey(this: object, publicKey: unknown, encoding?: unknown) {
        const slot = requireDh(dhSlots, this, 'DiffieHellman');
        const bytes = toInputBytes(publicKey, 'publicKey', encoding);
        slot.pub = bytesToBigInt(bytes);
        return this;
      },
    },
    setPrivateKey: {
      writable: true,
      configurable: true,
      value: function setPrivateKey(this: object, privateKey: unknown, encoding?: unknown) {
        const slot = requireDh(dhSlots, this, 'DiffieHellman');
        const bytes = toInputBytes(privateKey, 'privateKey', encoding);
        slot.priv = bytesToBigInt(bytes);
        return this;
      },
    },
  });

  // Invariant: prototype methods defined above match DiffieHellmanInstance.
  const DiffieHellman = DiffieHellmanFn as unknown as DiffieHellmanConstructor;

  function createDiffieHellman(
    sizeOrKey: number | string | ArrayBufferView,
    keyEncoding?: unknown,
    generator?: unknown,
    genEncoding?: unknown,
  ): DiffieHellmanInstance {
    return new DiffieHellman(sizeOrKey, keyEncoding, generator, genEncoding);
  }

  function createDiffieHellmanGroup(name: string): DiffieHellmanGroupInstance {
    return new DiffieHellmanGroup(name);
  }

  function getDiffieHellman(groupName: string): DiffieHellmanGroupInstance {
    return new DiffieHellmanGroup(groupName);
  }

  function diffieHellman(options: unknown): Buffer {
    validateObject(options, 'options');
    const privObj = options.privateKey;
    const pubObj = options.publicKey;
    if (!isKeyObject(privObj)) {
      throw invalidArgType('options.privateKey', 'an instance of KeyObject', privObj);
    }
    if (!isKeyObject(pubObj)) {
      throw invalidArgType('options.publicKey', 'an instance of KeyObject', pubObj);
    }
    const privInsp = inspectKeyObjectSlot(privObj);
    const pubInsp = inspectKeyObjectSlot(pubObj);
    if (privInsp.kind !== 'private') {
      throw Object.assign(
        new TypeError(`Invalid key object type ${privInsp.kind}, expected private.`),
        { code: 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE' },
      );
    }
    if (pubInsp.kind !== 'public') {
      throw Object.assign(
        new TypeError(`Invalid key object type ${pubInsp.kind}, expected public.`),
        { code: 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE' },
      );
    }
    const privData = privInsp.privateData;
    const pubData = pubInsp.publicData;
    const privType = privData?.kind ?? privInsp.nonExtractableType ?? 'unknown';
    const pubType = pubData?.kind ?? pubInsp.nonExtractableType ?? 'unknown';

    const dhTypes = new Set(['dh', 'ec', 'x25519', 'x448']);
    if (privType !== pubType || !dhTypes.has(privType)) {
      throw nodeError(
        Error,
        'ERR_CRYPTO_INCOMPATIBLE_KEY',
        `Incompatible key types for Diffie-Hellman: ${privType} and ${pubType}`,
      );
    }
    if (!privData || !pubData) {
      throw Object.assign(
        new Error('Synchronous crypto.diffieHellman requires extractable KeyObjects'),
        { code: 'ENOSYS' },
      );
    }

    if (privData.kind === 'x25519' && pubData.kind === 'x25519') {
      return x25519SharedSecret(privData.d, pubData.x);
    }

    if (privData.kind === 'ec' && pubData.kind === 'ec') {
      if (privData.namedCurve !== pubData.namedCurve) {
        throw Object.assign(
          new Error('error:1C8000CB:Provider routines::mismatching domain parameters'),
          { code: 'ERR_OSSL_MISMATCHING_DOMAIN_PARAMETERS' },
        );
      }
      const curve = EC_FULL_CURVES[privData.namedCurve];
      const d = bytesToBigInt(privData.d);
      const qx = bytesToBigInt(pubData.x);
      const qy = bytesToBigInt(pubData.y);
      const shared = jacobianMul(curve, qx, qy, d);
      if (!shared) {
        throw Object.assign(new Error('Failed to compute ECDH key'), {
          code: 'ERR_CRYPTO_OPERATION_FAILED',
        });
      }
      return Buffer.from(bigIntToUnsignedBytes(shared[0], curve.coordBytes));
    }

    if (privData.kind === 'dh' && pubData.kind === 'dh') {
      if (privData.p !== pubData.p || privData.g !== pubData.g) {
        throw Object.assign(
          new Error('error:1C8000CB:Provider routines::mismatching domain parameters'),
          { code: 'ERR_OSSL_MISMATCHING_DOMAIN_PARAMETERS' },
        );
      }
      if (
        bitLengthBigInt(privData.p) > MAX_DH_BITS ||
        privData.x <= 0n ||
        privData.x >= privData.p ||
        pubData.y <= 1n ||
        pubData.y >= privData.p - 1n
      ) {
        throw Object.assign(new Error('Supplied key is invalid for this prime'), {
          code: 'ERR_CRYPTO_OPERATION_FAILED',
        });
      }
      const secret = modPow(pubData.y, privData.x, privData.p);
      const pByteLen = Math.ceil(bitLengthBigInt(privData.p) / 8);
      return bigIntFixedPaddedBuffer(secret, pByteLen);
    }

    throw nodeError(
      Error,
      'ERR_CRYPTO_INCOMPATIBLE_KEY',
      `Incompatible key types for Diffie-Hellman: ${privType} and ${pubType}`,
    );
  }

  // --- ECDH ---
  const ecdhSlots = new WeakMap<object, EcdhSlot>();
  const requireEcdh = (self: object): EcdhSlot => {
    const s = ecdhSlots.get(self);
    if (!s) {
      throw Object.assign(new TypeError('The "this" argument must be an instance of ECDH'), {
        code: 'ERR_INVALID_THIS',
      });
    }
    return s;
  };

  const ECDHFn = function ECDH(this: unknown, curve: unknown) {
    if (!(this instanceof ECDHFn)) {
      // Invariant: ECDHFn is a callable constructor function.
      return new (ECDHFn as unknown as new (c: unknown) => ECDHInstance)(curve);
    }
    const curveName = resolveStrictEcdhCurve(curve);
    ecdhSlots.set(this, { curveName, priv: undefined, pub: undefined });
  };

  Object.defineProperties(ECDHFn.prototype, {
    computeSecret: {
      writable: true,
      configurable: true,
      value: function computeSecret(
        this: object,
        otherPublicKey: unknown,
        inputEncoding?: unknown,
        outputEncoding?: unknown,
      ) {
        const slot = requireEcdh(this);
        const peerBytes = toInputBytes(otherPublicKey, 'otherPublicKey', inputEncoding);
        const curve = EC_FULL_CURVES[slot.curveName];
        if (slot.priv !== undefined && slot.pub) {
          const expected = jacobianMul(curve, curve.gx, curve.gy, slot.priv);
          if (!expected || expected[0] !== slot.pub[0] || expected[1] !== slot.pub[1]) {
            throw Object.assign(new RangeError('Invalid key pair'), {
              code: 'ERR_CRYPTO_INVALID_KEYPAIR',
            });
          }
        }
        let qx: bigint;
        let qy: bigint;
        try {
          [qx, qy] = decodeEcPointAnyCurve(curve, peerBytes);
        } catch {
          throw Object.assign(new Error('Public key is not valid for specified curve'), {
            code: 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY',
          });
        }
        if (slot.priv === undefined) {
          throw Object.assign(new Error('Failed to compute ECDH key'), {
            code: 'ERR_CRYPTO_OPERATION_FAILED',
          });
        }
        const shared = jacobianMul(curve, qx, qy, slot.priv);
        if (!shared) {
          throw Object.assign(new Error('Failed to compute ECDH key'), {
            code: 'ERR_CRYPTO_OPERATION_FAILED',
          });
        }
        const out = Buffer.from(bigIntToUnsignedBytes(shared[0], curve.coordBytes));
        return encodeOutput(out, outputEncoding || undefined);
      },
    },
    setPrivateKey: {
      writable: true,
      configurable: true,
      value: function setPrivateKey(this: object, privateKey: unknown, encoding?: unknown) {
        const slot = requireEcdh(this);
        const curve = EC_FULL_CURVES[slot.curveName];
        const bytes = toInputBytes(privateKey, 'privateKey', encoding);
        const d = bytesToBigInt(bytes);
        if (d < 1n || d >= curve.n) {
          throw Object.assign(new Error('Private key is not valid for specified curve.'), {
            code: 'ERR_CRYPTO_OPERATION_FAILED',
          });
        }
        const pub = jacobianMul(curve, curve.gx, curve.gy, d);
        if (!pub) {
          throw Object.assign(new Error('Private key is not valid for specified curve.'), {
            code: 'ERR_CRYPTO_OPERATION_FAILED',
          });
        }
        slot.priv = d;
        slot.pub = pub;
        return this;
      },
    },
    setPublicKey: {
      writable: true,
      configurable: true,
      value: function setPublicKey(this: object, publicKey: unknown, encoding?: unknown) {
        const slot = requireEcdh(this);
        const curve = EC_FULL_CURVES[slot.curveName];
        const bytes = toInputBytes(publicKey, 'publicKey', encoding);
        try {
          slot.pub = decodeEcPointAnyCurve(curve, bytes);
        } catch {
          throw Object.assign(new Error('Failed to convert Buffer to EC_POINT'), {
            code: 'ERR_CRYPTO_OPERATION_FAILED',
          });
        }
        return this;
      },
    },
    getPrivateKey: {
      writable: true,
      configurable: true,
      value: function getPrivateKey(this: object, encoding?: unknown) {
        const slot = requireEcdh(this);
        if (slot.priv === undefined) {
          throw Object.assign(new Error('Failed to get ECDH private key'), {
            code: 'ERR_CRYPTO_OPERATION_FAILED',
          });
        }
        return encodeOutput(Buffer.from(bigIntToUnsignedBytes(slot.priv)), encoding || undefined);
      },
    },
    generateKeys: {
      writable: true,
      configurable: true,
      value: function generateKeys(this: object, encoding?: unknown, format?: unknown) {
        const slot = requireEcdh(this);
        const fmt = resolvePointFormat(format);
        const curve = EC_FULL_CURVES[slot.curveName];
        const byteLen = curve.coordBytes;
        const topBits = byteLen * 8 - bitLengthBigInt(curve.n);
        const topMask = topBits > 0 ? 0xff >>> topBits : 0xff;
        const buf = new Uint8Array(byteLen);
        for (;;) {
          browserGetRandomValues(buf);
          buf[0] &= topMask;
          const d = bytesToBigInt(buf);
          if (d >= 1n && d < curve.n) {
            const pub = jacobianMul(curve, curve.gx, curve.gy, d);
            if (pub) {
              slot.priv = d;
              slot.pub = pub;
              const encoded = encodeEcPointBytes(curve, pub[0], pub[1], fmt);
              return encodeOutput(encoded, encoding || undefined);
            }
          }
        }
      },
    },
    getPublicKey: {
      writable: true,
      configurable: true,
      value: function getPublicKey(this: object, encoding?: unknown, format?: unknown) {
        const slot = requireEcdh(this);
        const fmt = resolvePointFormat(format);
        if (!slot.pub) {
          throw Object.assign(new Error('Failed to get ECDH public key'), {
            code: 'ERR_CRYPTO_OPERATION_FAILED',
          });
        }
        const curve = EC_FULL_CURVES[slot.curveName];
        const encoded = encodeEcPointBytes(curve, slot.pub[0], slot.pub[1], fmt);
        return encodeOutput(encoded, encoding || undefined);
      },
    },
  });

  Object.defineProperty(ECDHFn, 'convertKey', {
    writable: true,
    configurable: true,
    enumerable: true,
    value: function convertKey(
      key: unknown,
      curve: unknown,
      inputEncoding?: unknown,
      outputEncoding?: unknown,
      format?: unknown,
    ): Buffer | string {
      if (typeof key !== 'string' && viewBytes(key) === undefined) {
        throw invalidArgType('key', bufOrStringTypes, key);
      }
      const curveName = resolveStrictEcdhCurve(curve);
      const fmt = resolvePointFormat(format);
      const curveParams = EC_FULL_CURVES[curveName];
      const inBytes = toInputBytes(key, 'key', inputEncoding);
      if (outputEncoding && outputEncoding !== 'buffer') {
        const tn = textEncoding(outputEncoding);
        if (tn === undefined || tn === 'buffer') {
          throw Object.assign(new TypeError(`Unknown encoding: ${String(outputEncoding)}`), {
            code: 'ERR_UNKNOWN_ENCODING',
          });
        }
      }
      let x: bigint;
      let y: bigint;
      try {
        [x, y] = decodeEcPointAnyCurve(curveParams, inBytes);
      } catch {
        throw Object.assign(new Error('Failed to convert Buffer to EC_POINT'), {
          code: 'ERR_CRYPTO_OPERATION_FAILED',
        });
      }
      const out = encodeEcPointBytes(curveParams, x, y, fmt);
      return encodeOutput(out, outputEncoding);
    },
  });

  // Invariant: prototype and static convertKey defined above match ECDHConstructor.
  const ECDH = ECDHFn as unknown as ECDHConstructor;

  function createECDH(curve: string): ECDHInstance {
    return new ECDH(curve);
  }

  function getCurves(): string[] {
    return [...SUPPORTED_ECDH_CURVES];
  }

  return {
    DiffieHellman,
    DiffieHellmanGroup,
    createDiffieHellman,
    createDiffieHellmanGroup,
    getDiffieHellman,
    diffieHellman,
    ECDH,
    createECDH,
    getCurves,
  };
}
