import crypto from 'node:crypto';
const sha = crypto.hash('sha256', 'node24-oracle', 'hex');
const hmac = crypto.createHmac('sha256', 'secret').update('msg').digest('hex');
const eq = crypto.timingSafeEqual(Buffer.from('abcd'), Buffer.from('abcd'));
const neq = crypto.timingSafeEqual(Buffer.from('abcd'), Buffer.from('abce'));
console.log(JSON.stringify({ sha, hmac, eq, neq }));
