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
  }),
);
