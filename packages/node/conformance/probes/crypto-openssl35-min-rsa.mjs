import crypto from 'node:crypto';
import { promisify } from 'node:util';

const gen = promisify(crypto.generateKeyPair);
const signAsync = promisify(crypto.sign);
const verifyAsync = promisify(crypto.verify);

async function testBits(modulusLength) {
  try {
    const { publicKey, privateKey } = await gen('rsa', { modulusLength });
    const msg = Buffer.from('hi');
    const tampered = Buffer.from('no');
    const syncSig = crypto.sign('sha256', msg, privateKey);
    const syncOk = crypto.verify('sha256', msg, publicKey, syncSig);
    const syncTampered = crypto.verify('sha256', tampered, publicKey, syncSig);
    const asyncSig = await signAsync('sha256', msg, privateKey);
    const asyncOk = await verifyAsync('sha256', msg, publicKey, asyncSig);
    const asyncTampered = await verifyAsync('sha256', tampered, publicKey, asyncSig);
    return {
      status: 'allowed',
      sigLen: syncSig.length,
      syncOk,
      syncTampered,
      asyncOk,
      asyncTampered,
      crossOk: crypto.verify('sha256', msg, publicKey, asyncSig),
    };
  } catch (err) {
    return {
      status: err?.code || err?.name || 'rejected',
    };
  }
}

const rsa512 = await testBits(512);
const rsa1024 = await testBits(1024);
const rsa2048 = await testBits(2048);

console.log(
  JSON.stringify({
    status: rsa1024.status,
    rsa512,
    rsa1024,
    rsa2048,
  }),
);
