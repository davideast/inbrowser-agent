import { DRIVER_PRELOAD_SOURCE } from '../preload/export.js';
import { type ConnectPortOptions, DriverError, type PageDriver } from '../types.js';
import { connectPortStream } from './preview-backend.js';

export interface ContainerPreviewOptions {
  readonly requestPath?: 'strip' | 'preserve';
  readonly webSocket?: boolean;
  readonly clientScript?: string;
  readonly signal?: AbortSignal;
}

export interface PreviewCapableContainer {
  preview(port: number, options?: ContainerPreviewOptions): Promise<string>;
  onPreviewClient(port: number, listener: (clientPort: MessagePort) => void): () => void;
  unpreview?(port: number): void;
  clearPreviewClientScript?(port: number, replacement?: string): void;
}

export interface ConnectContainerPreviewOptions
  extends Omit<ConnectPortOptions, 'onPortReplacement'> {
  readonly iframe?: HTMLIFrameElement;
  readonly previewOptions?: Omit<ContainerPreviewOptions, 'clientScript' | 'signal'> & {
    /**
     * Extra preview JS appended after preload binding inside the top-of-preview
     * port guard's block scope (skipped in subframes or without a controller);
     * assign shared values via `globalThis.foo = ...` rather than top-level
     * `const`/`let`/class.
     */
    readonly extraClientScript?: string;
  };
  readonly navigateIframe?: boolean;
  /**
   * Deadline for `container.preview()` (lookup + bridge open). Independent of
   * `handshakeTimeoutMs` (page load + hello ack) so a slow server start does
   * not starve the preload handshake. Defaults to 35_000 ms, or to
   * `handshakeTimeoutMs` if only that is supplied.
   */
  readonly previewTimeoutMs?: number;
  /**
   * When `true`, `driver.dispose()` calls `unpreview(port)` (and blanks an
   * `false`: the preview stays live/visible and dispose invokes
   * `clearPreviewClientScript` best-effort when present on `container` so
   * subsequent navigations do not reinject a dead driver preload/interceptors.
   */
  readonly unpreviewOnDispose?: boolean;
}

export interface ConnectedContainerPreview {
  readonly previewUrl: string;
  readonly driver: PageDriver;
}

const PREVIEW_PORT_GLOBAL_KEY = '__inbrowserPreviewPort';
const DEFAULT_PREVIEW_TIMEOUT_MS = 35_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;

