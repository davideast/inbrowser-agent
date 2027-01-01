import { installPreviewWebSocket } from './preview-socket-client';

const PREFIX_RE = /^\/__preview__\/([\w-]+)\/(\d+)(\/.*)$/;

function parsePrefix(
  scope?: string,
): { containerId: string; port: number; prefix: string } | undefined {
  const candidate = scope || (location.protocol === 'blob:' ? '' : location.pathname);
  const match = candidate.match(PREFIX_RE);
  return match
    ? {
        containerId: match[1],
        port: Number(match[2]),
        prefix: `/__preview__/${match[1]}/${match[2]}/`,
      }
    : undefined;
}

// Prefix mode: the bridge script injected into `/__preview__/<id>/<port>/`
// documents and worker scripts with `webSocket: true`, built to
// dist/preview-socket.js. It claims same-host sockets under the owning
// container's preview prefix and names the container and port.
installPreviewWebSocket(
  (url, scope) => {
    const match = url.pathname.match(PREFIX_RE);
    if (!match) return undefined;
    const owner = parsePrefix(scope);
    if (owner && match[1] !== owner.containerId) return undefined;
    return { fields: { containerId: match[1], port: Number(match[2]) }, path: match[3] };
  },
  {
    initialScope: () => parsePrefix()?.prefix,
    isPreviewWorkerUrl: (url, scope) => {
      const owner = parsePrefix(scope);
      return owner ? url.pathname.startsWith(owner.prefix) : PREFIX_RE.test(url.pathname);
    },
    isAllowedScriptUrl: (url) =>
      !url.pathname.startsWith('/__preview__/') && !url.pathname.startsWith('/__modules__/'),
  },
);
