import {
  invalidArgType,
  outOfRange,
  typeList,
  validateInteger,
  viewBytes,
  wrapCallback,
} from './crypto-args';
import { bytesToBigInt, modPow } from './crypto-asn1';

const fill = globalThis.crypto.getRandomValues.bind(globalThis.crypto);

// Upper bounds for pure-JS BigInt generation/primality work to prevent DoS / runaway sync work in the guest isolate.
const MAX_GENERATE_BITS = 16384;
const MAX_BIGNUM_BYTES = 8192;

const SMALL_PRIMES: readonly bigint[] = (() => {
  const limit = 2000;
  const sieve = new Uint8Array(limit + 1);
  const out: bigint[] = [];
  for (let i = 2; i <= limit; i++) {
    if (sieve[i] === 0) {
      out.push(BigInt(i));
      for (let j = i * i; j <= limit; j += i) {
        sieve[j] = 1;
      }
    }
  }
  return out;
})();

const FIXED_BASES: readonly bigint[] = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];

function fillRandomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += 65536) {
    fill(out.subarray(offset, Math.min(offset + 65536, length)));
  }
  return out;
}

function randomBaseBelow(nMinusOne: bigint, byteLen: number): bigint {
  const range = nMinusOne - 2n;
  if (range <= 1n) return 2n;
  const raw = bytesToBigInt(fillRandomBytes(byteLen));
  return 2n + (raw % range);
}

function millerRabinWitness(
  a: bigint,
  d: bigint,
  s: number,
  n: bigint,
  nMinusOne: bigint,
): boolean {
  let x = modPow(a, d, n);
  if (x === 1n || x === nMinusOne) return true;
  for (let r = 1; r < s; r++) {
    x = (x * x) % n;
    if (x === nMinusOne) return true;
    if (x === 1n) return false;
  }
  return false;
}

export function isProbablePrime(n: bigint, checks = 0): boolean {
  if (n < 2n) return false;
  if (n === 2n || n === 3n) return true;
  if ((n & 1n) === 0n) return false;

  for (let i = 1; i < SMALL_PRIMES.length; i++) {
    const p = SMALL_PRIMES[i]!;
    if (n === p) return true;
    if (n % p === 0n) return false;
    if (p * p > n) return true;
  }

  const nMinusOne = n - 1n;
  let d = nMinusOne;
  let s = 0;
  while ((d & 1n) === 0n) {
    d >>= 1n;
    s++;
  }

  // First run the first 12 prime bases (deterministic for all 64-bit unsigned integers).
  for (const base of FIXED_BASES) {
    if (base >= nMinusOne) break;
    if (!millerRabinWitness(base, d, s, n, nMinusOne)) {
      return false;
    }
  }

  const extraRounds = checks > 0 ? Math.min(checks, 256) : n > 1n << 64n ? 16 : 0;
  if (extraRounds > 0 && nMinusOne > 40n) {
    const byteLen = Math.max(8, Math.ceil(n.toString(16).length / 2));
    for (let i = 0; i < extraRounds; i++) {
      const a = randomBaseBelow(nMinusOne, byteLen);
      if (!millerRabinWitness(a, d, s, n, nMinusOne)) {
        return false;
      }
    }
  }
  return true;
}

function isSafePrimeCandidate(p: bigint): boolean {
  if (p === 5n) return true;
  if (p < 5n || (p & 3n) !== 3n) return false;
  // Simultaneous small-prime sieve on p and q = (p - 1) / 2 (where q % r === 0 <=> p % r === 1).
  for (let i = 1; i < SMALL_PRIMES.length; i++) {
    const r = SMALL_PRIMES[i]!;
    if (r * r > p) break;
    const rem = p % r;
    if (rem === 0n || rem === 1n) {
      if (rem === 1n && (p - 1n) / 2n === r) continue;
      return false;
    }
  }
  const q = (p - 1n) >> 1n;
  if (q > 1n << 64n) {
    if (modPow(2n, q - 1n, q) !== 1n || modPow(2n, p - 1n, p) !== 1n) return false;
  }
  return isProbablePrime(q, 0) && isProbablePrime(p, 0);
}

