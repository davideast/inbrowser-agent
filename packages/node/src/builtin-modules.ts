// Node 24.23 module-name inventory for dependency classification. This is not
// a capability list: loading an unimplemented builtin still fails explicitly.
const unprefixedBuiltinModules = [
  '_http_agent',
  '_http_client',
  '_http_common',
  '_http_incoming',
  '_http_outgoing',
  '_http_server',
  '_stream_duplex',
  '_stream_passthrough',
  '_stream_readable',
  '_stream_transform',
  '_stream_wrap',
  '_stream_writable',
  '_tls_common',
  '_tls_wrap',
  'assert',
  'assert/strict',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'dns/promises',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'inspector/promises',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'readline/promises',
  'repl',
  'stream',
  'stream/consumers',
  'stream/promises',
  'stream/web',
  'string_decoder',
  'sys',
  'timers',
  'timers/promises',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'util/types',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
] as const;

// Scheme-only builtins included in module.builtinModules with their required
// `node:` prefix (exact Node v24.23.0 ordering).
const prefixedOnlyList = ['sea', 'sqlite', 'test', 'test/reporters'] as const;

export const builtinModules: readonly string[] = Object.freeze([
  ...unprefixedBuiltinModules,
  ...prefixedOnlyList.map((name) => `node:${name}`),
]);

const prefixedOnly = new Set<string>(prefixedOnlyList);
const names = new Set<string>(unprefixedBuiltinModules);
export function isBuiltin(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (!value.startsWith('node:')) return names.has(value);
  const name = value.slice(5);
  return names.has(name) || prefixedOnly.has(name);
}
