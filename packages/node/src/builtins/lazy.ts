export function memoizeOnce<T>(init: () => T): () => T {
  let ready = false;
  let value: T;
  return () => {
    if (!ready) {
      value = init();
      ready = true;
    }
    return value;
  };
}

export function defineLazyProperty<T>(
  target: Record<string, unknown>,
  key: string,
  init: () => T,
): void {
  const get = memoizeOnce(init);
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get,
  });
}

export function defineLazyProperties(
  target: Record<string, unknown>,
  entries: Readonly<Record<string, () => unknown>>,
): void {
  for (const [key, init] of Object.entries(entries)) {
    defineLazyProperty(target, key, init);
  }
}
