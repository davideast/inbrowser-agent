import { Buffer } from 'buffer';
import type { Transform } from 'stream';
import * as stream from 'readable-stream/lib/stream.js';
import {
  decodeText,
  encodeText,
  invalidArgType,
  resolveDigest,
  stringBytes,
  stripStreamEncoding,
  textEncoding,
  typeList,
  validateInteger,
  validateString,
  viewBytes,
} from './crypto-args';
import { type DigestHandle, type DigestName, makeDigestHandle } from './crypto-digest';
import { fipsDigestError, fipsEnabled } from './crypto-fips';
import { encodeOutput, validateOutputEncoding } from './crypto-hmac';

const algorithms: DigestName[] = ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512'];
const dataTypes = typeList(['string'], ['Buffer', 'TypedArray', 'DataView']);

function finalizedError(): Error {
  return Object.assign(new Error('Digest already called'), {
    code: 'ERR_CRYPTO_HASH_FINALIZED',
  });
}

function updateFailedError(): Error {
  return Object.assign(new Error('Hash update failed'), {
    code: 'ERR_CRYPTO_HASH_UPDATE_FAILED',
  });
}

function finalError(): Error {
  return Object.assign(new Error('error:030000BC:digital envelope routines::final error'), {
    library: 'digital envelope routines',
    reason: 'final error',
    code: 'ERR_OSSL_EVP_FINAL_ERROR',
  });
}

function notXofError(): Error {
  return Object.assign(
    new Error('error:030000B2:digital envelope routines::not XOF or invalid length'),
    {
      library: 'digital envelope routines',
      reason: 'not XOF or invalid length',
      code: 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH',
    },
  );
}

function updateBytes(data: unknown, encoding: unknown): Uint8Array {
  if (typeof data === 'string') {
    const name = textEncoding(encoding);
    if (name === 'hex' && data.length % 2 !== 0) {
      throw Object.assign(
        new TypeError(
          `The argument 'encoding' is invalid for data of length ${data.length}. Received '${String(encoding)}'`,
        ),
        { code: 'ERR_INVALID_ARG_VALUE' },
      );
    }
    return decodeText(data, name ?? 'utf8');
  }
  if (!ArrayBuffer.isView(data)) {
    throw invalidArgType('data', dataTypes, data);
  }
  const bytes = viewBytes(data);
  if (!bytes) {
    throw invalidArgType('data', dataTypes, data);
  }
  return bytes;
}

class CloneSource {
  constructor(
    readonly algName: DigestName,
    readonly size: number,
    readonly handle: DigestHandle | null,
  ) {}
}

interface HashState {
  algName: DigestName;
  size: number;
  /** null once the underlying handle has been finalized (digest or _flush). */
  handle: DigestHandle | null;
  /** Cached output, cleared by digest()/end() for GC or missing on post-flush copies. */
  cached: Buffer | null;
  /** Node's JS-level kFinalized (set by digest(), not _flush). */
  finalized: boolean;
}

function finalizeHandle(state: HashState): Buffer {
  if (state.handle) {
    const out = state.handle.digest();
    state.handle = null;
    state.cached = out;
    return out;
  }
  if (state.cached) return state.cached;
  throw finalError();
}

export interface HashInstance extends Transform {
  update(data: string | ArrayBufferView, inputEncoding?: BufferEncoding): this;
  digest(): Buffer;
  digest(encoding: BufferEncoding): string;
  digest(encoding?: unknown): Buffer | string;
  copy(options?: unknown): HashInstance;
}

export interface HashConstructor {
  new (algorithm: string, options?: unknown): HashInstance;
  (algorithm: string, options?: unknown): HashInstance;
  prototype: HashInstance;
}

