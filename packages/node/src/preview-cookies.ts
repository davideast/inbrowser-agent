// The runtime cookie jar of one per-origin preview (design §7.2 "Cookie layer",
// decision 4). A worker-built Response cannot carry Set-Cookie and a fetch event
// never shows Cookie (design §3.6), so the browser's own jar never sees a guest
// cookie. This jar is the source of truth instead: the host keeps one per
// container and preview origin, applies every guest Set-Cookie to it, and adds
// the matching Cookie header to every request that preview sends the guest.
//
// Pure: no DOM, Worker or memfs, so the Node unit tier covers it. It follows
// RFC 6265 (section 5) with the RFC 6265bis changes browsers ship:
//   - parsing (5.2): nameless cookies, control characters, 4096-byte pair and
//     1024-byte attribute bounds, Max-Age over Expires, the cookie-date algorithm;
//   - storage (5.3): Domain must domain-match the preview host and the cookie
//     stays host-only (the jar serves one origin); Secure only from a
//     potentially trustworthy origin, which includes http://localhost and
//     *.localhost as in Chromium; __Secure- and __Host- prefixes; SameSite=None
//     requires Secure; a missing SameSite is Lax ("Lax by default");
//   - retrieval (5.4): path-match, expiry, longest path first then earliest
//     creation, last-access refresh; SameSite against the request's context.
// Not modelled: the public suffix list (a Domain naming a suffix of the preview
// host is accepted, and still host-only), Partitioned, and the Lax+POST grace.

export const PREVIEW_COOKIE_LIMITS = Object.freeze({
  /** Cookies per preview origin; the least recently used is evicted beyond it (Chromium: 180). */
  cookies: 180,
  /** Name plus value, in bytes; a longer cookie is ignored (RFC 6265bis). */
  pairBytes: 4096,
  /** One attribute value, in bytes; a longer attribute is ignored (RFC 6265bis). */
  attributeBytes: 1024,
  /** Bytes taken from cookies page script wrote (through the Cookie Store mirror). */
  pageHeaderBytes: 8192,
  /** Max total serialized cookie-header bytes (jar + page). */
  totalHeaderBytes: 32768,
  /** Max Set-Cookie values and mirror ops processed per response. */
  setCookiesPerResponse: 180,
});

const MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
const TOMBSTONE_MS = 5000;

export type CookieSameSite = 'strict' | 'lax' | 'none' | 'default';

export interface ParsedCookie {
  name: string;
  value: string;
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: number;
  secure: boolean;
  httpOnly: boolean;
  sameSite: CookieSameSite;
}

/** One change to replay into the page-visible store (Cookie Store API). */
export type CookieMirrorOp =
  | {
      op: 'set';
      name: string;
      value: string;
      path: string;
      /** Epoch milliseconds, or null for a session cookie. */
      expires: number | null;
      sameSite: 'strict' | 'lax' | 'none';
    }
  | { op: 'delete'; name: string; path: string };

/** The context of one request, as the preview worker observed it. */
export interface CookieRequest {
  /** The request path, without query. */
  path: string;
  /**
   * True for a navigation into the preview started by another origin, or with
   * no referrer. Origin stands in for site: a same-site, cross-origin initiator
   * (the host page or a sibling preview on a parent domain) counts as cross-site.
   */
  crossSite: boolean;
  /** True for a document navigation. */
  navigation: boolean;
  method: string;
}

