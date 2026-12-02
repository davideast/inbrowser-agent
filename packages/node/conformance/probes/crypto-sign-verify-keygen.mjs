import crypto from 'node:crypto';
import { promisify } from 'node:util';

const gen = promisify(crypto.generateKeyPair);
const signAsync = promisify(crypto.sign);
const verifyAsync = promisify(crypto.verify);

const msg = Buffer.from('node24-sign-verify-payload');
const bad = Buffer.from('node24-sign-verify-tampered');

// RSA PKCS1-v1_5 and RSA-PSS (sync, async, streaming, PEM/DER/JWK roundtrip)
const rsa = await gen('rsa', { modulusLength: 2048 });
const rsaPubPem = rsa.publicKey.export({ type: 'spki', format: 'pem' });
const rsaPrivDer = rsa.privateKey.export({ type: 'pkcs8', format: 'der' });
const rsaPubJwk = rsa.publicKey.export({ format: 'jwk' });
const rsaPubFromPem = crypto.createPublicKey(rsaPubPem);
const rsaPubFromJwk = crypto.createPublicKey({ key: rsaPubJwk, format: 'jwk' });
const rsaPrivFromDer = crypto.createPrivateKey({ key: rsaPrivDer, format: 'der', type: 'pkcs8' });

const rsaSyncSig = crypto.sign('sha256', msg, rsaPrivFromDer);
const rsaAsyncSig = await signAsync('sha256', msg, rsa.privateKey);
const rsaStreamSig = crypto.createSign('SHA256').update(msg).sign(rsa.privateKey);
const rsaStreamVerifier = crypto.createVerify('SHA256').update(msg);
const rsaPssOpts = {
  padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
  saltLength: 32,
};
const rsaPssSig = await signAsync('sha256', msg, { key: rsa.privateKey, ...rsaPssOpts });
const rsaPssSyncSig = crypto.sign('sha256', msg, { key: rsa.privateKey, ...rsaPssOpts });

// EC prime256v1 (DER + ieee-p1363) and secp384r1
const ec256 = await gen('ec', { namedCurve: 'prime256v1' });
const ec256Other = await gen('ec', { namedCurve: 'prime256v1' });
const ecDerAsync = await signAsync('sha256', msg, ec256.privateKey);
const ecDerSync = crypto.sign('sha256', msg, ec256.privateKey);
const ecP1363Sync = crypto.sign('sha256', msg, {
  key: ec256.privateKey,
  dsaEncoding: 'ieee-p1363',
});
const ec384 = await gen('ec', { namedCurve: 'secp384r1' });
const ec384Sig = await signAsync('sha384', msg, ec384.privateKey);

// Ed25519 (null algorithm, async + sync + RFC 8032 test vector 1 + digest rejection)
const ed = await gen('ed25519');
const edPubFromPem = crypto.createPublicKey(ed.publicKey.export({ type: 'spki', format: 'pem' }));
const edAsyncSig = await signAsync(null, msg, ed.privateKey);
const edSyncSig = crypto.sign(null, msg, ed.privateKey);
const edSeed = Buffer.from(
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  'hex',
);
const edVecKey = crypto.createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), edSeed]),
  format: 'der',
  type: 'pkcs8',
});
const edRfc8032Hex = crypto.sign(null, Buffer.alloc(0), edVecKey).toString('hex');
let edDigestErr = null;
try {
  crypto.sign('sha256', msg, ed.privateKey);
} catch (err) {
  edDigestErr = err?.code ?? err?.name ?? 'error';
}
const rsaNullSig = crypto.sign(null, msg, rsa.privateKey);
const ecNullSig = crypto.sign(null, msg, ec256.privateKey);
const rsaPssKey = await gen('rsa-pss', {
  modulusLength: 1024,
  hashAlgorithm: 'sha256',
  mgf1HashAlgorithm: 'sha256',
  saltLength: 32,
});
const rsaPssNullSig = crypto.sign(null, msg, rsaPssKey.privateKey);

console.log(
  JSON.stringify({
    rsa: {
      type: rsa.publicKey.asymmetricKeyType,
      modulusLength: rsa.publicKey.asymmetricKeyDetails?.modulusLength,
      pubEqualsPem: rsa.publicKey.equals(rsaPubFromPem),
      pubEqualsJwk: rsa.publicKey.equals(rsaPubFromJwk),
      syncSigLen: rsaSyncSig.length,
      asyncEqualsSync: rsaAsyncSig.equals(rsaSyncSig),
      streamEqualsSync: rsaStreamSig.equals(rsaSyncSig),
      nullDigestEqualsSha256: rsaNullSig.equals(rsaSyncSig),
      verifySync: crypto.verify('sha256', msg, rsaPubFromPem, rsaSyncSig),
      verifyNull: crypto.verify(null, msg, rsaPubFromPem, rsaNullSig),
      verifyBad: crypto.verify('sha256', bad, rsaPubFromPem, rsaSyncSig),
      verifyAsync: await verifyAsync('sha256', msg, rsa.publicKey, rsaSyncSig),
      verifyStream: rsaStreamVerifier.verify(rsa.publicKey, rsaAsyncSig),
      pssAsyncCrossSync: crypto.verify(
        'sha256',
        msg,
        { key: rsa.publicKey, ...rsaPssOpts },
        rsaPssSig,
      ),
      pssSyncCrossAsync: await verifyAsync(
        'sha256',
        msg,
        { key: rsa.publicKey, ...rsaPssOpts },
        rsaPssSyncSig,
      ),
      pssBad: crypto.verify('sha256', bad, { key: rsa.publicKey, ...rsaPssOpts }, rsaPssSyncSig),
      pssKeyNullDigestOk: crypto.verify(null, msg, rsaPssKey.publicKey, rsaPssNullSig),
    },
    ec: {
      type: ec256.publicKey.asymmetricKeyType,
      curve256: ec256.publicKey.asymmetricKeyDetails?.namedCurve,
      derAsyncOk: crypto.verify('sha256', msg, ec256.publicKey, ecDerAsync),
      derSyncOk: await verifyAsync('sha256', msg, ec256.publicKey, ecDerSync),
      nullDigestOk: crypto.verify('sha256', msg, ec256.publicKey, ecNullSig),
      derWrongKey: crypto.verify('sha256', msg, ec256Other.publicKey, ecDerSync),
      derTampered: crypto.verify('sha256', bad, ec256.publicKey, ecDerSync),
      p1363Len: ecP1363Sync.length,
      p1363Ok: await verifyAsync(
        'sha256',
        msg,
        { key: ec256.publicKey, dsaEncoding: 'ieee-p1363' },
        ecP1363Sync,
      ),
      curve384: ec384.publicKey.asymmetricKeyDetails?.namedCurve,
      ec384Ok: crypto.verify('sha384', msg, ec384.publicKey, ec384Sig),
    },
    ed25519: {
      type: ed.publicKey.asymmetricKeyType,
      sigLen: edAsyncSig.length,
      deterministicMatch: edAsyncSig.equals(edSyncSig),
      rfc8032Hex: edRfc8032Hex,
      digestErr: edDigestErr,
      verifyAsync: await verifyAsync(null, msg, edPubFromPem, edSyncSig),
      verifySync: crypto.verify(null, msg, edPubFromPem, edAsyncSig),
      verifyBad: crypto.verify(null, bad, edPubFromPem, edSyncSig),
    },
  }),
);
