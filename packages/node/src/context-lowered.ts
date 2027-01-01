// Runtime helpers that restore AsyncFunction / AsyncGeneratorFunction
// prototypes, names, lengths, and `new` rejection on the ordinary function
// shells emitted by `context-native-await.ts`.

/** The comment that ends the text of a lowered method of kind `kind`. */
export const methodMark = (runtime: string, kind: 'a' | 'g') => `/*${runtime}.${kind}*/`;

/**
 * The members compiled output calls (`a`, `g`, `rn`, `k`, `n`, `c`, `o`, `x`).
 * The prototypes are the engine's, read before guest code runs; their
 * `constructor` is whatever the loader installed there. Every built-in the
 * marks use is captured here too, before guest code runs, and called
 * uncurried: a guest that replaces Function.prototype.toString or a Reflect
 * method neither breaks marking nor observes a call native would not make.
 */
export function createLoweredMarks(
  runtime: string,
  onMark?: (fn: object, kind: 'AsyncFunction' | 'AsyncGeneratorFunction') => void,
) {
  // call.bind(call)(method, self, ...args) is method.call(self, ...args); the
  // type only states that.
  const uncurry = Function.prototype.call.bind(Function.prototype.call) as <T>(
    method: (this: T, ...args: never[]) => unknown,
    self: T,
    ...args: unknown[]
  ) => unknown;
  const sourceOf = Function.prototype.toString;
  const endsWith = String.prototype.endsWith;
  const description = Reflect.getOwnPropertyDescriptor(Symbol.prototype, 'description')?.get;
  const { ownKeys, getOwnPropertyDescriptor, getPrototypeOf, setPrototypeOf, defineProperty } =
    Reflect;
  const functionPrototype = Function.prototype;
  const create = Object.create;
  const hasOwn = Object.hasOwn;
  /**
   * The value of an own data property, read without calling anything: a
   * descriptor of an accessor has no own `value`, and an inherited one could be
   * a guest getter.
   */
  const ownValue = (target: object, property: PropertyKey): unknown => {
    const descriptor = getOwnPropertyDescriptor(target, property);
    return descriptor && hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  };
  const NativeTypeError = TypeError;
  const prototypes = {
    a: getPrototypeOf(async () => {}) as object,
    g: getPrototypeOf(async function* () {}) as object,
  };
  const dataDescriptor = (value: string | number): PropertyDescriptor => {
    const descriptor: PropertyDescriptor = create(null);
    descriptor.configurable = true;
    descriptor.value = value;
    return descriptor;
  };
  const mark =
    (prototype: object, label: 'AsyncFunction' | 'AsyncGeneratorFunction') =>
    (fn: unknown, name?: string, force?: boolean, length?: number): unknown => {
      if (typeof fn === 'function') {
        setPrototypeOf(fn, prototype);
        onMark?.(fn, label);
        // A function's own `name` is a data property; reading it calls nothing.
        // The descriptor has no prototype, so inherited `get`/`set` are not read.
        if (name !== undefined && (force === true || fn.name === ''))
          defineProperty(fn, 'name', dataDescriptor(name));
        if (length !== undefined) defineProperty(fn, 'length', dataDescriptor(length));
      }
      return fn;
    };
  // ToPropertyKey, exactly: the engine converts the key of a literal. A
  // computed key accepts any value; the type only describes the result.
  const toKey = (value: unknown): PropertyKey => ownKeys({ [value as PropertyKey]: 0 })[0];
  // The key of the computed property being defined; nothing runs between
  // `k` and the `n` that reads it.
  let key: PropertyKey = '';
  const endings = { a: methodMark(runtime, 'a') + '}', g: methodMark(runtime, 'g') + '}' };
  /** Marks the own methods of `target` whose text ends with this process's mark. */
  const methods = (target: unknown) => {
    if ((typeof target !== 'object' && typeof target !== 'function') || target === null) return;
    const keys = ownKeys(target);
    for (let index = 0; index < keys.length; index++) {
      const fn = ownValue(target, keys[index]);
      if (typeof fn !== 'function' || getPrototypeOf(fn) !== functionPrototype) continue;
      const text = uncurry(sourceOf, fn);
      if (uncurry(endsWith, text, endings.a)) {
        setPrototypeOf(fn, prototypes.a);
        onMark?.(fn, 'AsyncFunction');
      } else if (uncurry(endsWith, text, endings.g)) {
        setPrototypeOf(fn, prototypes.g);
        onMark?.(fn, 'AsyncGeneratorFunction');
      }
    }
  };
  return {
    a: mark(prototypes.a, 'AsyncFunction'),
    g: mark(prototypes.g, 'AsyncGeneratorFunction'),
    rn: (fn: unknown, name: string): unknown => {
      if (typeof fn === 'function') defineProperty(fn, 'name', dataDescriptor(name));
      return fn;
    },
    k: (value: unknown): PropertyKey => (key = toKey(value)),
    n: (): string => {
      // ownKeys yields only strings and symbols.
      if (typeof key !== 'symbol') return key as string;
      const text = description ? uncurry(description, key) : undefined;
      return typeof text === 'string' ? '[' + text + ']' : '';
    },
    c: (cls: unknown) => {
      methods(cls);
      if (typeof cls === 'function') methods(ownValue(cls, 'prototype'));
    },
    o: (object: unknown) => {
      methods(object);
      return object;
    },
    x: (target: unknown) => {
      // The engine names the callee expression, which is not known here.
      // Only a plain own string: a `name` getter on new.target is never called.
      const own = typeof target === 'function' ? ownValue(target, 'name') : undefined;
      const name = typeof own === 'string' ? own : '';
      throw new NativeTypeError((name || '(intermediate value)') + ' is not a constructor');
    },
  };
}