interface StoredCookie {
  name: string;
  value: string;
  path: string;
  expires?: number;
  secure: boolean;
  httpOnly: boolean;
  sameSite: CookieSameSite;
  created: number;
  lastAccess: number;
  /** Insertion order, which breaks ties between equal creation times. */
  order: number;
}

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;
// Reject controls (including HTAB, which cookieStore/document.cookie reject)
// and non-latin1 so assembled Cookie headers stay valid byte-string values.
const CONTROL = /[^\x20-\x7e\x80-\xff]/;
const BAD_MIRROR_CHAR = /[^\x21-\x3a\x3c\x3e-\x7e]/;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** RFC 6265 section 5.1.1: epoch milliseconds, or undefined when the date is unusable. */
export function parseCookieDate(text: string): number | undefined {
  let time: [number, number, number] | undefined;
  let day: number | undefined;
  let month: number | undefined;
  let year: number | undefined;
  // Delimiters: %x09 / %x20-2F / %x3B-40 / %x5B-60 / %x7B-7E.
  for (const token of text.split(/[\x09\x20-\x2f\x3b-\x40\x5b-\x60\x7b-\x7e]+/)) {
    if (!token) continue;
    const clock = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(?:[^\d]|$)/.exec(token);
    if (!time && clock) {
      time = [Number(clock[1]), Number(clock[2]), Number(clock[3])];
      continue;
    }
    const dayMatch = /^(\d{1,2})(?:[^\d]|$)/.exec(token);
    if (day === undefined && dayMatch) {
      day = Number(dayMatch[1]);
      continue;
    }
    const monthIndex = MONTHS.indexOf(token.slice(0, 3).toLowerCase());
    if (month === undefined && monthIndex >= 0) {
      month = monthIndex;
      continue;
    }
    const yearMatch = /^(\d{2,4})(?:[^\d]|$)/.exec(token);
    if (year === undefined && yearMatch) {
      year = Number(yearMatch[1]);
    }
  }
  if (year !== undefined && year >= 70 && year <= 99) year += 1900;
  if (year !== undefined && year >= 0 && year <= 69) year += 2000;
  if (
    !time ||
    day === undefined ||
    month === undefined ||
    year === undefined ||
    day < 1 ||
    day > 31 ||
    year < 1601 ||
    time[0] > 23 ||
    time[1] > 59 ||
    time[2] > 59
  )
    return;
  const value = Date.UTC(year, month, day, time[0], time[1], time[2]);
  // Date.UTC rolls 31 Feb over into March; the algorithm calls that a failure.
  if (!Number.isFinite(value) || new Date(value).getUTCDate() !== day) return;
  return value;
}

/** RFC 6265 section 5.2 with the 6265bis bounds; undefined when the cookie is ignored. */
export function parseSetCookie(header: string): ParsedCookie | undefined {
  if (typeof header !== 'string' || header.length > 16384) return;
  const [pair, ...attributes] = header.split(';');
  const equals = pair.indexOf('=');
  const name = (equals < 0 ? '' : pair.slice(0, equals)).trim();
  const value = (equals < 0 ? pair : pair.slice(equals + 1)).trim();
  if (!name && (!value || value.includes('='))) return;
  if (CONTROL.test(name) || CONTROL.test(value)) return;
  if (bytes(name) + bytes(value) > PREVIEW_COOKIE_LIMITS.pairBytes) return;
  const cookie: ParsedCookie = {
    name,
    value,
    secure: false,
    httpOnly: false,
    sameSite: 'default',
  };
  for (const attribute of attributes) {
    const at = attribute.indexOf('=');
    const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const raw = at < 0 ? '' : attribute.slice(at + 1).trim();
    if (bytes(raw) > PREVIEW_COOKIE_LIMITS.attributeBytes || CONTROL.test(raw)) continue;
    if (key === 'expires') {
      const date = parseCookieDate(raw);
      if (date !== undefined) cookie.expires = date;
    } else if (key === 'max-age') {
      if (/^-?\d+$/.test(raw)) {
        const n = Number(raw);
        cookie.maxAge = Number.isFinite(n) ? n : raw.startsWith('-') ? -1 : MAX_AGE_MS;
      }
    } else if (key === 'domain') {
      const domain = raw.replace(/^\./, '').toLowerCase();
      if (domain) cookie.domain = domain;
    } else if (key === 'path') {
      if (raw.startsWith('/')) cookie.path = raw;
      else delete cookie.path;
    } else if (key === 'secure') cookie.secure = true;
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'samesite') {
      const mode = raw.toLowerCase();
      cookie.sameSite = mode === 'strict' || mode === 'lax' || mode === 'none' ? mode : 'default';
    }
  }
  return cookie;
}

