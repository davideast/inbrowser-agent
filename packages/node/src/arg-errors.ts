// Node-shaped argument errors (lib/internal/errors.js and lib/internal/validators.js)
// shared by the fs APIs that validate in the guest. Guest programs read `code` and
// the message text, so both follow Node 22.18.

import { Buffer } from 'buffer';
import { fileURLToPath } from './file-url';

function inspect(value: unknown): string {
  if (typeof value === 'string')
    return `'${value.length > 28 ? value.slice(0, 25) + '...' : value}'`;
  if (typeof value === 'bigint') return `${value}n`;
  if (Object.is(value, -0)) return '-0';
  return String(value);
}

/** The `Received ...` suffix of Node's argument errors. */
export function received(value: unknown): string {
  if (value === undefined || value === null) return String(value);
  if (typeof value === 'function') return `function ${value.name}`;
  // A bundled Buffer class can carry a renamed constructor name.
  if (Buffer.isBuffer(value)) return 'an instance of Buffer';
  if (typeof value === 'object') {
    const ctor: unknown = Reflect.get(value, 'constructor');
    return typeof ctor === 'function' && ctor.name
      ? `an instance of ${ctor.name}`
      : 'an instance of Object';
  }
  return `type ${typeof value} (${inspect(value)})`;
}

function codedToString(this: Error & { code?: string }): string {
  const label = typeof this.code === 'string' ? `${this.name} [${this.code}]` : this.name;
  return this.message ? `${label}: ${this.message}` : label;
}

export function withNodeCode<T extends Error>(error: T, code: string): T & { code: string } {
  Object.defineProperty(error, 'toString', {
    value: codedToString,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return Object.assign(error, { code });
}

export function invalidArgType(name: string, expected: string, value: unknown): TypeError {
  const kind = name.includes('.') ? 'property' : 'argument';
  return withNodeCode(
    new TypeError(`The "${name}" ${kind} must be ${expected}. Received ${received(value)}`),
    'ERR_INVALID_ARG_TYPE',
  );
}

export function invalidArgValue(name: string, value: unknown, reason = 'is invalid'): TypeError {
  const kind = name.includes('.') ? 'property' : 'argument';
  let shown: string;
  if (typeof value === 'string') {
    const escaped = value.replaceAll('\u0000', '\\x00');
    shown = `'${escaped.length > 128 ? escaped.slice(0, 128) + '...' : escaped}'`;
  } else if (value === null || value === undefined) {
    shown = String(value);
  } else if (typeof value === 'object' || typeof value === 'function') {
    shown = received(value);
  } else {
    shown = inspect(value);
  }
  return withNodeCode(
    new TypeError(`The ${kind} '${name}' ${reason}. Received ${shown}`),
    'ERR_INVALID_ARG_VALUE',
  );
}

function addNumericalSeparator(value: string): string {
  let result = '';
  let i = value.length;
  const start = value[0] === '-' ? 1 : 0;
  for (; i >= start + 4; i -= 3) result = `_${value.slice(i - 3, i)}${result}`;
  return `${value.slice(0, i)}${result}`;
}

export function outOfRange(name: string, range: string, value: unknown): RangeError {
  let received: string;
  if (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) > 2 ** 32) {
    received = addNumericalSeparator(String(value));
  } else if (typeof value === 'bigint') {
    received = String(value);
    if (value > 2n ** 32n || value < -(2n ** 32n)) received = addNumericalSeparator(received);
    received += 'n';
  } else {
    received = inspect(value);
  }
  return withNodeCode(
    new RangeError(
      `The value of "${name}" is out of range. It must be ${range}. Received ${received}`,
    ),
    'ERR_OUT_OF_RANGE',
  );
}

/** validateObject without flags: null, arrays and non-objects are rejected. */
export function validateObject(value: unknown, name: string): void {
  if (value === null || Array.isArray(value) || typeof value !== 'object')
    throw invalidArgType(name, 'of type object', value);
}

export function validateBoolean(value: unknown, name: string): void {
  if (typeof value !== 'boolean') throw invalidArgType(name, 'of type boolean', value);
}

export function validateFunction(value: unknown, name: string): void {
  if (typeof value !== 'function') throw invalidArgType(name, 'of type function', value);
}

export function validateInteger(value: unknown, name: string, min: number, max: number): void {
  if (typeof value !== 'number') throw invalidArgType(name, 'of type number', value);
  if (!Number.isInteger(value)) throw outOfRange(name, 'an integer', value);
  if (value < min || value > max) throw outOfRange(name, `>= ${min} && <= ${max}`, value);
}

export function validateAbortSignal(signal: unknown, name = 'signal'): AbortSignal | undefined {
  if (signal === undefined) return undefined;
  if (
    signal === null ||
    typeof signal !== 'object' ||
    typeof (signal as AbortSignal).aborted !== 'boolean'
  ) {
    throw invalidArgType(name, 'an instance of AbortSignal', signal);
  }
  return signal as AbortSignal;
}

export function parseFileMode(value: unknown, name = 'mode', def?: number): number {
  const resolved = value ?? def;
  if (typeof resolved === 'string') {
    if (!/^[0-7]+$/.test(resolved))
      throw invalidArgValue(name, value, 'must be a 32-bit unsigned integer or an octal string');
    const parsed = Number.parseInt(resolved, 8);
    validateInteger(parsed, name, 0, 0xffffffff);
    return parsed;
  }
  validateInteger(resolved, name, 0, 0xffffffff);
  return Object.is(resolved, -0) ? 0 : (resolved as number);
}

export function getFsOptions(
  options: unknown,
  defaults: Record<string, unknown> = {},
): Record<string, unknown> {
  if (options == null || typeof options === 'function') return defaults;
  let opts: Record<string, unknown>;
  if (typeof options === 'string') opts = { ...defaults, encoding: options };
  else if (typeof options === 'object') opts = options as Record<string, unknown>;
  else throw invalidArgType('options', 'of type string or an instance of Object', options);
  if (
    opts.encoding !== 'buffer' &&
    opts.encoding &&
    !(typeof opts.encoding === 'string' && Buffer.isEncoding(opts.encoding))
  )
    throw invalidArgValue('encoding', opts.encoding, 'is invalid encoding');
  if (opts.signal !== undefined) validateAbortSignal(opts.signal, 'options.signal');
  return opts;
}

export function makeAbortError(cause?: unknown): Error & { code: string } {
  const err = new Error('The operation was aborted');
  if (cause !== undefined) {
    Object.defineProperty(err, 'cause', {
      value: cause,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  Object.assign(err, { code: 'ABORT_ERR', name: 'AbortError' });
  return err as Error & { code: string };
}

/** Node's getValidatedPath: URLs become paths; strings and Buffers pass through. */
export function validatedPath(value: unknown, name: string): string | Uint8Array {
  const converted = value instanceof URL ? fileURLToPath(value) : value;
  if (typeof converted !== 'string' && !(converted instanceof Uint8Array))
    throw invalidArgType(name, 'of type string or an instance of Buffer or URL', converted);
  if (typeof converted === 'string' && converted.includes('\u0000'))
    throw invalidArgValue(
      name,
      converted,
      'must be a string, Uint8Array, or URL without null bytes',
    );
  if (converted instanceof Uint8Array && converted.includes(0))
    throw invalidArgValue(
      name,
      converted,
      'must be a string, Uint8Array, or URL without null bytes',
    );
  return converted;
}
