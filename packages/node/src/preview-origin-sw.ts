import {
  PREVIEW_BRIDGE_PATH,
  PREVIEW_SOCKET_PATH,
  PREVIEW_WORKER_PATH,
  bridgeMessage,
  readBridgeMessage,
} from './preview-bridge-protocol';
import { PREVIEW_CLIENT_PATH, buildPreviewClientBundle } from './preview-client';
import { type CookieMirrorOp, type CookieRequest, pageCookieHeader } from './preview-cookies';
import { previewFetch } from './preview-fetch';
import { parseCommitmentInput, verifyPreviewOrigin } from './preview-origin';
import { validPreviewUrl } from './preview-stream';
import { VERSION, record } from './protocol';
import { DEFAULT_RESOURCE_POLICY, type ResourcePolicy, policyOrDefault } from './resource-policy';

// The service worker of one preview origin (design section 5(a)). It is built to
// dist/preview-origin/__inbrowser_preview_sw.js and served by the embedder at
// the root of every preview origin. It cannot reach the host page itself:
// `clients` and BroadcastChannel are same-origin only. The bridge document
// forwards one end of a MessageChannel issued by the host; this worker accepts
// it only after re-verifying the `hostOrigin`/`containerId`/`port`/secret
// commitment against its own origin so a bogus same-origin `bridge.html?host=`
// embed or sibling preview cannot install a hijack binding.
//
// The browser may stop this worker at any time, and the port dies with it. The
// next request finds the bridge among this origin's window clients and asks it
// for a new port; the host reissues one, up to its bound.

const sw = self as unknown as ServiceWorkerGlobalScope;

/** src/preview-origin-socket.ts, bundled; scripts/build.mjs defines it. */
declare const __PREVIEW_SOCKET_SOURCE__: string;
const PREVIEW_SOCKET_SOURCE = __PREVIEW_SOCKET_SOURCE__;

interface Host {
  channel: MessagePort;
  containerId: string;
  port: number;
  policy: ResourcePolicy;
  dead: boolean;
  lastOkAt: number;
}

const bootEpoch = crypto.randomUUID();
let host: Host | undefined;
let arrivalSeq = 0;
let acceptedArrival = 0;
let arrived: ((value: Host | undefined) => void) | undefined;
let recovering: Promise<Host | undefined> | undefined;

function dropHost(current: Host): void {
  if (current.dead) return;
  current.dead = true;
  current.channel.onmessage = null;
  current.channel.close();
  if (host === current) host = undefined;
}

const unavailable = () =>
  new Response('Preview host unavailable', {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  });

function isBridge(source: unknown): source is WindowClient {
  if (!record(source) || typeof source.url !== 'string') return false;
  try {
    const url = new URL(source.url);
    if (url.origin !== sw.location.origin || url.pathname !== PREVIEW_BRIDGE_PATH) return false;
    const rawPort = url.searchParams.get('port');
    return (
      parseCommitmentInput({
        hostOrigin: url.searchParams.get('host'),
        containerId: url.searchParams.get('cid'),
        port: rawPort && /^[1-9]\d{0,4}$/.test(rawPort) ? Number(rawPort) : undefined,
        token: url.searchParams.get('token'),
        template: url.searchParams.get('tpl'),
      }) !== undefined
    );
  } catch {
    return false;
  }
}

async function hasBridgeClient(): Promise<boolean> {
  try {
    const clients = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
    return clients.some(isBridge);
  } catch {
    return true;
  }
}

sw.addEventListener('activate', (event) => {
  event.waitUntil(sw.clients.claim());
});

/** Picks the freshest live binding in case reissue superseded `fallback` across awaits. */
function liveHost(fallback: Host): Host | undefined {
  if (host && !host.dead) return host;
  return fallback.dead ? undefined : fallback;
}

/**
 * A page socket (src/preview-origin-socket.ts) goes to the host on this
 * worker's bridge port, bound to its container and port; the host checks the
 * rest. Without a host the page's end hears an error at once.
 */
