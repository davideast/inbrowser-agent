import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFs } from '../../src/fs';
import { createFinalization } from '../../src/process-finalization';
import { CAPACITY, HEADER_BYTES, Syscalls, VERSION, record } from '../../src/protocol';
import {
  DEFAULT_RESOURCE_POLICY,
  type ResourcePolicy,
  installResourcePolicy,
} from '../../src/resource-policy';
import { reviveError } from '../../src/value-guards';
import { createWasiClass } from '../../src/wasi';

type Handler = (ev: { data: unknown }) => void;

const hadSelf = Object.prototype.hasOwnProperty.call(globalThis, 'self');
const prevSelf: unknown = Reflect.get(globalThis, 'self');
const replies: unknown[] = [];
const fakeSelf: { onmessage: Handler | null; postMessage: (msg: unknown) => void } = {
  onmessage: null,
  postMessage: (msg) => {
    replies.push(msg);
  },
};
Object.defineProperty(globalThis, 'self', {
  value: fakeSelf,
  configurable: true,
  writable: true,
});

let nextRpc = 1;
const activePorts: MessagePort[] = [];
const activePids: number[] = [];

function rpc(req: Record<string, unknown>): unknown {
  const id = nextRpc++;
  replies.length = 0;
  fakeSelf.onmessage!({ data: { id, ...req } });
  const rep = replies.find((r) => record(r) && r.id === id) as Record<string, unknown> | undefined;
  if (!rep) throw new Error('No kernel reply');
  if (rep.ok) return rep.value;
  throw reviveError(rep.error as Record<string, unknown>);
}

function kfs(method: string, ...args: unknown[]): unknown {
  return rpc({ op: 'fs', method, args });
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (record(err) && typeof err.code === 'string') return err.code;
    throw err;
  }
  return 'OK';
}

function policyWith(overrides: {
  filesystem?: Partial<ResourcePolicy['filesystem']>;
  child?: Partial<ResourcePolicy['child']>;
}): ResourcePolicy {
  return {
    ...DEFAULT_RESOURCE_POLICY,
    filesystem: { ...DEFAULT_RESOURCE_POLICY.filesystem, ...overrides.filesystem },
    child: { ...DEFAULT_RESOURCE_POLICY.child, ...overrides.child },
  };
}

let nextPid = 100;
function attachProc(opts: { piped?: boolean; terminal?: boolean } = {}) {
  const pid = nextPid++;
  const shared = new SharedArrayBuffer(HEADER_BYTES + CAPACITY);
  const mc = new MessageChannel();
  activePorts.push(mc.port1, mc.port2);
  // Capture outbound async kernel-to-process messages on port1 (watch, stdin-ready).
  const outbound: unknown[] = [];
  Object.defineProperty(mc.port1, 'postMessage', {
    value: (d: unknown) => {
      outbound.push(d);
    },
    configurable: true,
  });
  rpc({
    op: 'attach',
    pid,
    shared,
    port: mc.port1,
    stdinPipe: opts.piped ?? false,
    stdinParent: undefined,
    descriptorParent: undefined,
    stdio: [null, null, null],
    terminal: opts.terminal ?? false,
  });
  activePids.push(pid);
  const stubPort = {
    postMessage: (data: unknown) => {
      const fn = mc.port1.onmessage as unknown as Handler | null;
      fn?.({ data });
    },
  } as unknown as MessagePort;
  const sys = new Syscalls(stubPort, shared, 500, CAPACITY);
  const fs = createFs(sys, () => '/');
  Object.assign(fs, { constants: sys.call('fs.constants', []) });
  return { pid, sys, fs, outbound };
}

beforeAll(async () => {
  await import('../../src/kernel');
  expect(typeof fakeSelf.onmessage).toBe('function');
  expect(rpc({ op: 'ready', resources: DEFAULT_RESOURCE_POLICY })).toBe(VERSION);
  const initialTmp = kfs('statSync', '/tmp') as { mode: number };
  expect(initialTmp.mode & 0o170000).toBe(0o040000);
  expect(initialTmp.mode & 0o7777).toBe(0o777);
});

beforeEach(() => {
  installResourcePolicy(DEFAULT_RESOURCE_POLICY);
  for (const p of activePids.splice(0)) {
    try {
      rpc({ op: 'remove', pid: p });
    } catch {
      // ignore
    }
  }
  for (const pt of activePorts.splice(0)) pt.close();
  rpc({
    op: 'restore',
    snapshot: { version: 1, entries: [{ path: '/', type: 'directory', mode: 0o777 }] },
  });
});

afterAll(() => {
  for (const p of activePids.splice(0)) {
    try {
      rpc({ op: 'remove', pid: p });
    } catch {
      // ignore
    }
  }
  for (const pt of activePorts.splice(0)) pt.close();
  installResourcePolicy(DEFAULT_RESOURCE_POLICY);
  if (hadSelf) {
    Object.defineProperty(globalThis, 'self', {
      value: prevSelf,
      configurable: true,
      writable: true,
    });
  } else {
    Reflect.deleteProperty(globalThis, 'self');
  }
});

