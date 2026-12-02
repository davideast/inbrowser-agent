import { initialize, transform } from 'esbuild-wasm';
import {
  HEADER_BYTES,
  REPLY_FAILED,
  REPLY_OK,
  REPLY_TOO_LARGE,
  describeBytes,
  isReplyBuffer,
  reserveReply,
} from './context-compiler-buffer';
import { encoder, record } from './protocol';

let ready: Promise<void> | undefined;

function startInit(rawUrl?: string): void {
  if (ready) return;
  const targetUrl = rawUrl ?? new URL('context-esbuild.wasm', import.meta.url).href;
  ready = initialize({
    wasmURL: targetUrl,
    worker: false,
  }).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to load context-esbuild.wasm from ${targetUrl}: ${detail}. ` +
        'Supply BootOptions.contextCompilerWasmURL (pointing to esbuild-wasm/esbuild.wasm) ' +
        "or build with --include-context-wasm when using asyncContext: 'experimental'.",
    );
  });
  void ready.then(
    () => self.postMessage('ready'),
    (error) => self.postMessage(error instanceof Error ? error.message : String(error)),
  );
}

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
self.onmessage = async (event: MessageEvent<unknown>) => {
  const message = event.data;
  if (record(message) && message.type === 'init') {
    if (message.wasmURL !== undefined && typeof message.wasmURL !== 'string') {
      self.postMessage('Invalid contextCompilerWasmURL');
      return;
    }
    startInit(message.wasmURL);
    return;
  }
  if (
    !record(message) ||
    !positive(message.sourceLimit) ||
    !positive(message.outputLimit) ||
    !isReplyBuffer(message.shared, message.outputLimit) ||
    typeof message.source !== 'string' ||
    typeof message.filename !== 'string'
  )
    return;
  const shared = message.shared;
  const header = new Int32Array(shared, 0, 2);
  let status = REPLY_OK;
  let text: string;
  try {
    if (encoder.encode(message.source).length > message.sourceLimit)
      throw new Error(`Context compiler source exceeds ${describeBytes(message.sourceLimit)}`);
    if (!ready) startInit();
    await ready;
    text = (
      await transform(message.source, {
        target: 'es2016',
        // The loader substitutes import.meta; ES2016 would otherwise empty it.
        // String export/import names are module linking syntax the engine
        // handles natively; ES2016 would otherwise reject the module.
        supported: { 'import-meta': true, 'arbitrary-module-namespace-names': true },
        sourcefile: message.filename,
        sourcemap: 'inline',
      })
    ).code;
  } catch (error) {
    status = REPLY_FAILED;
    text = error instanceof Error ? error.message : String(error);
  }
  const output = encoder.encode(text);
  if (output.length > message.outputLimit) {
    // The process reports the bound; only the size travels back.
    status = REPLY_TOO_LARGE;
    Atomics.store(header, 1, Math.min(output.length, 0x7fffffff));
  } else {
    reserveReply(shared, output.length);
    // A view made after growth covers the grown length.
    new Uint8Array(shared, HEADER_BYTES, output.length).set(output);
    Atomics.store(header, 1, output.length);
  }
  Atomics.store(header, 0, status);
  Atomics.notify(header, 0);
};