/** RFC 6265 section 5.1.4 default-path of a request path. */
function defaultPath(path: string): string {
  if (!path.startsWith('/')) return '/';
  const last = path.lastIndexOf('/');
  const res = last <= 0 ? '/' : path.slice(0, last);
  // Keep implicit paths within attribute/mirror bounds and free of controls.
  return bytes(res) > PREVIEW_COOKIE_LIMITS.attributeBytes || CONTROL.test(res) ? '/' : res;
}

/** RFC 6265 section 5.1.4 path-match. */
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** RFC 6265 section 5.1.3 domain-match of the preview host against a Domain attribute. */
function domainMatches(host: string, domain: string): boolean {
  if (host === domain) return true;
  return !IPV4.test(host) && !host.startsWith('[') && host.endsWith('.' + domain);
}

/** Secure contexts as Chromium treats them for cookies: https, localhost, *.localhost, loopback. */
function trustworthy(origin: URL): boolean {
  if (origin.protocol === 'https:') return true;
  const host = origin.hostname;
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host === '[::1]'
  );
}

/** What the Cookie Store API calls the effective SameSite of a stored cookie. */
const effectiveSameSite = (sameSite: CookieSameSite) => (sameSite === 'default' ? 'lax' : sameSite);

/** Whether a cookie with effective SameSite `mode` goes with a request in `context`. */
function sameSiteAllows(
  mode: 'strict' | 'lax' | 'none',
  context: Pick<CookieRequest, 'crossSite' | 'navigation' | 'method'>,
): boolean {
  if (!context.crossSite) return true;
  // The preview stands in for a top-level app: a cross-site navigation into it
  // is treated as a top-level one, so Lax applies to safe-method navigations.
  if (mode === 'none') return true;
  const safe = context.method === 'GET' || context.method === 'HEAD';
  return mode === 'lax' && context.navigation && safe;
}

/**
 * Skips ops cookieStore/document.cookie would reject per-call (nameless, 1024-byte
 * paths, problematic chars, lowercase/non-canonical __*- prefixes) so they
 * neither 502 via readFrame nor churn the worker mirror loop. The jar still
 * owns the cookie server-side.
 */
function mirrorable(name: string, path: string, value?: string): boolean {
  if (!name || BAD_MIRROR_CHAR.test(name)) return false;
  if (path.length >= 1024 || /[^\x21-\x3a\x3c-\x7e]/.test(path)) return false;
  if (value !== undefined && /[^\x20-\x3a\x3c-\x7e]/.test(value)) return false;
  const lower = name.toLowerCase();
  if (lower.startsWith('__host-') && !name.startsWith('__Host-')) return false;
  if (lower.startsWith('__secure-') && !name.startsWith('__Secure-')) return false;
  if (lower.startsWith('__http-') || lower.startsWith('__host-http-')) return false;
  return true;
}

/**
 * The Cookie header formed by cookies page script wrote, from the items the
 * preview worker's `cookieStore.getAll()` returned, filtered by path and
 * SameSite as the jar filters its own. Chromium answers a worker's `getAll()`
 * for its scope URL (`/`), so only `Path=/` cookies arrive, and it refuses a
 * `url` option naming any request path; a page cookie with a narrower Path
 * therefore never reaches the guest (docs/guide/limits.md). Items are
 * untrusted shapes: one without string name and value, or with a control
 * character or non-host-only domain, is skipped; one without a string `path`
 * counts as `/`; one without a known `sameSite` counts as Strict.
 */
export function pageCookieHeader(
  items: readonly unknown[],
  request: CookieRequest,
): string | undefined {
  const pairs: string[] = [];
  let total = 0;
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const name: unknown = Reflect.get(item, 'name');
    const value: unknown = Reflect.get(item, 'value');
    const path: unknown = Reflect.get(item, 'path');
    const sameSite: unknown = Reflect.get(item, 'sameSite');
    const domain: unknown = Reflect.get(item, 'domain');
    // Ignore domain cookies (null is host-only in cookieStore): a sibling or
    // parent-domain tossed cookie must not reach this preview's guest.
    if (domain !== undefined && domain !== null) continue;
    if (typeof name !== 'string' || typeof value !== 'string') continue;
    if (CONTROL.test(name) || CONTROL.test(value)) continue;
    if (name.includes('=') || name.includes(';') || value.includes(';')) continue;
    if (!name && (!value || value.includes('='))) continue;
    if (name.length + value.length > PREVIEW_COOKIE_LIMITS.pairBytes) continue;
    if (!pathMatches(request.path, typeof path === 'string' && path.startsWith('/') ? path : '/'))
      continue;
    const mode = sameSite === 'lax' || sameSite === 'none' ? sameSite : 'strict';
    if (!sameSiteAllows(mode, request)) continue;
    const piece = name ? name + '=' + value : value;
    total += bytes(piece) + 2;
    if (total > PREVIEW_COOKIE_LIMITS.pageHeaderBytes) break;
    pairs.push(piece);
  }
  return pairs.length ? pairs.join('; ') : undefined;
}