function awaitPreviewUrlWithBudget(
  previewPromise: Promise<string>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onBudgetExceeded: () => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new DriverError('DRIVER_TIMEOUT', 'Driver handshake aborted by signal.', {
          cause: signal.reason,
        }),
      );
      return;
    }

    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      onBudgetExceeded();
      reject(
        new DriverError('DRIVER_TIMEOUT', 'Driver handshake aborted by signal.', {
          cause: signal?.reason,
        }),
      );
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      onBudgetExceeded();
      reject(
        new DriverError(
          'DRIVER_TIMEOUT',
          `Container preview timed out after ${String(timeoutMs)}ms.`,
        ),
      );
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    previewPromise.then(
      (url) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(url);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

function validatePreviewUrl(url: unknown): string {
  if (typeof url !== 'string' || url.length > 2048) {
    throw new DriverError('DRIVER_PROTOCOL', 'Container preview() returned an invalid URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DriverError('DRIVER_PROTOCOL', 'Container preview() returned a malformed URL.');
  }
  // Never assign javascript:/data:/credentialed URLs from a container/sandbox
  // RPC into an embedder iframe.src.
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password
  ) {
    throw new DriverError(
      'DRIVER_PROTOCOL',
      'Container preview URL must be http(s) without credentials.',
    );
  }
  return parsed.href;
}

/**
 * Builds the self-contained preview client script injected into `text/html`
 * container preview navigation documents via `PreviewOptions.clientScript`.
 *
 * When `globalThis.__inbrowserPreviewPort` is a `MessagePort` (top-of-preview
 * with a live controller), `DRIVER_PRELOAD_SOURCE` consumes and deletes it and
 * binds synchronously with no window hello/bind_port hijack surface before any
 * optional `extraClientScript` runs. Same-preview subframes are skipped.
 * `extraClientScript` runs inside the guard block, so expose globals via
 * `globalThis.foo = ...` (top-level `const`/`let`/class are block-scoped).
 */
export function buildContainerPreviewClientScript(extraClientScript?: string): string {
  if (DRIVER_PRELOAD_SOURCE.length === 0) {
    throw new DriverError(
      'DRIVER_PROTOCOL',
      'Preload source bundle is unavailable; build @inbrowser/driver before connecting.',
    );
  }
  const extra =
    extraClientScript !== undefined && extraClientScript.length > 0
      ? `\n;${extraClientScript}\n`
      : '';
  const k = JSON.stringify(PREVIEW_PORT_GLOBAL_KEY);
  return (
    `;if(typeof MessagePort==='function'&&Reflect.get(globalThis,${k}) instanceof MessagePort){\n` +
    `(()=>{\n${DRIVER_PRELOAD_SOURCE}\n})();\n` +
    `;{const p=Reflect.get(globalThis,${k});if(p!==undefined){Reflect.deleteProperty(globalThis,${k});if(p instanceof MessagePort)p.close();}}${extra}}`
  );
}

/**
 * Connects a `PageDriver` directly to an `@inbrowser/node` `BrowserContainer` or
 * `SandboxContainer` HTTP preview port using `PreviewOptions.clientScript` and
 * `container.onPreviewClient(port, ...)`.
 */
export async function connectContainerPreview(
  container: PreviewCapableContainer,
  port: number,
  options: ConnectContainerPreviewOptions = {},
): Promise<ConnectedContainerPreview> {
  if (options.signal?.aborted) {
    throw new DriverError('DRIVER_TIMEOUT', 'Driver handshake aborted by signal.', {
      cause: options.signal.reason,
    });
  }

  const clientScript = buildContainerPreviewClientScript(options.previewOptions?.extraClientScript);
  const previewAbort = new AbortController();
  const previewCallOptions: ContainerPreviewOptions = {
    ...(options.previewOptions?.requestPath !== undefined
      ? { requestPath: options.previewOptions.requestPath }
      : {}),
    ...(options.previewOptions?.webSocket !== undefined
      ? { webSocket: options.previewOptions.webSocket }
      : {}),
    clientScript,
    signal: previewAbort.signal,
  };

  let closed = false;
  const queuedPorts: MessagePort[] = [];
  let candidatePortSink: ((clientPort: MessagePort) => void) | null = null;
  let rebindSink: ((clientPort: MessagePort) => void) | null = null;

  const drainQueuedInto = (sink: (clientPort: MessagePort) => void): void => {
    while (queuedPorts.length > 1) {
      queuedPorts.shift()?.close();
    }
    const latest = queuedPorts.shift();
    if (latest !== undefined) {
      sink(latest);
    }
  };

  // Subscribe before preview(): for SandboxContainer this orders `preview.listen`
  // ahead of `preview` on the control port, and await preview's reply is a
  // barrier proving listen landed on the host before iframe.src loads anything.
  let unsubscribe: (() => void) | null = null;

  const releaseSubscription = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    candidatePortSink = null;
    rebindSink = null;
    while (queuedPorts.length > 0) {
      queuedPorts.shift()?.close();
    }
    unsubscribe?.();
    unsubscribe = null;
  };

  let navigated = false;
  let previewStarted = false;
  try {
    unsubscribe = container.onPreviewClient(port, (clientPort) => {
      if (closed) {
        clientPort.close();
        return;
      }
      if (rebindSink !== null) {
        rebindSink(clientPort);
        return;
      }
      if (candidatePortSink !== null) {
        candidatePortSink(clientPort);
        return;
      }
      queuedPorts.push(clientPort);
    });
    const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const previewTimeoutMs =
      options.previewTimeoutMs ?? options.handshakeTimeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS;
    const previewPromise = container.preview(port, previewCallOptions);
    previewStarted = true;
    const rawUrl = await awaitPreviewUrlWithBudget(
      previewPromise,
      previewTimeoutMs,
      options.signal,
      () => previewAbort.abort(),
    );
    const previewUrl = validatePreviewUrl(rawUrl);

    const driver = await connectPortStream({
      handshakeTimeoutMs,
      ...(options.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.rpcTimeoutMs } : {}),
      allowEval: options.allowEval === true,
      ...(options.displayMediaProvider !== undefined
        ? { displayMediaProvider: options.displayMediaProvider }
        : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.iframe !== undefined ? { iframe: options.iframe } : {}),
      rebindOnIframeLoad: false,
      subscribeCandidatePorts(onCandidatePort) {
        candidatePortSink = onCandidatePort;
        drainQueuedInto(onCandidatePort);
        if (options.iframe !== undefined && options.navigateIframe !== false) {
          navigated = true;
          options.iframe.src = previewUrl;
        }
        return () => {
          if (candidatePortSink === onCandidatePort) {
            candidatePortSink = null;
          }
        };
      },
      onPortReplacement(rebind) {
        rebindSink = rebind;
        drainQueuedInto(rebind);
        return () => {
          if (closed) return;
          const doUnpreview = options.unpreviewOnDispose === true;
          if (doUnpreview && navigated && options.iframe !== undefined) {
            try {
              options.iframe.src = 'about:blank';
            } catch {
              // Detached or replaced.
            }
          }
          try {
            if (doUnpreview) container.unpreview?.(port);
            else if (typeof container.clearPreviewClientScript === 'function') {
              const extra = options.previewOptions?.extraClientScript;
              const k = JSON.stringify(PREVIEW_PORT_GLOBAL_KEY);
              container.clearPreviewClientScript(
                port,
                extra !== undefined && extra.length > 0
                  ? `;if(typeof MessagePort==='function'&&Reflect.get(globalThis,${k}) instanceof MessagePort){{const p=Reflect.get(globalThis,${k});Reflect.deleteProperty(globalThis,${k});if(p instanceof MessagePort)p.close();}\n;${extra}\n}`
                  : undefined,
              );
            }
          } catch {
            // Closed container or best-effort teardown ordering.
          }
          releaseSubscription();
        };
      },
    });

    return { previewUrl, driver };
  } catch (err) {
    previewAbort.abort();
    if (navigated && options.iframe !== undefined) {
      try {
        options.iframe.src = 'about:blank';
      } catch {
        // Iframe may already be detached.
      }
    }
    if (previewStarted && typeof container.unpreview === 'function') {
      try {
        container.unpreview(port);
      } catch {
        // Best-effort rollback of clientScript / bridge open.
      }
    }
    releaseSubscription();
    if (err instanceof DriverError) throw err;
    const errCode: unknown =
      typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;
    throw new DriverError(
      errCode === 'ETIMEDOUT' || errCode === 'ABORT_ERR' ? 'DRIVER_TIMEOUT' : 'DRIVER_PROTOCOL',
      `Container preview connect failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/** Alias for {@link connectContainerPreview} when connecting a `SandboxContainer` preview. */
export const connectSandboxPreview = connectContainerPreview;
