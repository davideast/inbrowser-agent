import { PREVIEW_CLIENT_PATH } from './preview-client';
import type { CookieMirrorOp } from './preview-cookies';
import {
  type ByteInjector,
  HeadInjector,
  ScriptInjector,
  bindPreviewSocketSource,
} from './preview-inject';
import { rewritePreviewLocation } from './preview-location';
import {
  FrameSender,
  type PreviewFetchMetadata,
  type PreviewFetchSite,
  type PreviewFrame,
  WindowMeter,
  compareOriginSite,
  isPreviewFetchDest,
  isPreviewFetchMode,
  normalizeRequestHeaders,
  readFrame,
  validPreviewMethod,
  validPreviewUrl,
} from './preview-stream';
import { VERSION, errorRecord, fault, reviveError } from './protocol';
import type { ResourcePolicy } from './resource-policy';

// The service-worker end of one streamed preview exchange. It turns a fetch
// event into frames for the owning host page and the guest's frames into a
// Response whose body is a ReadableStream, so the browser sees the status and
// headers when the guest flushes them and each chunk as the guest writes it.
//
// Bounds held in this realm, per exchange:
//   - request: one chunk read from the browser (its size is the browser's
//     choice) plus at most `preview.requestWindowBytes` posted and not yet
//     credited by the guest;
//   - response: at most `preview.responseWindowBytes` received and not yet
//     taken by the browser's reader (or, when decoded, also at most a window
//     plus one inflate step of unconsumed decompressed bytes), plus the bounded
//     prefix the head injector may hold; totals capped by `responseBytes` both
//     pre- and post-inflate.

export interface PreviewTarget {
  containerId: string;
  port: number;
  /** Path and query as the guest sees them. */
  url: string;
  assetBaseURL: string;
  policy: ResourcePolicy;
  /** Posts to the host page that owns the container. */
  send(message: Record<string, unknown>, transfer: Transferable[]): void;
  /** False once that page is gone. */
  alive(): Promise<boolean>;
  /**
   * 'prefix' (default): the root worker serves `/__preview__/<id>/<port>/` on
   * the host origin. 'origin': a preview origin's own worker serves it, so a
   * root-relative `Location` is already correct and the response must be
   * embeddable cross-origin under the host's COEP.
   */
  mode?: 'prefix' | 'origin';
  /**
   * Origin mode: what the host's cookie jar needs about this request - its
   * SameSite context and the Cookie header page script's cookies would form.
   */
  cookieContext?: {
    crossSite: boolean;
    navigation: boolean;
    cookie?: string;
    omitCredentials?: boolean;
  };
  /**
   * Origin mode: replays guest cookie changes into the page-visible store
   * before the page sees the response.
   */
  mirrorCookies?(ops: CookieMirrorOp[]): Promise<void>;
  /** Runs after body probing and before `send` dispatches, for serialized store/delete ordering. */
  resolveCookie?(): Promise<string | undefined>;
  /** Built `preview-socket.js` source injected into top-level preview worker scripts. */
  socketSource?: string;
}

type Read = ReadableStreamReadResult<Uint8Array>;
/** The encodings the preview decodes (DecompressionStream), offered to the guest. */
export const ACCEPT_ENCODING = 'gzip, deflate';
/** Per-write slice fed to inflate; deflate's worst-case ~1032x stays near 1 MiB. */
const DECODE_SLICE_BYTES = 1024;

function isEventStreamAccept(accept: string | null): boolean {
  if (accept === null) return false;
  for (const part of accept.split(',')) {
    const [media, ...params] = part.split(';');
    if (media.trim().toLowerCase() !== 'text/event-stream') continue;
    const q = params.find((p) => p.trim().toLowerCase().startsWith('q='));
    if (!q || Number.parseFloat(q.split('=')[1]) > 0) return true;
  }
  return false;
}

const JS_MIME_RE =
  /^(?:(?:application|text)\/(?:x-)?(?:ecma|java)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/;

function isJavaScriptMime(contentType: string): boolean {
  return JS_MIME_RE.test(contentType.split(';')[0].trim().toLowerCase());
}

/** True when ASCII script bytes splice cleanly (UTF-8 / ASCII-superset or unset). */
function injectableCharset(contentType: string): boolean {
  const match = /;\s*charset\s*=\s*"?([^";,\s]+)/i.exec(contentType);
  if (!match) return true;
  const charset = match[1].toLowerCase();
  return (
    charset === 'utf-8' ||
    charset === 'utf8' ||
    charset === 'us-ascii' ||
    charset === 'ascii' ||
    charset === 'iso-8859-1' ||
    charset === 'latin1' ||
    charset === 'windows-1252'
  );
}

