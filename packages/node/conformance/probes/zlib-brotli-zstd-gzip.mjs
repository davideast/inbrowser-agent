import zlib from 'node:zlib';
const input = Buffer.from('inbrowser-node conformance payload '.repeat(32));
const gz = zlib.gunzipSync(zlib.gzipSync(input)).equals(input);
const br = zlib.brotliDecompressSync(zlib.brotliCompressSync(input)).equals(input);
const zs = zlib.zstdDecompressSync(zlib.zstdCompressSync(input)).equals(input);
const crc = zlib.crc32(input);
console.log(JSON.stringify({ gz, br, zs, crc }));
