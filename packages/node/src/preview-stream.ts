import type { CookieMirrorOp } from './preview-cookies';
import { type ErrorRecord, VERSION, record } from './protocol';

// Preview HTTP is a streamed exchange over one MessageChannel per request:
// service worker <-> host relay <-> guest process. Both directions carry the
// same frames. Body bytes travel in `data` frames of at most one transport
// chunk, and a sender may have at most one window of bytes outstanding: every
// `data` frame stays "in flight" until the receiver has handed it to its own
// consumer and answered with a `credit` frame for the same byte count.
//
// This module is pure framing and accounting. It owns no port and no timer so
// the Node unit tier can exercise it directly.

/** The fixed transport chunk; see `FIXED_LIMITS.transportChunkBytes`. */
export const PREVIEW_CHUNK_BYTES = 65536;

/** Hard per-frame bounds enforced regardless of per-container policy. */
export const PREVIEW_HEADER_BYTES = 1024 * 1024;
export const PREVIEW_HEADER_COUNT = 2000;
export const PREVIEW_MIRROR_OPS = 512;

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const BAD_VALUE = /[^\t\x20-\x7e\x80-\xff]/;
const BAD_COOKIE_PART = /[\x00-\x08\x0a-\x1f\x7f;]/;

export type PreviewHeaders = Record<string, string | string[]>;

export type PreviewFetchSite = 'same-origin' | 'same-site' | 'cross-site' | 'none';

/**
 * Fetch Metadata derived by a preview service worker from `FetchEvent.request`,
 * carried outside caller-supplied `headers` so `sec-fetch-*` cannot be smuggled.
 */
export interface PreviewFetchMetadata {
  dest?: string;
  mode?: string;
  site?: PreviewFetchSite;
}

// WHATWG Fetch RequestDestination values (with '' mapped to 'empty'), plus
// 'fencedframe' from Chromium/Fetch Metadata.
const FETCH_DESTS = new Set([
  'empty',
  'audio',
  'audioworklet',
  'document',
  'embed',
  'fencedframe',
  'font',
  'frame',
  'iframe',
  'image',
  'json',
  'manifest',
  'object',
  'paintworklet',
  'report',
  'script',
  'serviceworker',
  'sharedworker',
  'style',
  'track',
  'video',
  'worker',
  'xslt',
]);

const FETCH_MODES = new Set(['cors', 'no-cors', 'same-origin', 'navigate', 'websocket']);
const FETCH_SITES = new Set<PreviewFetchSite>(['same-origin', 'same-site', 'cross-site', 'none']);

export function isPreviewFetchDest(value: string): boolean {
  return FETCH_DESTS.has(value);
}

export function isPreviewFetchMode(value: string): boolean {
  return FETCH_MODES.has(value);
}

/**
 * Strictly validates an untrusted `fetchMetadata` envelope field against the
 * Fetch Metadata token allowlists. Unknown keys, non-strings, empty strings,
 * wrong case, and `site: 'none'` outside `mode: 'navigate'` are rejected.
 */
export function normalizeFetchMetadata(value: unknown): PreviewFetchMetadata | undefined {
  if (!record(value) || Array.isArray(value)) return;
  const out: PreviewFetchMetadata = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (typeof item !== 'string') return;
    if (key === 'dest') {
      if (!FETCH_DESTS.has(item)) return;
      out.dest = item;
    } else if (key === 'mode') {
      if (!FETCH_MODES.has(item)) return;
      out.mode = item;
    } else if (key === 'site') {
      if (!FETCH_SITES.has(item as PreviewFetchSite)) return;
      out.site = item as PreviewFetchSite;
    } else {
      return;
    }
  }
  if (out.site === 'none' && out.mode !== 'navigate') return;
  return out;
}

/**
 * Compares an initiator URL or origin against `targetOrigin` for
 * `Sec-Fetch-Site` without a Public Suffix List. Exact origin matches yield
 * `same-origin`; matching scheme and exact hostname (port-only difference)
 * yield `same-site`; opaque origins, invalid inputs, and distinct hostnames
 * (where eTLD+1 cannot be proven without a PSL) conservatively yield
 * `cross-site`.
 */
