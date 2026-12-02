import fs from 'node:fs';
import path from 'node:path';
const root = process.env.CONFORMANCE_ROOT || '/work';
const src = path.join(root, 'cp-src');
const dst = path.join(root, 'cp-dst');
fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
fs.writeFileSync(path.join(src, 'a.txt'), 'alpha');
fs.writeFileSync(path.join(src, 'sub', 'b.txt'), 'beta');
fs.cpSync(src, dst, { recursive: true });
const matched = fs.globSync('**/*.txt', { cwd: dst }).sort();
console.log(
  JSON.stringify({
    matched,
    b: fs.readFileSync(path.join(dst, 'sub', 'b.txt'), 'utf8'),
  }),
);