/** The cookie jar of one preview origin. */
export class PreviewCookieJar {
  private readonly host: string;
  private readonly secureOrigin: boolean;
  private cookies: StoredCookie[] = [];
  private tombstones = new Map<
    string,
    { name: string; path: string; value?: string; until: number; token?: string }
  >();
  private order = 0;
  constructor(origin: string) {
    const url = new URL(origin);
    this.host = url.hostname.toLowerCase();
    this.secureOrigin = trustworthy(url);
  }

  /**
   * Applies the response's Set-Cookie values for a request to `requestPath`
   * (section 5.3) and returns the changes to mirror into the page-visible store.
   * When `mirrorToken` is supplied, tombstones from deletes clear early via
   * `ackMirror(token)` once serialized getAll/delete ordering has passed them.
   */
  store(
    values: readonly string[],
    requestPath: string,
    now = Date.now(),
    mirrorToken?: string,
  ): CookieMirrorOp[] {
    // Dedup by name+path last-wins so mirror awaits are bounded even for noisy responses.
    const ops = new Map<string, CookieMirrorOp>();
    const put = (op: CookieMirrorOp) => {
      const k = `${op.name}\0${op.path}`;
      ops.delete(k);
      ops.set(k, op);
    };
    const tomb = (name: string, path: string, value?: string) => {
      const k = `${name}\0${path}`;
      this.tombstones.delete(k);
      this.tombstones.set(k, {
        name,
        path,
        ...(mirrorToken === undefined && value !== undefined ? { value } : {}),
        until: now + TOMBSTONE_MS,
        ...(mirrorToken !== undefined ? { token: mirrorToken } : {}),
      });
    };
    const safePath =
      typeof requestPath === 'string' && requestPath.startsWith('/') ? requestPath : '/';
    const limit = Math.min(values.length, PREVIEW_COOKIE_LIMITS.setCookiesPerResponse);
    for (let vi = 0; vi < limit; vi++) {
      const header = values[vi];
      if (typeof header !== 'string') continue;
      const parsed = parseSetCookie(header);
      if (!parsed) continue;
      if (parsed.domain !== undefined && !domainMatches(this.host, parsed.domain)) continue;
      if (parsed.secure && !this.secureOrigin) continue;
      if (parsed.sameSite === 'none' && !parsed.secure) continue;
      const path = parsed.path ?? defaultPath(safePath);
      const lower = parsed.name.toLowerCase();
      if (lower.startsWith('__secure-') && !parsed.secure) continue;
      if (
        (lower.startsWith('__host-') || lower.startsWith('__host-http-')) &&
        (!parsed.secure || parsed.domain !== undefined || parsed.path !== '/')
      )
        continue;
      if (lower.startsWith('__http-') && (!parsed.secure || !parsed.httpOnly)) continue;
      if (lower.startsWith('__host-http-') && !parsed.httpOnly) continue;
      let expires: number | undefined =
        parsed.maxAge !== undefined
          ? parsed.maxAge <= 0
            ? Number.NEGATIVE_INFINITY
            : now + Math.min(parsed.maxAge * 1000, MAX_AGE_MS)
          : parsed.expires;
      if (expires !== undefined && expires > now + MAX_AGE_MS) expires = now + MAX_AGE_MS;
      if (expires !== undefined && !Number.isFinite(expires) && expires > now)
        expires = now + MAX_AGE_MS;
      const index = this.cookies.findIndex(
        (cookie) => cookie.name === parsed.name && cookie.path === path,
      );
      const previous = index >= 0 ? this.cookies[index] : undefined;
      // RFC 6265bis 5.7: a non-secure origin may not overwrite a Secure cookie.
      if (previous?.secure && !this.secureOrigin) continue;
      if (expires !== undefined && expires <= now) {
        const canMirror = parsed.name !== '' && mirrorable(parsed.name, path);
        if (previous) {
          this.cookies.splice(index, 1);
          if (!previous.httpOnly && previous.name) tomb(previous.name, path, previous.value);
        }
        // Always emit delete for mirrorable names so expired or !previous or
        // previously-HttpOnly deletes clear any page-script zombie under that slot.
        if (canMirror) {
          if (mirrorToken !== undefined) tomb(parsed.name, path);
          put({ op: 'delete', name: parsed.name, path });
        }
        continue;
      }
      const cookie: StoredCookie = {
        name: parsed.name,
        value: parsed.value,
        path,
        ...(expires !== undefined ? { expires } : {}),
        secure: parsed.secure,
        httpOnly: parsed.httpOnly,
        sameSite: parsed.sameSite,
        created: previous?.created ?? now,
        lastAccess: now,
        order: previous?.order ?? this.order++,
      };
      if (previous) this.cookies[index] = cookie;
      else this.cookies.push(cookie);
      if (cookie.name) this.tombstones.delete(`${cookie.name}\0${path}`);
      if (!cookie.httpOnly && mirrorable(cookie.name, path, cookie.value))
        put({
          op: 'set',
          name: cookie.name,
          value: cookie.value,
          path,
          expires: cookie.expires ?? null,
          sameSite: effectiveSameSite(cookie.sameSite),
        });
      else if (mirrorable(cookie.name, path)) {
        // Also delete page-tossed/stale `previous` slots when HttpOnly (or
        // unmirrorable-value non-HttpOnly) takes over, so expiry eviction via
        // matching() - which has no mirror path - does not unmask a zombie.
        if (mirrorToken !== undefined) tomb(cookie.name, path);
        else if (previous && !previous.httpOnly) tomb(cookie.name, path, previous.value);
        put({ op: 'delete', name: cookie.name, path });
      }
    }
    for (const ev of this.evict(now, mirrorToken))
      if (!ev.httpOnly && mirrorable(ev.name, ev.path))
        put({ op: 'delete', name: ev.name, path: ev.path });
    const out = [...ops.values()];
    if (mirrorToken !== undefined && out.length === 0) this.ackMirror(mirrorToken);
    return out;
  }

