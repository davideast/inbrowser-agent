import { domainToASCII, domainToUnicode } from 'node:url';

function catchCode(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, code: err?.code ?? err?.name ?? String(err) };
  }
}

console.log(
  JSON.stringify({
    toAscii: {
      upper: domainToASCII('EXAMPLE.COM'),
      spanish: domainToASCII('espa\u00f1ol.com'),
      german: domainToASCII('m\u00fcnchen.de'),
      cjk: domainToASCII('\u4e2d\u6587.com'),
      cafe: domainToASCII('caf\u00e9.example'),
      punycode: domainToASCII('xn--bcher-kva.example'),
      trailingDot: domainToASCII('example.com.'),
      empty: domainToASCII(''),
      invalidSpace: domainToASCII('bad host.com'),
      invalidPercent: domainToASCII('a%00b.com'),
      missing: catchCode(() => domainToASCII()),
    },
    toUnicode: {
      ascii: domainToUnicode('example.com'),
      spanish: domainToUnicode('xn--espaol-zwa.com'),
      german: domainToUnicode('xn--mnchen-3ya.de'),
      cjk: domainToUnicode('xn--fiq228c.com'),
      buecher: domainToUnicode('xn--bcher-kva.example'),
      empty: domainToUnicode(''),
      invalidSpace: domainToUnicode('bad host.com'),
      missing: catchCode(() => domainToUnicode()),
    },
  }),
);
