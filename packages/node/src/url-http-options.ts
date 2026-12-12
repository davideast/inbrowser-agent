// url.urlToHttpOptions, ported from Node.js v24.23.0 lib/internal/url.js.
// Copyright Joyent, Inc. and other Node contributors. Released under the MIT
// license (see LICENSE in the Node.js repository).
import { validateObject } from './node-errors';

/** Converts a WHATWG URL (or URL-like object) into an http.request options object. */
export function urlToHttpOptions(url: Record<string, unknown>): Record<string, unknown> {
  validateObject(url, 'url');
  const { hostname, pathname, port, username, password, search } = url as {
    hostname: string;
    pathname: string;
    port: string;
    username: string;
    password: string;
    search: string;
  };
  const options: Record<string, unknown> = {
    __proto__: null,
    ...url, // In case the url object was extended by the user.
    protocol: url.protocol,
    hostname: hostname && hostname[0] === '[' ? hostname.slice(1, -1) : hostname,
    hash: url.hash,
    search: search,
    pathname: pathname,
    path: `${pathname || ''}${search || ''}`,
    href: url.href,
  };
  if (port !== '') options.port = Number(port);
  if (username || password)
    options.auth = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
  return options;
}
Object.defineProperty(urlToHttpOptions, 'name', { value: 'urlToHttpOptions', configurable: true });