const candidateExpectedTypes = typeList(
  ['bigint'],
  ['ArrayBuffer', 'TypedArray', 'Buffer', 'DataView'],
);

function bignumTooLong(): Error {
  return Object.assign(new Error('error:01800072:bignum routines::bignum too long'), {
    code: 'ERR_OSSL_BN_BIGNUM_TOO_LONG',
  });
}

function parseCandidateOrModulus(value: unknown, name: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw outOfRange(name, '>= 0', `${value}n`);
    }
    if (value >> BigInt(MAX_BIGNUM_BYTES * 8) > 0n) throw bignumTooLong();
    return value;
  }
  const bytes = viewBytes(value);
  if (bytes === undefined) {
    throw invalidArgType(name, candidateExpectedTypes, value);
  }
  // Ignore leading zero bytes so over-padded but small values still parse.
  let start = 0;
  while (start < bytes.byteLength && bytes[start] === 0) start++;
  if (bytes.byteLength - start > MAX_BIGNUM_BYTES) throw bignumTooLong();
  return start === bytes.byteLength ? 0n : bytesToBigInt(bytes.subarray(start));
}

function validatePlainOptions(options: unknown): Record<string, unknown> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw invalidArgType('options', 'of type object', options);
  }
  return options as Record<string, unknown>;
}

function validateBooleanField(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw invalidArgType(name, 'of type boolean', value);
  }
  return value;
}

function bitsTooSmallError(): Error {
  return new Error('error:01800076:bignum routines::bits too small');
}

