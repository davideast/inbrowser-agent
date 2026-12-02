import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'streams');
fs.mkdirSync(base, { recursive: true });

const srcFile = path.join(base, 'src.txt');
fs.writeFileSync(srcFile, '0123456789abcdefghij');

// 1. ReadStream events, pending flag, bytesRead, utf8 encoding, start/end inclusive range.
const rsEvents = [];
const rs = fs.createReadStream(srcFile, {
  encoding: 'utf8',
  start: 2,
  end: 8,
  highWaterMark: 3,
});
const rsPendingBefore = rs.pending;
let rsPendingOnOpen = null;
const rsChunks = [];
await new Promise((resolve, reject) => {
  rs.on('open', () => {
    rsEvents.push('open');
    rsPendingOnOpen = rs.pending;
  });
  rs.on('ready', () => rsEvents.push('ready'));
  rs.on('data', (chunk) => rsChunks.push(chunk));
  rs.on('end', () => rsEvents.push('end'));
  rs.on('close', () => {
    rsEvents.push('close');
    resolve();
  });
  rs.on('error', reject);
});

// 2. ReadStream missing file emits ENOENT error.
const missingErrCode = await new Promise((resolve) => {
  const bad = fs.createReadStream(path.join(base, 'missing.txt'));
  bad.on('error', (err) => resolve(err.code || err.name));
});

// 3. WriteStream events, pending, cork/uncork, bytesWritten.
const outFile = path.join(base, 'out.txt');
const wsEvents = [];
const ws = fs.createWriteStream(outFile);
const wsPendingBefore = ws.pending;
let wsPendingOnOpen = null;
ws.on('open', () => {
  wsEvents.push('open');
  wsPendingOnOpen = ws.pending;
});
ws.on('ready', () => wsEvents.push('ready'));
ws.cork();
ws.write('hello-');
ws.write('corked-');
ws.uncork();
ws.end('stream');
await new Promise((resolve, reject) => {
  ws.on('finish', () => wsEvents.push('finish'));
  ws.on('close', () => {
    wsEvents.push('close');
    resolve();
  });
  ws.on('error', reject);
});

// 4. WriteStream append mode and positioned start overwrite.
const appWs = fs.createWriteStream(outFile, { flags: 'a' });
await new Promise((resolve, reject) => {
  appWs.on('close', resolve);
  appWs.on('error', reject);
  appWs.end('!');
});
const posWs = fs.createWriteStream(outFile, { flags: 'r+', start: 6 });
await new Promise((resolve, reject) => {
  posWs.on('close', resolve);
  posWs.on('error', reject);
  posWs.end('PATCHD');
});

// 5. Pipe binary data end-to-end.
const binSrc = path.join(base, 'bin-src.dat');
const binDst = path.join(base, 'bin-dst.dat');
const payload = Buffer.alloc(1024);
for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
fs.writeFileSync(binSrc, payload);
await new Promise((resolve, reject) => {
  const r = fs.createReadStream(binSrc, { highWaterMark: 128 });
  const w = fs.createWriteStream(binDst);
  r.on('error', reject);
  w.on('error', reject);
  w.on('close', resolve);
  r.pipe(w);
});
const pipeMatch = Buffer.compare(payload, fs.readFileSync(binDst)) === 0;

// 6. Legacy constructors called without `new`.
const legacyFile = path.join(base, 'legacy.txt');
const legacyWs = fs.WriteStream(legacyFile);
const legacyWsInstance = legacyWs instanceof fs.WriteStream;
await new Promise((resolve, reject) => {
  legacyWs.on('close', resolve);
  legacyWs.on('error', reject);
  legacyWs.end('legacy-ok');
});
const legacyRs = fs.ReadStream(legacyFile, { encoding: 'utf8' });
const legacyRsInstance = legacyRs instanceof fs.ReadStream;
let legacyData = '';
await new Promise((resolve, reject) => {
  legacyRs.on('data', (c) => {
    legacyData += c;
  });
  legacyRs.on('close', resolve);
  legacyRs.on('error', reject);
});

console.log(
  JSON.stringify({
    rsPendingBefore,
    rsPendingOnOpen,
    rsEvents,
    rsText: rsChunks.join(''),
    rsChunkSizes: rsChunks.map((c) => c.length),
    rsBytesRead: rs.bytesRead,
    missingErrCode,
    wsPendingBefore,
    wsPendingOnOpen,
    wsEvents,
    wsBytesWritten: ws.bytesWritten,
    outContent: fs.readFileSync(outFile, 'utf8'),
    pipeMatch,
    legacyWsInstance,
    legacyRsInstance,
    legacyData,
  }),
);
