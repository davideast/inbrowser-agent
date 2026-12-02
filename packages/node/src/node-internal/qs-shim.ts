declare function require(id: string): typeof import('internal/nodelib/querystring');

export function parse(str: string): Record<string, string | string[]> {
  return require('internal/nodelib/querystring').parse(str);
}

// url@0.11.4 calls querystring.stringify(query, { arrayFormat: 'repeat', addQueryPrefix: false }).
// Node's querystring already emits repeated keys with no leading '?' and expects string sep/eq args.
export function stringify(obj?: Record<string, unknown>, _options?: unknown): string {
  return require('internal/nodelib/querystring').stringify(obj);
}

export default { parse, stringify };
