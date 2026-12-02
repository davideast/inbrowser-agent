// Minimal `util` shim scoped to `memfs` inside the kernel Worker bundle.
// Covers the three helpers used by `memfs`: `inherits`, `inspect`, and `format`.

type ConstructorWithSuper = ((...args: unknown[]) => unknown) & {
  super_?: unknown;
  prototype: object;
};

export function inherits(ctor: unknown, superCtor: unknown): void {
  if (typeof ctor !== 'function') {
    throw new TypeError('The "ctor" argument must be of type function');
  }
  if (typeof superCtor !== 'function') {
    throw new TypeError('The "superCtor" argument must be of type function');
  }
  const superFn = superCtor as ConstructorWithSuper;
  if (superFn.prototype === undefined) {
    throw new TypeError('The "superCtor.prototype" property must be defined');
  }
  const childFn = ctor as ConstructorWithSuper;
  childFn.super_ = superCtor;
  Object.setPrototypeOf(childFn.prototype, superFn.prototype);
}

export function inspect(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') {
    return value.name ? `[Function: ${value.name}]` : '[Function (anonymous)]';
  }
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  try {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) return serialized;
  } catch {
    // Fall through on circular references or BigInt fields.
  }
  return Object.prototype.toString.call(value);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '[Circular]';
  }
}

function safeString(value: unknown): string {
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return inspect(value);
  }
}

export function format(first?: unknown, ...rest: unknown[]): string {
  if (typeof first !== 'string') {
    const parts = first === undefined && rest.length === 0 ? [] : [first, ...rest];
    return parts.map((item) => (typeof item === 'string' ? item : inspect(item))).join(' ');
  }
  if (rest.length === 0) return first;
  let argIndex = 0;
  let out = '';
  let lastPos = 0;
  for (let i = 0; i < first.length - 1; i++) {
    if (first.charCodeAt(i) !== 37 /* '%' */) continue;
    const spec = first.charCodeAt(i + 1);
    if (spec === 37 /* '%' */) {
      out += `${first.slice(lastPos, i)}%`;
      i++;
      lastPos = i + 1;
      continue;
    }
    if (argIndex >= rest.length) break;
    let replacement: string | undefined;
    const arg = rest[argIndex];
    if (spec === 115 /* 's' */) {
      replacement = safeString(arg);
    } else if (spec === 100 /* 'd' */) {
      replacement =
        typeof arg === 'bigint' ? `${arg}n` : typeof arg === 'symbol' ? 'NaN' : String(Number(arg));
    } else if (spec === 105 /* 'i' */) {
      replacement =
        typeof arg === 'bigint' ? `${arg}n` : String(Number.parseInt(safeString(arg), 10));
    } else if (spec === 102 /* 'f' */) {
      replacement = String(Number.parseFloat(safeString(arg)));
    } else if (spec === 106 /* 'j' */) {
      replacement = safeJson(arg);
    } else if (spec === 111 /* 'o' */ || spec === 79 /* 'O' */) {
      replacement = inspect(arg);
    }
    if (replacement !== undefined) {
      out += first.slice(lastPos, i) + replacement;
      argIndex++;
      i++;
      lastPos = i + 1;
    }
  }
  if (lastPos === 0) out = first;
  else if (lastPos < first.length) out += first.slice(lastPos);
  while (argIndex < rest.length) {
    const arg = rest[argIndex++];
    out += ` ${typeof arg === 'string' ? arg : inspect(arg)}`;
  }
  return out;
}
