import { version as esbuildVersion, initialize, transform } from 'esbuild-wasm';
import {
  HEADER_BYTES,
  REPLY_FAILED,
  REPLY_OK,
  REPLY_TOO_LARGE,
  describeBytes,
  isReplyBuffer,
  reserveReply,
} from './context-compiler-buffer';
import { CONTEXT_ESBUILD_WASM_VERSION } from './context-esbuild-version';
import { encoder, record } from './protocol';

let ready: Promise<void> | undefined;

const TRANSFORM_TARGET = 'esnext';
const TRANSFORM_SUPPORTED = {
  'async-await': false,
  'async-generator': false,
  'for-await': false,
  'import-attributes': true,
  'import-meta': true,
  'arbitrary-module-namespace-names': true,
} as const;

async function initAndVerify(targetUrl: string): Promise<void> {
  if (esbuildVersion !== CONTEXT_ESBUILD_WASM_VERSION) {
    throw new Error(
      `Bundled esbuild-wasm host ${esbuildVersion} disagrees with CONTEXT_ESBUILD_WASM_VERSION ${CONTEXT_ESBUILD_WASM_VERSION}`,
    );
  }
  // esbuild-wasm with worker:false resolves initialize() as soon as instantiation
  // succeeds but before the Go service parses argv / emits its version packet: a
  // mismatched binary then logs to stderr (routed through console.log by Go's
  // wasm bridge) and exits, or throws an unhandled rejection from
  // handleIncomingPacket, leaving transform() hanging. Tap both and run a
  // trivial compile before signaling ready so mismatch is caught in init.
  let fail: (err: Error) => void = () => {};
  const failed = new Promise<never>((_, reject) => {
    fail = reject;
  });
  void failed.catch(() => {});
  const stderrLines: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const tap =
    (orig: (...args: unknown[]) => void) =>
    (...args: unknown[]): void => {
      try {
        const line = args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' ');
        if (stderrLines.length < 20) stderrLines.push(line.slice(0, 500));
        if (
          /does not match binary version|Cannot start service|exit code:\s*[1-9]|fatal error:|panic:/i.test(
            line,
          )
        ) {
          fail(new Error(stderrLines.join(' | ')));
        }
      } catch {
        // Ignore stringify/tap failures and fall through to the original logger.
      }
      orig.apply(console, args);
    };
  console.log = tap(origLog);
  console.warn = tap(origWarn);
  console.error = tap(origError);
  const onRejection = (event: PromiseRejectionEvent): void => {
    event.preventDefault();
    const reason: unknown = event.reason;
    fail(reason instanceof Error ? reason : new Error(String(reason)));
  };
  self.addEventListener('unhandledrejection', onRejection);
  try {
    const work = (async () => {
      await initialize({ wasmURL: targetUrl, worker: false });
      await transform('', {
        loader: 'js',
        target: TRANSFORM_TARGET,
        supported: TRANSFORM_SUPPORTED,
      });
    })();
    void work.catch(() => {});
    await Promise.race([work, failed]);
  } finally {
    self.removeEventListener('unhandledrejection', onRejection);
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

function startInit(rawUrl?: string): void {
  if (ready) return;
  const targetUrl = rawUrl ?? new URL('context-esbuild.wasm', import.meta.url).href;
  ready = initAndVerify(targetUrl).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to initialize context esbuild.wasm from ${targetUrl}: ${detail}. ` +
        `asyncContext: 'experimental' requires the exact paired ` +
        `esbuild-wasm@${CONTEXT_ESBUILD_WASM_VERSION} binary (exported as ` +
        'CONTEXT_ESBUILD_WASM_VERSION and listed as an optional peerDependency); ' +
        'supply BootOptions.contextCompilerWasmURL pointing to that ' +
        'esbuild-wasm/esbuild.wasm, or build with --include-context-wasm.',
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
        // Target esnext with only async constructs unsupported so `with { ... }`
        // attributes (static and `import(spec, opts)`), import.meta, using, and
        // other modern v24 syntax are preserved for the loader/engine regardless
        // of whether async presence routes a file through esbuild lowering.
        target: TRANSFORM_TARGET,
        supported: TRANSFORM_SUPPORTED,
        sourcefile: message.filename,
        sourcemap: 'inline',
      })
    ).code;
  } catch (error) {
    status = REPLY_FAILED;
    text = error instanceof Error ? error.message : String(error);
  }
  try {
    const output = encoder.encode(text);
    if (output.length > message.outputLimit) {
      status = REPLY_TOO_LARGE;
      Atomics.store(header, 1, Math.min(output.length, 0x7fffffff));
    } else {
      reserveReply(shared, output.length);
      new Uint8Array(shared, HEADER_BYTES, output.length).set(output);
      Atomics.store(header, 1, output.length);
    }
  } catch {
    status = REPLY_FAILED;
    Atomics.store(header, 1, 0);
  }
  Atomics.store(header, 0, status);
  Atomics.notify(header, 0);
};
