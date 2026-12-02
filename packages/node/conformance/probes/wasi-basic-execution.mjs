import fs from 'node:fs';
import path from 'node:path';
import { WASI } from 'node:wasi';

const root = process.env.CONFORMANCE_ROOT || '/work';
const sandboxDir = path.join(root, 'wasi-dir');
fs.mkdirSync(sandboxDir, { recursive: true });
fs.writeFileSync(path.join(sandboxDir, 'in.txt'), 'hello-wasi-file');
const stdoutPath = path.join(root, 'wasi-stdout.txt');
const stdoutFd = fs.openSync(stdoutPath, 'w+');

// Minimal LEB128 + WASM section builders for self-contained WASI preview1 modules
function uleb(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}
function str(s) {
  const b = [...Buffer.from(s, 'utf8')];
  return [...uleb(b.length), ...b];
}
function vec(items) {
  return [...uleb(items.length), ...items.flat()];
}
function sec(id, body) {
  return [id, ...uleb(body.length), ...body];
}
function i32Const(n) {
  const out = [0x41];
  let v = n | 0;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}
function i64Const(n) {
  return [0x42, ...uleb(n)];
}

// Module 1: command module (_start) that:
//  - writes "WASI_OK\n" to fd 1 (stdout) via fd_write
//  - calls args_sizes_get -> stores argc at mem[256]
//  - calls environ_sizes_get -> stores envc at mem[264]
//  - opens "in.txt" on preopen fd 3 via path_open, reads it to mem[512], closes fd
//  - exits with proc_exit(0)
const I32 = 0x7f;
const I64 = 0x7e;
const typeFdWrite = [0x60, ...vec([I32, I32, I32, I32]), ...vec([I32])]; // 0
const typeSizesGet = [0x60, ...vec([I32, I32]), ...vec([I32])]; // 1
const typePathOpen = [0x60, ...vec([I32, I32, I32, I32, I32, I64, I64, I32, I32]), ...vec([I32])]; // 2
const typeFdRead = [0x60, ...vec([I32, I32, I32, I32]), ...vec([I32])]; // 3
const typeFdClose = [0x60, ...vec([I32]), ...vec([I32])]; // 4
const typeProcExit = [0x60, ...vec([I32]), ...vec([])]; // 5
const typeVoid = [0x60, ...vec([]), ...vec([])]; // 6

const imp = (name, typeIdx) => [
  ...str('wasi_snapshot_preview1'),
  ...str(name),
  0x00,
  ...uleb(typeIdx),
];

// Clean startBody storing path_open errno at 276 and nread at 280
const codeStart = [
  ...vec([]),
  // iov at 0: { ptr: 64, len: 8 }
  ...i32Const(0),
  ...i32Const(64),
  0x36,
  0x02,
  0x00,
  ...i32Const(4),
  ...i32Const(8),
  0x36,
  0x02,
  0x00,
  // fd_write(1, 0, 1, 16) -> drop
  ...i32Const(1),
  ...i32Const(0),
  ...i32Const(1),
  ...i32Const(16),
  0x10,
  0x00,
  0x1a,
  // args_sizes_get(256, 260) -> drop
  ...i32Const(256),
  ...i32Const(260),
  0x10,
  0x01,
  0x1a,
  // environ_sizes_get(264, 268) -> drop
  ...i32Const(264),
  ...i32Const(268),
  0x10,
  0x02,
  0x1a,
  // mem[276] = path_open(3, 0, 80, 6, 0, 2, 0, 0, 272)
  ...i32Const(276),
  ...i32Const(3),
  ...i32Const(0),
  ...i32Const(80),
  ...i32Const(6),
  ...i32Const(0),
  ...i64Const(2),
  ...i64Const(0),
  ...i32Const(0),
  ...i32Const(272),
  0x10,
  0x03,
  0x36,
  0x02,
  0x00,
  // iov at 32: { ptr: 512, len: 64 }
  ...i32Const(32),
  ...i32Const(512),
  0x36,
  0x02,
  0x00,
  ...i32Const(36),
  ...i32Const(64),
  0x36,
  0x02,
  0x00,
  // fd_read(mem[272], 32, 1, 280) -> drop
  ...i32Const(272),
  0x28,
  0x02,
  0x00,
  ...i32Const(32),
  ...i32Const(1),
  ...i32Const(280),
  0x10,
  0x04,
  0x1a,
  // fd_close(mem[272]) -> drop
  ...i32Const(272),
  0x28,
  0x02,
  0x00,
  0x10,
  0x05,
  0x1a,
  // proc_exit(0)
  ...i32Const(0),
  0x10,
  0x06,
  0x0b,
];

