import {
  PREVIEW_BRIDGE_CLOSE_MS,
  PREVIEW_BRIDGE_PATH,
  PREVIEW_BRIDGE_PORT_ISSUES,
  bridgeMessage,
  readBridgeMessage,
} from './preview-bridge-protocol';
import { PreviewCookieJar } from './preview-cookies';
import { derivePreviewId, newPreviewSecret, previewOriginFor } from './preview-origin';
import type { PreviewHeadHook } from './preview-relay';
import {
  type PreviewHeaders,
  normalizeFetchMetadata,
  normalizeRequestHeaders,
  validPreviewMethod,
  validPreviewUrl,
} from './preview-stream';
import { VERSION, fault, record } from './protocol';
import type { ResourcePolicy } from './resource-policy';

// Host side of per-origin preview (design section 5(a), 7.2 "preview bridge
// host module"). One hidden bridge iframe per previewed port, on an origin
// derived from a fresh secret committed to host/container/port/template so
// sibling ports and leaked URLs cannot impersonate the host. The bridge
// registers the origin's service worker and asks for a port; the host answers
// with one end of a MessageChannel bound to exactly this container and port.
//
// Trust: a message counts only when its source is the iframe this module
// created and its origin is that iframe's preview origin. A port is a
// capability for one (container, port); requests naming anything else are
// refused. Reissues are bounded per window plus lifetime.

const ISSUE_WINDOW_MS = 60_000;
const ISSUE_LIFETIME_CAP = 10_000;
const SUPERSEDED_GRACE_MS = 10_000;
const SUPERSEDED_CAP = 8;

interface BridgeHost {
  readonly containerId: string;
  readonly policy: ResourcePolicy;
  /**
   * Relays one `http` message and its exchange port, as for the root worker;
   * `onHead` rewrites the guest's response head before the preview worker sees it,
   * and `origin` supplies the authoritative preview origin for the `Host` header.
   */
  forward(
    message: Record<string, unknown>,
    port: MessagePort,
    onHead?: PreviewHeadHook,
    origin?: string,
  ): void;
  /** Relays one page WebSocket from `origin` into the guest's upgrade handler. */
  socket(
    message: Record<string, unknown>,
    port: MessagePort,
    origin: string,
    cookie?: string,
  ): void;
  /** Relays one preview client MessagePort from `origin` to `onPreviewClient` listeners. */
  previewClient(message: Record<string, unknown>, port: MessagePort, origin: string): void;
  /** Returns the configured clientScript for `port`, if active. */
  clientScript(port: number): string | undefined;
}

