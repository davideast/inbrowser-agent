import { fileURLToPath, pathToFileURL } from 'node:url';
const u = pathToFileURL('/tmp/hello world/file.txt');
console.log(
  JSON.stringify({
    href: u.href,
    roundtrip: fileURLToPath(u),
  }),
);
