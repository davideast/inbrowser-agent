import { validateObject } from './node-errors';
import { domainToUnicode } from './url-domain';

/**
 * Formats a WHATWG `URL` honoring Node's `url.format(urlObject, options)` flags:
 * `{ auth = true, fragment = true, search = true, unicode = false }`.
 */
export function formatWhatwgUrl(urlObject: URL, options?: unknown): string {
  let auth = true;
  let fragment = true;
  let search = true;
  let unicode = false;

  if (options) {
    validateObject(options, 'options');
    if (options.fragment != null) fragment = Boolean(options.fragment);
    if (options.unicode != null) unicode = Boolean(options.unicode);
    if (options.search != null) search = Boolean(options.search);
    if (options.auth != null) auth = Boolean(options.auth);
  }

  const copy = new URL(urlObject.href);
  if (!auth) {
    copy.username = '';
    copy.password = '';
  }
  if (!search) copy.search = '';
  if (!fragment) copy.hash = '';

  let result = copy.href;
  if (!search && copy.search === '') {
    const hashIdx = result.indexOf('#');
    const beforeHash = hashIdx >= 0 ? result.slice(0, hashIdx) : result;
    if (beforeHash.endsWith('?')) {
      result = beforeHash.slice(0, -1) + (hashIdx >= 0 ? result.slice(hashIdx) : '');
    }
  }
  if (!fragment && copy.hash === '' && result.endsWith('#')) {
    result = result.slice(0, -1);
  }

  if (unicode && copy.hostname && !copy.hostname.startsWith('[')) {
    const prefix = `${copy.protocol}//`;
    if (result.startsWith(prefix)) {
      const authPrefix =
        copy.username || copy.password
          ? `${copy.username}${copy.password ? `:${copy.password}` : ''}@`
          : '';
      const hostStart = prefix.length + authPrefix.length;
      if (result.startsWith(copy.hostname, hostStart)) {
        const decoded = domainToUnicode(copy.hostname);
        if (decoded) {
          result =
            result.slice(0, hostStart) + decoded + result.slice(hostStart + copy.hostname.length);
        }
      }
    }
  }

  return result;
}