async function relaySocket(data: Record<string, unknown>, socket: MessagePort): Promise<void> {
  const got = validPreviewUrl(data.url) ? await connected() : undefined;
  let cookie: string | undefined;
  if (got && liveHost(got) && typeof data.url === 'string') {
    cookie = await pageCookies({
      path: data.url.split('?')[0],
      crossSite: false,
      navigation: false,
      method: 'GET',
    });
  }
  const target = got ? liveHost(got) : undefined;
  if (!target) {
    socket.postMessage({ version: VERSION, type: 'error' });
    socket.close();
    return;
  }
  target.channel.postMessage(
    {
      type: 'socket',
      version: VERSION,
      containerId: target.containerId,
      port: target.port,
      url: data.url,
      key: data.key,
      protocols: data.protocols,
      host: data.host,
      origin: data.origin,
      ...(cookie ? { cookie } : {}),
    },
    [socket],
  );
}

async function relayPreviewClient(
  data: Record<string, unknown>,
  clientPort: MessagePort,
): Promise<void> {
  const got = await connected();
  const target = got ? liveHost(got) : undefined;
  if (!target) {
    clientPort.close();
    return;
  }
  target.channel.postMessage(
    {
      type: 'preview-client',
      version: VERSION,
      containerId: target.containerId,
      port: target.port,
      origin: data.origin,
    },
    [clientPort],
  );
}

async function acceptPort(data: Record<string, unknown>, channel: MessagePort): Promise<void> {
  const arrival = ++arrivalSeq;
  // Install closed tracking before any await so a teardown racing validation
  // cannot be resurrected by a stale success. Ordering is by arrival, but
  // only successful validations advance `acceptedArrival` so a forged port
  // during digest cannot knock out a legitimate one.
  let earlyClosed = false;
  channel.onmessage = (incoming: MessageEvent<unknown>) => {
    if (readBridgeMessage(incoming.data)?.type === 'closed') earlyClosed = true;
  };
  const input = parseCommitmentInput({
    hostOrigin: data.hostOrigin,
    containerId: data.containerId,
    port: data.port,
    token: data.token,
    template: data.template,
  });
  const ok = input !== undefined && (await verifyPreviewOrigin(input, sw.location.origin));
  if (!ok || !input) {
    channel.onmessage = null;
    channel.postMessage(bridgeMessage('refused'));
    channel.close();
    return;
  }
  if (earlyClosed || arrival < acceptedArrival) {
    channel.onmessage = null;
    channel.close();
    return;
  }
  acceptedArrival = arrival;
  const previous = host;
  const next: Host = {
    channel,
    containerId: input.containerId,
    port: input.port,
    policy: policyOrDefault(data.resources),
    dead: false,
    lastOkAt: Date.now(),
  };
  host = next;
  mirroring = !mirrorBroken && data.cookieMirror === true && 'cookieStore' in sw;
  channel.onmessage = (incoming: MessageEvent<unknown>) => {
    // The host tore the container down: forget this port so later requests
    // answer 503 instead of waiting on a page that will never reply.
    if (readBridgeMessage(incoming.data)?.type === 'closed') dropHost(next);
  };
  if (previous) dropHost(previous);
  channel.postMessage(bridgeMessage('ready'));
  arrived?.(next);
}

sw.addEventListener('message', (event) => {
  if (
    record(event.data) &&
    event.data.type === 'socket' &&
    event.data.version === VERSION &&
    event.ports[0]
  ) {
    event.waitUntil(relaySocket(event.data, event.ports[0]));
    return;
  }
  if (
    record(event.data) &&
    event.data.type === 'preview-client' &&
    event.data.version === VERSION &&
    event.ports[0]
  ) {
    event.waitUntil(relayPreviewClient(event.data, event.ports[0]));
    return;
  }
  const message = readBridgeMessage(event.data);
  const channel = event.ports[0];
  if (!message || message.type !== 'port' || !channel || !isBridge(event.source)) {
    channel?.close();
    return;
  }
  if (!message.versionMatch) {
    channel.postMessage(bridgeMessage('refused'));
    channel.close();
    return;
  }
  event.waitUntil(acceptPort(message.data, channel));
});