export function compareOriginSite(initiator: string, targetOrigin: string): PreviewFetchSite {
  try {
    const from = new URL(initiator);
    const to = new URL(targetOrigin);
    if (
      (from.protocol !== 'http:' && from.protocol !== 'https:' && from.protocol !== 'blob:') ||
      (to.protocol !== 'http:' && to.protocol !== 'https:')
    )
      return 'cross-site';
    const fromOrigin = from.origin;
    if (fromOrigin === 'null' || to.origin === 'null') return 'cross-site';
    if (fromOrigin === to.origin) return 'same-origin';
    const parsedFrom = from.protocol === 'blob:' ? new URL(fromOrigin) : from;
    if (parsedFrom.protocol === to.protocol && parsedFrom.hostname === to.hostname)
      return 'same-site';
    return 'cross-site';
  } catch {
    return 'cross-site';
  }
}

export type PreviewFrame =
  | {
      type: 'head';
      status: number;
      headers: PreviewHeaders;
      previewSocket?: boolean;
      previewClient?: boolean;
      /** Origin mode only: guest cookies to mirror into the preview's page-visible store. */
      cookies?: CookieMirrorOp[];
    }
  | { type: 'data'; bytes: Uint8Array }
  | { type: 'credit'; bytes: number }
  | { type: 'end' }
  | { type: 'abort'; error?: ErrorRecord }
  | { type: 'ping' };

/**
 * Validates and canonicalizes untrusted response headers into a null-prototype
 * lowercase bag. Duplicate names that differ only by case, invalid tokens or
 * values, or an exceeded count/byte budget (per standard line overhead) fail.
 */
export function normalizePreviewHeaders(
  value: unknown,
  maxBytes = PREVIEW_HEADER_BYTES,
): PreviewHeaders | undefined {
  if (!record(value) || Array.isArray(value)) return;
  const out: PreviewHeaders = Object.create(null);
  let count = 0;
  let bytes = 0;
  for (const key of Object.keys(value)) {
    if (!TOKEN.test(key)) return;
    const lower = key.toLowerCase();
    if (lower === '__proto__') continue;
    if (Object.hasOwn(out, lower)) return;
    const item = value[key];
    if (typeof item === 'string') {
      if (++count > PREVIEW_HEADER_COUNT || BAD_VALUE.test(item)) return;
      bytes += lower.length + item.length + 4;
      if (bytes > maxBytes) return;
      out[lower] = item;
    } else if (Array.isArray(item) && item.length > 0) {
      const arr: string[] = [];
      for (const entry of item) {
        if (typeof entry !== 'string' || ++count > PREVIEW_HEADER_COUNT || BAD_VALUE.test(entry))
          return;
        bytes += lower.length + entry.length + 4;
        if (bytes > maxBytes) return;
        arr.push(entry);
      }
      out[lower] = arr;
    } else return;
  }
  return out;
}

/** Strict `Array.isArray`-free request-header validator; non-string values fail. */
export function normalizeRequestHeaders(
  value: unknown,
  maxBytes = PREVIEW_HEADER_BYTES,
): Record<string, string> | undefined {
  const parsed = normalizePreviewHeaders(value, maxBytes);
  if (!parsed) return;
  for (const item of Object.values(parsed)) if (typeof item !== 'string') return;
  // Every own value verified string above.
  return parsed as Record<string, string>;
}

/** Method/URL shape check shared by host http/socket forwarding and the guest. */
export function validPreviewMethod(method: unknown): method is string {
  return typeof method === 'string' && method.length <= 64 && TOKEN.test(method);
}

export function validPreviewUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 8192 || !url.startsWith('/')) return false;
  if (/[^\x21-\x7e]|#/.test(url)) return false;
  // Reject `..`/`.` segments (including percent-encoded forms a forged socket
  // or direct message could carry past URL normalization) and backslashes in the
  // path so cookie scoping, prefix rewrites and guest routing agree. Backslash
  // is allowed in `search` because WHATWG URL's query set does not encode it.
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q);
  if (path.includes('\\')) return false;
  for (const seg of path.split('/'))
    if (seg === '.' || seg === '..' || /^%2e$/i.test(seg) || /^(?:\.|%2e){2}$/i.test(seg))
      return false;
  return true;
}

