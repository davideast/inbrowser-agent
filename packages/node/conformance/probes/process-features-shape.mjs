const keys = ['cached_builtins', 'quic', 'require_module', 'typescript'];
const out = {};
for (const k of keys) {
  const desc = Object.getOwnPropertyDescriptor(process.features, k);
  out[k] = { exists: Boolean(desc), isGetter: Boolean(desc?.get) };
}
console.log(JSON.stringify(out));
