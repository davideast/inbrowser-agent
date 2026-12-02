import { createRequire } from 'node:module';
import * as url from 'node:url';

const req = createRequire(import.meta.url);
const cjsUrl = req('node:url');
const globalType = typeof globalThis.URLPattern;
const exportType = typeof url.URLPattern;
const cjsDesc = Object.getOwnPropertyDescriptor(cjsUrl, 'URLPattern');
let matched = null;
let testHit = false;
let testMiss = true;
if (typeof url.URLPattern === 'function') {
  const p = new url.URLPattern({ pathname: '/items/:id' });
  matched = p.exec('https://example.com/items/42')?.pathname.groups.id ?? null;
  testHit = p.test('https://example.com/items/42');
  testMiss = p.test('https://example.com/other/42');
}
console.log(
  JSON.stringify({
    globalType,
    exportType,
    sameCtor: globalType === 'function' && globalThis.URLPattern === url.URLPattern,
    sameCjsCtor: globalType === 'function' && globalThis.URLPattern === cjsUrl.URLPattern,
    cjsDescFlags: cjsDesc
      ? {
          writable: cjsDesc.writable,
          enumerable: cjsDesc.enumerable,
          configurable: cjsDesc.configurable,
        }
      : null,
    matched,
    testHit,
    testMiss,
  }),
);