function mirrorOps(value: unknown): CookieMirrorOp[] | undefined {
  if (!Array.isArray(value) || value.length > PREVIEW_MIRROR_OPS) return;
  const out: CookieMirrorOp[] = [];
  let total = 0;
  for (const op of value as unknown[]) {
    if (
      !record(op) ||
      typeof op.name !== 'string' ||
      op.name === '' ||
      op.name.length > 4096 ||
      BAD_COOKIE_PART.test(op.name) ||
      /[\t =]/.test(op.name) ||
      typeof op.path !== 'string' ||
      !op.path.startsWith('/') ||
      op.path.length > 1024 ||
      BAD_COOKIE_PART.test(op.path) ||
      op.path.includes('\t')
    )
      return;
    total += op.name.length + op.path.length;
    if (op.op === 'delete') {
      if (total > PREVIEW_HEADER_BYTES) return;
      out.push({ op: 'delete', name: op.name, path: op.path });
      continue;
    }
    if (
      op.op !== 'set' ||
      typeof op.value !== 'string' ||
      op.name.length + op.value.length > 4096 ||
      BAD_COOKIE_PART.test(op.value) ||
      op.value.includes('\t') ||
      (op.expires !== null &&
        (typeof op.expires !== 'number' || !Number.isFinite(op.expires) || op.expires < 0)) ||
      (op.sameSite !== 'strict' && op.sameSite !== 'lax' && op.sameSite !== 'none')
    )
      return;
    total += op.value.length;
    if (total > PREVIEW_HEADER_BYTES) return;
    out.push({
      op: 'set',
      name: op.name,
      value: op.value,
      path: op.path,
      expires: op.expires,
      sameSite: op.sameSite,
    });
  }
  return out;
}

function readError(error: unknown): ErrorRecord | undefined {
  if (!record(error) || typeof error.message !== 'string' || typeof error.code !== 'string') return;
  const out: ErrorRecord = {
    name: typeof error.name === 'string' ? error.name.slice(0, 128) : 'Error',
    message: error.message.slice(0, 4096),
    code: error.code.slice(0, 128),
  };
  if (typeof error.kind === 'string' && error.kind.length <= 64)
    // reviveError re-validates via isRuntimeErrorKind; unknown kinds are ignored.
    (out as unknown as Record<string, unknown>).kind = error.kind;
  if (typeof error.limit === 'number' && Number.isFinite(error.limit)) out.limit = error.limit;
  if (typeof error.actual === 'number' && Number.isFinite(error.actual)) out.actual = error.actual;
  return out;
}

export interface ReadFrameOptions {
  /** Overrides `PREVIEW_HEADER_BYTES` when smaller, from `http.headerBytes`. */
  maxHeaderBytes?: number;
}

/** Validates one untrusted message; anything else is a protocol violation. */
export function readFrame(value: unknown, options?: ReadFrameOptions): PreviewFrame | undefined {
  if (!record(value) || value.version !== VERSION) return;
  switch (value.type) {
    case 'head': {
      if (
        typeof value.status !== 'number' ||
        !Number.isInteger(value.status) ||
        value.status < 200 ||
        value.status > 599
      )
        return;
      const cap =
        typeof options?.maxHeaderBytes === 'number' && options.maxHeaderBytes > 0
          ? Math.min(PREVIEW_HEADER_BYTES, options.maxHeaderBytes)
          : PREVIEW_HEADER_BYTES;
      const headers = normalizePreviewHeaders(value.headers, cap);
      if (!headers) return;
      let cookies: CookieMirrorOp[] | undefined;
      if (value.cookies !== undefined) {
        cookies = mirrorOps(value.cookies);
        if (!cookies) return;
      }
      return {
        type: 'head',
        status: value.status,
        headers,
        ...(value.previewSocket === true ? { previewSocket: true } : {}),
        ...(value.previewClient === true ? { previewClient: true } : {}),
        ...(cookies !== undefined ? { cookies } : {}),
      };
    }
    case 'data': {
      const bytes = value.bytes;
      // Reject SAB-backed or oversized/aliased views: metering uses byteLength
      // and forward() transfers bytes.buffer, so they must cover the same bytes.
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength < 1 ||
        bytes.byteLength > PREVIEW_CHUNK_BYTES ||
        !(bytes.buffer instanceof ArrayBuffer) ||
        bytes.byteOffset !== 0 ||
        bytes.buffer.byteLength !== bytes.byteLength
      )
        return;
      return { type: 'data', bytes };
    }
    case 'credit':
      if (typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) || value.bytes < 1)
        return;
      return { type: 'credit', bytes: value.bytes };
    case 'end':
      return { type: 'end' };
    case 'ping':
      return { type: 'ping' };
    case 'abort': {
      if (value.error === undefined) return { type: 'abort' };
      const error = readError(value.error);
      return error ? { type: 'abort', error } : undefined;
    }
  }
  return;
}