function invalidOptionRange(msg: string): RangeError {
  return Object.assign(new RangeError(msg), { code: 'ERR_OUT_OF_RANGE' });
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function bigIntToPrimeArrayBuffer(value: bigint): ArrayBuffer {
  const hex = value.toString(16);
  const padded = hex.length % 2 === 1 ? `0${hex}` : hex;
  const byteLen = padded.length / 2;
  const ab = new ArrayBuffer(byteLen);
  const out = new Uint8Array(ab);
  for (let i = 0; i < byteLen; i++) {
    out[i] = Number.parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return ab;
}

/** Sync pre-validation (runs before async dispatch, as OpenSSL / node binding does). */
function validateAddRem(
  size: number,
  addVal: bigint | undefined,
  remVal: bigint | undefined,
): void {
  if (addVal === undefined || addVal === 0n) return;
  if (remVal !== undefined && remVal >= addVal) throw invalidOptionRange('invalid options.rem');
  if (size <= MAX_BIGNUM_BYTES * 8 && addVal >= 1n << BigInt(size)) {
    throw invalidOptionRange('invalid options.add');
  }
}

export function generatePrimeCore(
  size: number,
  safe: boolean,
  addVal: bigint | undefined,
  remVal: bigint | undefined,
): bigint {
  if (size < 2) throw bitsTooSmallError();
  if (addVal === 0n) throw new Error('error:01800067:bignum routines::div by zero');
  if (size > MAX_GENERATE_BITS) throw bignumTooLong();
  const upperBound = 1n << BigInt(size);
  const lowerBound = 1n << BigInt(size - 1);

  if (addVal === undefined) {
    if (safe) {
      // Top-two-bits-set rule leaves no safe prime in 2/4/5 bits (e.g. 5-bit min 24 skips 23).
      if (size <= 5 && size !== 3) throw bitsTooSmallError();
      if (size === 3) return 7n;
    } else if (size === 2) {
      return 3n;
    } else if (size === 3) {
      return 7n;
    }

    const byteLen = Math.ceil(size / 8);
    const topMaskBits = size % 8 === 0 ? 8 : size % 8;
    const topByteMask = (1 << topMaskBits) - 1;
    // OpenSSL sets the top two bits of generated primes so p*q has exact 2*size bits.
    const minWithTopTwo = lowerBound | (1n << BigInt(size - 2));

    for (let outer = 0; outer < 1_000_000; outer++) {
      const randBytes = fillRandomBytes(byteLen);
      randBytes[0]! &= topByteMask;
      let candidate = bytesToBigInt(randBytes) | minWithTopTwo | (safe ? 3n : 1n);
      const step = safe ? 4n : 2n;
      let iters = 0;
      while (candidate < upperBound && iters < 4096) {
        if (safe ? isSafePrimeCandidate(candidate) : isProbablePrime(candidate, 0)) {
          return candidate;
        }
        candidate += step;
        iters++;
      }
    }
    throw bitsTooSmallError();
  }

  // Constrained generation: p % addVal === targetRem.
  const targetRem = remVal !== undefined ? remVal : (safe ? 3n : 1n) % addVal;
  const g = gcdBigInt(addVal, targetRem === 0n ? addVal : targetRem);
  if (g > 1n && lowerBound > g) {
    throw new Error('error:01800065:bignum routines::bad reciprocal');
  }
  // Early impossibility check for forced even > 2 and trivial safe conflicts.
  if (size > 2 && (addVal & 1n) === 0n && (targetRem & 1n) === 0n) {
    throw new Error('error:01800065:bignum routines::bad reciprocal');
  }
  if (safe && size > 3) {
    if ((addVal & 3n) === 0n && (targetRem & 3n) !== 3n) {
      throw new Error('error:01800065:bignum routines::bad reciprocal');
    }
    const gq = gcdBigInt(addVal, targetRem === 1n ? addVal : targetRem - 1n);
    // Any odd factor of gq divides p-1 and thus q; bad if q > gq odd part.
    let oddGq = gq;
    while (oddGq > 0n && (oddGq & 1n) === 0n) oddGq >>= 1n;
    if (oddGq > 1n && lowerBound >> 1n > oddGq) {
      throw new Error('error:01800065:bignum routines::bad reciprocal');
    }
  }

  // For tiny sizes 2 is a valid prime even though it's even.
  if (size === 2 && !safe && 2n % addVal === targetRem) {
    if (3n % addVal !== targetRem || (fillRandomBytes(1)[0]! & 1) === 0) return 2n;
  }

  const byteLen = Math.ceil(size / 8);
  const topMaskBits = size % 8 === 0 ? 8 : size % 8;
  const topByteMask = (1 << topMaskBits) - 1;
  const maxOuter = size <= 16 ? 64 : safe ? 200_000 : 8192;

  for (let outer = 0; outer < maxOuter; outer++) {
    const randBytes = fillRandomBytes(byteLen);
    randBytes[0]! &= topByteMask;
    let candidate =
      size <= 16 && outer === maxOuter - 1 ? lowerBound : bytesToBigInt(randBytes) | lowerBound;
    const curRem = candidate % addVal;
    const delta = targetRem >= curRem ? targetRem - curRem : addVal - (curRem - targetRem);
    candidate += delta;
    if ((candidate & 1n) === 0n) {
      if ((addVal & 1n) === 0n) break;
      candidate += addVal;
    }
    const step = (addVal & 1n) === 1n ? addVal * 2n : addVal;
    let iters = 0;
    const maxInner = size <= 16 ? 100_000 : 4096;
    while (candidate < upperBound && iters < maxInner) {
      if (safe ? isSafePrimeCandidate(candidate) : isProbablePrime(candidate, 0)) {
        return candidate;
      }
      candidate += step;
      iters++;
    }
  }
  throw bitsTooSmallError();
}

export function createPrimes(
  retain: () => () => void,
  schedule: (cb: () => void) => void = queueMicrotask,
) {
  function checkPrimeSync(candidate: unknown, options: unknown = {}): boolean {
    const n = parseCandidateOrModulus(candidate, 'candidate');
    const opts = validatePlainOptions(options);
    const checksRaw = opts.checks === undefined ? 0 : opts.checks;
    const checks = validateInteger(checksRaw, 'options.checks', 0, 0x7fffffff);
    return isProbablePrime(n, checks);
  }

  function checkPrime(candidate: unknown, optionsArg?: unknown, callbackArg?: unknown): void {
    const n = parseCandidateOrModulus(candidate, 'candidate');
    let options: unknown = optionsArg === undefined ? {} : optionsArg;
    let callback: unknown = callbackArg;
    if (typeof optionsArg === 'function') {
      callback = optionsArg;
      options = {};
    }
    if (typeof callback !== 'function') {
      throw invalidArgType('callback', 'of type function', callback);
    }
    const opts = validatePlainOptions(options);
    const checksRaw = opts.checks === undefined ? 0 : opts.checks;
    const checks = validateInteger(checksRaw, 'options.checks', 0, 0x7fffffff);

    const done = wrapCallback(
      callback as (this: object, err: Error | undefined, result?: boolean) => void,
    );
    const release = retain();
    schedule(() => {
      let res: boolean | undefined;
      let failure: Error | undefined;
      try {
        res = isProbablePrime(n, checks);
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
      }
      try {
        if (failure) Reflect.apply(done, {}, [failure]);
        else Reflect.apply(done, {}, [undefined, res]);
      } finally {
        release();
      }
    });
  }

  function parseGenerateOptions(options: unknown): {
    safe: boolean;
    bigint: boolean;
    addVal: bigint | undefined;
    remVal: bigint | undefined;
  } {
    const opts = validatePlainOptions(options);
    const safe = validateBooleanField(opts.safe === undefined ? false : opts.safe, 'options.safe');
    const bigint = validateBooleanField(
      opts.bigint === undefined ? false : opts.bigint,
      'options.bigint',
    );
    const addRaw = opts.add;
    const remRaw = opts.rem;
    const addVal =
      addRaw !== undefined ? parseCandidateOrModulus(addRaw, 'options.add') : undefined;
    const remVal =
      remRaw !== undefined ? parseCandidateOrModulus(remRaw, 'options.rem') : undefined;
    return { safe, bigint, addVal, remVal };
  }

  function generatePrimeSync(sizeArg: unknown, options: unknown = {}): ArrayBuffer | bigint {
    const size = validateInteger(sizeArg, 'size', 1, 0x7fffffff);
    const { safe, bigint, addVal, remVal } = parseGenerateOptions(options);
    validateAddRem(size, addVal, remVal);
    const prime = generatePrimeCore(size, safe, addVal, remVal);
    return bigint ? prime : bigIntToPrimeArrayBuffer(prime);
  }

  function generatePrime(sizeArg: unknown, optionsArg?: unknown, callbackArg?: unknown): void {
    const size = validateInteger(sizeArg, 'size', 1, 0x7fffffff);
    let options: unknown = optionsArg === undefined ? {} : optionsArg;
    let callback: unknown = callbackArg;
    if (typeof optionsArg === 'function') {
      callback = optionsArg;
      options = {};
    }
    if (typeof callback !== 'function') {
      throw invalidArgType('callback', 'of type function', callback);
    }
    const { safe, bigint, addVal, remVal } = parseGenerateOptions(options);
    validateAddRem(size, addVal, remVal);

    const done = wrapCallback(
      callback as (this: object, err: Error | undefined, result?: ArrayBuffer | bigint) => void,
    );
    const release = retain();
    schedule(() => {
      let out: ArrayBuffer | bigint | undefined;
      let failure: Error | undefined;
      try {
        const prime = generatePrimeCore(size, safe, addVal, remVal);
        out = bigint ? prime : bigIntToPrimeArrayBuffer(prime);
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
      }
      try {
        if (failure) Reflect.apply(done, {}, [failure]);
        else Reflect.apply(done, {}, [undefined, out]);
      } finally {
        release();
      }
    });
  }

  return { checkPrime, checkPrimeSync, generatePrime, generatePrimeSync };
}
