import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const path = req('node:path');
console.log(
  JSON.stringify({
    joined: path.posix.join('/a', 'b', '..', 'c.txt'),
    hasResolve: typeof req.resolve === 'function',
  }),
);
