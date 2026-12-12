import type { CookieMirrorOp } from './preview-cookies';
import {
  PREVIEW_HEADER_BYTES,
  type PreviewFrame,
  type PreviewHeaders,
  WindowMeter,
  normalizePreviewHeaders,
  readFrame,
} from './preview-stream';
import { VERSION, errorRecord, fault, reviveError } from './protocol';
import type { ResourcePolicy } from './resource-policy';

/**
 * Origin mode: rewrites a guest response head before it reaches the preview
 * worker. The bridge uses it to move Set-Cookie into its cookie jar.
 */
export type PreviewHeadHook = (headers: PreviewHeaders) => {
  headers: PreviewHeaders;
  cookies?: CookieMirrorOp[];
};

/** What `BrowserContainer.previewStreams()` reports. */
export interface PreviewStreams {
  /** Preview exchanges the host is currently relaying. */
  open: number;
  /** Most response body bytes any exchange had posted by the guest and not yet read by the browser. */
  peakResponseInFlightBytes: number;
  /** Most request body bytes any exchange had posted by the service worker and not yet read by the guest. */
  peakRequestInFlightBytes: number;
  /** The most recent transport failure: a budget overflow, a protocol violation or a lost peer. */
  lastFailure?: Error;
}

/**
 * Host-owned relay for one streamed preview exchange. It forwards frames
 * between the service worker and the guest without buffering any, and it stays
 * reachable when either end disappears: a terminated guest Worker or a stopped
 * service worker would otherwise leave the other side waiting forever.
 *
 * The relay does not trust either peer. It meters both directions against the
 * container's windows and total budgets and ends the exchange on the first
 * frame that exceeds one.
 */
