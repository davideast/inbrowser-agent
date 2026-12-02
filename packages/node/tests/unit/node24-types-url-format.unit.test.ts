import { describe, expect, it } from 'vitest';
import {
  isGeneratorObject,
  isMapIterator,
  isNativeError,
  isSetIterator,
  utilTypes,
} from '../../src/node-internal/util/types';
import { formatWhatwgUrl } from '../../src/url-format';

describe('Node v24.23.0 util.types and url.format parity', () => {
  it('omits removed isWebAssemblyCompiledModule and exposes all 43 Node 24 util.types keys', () => {
    expect('isWebAssemblyCompiledModule' in utilTypes).toBe(false);
    expect(Object.keys(utilTypes)).toHaveLength(43);
  });

  it('matches Node 24 isNativeError via Error.isError internal slot check', () => {
    expect(isNativeError(new Error('x'))).toBe(true);
    expect(isNativeError(new TypeError('t'))).toBe(true);
    expect(isNativeError(Object.create(Error.prototype))).toBe(false);
    expect(isNativeError({ [Symbol.toStringTag]: 'Error' })).toBe(false);
    expect(isNativeError(new Proxy(new Error('p'), {}))).toBe(false);
  });

  it('recognizes async generators and rejects spoofed Symbol.toStringTag iterators', () => {
    expect(isGeneratorObject((function* () {})())).toBe(true);
    expect(isGeneratorObject((async function* () {})())).toBe(true);
    expect(isGeneratorObject({ [Symbol.toStringTag]: 'Generator' })).toBe(false);
    expect(isGeneratorObject({ [Symbol.toStringTag]: 'AsyncGenerator' })).toBe(false);
    expect(isMapIterator(new Map().entries())).toBe(true);
    expect(isMapIterator({ [Symbol.toStringTag]: 'Map Iterator' })).toBe(false);
    expect(isSetIterator(new Set().values())).toBe(true);
    expect(isSetIterator({ [Symbol.toStringTag]: 'Set Iterator' })).toBe(false);
  });

  it('formats WHATWG URL instances honoring auth, search, fragment, and unicode options', () => {
    expect(
      formatWhatwgUrl(new URL('https://u:p@example.com/a?b=1#c'), {
        auth: false,
        search: false,
        fragment: false,
      }),
    ).toBe('https://example.com/a');
    expect(formatWhatwgUrl(new URL('https://example.com/a?'), { search: false })).toBe(
      'https://example.com/a',
    );
    expect(formatWhatwgUrl(new URL('https://example.com/a#'), { fragment: false })).toBe(
      'https://example.com/a',
    );
    expect(
      formatWhatwgUrl(new URL('https://u:p@xn--bcher-kva.example:8443/a?b=1#c'), {
        unicode: true,
      }),
    ).toBe('https://u:p@b\u00fccher.example:8443/a?b=1#c');
    expect(
      formatWhatwgUrl(new URL('custom://xn--bcher-kva.example:90/xn--bcher-kva.example'), {
        unicode: true,
      }),
    ).toBe('custom://b\u00fccher.example:90/xn--bcher-kva.example');
    expect(formatWhatwgUrl(new URL('https://a.com'), null)).toBe('https://a.com/');
    expect(() => formatWhatwgUrl(new URL('https://a.com'), 123)).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => formatWhatwgUrl(new URL('https://a.com'), [])).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
  });
});
