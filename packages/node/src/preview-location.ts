// Guest frameworks redirect with bare root-relative `Location` paths
// (trailing-slash redirects, auth middleware, Next's `redirect()` and
// `res.redirect('/x')`). A 3xx body is not rendered - and `fetch()` has no
// body at all for injected script to see - so injected client code cannot fix
// the target. Rewriting `Location` in place keeps the browser inside
// `/__preview__/<container>/<port>/`; without it the request leaves the
// preview. The service worker calls this once for every response head it hands
// to the browser (streamed or not, in either `requestPath` mode), so the rule
// lives in one place. It is pure: no DOM, Worker or memfs, and it never throws.
//
// Rules, for any status that carries one `Location`:
//   - `/path?query#fragment` (one leading slash): `..` / `.` segments (including
//     `\`/`%2e` variants browsers honor) are collapsed at the virtual `/`, then
//     `<prefix>` prepended.
//   - Already inside the prefix after collapsing: `P/foo` unchanged so a
//     preserve-mode app that knows its base is never double-prefixed; bare
//     `P` / `P?...` / `P#...` has `/` inserted so routing matches.
//   - `//host/x`, `/\host/x` (browsers read a backslash as a slash), absolute URLs,
//     relative paths, query-only and fragment-only values, and values holding
//     tab, CR or LF (which URL parsers strip) are unchanged. Absolute URLs are
//     unchanged even when they name the guest's own virtual origin: the runtime
//     gives the guest no Host, so there is no authority to match exactly.
//   - Zero or several `Location` headers, or a non-string value: unchanged.
// `Set-Cookie` and every other header are untouched.

/** The prefix without its trailing slash, formed as `container.preview()` forms it. */
export function previewPrefix(containerId: string, port: number): string {
  return `/__preview__/${containerId}/${port}`;
}

function isDot(seg: string): boolean {
  return seg === '.' || /^%2e$/i.test(seg);
}

function isDotDot(seg: string): boolean {
  return seg === '..' || /^(?:\.|%2e){2}$/i.test(seg);
}

function collapsePath(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  if (!normalized.split('/').some((s) => isDot(s) || isDotDot(s))) return normalized;
  const out: string[] = [];
  let trailingSlash = false;
  for (const seg of normalized.slice(1).split('/')) {
    if (isDotDot(seg)) {
      out.pop();
      trailingSlash = true;
    } else if (isDot(seg)) {
      trailingSlash = true;
    } else {
      out.push(seg);
      trailingSlash = false;
    }
  }
  let res = '/' + out.join('/');
  if (trailingSlash && !res.endsWith('/')) res += '/';
  // A leading empty segment from collapsed `/a/..//b` could look scheme-relative.
  while (res.startsWith('//')) res = res.slice(1);
  return res;
}

/** Rewrites one `Location` value; returns the input when no rule applies. */
export function rewriteLocationValue(value: unknown, prefix: string): unknown {
  if (typeof value !== 'string') return value;
  if (value[0] !== '/' || value[1] === '/' || value[1] === '\\') return value;
  if (/[\t\r\n]/.test(value)) return value;
  const qIdx = value.indexOf('?');
  const hIdx = value.indexOf('#');
  const cut = qIdx < 0 ? hIdx : hIdx < 0 ? qIdx : Math.min(qIdx, hIdx);
  const path = collapsePath(cut < 0 ? value : value.slice(0, cut));
  const suffix = cut < 0 ? '' : value.slice(cut);
  if (path === prefix) return prefix + '/' + suffix;
  if (path.startsWith(prefix + '/')) return path + suffix;
  return prefix + path + suffix;
}

/** Returns `headers` itself when nothing changes, otherwise a copy. */
export function rewritePreviewLocation<T extends Record<string, unknown>>(
  headers: T,
  containerId: string,
  port: number,
): T {
  try {
    const keys = Object.keys(headers).filter((key) => key.toLowerCase() === 'location');
    if (keys.length !== 1) return headers;
    const key = keys[0];
    const value = headers[key];
    const prefix = previewPrefix(containerId, port);
    let next: unknown = value;
    if (Array.isArray(value)) {
      if (value.length !== 1) return headers;
      const item = rewriteLocationValue(value[0], prefix);
      if (item !== value[0]) next = [item];
    } else next = rewriteLocationValue(value, prefix);
    return next === value ? headers : { ...headers, [key]: next };
  } catch {
    return headers;
  }
}
