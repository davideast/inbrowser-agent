import crypto from 'node:crypto';

function runRoundtrip(alg, key, iv, plain, autoPad = true) {
  const enc = crypto.createCipheriv(alg, key, iv);
  if (!autoPad) enc.setAutoPadding(false);
  const ct = Buffer.concat([enc.update(plain), enc.final()]);
  const dec = crypto.createDecipheriv(alg, key, iv);
  if (!autoPad) dec.setAutoPadding(false);
  const pt = Buffer.concat([dec.update(ct), dec.final()]);
  return { ct: ct.toString('hex'), pt: pt.toString('utf8') };
}

function runAead(alg, key, iv, plain, aad, options) {
  const enc = crypto.createCipheriv(alg, key, iv, options);
  enc.setAAD(aad);
  const ct = Buffer.concat([enc.update(plain), enc.final()]);
  const tag = enc.getAuthTag();

  const dec = crypto.createDecipheriv(alg, key, iv, options);
  dec.setAAD(aad);
  dec.setAuthTag(tag);
  const pt = Buffer.concat([dec.update(ct), dec.final()]);

  const badTag = Buffer.from(tag);
  badTag[0] ^= 0xff;
  let tamperThrew = false;
  try {
    const badDec = crypto.createDecipheriv(alg, key, iv, options);
    badDec.setAAD(aad);
    badDec.setAuthTag(badTag);
    badDec.update(ct);
    badDec.final();
  } catch {
    tamperThrew = true;
  }

  let badAadThrew = false;
  try {
    const badDec2 = crypto.createDecipheriv(alg, key, iv, options);
    badDec2.setAAD(Buffer.from('wrong-aad'));
    badDec2.setAuthTag(tag);
    badDec2.update(ct);
    badDec2.final();
  } catch {
    badAadThrew = true;
  }

  return {
    ct: ct.toString('hex'),
    tag: tag.toString('hex'),
    pt: pt.toString('utf8'),
    tamperThrew,
    badAadThrew,
  };
}

const k16 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const k32 = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
const iv16 = Buffer.from('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff', 'hex');
const iv12 = Buffer.from('000102030405060708090a0b', 'hex');
const plain = Buffer.from('hello node v24 cipher parity!');
const blockPlain = Buffer.from('0123456789abcdef0123456789abcdef');
const aad = Buffer.from('associated-data-v24');

console.log(
  JSON.stringify({
    aes128Cbc: runRoundtrip('aes-128-cbc', k16, iv16, plain),
    aes256Cbc: runRoundtrip('aes-256-cbc', k32, iv16, plain),
    aes128CbcNoPad: runRoundtrip('aes-128-cbc', k16, iv16, blockPlain, false),
    aes128Ctr: runRoundtrip('aes-128-ctr', k16, iv16, plain),
    aes256Ctr: runRoundtrip('aes-256-ctr', k32, iv16, plain),
    aes128Gcm: runAead('aes-128-gcm', k16, iv12, plain, aad),
    aes256Gcm: runAead('aes-256-gcm', k32, iv12, plain, aad),
    aes256GcmTag12: runAead('aes-256-gcm', k32, iv12, plain, aad, { authTagLength: 12 }),
    chacha20Poly1305: runAead('chacha20-poly1305', k32, iv12, plain, aad, { authTagLength: 16 }),
  }),
);