describe('kernel VFS root/symlink/type and quota invariants', () => {
  it('rejects rm/rmdir/rename of root and enforces quotas after attempted bypass', () => {
    installResourcePolicy(policyWith({ filesystem: { maxTotalBytes: 100, maxInodes: 4 } }));
    expect(codeOf(() => kfs('rmSync', '/', { recursive: true, force: true }))).toBe('EBUSY');
    expect(codeOf(() => kfs('rmdirSync', '/', { recursive: true }))).toBe('EBUSY');
    expect(codeOf(() => kfs('rmdirSync', '/.'))).toBe('EINVAL');
    expect(codeOf(() => kfs('rmdirSync', '/..'))).toBe('ENOTEMPTY');
    expect(codeOf(() => kfs('unlinkSync', '/'))).toBe('EISDIR');
    expect(codeOf(() => kfs('renameSync', '/', '/b'))).toBe('EBUSY');
    kfs('writeFileSync', '/a', 'x'.repeat(80));
    expect(codeOf(() => kfs('writeFileSync', '/b', 'y'.repeat(80)))).toBe('ENOSPC');
    expect(kfs('readFileSync', '/a', 'utf8')).toBe('x'.repeat(80));
    expect(codeOf(() => kfs('renameSync', '/a', '/'))).toBe('EBUSY');
    // Snapshot and realpath remain acyclic and bounded.
    expect(kfs('realpathSync', '/')).toBe('/');
    const snap = rpc({ op: 'snapshot' }) as { entries: unknown[] };
    expect(snap.entries.length).toBe(3);
  });

  it('bounds symlink cycles with ELOOP across resolving and u8 rm/exists paths', () => {
    kfs('symlinkSync', '/loop', '/loop');
    expect(codeOf(() => kfs('statSync', '/loop'))).toBe('ELOOP');
    expect(codeOf(() => kfs('statSync', '/loop', { throwIfNoEntry: false }))).toBe('ELOOP');
    expect(codeOf(() => kfs('chmodSync', '/loop', 0o644))).toBe('ELOOP');
    expect(codeOf(() => kfs('readdirSync', '/loop'))).toBe('ELOOP');
    expect(codeOf(() => kfs('readFileSync', '/loop'))).toBe('ELOOP');
    expect(codeOf(() => kfs('realpathSync', '/loop'))).toBe('ELOOP');
    expect(kfs('existsSync', '/loop')).toBe(false);
    // lstat does not follow final; unlink/rm remove the loop symlink itself.
    const st = kfs('lstatSync', '/loop') as { mode: number; size: number };
    expect(st.mode & 0o170000).toBe(0o120000);
    expect(st.size).toBe(5);
    const proc = attachProc();
    expect(codeOf(() => proc.sys.call('fs.openSync', ['/loop', 'r', 0o666]))).toBe('ELOOP');
    expect(proc.fs.existsSync('/loop')).toBe(false);
    kfs('rmSync', new TextEncoder().encode('/loop'), { recursive: true });
    expect(codeOf(() => kfs('lstatSync', '/loop'))).toBe('ENOENT');
  });

  it('handles Uint8Array rename and descendant rejection without phantom quota loss', () => {
    installResourcePolicy(policyWith({ filesystem: { maxTotalBytes: 100 } }));
    const enc = new TextEncoder();
    const proc = attachProc();
    proc.fs.writeFileSync(Buffer.from('/a'), 'hello');
    proc.fs.renameSync(Buffer.from('/a'), Buffer.from('/b'));
    expect(proc.fs.readFileSync('/b', 'utf8')).toBe('hello');
    expect((proc.fs.statSync('/b') as { size: number }).size).toBe(5);
    // Phantom would fail here since 5 + 95 === 100 exactly.
    kfs('writeFileSync', '/c', 'z'.repeat(95));
    kfs('unlinkSync', enc.encode('/c'));
    kfs('mkdirSync', '/x/y', { recursive: true });
    expect(codeOf(() => kfs('renameSync', enc.encode('/x'), enc.encode('/x/y/z')))).toBe('EINVAL');
    expect(kfs('existsSync', '/x/y')).toBe(true);
    // Unsupported path arg types rejected at ingress and wrapper alike.
    expect(codeOf(() => kfs('statSync', 123))).toBe('ERR_INVALID_ARG_TYPE');
    expect(codeOf(() => proc.fs.unlinkSync(123 as never))).toBe('ERR_INVALID_ARG_TYPE');
    // instanceof subclass survives cross-rpc revive on standard non-taxonomy type failures.
    expect(() => kfs('statSync', 123)).toThrow(TypeError);
    expect(() => kfs('chmodSync', '/b', -1)).toThrow(RangeError);
  });

  it('rejects bad write/read/seek positions and honors O_APPEND without uncounted growth', () => {
    installResourcePolicy(policyWith({ filesystem: { maxTotalBytes: 2048 } }));
    const proc = attachProc();
    const fd = proc.sys.call('fs.openSync', ['/f', 'w+', 0o666]) as number;
    const big = 'a'.repeat(1500);
    for (const bad of [-5, Number.NaN, 1.5, Number.POSITIVE_INFINITY, '0', true, -2n]) {
      expect(codeOf(() => proc.sys.call('fs.writeSync', [fd, big, bad]))).toBe('EINVAL');
    }
    expect((kfs('statSync', '/f') as { size: number }).size).toBe(0);
    // u8 bad args and omitted length semantics.
    const u = new Uint8Array(1500).fill(98);
    expect(proc.sys.call('fs.writeSync', [fd, u, 1499])).toBe(1);
    expect((kfs('statSync', '/f') as { size: number }).size).toBe(1);
    expect(codeOf(() => proc.sys.call('fs.readSync', [fd, new Uint8Array(4), 0, -2, 0]))).toBe(
      'EINVAL',
    );
    expect(codeOf(() => proc.sys.call('fs.readSync', [fd, null, 0, 1, 1.5]))).toBe('EINVAL');
    expect(codeOf(() => proc.sys.call('lseek', [fd, 1.5, 0]))).toBe('EINVAL');
    proc.sys.call('fs.closeSync', [fd]);
    // Second 1500B file proves quota not bypassed but available.
    kfs('writeFileSync', '/g', big);
    expect(codeOf(() => rpc({ op: 'mount', files: { '/f': 'xx', '/h': big } }))).toBe('ENOSPC');
    expect((kfs('statSync', '/f') as { size: number }).size).toBe(1);

    // O_APPEND ignores lseek and explicit pwrite target; cursor stays at pwrite's caller view.
    kfs('writeFileSync', '/g', 'ab');
    const afd = proc.fs.openSync('/g', 'a+') as number;
    const rb = Buffer.alloc(2);
    expect(proc.fs.readSync(afd, rb, 0, 2, null)).toBe(2);
    expect(rb.toString()).toBe('ab');
    proc.sys.call('lseek', [afd, 0, 0]);
    expect(proc.fs.writeSync(afd, Buffer.from('cd'), 0, 2, 1)).toBe(2);
    expect(proc.sys.call('lseek', [afd, 0, 1])).toBe(0);
    expect(kfs('readFileSync', '/g', 'utf8')).toBe('abcd');
    proc.fs.closeSync(afd);
  });

  it('rejects O_SYMLINK and enforces file-only truncation/fd IO and read/write direction', () => {
    installResourcePolicy(policyWith({ filesystem: { maxTotalBytes: 2048 } }));
    const proc = attachProc();
    expect(Object.hasOwn(proc.fs.constants as object, 'O_SYMLINK')).toBe(false);
    kfs('symlinkSync', 'a'.repeat(1500), '/sl');
    // 2097152 is darwin O_SYMLINK | 1 WRONLY | 512 TRUNC.
    expect(codeOf(() => proc.fs.openSync('/sl', 2097152 | 1 | 512))).toBe('EINVAL');
    expect(codeOf(() => proc.fs.openSync('/sl', 131072))).toBe('ELOOP');
    expect(codeOf(() => kfs('writeFileSync', '/extra', 'b'.repeat(1000)))).toBe('ENOSPC');
    expect((kfs('readlinkSync', '/sl') as string).length).toBe(1500);

    // fd permission/type checks across readFile/writeFile/ftruncate/fstat.
    const dfd = proc.fs.openSync('/', 'r') as number;
    expect(codeOf(() => proc.sys.call('fs.writeFileSync', [dfd, 'hacked']))).toBe('EBADF');
    expect(codeOf(() => proc.sys.call('fs.readFileSync', [dfd]))).toBe('EISDIR');
    expect(codeOf(() => proc.sys.call('fs.ftruncateSync', [dfd, 0]))).toBe('EINVAL');
    proc.fs.closeSync(dfd);

    kfs('unlinkSync', '/sl');
    kfs('writeFileSync', '/ro', 'secret', { mode: 0o444 });
    expect(codeOf(() => proc.fs.openSync('/ro', 512))).toBe('EACCES');
    expect(codeOf(() => proc.fs.openSync('/ro', '577' as never))).toBe('ERR_INVALID_ARG_VALUE');
    expect(codeOf(() => proc.fs.openSync('/ro', 3))).toBe('EINVAL');
    expect(kfs('readFileSync', '/ro', 'utf8')).toBe('secret');
    const rfd = proc.fs.openSync('/ro', 'r') as number;
    expect(codeOf(() => proc.sys.call('fs.writeFileSync', [rfd, 'x']))).toBe('EBADF');
    expect(codeOf(() => proc.sys.call('fs.fstatSync', [String(rfd)]))).toBe('EBADF');
    expect(codeOf(() => proc.sys.call('fs.fstatSync', ['2147483647']))).toBe('EBADF');
    proc.fs.closeSync(rfd);
    kfs('chmodSync', '/ro', 0o644);
    const wfd = proc.fs.openSync('/ro', 1) as number;
    expect(codeOf(() => proc.sys.call('fs.readFileSync', [wfd]))).toBe('EBADF');
    expect(codeOf(() => proc.sys.call('fs.readSync', [wfd, null, 0, 1, null]))).toBe('EBADF');
    proc.fs.closeSync(wfd);
  });

  it('snapshots and restores 000 subtrees and rejects null/root/empty symlink and unmasked S_IF modes', () => {
    kfs('mkdirSync', '/a/b', { recursive: true });
    kfs('writeFileSync', '/a/b/f', 'data', { mode: 0 });
    kfs('chmodSync', '/a/b', 0);
    kfs('chmodSync', '/a', 0);
    const snap = rpc({ op: 'snapshot' });
    rpc({ op: 'restore', snapshot: snap });
    expect(codeOf(() => kfs('statSync', '/a/b'))).toBe('EACCES');
    kfs('chmodSync', '/a', 0o755);
    kfs('chmodSync', '/a/b', 0o755);
    kfs('chmodSync', '/a/b/f', 0o644);
    expect(kfs('readFileSync', '/a/b/f', 'utf8')).toBe('data');

    expect(codeOf(() => kfs('renameSync', '/a/b/f', '/bad\0name'))).toBe('ERR_INVALID_ARG_VALUE');
    expect(codeOf(() => kfs('symlinkSync', 't', '/'))).toBe('EEXIST');
    expect(codeOf(() => kfs('symlinkSync', '', '/es'))).toBe('ENOENT');
    expect(codeOf(() => kfs('symlinkSync', 'a\0b', '/es'))).toBe('ERR_INVALID_ARG_VALUE');
    expect(kfs('readdirSync', '/')).toEqual(['a', 'tmp']);

    // High bits masked and ignored; file type is regular, mode becomes 777.
    kfs('writeFileSync', '/sock', 'x', { mode: 0o140777 });
    const sst = kfs('lstatSync', '/sock') as { mode: number };
    expect(sst.mode & 0o170000).toBe(0o100000);
    expect(sst.mode & 0o7777).toBe(0o777);
    expect(codeOf(() => kfs('chmodSync', '/sock', -1))).toBe('ERR_OUT_OF_RANGE');
    const proc = attachProc();
    expect(codeOf(() => proc.fs.chmodSync('/sock', '77777777777777'))).toBe('ERR_OUT_OF_RANGE');
    // Still snapshot-clean and not left wedged by malformed restore.
    rpc({ op: 'remove', pid: proc.pid });
    activePids.splice(activePids.indexOf(proc.pid), 1);
    expect(codeOf(() => rpc({ op: 'restore', snapshot: { version: 1, entries: [null] } }))).toBe(
      'EINVAL',
    );
    expect((rpc({ op: 'snapshot' }) as { entries: unknown[] }).entries.length).toBeGreaterThan(1);
  });

  it('creates default /tmp on restore when absent without clobbering existing entries or quota', () => {
    // Snapshot without /tmp receives a writable /tmp directory.
    rpc({
      op: 'restore',
      snapshot: { version: 1, entries: [{ path: '/', type: 'directory', mode: 0o777 }] },
    });
    const st = kfs('statSync', '/tmp') as { mode: number };
    expect(st.mode & 0o170000).toBe(0o040000);
    expect(st.mode & 0o7777).toBe(0o777);
    kfs('writeFileSync', '/tmp/file.txt', 'ok');
    expect(kfs('readFileSync', '/tmp/file.txt', 'utf8')).toBe('ok');
    const tmpProc = attachProc();
    const dir = tmpProc.fs.mkdtempSync('/tmp/x-') as string;
    expect(dir.startsWith('/tmp/x-')).toBe(true);
    expect((kfs('statSync', dir) as { mode: number }).mode & 0o170000).toBe(0o040000);
    rpc({ op: 'remove', pid: tmpProc.pid });
    activePids.splice(activePids.indexOf(tmpProc.pid), 1);

    // Snapshot with an existing /tmp directory keeps its mode and contents.
    rpc({
      op: 'restore',
      snapshot: {
        version: 1,
        entries: [
          { path: '/', type: 'directory', mode: 0o777 },
          { path: '/tmp', type: 'directory', mode: 0o700 },
          {
            path: '/tmp/keep.txt',
            type: 'file',
            mode: 0o600,
            data: new TextEncoder().encode('keep'),
          },
        ],
      },
    });
    expect((kfs('statSync', '/tmp') as { mode: number }).mode & 0o7777).toBe(0o700);
    expect(kfs('readFileSync', '/tmp/keep.txt', 'utf8')).toBe('keep');

    // Snapshot with /tmp as a regular file or symlink is left untouched.
    rpc({
      op: 'restore',
      snapshot: {
        version: 1,
        entries: [
          { path: '/', type: 'directory', mode: 0o777 },
          { path: '/tmp', type: 'file', mode: 0o644, data: new TextEncoder().encode('plain') },
        ],
      },
    });
    expect((kfs('lstatSync', '/tmp') as { mode: number }).mode & 0o170000).toBe(0o100000);
    expect(kfs('readFileSync', '/tmp', 'utf8')).toBe('plain');

    rpc({
      op: 'restore',
      snapshot: {
        version: 1,
        entries: [
          { path: '/', type: 'directory', mode: 0o777 },
          { path: '/scratch', type: 'directory', mode: 0o755 },
          { path: '/tmp', type: 'symlink', target: '/scratch' },
        ],
      },
    });
    expect((kfs('lstatSync', '/tmp') as { mode: number }).mode & 0o170000).toBe(0o120000);
    expect(kfs('readlinkSync', '/tmp')).toBe('/scratch');

    // Restoring a snapshot at exact maxInodes without /tmp does not fail or exceed quota.
    installResourcePolicy(policyWith({ filesystem: { maxInodes: 2 } }));
    rpc({
      op: 'restore',
      snapshot: {
        version: 1,
        entries: [
          { path: '/', type: 'directory', mode: 0o777 },
          { path: '/a', type: 'file', mode: 0o644, data: new Uint8Array(0) },
        ],
      },
    });
    expect(kfs('existsSync', '/tmp')).toBe(false);
    expect((rpc({ op: 'snapshot' }) as { entries: unknown[] }).entries.length).toBe(2);

    // One free inode is enough to create /tmp on restore.
    installResourcePolicy(policyWith({ filesystem: { maxInodes: 3 } }));
    rpc({
      op: 'restore',
      snapshot: {
        version: 1,
        entries: [
          { path: '/', type: 'directory', mode: 0o777 },
          { path: '/a', type: 'file', mode: 0o644, data: new Uint8Array(0) },
        ],
      },
    });
    expect(kfs('existsSync', '/tmp')).toBe(true);
    expect(codeOf(() => kfs('writeFileSync', '/b', 'x'))).toBe('ENOSPC');
  });

  it('compacts/releases on shrink and caps host readFile and growth delta', () => {
    installResourcePolicy(
      policyWith({
        filesystem: { maxTotalBytes: 200000, descriptorWriteBytes: 100000, fileReadBytes: 50000 },
      }),
    );
    const proc = attachProc();
    const fd = proc.fs.openSync('/big', 'w+') as number;
    proc.fs.writeSync(fd, new Uint8Array(80000));
    proc.fs.writeSync(fd, new Uint8Array(80000));
    expect((kfs('statSync', '/big') as { size: number }).size).toBe(160000);
    expect(codeOf(() => kfs('readFileSync', '/big'))).toBe('E2BIG');
    // Shrink > wl succeeds.
    proc.fs.ftruncateSync(fd, 120000);
    expect((kfs('statSync', '/big') as { size: number }).size).toBe(120000);
    // Tiny sparse past wl absolute end but small delta succeeds.
    expect(proc.fs.writeSync(fd, Buffer.from('z'), 0, 1, 120010)).toBe(1);
    // Large growth delta rejected.
    expect(codeOf(() => proc.sys.call('fs.ftruncateSync', [fd, 300000]))).toBe('E2BIG');
    proc.fs.ftruncateSync(fd, 1);
    proc.fs.closeSync(fd);
    kfs('writeFileSync', '/other', new Uint8Array(90000));
    expect((kfs('statSync', '/other') as { size: number }).size).toBe(90000);
  });

  it('handles trailing slash, .. traversal EACCES, dangling create/mkdir, atomic null mount', () => {
    kfs('writeFileSync', '/foo', 'orig');
    expect(codeOf(() => kfs('writeFileSync', '/foo/', 'bad'))).toBe('EISDIR');
    expect(kfs('readFileSync', '/foo', 'utf8')).toBe('orig');
    expect(codeOf(() => kfs('statSync', '/foo/bar'))).toBe('ENOTDIR');

    kfs('mkdirSync', '/a/b', { recursive: true });
    kfs('symlinkSync', '/a/b', '/lnk');
    kfs('mkdirSync', '/victim');
    kfs('chmodSync', '/', 0o555);
    expect(codeOf(() => kfs('rmdirSync', '/lnk/../victim'))).toBe('ENOENT');
    expect(codeOf(() => kfs('rmdirSync', '/lnk/../../victim'))).toBe('EACCES');
    expect(kfs('existsSync', '/victim')).toBe(true);
    kfs('chmodSync', '/', 0o777);
    // mkdir through intermediate symlink to dir (non-recursive).
    kfs('mkdirSync', '/lnk/sub');
    expect(kfs('existsSync', '/a/b/sub')).toBe(true);

    kfs('symlinkSync', '/noparent/x', '/dang');
    const proc = attachProc();
    expect(codeOf(() => proc.fs.openSync('/dang', 'wx'))).toBe('EEXIST');
    expect(codeOf(() => proc.fs.writeFileSync('/dang', 'hi'))).toBe('ENOENT');
    expect(codeOf(() => proc.fs.mkdirSync('/dang', { recursive: true }))).toBe('ENOENT');
    expect(kfs('readlinkSync', '/dang')).toBe('/noparent/x');
    kfs('symlinkSync', '/new-via-dang', '/dang2');
    proc.fs.writeFileSync('/dang2', 'ok');
    expect(kfs('readFileSync', '/new-via-dang', 'utf8')).toBe('ok');
    expect(kfs('readlinkSync', '/dang2')).toBe('/new-via-dang');
    expect(codeOf(() => kfs('mkdirSync', '/foo', { recursive: true }))).toBe('EEXIST');
    expect(codeOf(() => kfs('mkdirSync', '/foo/', { recursive: true }))).toBe('ENOTDIR');

    expect(codeOf(() => rpc({ op: 'mount', files: { '/mok': '1', '/bad\0': '2' } }))).toBe(
      'EINVAL',
    );
    expect(kfs('existsSync', '/mok')).toBe(false);
    rpc({ op: 'mount', files: { '/spur/../kept': 'k', '/lnk/mounted': 'm' } });
    expect(kfs('existsSync', '/spur')).toBe(false);
    expect(kfs('readFileSync', '/kept', 'utf8')).toBe('k');
    expect(kfs('readFileSync', '/a/b/mounted', 'utf8')).toBe('m');
  });

  it('covers utimes bounds, recursive readdir, fchmod identity, hard-link cap, deep overflow, listen wrap', () => {
    const proc = attachProc();
    kfs('writeFileSync', '/t', 'x');
    proc.fs.utimesSync('/t', new Date(-5000), '-2');
    const st1 = proc.fs.statSync('/t') as { atimeMs: number; mtimeMs: number };
    expect(st1.atimeMs).toBe(-5000);
    expect(st1.mtimeMs).toBe(-2000);
    // stat / getChild and read do not spuriously bump mtime or chmod-fallback ctime issues.
    proc.fs.statSync('/');
    expect((proc.fs.statSync('/t') as { mtimeMs: number }).mtimeMs).toBe(-2000);
    expect(codeOf(() => proc.sys.call('fs.utimesSync', ['/t', 1e308, 0]))).toBe('ERR_OUT_OF_RANGE');
    expect(codeOf(() => proc.fs.utimesSync('/t', 'Infinity' as never, 0))).toBe('ERR_OUT_OF_RANGE');
    const big = proc.fs.statSync('/t', { bigint: true }) as { mtimeMs: bigint };
    expect(big.mtimeMs).toBe(-2000n);

    kfs('mkdirSync', '/rd');
    kfs('writeFileSync', '/rd/sub', 'y');
    const flat = proc.fs.readdirSync('/', { recursive: true }) as string[];
    expect(flat).toContain('rd/sub');
    expect(flat.every((p) => !p.startsWith('/'))).toBe(true);
    const ents = proc.fs.readdirSync('/', { recursive: true, withFileTypes: 1 as never }) as Array<{
      name: string;
      parentPath: string;
      isFile: () => boolean;
    }>;
    const tEnt = ents.find((e) => e.name === 't')!;
    expect(tEnt.parentPath).toBe('/');
    expect(tEnt.isFile()).toBe(true);

    const fd = proc.fs.openSync('/t', 'r+') as number;
    proc.fs.renameSync('/t', '/t2');
    proc.fs.writeFileSync('/t', 'new');
    proc.fs.fchmodSync(fd, 0o600);
    expect((proc.fs.statSync('/t2') as { mode: number }).mode & 0o777).toBe(0o600);
    expect((proc.fs.statSync('/t') as { mode: number }).mode & 0o777).not.toBe(0o600);
    proc.fs.closeSync(fd);

    // `/.` symlink missing-middle no partial leak + deep.
    expect(codeOf(() => kfs('symlinkSync', 'tgt', '/missing/.'))).toBe('ENOENT');
    expect(kfs('existsSync', '/missing')).toBe(false);
    const deep = '/d' + '/a'.repeat(300);
    expect(codeOf(() => kfs('mkdirSync', deep, { recursive: true }))).toBe('ENAMETOOLONG');
    expect(kfs('existsSync', '/d')).toBe(false);

    // Alias cap vs leaked prepare calls.
    const lfd = proc.fs.openSync('/t', 'r') as number;
    installResourcePolicy(policyWith({ filesystem: { maxOpenDescriptors: 4 } }));
    let hitEmfile = false;
    const aliases: number[] = [];
    for (let i = 0; i < 200; i++) {
      try {
        const b = proc.sys.call('stdio.prepare', [[lfd, null, null]]) as number[];
        aliases.push(b[0]!);
      } catch (err) {
        if (record(err) && err.code === 'EMFILE') hitEmfile = true;
        break;
      }
    }
    expect(hitEmfile).toBe(true);
    // Alias cannot be fstat'd or re-prepared.
    expect(codeOf(() => proc.sys.call('fs.fstatSync', [aliases[0]]))).toBe('EBADF');
    for (const a of aliases) proc.sys.call('fs.closeSync', [a]);
    proc.fs.closeSync(lfd);

    // Hard links bounded by maxInodes.
    installResourcePolicy(policyWith({ filesystem: { maxInodes: 20 } }));
    let hitNospc = false;
    for (let i = 0; i < 30; i++) {
      const c = codeOf(() => kfs('linkSync', '/t', `/hl${i}`));
      if (c === 'ENOSPC') {
        hitNospc = true;
        break;
      }
    }
    expect(hitNospc).toBe(true);

    // listen wraps / never > 65535. Occupy top and use direct.
    expect(proc.sys.call('listen', [65535])).toBe(65535);
    expect(codeOf(() => proc.sys.call('listen', [65536]))).toBe('EINVAL');
    const eph = proc.sys.call('listen', [0]) as number;
    expect(eph).toBeGreaterThanOrEqual(1024);
    expect(eph).toBeLessThanOrEqual(65535);
  });

  it('bounds watch backlog and follows renamed and closed watchers correctly', () => {
    kfs('mkdirSync', '/w');
    const proc = attachProc();
    proc.sys.call('watch', [1, '/w', true, 'utf8']);
    for (let i = 0; i < 200; i++) kfs('writeFileSync', '/w/f', String(i));
    // Inflight capped until acked.
    const watchMsgs = proc.outbound.filter((m) => record(m) && m.type === 'watch');
    expect(watchMsgs.length).toBeLessThanOrEqual(64);
    expect(watchMsgs.length).toBeGreaterThan(0);
    proc.sys.call('watch.ack', [1, watchMsgs.length]);
    proc.sys.call('unwatch', [1]);
    const before = proc.outbound.length;
    kfs('writeFileSync', '/w/g', 'x');
    expect(proc.outbound.length).toBe(before);

    // Buffer encoding honored, symlink resolved at start, close stale/post unwatch no ghosts.
    kfs('symlinkSync', '/w', '/wl');
    proc.sys.call('watch', [2, '/wl/g', false, 'buffer']);
    kfs('writeFileSync', '/w/g', 'yy');
    const last = proc.outbound[proc.outbound.length - 1] as Record<string, unknown>;
    expect(last.event).toBe('change');
    expect(last.filename).toBeInstanceOf(Uint8Array);
  });

  it('canonical terminal input handles ctrl-d, raw flush, ctrl-c overflow atomicity, multibyte erase and large lines', () => {
    installResourcePolicy(
      policyWith({
        child: { pipeBytes: 32, terminalInputBytes: 32, terminalLineBytes: 256 },
      }),
    );
    const proc = attachProc({ piped: true, terminal: true });
    const te = new TextEncoder();
    // Multibyte: snowman is 3 bytes; DEL erases whole codepoint.
    proc.sys.call('stdin.write', [new Uint8Array([0x61, 0xe2, 0x98, 0x83, 127, 10])]);
    const got1 = proc.sys.call('stdin.read', [16]) as Uint8Array;
    expect(Buffer.from(got1).toString('utf8')).toBe('a\n');

    // ctrl-c then oversize is atomic: prior `hi` line and no interrupt or new data committed.
    proc.sys.call('stdin.write', [te.encode('hi\n')]);
    replies.length = 0;
    const bad = new Uint8Array(40).fill(98);
    bad[0] = 3;
    bad[39] = 10;
    expect(codeOf(() => proc.sys.call('stdin.write', [bad]))).toBe('E2BIG');
    expect(replies.some((r) => record(r) && r.type === 'terminal-interrupt')).toBe(false);
    expect(Buffer.from(proc.sys.call('stdin.read', [16]) as Uint8Array).toString()).toBe('hi\n');

    // setRaw flushes unterminated partial instead of stranding.
    proc.sys.call('stdin.write', [te.encode('part')]);
    expect(proc.sys.call('stdin.read', [16])).toBe(false);
    proc.sys.call('stdin.rawMode', [true]);
    expect(Buffer.from(proc.sys.call('stdin.read', [16]) as Uint8Array).toString()).toBe('part');
    proc.sys.call('stdin.rawMode', [false]);

    // ^D flushes partial; empty ^D soft-eofs then false again.
    proc.sys.call('stdin.write', [new Uint8Array([0x78, 4, 4])]);
    expect(Buffer.from(proc.sys.call('stdin.read', [16]) as Uint8Array).toString()).toBe('x');
    expect(proc.sys.call('stdin.read', [16])).toBe(null);
    expect(proc.sys.call('stdin.read', [16])).toBe(false);

    // close/EOF flushes unterminated.
    proc.sys.call('stdin.write', [te.encode('end')]);
    proc.sys.call('stdin.write', [null]);
    expect(Buffer.from(proc.sys.call('stdin.read', [16]) as Uint8Array).toString()).toBe('end');
    expect(proc.sys.call('stdin.read', [16])).toBe(null);

    // stdin.close actually removes fd 0 so readSync(0) fails EBADF instead of hanging/succeeding empty.
    proc.sys.call('stdin.close', []);
    expect(codeOf(() => proc.sys.call('stdin.read', [0]))).toBe('EBADF');
    expect(codeOf(() => proc.sys.call('fs.readSync', [0, null, 0, 1, null]))).toBe('EBADF');
  });

  it('does not blow the call stack on large terminalLineBytes', () => {
    installResourcePolicy(
      policyWith({
        child: {
          pipeBytes: 1024 * 1024,
          terminalInputBytes: 1024 * 1024,
          terminalLineBytes: 200000,
        },
      }),
    );
    const proc = attachProc({ piped: true, terminal: true });
    const chunk = new Uint8Array(65536).fill(97);
    proc.sys.call('stdin.write', [chunk]);
    proc.sys.call('stdin.write', [chunk]);
    const tail = new Uint8Array(1000).fill(97);
    tail[999] = 10;
    proc.sys.call('stdin.write', [tail]);
    let total = 0;
    for (;;) {
      const r = proc.sys.call('stdin.read', [65536]);
      if (r === false) break;
      total += (r as Uint8Array).byteLength;
    }
    expect(total).toBe(65536 * 2 + 1000);
  });
});

