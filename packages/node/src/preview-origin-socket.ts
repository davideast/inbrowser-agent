import {
  PREVIEW_BRIDGE_PATH,
  PREVIEW_SOCKET_PATH,
  PREVIEW_WORKER_PATH,
} from './preview-bridge-protocol';
import { PREVIEW_CLIENT_PATH } from './preview-client';
import { installPreviewWebSocket } from './preview-socket-client';

const RUNTIME_PATHS = new Set([
  PREVIEW_BRIDGE_PATH,
  PREVIEW_SOCKET_PATH,
  PREVIEW_WORKER_PATH,
  PREVIEW_CLIENT_PATH,
]);

// Per-origin previews: the bridge script the preview worker serves at
// /__inbrowser__/preview-socket.js and injects into HTML documents and worker
// scripts. The page is on its own origin, so every socket to its own host is
// the app's, whatever the path (Next's /_next/hmr, Vite's /?token=...). The
// preview worker adds the container and port of its binding.
installPreviewWebSocket((url) => ({ fields: {}, path: url.pathname }), {
  defaultScriptPath: PREVIEW_SOCKET_PATH,
  isPreviewWorkerUrl: (url) => !RUNTIME_PATHS.has(url.pathname),
  isAllowedScriptUrl: (url) => url.pathname === PREVIEW_SOCKET_PATH,
});
