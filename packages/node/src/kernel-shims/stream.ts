// Minimal `stream` shim scoped to `memfs` inside the kernel Worker bundle.
// `memfs/lib/volume.js` runs `util.inherits(FsReadStream, Readable)` and
// `util.inherits(FsWriteStream, Writable)` at module load time, while
// `src/kernel.ts` performs all VFS access via synchronous Volume methods and
// never instantiates memfs streams.

export function Readable(this: unknown, _options?: unknown): never {
  throw new Error('memfs Readable streams are not supported in the kernel worker');
}

export function Writable(this: unknown, _options?: unknown): never {
  throw new Error('memfs Writable streams are not supported in the kernel worker');
}
