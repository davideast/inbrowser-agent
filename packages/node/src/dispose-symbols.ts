// Ensures TC39 Explicit Resource Management symbols exist in worker realms
// before any module, class body, or Node primordial snapshot evaluates.
// Engines such as WebKit 26.x omit Symbol.dispose and Symbol.asyncDispose.

export interface SymbolLike {
  for(key: string): symbol;
  readonly dispose?: unknown;
  readonly asyncDispose?: unknown;
}

function defineDisposeSymbol(
  target: SymbolLike,
  key: 'dispose' | 'asyncDispose',
  registryKey: 'Symbol.dispose' | 'Symbol.asyncDispose',
): void {
  try {
    if (typeof target[key] === 'symbol') return;
    if (
      !Object.isExtensible(target) &&
      !Object.getOwnPropertyDescriptor(target, key)?.configurable
    ) {
      return;
    }
    Object.defineProperty(target, key, {
      value: target.for(registryKey),
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {
    // A frozen realm or non-configurable property cannot be updated.
  }
}

/**
 * Defines `Symbol.dispose` and `Symbol.asyncDispose` via `Symbol.for(...)` when
 * absent, matching the spec's non-writable, non-enumerable, non-configurable
 * descriptors and `.description` values.
 */
export function ensureDisposeSymbols(target: SymbolLike = Symbol): void {
  if (typeof target !== 'function' && (typeof target !== 'object' || target === null)) return;
  if (typeof target.for !== 'function') return;
  defineDisposeSymbol(target, 'dispose', 'Symbol.dispose');
  defineDisposeSymbol(target, 'asyncDispose', 'Symbol.asyncDispose');
}

ensureDisposeSymbols();