/** Largest `data` frame a sender may post under a window. */
export function frameBytes(windowBytes: number): number {
  return Math.min(PREVIEW_CHUNK_BYTES, windowBytes);
}

/**
 * Outstanding-byte accounting for one direction of one exchange. The sender
 * uses it to decide what it may post; the relay and the receiver use the same
 * arithmetic to reject a peer that posts beyond the window or credits bytes
 * that were never sent.
 */
export class WindowMeter {
  #inFlight = 0;
  #peak = 0;
  constructor(readonly windowBytes: number) {}
  get inFlight(): number {
    return this.#inFlight;
  }
  get peak(): number {
    return this.#peak;
  }
  get available(): number {
    return this.windowBytes - this.#inFlight;
  }
  /** Accounts for a posted frame. False when it would exceed the window. */
  add(bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.available) return false;
    this.#inFlight += bytes;
    if (this.#inFlight > this.#peak) this.#peak = this.#inFlight;
    return true;
  }
  /** Accounts for a credit. False when it acknowledges bytes never sent. */
  remove(bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.#inFlight) return false;
    this.#inFlight -= bytes;
    return true;
  }
}

interface Pending {
  bytes: Uint8Array;
  offset: number;
  done: () => void;
}

/**
 * Splits written chunks into frames and posts them only while the window has
 * room. `done` for a chunk runs once its last byte has been posted, which is
 * the sender's backpressure signal: a writer that waits for `done` holds at
 * most one unsent chunk here plus one window in flight.
 */
export class FrameSender {
  readonly meter: WindowMeter;
  #queue: Pending[] = [];
  #closed = false;
  constructor(
    windowBytes: number,
    private readonly post: (bytes: Uint8Array) => void,
  ) {
    this.meter = new WindowMeter(windowBytes);
  }
  /** True while a queued chunk is waiting for credit. */
  get blocked(): boolean {
    return this.#queue.length > 0;
  }
  send(bytes: Uint8Array, done: () => void): void {
    if (this.#closed) {
      done();
      return;
    }
    this.#queue.push({ bytes, offset: 0, done });
    this.#pump();
  }
  /** Applies a peer credit. False is a protocol violation. */
  credit(bytes: number): boolean {
    if (this.#closed) return true;
    if (!this.meter.remove(bytes)) return false;
    this.#pump();
    return true;
  }
  /** Drops queued chunks without running their callbacks; the transport is gone. */
  close(): void {
    this.#closed = true;
    this.#queue.length = 0;
  }
  #pump(): void {
    const frame = frameBytes(this.meter.windowBytes);
    while (!this.#closed && this.#queue.length) {
      const head = this.#queue[0];
      const remaining = head.bytes.length - head.offset;
      if (remaining > 0) {
        const size = Math.min(frame, remaining, this.meter.available);
        if (size < 1) return;
        // Copy into an exact-size non-shared ArrayBuffer: a structured clone of
        // a view would serialize the writer's whole backing buffer per frame,
        // and the writer's own buffer must never be transferred away from it.
        const bytes = new Uint8Array(size);
        bytes.set(head.bytes.subarray(head.offset, head.offset + size));
        head.offset += size;
        this.meter.add(size);
        this.post(bytes);
        continue;
      }
      this.#queue.shift();
      head.done();
    }
  }
}
