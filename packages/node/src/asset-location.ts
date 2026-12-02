import { fault } from './protocol';

export function assetLocation(value: unknown, defaultURL: string): URL {
  if (value !== undefined && typeof value !== 'string')
    throw fault('EINVAL', 'assetBaseURL must be a URL string');
  let url: URL;
  try {
    url = new URL(value === undefined ? defaultURL : value, location.href);
  } catch {
    throw fault('EINVAL', 'Invalid assetBaseURL');
  }
  if (
    url.origin !== location.origin ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith('/')
  )
    throw fault('EINVAL', 'assetBaseURL must be a same-origin directory URL');
  return url;
}

export function contextCompilerWasmLocation(value: unknown, baseURL: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0)
    throw fault('EINVAL', 'contextCompilerWasmURL must be a non-empty URL string');
  let base: URL;
  let url: URL;
  try {
    base = new URL(baseURL);
    url = new URL(value, base);
  } catch {
    throw fault('EINVAL', 'Invalid contextCompilerWasmURL');
  }
  if (url.username || url.password)
    throw fault('EINVAL', 'contextCompilerWasmURL must not include credentials');
  const isAllowed =
    url.protocol === 'https:' || (url.protocol === 'http:' && url.origin === base.origin);
  if (!isAllowed)
    throw fault(
      'EINVAL',
      'contextCompilerWasmURL must be an https: URL or a same-origin http: URL',
    );
  return url.href;
}
