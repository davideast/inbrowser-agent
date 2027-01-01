import { assetLocation } from './asset-location';
import { PREVIEW_CLIENT_PATH, buildPreviewClientBundle } from './preview-client';
import { previewFetch } from './preview-fetch';
import { VERSION, record } from './protocol';
import { DEFAULT_RESOURCE_POLICY, type ResourcePolicy, policyOrDefault } from './resource-policy';
let installed = false;

const TAG = 'runtime';
const PATH_RE =
  /^\/__(preview|modules)__\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/([1-9]\d{0,9})(\/.*)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

function isRuntimePathname(pathname: string): boolean {
  if (pathname.startsWith('/__preview__/') || pathname.startsWith('/__modules__/')) return true;
  if (!pathname.startsWith('/') || !pathname.includes('%')) return false;
  const slash = pathname.indexOf('/', 1);
  if (slash < 0 || slash > 128) return false;
  try {
    const first = decodeURIComponent(pathname.slice(1, slash));
    return first === '__preview__' || first === '__modules__';
  } catch {
    return false;
  }
}

/** Host fetch handlers must leave these same-origin routes to the runtime. */
export function isRuntimeRequest(request: Request): boolean {
  try {
    const url = new URL(request.url);
    return url.origin === self.location.origin && isRuntimePathname(url.pathname);
  } catch {
    return false;
  }
}

async function digestHex(prefix: string, body: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prefix + body)),
  );
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

