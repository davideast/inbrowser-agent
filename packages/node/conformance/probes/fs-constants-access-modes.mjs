import fs from 'node:fs';
import path from 'node:path';
const root = process.env.CONFORMANCE_ROOT || '/work';
const target = path.join(root, 'mode-probe.txt');
fs.writeFileSync(target, 'hello', { mode: 0o644 });
fs.accessSync(target, fs.constants.F_OK | fs.constants.R_OK | fs.constants.W_OK);
fs.chmodSync(target, 0o444);
let writeDenied = null;
try {
  fs.accessSync(target, fs.constants.W_OK);
} catch (err) {
  writeDenied = err && err.code ? err.code : 'ERR';
}
fs.chmodSync(target, 0o644);
fs.unlinkSync(target);
console.log(JSON.stringify({ writeDenied }));
