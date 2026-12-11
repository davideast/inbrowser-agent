import vm from 'node:vm';

const vmChecks = vm.runInNewContext(`({
  f16: typeof Float16Array === 'function' && new Float16Array([1.5])[0] === 1.5,
  ds: typeof DisposableStack === 'function' && typeof new DisposableStack()[Symbol.dispose] === 'function',
  ads: typeof AsyncDisposableStack === 'function',
  sup: typeof SuppressedError === 'function' && new SuppressedError(1, 2) instanceof Error,
  iter: typeof Iterator === 'function' && Iterator.from([1, 2]).map(x => x + 1).toArray().join(',') === '2,3',
  noUrlPattern: typeof URLPattern === 'undefined',
  noBuffer: typeof Buffer === 'undefined',
  viaGlobalThis: globalThis.Float16Array === Float16Array && 'DisposableStack' in globalThis,
})`);

console.log(
  JSON.stringify({
    errorIsError:
      typeof Error.isError === 'function' &&
      Error.isError(new TypeError('x')) &&
      !Error.isError({}),
    regexpEscape: typeof RegExp.escape === 'function' ? RegExp.escape('a.b*c?') : null,
    float16Array: typeof Float16Array === 'function',
    symbolDispose: typeof Symbol.dispose === 'symbol',
    symbolAsyncDispose: typeof Symbol.asyncDispose === 'symbol',
    disposableStack: typeof DisposableStack === 'function',
    asyncDisposableStack: typeof AsyncDisposableStack === 'function',
    suppressedError: typeof SuppressedError === 'function',
    iterator: typeof Iterator === 'function',
    vmChecks,
  }),
);
