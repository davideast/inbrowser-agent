// Minimal `assert` shim scoped to `memfs` inside the kernel Worker bundle.
// `memfs/lib/internal/errors.js` uses `assert(value, message)` and
// `assert.strictEqual(actual, expected, message)`.

import { inspect } from './util';

interface KernelAssertionError extends Error {
  code: string;
  actual: unknown;
  expected: unknown;
  operator: string;
  generatedMessage: boolean;
}

function failAssertion(
  actual: unknown,
  expected: unknown,
  operator: string,
  message?: string | Error,
): never {
  if (message instanceof Error) throw message;
  const generatedMessage = message === undefined;
  const text =
    message ?? `${inspect(actual).slice(0, 128)} ${operator} ${inspect(expected).slice(0, 128)}`;
  const err = new Error(text) as KernelAssertionError;
  err.name = 'AssertionError [ERR_ASSERTION]';
  err.code = 'ERR_ASSERTION';
  err.actual = actual;
  err.expected = expected;
  err.operator = operator;
  err.generatedMessage = generatedMessage;
  throw err;
}

export function strictEqual<T>(
  actual: unknown,
  expected: T,
  message?: string | Error,
): asserts actual is T {
  if (!Object.is(actual, expected)) {
    failAssertion(actual, expected, 'strictEqual', message);
  }
}

export function assert(value: unknown, message?: string | Error): asserts value {
  if (!value) {
    failAssertion(value, true, '==', message);
  }
}

export interface AssertShim {
  (value: unknown, message?: string | Error): asserts value;
  ok: (value: unknown, message?: string | Error) => asserts value;
  strictEqual: <T>(actual: unknown, expected: T, message?: string | Error) => asserts actual is T;
}

export const assertShim: AssertShim = Object.assign(assert, { strictEqual, ok: assert });
export default assertShim;
