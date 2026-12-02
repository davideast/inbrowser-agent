import fs from 'node:fs';
const root = process.env.CONFORMANCE_ROOT || '/work';
const dir = fs.opendirSync(root);
const hasSyncDispose = typeof dir[Symbol.dispose] === 'function';
const hasAsyncDispose = typeof dir[Symbol.asyncDispose] === 'function';
dir.closeSync();
console.log(JSON.stringify({ hasSyncDispose, hasAsyncDispose }));