/** The live host port, recovering one through the bridge when this worker restarted. */
async function connected(): Promise<Host | undefined> {
  let current = host && !host.dead ? host : undefined;
  if (current && Date.now() - current.lastOkAt > 2000) {
    if (!(await hasBridgeClient())) dropHost(current);
    current = host && !host.dead ? host : undefined;
  }
  if (current) return current;
  recovering ??= (async () => {
    try {
      const clients = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // A port may have landed while matchAll was pending.
      if (host && !host.dead) return host;
      const bridges = clients.filter(isBridge);
      if (!bridges.length) return undefined;
      const wait = new Promise<Host | undefined>((resolve) => {
        const timer = setTimeout(
          () => resolve(host && !host.dead ? host : undefined),
          Math.max(DEFAULT_RESOURCE_POLICY.timers.previewDiscoverMs, 5000),
        );
        arrived = (value) => {
          clearTimeout(timer);
          resolve(value && !value.dead ? value : host && !host.dead ? host : undefined);
        };
      });
      for (const bridge of bridges)
        bridge.postMessage(bridgeMessage('need-port', { epoch: bootEpoch }));
      return await wait;
    } finally {
      recovering = undefined;
      arrived = undefined;
    }
  })();
  return recovering;
}

// Cookie mirror (decision 4). The host's jar is the source of truth; script-visible
// guest cookies are replayed into this origin's store through the Cookie Store API
// so page script sees them in document.cookie, and cookies page script wrote are
// read back for each request. The bridge reports whether a framed document on this
// origin can use cookies at all (not when the host is cross-site and the frame is
// a third party); per-op rejections are skipped so one odd set/delete cannot
// disable unheld page->guest propagation for the session, while timeouts disable.
const MIRROR_MS = 1000;
let mirroring = false;
let mirrorBroken = false;
let nextMirrorToken = 0;
const mirrorInstance = crypto.randomUUID();
let storeChain: Promise<unknown> = Promise.resolve();

function withStore<T>(fn: () => Promise<T>): Promise<T> {
  const next = storeChain.then(fn, fn);
  storeChain = next.catch(() => {});
  return next;
}

class MirrorTimeout extends Error {}

function bounded<T>(operation: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new MirrorTimeout('Cookie Store timed out')), MIRROR_MS);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function breakMirror(): false {
  mirrorBroken = true;
  mirroring = false;
  return false;
}

async function mirrorCookies(ops: CookieMirrorOp[]): Promise<boolean> {
  if (!mirroring) return true;
  // Deletes first: skipped deletes cause zombie leaks, and ops are deduped per
  // slot by store(). Missing the deadline or a bounded timeout disables
  // mirroring so no stale page cookie or late delete can interact with re-sets.
  const ordered = ops.some((o) => o.op === 'delete')
    ? [...ops.filter((o) => o.op === 'delete'), ...ops.filter((o) => o.op === 'set')]
    : ops;
  const deadline = Date.now() + 3000;
  for (const op of ordered) {
    if (!mirroring) return false;
    if (Date.now() > deadline) return breakMirror();
    try {
      if (op.op === 'set')
        await bounded(
          sw.cookieStore.set({
            name: op.name,
            value: op.value,
            path: op.path,
            expires: op.expires,
            sameSite: op.sameSite,
          }),
        );
      else await bounded(sw.cookieStore.delete({ name: op.name, path: op.path }));
    } catch (err) {
      if (err instanceof MirrorTimeout) return breakMirror();
    }
  }
  return mirroring;
}

/**
 * The Cookie header page script's cookies form for `request`, when the mirror
 * works. The worker's `getAll()` answers for its scope URL (`/`); Chromium 145
 * refuses a `url` option naming a request path ("URL must be within Service
 * Worker scope"). `pageCookieHeader` applies path and SameSite as the jar does.
 */
function pageCookies(request: CookieRequest): Promise<string | undefined> {
  if (!mirroring) return Promise.resolve(undefined);
  return withStore(async () => {
    if (!mirroring) return undefined;
    try {
      const cookies: readonly unknown[] = await bounded(sw.cookieStore.getAll());
      return pageCookieHeader(cookies, request);
    } catch {
      breakMirror();
      return undefined;
    }
  });
}

/**
 * A navigation into the preview started by anything but this origin's own
 * documents is cross-site for SameSite. The fetch event does not name the
 * initiator: Chromium's `clientId` on a navigation is the navigated frame's
 * current document even when the host page set the frame's `src`. The referrer
 * does carry the initiator's origin under every policy but `no-referrer`; a
 * navigation without one counts as cross-site, the conservative reading.
 * Subresource requests reach this worker only from its own clients.
 */
