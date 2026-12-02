const getterKeys = ['cached_builtins', 'quic', 'require_module', 'typescript'];
const dataKeys = [
  'inspector',
  'debug',
  'uv',
  'ipv6',
  'tls_alpn',
  'tls_sni',
  'tls_ocsp',
  'tls',
  'openssl_is_boringssl',
];
const getters = {};
for (const k of getterKeys) {
  const desc = Object.getOwnPropertyDescriptor(process.features, k);
  getters[k] = {
    exists: Boolean(desc),
    isGetter: typeof desc?.get === 'function',
    hasSetter: typeof desc?.set === 'function',
    enumerable: Boolean(desc?.enumerable),
    configurable: Boolean(desc?.configurable),
  };
}
const data = {};
for (const k of dataKeys) {
  const desc = Object.getOwnPropertyDescriptor(process.features, k);
  data[k] = {
    exists: Boolean(desc),
    isGetter: typeof desc?.get === 'function',
    writable: Boolean(desc?.writable),
    enumerable: Boolean(desc?.enumerable),
    configurable: Boolean(desc?.configurable),
  };
}
console.log(
  JSON.stringify({
    keys: Object.keys(process.features),
    protoIsObject: Object.getPrototypeOf(process.features) === Object.prototype,
    getters,
    data,
  }),
);