export function createHashClass(
  TransformClass: typeof Transform,
  onDeprecatedHashCtor?: () => void,
): {
  Hash: HashConstructor;
  createHash: (algorithm: string, options?: unknown) => HashInstance;
} {
  let internalCall = false;
  const states = new WeakMap<object, HashState>();
  const stateOf = (self: object): HashState => {
    const s = states.get(self);
    if (!s) {
      throw Object.assign(new TypeError('The "this" argument must be an instance of Hash'), {
        code: 'ERR_INVALID_THIS',
      });
    }
    return s;
  };

  const HashFn = function Hash(this: unknown, algorithm: unknown, options?: unknown) {
    const isCopy = algorithm instanceof CloneSource;
    if (!internalCall && !isCopy) {
      onDeprecatedHashCtor?.();
    }
    if (!(this instanceof HashFn)) {
      const prev = internalCall;
      internalCall = true;
      try {
        // Invariant: HashFn is a callable constructor function.
        return new (HashFn as unknown as new (alg: unknown, opts?: unknown) => HashInstance)(
          algorithm,
          options,
        );
      } finally {
        internalCall = prev;
      }
    }
    let algName: DigestName;
    let size: number;
    let handle: DigestHandle | null;

    const rawXof =
      typeof options === 'object' && options !== null && 'outputLength' in options
        ? Reflect.get(options, 'outputLength')
        : undefined;
    const xofLen =
      rawXof !== undefined
        ? validateInteger(rawXof, 'options.outputLength', 0, 0xffffffff)
        : undefined;

    if (isCopy) {
      algName = algorithm.algName;
      size = algorithm.size;
      if (xofLen !== undefined && xofLen !== size) throw notXofError();
      handle = algorithm.handle ? algorithm.handle.clone() : null;
    } else {
      const rawAlg = validateString(algorithm, 'algorithm');
      let digest: ReturnType<typeof resolveDigest>;
      try {
        digest = resolveDigest(rawAlg);
      } catch (err) {
        if (
          err instanceof Error &&
          (err as { code?: unknown }).code === 'ERR_CRYPTO_INVALID_DIGEST'
        )
          throw new Error('Digest method not supported');
        throw err;
      }
      if (fipsEnabled()) {
        throw fipsDigestError('hash');
      }
      if (xofLen !== undefined && xofLen !== digest.size) throw notXofError();
      algName = digest.name;
      size = digest.size;
      handle = makeDigestHandle(algName);
    }

    states.set(this, { algName, size, handle, cached: null, finalized: false });

    // Invariant: TransformClass is the bundled stream Transform constructor.
    (TransformClass as unknown as (this: object, opts?: unknown) => void).call(
      this,
      stripStreamEncoding(options),
    );
    const writableState = Reflect.get(this, '_writableState');
    if (typeof writableState === 'object' && writableState !== null) {
      Reflect.set(writableState, 'decodeStrings', false);
      if (typeof options !== 'object' || options === null || !('defaultEncoding' in options)) {
        Reflect.set(writableState, 'defaultEncoding', 'buffer');
      }
    }
  };

  Object.setPrototypeOf(HashFn.prototype, TransformClass.prototype);
  Object.setPrototypeOf(HashFn, TransformClass);

  // Invariant: HashFn has prototype methods attached below matching HashInstance.
  const Hash = HashFn as unknown as HashConstructor;

  Object.defineProperties(Hash.prototype, {
    update: {
      writable: true,
      configurable: true,
      value: function update(this: object, data: unknown, encoding?: unknown) {
        const state = stateOf(this);
        if (state.finalized) throw finalizedError();
        const bytes = updateBytes(data, encoding);
        if (bytes.byteLength > 0) {
          if (!state.handle) throw updateFailedError();
          state.handle.update(bytes);
        }
        return this;
      },
    },
    digest: {
      writable: true,
      configurable: true,
      value: function digest(this: object, outputEncoding?: unknown) {
        const state = stateOf(this);
        if (state.finalized) throw finalizedError();
        const enc = validateOutputEncoding(outputEncoding || undefined);
        const bytes = Buffer.from(finalizeHandle(state));
        state.finalized = true;
        return encodeOutput(bytes, enc);
      },
    },
    copy: {
      writable: true,
      configurable: true,
      value: function copy(this: object, options?: unknown): HashInstance {
        const state = stateOf(this);
        if (state.finalized) throw finalizedError();
        // Invariant: CloneSource is accepted internally by HashFn.
        return new (HashFn as unknown as new (alg: unknown, opts?: unknown) => HashInstance)(
          new CloneSource(state.algName, state.size, state.handle),
          options,
        );
      },
    },
    _transform: {
      writable: true,
      configurable: true,
      value: function _transform(
        this: object,
        chunk: unknown,
        encoding: unknown,
        callback: (err?: Error | null) => void,
      ) {
        try {
          const state = stateOf(this);
          const buf =
            typeof chunk === 'string'
              ? stringBytes(chunk, encoding)
              : updateBytes(chunk, undefined);
          if (buf.byteLength > 0) {
            if (!state.handle) throw updateFailedError();
            state.handle.update(buf);
          }
          callback();
        } catch (err) {
          callback(err instanceof Error ? err : new Error(String(err)));
        }
      },
    },
    _flush: {
      writable: true,
      configurable: true,
      value: function _flush(
        this: { push(chunk: Buffer): void },
        callback: (err?: Error | null) => void,
      ) {
        try {
          const state = stateOf(this);
          this.push(Buffer.from(finalizeHandle(state)));
          callback();
        } catch (err) {
          callback(err instanceof Error ? err : new Error(String(err)));
        }
      },
    },
  });

  const createHashFn = function createHash(algorithm: string, options?: unknown): HashInstance {
    const prev = internalCall;
    internalCall = true;
    try {
      return new Hash(algorithm, options);
    } finally {
      internalCall = prev;
    }
  };

  return { Hash, createHash: createHashFn };
}