const dataSeg = (offset, text) => {
  const bytes = [...Buffer.from(text, 'utf8')];
  return [0x00, ...i32Const(offset), 0x0b, ...uleb(bytes.length), ...bytes];
};

const cmdWasm = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00,
  ...sec(
    1,
    vec([typeFdWrite, typeSizesGet, typePathOpen, typeFdRead, typeFdClose, typeProcExit, typeVoid]),
  ),
  ...sec(
    2,
    vec([
      imp('fd_write', 0),
      imp('args_sizes_get', 1),
      imp('environ_sizes_get', 1),
      imp('path_open', 2),
      imp('fd_read', 3),
      imp('fd_close', 4),
      imp('proc_exit', 5),
    ]),
  ),
  ...sec(3, vec([[...uleb(6)]])),
  ...sec(5, vec([[0x00, 0x01]])), // memory min 1 page
  ...sec(
    7,
    vec([
      [...str('memory'), 0x02, 0x00],
      [...str('_start'), 0x00, 0x07],
    ]),
  ),
  ...sec(10, vec([[...uleb(codeStart.length), ...codeStart]])),
  ...sec(11, vec([dataSeg(64, 'WASI_OK\n'), dataSeg(80, 'in.txt')])),
]);

const wasi = new WASI({
  version: 'preview1',
  args: ['prog', '--flag', 'val'],
  env: { FOO: 'bar', NODE_ENV: 'test' },
  preopens: { '/sandbox': sandboxDir },
  stdout: stdoutFd,
  returnOnExit: true,
});
const { instance } = await WebAssembly.instantiate(cmdWasm, wasi.getImportObject());
const exitCode = wasi.start(instance);
fs.closeSync(stdoutFd);

const mem = new DataView(instance.exports.memory.buffer);
const argc = mem.getUint32(256, true);
const envc = mem.getUint32(264, true);
const openErrno = mem.getUint32(276, true);
const nread = mem.getUint32(280, true);
const readText = Buffer.from(instance.exports.memory.buffer, 512, nread).toString('utf8');
const stdoutText = fs.readFileSync(stdoutPath, 'utf8');

// Module 2: non-zero proc_exit(42) with returnOnExit: true
const exitCode42Body = [...vec([]), ...i32Const(42), 0x10, 0x00, 0x0b];
const exitWasm = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00,
  ...sec(1, vec([typeProcExit, typeVoid])),
  ...sec(2, vec([imp('proc_exit', 0)])),
  ...sec(3, vec([[0x01]])),
  ...sec(5, vec([[0x00, 0x01]])),
  ...sec(
    7,
    vec([
      [...str('memory'), 0x02, 0x00],
      [...str('_start'), 0x00, 0x01],
    ]),
  ),
  ...sec(10, vec([[...uleb(exitCode42Body.length), ...exitCode42Body]])),
]);
const wasi42 = new WASI({ version: 'preview1', returnOnExit: true });
const { instance: inst42 } = await WebAssembly.instantiate(exitWasm, wasi42.getImportObject());
const exit42 = wasi42.start(inst42);

console.log(
  JSON.stringify({
    exitCode,
    stdoutText,
    argc,
    envc,
    openErrno,
    readText,
    exit42,
  }),
);
