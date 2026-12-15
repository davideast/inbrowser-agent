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

let nextDefaultAsyncId = 2;

// Default-mode passthrough AsyncResource. Because AsyncLocalStorage activation
// and createHook reject ENOSYS when asyncContext is off, no store or hook can
// ever be active, so invoking callbacks directly preserves exact semantics
// without silently dropping context.
export class AsyncResource {
  #asyncId: number;
  #triggerAsyncId: number;

  constructor(type: unknown, options: unknown = {}) {
    if (typeof type !== 'string') {
      throw Object.assign(
        new TypeError(
          `The "type" argument must be of type string. Received ${receivedOptions(type)}`,
        ),
        { code: 'ERR_INVALID_ARG_TYPE' },
      );
    }
    // Property access on null throws the engine's TypeError, matching Node.
    const supplied =
      typeof options === 'number'
        ? options
        : (options as { triggerAsyncId?: unknown }).triggerAsyncId;
    const trigger = supplied === undefined ? 1 : supplied;
    if (typeof trigger !== 'number' || !Number.isSafeInteger(trigger) || trigger < -1) {
      throw Object.assign(new RangeError(`Invalid triggerAsyncId value: ${String(trigger)}`), {
        code: 'ERR_INVALID_ASYNC_ID',
      });
    }
    this.#asyncId = nextDefaultAsyncId++;
    this.#triggerAsyncId = trigger;
  }

  runInAsyncScope(fn: unknown, receiver?: unknown, ...args: unknown[]): unknown {
    // Private-field read rejects detached invalid `this`, matching async-context.ts.
    void this.#asyncId;
    return Reflect.apply(fn as (...a: unknown[]) => unknown, receiver, args);
  }

  bind(fn: unknown, receiver?: unknown): (...args: unknown[]) => unknown {
    if (typeof fn !== 'function') {
      throw Object.assign(
        new TypeError(
          `The "fn" argument must be of type function. Received ${receivedOptions(fn)}`,
        ),
        { code: 'ERR_INVALID_ARG_TYPE' },
      );
    }
    const holder: { owner: unknown } = { owner: this };
    const forward = (target: unknown, args: unknown[]) => this.runInAsyncScope(fn, target, ...args);
    const bound =
      receiver === undefined
        ? function (this: unknown, ...args: unknown[]) {
            return forward(this, args);
          }
        : this.runInAsyncScope.bind(this, fn, receiver);
    Object.defineProperties(bound, {
      name: {
        configurable: true,
        value: receiver === undefined ? 'bound' : 'bound runInAsyncScope',
      },
      length: { configurable: true, enumerable: false, writable: false, value: fn.length },
      // Deprecated in Node (DEP0172) but still an own enumerable accessor.
      asyncResource: {
        configurable: true,
        enumerable: true,
        get: () => holder.owner,
        set(value: unknown) {
          holder.owner = value;
        },
      },
    });
    return bound;
  }

  static bind(fn: unknown, type?: unknown, receiver?: unknown): (...args: unknown[]) => unknown {
    // Node reads `fn.name` before validating `fn`, so null and undefined throw
    // the engine's TypeError and other non-functions throw ERR_INVALID_ARG_TYPE.
    type = type || (fn as { name?: unknown }).name;
    return new AsyncResource(type || 'bound-anonymous-fn').bind(fn, receiver);
  }

  asyncId(): number {
    return this.#asyncId;
  }

  triggerAsyncId(): number {
    return this.#triggerAsyncId;
  }

  emitDestroy(): this {
    void this.#asyncId;
    return this;
  }
}

Object.defineProperty(AsyncResource, 'name', { configurable: true, value: 'AsyncResource' });
