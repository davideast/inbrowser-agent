import { fault, record } from './protocol';

function unsupported(): never {
  throw fault(
    'ENOSYS',
    "Async context activation and propagation are unsupported; boot with asyncContext: 'experimental' to enable it",
  );
}

function receivedOptions(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'object') {
    const ctor = (value as { constructor?: { name?: unknown } }).constructor;
    return `an instance of ${typeof ctor?.name === 'string' && ctor.name ? ctor.name : 'Object'}`;
  }
  if (typeof value === 'function') return `function ${value.name}`;
  const shown =
    typeof value === 'string'
      ? `'${value}'`
      : `${String(value)}${typeof value === 'bigint' ? 'n' : ''}`;
  return `type ${typeof value} (${shown})`;
}

export interface ParsedAlsOptions {
  defaultValue: unknown;
  name: string;
}

export function parseAlsOptions(options: unknown): ParsedAlsOptions {
  if (options === undefined) return { defaultValue: undefined, name: '' };
  if (!record(options) || Array.isArray(options)) {
    throw Object.assign(
      new TypeError(
        `The "options" argument must be of type object. Received ${receivedOptions(options)}`,
      ),
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
  }
  const defaultValue = options.defaultValue;
  // Node coerces `name` with template stringification when supplied; a Symbol
  // surfaces the engine's uncoded TypeError and non-string primitives stringify.
  const name = options.name === undefined ? '' : `${options.name as string}`;
  return { defaultValue, name };
}

// Node instances start inactive. Default mode supports only that state; methods
// that would establish or capture a context reject before invoking guest code.
export class AsyncLocalStorage {
  #defaultValue: unknown;
  #name: string;

  constructor(options: unknown = undefined) {
    const parsed = parseAlsOptions(options);
    this.#defaultValue = parsed.defaultValue;
    this.#name = parsed.name;
  }

  get name(): string {
    return this.#name;
  }

  getStore(): unknown {
    return this.#defaultValue;
  }

  disable(): void {
    // No context can be activated outside defaultValue, and v24 disable() preserves defaultValue reads.
  }

  run(_store: unknown, _fn: unknown, ..._args: unknown[]): never {
    return unsupported();
  }

  enterWith(_store: unknown): never {
    return unsupported();
  }

  exit(_fn: unknown, ..._args: unknown[]): never {
    return unsupported();
  }

  withScope(_store: unknown): never {
    return unsupported();
  }

  static bind(_fn: unknown): never {
    return unsupported();
  }

  static snapshot(): never {
    return unsupported();
  }
}
