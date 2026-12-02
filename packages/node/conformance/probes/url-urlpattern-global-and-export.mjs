import * as url from 'node:url';
const globalType = typeof globalThis.URLPattern;
const exportType = typeof url.URLPattern;
let matched = null;
if (typeof globalThis.URLPattern === 'function') {
  const p = new globalThis.URLPattern({ pathname: '/items/:id' });
  matched = p.exec('https://example.com/items/42')?.pathname.groups.id ?? null;
}
console.log(
  JSON.stringify({
    globalType,
    exportType,
    sameCtor: globalType === 'function' && globalThis.URLPattern === url.URLPattern,
    matched,
  }),
);