function crossSite(request: Request): boolean {
  if (request.mode !== 'navigate') return false;
  if (request.referrer) {
    try {
      return new URL(request.referrer).origin !== sw.location.origin;
    } catch {
      return true;
    }
  }
  const sfs = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (sfs === 'same-origin') return false;
  if (sfs === 'cross-site' || sfs === 'same-site' || sfs === 'none') return true;
  if (
    request.method !== 'GET' &&
    request.method !== 'HEAD' &&
    request.headers.get('origin') === sw.location.origin
  )
    return false;
  return true;
}

/** True while `current` is not dropped and its host page answers. */
async function alive(current: Host): Promise<boolean> {
  if (current.dead) return false;
  // Fast gone-check analogous to prefix mode's `clients.get`: an ungracefully
  // discarded host removes its bridge iframe even if no `closed` arrived.
  if (!(await hasBridgeClient())) {
    dropHost(current);
    return false;
  }
  if (current.dead) return false;
  return new Promise((resolve) => {
    const reply = new MessageChannel();
    const timer = setTimeout(() => {
      reply.port1.close();
      dropHost(current);
      resolve(false);
    }, current.policy.timers.previewStreamIdleMs);
    reply.port1.onmessage = () => {
      clearTimeout(timer);
      reply.port1.close();
      if (current.dead) {
        resolve(false);
        return;
      }
      current.lastOkAt = Date.now();
      resolve(true);
    };
    try {
      current.channel.postMessage(bridgeMessage('alive'), [reply.port2]);
    } catch {
      clearTimeout(timer);
      reply.port1.close();
      reply.port2.close();
      dropHost(current);
      resolve(false);
    }
  });
}

