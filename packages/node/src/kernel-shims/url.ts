// Minimal `url` shim scoped to `memfs` inside the kernel Worker bundle.
// `memfs/lib/node/util.js` only checks `path instanceof require('url').URL`.
export const URL = globalThis.URL;