async function deriveContainerId(secret: string): Promise<string> {
  const h = (await digestHex('inbrowser-container-v1\0', secret)).split('');
  h[12] = '4';
  h[16] = ((Number.parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const s = h.slice(0, 32).join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

async function validSecret(containerId: string, secret: unknown): Promise<boolean> {
  if (typeof secret !== 'string' || !HEX64_RE.test(secret)) return false;
  try {
    return (await deriveContainerId(secret)) === containerId;
  } catch {
    return false;
  }
}

interface Owner {
  clientId: string;
  assetBaseURL: string;
  policy: ResourcePolicy;
  originMode: boolean;
}

export interface RuntimeServiceWorkerOptions {
  /** Whether a `{ type: 'claim' }` message from boot invokes `clients.claim()` (default true). */
  allowClaim?: boolean;
}

/** Install routing only; the host owns installation and initial activation. */
export function installRuntimeServiceWorker(options: RuntimeServiceWorkerOptions = {}): void {
  if (installed) return;
  installed = true;
  const allowClaim = options.allowClaim !== false;
  // This helper is invoked solely inside a ServiceWorkerGlobalScope.
  const sw = self as unknown as ServiceWorkerGlobalScope;
  // One service worker serves several containers, so each container's policy
  // lives in its owner record rather than in a realm-wide accessor.
  const owners = new Map<string, Owner>();
  const socketSources = new Map<string, Promise<string | undefined>>();
  const loadSocketSource = (baseURL: string): Promise<string | undefined> => {
    const existing = socketSources.get(baseURL);
    if (existing) return existing;
    const url = new URL('preview-socket.js', baseURL).href;
    const pending = fetch(url, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) {
          socketSources.delete(baseURL);
          return undefined;
        }
        return await res.text();
      })
      .catch(() => {
        socketSources.delete(baseURL);
        return undefined;
      });
    if (socketSources.size >= 16) {
      const oldest = socketSources.keys().next().value;
      if (oldest !== undefined) socketSources.delete(oldest);
    }
    socketSources.set(baseURL, pending);
    return pending;
  };
  const discovering = new Map<string, Promise<void>>();
  const discoverWakers = new Map<string, () => void>();
  const unregSeq = new Map<string, number>();
  const inflight = new Map<string, number>();
  let opSeq = 0;
  const enterOp = (key: string) => {
    inflight.set(key, (inflight.get(key) ?? 0) + 1);
    return ++opSeq;
  };
  const leaveOp = (key: string) => {
    const n = (inflight.get(key) ?? 0) - 1;
    if (n > 0) inflight.set(key, n);
    else {
      inflight.delete(key);
      unregSeq.delete(key);
    }
  };
  const assetBase = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return;
    try {
      const href = assetLocation(value, sw.location.href).href;
      // Refuse a preview/modules path as asset base so injected scripts are not guest output.
      const path = new URL(href).pathname;
      if (path.startsWith('/__preview__/') || path.startsWith('/__modules__/')) return;
      return href;
    } catch {
      return;
    }
  };
  const discoverOnce = (containerId: string): Promise<void> => {
    const inflight = discovering.get(containerId);
    if (inflight) return inflight;
    const op = (async () => {
      try {
        const query = await digestHex('inbrowser-discover-v1\0', containerId);
        const clients = await sw.clients.matchAll({ type: 'window' });
        if (owners.has(containerId) || !clients.length) return;
        // Enter per-client ops before broadcasting: a host may reply on port2
        // and then tear down sending `unregister` on controller.postMessage,
        // and the unreg can be dispatched before the reply across channels.
        const bSeqs = new Map<string, number>();
        for (const client of clients) {
          const key = `${containerId}:${client.id}`;
          if (!bSeqs.has(key)) bSeqs.set(key, enterOp(key));
        }
        try {
          await new Promise<void>((resolve) => {
            let settled = false;
            const ports: MessagePort[] = [];
            const done = () => {
              if (settled) return;
              settled = true;
              discoverWakers.delete(containerId);
              clearTimeout(timer);
              for (const p of ports) {
                p.onmessage = null;
                p.close();
              }
              resolve();
            };
            discoverWakers.set(containerId, done);
            // Per-container overrides are gone after restart and unrelated windows
            // do not reply; early-resolve means only genuine misses wait this out.
            const timer = setTimeout(
              done,
              Math.max(DEFAULT_RESOURCE_POLICY.timers.previewDiscoverMs, 2000),
            );
            for (const client of clients) {
              const channel = new MessageChannel();
              ports.push(channel.port1);
              const key = `${containerId}:${client.id}`;
              const seq = bSeqs.get(key)!;
              channel.port1.onmessage = (discoverEvent: MessageEvent<unknown>) => {
                const reply: unknown = discoverEvent.data;
                const assetBaseURL = record(reply) ? assetBase(reply.assetBaseURL) : undefined;
                if (
                  settled ||
                  !record(reply) ||
                  reply.version !== VERSION ||
                  reply.containerId !== containerId ||
                  assetBaseURL === undefined
                )
                  return;
                enterOp(key);
                void validSecret(containerId, reply.secret).then(
                  (ok) => {
                    const stale = (unregSeq.get(key) ?? 0) > seq;
                    leaveOp(key);
                    if (settled || !ok || stale || owners.has(containerId)) return;
                    owners.set(containerId, {
                      clientId: client.id,
                      assetBaseURL,
                      policy: policyOrDefault(reply.resources),
                      originMode: reply.originMode === true,
                    });
                    done();
                  },
                  () => leaveOp(key),
                );
              };
              try {
                client.postMessage(
                  { __inbrowser: TAG, type: 'discover', version: VERSION, query },
                  [channel.port2],
                );
              } catch {
                channel.port2.close();
              }
            }
          });
        } finally {
          for (const key of bSeqs.keys()) leaveOp(key);
        }
      } catch {
        // Leave owner absent so fetch answers 503.
      } finally {
        discovering.delete(containerId);
      }
    })();
    discovering.set(containerId, op);
    return op;
  };
  const resolveOwner = async (containerId: string) => {
    let owner = owners.get(containerId);
    if (owner) {
      const existing = await sw.clients.get(owner.clientId);
      if (existing) return { owner, client: existing };
      if (owners.get(containerId) === owner) owners.delete(containerId);
      owner = owners.get(containerId);
    }
    // A service worker may restart between requests. Recover ownership from live hosts.
    if (!owner) {
      await discoverOnce(containerId);
      owner = owners.get(containerId);
    }
    const client = owner ? await sw.clients.get(owner.clientId) : undefined;
    if (!client && owner && owners.get(containerId) === owner) owners.delete(containerId);
    return client && owner ? { owner, client } : undefined;
  };
  sw.addEventListener('message', (event) => {
    const data = event.data;
    if (!record(data) || data.__inbrowser !== TAG || !event.source || !('id' in event.source))
      return;
    const source = event.source as Client;
    // Hard-refresh bypasses the active controller; an activate-only claim would
    // never fire for an unchanged worker.
    if (data.type === 'claim' && data.version === VERSION && source.type === 'window') {
      const reply = event.ports[0];
      if (!allowClaim) {
        reply?.postMessage({ __inbrowser: TAG, ok: false });
        reply?.close();
        return;
      }
      event.waitUntil(
        sw.clients.claim().then(
          () => {
            reply?.postMessage({ __inbrowser: TAG, ok: true });
            reply?.close();
          },
          () => {
            reply?.postMessage({ __inbrowser: TAG, ok: false });
            reply?.close();
          },
        ),
      );
      return;
    }
    if (typeof data.containerId !== 'string' || !UUID_RE.test(data.containerId)) {
      if (data.type === 'register') {
        event.ports[0]?.postMessage({
          __inbrowser: TAG,
          type: 'registered',
          version: VERSION,
          containerId: data.containerId,
          ok: false,
        });
      }
      event.ports[0]?.close();
      return;
    }
    const containerId = data.containerId;
    if (data.type === 'register') {
      const reply = event.ports[0];
      const assetBaseURL = assetBase(data.assetBaseURL);
      const baseOk =
        data.version === VERSION && assetBaseURL !== undefined && source.type === 'window';
      const key = `${containerId}:${source.id}`;
      const seq = baseOk ? enterOp(key) : 0;
      event.waitUntil(
        (async () => {
          try {
            let ok = baseOk && (await validSecret(containerId, data.secret));
            if (ok && owners.size >= 256 && !owners.has(containerId)) {
              const live = new Set(
                (await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })).map(
                  (c) => c.id,
                ),
              );
              for (const [cid, rec] of owners) if (!live.has(rec.clientId)) owners.delete(cid);
              if (owners.size >= 1024) ok = false;
            }
            if (ok && assetBaseURL !== undefined) {
              const existing = owners.get(containerId);
              if (
                existing &&
                existing.clientId !== source.id &&
                (await sw.clients.get(existing.clientId))
              ) {
                // Reject takeover of a live differing window's binding.
                reply?.postMessage({
                  __inbrowser: TAG,
                  type: 'registered',
                  version: VERSION,
                  containerId,
                  ok: false,
                });
                reply?.close();
                return;
              }
              if ((unregSeq.get(key) ?? 0) <= seq) {
                owners.set(containerId, {
                  clientId: source.id,
                  assetBaseURL,
                  policy: policyOrDefault(data.resources),
                  originMode: data.originMode === true,
                });
                discoverWakers.get(containerId)?.();
              }
            }
            reply?.postMessage({
              __inbrowser: TAG,
              type: 'registered',
              version: VERSION,
              containerId,
              ok,
            });
            reply?.close();
          } finally {
            if (baseOk) leaveOp(key);
          }
        })(),
      );
      return;
    }
    if (data.type === 'unregister' && data.version === VERSION) {
      const key = `${containerId}:${source.id}`;
      if (inflight.has(key)) unregSeq.set(key, ++opSeq);
      if (owners.get(containerId)?.clientId === source.id) owners.delete(containerId);
      return;
    }
    if (data.type === 'socket' && data.version === VERSION && event.ports[0]) {
      const port = event.ports[0];
      event.waitUntil(
        (async () => {
          const resolved = await resolveOwner(containerId);
          if (resolved && !resolved.owner.originMode) {
            resolved.client.postMessage(
              {
                __inbrowser: TAG,
                type: 'socket',
                version: VERSION,
                containerId,
                port: data.port,
                url: data.url,
                key: data.key,
                protocols: data.protocols,
                host: data.host,
                origin: data.origin,
              },
              [port],
            );
          } else {
            port.postMessage({ version: VERSION, type: 'error' });
            port.close();
          }
        })(),
      );
      return;
    }
    if (data.type === 'preview-client' && data.version === VERSION && event.ports[0]) {
      const port = event.ports[0];
      event.waitUntil(
        (async () => {
          const resolved = await resolveOwner(containerId);
          if (resolved && !resolved.owner.originMode) {
            resolved.client.postMessage(
              {
                __inbrowser: TAG,
                type: 'preview-client',
                version: VERSION,
                containerId,
                port: data.port,
                origin: data.origin,
              },
              [port],
            );
          } else port.close();
        })(),
      );
    }
  });
  const errResponse = (status: number, text: string): Response =>
    new Response(text, {
      status,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
    });
  sw.addEventListener('fetch', (event) => {
    const request = event.request;
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return;
    }
    if (url.origin !== sw.location.origin || !isRuntimePathname(url.pathname)) return;
    // Refuse percent-encoded or non-canonical prefixes so they cannot fall
    // through to host network handlers that decode differently.
    const match = url.pathname.match(PATH_RE);
    if (!match) {
      event.respondWith(errResponse(400, 'Bad request'));
      return;
    }
    const [, route, containerId, portStr, pathname] = match;
    const portNum = Number(portStr);
    if (route === 'preview' && portNum > 65535) {
      event.respondWith(errResponse(400, 'Bad request'));
      return;
    }
    const isModuleImportRequest =
      request.destination === 'script' ||
      // Dedicated module workers (e.g. Firefox) fetch static descendant module
      // imports with destination 'worker' and mode 'cors', whereas top-level
      // `new Worker()` fetches use mode 'same-origin' and `fetch()` uses ''.
      (request.destination === 'worker' && request.mode === 'cors');
    if (
      route === 'modules' &&
      (request.method !== 'GET' ||
        url.search !== '' ||
        request.mode === 'navigate' ||
        (request.mode as string) === 'nested-navigate' ||
        !isModuleImportRequest)
    ) {
      // Module serves are consume-on-fetch; reject non-import fetches early.
      event.respondWith(errResponse(400, 'Bad request'));
      return;
    }
    event.respondWith(
      (async () => {
        const resolved = await resolveOwner(containerId);
        if (!resolved) return errResponse(503, 'Container host unavailable');
        const { owner, client } = resolved;
        // Origin-mode containers only use the root worker for `__modules__/`;
        // serving host-origin `/__preview__/` would let a navigated preview or
        // bridge frame execute guest responses as first-party host content.
        if (route === 'preview' && owner.originMode)
          return errResponse(503, 'Prefix preview disabled in origin mode');
        const assetBaseURL = owner.assetBaseURL;
        const limits = owner.policy.preview;
        const deadlines = owner.policy.timers;
        if (route === 'preview' && pathname === PREVIEW_CLIENT_PATH) {
          return new Promise<Response>((resolve) => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => {
              channel.port1.close();
              resolve(errResponse(504, 'Preview client host timed out'));
            }, deadlines.previewModuleRequestMs);
            channel.port1.onmessage = (replyEvent: MessageEvent<unknown>) => {
              clearTimeout(timer);
              channel.port1.close();
              const reply = replyEvent.data;
              if (!record(reply) || typeof reply.source !== 'string') {
                resolve(errResponse(404, 'Preview client script unavailable'));
                return;
              }
              resolve(
                new Response(
                  buildPreviewClientBundle(reply.source, { containerId, port: portNum }),
                  {
                    headers: {
                      'Content-Type': 'text/javascript; charset=utf-8',
                      'Cache-Control': 'no-store',
                      'Cross-Origin-Resource-Policy': 'same-origin',
                    },
                  },
                ),
              );
            };
            client.postMessage(
              {
                __inbrowser: TAG,
                type: 'client-script',
                version: VERSION,
                containerId,
                port: portNum,
              },
              [channel.port2],
            );
          });
        }
        if (route === 'modules') {
          if (url.pathname.length > limits.moduleSourceBytes)
            return errResponse(414, 'Module URL too large');
          return new Promise<Response>((resolve) => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => {
              channel.port1.close();
              resolve(errResponse(504, 'Module host timed out'));
            }, deadlines.previewModuleRequestMs);
            channel.port1.onmessage = (replyEvent: MessageEvent<unknown>) => {
              clearTimeout(timer);
              channel.port1.close();
              const reply = replyEvent.data;
              if (
                !record(reply) ||
                typeof reply.source !== 'string' ||
                new TextEncoder().encode(reply.source).length > limits.moduleSourceBytes
              ) {
                resolve(errResponse(404, 'Module unavailable'));
                return;
              }
              resolve(
                new Response(reply.source, {
                  headers: {
                    'Content-Type': 'text/javascript',
                    'Cache-Control': 'no-store',
                    'Cross-Origin-Resource-Policy': 'same-origin',
                  },
                }),
              );
            };
            client.postMessage(
              {
                __inbrowser: TAG,
                type: 'module',
                version: VERSION,
                containerId,
                pid: portNum,
                url: url.pathname,
              },
              [channel.port2],
            );
          });
        }
        const clientId = owner.clientId;
        const isWorkerEntry =
          (request.destination === 'worker' || request.destination === 'sharedworker') &&
          request.mode === 'same-origin';
        const socketSource = isWorkerEntry ? await loadSocketSource(assetBaseURL) : undefined;
        return previewFetch(request, {
          containerId,
          port: portNum,
          url: pathname + url.search,
          assetBaseURL,
          ...(socketSource !== undefined ? { socketSource } : {}),
          policy: owner.policy,
          send: (message, transfer) =>
            client.postMessage({ ...message, __inbrowser: TAG }, transfer),
          alive: async () => (await sw.clients.get(clientId)) !== undefined,
        });
      })(),
    );
  });
}