class Bridge {
  readonly frame: HTMLIFrameElement;
  private channel?: MessagePort;
  private readonly superseded = new Map<MessagePort, ReturnType<typeof setTimeout>>();
  private issued = 0;
  private readonly issueTimes: number[] = [];
  private tripped = false;
  private closed = false;
  private loaded = false;
  private ready = false;
  private failure?: Error;
  private readonly waiters = new Set<{ resolve(): void; reject(error: Error): void }>();
  private unregistered?: () => void;
  private closingPromise?: Promise<void>;
  // Decision 4: the runtime jar is the source of truth for this preview origin's
  // cookies. It lives here, in the host page, so it outlives a stopped preview
  // worker and HttpOnly values never enter a realm on the preview origin.
  private readonly cookies: PreviewCookieJar;
  // Whether the bridge, framed like the preview, could use document cookies; the
  // worker mirrors guest cookies into the page-visible store only then.
  private cookieMirror = false;
  constructor(
    readonly origin: string,
    readonly port: number,
    private readonly host: BridgeHost,
    private readonly hostOrigin: string,
    private readonly token: string,
    private readonly template: string,
  ) {
    this.cookies = new PreviewCookieJar(origin);
    this.frame = document.createElement('iframe');
    this.frame.hidden = true;
    this.frame.tabIndex = -1;
    this.frame.setAttribute('aria-hidden', 'true');
    const query = new URLSearchParams({
      host: hostOrigin,
      token,
      cid: host.containerId,
      port: String(port),
      tpl: template,
    });
    this.frame.src = origin + PREVIEW_BRIDGE_PATH + '?' + query.toString();
    (document.body ?? document.documentElement).append(this.frame);
  }
  get usable(): boolean {
    return !this.closed && !this.tripped && !this.failure;
  }
  get hasWaiters(): boolean {
    return this.waiters.size > 0;
  }
  get isReady(): boolean {
    return this.ready;
  }
  /** Resolves once the preview worker holds a port; rejects at `deadline`. */
  whenReady(deadline: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted)
      return Promise.reject(fault('ABORT_ERR', 'Preview aborted', { kind: 'lifecycle' }));
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed || this.tripped) return Promise.reject(fault('EPIPE', 'Preview bridge closed'));
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter = {
        resolve: () => {
          clear();
          resolve();
        },
        reject: (error: Error) => {
          clear();
          reject(error);
        },
      };
      const onAbort = () => {
        this.waiters.delete(waiter);
        clear();
        reject(fault('ABORT_ERR', 'Preview aborted', { kind: 'lifecycle' }));
      };
      const timer = setTimeout(
        () => {
          this.waiters.delete(waiter);
          clear();
          reject(
            fault(
              'ETIMEDOUT',
              `Preview bridge ${this.origin}${PREVIEW_BRIDGE_PATH} did not become ready; serve the runtime's preview-origin files there with the preview headers`,
            ),
          );
        },
        Math.max(0, deadline - Date.now()),
      );
      this.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  private settle(error?: Error) {
    if (error) this.failure ??= error;
    else if (!this.failure) this.ready = true;
    for (const waiter of this.waiters) {
      if (this.failure) waiter.reject(this.failure);
      else waiter.resolve();
    }
    this.waiters.clear();
  }
  /** A window message whose source and origin are this bridge's. */
  fromBridge(value: unknown) {
    const message = readBridgeMessage(value);
    if (!message) return;
    if (this.closed) {
      if (message.type === 'closed' && message.versionMatch) this.unregistered?.();
      return;
    }
    if (!message.versionMatch) {
      this.settle(
        fault('EPROTO', 'Incompatible preview bridge version; serve matching preview-origin files'),
      );
      return;
    }
    if (message.type === 'loaded' && !this.loaded) {
      this.loaded = true;
      this.frame.contentWindow?.postMessage(bridgeMessage('start'), this.origin);
      return;
    }
    if (message.type === 'need-port') {
      this.loaded = true;
      this.cookieMirror = message.data.documentCookies === true;
      this.issue();
    }
    if (message.type === 'failed') {
      this.loaded = true;
      this.settle(
        fault(
          'EASSET',
          `Preview bridge ${this.origin} could not register its service worker: ${String(message.data.message)}`,
        ),
      );
    }
    if (message.type === 'closed') this.unregistered?.();
  }
  private issue() {
    if (this.closed || this.tripped || this.failure) return;
    if (this.issued >= ISSUE_LIFETIME_CAP) {
      this.tripped = true;
      void this.close(fault('EPIPE', 'Preview bridge reissue limit exceeded'));
      return;
    }
    const now = Date.now();
    while (this.issueTimes.length && now - this.issueTimes[0] > ISSUE_WINDOW_MS)
      this.issueTimes.shift();
    // Over-burst requests are dropped rather than tripping `ready`: normal
    // unspammed activity resumes after the sliding window drains.
    if (this.issueTimes.length >= PREVIEW_BRIDGE_PORT_ISSUES) return;
    const target = this.frame.contentWindow;
    if (!target) return;
    this.issued++;
    this.issueTimes.push(now);
    const old = this.channel;
    if (old) {
      // Keep forwarding on superseded channels briefly: a spurious or racing
      // reissue must not discard an in-flight http/socket queued on the old
      // binding, whose exchange port then works independently.
      const timer = setTimeout(() => this.retireSuperseded(old), SUPERSEDED_GRACE_MS);
      this.superseded.set(old, timer);
      while (this.superseded.size > SUPERSEDED_CAP) {
        const oldest = this.superseded.keys().next().value;
        if (oldest) this.retireSuperseded(oldest);
        else break;
      }
    }
    const channel = new MessageChannel();
    this.channel = channel.port1;
    channel.port1.onmessage = (event: MessageEvent<unknown>) =>
      this.fromWorker(channel.port1, event);
    target.postMessage(
      bridgeMessage('port', {
        containerId: this.host.containerId,
        port: this.port,
        hostOrigin: this.hostOrigin,
        token: this.token,
        template: this.template,
        resources: this.host.policy,
        cookieMirror: this.cookieMirror,
      }),
      this.origin,
      [channel.port2],
    );
  }
  private retireSuperseded(port: MessagePort) {
    const timer = this.superseded.get(port);
    if (timer !== undefined) clearTimeout(timer);
    this.superseded.delete(port);
    port.onmessage = null;
    port.close();
  }
  private fromWorker(channel: MessagePort, event: MessageEvent<unknown>) {
    const data = event.data;
    const reply = event.ports[0];
    if (
      this.closed ||
      (channel !== this.channel && !this.superseded.has(channel)) ||
      !record(data)
    ) {
      reply?.close();
      return;
    }
    // Exchange requests use the frame protocol of src/preview-fetch.ts.
    if (data.type === 'http' && data.version === VERSION && reply) {
      if (data.containerId === this.host.containerId && data.port === this.port)
        this.forwardHttp(data, reply);
      else reply.close();
      return;
    }
    if (data.type === 'mirror-ack' && data.version === VERSION) {
      if (
        data.containerId === this.host.containerId &&
        data.port === this.port &&
        typeof data.token === 'string' &&
        data.token.length <= 128
      )
        this.cookies.ackMirror(data.token);
      reply?.close();
      return;
    }
    if (data.type === 'socket' && data.version === VERSION && reply) {
      if (
        data.containerId === this.host.containerId &&
        data.port === this.port &&
        validPreviewUrl(data.url) &&
        (data.cookie === undefined ||
          (typeof data.cookie === 'string' && data.cookie.length <= 65536))
      ) {
        const cookie = this.cookies.cookieHeader(
          {
            path: data.url.split('?')[0],
            crossSite: false,
            navigation: false,
            method: 'GET',
          },
          typeof data.cookie === 'string' ? data.cookie : undefined,
        );
        this.host.socket(data, reply, this.origin, cookie);
      } else {
        reply.postMessage({ version: VERSION, type: 'error' });
        reply.close();
      }
      return;
    }
    if (data.type === 'preview-client' && data.version === VERSION && reply) {
      if (data.containerId === this.host.containerId && data.port === this.port)
        this.host.previewClient(data, reply, this.origin);
      else reply.close();
      return;
    }
    if (data.type === 'client-script' && data.version === VERSION && reply) {
      if (data.containerId === this.host.containerId && data.port === this.port)
        reply.postMessage({ source: this.host.clientScript(this.port) });
      else reply.postMessage({});
      reply.close();
      return;
    }
    const message = readBridgeMessage(data);
    if (!message) {
      reply?.close();
      return;
    }
    if (message.type === 'alive' && reply) {
      reply.postMessage(bridgeMessage('alive'));
      reply.close();
      return;
    }
    // A superseded channel's late ready/refused does not represent current state.
    if (channel !== this.channel) {
      reply?.close();
      return;
    }
    if (message.type === 'ready')
      this.settle(
        message.versionMatch
          ? undefined
          : fault(
              'EPROTO',
              'Incompatible preview worker version; serve matching preview-origin files',
            ),
      );
    if (message.type === 'refused')
      this.settle(
        fault('EPROTO', 'Incompatible preview worker version; serve matching preview-origin files'),
      );
    reply?.close();
  }
  /**
   * Adds the jar's Cookie header to one request and moves the guest's
   * Set-Cookie from its response head into the jar. The worker reports the
   * request's SameSite context and the cookies page script can see.
   */
  private forwardHttp(data: Record<string, unknown>, reply: MessagePort) {
    // Pass malformed shapes through with stubbed bad fields so host forwardHttp
    // returns a clean 400 head/end instead of reply.close() dangling until alive.
    const headers = normalizeRequestHeaders(data.headers, this.host.policy.http.headerBytes);
    const fetchMetadata =
      data.fetchMetadata === undefined ? undefined : normalizeFetchMetadata(data.fetchMetadata);
    if (
      !validPreviewUrl(data.url) ||
      !validPreviewMethod(data.method) ||
      !headers ||
      (data.fetchMetadata !== undefined && !fetchMetadata)
    ) {
      this.host.forward({ type: 'http' }, reply, undefined, this.origin);
      return;
    }
    const path = data.url.split('?')[0];
    const page = headers.cookie;
    delete headers.cookie;
    const omit = data.omitCredentials === true;
    const mirrorToken =
      !omit &&
      this.cookieMirror &&
      typeof data.mirrorToken === 'string' &&
      data.mirrorToken.length > 0 &&
      data.mirrorToken.length <= 128
        ? data.mirrorToken
        : undefined;
    // Origin/navigation/crossSite all come from the preview realm and so are
    // spoofable to same-origin-fetch equivalent, but prevent arbitrary Origin
    // injection under crossSite=false with jar cookies attached.
    let crossSite = data.crossSite === true;
    if (Object.hasOwn(headers, 'origin') && headers.origin !== this.origin) crossSite = true;
    if (fetchMetadata?.site !== undefined && fetchMetadata.site !== 'same-origin') crossSite = true;
    const forwardedMetadata =
      fetchMetadata &&
      crossSite &&
      (fetchMetadata.site === 'same-origin' || fetchMetadata.site === 'none')
        ? { ...fetchMetadata, site: 'cross-site' as const }
        : fetchMetadata;
    const cookie = omit
      ? undefined
      : this.cookies.cookieHeader(
          {
            path,
            crossSite,
            navigation: data.navigation === true,
            method: data.method.toUpperCase(),
          },
          page,
        );
    if (cookie !== undefined) headers.cookie = cookie;
    // The SameSite context is for the jar only; pass only http envelope fields on.
    this.host.forward(
      {
        type: 'http',
        version: VERSION,
        containerId: this.host.containerId,
        port: this.port,
        method: data.method,
        url: data.url,
        headers,
        bodyLength: data.bodyLength,
        ...(forwardedMetadata ? { fetchMetadata: forwardedMetadata } : {}),
      },
      reply,
      (head) => {
        const values: string[] = [];
        const kept: PreviewHeaders = Object.create(null);
        for (const [name, value] of Object.entries(head))
          if (name.toLowerCase() === 'set-cookie') values.push(...[value].flat());
          else kept[name] = value;
        if (!values.length) return { headers: head };
        if (omit) return { headers: kept };
        return {
          headers: kept,
          cookies: this.cookies.store(values, path, Date.now(), mirrorToken),
        };
      },
      this.origin,
    );
  }
  /** Tells the worker the host is gone, asks the bridge to unregister it, then removes the frame. */
  close(reason?: Error): Promise<void> {
    if (reason && !this.closed) this.settle(reason);
    this.closingPromise ??= this.doClose();
    return this.closingPromise;
  }
  private async doClose(): Promise<void> {
    this.closed = true;
    this.settle(fault('EPIPE', 'Container closed'));
    const ports: MessagePort[] = [...this.superseded.keys()];
    if (this.channel) ports.push(this.channel);
    for (const timer of this.superseded.values()) clearTimeout(timer);
    this.superseded.clear();
    this.channel = undefined;
    for (const port of ports) {
      try {
        port.postMessage(bridgeMessage('closed'));
      } catch {
        // A closed channel needs no notice.
      }
      port.onmessage = null;
      port.close();
    }
    const target = this.frame.contentWindow;
    if ((this.loaded || this.ready) && target)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, PREVIEW_BRIDGE_CLOSE_MS);
        this.unregistered = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          target.postMessage(bridgeMessage('close'), this.origin);
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    this.unregistered = undefined;
    this.frame.remove();
  }
}