const defaultHash = createHashClass(stream.Transform);

/** createHash over sha.js/md5 behind Node's Hash Transform class and FIPS-mode refusal. */
export const Hash = defaultHash.Hash;
export const createHash = defaultHash.createHash;

export function getHashes() {
  return [...algorithms];
}

function invalidHashOutputEncoding(value: string): TypeError {
  const shown = !value.includes("'")
    ? `'${value}'`
    : !value.includes('"')
      ? `"${value}"`
      : `'${value.replace(/'/g, "\\'")}'`;
  return Object.assign(
    new TypeError(`The argument 'outputEncoding' is invalid. Received ${shown}`),
    {
      code: 'ERR_INVALID_ARG_VALUE',
    },
  );
}

export function hash(algorithm: unknown, input: unknown, options?: unknown) {
  const alg = validateString(algorithm, 'algorithm');
  if (typeof input !== 'string' && !ArrayBuffer.isView(input)) {
    throw invalidArgType('input', dataTypes, input);
  }
  let rawEncoding = 'hex';
  let optLen: unknown;
  if (options !== undefined) {
    if (typeof options === 'string') {
      rawEncoding = options;
    } else if (typeof options === 'object' && options !== null && !Array.isArray(options)) {
      const optEnc: unknown = Reflect.get(options, 'outputEncoding');
      if (optEnc !== undefined && optEnc !== null) {
        rawEncoding = validateString(optEnc, 'outputEncoding');
      }
      optLen = Reflect.get(options, 'outputLength');
    } else {
      throw invalidArgType('options', 'of type object', options);
    }
  }
  const normalizedEncoding = rawEncoding === '' ? 'utf8' : textEncoding(rawEncoding);
  if (normalizedEncoding === undefined) {
    throw invalidHashOutputEncoding(rawEncoding);
  }
  const outputLength =
    optLen !== undefined ? validateInteger(optLen, 'outputLength', 0, 0xffffffff) : undefined;
  if (fipsEnabled()) throw fipsDigestError('hash');
  let resolved: ReturnType<typeof resolveDigest>;
  try {
    resolved = resolveDigest(alg);
  } catch (err) {
    if (err instanceof Error && (err as { code?: unknown }).code === 'ERR_CRYPTO_INVALID_DIGEST') {
      throw new Error(`Digest method ${alg} is not supported`);
    }
    throw err;
  }
  if (outputLength !== undefined && outputLength !== resolved.size) {
    throw new Error(
      `Output length ${outputLength} is invalid for ${alg}, which does not support XOF`,
    );
  }
  const inputBytes =
    typeof input === 'string'
      ? Buffer.from(input, 'utf8')
      : (viewBytes(input) ?? new Uint8Array(0));
  const digest = makeDigestHandle(resolved.name).update(inputBytes).digest();
  if (normalizedEncoding === 'buffer') return digest;
  return encodeText(digest, normalizedEncoding);
}
