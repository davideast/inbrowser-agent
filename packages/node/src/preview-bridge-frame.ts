import {
  PREVIEW_BRIDGE_PATH,
  PREVIEW_WORKER_PATH,
  bridgeMessage,
  readBridgeMessage,
} from './preview-bridge-protocol';
import { parseCommitmentInput, verifyPreviewOrigin } from './preview-origin';
import { record } from './protocol';

// The script of the hidden bridge document, inlined into
// dist/preview-origin/__inbrowser__/bridge.html at build time. It runs on a
// preview origin inside the host page's iframe. Before it registers the
// origin's service worker or posts to its parent, it verifies that the host
// supplied query parameters whose commitment digest resolves to this exact
// preview origin; `host` alone is unauthenticated and would let any embedder
// claim the worker.

const commitment = (() => {
  const params = new URLSearchParams(location.search);
  const rawPort = params.get('port');
  return parseCommitmentInput({
    hostOrigin: params.get('host'),
    containerId: params.get('cid'),
    port: rawPort && /^[1-9]\d{0,4}$/.test(rawPort) ? Number(rawPort) : undefined,
    token: params.get('token'),
    template: params.get('tpl'),
  });
})();

let registration: ServiceWorkerRegistration | undefined;
let closing = false;
let verified = false;

// Whether a document on this origin, framed by the host page, can use cookies:
// not when the host is cross-site and the browser treats the frame as a third
// party. The preview document is framed the same way, so the preview worker
// mirrors guest cookies into the page-visible store only when this is true.
const PROBE = '__inbrowser_cookie_probe';
const documentCookies = (() => {
  try {
    document.cookie = PROBE + '=1; path=' + PREVIEW_BRIDGE_PATH;
    const works = document.cookie.split('; ').includes(PROBE + '=1');
    document.cookie = PROBE + '=; path=' + PREVIEW_BRIDGE_PATH + '; max-age=0';
    return works;
  } catch {
    return false;
  }
})();

/** Removes the cookies the preview worker mirrored, when this document can reach them. */
async function clearCookies(): Promise<void> {
  if (!documentCookies || !('cookieStore' in window)) return;
  const store = window.cookieStore;
  // getAll() from this document lists the cookies whose path covers the bridge
  // path; the origin is per preview open, so others die with it.
  for (const cookie of await store.getAll()) {
    const domain: unknown = Reflect.get(cookie, 'domain');
    // Skip non-host-only cookies: preview's origin is ephemeral and mirror ops
    // are host-only; a leftover parent-domain cookie may belong to the host app.
    if (domain !== undefined && domain !== null) continue;
    const path: unknown = Reflect.get(cookie, 'path');
    if (cookie.name)
      try {
        await store.delete({ name: cookie.name, path: typeof path === 'string' ? path : '/' });
      } catch {
        // Best-effort; continue clearing remaining mirrored cookies.
      }
  }
}

async function waitForController(sw: ServiceWorkerContainer): Promise<void> {
  await sw.ready;
  while (!sw.controller && !closing) {
    await new Promise<void>((resolve) => {
      const done = () => {
        sw.removeEventListener('controllerchange', done);
        resolve();
      };
      sw.addEventListener('controllerchange', done);
      if (sw.controller || closing) done();
    });
  }
}

if (commitment && parent !== window && navigator.serviceWorker) {
  const bound = commitment;
  const toHost = (message: Record<string, unknown>) => {
    if (verified) parent.postMessage(message, bound.hostOrigin);
  };
  let started = false;
  let registerStarted: Promise<unknown> | undefined;
  let unregPromise: Promise<boolean> | undefined;
  const doClose = () => {
    closing = true;
    if (!verified) return;
    unregPromise ??= Promise.resolve(registerStarted)
      .catch(() => undefined)
      .then(() => clearCookies())
      .catch(() => undefined)
      .then(async () => {
        const reg = registration ?? (await navigator.serviceWorker.getRegistration('/'));
        return reg ? reg.unregister() : false;
      })
      .catch(() => false);
    void unregPromise.then(() => toHost(bridgeMessage('closed')));
  };
  const doStart = async () => {
    if (!verified || closing || started) return;
    started = true;
    try {
      const regP = navigator.serviceWorker.register(PREVIEW_WORKER_PATH, { scope: '/' });
      registerStarted = regP;
      registration = await regP;
      if (closing) return;
      // The worker claims clients on activation; wait until it controls this document.
      await waitForController(navigator.serviceWorker);
      if (closing) return;
      // A restarted worker asks for a new port through this document. Forward
      // the worker's epoch so stale or duplicate requests are coalesced.
      navigator.serviceWorker.addEventListener('message', (event: MessageEvent<unknown>) => {
        if (closing || !record(event.data)) return;
        const msg = readBridgeMessage(event.data);
        if (msg?.type === 'need-port' && msg.versionMatch)
          toHost(
            bridgeMessage('need-port', {
              documentCookies,
              ...(typeof msg.data.epoch === 'string' && msg.data.epoch.length <= 64
                ? { epoch: msg.data.epoch }
                : {}),
            }),
          );
      });
      navigator.serviceWorker.startMessages();
      toHost(bridgeMessage('need-port', { documentCookies, initial: true }));
    } catch (error) {
      if (closing) return;
      toHost(
        bridgeMessage('failed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  };
  addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.source !== parent || event.origin !== bound.hostOrigin) return;
    const message = readBridgeMessage(event.data);
    if (!message || !message.versionMatch) {
      event.ports[0]?.close();
      return;
    }
    if (message.type === 'close') {
      doClose();
      return;
    }
    if (message.type === 'start') {
      void doStart();
      return;
    }
    if (message.type === 'port' && event.ports[0]) {
      const data = message.data;
      const controller = navigator.serviceWorker.controller;
      if (
        verified &&
        !closing &&
        controller &&
        data.token === bound.token &&
        data.hostOrigin === bound.hostOrigin &&
        data.containerId === bound.containerId &&
        data.port === bound.port &&
        data.template === bound.template
      ) {
        controller.postMessage(data, [event.ports[0]]);
      } else {
        event.ports[0].close();
      }
    }
  });
  void (async () => {
    if (!(await verifyPreviewOrigin(bound, location.origin))) return;
    verified = true;
    if (closing) {
      doClose();
      return;
    }
    // Deferred registration: if the host aborts open or tears down before it
    // answers `start`, removing the iframe cannot orphan an installing worker.
    toHost(bridgeMessage('loaded'));
  })();
}
