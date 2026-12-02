import crypto from 'node:crypto';
import { promisify } from 'node:util';
const gen = promisify(crypto.generateKeyPair);
let status = 'allowed';
try {
  const { publicKey, privateKey } = await gen('rsa', { modulusLength: 1024 });
  const sig = crypto.sign('sha256', Buffer.from('hi'), privateKey);
  crypto.verify('sha256', Buffer.from('hi'), publicKey, sig);
} catch (err) {
  status = err?.code || err?.name || 'rejected';
}
console.log(JSON.stringify({ status }));