class PreviewRelay {
  private closed = false;
  private headSeen = false;
  private requestEnded: boolean;
  private requestBytes = 0;
  private responseBytes = 0;
  private readonly request: WindowMeter;
  private readonly response: WindowMeter;
  private headTimer?: ReturnType<typeof setTimeout>;
  lastSeen = Date.now();
  constructor(
    readonly pid: number,
    private readonly client: MessagePort,
    private readonly guest: MessagePort,
    private readonly policy: ResourcePolicy,
    private readonly previewSocket: boolean,
    private readonly bodyLength: number | null,
    private readonly owner: {
      failed(error: Error): void;
      removed(relay: PreviewRelay): void;
    },
    private readonly onHead?: PreviewHeadHook,
    private readonly previewClient = false,
    readonly port = 0,
  ) {
    this.requestEnded = bodyLength === 0;
    this.request = new WindowMeter(policy.preview.requestWindowBytes);
    this.response = new WindowMeter(policy.preview.responseWindowBytes);
    const opts = { maxHeaderBytes: policy.http.headerBytes };
    client.onmessage = (event: MessageEvent<unknown>) => this.dispatch('client', event.data, opts);
    guest.onmessage = (event: MessageEvent<unknown>) => this.dispatch('guest', event.data, opts);
    client.onmessageerror = () => this.dispatch('client', undefined, opts);
    guest.onmessageerror = () => this.dispatch('guest', undefined, opts);
    this.awaitHead();
  }
  get peaks(): [request: number, response: number] {
    return [this.request.peak, this.response.peak];
  }
  private dispatch(side: 'client' | 'guest', data: unknown, opts: { maxHeaderBytes: number }) {
    if (this.closed) return;
    try {
      const frame = readFrame(data, opts);
      if (side === 'client') this.fromClient(frame);
      else this.fromGuest(frame);
    } catch {
      this.fail(502, 'Invalid guest reply', fault('EPROTO', `Invalid preview ${side} frame`));
    }
  }
  /** Restarts the wait for a response head; request progress counts as guest activity. */
  private awaitHead() {
    clearTimeout(this.headTimer);
    if (this.headSeen || this.closed) return;
    const limit = this.policy.timers.previewHostRequestMs;
    this.headTimer = setTimeout(
      () =>
        this.fail(
          503,
          'Guest unavailable',
          fault('ETIMEDOUT', 'Preview guest did not send a response head in time', { limit }),
        ),
      limit,
    );
  }
  private forward(port: MessagePort, frame: PreviewFrame) {
    port.postMessage(
      { version: VERSION, ...frame },
      frame.type === 'data' ? [frame.bytes.buffer] : [],
    );
  }
  private fromClient(frame: PreviewFrame | undefined) {
    if (this.closed) return;
    this.lastSeen = Date.now();
    if (frame?.type === 'ping') return;
    if (frame?.type === 'data' && !this.requestEnded && this.request.add(frame.bytes.byteLength)) {
      const limit = this.policy.preview.requestBodyBytes;
      this.requestBytes += frame.bytes.byteLength;
      if (this.requestBytes > limit) {
        this.fail(
          413,
          'Request exceeds 1 MiB',
          fault('E2BIG', 'Preview request body exceeds its budget', {
            limit,
            actual: this.requestBytes,
          }),
        );
        return;
      }
      if (this.bodyLength !== null && this.requestBytes > this.bodyLength) {
        this.fail(
          400,
          'Bad request',
          fault('EPROTO', 'Preview request body exceeds declared bodyLength', {
            limit: this.bodyLength,
            actual: this.requestBytes,
          }),
        );
        return;
      }
      this.forward(this.guest, frame);
      this.awaitHead();
      return;
    }
    if (frame?.type === 'end' && !this.requestEnded) {
      if (this.bodyLength !== null && this.requestBytes !== this.bodyLength) {
        this.fail(
          400,
          'Bad request',
          fault('EPROTO', 'Preview request ended before declared bodyLength', {
            limit: this.bodyLength,
            actual: this.requestBytes,
          }),
        );
        return;
      }
      this.requestEnded = true;
      this.forward(this.guest, frame);
      this.awaitHead();
      return;
    }
    if (frame?.type === 'credit' && this.response.remove(frame.bytes)) {
      this.forward(this.guest, frame);
      return;
    }
    // The browser went away, or the service worker reported its own failure
    // (an overflowing request, a timed-out head, an unusable reply).
    if (frame?.type === 'abort') {
      if (frame.error) this.owner.failed(reviveError({ ...frame.error }));
      try {
        this.forward(this.guest, { type: 'abort' });
      } finally {
        this.close();
      }
      return;
    }
    this.fail(502, 'Invalid guest reply', fault('EPROTO', 'Invalid preview request frame'));
  }
  private fromGuest(frame: PreviewFrame | undefined) {
    if (this.closed) return;
    if (frame?.type === 'head' && !this.headSeen) {
      // Guest heads must not carry relay/bridge-populated privileged fields.
      if (frame.previewSocket || frame.previewClient || frame.cookies !== undefined) {
        this.fail(502, 'Invalid guest reply', fault('EPROTO', 'Forged preview head fields'));
        return;
      }
      let headers = frame.headers;
      let cookies: CookieMirrorOp[] | undefined;
      if (this.onHead) {
        try {
          const rewritten = this.onHead(headers);
          const cap = Math.min(PREVIEW_HEADER_BYTES, this.policy.http.headerBytes);
          const checked = normalizePreviewHeaders(rewritten.headers, cap);
          if (!checked) throw new Error('bad headers');
          headers = checked;
          if (rewritten.cookies?.length) cookies = rewritten.cookies;
        } catch {
          this.fail(502, 'Invalid guest reply', fault('EPROTO', 'Invalid preview response head'));
          return;
        }
      }
      // Built strictly so no guest `...frame` keys leak previewSocket,
      // previewClient or cookies past embedder policy and onHead stripping.
      this.forward(this.client, {
        type: 'head',
        status: frame.status,
        headers,
        ...(this.previewSocket ? { previewSocket: true } : {}),
        ...(this.previewClient ? { previewClient: true } : {}),
        ...(cookies ? { cookies } : {}),
      });
      this.headSeen = true;
      clearTimeout(this.headTimer);
      return;
    }
    if (frame?.type === 'data' && this.headSeen && this.response.add(frame.bytes.byteLength)) {
      const limit = this.policy.preview.responseBytes;
      this.responseBytes += frame.bytes.byteLength;
      if (this.responseBytes > limit) {
        this.fail(
          502,
          'Invalid guest reply',
          fault('E2BIG', 'Preview response exceeds its budget', {
            limit,
            actual: this.responseBytes,
          }),
        );
        return;
      }
      this.forward(this.client, frame);
      return;
    }
    if (frame?.type === 'credit' && this.request.remove(frame.bytes)) {
      this.forward(this.client, frame);
      this.awaitHead();
      return;
    }
    if (frame?.type === 'end' && this.headSeen) {
      // The response is complete; whatever of the request is unread is dropped.
      try {
        this.forward(this.client, frame);
      } finally {
        this.close();
      }
      return;
    }
    if (frame?.type === 'abort') {
      if (frame.error) this.owner.failed(reviveError({ ...frame.error }));
      try {
        this.forward(this.client, frame);
      } finally {
        this.close();
      }
      return;
    }
    this.fail(502, 'Invalid guest reply', fault('EPROTO', 'Invalid preview response frame'));
  }
  /**
   * Ends the exchange from the host. Before the head the browser gets a
   * complete error response; after it the status is already delivered, so the
   * body stream is errored instead.
   */
  fail(status: number, text: string, error?: Error) {
    if (this.closed) return;
    this.closed = true;
    if (error) this.owner.failed(error);
    try {
      if (this.headSeen)
        this.forward(this.client, {
          type: 'abort',
          ...(error ? { error: errorRecord(error) } : {}),
        });
      else {
        this.forward(this.client, {
          type: 'head',
          status,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
        const max = Math.min(
          65536,
          this.policy.preview.responseWindowBytes,
          this.policy.preview.responseBytes,
        );
        const bytes = new TextEncoder().encode(text).slice(0, max);
        if (bytes.byteLength > 0) this.forward(this.client, { type: 'data', bytes });
        this.forward(this.client, { type: 'end' });
      }
    } catch {
      // A dead port or clone failure still tears the relay down below.
    }
    try {
      this.forward(this.guest, { type: 'abort' });
    } catch {
      // Ignore; teardown closes the port regardless.
    }
    this.teardown();
  }
  private close() {
    if (this.closed) return;
    this.closed = true;
    this.teardown();
  }
  private teardown() {
    clearTimeout(this.headTimer);
    for (const port of [this.client, this.guest]) {
      port.onmessage = null;
      port.onmessageerror = null;
      port.close();
    }
    this.owner.removed(this);
  }
}

/** Handle returned by open so forward failures tear down only this relay. */
export interface PreviewRelayHandle {
  fail(status: number, text: string, error?: Error): void;
}

/** Every streamed preview exchange of one container. */
export class PreviewRelays {
  private readonly relays = new Set<PreviewRelay>();
  private sweep?: ReturnType<typeof setInterval>;
  private peakRequest = 0;
  private peakResponse = 0;
  private lastFailure?: Error;
  constructor(private readonly policy: ResourcePolicy) {}
  get openCount(): number {
    return this.relays.size;
  }
  open(
    pid: number,
    client: MessagePort,
    guest: MessagePort,
    previewSocket: boolean,
    bodyLength: number | null,
    onHead?: PreviewHeadHook,
    previewClient = false,
    port = 0,
  ): PreviewRelayHandle {
    const relay = new PreviewRelay(
      pid,
      client,
      guest,
      this.policy,
      previewSocket,
      bodyLength,
      {
        failed: (error) => {
          this.lastFailure = error;
        },
        removed: (relay) => {
          this.measure(relay);
          this.relays.delete(relay);
          if (!this.relays.size) {
            clearInterval(this.sweep);
            this.sweep = undefined;
          }
        },
      },
      onHead,
      previewClient,
      port,
    );
    this.relays.add(relay);
    // One sweep for all exchanges. A service worker the browser stopped sends
    // no abort, so its silence is the only signal that the reader is gone.
    const idle = this.policy.timers.previewStreamIdleMs;
    this.sweep ??= setInterval(
      () => {
        for (const relay of this.relays)
          if (Date.now() - relay.lastSeen > idle)
            relay.fail(
              503,
              'Guest unavailable',
              fault('ETIMEDOUT', 'Preview stream reader stopped responding'),
            );
      },
      Math.max(1, Math.min(5000, Math.floor(idle / 3))),
    );
    return relay;
  }
  /** The owning process is gone: no frame will ever arrive from it. */
  closeProcess(pid: number, text: string): void {
    for (const relay of this.relays) if (relay.pid === pid) relay.fail(503, text);
  }
  closePort(port: number, text: string): void {
    for (const relay of this.relays) if (relay.port === port) relay.fail(503, text);
  }
  closeAll(text: string): void {
    for (const relay of this.relays) relay.fail(503, text);
  }
  private measure(relay: PreviewRelay) {
    const [request, response] = relay.peaks;
    if (request > this.peakRequest) this.peakRequest = request;
    if (response > this.peakResponse) this.peakResponse = response;
  }
  stats(): PreviewStreams {
    for (const relay of this.relays) this.measure(relay);
    return {
      open: this.relays.size,
      peakResponseInFlightBytes: this.peakResponse,
      peakRequestInFlightBytes: this.peakRequest,
      ...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
    };
  }
}