  /** Clears tombstones whose in-flight delete batch completed in the worker. */
  ackMirror(token: string): void {
    for (const [k, t] of this.tombstones) if (t.token === token) this.tombstones.delete(k);
  }

  private evict(now: number, mirrorToken?: string): StoredCookie[] {
    const removed: StoredCookie[] = [];
    this.cookies = this.cookies.filter((cookie) => {
      if (cookie.expires === undefined || cookie.expires > now) return true;
      removed.push(cookie);
      return false;
    });
    while (this.cookies.length > PREVIEW_COOKIE_LIMITS.cookies) {
      let oldest = 0;
      for (let index = 1; index < this.cookies.length; index++)
        if (this.cookies[index].lastAccess < this.cookies[oldest].lastAccess) oldest = index;
      const [gone] = this.cookies.splice(oldest, 1);
      if (!gone.httpOnly && gone.name) {
        const k = `${gone.name}\0${gone.path}`;
        this.tombstones.delete(k);
        this.tombstones.set(k, {
          name: gone.name,
          path: gone.path,
          ...(mirrorToken === undefined ? { value: gone.value } : { token: mirrorToken }),
          until: now + TOMBSTONE_MS,
        });
      }
      removed.push(gone);
    }
    for (const [k, t] of this.tombstones) if (t.until <= now) this.tombstones.delete(k);
    while (this.tombstones.size > 256) {
      const first = this.tombstones.keys().next().value;
      if (first === undefined) break;
      this.tombstones.delete(first);
    }
    return removed;
  }

