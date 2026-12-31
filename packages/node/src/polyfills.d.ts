// readable-stream 4's full module (lib/stream.js), the userland copy of Node's own
// stream implementation. Its package `browser` entry exports a reduced object, so the
// runtime imports this file directly.
declare module 'readable-stream/lib/stream.js' {
  export {
    Stream,
    Readable,
    Writable,
    Duplex,
    Transform,
    PassThrough,
    pipeline,
    finished,
    addAbortSignal,
    compose,
    destroy,
    isDestroyed,
    isDisturbed,
    isErrored,
    isReadable,
    isWritable,
    getDefaultHighWaterMark,
    setDefaultHighWaterMark,
    promises,
  } from 'node:stream';
}
declare module 'util/' {
  export * from 'node:util';
}
declare module 'process/browser' {
  const process: {
    nextTick: (callback: (...args: unknown[]) => void, ...args: unknown[]) => void;
    env: Record<string, string>;
    cwd: () => string;
  };
  export default process;
}
declare module 'url/' {
  export * from 'node:url';
}
declare module 'string_decoder/' {
  export * from 'node:string_decoder';
}
declare module 'statuses' {
  export const message: Record<string, string>;
}
// Replaced by esbuild `define` in scripts/build.mjs (false in production builds,
// true only in separate --instrument-counters builds).
declare const __INBROWSER_BENCH_COUNTERS__: boolean;
declare const __INBROWSER_NATIVE_AWAIT__: boolean;
