// url.domainToASCII and url.domainToUnicode after Node.js v24.23.0 (lib/url.js and
// src/node_url.cc, Copyright Joyent, Inc. and other Node contributors, MIT license).
//
// Node parses the input as the hostname of a `ws://x` URL (ada's set_hostname)
// and answers the empty string when that fails. The platform's URL hostname
// setter applies the same WHATWG host parser (UTS-46 mapping, punycode,
// IPv4/IPv6), but it fails silently, so failure is detected with two throwaway
// URLs that start from different hosts: a rejected input leaves them different.
// domainToUnicode then decodes each valid `xn--` label with RFC 3492 punycode
// (adapted from Node's lib/punycode.js, Copyright Mathias Bynens, MIT license).
import { nodeError } from './node-errors';

function setHostname(domain: string): string {
  const first = new URL('ws://x');
  const second = new URL('ws://y');
  first.hostname = domain;
  second.hostname = domain;
  return first.hostname === second.hostname ? first.hostname : '';
}

// Canonical combining class 9 (a virama), found through normalization: a mark
// reorders past a mark of higher class (U+05B0, class 10) and behind one of
// lower class (U+3099, class 8) exactly when its own class is 9.
function isVirama(character: string): boolean {
  return (
    `\u05b0${character}`.normalize('NFD') === `${character}\u05b0` &&
    `${character}\u3099`.normalize('NFD') === `\u3099${character}`
  );
}

const cursive =
  /^[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mandaic}\p{Script=Nko}\p{Script=Mongolian}\p{Script=Phags_Pa}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Manichaean}\p{Script=Psalter_Pahlavi}\p{Script=Sogdian}]$/u;
const mark = /^\p{Mn}$/u;
const nonAscii = /[^\0-\x7f]/;

/** A ZWNJ at `at` between cursive letters, skipping non-spacing marks. */
function joined(points: string[], at: number): boolean {
  let before = at - 1;
  while (before >= 0 && mark.test(points[before])) before--;
  let after = at + 1;
  while (after < points.length && mark.test(points[after])) after++;
  return (
    before >= 0 &&
    after < points.length &&
    cursive.test(points[before]) &&
    cursive.test(points[after])
  );
}

function joinersValid(decoded: string): boolean {
  if (!decoded.includes('\u200d') && !decoded.includes('\u200c')) return true;
  const points = Array.from(decoded);
  for (let i = 0; i < points.length; i++) {
    if (points[i] === '\u200d' && (i === 0 || !isVirama(points[i - 1]))) return false;
    if (points[i] === '\u200c' && !(i > 0 && isVirama(points[i - 1])) && !joined(points, i))
      return false;
  }
  return true;
}

/**
 * The ASCII host ada's set_hostname would produce, or '' when it fails. Chromium's
 * host parser is more lenient than ada in three observable ways, which are
 * rejected here when non-ASCII input triggers IDNA processing (ada's ASCII fast
 * path skips xn-- validation entirely): percent-encoded forbidden code points
 * (`%` in result), any invalid `xn--` label, and bare ZWJ/ZWNJ violating UTS 46
 * CheckJoiners (approximated via cursive-script context since exact joining
 * types are not exposed to JS).
 */
function hostnameOf(domain: string): string {
  if (domain === '') return '';
  const hostname = setHostname(domain);
  if (hostname === '' || hostname.includes('%')) return '';
  if (!nonAscii.test(domain) && !domain.includes('%')) return hostname;
  const labels = hostname.split('.');
  for (const [index, label] of labels.entries()) {
    if (!label.startsWith('xn--')) continue;
    const decoded = decode(label.slice(4));
    // A valid non-ASCII label's own UTS 46 mapping encodes back to itself. It
    // is checked in place: the bidi rules depend on the other labels.
    if (decoded === undefined || !nonAscii.test(decoded)) return '';
    const unicode = labels.map((other, at) => (at === index ? decoded : other)).join('.');
    if (setHostname(unicode) !== hostname) return '';
    if (!joinersValid(decoded)) return '';
  }
  return hostname;
}