  /** The jar's Cookie header for one request (section 5.4), or undefined when none match. */
  header(request: CookieRequest, now = Date.now()): string | undefined {
    const pairs: string[] = [];
    let total = 0;
    for (const { name, value } of this.matching(request, now)) {
      const piece = name ? name + '=' + value : value;
      const next = total + bytes(piece) + (pairs.length ? 2 : 0);
      if (next > PREVIEW_COOKIE_LIMITS.totalHeaderBytes) break;
      total = next;
      pairs.push(piece);
    }
    return pairs.length ? pairs.join('; ') : undefined;
  }

  private matching(request: CookieRequest, now: number): StoredCookie[] {
    this.evict(now);
    const matched = this.cookies.filter((cookie) => {
      if (!pathMatches(request.path, cookie.path)) return false;
      if (cookie.secure && !this.secureOrigin) return false;
      return sameSiteAllows(effectiveSameSite(cookie.sameSite), request);
    });
    matched.sort(
      (a, b) => b.path.length - a.path.length || a.created - b.created || a.order - b.order,
    );
    for (const cookie of matched) cookie.lastAccess = now;
    return matched;
  }

  /**
   * The Cookie header the guest receives: the jar's cookies, then those page
   * script wrote (`page`, a Cookie header read from the page-visible store)
   * whose names the jar does not hold on `/` or a matching path, bounded by
   * `pageHeaderBytes` and `totalHeaderBytes`.
   */
  cookieHeader(
    request: CookieRequest,
    page: string | undefined,
    now = Date.now(),
  ): string | undefined {
    const own = this.matching(request, now);
    const held = new Set<string>();
    const nameless = new Set<string>();
    for (const cookie of this.cookies) {
      if (cookie.path !== '/' && !pathMatches(request.path, cookie.path)) continue;
      if (cookie.name) held.add(cookie.name);
      else nameless.add(cookie.value);
    }
    const pairs: string[] = [];
    let total = 0;
    for (const { name, value } of own) {
      const piece = name ? name + '=' + value : value;
      const next = total + bytes(piece) + (pairs.length ? 2 : 0);
      if (next > PREVIEW_COOKIE_LIMITS.totalHeaderBytes) break;
      total = next;
      pairs.push(piece);
    }
    if (typeof page !== 'string' || page.length === 0 || page.length > 65536)
      return pairs.length ? pairs.join('; ') : undefined;
    const suppressed = new Map<string, Set<string> | true>();
    for (const t of this.tombstones.values()) {
      if (t.until <= now || !pathMatches(request.path, t.path)) continue;
      if (t.value === undefined) {
        suppressed.set(t.name, true);
        continue;
      }
      const cur = suppressed.get(t.name);
      if (cur === true) continue;
      if (cur) cur.add(t.value);
      else suppressed.set(t.name, new Set([t.value]));
    }
    let budget = PREVIEW_COOKIE_LIMITS.pageHeaderBytes;
    for (const entry of page.split(';')) {
      const pair = entry.trim();
      if (!pair || pair.startsWith('=') || CONTROL.test(pair)) continue;
      const at = pair.indexOf('=');
      const pname = at < 0 ? '' : pair.slice(0, at).trim();
      if (at >= 0 && (!pname || /\s/.test(pname))) continue;
      if (pname ? held.has(pname) : nameless.has(pair)) continue;
      if (pname) {
        const tomb = suppressed.get(pname);
        if (tomb === true || tomb?.has(pair.slice(at + 1).trim())) continue;
      }
      const b = bytes(pair);
      if (b > PREVIEW_COOKIE_LIMITS.pairBytes + 1) continue;
      const size = b + 2;
      if (size > budget) break;
      const next = total + b + (pairs.length ? 2 : 0);
      if (next > PREVIEW_COOKIE_LIMITS.totalHeaderBytes) break;
      budget -= size;
      total = next;
      // Canonicalize name spacing (value kept raw as sent).
      pairs.push(pname ? pname + '=' + pair.slice(at + 1) : pair);
    }
    return pairs.length ? pairs.join('; ') : undefined;
  }
}