interface PendingCreate {
  cancelled?: Error;
  promise: Promise<Bridge>;
}

/** Every per-origin preview bridge of one container. */
export class PreviewBridges {
  private readonly bridges = new Map<number, Bridge>();
  private readonly closing = new Set<Bridge>();
  private readonly creating = new Map<number, PendingCreate>();
  private readonly openers = new Map<number, number>();
  private listening = false;
  private closed = false;
  private closingPromise?: Promise<void>;
  constructor(
    private readonly template: string,
    private readonly host: BridgeHost,
  ) {}
  private readonly onMessage = (event: MessageEvent<unknown>) => {
    for (const bridge of this.bridges.values())
      if (event.source === bridge.frame.contentWindow && event.origin === bridge.origin) {
        bridge.fromBridge(event.data);
        return;
      }
    for (const bridge of this.closing)
      if (event.source === bridge.frame.contentWindow && event.origin === bridge.origin) {
        bridge.fromBridge(event.data);
        return;
      }
  };
  private ensureBridge(port: number): Bridge | Promise<Bridge> {
    const existing = this.bridges.get(port);
    if (existing?.usable) return existing;
    if (existing) {
      this.bridges.delete(port);
      void this.closeOne(existing);
    }
    const inflight = this.creating.get(port);
    if (inflight && !inflight.cancelled) return inflight.promise;
    const state: PendingCreate = { promise: Promise.resolve(undefined as unknown as Bridge) };
    state.promise = (async () => {
      try {
        const hostOrigin = location.origin;
        const token = newPreviewSecret();
        const previewId = await derivePreviewId({
          hostOrigin,
          containerId: this.host.containerId,
          port,
          token,
        });
        if (state.cancelled) throw state.cancelled;
        if (this.closed) throw fault('EPIPE', 'Container closed');
        const origin = previewOriginFor(this.template, previewId, port);
        if (origin === hostOrigin) throw fault('EINVAL', 'Preview origin equals the host origin');
        if (!this.listening) {
          this.listening = true;
          window.addEventListener('message', this.onMessage);
        }
        const bridge = new Bridge(origin, port, this.host, hostOrigin, token, this.template);
        this.bridges.set(port, bridge);
        return bridge;
      } finally {
        if (this.creating.get(port) === state) this.creating.delete(port);
      }
    })();
    this.creating.set(port, state);
    return state.promise;
  }
  /** The URL of `port`'s preview origin, once its worker can reach the host. */
  async open(port: number, deadline: number, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw fault('ABORT_ERR', 'Preview aborted', { kind: 'lifecycle' });
    if (this.closed) throw fault('EPIPE', 'Container closed');
    this.openers.set(port, (this.openers.get(port) ?? 0) + 1);
    const releaseOpener = () => {
      const rem = (this.openers.get(port) ?? 1) - 1;
      if (rem > 0) this.openers.set(port, rem);
      else this.openers.delete(port);
      return rem;
    };
    let bridge: Bridge | undefined;
    try {
      const maybe = this.ensureBridge(port);
      bridge = maybe instanceof Promise ? await maybe : maybe;
      await bridge.whenReady(deadline, signal);
    } catch (error) {
      const rem = releaseOpener();
      // A per-waiter timeout/abort must not tear down a still-usable shared bridge
      // out from under a concurrent or earlier successful open on this port.
      if (bridge && (!bridge.usable || (rem <= 0 && !bridge.isReady))) {
        if (this.bridges.get(port) === bridge) this.bridges.delete(port);
        if (signal?.aborted) void this.closeOne(bridge);
        else await this.closeOne(bridge);
      }
      throw error;
    }
    releaseOpener();
    return bridge.origin + '/';
  }
  /** Evicts `port`'s bridge on server exit so re-preview starts on a fresh isolated origin and jar. */
  evict(port: number): void {
    const reason = fault('ESRCH', 'Preview owner exited');
    const bridge = this.bridges.get(port);
    if (bridge) {
      this.bridges.delete(port);
      void this.closeOne(bridge, reason);
    }
    const pending = this.creating.get(port);
    if (pending) {
      pending.cancelled ??= reason;
      this.creating.delete(port);
    }
  }
  private async closeOne(bridge: Bridge, reason?: Error): Promise<void> {
    this.closing.add(bridge);
    try {
      await bridge.close(reason);
    } finally {
      this.closing.delete(bridge);
    }
  }
  close(): Promise<void> {
    this.closingPromise ??= this.doClose();
    return this.closingPromise;
  }
  private async doClose(): Promise<void> {
    this.closed = true;
    const reason = fault('EPIPE', 'Container closed');
    const creating = [...this.creating.values()];
    for (const p of creating) p.cancelled ??= reason;
    this.creating.clear();
    // Kick off known closes before awaiting in-flight digests so close races
    // overlap and finish(pid) ordering is robust.
    const started = new Set<Bridge>([...this.bridges.values(), ...this.closing]);
    this.bridges.clear();
    const closes = [...started].map((bridge) => this.closeOne(bridge));
    for (const result of await Promise.allSettled(creating.map((p) => p.promise)))
      if (result.status === 'fulfilled') {
        if (this.bridges.get(result.value.port) === result.value)
          this.bridges.delete(result.value.port);
        closes.push(this.closeOne(result.value));
      }
    await Promise.all(closes);
    // An overlap with evict() could still be draining via unawaited closeOne.
    while (this.closing.size > 0)
      await Promise.all([...this.closing].map((bridge) => this.closeOne(bridge)));
    if (this.listening) window.removeEventListener('message', this.onMessage);
    this.listening = false;
  }
}