describe('WASI preopen containment and fd cleanup', () => {
  const mkWasi = (preopens: Record<string, string>) => {
    const proc = attachProc();
    const WASI = createWasiClass({
      fs: proc.fs,
      sys: proc.sys,
      cwd: () => '/',
      hrtimeNs: () => 1n,
      exit: (c) => {
        throw new Error(`unexpected exit ${c}`);
      },
    });
    const wasi = new WASI({ version: 'preview1', preopens, returnOnExit: true });
    const mem = new WebAssembly.Memory({ initial: 1 });
    const u8 = new Uint8Array(mem.buffer);
    const dv = new DataView(mem.buffer);
    const enc = new TextEncoder();
    const put = (off: number, s: string): number => {
      const b = enc.encode(s);
      u8.set(b, off);
      return b.byteLength;
    };
    return { proc, wasi, mem, u8, dv, put };
  };

  it('prevents opened-subdir rename+symlink TOCTOU escape and dot preopen rename', () => {
    kfs('mkdirSync', '/tmp/jail', { recursive: true });
    kfs('mkdirSync', '/etc');
    kfs('writeFileSync', '/etc/passwd', 'secret');
    const ctx = mkWasi({ '/': '/tmp/jail' });
    const rights = 0xfffffffn;
    const dirRights = (1n << 14n) | (1n << 13n) | (1n << 18n) | (1n << 21n);
    let ran = false;
    ctx.wasi.start({
      exports: {
        memory: ctx.mem,
        _start() {
          const imp = ctx.wasi.wasiImport;
          expect(imp.path_create_directory(3, 0, ctx.put(0, 'a'))).toBe(0);
          expect(imp.path_open(3, 1, 0, ctx.put(0, 'a'), 2, dirRights, rights, 0, 500)).toBe(0);
          const fd4 = ctx.dv.getUint32(500, true);
          expect(fd4).toBe(4);
          // Escaping target symlink rejected outright.
          expect(imp.path_symlink(100, ctx.put(100, '../../../..'), 3, 0, ctx.put(0, 'esc'))).toBe(
            76,
          );
          expect(imp.path_symlink(100, ctx.put(100, '/etc'), 3, 0, ctx.put(0, 'esc'))).toBe(63);
          // Rename a to b; fd4 follows b (non-escaping), or host/js can swap symlink at a and fd4 still confined.
          expect(imp.path_rename(3, 0, ctx.put(0, 'a'), 3, 100, ctx.put(100, 'b'))).toBe(0);
          // Simulate concurrent trusted-JS tampering planting escape at a and b.
          kfs('symlinkSync', '../../etc', '/tmp/jail/a');
          kfs('rmdirSync', '/tmp/jail/b');
          kfs('symlinkSync', '../../etc', '/tmp/jail/b');
          const or = imp.path_open(4, 1, 0, ctx.put(0, 'passwd'), 0, 2n, 0n, 0, 500);
          expect(or === 76 || or === 44).toBe(true);
          const rr = imp.fd_readdir(4, 1024, 1024, 0n, 500);
          expect(rr === 76 || rr === 44).toBe(true);
          // Accessing via fd3 through escaping planted symlink also blocked.
          expect(imp.path_open(3, 1, 0, ctx.put(0, 'a/passwd'), 0, 2n, 0n, 0, 500)).toBe(76);
          // Dot / preopen rename and outside trailing:
          expect(imp.path_rename(3, 0, ctx.put(0, '.'), 3, 100, ctx.put(100, 'sub'))).toBe(10);
          expect(imp.path_remove_directory(3, 0, ctx.put(0, '.'))).toBe(10);
          expect(imp.path_symlink(100, ctx.put(100, 'x'), 3, 0, ctx.put(0, 'new/'))).toBe(44);
          // file/. with a regular file at c fails ENOTDIR instead of collapsing dot early.
          expect(imp.path_open(3, 1, 0, ctx.put(0, 'c'), 1, rights, rights, 0, 500)).toBe(0);
          expect(imp.path_filestat_get(3, 1, 0, ctx.put(0, 'c/.'), 600)).toBe(54);
          ran = true;
        },
      },
    });
    expect(ran).toBe(true);
    expect(kfs('readFileSync', '/etc/passwd', 'utf8')).toBe('secret');
    // start() cleaned leaked open file fd on c.
    expect((rpc({ op: 'resources' }) as { descriptors: number }).descriptors).toBe(0);
  });

  it('closes host fds on proc_exit or throw and bounds wasi #fds with EMFILE', () => {
    kfs('writeFileSync', '/f', 'hi');
    const ctx = mkWasi({ '/': '/' });
    const code = ctx.wasi.start({
      exports: {
        memory: ctx.mem,
        _start() {
          const imp = ctx.wasi.wasiImport;
          expect(imp.path_open(3, 1, 0, ctx.put(0, 'f'), 0, 2n, 0n, 0, 500)).toBe(0);
          // null-omit atim works through fs lutimes stub path:
          expect(imp.path_filestat_set_times(3, 1, 0, ctx.put(0, 'f'), 0n, 0n, 8)).toBe(0);
          // fd cap on virtual dir handles:
          let hit = false;
          for (let i = 0; i < 5000; i++) {
            const rc = imp.path_open(3, 1, 0, ctx.put(0, '.'), 2, 1n << 21n, 0n, 0, 500);
            if (rc === 33) {
              hit = true;
              break;
            }
            expect(rc).toBe(0);
          }
          expect(hit).toBe(true);
          imp.proc_exit(7);
        },
      },
    });
    expect(code).toBe(7);
    expect((rpc({ op: 'resources' }) as { descriptors: number }).descriptors).toBe(0);

    const ctx2 = mkWasi({ '/': '/' });
    expect(() =>
      ctx2.wasi.start({
        exports: {
          memory: ctx2.mem,
          _start() {
            expect(
              ctx2.wasi.wasiImport.path_open(3, 1, 0, ctx2.put(0, 'f'), 0, 2n, 0n, 0, 500),
            ).toBe(0);
            throw new Error('boom');
          },
        },
      }),
    ).toThrow('boom');
    expect((rpc({ op: 'resources' }) as { descriptors: number }).descriptors).toBe(0);
  });

  it('rejects null/empty/.. preopens at construction', () => {
    const proc = attachProc();
    const WASI = createWasiClass({
      fs: proc.fs,
      sys: proc.sys,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: () => {
        throw new Error('exit');
      },
    });
    expect(codeOf(() => new WASI({ version: 'preview1', preopens: { '/': '' } }))).toBe(
      'UVWASI_EINVAL',
    );
    expect(codeOf(() => new WASI({ version: 'preview1', preopens: { '/': '/\0' } }))).toBe(
      'UVWASI_EINVAL',
    );
    expect(codeOf(() => new WASI({ version: 'preview1', preopens: { '/': '/nope' } }))).toBe(
      'UVWASI_ENOENT',
    );
  });
});