const tick = () => new Promise<undefined>((resolve) => setTimeout(resolve, 0));
const ignore = () => {};

function stricterSite(a: PreviewFetchSite, b: PreviewFetchSite): PreviewFetchSite {
  if (a === 'cross-site' || b === 'cross-site') return 'cross-site';
  if (a === 'same-site' || b === 'same-site') return 'same-site';
  return a;
}

function deriveFetchSite(request: Request, targetOrigin: string): PreviewFetchSite {
  const originHeader = request.headers.get('origin');
  const referrer = request.referrer;
  if (request.mode === 'navigate') {
    // A navigation's FetchEvent clientId is the frame's prior document even
    // when a cross-origin parent retargets iframe.src, so rely on referrer and
    // unsafe-method Origin (matching preview-origin-sw.ts crossSite()). A
    // missing referrer cannot distinguish user-initiated 'none' from a
    // cross-site no-referrer navigation, so stay conservatively 'cross-site'.
    const originSite =
      originHeader !== null && originHeader !== targetOrigin
        ? compareOriginSite(originHeader, targetOrigin)
        : undefined;
    if (referrer && !referrer.startsWith('about:')) {
      const refSite = compareOriginSite(referrer, targetOrigin);
      return originSite ? stricterSite(refSite, originSite) : refSite;
    }
    if (originSite) return originSite;
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && originHeader === targetOrigin)
      return 'same-origin';
    return 'cross-site';
  }
  // Subresource requests reach a service worker only from its own same-origin
  // controlled clients (including same-origin blob:/about: contexts). Still
  // downgrade if an explicit Origin or resolved referrer points elsewhere.
  let site: PreviewFetchSite = 'same-origin';
  if (originHeader !== null && originHeader !== targetOrigin)
    site = stricterSite(site, compareOriginSite(originHeader, targetOrigin));
  if (referrer && !referrer.startsWith('about:'))
    site = stricterSite(site, compareOriginSite(referrer, targetOrigin));
  return site;
}

/**
 * Derives Fetch Metadata from a service-worker `FetchEvent.request` for a
 * same-origin-handled preview route. Caller-supplied `sec-fetch-*` headers are
 * never read here; `sec-fetch-user` is omitted because `FetchEvent` does not
 * expose user activation.
 */
export function deriveFetchMetadata(request: Request): PreviewFetchMetadata | undefined {
  const rawDest = typeof request.destination === 'string' ? request.destination : undefined;
  const dest = rawDest === '' ? 'empty' : rawDest;
  const mode = typeof request.mode === 'string' ? request.mode : undefined;
  let targetOrigin = '';
  try {
    targetOrigin = new URL(request.url).origin;
  } catch {
    targetOrigin = '';
  }
  const out: PreviewFetchMetadata = {};
  if (dest !== undefined && isPreviewFetchDest(dest)) out.dest = dest;
  if (mode !== undefined && isPreviewFetchMode(mode)) out.mode = mode;
  if (targetOrigin && targetOrigin !== 'null') out.site = deriveFetchSite(request, targetOrigin);
  return out.dest !== undefined || out.mode !== undefined || out.site !== undefined
    ? out
    : undefined;
}