/**
 * Best-effort `ada::idna::to_ascii` (internal encoding_binding.toASCII) used by
 * legacy url.parse: no WHATWG IPv4 canonicalization or forbidden-host checks,
 * `''` on IDNA failure. Suffixing `.x` forces a domain parse on trailing numeric
 * labels. Inputs containing ASCII `%` / `@` / etc are filtered by url.parse
 * before or after this call.
 */
export function idnaToASCII(input: string): string {
  if (!nonAscii.test(input)) return input.toLowerCase();
  const out = hostnameOf(`${input}.x`);
  return out.endsWith('.x') ? out.slice(0, -2) : '';
}

const base = 36;
const tMin = 1;
const tMax = 26;
const skew = 38;
const damp = 700;
const initialBias = 72;
const initialN = 128;
const maxInt = 0x7fffffff;

function adapt(delta: number, numPoints: number, firstTime: boolean): number {
  let k = 0;
  delta = firstTime ? Math.floor(delta / damp) : delta >> 1;
  delta += Math.floor(delta / numPoints);
  for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
  return Math.floor(k + ((base - tMin + 1) * delta) / (delta + skew));
}

function basicToDigit(codePoint: number): number {
  if (codePoint >= 0x30 && codePoint < 0x3a) return 26 + (codePoint - 0x30);
  if (codePoint >= 0x41 && codePoint < 0x5b) return codePoint - 0x41;
  if (codePoint >= 0x61 && codePoint < 0x7b) return codePoint - 0x61;
  return base;
}

/** Punycode decode (RFC 3492); undefined when the input is not valid punycode. */
function decode(input: string): string | undefined {
  const output: number[] = [];
  let i = 0;
  let n = initialN;
  let bias = initialBias;
  const basic = Math.max(input.lastIndexOf('-'), 0);
  for (let j = 0; j < basic; ++j) {
    if (input.charCodeAt(j) >= 0x80) return undefined;
    output.push(input.charCodeAt(j));
  }
  for (let index = basic > 0 ? basic + 1 : 0; index < input.length; ) {
    const oldi = i;
    for (let w = 1, k = base; ; k += base) {
      if (index >= input.length) return undefined;
      const digit = basicToDigit(input.charCodeAt(index++));
      if (digit >= base || digit > Math.floor((maxInt - i) / w)) return undefined;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      if (w > Math.floor(maxInt / (base - t))) return undefined;
      w *= base - t;
    }
    const out = output.length + 1;
    bias = adapt(i - oldi, out, oldi === 0);
    if (Math.floor(i / out) > maxInt - n) return undefined;
    n += Math.floor(i / out);
    i %= out;
    output.splice(i++, 0, n);
  }
  try {
    return String.fromCodePoint(...output);
  } catch {
    return undefined;
  }
}

function missingDomain() {
  return nodeError(TypeError, 'ERR_MISSING_ARGS', 'The "domain" argument must be specified');
}

// Named as Node's functions; the bundler may rename declarations.
function named<T extends (...args: never[]) => unknown>(fn: T, name: string): T {
  Object.defineProperty(fn, 'name', { value: name });
  return fn;
}

export const domainToASCII = named(function domainToASCII(domain: unknown): string {
  if (arguments.length < 1) throw missingDomain();
  return hostnameOf(`${domain as string}`);
}, 'domainToASCII');

export const domainToUnicode = named(function domainToUnicode(domain: unknown): string {
  if (arguments.length < 1) throw missingDomain();
  const hostname = hostnameOf(`${domain as string}`);
  return hostname
    .split('.')
    .map((label) => {
      if (!label.startsWith('xn--')) return label;
      const decoded = decode(label.slice(4));
      if (decoded === undefined || !nonAscii.test(decoded) || !joinersValid(decoded)) return label;
      return setHostname(`${decoded}.x`) === `${label}.x` ? decoded : label;
    })
    .join('.');
}, 'domainToUnicode');
