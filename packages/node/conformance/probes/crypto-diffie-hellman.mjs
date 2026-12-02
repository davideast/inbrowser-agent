import crypto from 'node:crypto';
import { promisify } from 'node:util';

const gen = promisify(crypto.generateKeyPair);

// 1. Classic DiffieHellman with deterministic MODP group (RFC 3526 modp14, 2048-bit)
const dhA = crypto.getDiffieHellman('modp14');
const dhB = crypto.getDiffieHellman('modp14');
const pubA = dhA.generateKeys();
const pubB = dhB.generateKeys();
const secA = dhA.computeSecret(pubB);
const secB = dhB.computeSecret(pubA);

// Deterministic custom DH (fixed prime p=23? No, use known safe prime + fixed private keys)
const customPrime = dhA.getPrime();
const customGen = dhA.getGenerator();
const dhFixedA = crypto.createDiffieHellman(customPrime, customGen);
const dhFixedB = crypto.createDiffieHellman(customPrime, customGen);
dhFixedA.setPrivateKey(Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex'));
dhFixedB.setPrivateKey(Buffer.from('1112131415161718191a1b1c1d1e1f20', 'hex'));
dhFixedA.generateKeys();
dhFixedB.generateKeys();
const fixedSecret = dhFixedA.computeSecret(dhFixedB.getPublicKey());
const fixedSecretMatch = fixedSecret.equals(dhFixedB.computeSecret(dhFixedA.getPublicKey()));

// 2. ECDH prime256v1 (uncompressed, compressed, hybrid, convertKey) & secp384r1
const ecdhA = crypto.createECDH('prime256v1');
const ecdhB = crypto.createECDH('prime256v1');
ecdhA.setPrivateKey(
  Buffer.from('1111111111111111111111111111111111111111111111111111111111111111', 'hex'),
);
ecdhB.setPrivateKey(
  Buffer.from('2222222222222222222222222222222222222222222222222222222222222222', 'hex'),
);
const ecPubUncomp = ecdhA.getPublicKey('hex', 'uncompressed');
const ecPubComp = ecdhA.getPublicKey('hex', 'compressed');
const ecPubHybrid = ecdhA.getPublicKey('hex', 'hybrid');
const convertedComp = crypto.ECDH.convertKey(ecPubUncomp, 'prime256v1', 'hex', 'hex', 'compressed');
const convertedUncomp = crypto.ECDH.convertKey(
  ecPubComp,
  'prime256v1',
  'hex',
  'hex',
  'uncompressed',
);
const ecdhSecA = ecdhA.computeSecret(ecdhB.getPublicKey()).toString('hex');
const ecdhSecB = ecdhB.computeSecret(Buffer.from(ecPubComp, 'hex')).toString('hex');

const ecdh384A = crypto.createECDH('secp384r1');
const ecdh384B = crypto.createECDH('secp384r1');
ecdh384A.generateKeys();
ecdh384B.generateKeys();
const ecdh384SecMatch = ecdh384A
  .computeSecret(ecdh384B.getPublicKey())
  .equals(ecdh384B.computeSecret(ecdh384A.getPublicKey()));

// 3. Stateless crypto.diffieHellman for X25519 and EC P-256
const xA = await gen('x25519');
const xB = await gen('x25519');
const xSecA = crypto.diffieHellman({ privateKey: xA.privateKey, publicKey: xB.publicKey });
const xSecB = crypto.diffieHellman({ privateKey: xB.privateKey, publicKey: xA.publicKey });

const ecKeyA = await gen('ec', { namedCurve: 'prime256v1' });
const ecKeyB = await gen('ec', { namedCurve: 'prime256v1' });
const ecKeySecA = crypto.diffieHellman({
  privateKey: ecKeyA.privateKey,
  publicKey: ecKeyB.publicKey,
});
const ecKeySecB = crypto.diffieHellman({
  privateKey: ecKeyB.privateKey,
  publicKey: ecKeyA.publicKey,
});

console.log(
  JSON.stringify({
    dh: {
      primeLen: customPrime.length,
      generatorHex: customGen.toString('hex'),
      verifyError: dhA.verifyError,
      secretMatch: secA.equals(secB),
      fixedSecretHash: crypto.hash('sha256', fixedSecret, 'hex'),
      fixedSecretMatch,
    },
    ecdh: {
      pubUncomp: ecPubUncomp,
      pubComp: ecPubComp,
      pubHybrid: ecPubHybrid,
      convertedCompMatches: convertedComp === ecPubComp,
      convertedUncompMatches: convertedUncomp === ecPubUncomp,
      secA: ecdhSecA,
      secMatch: ecdhSecA === ecdhSecB,
      sec384Match: ecdh384SecMatch,
    },
    stateless: {
      x25519Len: xSecA.length,
      x25519Match: xSecA.equals(xSecB),
      ecLen: ecKeySecA.length,
      ecMatch: ecKeySecA.equals(ecKeySecB),
    },
  }),
);