describe('finalization validation and listener cleanup', () => {
  it('validates fn, does not duplicate listeners after call/throw, and nulls fn refs', () => {
    const ee = new EventEmitter();
    const fin = createFinalization({
      on: (n, f) => ee.on(n, f),
      removeListener: (n, f) => ee.removeListener(n, f),
    });
    expect(codeOf(() => fin.register({}, 1))).toBe('ERR_INVALID_ARG_TYPE');
    expect(ee.listenerCount('exit')).toBe(0);
    const o = {};
    let hits = 0;
    fin.registerBeforeExit(o, () => {
      hits++;
      throw new Error('first');
    });
    fin.registerBeforeExit(o, () => {
      hits++;
    });
    expect(() => ee.emit('beforeExit')).toThrow('first');
    expect(hits).toBe(2);
    expect(ee.listenerCount('beforeExit')).toBe(0);
    fin.registerBeforeExit(o, () => {
      hits++;
    });
    expect(ee.listenerCount('beforeExit')).toBe(1);
    ee.emit('beforeExit');
    expect(hits).toBe(3);
  });
});

describe('v0.7.1 fs/watch/wasi regression fixes', () => {
  it('recursive withFileTypes keeps verbatim top parent and joins descendants', () => {
    const proc = attachProc();
    let cwdVal = '/';
    const fs = createFs(proc.sys, () => cwdVal);
    fs.mkdirSync('/sub/inner', { recursive: true });
    fs.writeFileSync('/sub/inner/f', '');
    const run = (p: string) =>
      (
        fs.readdirSync(p, { withFileTypes: true, recursive: true }) as Array<{
          name: string;
          parentPath: string;
        }>
      ).map((e) => [e.name, e.parentPath]);
    expect(run('.')).toEqual([
      ['sub', '.'],
      ['inner', 'sub'],
      ['f', 'sub/inner'],
      ['tmp', '.'],
    ]);
    expect(run('./sub')).toEqual([
      ['inner', './sub'],
      ['f', 'sub/inner'],
    ]);
    expect(run('sub//')).toEqual([
      ['inner', 'sub//'],
      ['f', 'sub/inner'],
    ]);
    expect(run('//sub')).toEqual([
      ['inner', '//sub'],
      ['f', '/sub/inner'],
    ]);
    cwdVal = '/sub';
    expect(run('../sub')).toEqual([
      ['inner', '../sub'],
      ['f', '../sub/inner'],
    ]);
  });

  it('proc watch coalesces large bursts, promotes to tail, batches ack flush', () => {
    const proc = attachProc();
    proc.sys.call('watch', [1, '/', true, 'utf8']);
    const mount: Record<string, string> = {};
    for (let i = 0; i < 400; i++) mount[`/f${i}`] = 'x';
    rpc({ op: 'mount', files: mount });
    // Now inflight=64 and queue has the rest plus re-touch 200 then unlink 100 then change 200:
    kfs('writeFileSync', '/f200', 'y');
    kfs('unlinkSync', '/f100');
    expect(proc.outbound.length).toBe(64);
    proc.sys.call('watch.ack', [1, 64]);
    while (proc.outbound.length % 64 === 0 && proc.outbound.length < 1000) {
      const before = proc.outbound.length;
      proc.sys.call('watch.ack', [1, 64]);
      if (proc.outbound.length === before) break;
    }
    const evs = proc.outbound.map((m) => {
      const r = m as { event: string; filename: string };
      return `${r.event}:${r.filename}`;
    });
    expect(evs.at(-2)).toBe('rename:f200');
    expect(evs.at(-1)).toBe('rename:f100');
    // no rename+change duplicates outside inflight for same tail path
    expect(evs.filter((e) => e.endsWith(':f200')).length).toBe(1);
    proc.sys.call('unwatch', [1]);
  });

  it('watch checks canRead, uses last segment as selfName, single dst rename on overwrite, bumps ctime', () => {
    kfs('mkdirSync', '/a/b', { recursive: true });
    kfs('mkdirSync', '/z', 0);
    const proc = attachProc();
    expect(codeOf(() => proc.sys.call('watch', [1, '/z', false, 'utf8']))).toBe('EACCES');
    proc.sys.call('watch', [2, '/a/b/..', false, 'utf8']);
    kfs('chmodSync', '/a', 0o750);
    expect(proc.outbound).toContainEqual(
      expect.objectContaining({ type: 'watch', id: 2, filename: '..' }),
    );
    proc.sys.call('watch.ack', [2, proc.outbound.length]);
    proc.outbound.length = 0;
    kfs('writeFileSync', '/a/x', '1');
    kfs('writeFileSync', '/a/y', '2');
    kfs('linkSync', '/a/y', '/yl');
    proc.sys.call('watch.ack', [2, proc.outbound.length]);
    proc.outbound.length = 0;
    const cx = (kfs('statSync', '/a/x') as { ctimeMs: number }).ctimeMs;
    const cy = (kfs('statSync', '/yl') as { ctimeMs: number }).ctimeMs;
    const deadline = Date.now() + 5;
    while (Date.now() < deadline) {
      // advance ms past cx/cy
    }
    kfs('renameSync', '/a/x', '/a/y');
    const names = proc.outbound.map((m) => (m as { filename: string }).filename);
    expect(names).toEqual(['x', 'y']);
    expect((kfs('statSync', '/a/y') as { ctimeMs: number }).ctimeMs).toBeGreaterThan(cx);
    expect((kfs('statSync', '/yl') as { ctimeMs: number }).ctimeMs).toBeGreaterThan(cy);
  });

  it('mkdirRecursive accumulates hops; compact small truncates; shrink unzeroes; readFile/readdir hex checked', () => {
    kfs('symlinkSync', '/', '/loop');
    const longPath = '/loop'.repeat(50) + '/new';
    expect(codeOf(() => kfs('mkdirSync', longPath, { recursive: true }))).toBe('ELOOP');
    expect(kfs('existsSync', '/new')).toBe(false);

    const proc = attachProc();
    proc.fs.writeFileSync('/big', new Uint8Array(4097).fill(0x41));
    proc.fs.truncateSync('/big', 1);
    proc.fs.truncateSync('/big', 10);
    const got = proc.fs.readFileSync('/big') as Uint8Array;
    expect(got[0]).toBe(0x41);
    expect(got[1]).toBe(0);

    kfs('writeFileSync', '/hex', new Uint8Array(1500 * 1024));
    installResourcePolicy(
      policyWith({
        filesystem: {
          fileReadBytes: 2 * 1024 * 1024,
          descriptorWriteBytes: 2 * 1024 * 1024,
          descriptorReadBytes: 1024 * 1024,
        },
      }),
    );
    expect(codeOf(() => proc.sys.call('fs.readFileSync', ['/hex', 'hex']))).toBe('E2BIG');
  });

  it('accepts bigint positions, null mode/flags, and empty fd ops; rejects bad buf encoding uniformly', () => {
    const proc = attachProc();
    proc.fs.writeFileSync('/f', 'abcde', { mode: null });
    const fd = proc.fs.openSync('/f', null) as number;
    const buf = Buffer.alloc(3);
    expect(proc.fs.readSync(fd, buf, 0, 3, 2n)).toBe(3);
    expect(buf.toString()).toBe('cde');
    expect(proc.fs.readSync(fd, buf, 0, 1, -1n)).toBe(1);
    expect(buf[0]).toBe(0x61);
    expect(codeOf(() => proc.fs.readSync(fd, buf, 0, 1, -2n))).toBe('ERR_OUT_OF_RANGE');
    proc.fs.writeFileSync(fd, '');
    proc.fs.writeFileSync(999, '');
    proc.fs.closeSync(fd);
    const dfd = proc.fs.openSync('/', 'r') as number;
    expect(proc.fs.readSync(dfd, Buffer.alloc(0), 0, 0, null)).toBe(0);
    proc.fs.closeSync(dfd);
    const wfd = proc.fs.openSync('/f', 'r+') as number;
    expect(proc.fs.writeSync(wfd, Buffer.from('XY'), 0, 2, 2n)).toBe(2);
    proc.fs.closeSync(wfd);
    expect(proc.fs.readFileSync('/f', 'utf8')).toBe('abXYe');
    expect(
      codeOf(() => proc.fs.writeFileSync('/f', new Uint8Array(70000), { encoding: 'bogus' })),
    ).toBe('ERR_INVALID_ARG_VALUE');
  });

  it('finalization drains re-entrant registrations in the same emission', () => {
    const ee = new EventEmitter();
    const fin = createFinalization({
      on: (n, f) => ee.on(n, f),
      removeListener: (n, f) => ee.removeListener(n, f),
    });
    const a = {};
    const b = {};
    const order: string[] = [];
    fin.register(a, () => {
      order.push('a');
      fin.register(b, () => order.push('b'));
    });
    ee.emit('exit');
    expect(order).toEqual(['a', 'b']);
    expect(ee.listenerCount('exit')).toBe(0);
  });

  it('cp reports ENOTDIR on dangling-through-file symlink, nested collisions, and dereference loops', async () => {
    const proc = attachProc();
    proc.fs.writeFileSync('/f', 'x');
    proc.fs.symlinkSync('/f/nope', '/l');
    try {
      proc.fs.cpSync('/l', '/out');
      throw new Error('expected throw');
    } catch (err) {
      expect(record(err) && err.code).toBe('ENOTDIR');
      expect(record(err) && err.syscall).toBe('lstat');
    }
    proc.fs.mkdirSync('/src/sub', { recursive: true });
    proc.fs.mkdirSync('/dst');
    proc.fs.writeFileSync('/dst/sub', 'file');
    expect(codeOf(() => proc.fs.cpSync('/src', '/dst', { recursive: true }))).toBe(
      'ERR_FS_CP_DIR_TO_NON_DIR',
    );
    expect(codeOf(() => proc.fs.cpSync('/dst', '/src', { recursive: true }))).toBe(
      'ERR_FS_CP_NON_DIR_TO_DIR',
    );
    proc.fs.symlinkSync('/src', '/src/loop');
    expect(
      codeOf(() => proc.fs.cpSync('/src', '/out2', { recursive: true, dereference: true })),
    ).toBe('ELOOP');
    const cpAsync = (proc.fs.promiseForms as unknown as { cp: (...a: unknown[]) => Promise<void> })
      .cp;
    await expect(cpAsync('/f', '/l', { dereference: true })).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
  });

  it('WASI: read-only creat on 444, noexec dotdot, unreadable dir, start validation ordering and partial writes', () => {
    kfs('mkdirSync', '/sb/noexec', { recursive: true });
    kfs('writeFileSync', '/sb/ro', 'hello', { mode: 0o444 });
    kfs('chmodSync', '/sb/noexec', 0);
    const proc = attachProc();
    const WASI = createWasiClass({
      fs: proc.fs,
      sys: proc.sys,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: () => {
        throw new Error('exit');
      },
    });
    expect(codeOf(() => new WASI({ version: 'preview1', preopens: { '/': '/sb/noexec' } }))).toBe(
      'UVWASI_EACCES',
    );
    const wasi = new WASI({ version: 'preview1', preopens: { '/': '/sb' }, returnOnExit: true });
    expect(codeOf(() => wasi.start({}))).toBe('ERR_INVALID_ARG_TYPE');
    const mem = new WebAssembly.Memory({ initial: 1 });
    const u8 = new Uint8Array(mem.buffer);
    const dv = new DataView(mem.buffer);
    const enc = new TextEncoder();
    const put = (off: number, s: string) => {
      const b = enc.encode(s);
      u8.set(b, off);
      return b.byteLength;
    };
    const rc = wasi.start({
      exports: {
        memory: mem,
        _start() {
          const imp = wasi.wasiImport;
          expect(imp.path_open(3, 1, 0, put(0, 'ro'), 1, 2n, 0xfffffffn, 0, 500)).toBe(0);
          const roFd = dv.getUint32(500, true);
          expect(imp.fd_fdstat_get(roFd, 600)).toBe(0);
          expect(dv.getBigUint64(608, true)).toBe(2n);
          expect(dv.getBigUint64(616, true)).toBe(0n);
          expect(imp.path_filestat_get(3, 0, 0, put(0, 'noexec/../ro'), 600)).toBe(2);
          expect(imp.path_filestat_get(3, 0, 0, put(0, 'noexec/.'), 600)).toBe(2);
          expect(imp.path_open(3, 0, 0, put(0, 'noexec'), 2, 1n << 14n, 0n, 0, 500)).toBe(2);
          // Rename with unreadable descendant should still succeed (not blocked by validation).
          kfs('mkdirSync', '/sb/a/b/locked', { recursive: true });
          kfs('chmodSync', '/sb/a/b/locked', 0);
          expect(imp.path_rename(3, 0, put(0, 'a/b'), 3, 100, put(100, 'b'))).toBe(0);
        },
      },
    });
    expect(rc).toBe(0);
    // memory and stdio survive start return, opened file closed:
    expect(wasi.wasiImport.fd_fdstat_get(1, 600)).toBe(0);
    expect((rpc({ op: 'resources' }) as { descriptors: number }).descriptors).toBe(0);
  });

  it('WASI partial write on ENOSPC, append vs pwrite, and poll on empty pipe', () => {
    kfs('mkdirSync', '/sb');
    const proc = attachProc({ piped: true });
    const WASI = createWasiClass({
      fs: proc.fs,
      sys: proc.sys,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: () => {
        throw new Error('exit');
      },
    });
    const wasi = new WASI({ version: 'preview1', preopens: { '/': '/sb' } });
    const mem = new WebAssembly.Memory({ initial: 1 });
    wasi.finalizeBindings({ exports: { memory: mem } });
    const u8 = new Uint8Array(mem.buffer);
    const dv = new DataView(mem.buffer);
    const imp = wasi.wasiImport;
    // Poll stdin (empty, not ended) plus 0-timeout clock: only clock fires.
    dv.setBigUint64(0, 11n, true);
    u8[8] = 1;
    dv.setUint32(16, 0, true);
    dv.setBigUint64(48, 22n, true);
    u8[56] = 0;
    dv.setUint32(64, 1, true);
    dv.setBigUint64(72, 0n, true);
    expect(imp.poll_oneoff(0, 200, 2, 500)).toBe(0);
    expect(dv.getUint32(500, true)).toBe(1);
    expect(dv.getBigUint64(200, true)).toBe(22n);
    // Feed data: now stdin is ready.
    rpc({ op: 'stdin', pid: proc.pid, bytes: new Uint8Array([1, 2, 3]) });
    expect(imp.poll_oneoff(0, 200, 1, 500)).toBe(0);
    expect(dv.getBigUint64(216, true)).toBe(3n);

    u8[0] = 0x66; // f
    const rw = 0xfffffffn;
    expect(imp.path_open(3, 1, 0, 1, 1, rw, 0n, 1, 500)).toBe(0); // append
    const fd = dv.getUint32(500, true);
    u8.set(new TextEncoder().encode('AAAABBBB'), 10);
    dv.setUint32(100, 10, true);
    dv.setUint32(104, 8, true);
    expect(imp.fd_write(fd, 100, 1, 500)).toBe(0);
    // pwrite at 0 ignores append:
    u8[10] = 0x5a;
    dv.setUint32(104, 1, true);
    expect(imp.fd_pwrite(fd, 100, 1, 0n, 500)).toBe(0);
    // write appends and ignores seek 0:
    expect(imp.fd_seek(fd, 0n, 0, 500)).toBe(0);
    expect(imp.fd_write(fd, 100, 1, 500)).toBe(0);
    expect(kfs('readFileSync', '/sb/f', 'utf8')).toBe('ZAAABBBBZ');

    // partial non-append write via tight quota:
    expect(imp.fd_fdstat_set_flags(fd, 0)).toBe(0);
    expect(imp.fd_seek(fd, 9n, 0, 500)).toBe(0);
    installResourcePolicy(policyWith({ filesystem: { maxTotalBytes: 20 } }));
    dv.setUint32(100, 10, true);
    dv.setUint32(104, 8, true);
    dv.setUint32(108, 10, true);
    dv.setUint32(112, 8, true);
    expect(imp.fd_write(fd, 100, 2, 500)).toBe(0);
    expect(dv.getUint32(500, true)).toBe(8);
    expect(imp.fd_write(fd, 100, 1, 500)).toBe(51);
    expect(imp.fd_close(fd)).toBe(0);
  });
});
