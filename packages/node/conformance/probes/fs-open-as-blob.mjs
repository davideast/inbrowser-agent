import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'open-as-blob');
fs.mkdirSync(base, { recursive: true });

async function errCode(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

const textFile = path.join(base, 'hello.txt');
fs.writeFileSync(textFile, 'hello blob world');

const binFile = path.join(base, 'bytes.bin');
const bytes = new Uint8Array(256);
for (let i = 0; i < 256; i++) bytes[i] = i;
fs.writeFileSync(binFile, bytes);

const emptyFile = path.join(base, 'empty.txt');
fs.writeFileSync(emptyFile, '');

const subDir = path.join(base, 'subdir');
fs.mkdirSync(subDir, { recursive: true });

const defaultBlob = await fs.openAsBlob(textFile);
const typedBlob = await fs.openAsBlob(pathToFileURL(textFile), { type: 'text/plain' });
const binBlob = await fs.openAsBlob(binFile);
const emptyBlob = await fs.openAsBlob(emptyFile);

const binOut = new Uint8Array(await binBlob.arrayBuffer());
const binMatches = binOut.length === 256 && binOut.every((v, i) => v === i);

const streamChunks = [];
for await (const chunk of typedBlob.stream()) {
  streamChunks.push(Buffer.from(chunk));
}
const streamText = Buffer.concat(streamChunks).toString('utf8');

const missingOpenErr = await errCode(() => fs.openAsBlob(path.join(base, 'missing.txt')));

let dirOpenErr = null;
let dirReadErr = null;
try {
  const dirBlob = await fs.openAsBlob(subDir);
  dirReadErr = await errCode(() => dirBlob.text());
} catch (err) {
  dirOpenErr = err && typeof err === 'object' ? err.code || err.name : String(err);
}

console.log(
  JSON.stringify({
    isBlob: defaultBlob instanceof Blob,
    defaultSize: defaultBlob.size,
    defaultType: defaultBlob.type,
    defaultText: await defaultBlob.text(),
    sliceText: await defaultBlob.slice(6, 10).text(),
    typedType: typedBlob.type,
    typedText: await typedBlob.text(),
    streamText,
    binSize: binBlob.size,
    binMatches,
    emptySize: emptyBlob.size,
    emptyText: await emptyBlob.text(),
    missingOpenErr,
    dirOpenErr,
    dirReadErr,
  }),
);