sw.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  // Other origins, and this origin's own bridge and worker files, are the network's.
  if (url.origin !== sw.location.origin) return;
  if (url.pathname === PREVIEW_BRIDGE_PATH || url.pathname === PREVIEW_WORKER_PATH) return;
  if (url.pathname === PREVIEW_SOCKET_PATH) {
    event.respondWith(
      new Response(PREVIEW_SOCKET_SOURCE, {
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
        },
      }),
    );
    return;
  }
  if (url.pathname === PREVIEW_CLIENT_PATH) {
    event.respondWith(
      (async () => {
        const got = await connected();
        const target = got ? liveHost(got) : undefined;
        if (!target) return unavailable();
        return new Promise<Response>((resolve) => {
          const reply = new MessageChannel();
          const timer = setTimeout(() => {
            reply.port1.close();
            resolve(
              new Response('Preview client host timed out', {
                status: 504,
                headers: {
                  'Content-Type': 'text/plain; charset=utf-8',
                  'Cross-Origin-Resource-Policy': 'cross-origin',
                  'Cross-Origin-Embedder-Policy': 'require-corp',
                },
              }),
            );
          }, target.policy.timers.previewModuleRequestMs);
          reply.port1.onmessage = (msg: MessageEvent<unknown>) => {
            clearTimeout(timer);
            reply.port1.close();
            if (!target.dead) target.lastOkAt = Date.now();
            const data = msg.data;
            if (!record(data) || typeof data.source !== 'string') {
              resolve(
                new Response('Preview client script unavailable', {
                  status: 404,
                  headers: {
                    'Content-Type': 'text/plain; charset=utf-8',
                    'Cross-Origin-Resource-Policy': 'cross-origin',
                    'Cross-Origin-Embedder-Policy': 'require-corp',
                  },
                }),
              );
              return;
            }
            resolve(
              new Response(buildPreviewClientBundle(data.source), {
                headers: {
                  'Content-Type': 'text/javascript; charset=utf-8',
                  'Cache-Control': 'no-store',
                  'Cross-Origin-Resource-Policy': 'cross-origin',
                  'Cross-Origin-Embedder-Policy': 'require-corp',
                },
              }),
            );
          };
          target.channel.postMessage(
            {
              type: 'client-script',
              version: VERSION,
              containerId: target.containerId,
              port: target.port,
            },
            [reply.port2],
          );
        });
      })(),
    );
    return;
  }
  event.respondWith(
    (async () => {
      if (request.signal.aborted) return Response.error();
      const got = await connected();
      if (!got || !liveHost(got)) return unavailable();
      if (request.signal.aborted) return Response.error();
      // `omit` suppresses jar/page send and store; `same-origin` and `include`
      // both carry credentials for this same-origin handled fetch.
      const omit = request.credentials === 'omit';
      const context: CookieRequest = {
        path: url.pathname,
        crossSite: crossSite(request),
        navigation: request.mode === 'navigate',
        method: request.method,
      };
      const target = liveHost(got);
      if (!target) return unavailable();
      const mirrorToken = omit ? undefined : `${mirrorInstance}:${++nextMirrorToken}`;
      let sentOn = target;
      let delivered = false;
      let deliveryPort: MessagePort | undefined;
      let deliveryTimer: ReturnType<typeof setTimeout> | undefined;
      let deliveryDone: Promise<void> | undefined;
      let resolveDelivery: (() => void) | undefined;
      const clearDelivery = () => {
        clearTimeout(deliveryTimer);
        deliveryPort?.close();
        deliveryPort = undefined;
        resolveDelivery?.();
        resolveDelivery = undefined;
      };
      try {
        const response = await previewFetch(request, {
          containerId: target.containerId,
          port: target.port,
          url: url.pathname + url.search,
          // The injected bridge script resolves against this: PREVIEW_SOCKET_PATH.
          assetBaseURL: sw.location.origin + '/__inbrowser__/',
          socketSource: PREVIEW_SOCKET_SOURCE,
          policy: target.policy,
          mode: 'origin',
          cookieContext: {
            crossSite: context.crossSite,
            navigation: context.navigation,
            ...(omit ? { omitCredentials: true } : {}),
          },
          ...(omit
            ? {}
            : {
                resolveCookie: () => pageCookies(context),
                mirrorCookies: (ops: CookieMirrorOp[]) =>
                  withStore(async () => {
                    const ok = await mirrorCookies(ops);
                    if (ok && mirrorToken) {
                      // `withStore` serializes getAll vs delete; this tick lets
                      // a preceding getAll's send post to the channel before the
                      // ack clears host tombstones, while acking before the
                      // response resolves unblocks post-delete JS re-sets.
                      await new Promise<void>((r) => setTimeout(r, 0));
                      const cur = liveHost(target);
                      if (cur) {
                        try {
                          cur.channel.postMessage({
                            type: 'mirror-ack',
                            version: VERSION,
                            containerId: cur.containerId,
                            port: cur.port,
                            token: mirrorToken,
                          });
                        } catch {
                          // Ignore on closed channel; 5s host fallback applies.
                        }
                      }
                    }
                  }),
              }),
          send: (message, transfer) => {
            const cur = liveHost(target);
            if (cur) sentOn = cur;
            // A dead post is harmlessly dropped by MessagePort semantics.
            sentOn.channel.postMessage(
              mirrorToken ? { ...message, mirrorToken } : message,
              transfer,
            );
            // FIFO delivery probe: if this answers, `http` above reached host
            // dispatch and the exchange's own port drives head/body; a later
            // `host` replacement then cannot strand this fetch.
            const reply = new MessageChannel();
            deliveryPort = reply.port1;
            deliveryDone = new Promise<void>((resolve) => {
              resolveDelivery = resolve;
            });
            const bound = sentOn;
            reply.port1.onmessage = () => {
              delivered = true;
              if (!bound.dead) bound.lastOkAt = Date.now();
              clearDelivery();
            };
            deliveryTimer = setTimeout(clearDelivery, bound.policy.timers.previewStreamIdleMs);
            bound.channel.postMessage(bridgeMessage('alive'), [reply.port2]);
          },
          alive: async () => {
            if (sentOn.dead && !delivered && deliveryDone) await deliveryDone;
            if (sentOn.dead && !delivered) return false;
            for (;;) {
              const cur = host && !host.dead ? host : undefined;
              if (!cur) return false;
              if (await alive(cur)) return true;
              if (host === cur || !host || host.dead) return false;
            }
          },
        });
        // A resolved head (or early/cleanup failure) settles delivery; the ack
        // on `deliveryPort` races the head on `http`'s exchange port.
        delivered = true;
        return response;
      } finally {
        clearDelivery();
      }
    })(),
  );
});