/** Builds an error response embeddable under require-corp for this target's mode. */
function errResponse(
  status: number,
  text: string,
  mode: 'prefix' | 'origin' | undefined,
): Response {
  return new Response(text, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': mode === 'origin' ? 'cross-origin' : 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  });
}

export async function previewFetch(request: Request, target: PreviewTarget): Promise<Response> {
  if (request.signal.aborted) return Response.error();
  const mode = target.mode;
  if (!validPreviewMethod(request.method) || !validPreviewUrl(target.url))
    return errResponse(400, 'Bad request', mode);
  const limits = target.policy.preview;
  const timers = target.policy.timers;
  const headerCap = target.policy.http.headerBytes;

  const builtHeaders: Record<string, string> = Object.create(null);
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    if (lower === '__proto__' || lower === 'cookie' || lower.startsWith('sec-fetch-')) continue;
    builtHeaders[lower] = value;
  }
  const fetchMetadata = deriveFetchMetadata(request);
  // A fetch event does not show the Accept-Encoding of fetch() or navigation
  // requests, so offer the guest what the head handler can decode. A browser
  // sends identity with Range (compressed bytes do not line up with byte
  // ranges) and with EventSource (`Accept: text/event-stream`, so compression
  // middleware never buffers small SSE frames in a deflate window): forward
  // the request's own value when the event carries one (media elements send
  // `identity;q=1, *;q=0`), else identity.
  builtHeaders['accept-encoding'] =
    request.headers.has('range') || isEventStreamAccept(request.headers.get('accept'))
      ? (request.headers.get('accept-encoding') ?? 'identity')
      : ACCEPT_ENCODING;
  if (target.cookieContext?.cookie && !target.cookieContext.omitCredentials)
    builtHeaders.cookie = target.cookieContext.cookie;
  const outHeaders = normalizeRequestHeaders(builtHeaders, headerCap);
  if (!outHeaders) return errResponse(431, 'Request headers too large or invalid', mode);

  const overflow = () => errResponse(413, 'Request exceeds 1 MiB', mode);

  // Learn the shape of the request body without waiting for a slow one. A body
  // the browser already holds in memory (bytes, text, URL-encoded forms) is
  // delivered as one chunk whose reads settle before the next task, so its
  // length is known and the guest gets a Content-Length, as it would over a
  // socket. Anything still arriving after a task - a ReadableStream, a Blob, a
  // file-backed form - is dispatched at once as a body of unknown length.
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let pending: Promise<Read> | undefined;
  let first: Uint8Array | undefined;
  let bodyLength: number | null = 0;
  try {
    reader = request.body?.getReader();
    if (reader) {
      pending = reader.read();
      const head = await Promise.race([pending, tick()]);
      if (!head) bodyLength = null;
      else if (head.done) pending = undefined;
      else {
        first = head.value;
        pending = reader.read();
        const tail = await Promise.race([pending, tick()]);
        bodyLength = tail?.done ? first.length : null;
        if (tail?.done) pending = undefined;
      }
    }
  } catch {
    pending?.catch(ignore);
    reader?.cancel().catch(ignore);
    return Response.error();
  }
  if (request.signal.aborted) {
    pending?.catch(ignore);
    reader?.cancel().catch(ignore);
    return Response.error();
  }
  if (
    (bodyLength !== null && bodyLength > limits.requestBodyBytes) ||
    (first !== undefined && first.length > limits.requestBodyBytes)
  ) {
    pending?.catch(ignore);
    reader?.cancel().catch(ignore);
    return overflow();
  }

  if (!outHeaders.cookie && target.resolveCookie && !target.cookieContext?.omitCredentials) {
    let extra: string | undefined;
    try {
      extra = await target.resolveCookie();
    } catch {
      extra = undefined;
    }
    if (request.signal.aborted) {
      pending?.catch(ignore);
      reader?.cancel().catch(ignore);
      return Response.error();
    }
    if (extra) {
      const checked = normalizeRequestHeaders({ ...outHeaders, cookie: extra }, headerCap);
      if (!checked) {
        pending?.catch(ignore);
        reader?.cancel().catch(ignore);
        return errResponse(431, 'Request headers too large or invalid', mode);
      }
      outHeaders.cookie = checked.cookie;
    }
  }

  return new Promise<Response>((resolve) => {
    const channel = new MessageChannel();
    const port = channel.port1;
    const post = (frame: PreviewFrame, transfer: Transferable[] = []) => {
      if (hostClosed) return;
      try {
        port.postMessage({ version: VERSION, ...frame }, transfer);
      } catch {
        // Ignore on a torn-down port; liveness/head timers clean up otherwise.
      }
    };
    let closed = false;
    let hostClosed = false;
    let responded = false;
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let injector: ByteInjector | undefined;
    let headTimer: ReturnType<typeof setTimeout> | undefined;

    const uploads = new FrameSender(limits.requestWindowBytes, (bytes) => {
      post({ type: 'data', bytes }, [bytes.buffer]);
      awaitHead();
    });
    const inbound = new WindowMeter(limits.responseWindowBytes);
    const queue: Array<{ bytes: Uint8Array; credit: number }> = [];
    let wanted = false;
    let delivering = false;
    let ended = false;
    let received = 0;

    // Decode pipeline state; populated in head() when a body is decompressed.
    let decoding = false;
    let decodeDone = false;
    let unconsumedDecoded = 0;
    const outQueue: Uint8Array[] = [];
    let kickDecode: (() => void) | undefined;
    let cancelDecode: (() => void) | undefined;

    // The page that owns the container cannot tell the service worker that it
    // closed. Poll for it, and ping unconditionally each tick so a busy host
    // or in-flight origin-mode alive round-trip cannot starve the relay sweep.
    let aliveInFlight = false;
    const liveness = setInterval(
      () => {
        if (closed || hostClosed) return;
        post({ type: 'ping' });
        if (aliveInFlight) return;
        aliveInFlight = true;
        void target.alive().then(
          (ok) => {
            aliveInFlight = false;
            if (closed || hostClosed || ok) return;
            fail(
              () => errResponse(503, 'Container host unavailable', mode),
              fault('EPIPE', 'Container host unavailable'),
            );
          },
          () => {
            aliveInFlight = false;
          },
        );
      },
      Math.max(1, Math.min(5000, Math.floor(timers.previewStreamIdleMs / 3))),
    );
    const closeHost = () => {
      if (hostClosed) return;
      hostClosed = true;
      clearTimeout(headTimer);
      clearInterval(liveness);
      uploads.close();
      port.onmessage = null;
      port.onmessageerror = null;
      port.close();
      // Whatever of the request is unread is no longer wanted by anyone.
      pending?.catch(ignore);
      reader?.cancel().catch(ignore);
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      closeHost();
      request.signal.removeEventListener('abort', aborted);
      queue.length = 0;
      outQueue.length = 0;
      cancelDecode?.();
      cancelDecode = undefined;
      kickDecode?.();
      kickDecode = undefined;
    };
    /**
     * Ends the exchange early. Before the head the browser gets `response`;
     * after it the status is already delivered, so the body stream errors.
     */
    function fail(response: () => Response, error?: Error, notify = true) {
      if (closed) return;
      if (notify) post({ type: 'abort', ...(error ? { error: errorRecord(error) } : {}) });
      if (!responded) {
        responded = true;
        resolve(response());
      } else {
        try {
          controller?.error(error ?? new TypeError('Preview response aborted'));
        } catch {
          // The browser already cancelled or finished reading this stream.
        }
      }
      cleanup();
    }
    const invalid = (error?: Error) =>
      fail(
        () => errResponse(502, 'Invalid guest reply', mode),
        error ?? fault('EPROTO', 'Invalid preview response'),
      );
    function aborted() {
      fail(() => Response.error());
    }
    /** Restarts the wait for a response head; request progress counts as activity. */
    function awaitHead() {
      clearTimeout(headTimer);
      if (responded || closed || hostClosed) return;
      const limit = timers.previewGuestRequestMs;
      headTimer = setTimeout(
        () =>
          fail(
            () => errResponse(504, 'Guest request timed out', mode),
            fault('ETIMEDOUT', 'Preview response head timed out', { limit }),
          ),
        limit,
      );
    }

    const upload = async () => {
      let uploaded = 0;
      try {
        let chunk = first;
        for (;;) {
          if (chunk === undefined) {
            if (!pending || !reader) break;
            const read = await pending;
            if (closed || hostClosed) return;
            if (read.done) break;
            chunk = read.value;
            pending = reader.read();
          }
          uploaded += chunk.length;
          if (uploaded > limits.requestBodyBytes) {
            fail(
              overflow,
              fault('E2BIG', 'Preview request body exceeds its budget', {
                limit: limits.requestBodyBytes,
                actual: uploaded,
              }),
            );
            return;
          }
          // Resolves once the last frame of this chunk is inside the window,
          // so a guest that stops reading stops this loop reading the browser.
          const sending = chunk;
          await new Promise<void>((sent) => uploads.send(sending, sent));
          if (closed || hostClosed) return;
          chunk = undefined;
        }
        post({ type: 'end' });
        awaitHead();
      } catch {
        // The page aborted or errored its own request body. After the response
        // ended, hostClosed canceled the reader and this is not a failure.
        if (!hostClosed) fail(() => Response.error());
      }
    };

    const credit = (bytes: number) => {
      if (closed || hostClosed || bytes < 1 || !inbound.remove(bytes)) return;
      post({ type: 'credit', bytes });
    };
    /** Hands queued chunks to the browser, one per outstanding read. */
    const deliver = () => {
      if (delivering || !controller) return;
      delivering = true;
      if (decoding) {
        let drained = false;
        while (wanted && outQueue.length && !closed) {
          const chunk = outQueue.shift()!;
          unconsumedDecoded -= chunk.byteLength;
          drained = true;
          wanted = false;
          controller.enqueue(chunk);
        }
        delivering = false;
        if (decodeDone && !outQueue.length && !closed) {
          controller.close();
          cleanup();
        } else if (drained && !closed) kickDecode?.();
        return;
      }
      while (wanted && queue.length && !closed) {
        const item = queue.shift()!;
        wanted = false;
        // May call pull() again before returning, which sets `wanted`.
        controller.enqueue(item.bytes);
        credit(item.credit);
      }
      delivering = false;
      if (ended && !queue.length && !closed) {
        controller.close();
        cleanup();
      }
    };
    const receive = (bytes: Uint8Array) => {
      received += bytes.length;
      if (received > limits.responseBytes) {
        invalid(
          fault('E2BIG', 'Preview response exceeds its budget', {
            limit: limits.responseBytes,
            actual: received,
          }),
        );
        return;
      }
      // A response that cannot have a body: nothing reads it, so return the credit.
      if (!controller) return credit(bytes.length);
      if (decoding) {
        queue.push({ bytes, credit: bytes.length });
        kickDecode?.();
        return;
      }
      const parts = injector ? injector.write(bytes) : [bytes];
      // Held by the injector, inside its own bound.
      if (!parts.length) return credit(bytes.length);
      parts.forEach((part, index) =>
        queue.push({ bytes: part, credit: index === parts.length - 1 ? bytes.length : 0 }),
      );
      deliver();
    };
    const startDecode = (format: CompressionFormat, inject: ByteInjector | undefined) => {
      decoding = true;
      const ds = new DecompressionStream(format) as unknown as ReadableWritablePair<
        Uint8Array,
        Uint8Array
      >;
      const dw = ds.writable.getWriter();
      const dr = ds.readable.getReader();
      let failed = false;
      let readCount = 0;
      let totalDecoded = 0;
      cancelDecode = () => {
        failed = true;
        void dw.abort().catch(ignore);
        void dr.cancel().catch(ignore);
      };
      const onError = (err: unknown) => {
        if (closed || failed) return;
        failed = true;
        const message = err instanceof Error ? err.message : String(err);
        invalid(fault('EPROTO', `Preview decompression failed: ${message}`));
      };
      const pushOut = (parts: Uint8Array[]) => {
        for (const part of parts) {
          if (!part.byteLength) continue;
          unconsumedDecoded += part.byteLength;
          outQueue.push(part);
        }
      };
      let reading = false;
      let kickWrite: (() => void) | undefined;
      const startRead = () => {
        // Gate pulling the readable on the decoded window so transform-stream
        // backpressure blocks `dw.write` even if inflate runs async/off-microtask.
        if (reading || closed || failed || decodeDone) return;
        if (unconsumedDecoded >= limits.responseWindowBytes) return;
        reading = true;
        dr.read().then(
          (res) => {
            reading = false;
            if (closed || failed) return;
            readCount++;
            if (res.done) {
              if (inject) pushOut(inject.end());
              decodeDone = true;
              deliver();
              kickDecode?.();
              return;
            }
            totalDecoded += res.value.byteLength;
            if (totalDecoded > limits.responseBytes) {
              failed = true;
              invalid(
                fault('E2BIG', 'Decoded preview response exceeds its budget', {
                  limit: limits.responseBytes,
                  actual: totalDecoded,
                }),
              );
              return;
            }
            pushOut(inject ? inject.write(res.value) : [res.value]);
            deliver();
            startRead();
          },
          (err) => {
            reading = false;
            onError(err);
          },
        );
      };
      kickDecode = () => {
        startRead();
        const kw = kickWrite;
        kickWrite = undefined;
        kw?.();
      };
      startRead();
      void (async () => {
        let offset = 0;
        let uncredited = 0;
        let silentFed = 0;
        const flushCredit = () => {
          if (uncredited > 0) {
            const c = uncredited;
            uncredited = 0;
            credit(c);
          }
        };
        const settleReads = async () => {
          let last = -1;
          while (last !== readCount && !closed && !failed) {
            last = readCount;
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
          }
        };
        try {
          while (!closed && !failed) {
            if (unconsumedDecoded < limits.responseWindowBytes && queue.length) {
              const front = queue[0];
              const next = Math.min(front.bytes.byteLength, offset + DECODE_SLICE_BYTES);
              // Own-buffer slice in case `write` detaches or yields views sharing backing.
              const slice = front.bytes.slice(offset, next);
              offset = next;
              if (offset >= front.bytes.byteLength) {
                queue.shift();
                offset = 0;
              }
              const before = readCount;
              await dw.write(slice);
              if (closed || failed) return;
              uncredited += slice.byteLength;
              // Drain inflate output produced by this write so unconsumedDecoded
              // reflects amplification before feeding/crediting further slices.
              // Microtasks suffice on Chromium; bounded macrotask polling covers
              // async inflate under load (Node's threaded/deferred zlib, or a
              // future worker-offloaded engine) ahead of `dw.write` backpressure
              // from the gated `startRead`. Bounded per silent run so unbuffered
              // no-output input (e.g. fextra or unstarted blocks) cannot stall.
              await settleReads();
              if (readCount !== before) silentFed = 0;
              else if ((silentFed += slice.byteLength) >= 2048 && !closed && !failed) {
                for (let spin = 0; spin < 25 && !closed && !failed; spin++) {
                  if (readCount !== before || unconsumedDecoded >= limits.responseWindowBytes)
                    break;
                  await new Promise<void>((r) => setTimeout(r, spin < 3 ? 0 : 2));
                  await settleReads();
                }
                let extra = 8;
                let seen = before;
                while (
                  readCount !== seen &&
                  unconsumedDecoded < limits.responseWindowBytes &&
                  extra-- > 0 &&
                  !closed &&
                  !failed
                ) {
                  seen = readCount;
                  await tick();
                  await settleReads();
                }
                silentFed = 0;
              }
              // Coalesce credits per transport frame rather than per 1 KiB slice
              // so a window-blocked streaming guest resumes in larger chunks.
              // Withhold while over window so deferred async overshoot plus
              // queued input stay bounded by a single inbound `responseWindowBytes`.
              if (
                unconsumedDecoded < limits.responseWindowBytes &&
                (offset === 0 || uncredited >= 65536)
              )
                flushCredit();
              continue;
            }
            if (unconsumedDecoded < limits.responseWindowBytes) flushCredit();
            if (ended && !queue.length) {
              await dw.close();
              return;
            }
            await new Promise<void>((wake) => {
              kickWrite = wake;
            });
          }
        } catch (err) {
          onError(err);
        }
      })();
    };
    const head = (frame: Extract<PreviewFrame, { type: 'head' }>) => {
      clearTimeout(headTimer);
      if (frame.status < 200 || frame.status > 599) return invalid();
      try {
        const headers = new Headers();
        // The single place a guest head becomes a browser response: keep a
        // root-relative Location inside the preview prefix.
        const guestHeaders =
          mode === 'origin'
            ? frame.headers
            : rewritePreviewLocation(frame.headers, target.containerId, target.port);
        for (const [name, value] of Object.entries(guestHeaders)) {
          if (name.toLowerCase() === 'connection') continue;
          for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
        }
        headers.set(
          'Cross-Origin-Resource-Policy',
          mode === 'origin' ? 'cross-origin' : 'same-origin',
        );
        headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
        if (mode === 'origin') {
          // A no-referrer policy nulls out `request.referrer` and unsafe `Origin`
          // on same-origin navigations, and Chromium fetch events expose no
          // sec-fetch-site nor initiator-bound clientId (a cross-origin parent
          // retargeting the frame reports the frame's prior document). Bump
          // no-referrer to same-origin so in-app Lax/Strict cookies survive while
          // cross-origin requests still carry no Referer. <meta>/rel overrides
          // or unsafe unresolvable fallbacks stay conservatively cross-site.
          const rp = headers.get('referrer-policy');
          if (rp !== null && /\bno-referrer\b/i.test(rp)) {
            headers.set(
              'Referrer-Policy',
              rp
                .split(',')
                .map((t) => (t.trim().toLowerCase() === 'no-referrer' ? 'same-origin' : t.trim()))
                .filter(Boolean)
                .join(', '),
            );
          }
        }
        const nullBody = frame.status === 204 || frame.status === 205 || frame.status === 304;
        const bodyless = nullBody || request.method === 'HEAD';
        if (frame.status === 204 || frame.status === 205) {
          headers.delete('content-length');
          headers.delete('transfer-encoding');
          headers.delete('content-encoding');
        }
        // Chromium does not decode a worker-built Response by its Content-Encoding,
        // so a body in an encoding this realm offered (ACCEPT_ENCODING) is decoded
        // here and the page gets identity bytes. Anything else passes as sent.
        // HEAD/304 carry no bytes; preserve their metadata verbatim.
        const encoding = headers.get('content-encoding')?.trim().toLowerCase();
        const decode: CompressionFormat | undefined = bodyless
          ? undefined
          : encoding === 'gzip' || encoding === 'x-gzip'
            ? 'gzip'
            : encoding === 'deflate'
              ? 'deflate'
              : undefined;
        if (decode) {
          headers.delete('content-encoding');
          headers.delete('content-length');
          headers.delete('transfer-encoding');
        }
        const identity = !encoding || encoding === 'identity' || decode !== undefined;
        const ctype = headers.get('content-type') ?? '';
        const attachment = /^\s*attachment\b/i.test(headers.get('content-disposition') ?? '');
        let inject: ByteInjector | undefined;
        // Inject whenever preview scripts are active for a rendered top-level
        // or framed html document, including 4xx/5xx error pages so ws HMR and
        // driver rebind survive act-triggered navigation to non-200 views.
        // Non-navigate requests in prefix mode (fetch partials) keep the prior
        // 200 gate; origin non-navigate is always un-injected.
        // Fetch redirect statuses only: 300/305/306 render their body even with Location.
        const isRedirect =
          (frame.status === 301 ||
            frame.status === 302 ||
            frame.status === 303 ||
            frame.status === 307 ||
            frame.status === 308) &&
          headers.has('location');
        if (
          !bodyless &&
          !isRedirect &&
          identity &&
          !attachment &&
          (frame.previewSocket === true || frame.previewClient === true) &&
          (mode !== 'origin' || request.mode === 'navigate') &&
          (frame.status === 200 || request.mode === 'navigate') &&
          ctype.split(';')[0].trim().toLowerCase() === 'text/html' &&
          injectableCharset(ctype)
        ) {
          const esc = (u: string) => u.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
          const scripts: string[] = [];
          if (frame.previewSocket === true) {
            scripts.push(
              '<script src="' +
                esc(new URL('preview-socket.js', target.assetBaseURL).href) +
                '"></script>',
            );
          }
          if (frame.previewClient === true) {
            // Absolute URL in both modes so a guest <base href> preceding the
            // head/injection cannot redirect the prefix script off-origin.
            const clientScriptUrl =
              mode === 'origin'
                ? new URL('preview-client.js', target.assetBaseURL).href
                : new URL(
                    `/__preview__/${encodeURIComponent(target.containerId)}/${target.port}${PREVIEW_CLIENT_PATH}`,
                    request.url,
                  ).href;
            scripts.push('<script src="' + esc(clientScriptUrl) + '"></script>');
          }
          inject = new HeadInjector(scripts.join(''));
          // The inserted script changes the length the guest declared.
          headers.delete('content-length');
          // Without decoding, inject as frames arrive; otherwise after decoding.
          if (!decode) injector = inject;
        } else if (
          !bodyless &&
          !isRedirect &&
          identity &&
          !attachment &&
          frame.previewSocket === true &&
          frame.status === 200 &&
          request.method === 'GET' &&
          (request.destination === 'worker' || request.destination === 'sharedworker') &&
          (request.mode === 'same-origin' || request.mode === 'cors') &&
          isJavaScriptMime(ctype) &&
          injectableCharset(ctype)
        ) {
          // Top-level worker fetches use mode 'same-origin' for both classic
          // and module workers, so prepend the self-contained IIFE (valid in
          // either) to preserve self.location, import.meta.url, relative
          // imports, and native SharedWorker sharing. Descendant module imports
          // use mode 'cors' and are always ESM, so prepend a static import so
          // the shim runs before any imported dependency's top-level body.
          const socketUrl = new URL('preview-socket.js', target.assetBaseURL).href;
          if (request.mode === 'same-origin' && target.socketSource) {
            const prelude =
              mode === 'origin'
                ? bindPreviewSocketSource(target.socketSource)
                : bindPreviewSocketSource(
                    target.socketSource,
                    socketUrl,
                    `/__preview__/${target.containerId}/${target.port}/`,
                  );
            inject = new ScriptInjector(prelude);
          } else if (request.mode === 'cors') {
            inject = new ScriptInjector(`import ${JSON.stringify(socketUrl)};\n`, {
              skipDirectives: false,
            });
          }
          if (inject) {
            headers.delete('content-length');
            if (!decode) injector = inject;
          }
        }
        const body = bodyless
          ? null
          : new ReadableStream<Uint8Array>(
              {
                start(stream) {
                  controller = stream;
                },
                pull() {
                  wanted = true;
                  deliver();
                },
                cancel() {
                  // The reader cancelled, the page aborted, or it navigated away.
                  fail(() => Response.error());
                },
              },
              // No queue of its own: a chunk leaves bounded SW buffers only when asked.
              { highWaterMark: 0 },
            );
        if (body && decode) startDecode(decode, inject);
        const response = new Response(body, { status: frame.status, headers });
        responded = true;
        // The page reads document.cookie as of the response, as with a network
        // Set-Cookie; body frames queue inside the window meanwhile. Omit-
        // credentials fetches and their bridge handling suppress mirror ops.
        if (frame.cookies && target.mirrorCookies && !target.cookieContext?.omitCredentials)
          void target.mirrorCookies(frame.cookies).then(
            () => resolve(response),
            () => resolve(response),
          );
        else resolve(response);
      } catch {
        controller = undefined;
        invalid();
      }
    };

    const readOpts = { maxHeaderBytes: headerCap };
    port.onmessage = (event: MessageEvent<unknown>) => {
      if (closed || hostClosed) return;
      const frame = readFrame(event.data, readOpts);
      if (frame?.type === 'credit' && uploads.credit(frame.bytes)) return awaitHead();
      if (frame?.type === 'head' && !responded) return head(frame);
      if (frame?.type === 'data' && responded && !ended && inbound.add(frame.bytes.length))
        return receive(frame.bytes);
      if (frame?.type === 'end' && responded && !ended) {
        ended = true;
        if (injector) for (const part of injector.end()) queue.push({ bytes: part, credit: 0 });
        closeHost();
        if (decoding) kickDecode?.();
        else if (controller) deliver();
        else cleanup();
        return;
      }
      if (frame?.type === 'abort')
        return fail(
          () => errResponse(502, 'Invalid guest reply', mode),
          frame.error ? reviveError({ ...frame.error }) : undefined,
          false,
        );
      invalid(fault('EPROTO', 'Invalid preview response frame'));
    };
    port.onmessageerror = () => invalid(fault('EPROTO', 'Invalid preview response frame'));
    request.signal.addEventListener('abort', aborted);

    try {
      target.send(
        {
          type: 'http',
          version: VERSION,
          containerId: target.containerId,
          port: target.port,
          method: request.method,
          url: target.url,
          headers: outHeaders,
          bodyLength,
          ...(fetchMetadata ? { fetchMetadata } : {}),
          ...(target.cookieContext
            ? {
                crossSite: target.cookieContext.crossSite,
                navigation: target.cookieContext.navigation,
                ...(target.cookieContext.omitCredentials ? { omitCredentials: true } : {}),
              }
            : {}),
        },
        [channel.port2],
      );
    } catch {
      channel.port2.close();
      fail(
        () => errResponse(503, 'Container host unavailable', mode),
        fault('EPIPE', 'Container host unavailable'),
        false,
      );
      return;
    }
    awaitHead();
    if (bodyLength !== 0) void upload();
  });
}
