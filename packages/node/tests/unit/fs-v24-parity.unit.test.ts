import { Buffer } from 'buffer';
import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFsBuiltins } from '../../src/builtins/fs';
import { createFs } from '../../src/fs';
import {
  CAPACITY,
  HEADER_BYTES,
  Syscalls,
  VERSION,
  decode,
  encode,
  record,
} from '../../src/protocol';
import { DEFAULT_RESOURCE_POLICY, installResourcePolicy } from '../../src/resource-policy';
import { reviveError } from '../../src/value-guards';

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
Object.defineProperty(globalThis, 'self', { value: fakeSelf, configurable: true, writable: true });

let nextRpc = 1;
let nextPid = 500;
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

function attach() {
  const pid = nextPid++;
  const shared = new SharedArrayBuffer(HEADER_BYTES + CAPACITY);
  const mc = new MessageChannel();
  activePorts.push(mc.port1, mc.port2);
  Object.defineProperty(mc.port1, 'postMessage', { value: () => {}, configurable: true });
  rpc({
    op: 'attach',
    pid,
    shared,
    port: mc.port1,
    stdinPipe: false,
    stdinParent: undefined,
    descriptorParent: undefined,
    stdio: [null, null, null],
    terminal: false,
  });
  activePids.push(pid);
  const stubPort = {
    postMessage: (data: unknown) => {
      const fn = mc.port1.onmessage as unknown as Handler | null;
      fn?.({ data });
    },
  } as unknown as MessagePort;
  const sys = new Syscalls(stubPort, shared, 500, CAPACITY);
  let cwdVal = '/';
  const warnings: Array<{ message: string; type?: string; code?: string }> = [];
  const guestProcess = Object.assign(new EventEmitter(), {
    noDeprecation: false,
    emitWarning: (message: string, type?: string, code?: string) => {
      warnings.push({ message, type, code });
    },
  });
  const fs = createFs(sys, () => cwdVal);
  const watchMc = new MessageChannel();
  activePorts.push(watchMc.port1, watchMc.port2);
  const builtins = createFsBuiltins({
    fs,
    sys,
    port: watchMc.port1,
    cwd: () => cwdVal,
    retain: () => {},
    release: () => {},
    worked: () => {},
    process: guestProcess,
  });
  return {
    sys,
    fs: builtins.fs as unknown as Record<string, (...args: unknown[]) => unknown> & {
      constants: Record<string, number>;
    },
    fsp: builtins['fs/promises'] as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >,
    warnings,
    setCwd: (next: string) => {
      cwdVal = next;
    },
  };
}

beforeAll(async () => {
  await import('../../src/kernel');
  expect(rpc({ op: 'ready', resources: DEFAULT_RESOURCE_POLICY })).toBe(VERSION);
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
  if (hadSelf)
    Object.defineProperty(globalThis, 'self', {
      value: prevSelf,
      configurable: true,
      writable: true,
    });
  else Reflect.deleteProperty(globalThis, 'self');
});

describe('fs v24 parity regressions', () => {
  it('validates async args synchronously, omits spurious void args, and rejects bad paths/encodings', async () => {
    const { fs, warnings } = attach();
    expect(() => fs.chmod(123, 0o644, () => {})).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE', name: 'TypeError' }),
    );
    let closeErr: unknown;
    try {
      fs.close('bad');
    } catch (err) {
      closeErr = err;
    }
    expect(String(closeErr)).toMatch(/TypeError \[ERR_INVALID_ARG_TYPE\]:/);
    expect(() => fs.openSync(Buffer.from([0x2f, 0xff]), 'r')).toThrowError(
      expect.objectContaining({ code: 'EILSEQ', errno: -84 }),
    );
    fs.writeFileSync('/a', 'hi');
    const fd = fs.openSync('/a', 'r');
    const args = await new Promise<unknown[]>((resolve) => {
      fs.close(fd, (...got: unknown[]) => resolve(got));
    });
    expect(args).toEqual([null]);

    expect(fs.existsSync({})).toBe(false);
    expect(warnings.some((w) => w.code === 'DEP0187')).toBe(true);
    expect(Object.getPrototypeOf(fs.constants)).toBeNull();
    expect(Object.keys(fs.constants)).not.toContain('SEEK_SET');
  });

  it('supports statfs, owner uid 1000, throwIfNoEntry async stat, flush and abort-during-op', async () => {
    const { fs, fsp } = attach();
    const calls: number[] = [];
    const origSync = fs.fsyncSync;
    fs.fsyncSync = (fd: unknown) => {
      calls.push(fd as number);
      return origSync(fd);
    };
    fs.writeFileSync('/flushed', 'abc', { flush: true });
    expect(calls.length).toBe(1);
    expect(() => fs.appendFileSync('/flushed', 'x', { flush: 1 })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );

    const st = fs.statSync('/flushed') as { uid: number; gid: number };
    expect([st.uid, st.gid]).toEqual([1000, 1000]);

    const sfs = fs.statfsSync('/') as Record<string, number>;
    expect(sfs.bsize).toBe(4096);
    expect(sfs.bfree).toBeLessThanOrEqual(sfs.blocks!);
    const bsfs = (await fsp.statfs('/', { bigint: true })) as Record<string, bigint>;
    expect(typeof bsfs.frsize).toBe('bigint');
    await expect(fsp.statfs('/nope')).rejects.toMatchObject({ code: 'ENOENT', syscall: 'statfs' });

    const missing = await new Promise<unknown>((resolve, reject) => {
      fs.stat('/nope', { throwIfNoEntry: false }, (err: unknown, value: unknown) =>
        err ? reject(err) : resolve(value),
      );
    });
    expect(missing).toBeUndefined();

    const ac = new AbortController();
    queueMicrotask(() => ac.abort());
    await expect(
      fsp.writeFile('/aborted', Buffer.from('xyz'), { signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });

    await fsp.writeFile('/iter', {
      async *[Symbol.asyncIterator]() {
        yield 'he';
        yield Buffer.from('llo');
      },
    });
    expect(await fsp.readFile('/iter', 'utf8')).toBe('hello');
  });

  it('handles removed-cwd recursive mkdir, opendir invalid-this/concurrent close and DEP0147/DEP0180', async () => {
    const { fs, fsp, warnings, setCwd } = attach();
    fs.mkdirSync('/gone');
    setCwd('/gone');
    fs.rmdirSync('/gone');
    expect(() => fs.mkdirSync('x', { recursive: true })).toThrowError(
      expect.objectContaining({ code: 'ENOENT', syscall: 'mkdir' }),
    );
    setCwd('/');
    expect(() => fs.rmdirSync('/missing', { recursive: true })).toThrowError(
      expect.objectContaining({ code: 'ENOENT' }),
    );
    expect(warnings.some((w) => w.code === 'DEP0147')).toBe(true);

    fs.writeFileSync('/one', '1');
    const dir = (await fsp.opendir('/')) as {
      read(): Promise<{ name: string } | null>;
      readSync(): unknown;
      close(): Promise<void>;
      constructor: { prototype: { path: string } };
    };
    expect(() => dir.constructor.prototype.path).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_THIS' }),
    );
    const p = dir.read();
    expect(() => dir.readSync()).toThrowError(
      expect.objectContaining({ code: 'ERR_DIR_CONCURRENT_OPERATION' }),
    );
    const cp = dir.close();
    expect((await p)?.name).toBe('one');
    await cp;
    await expect(dir.read()).rejects.toMatchObject({ code: 'ERR_DIR_CLOSED' });

    const bare = (fs.Stats as unknown as (...a: number[]) => unknown)(0, 0o100644);
    expect(bare).toBeInstanceOf(fs.Stats as unknown as new () => object);
    expect(warnings.some((w) => w.code === 'DEP0180')).toBe(true);
  });

  it('decodes past Object.prototype setters and does not poison on pre-post stack overflow', () => {
    const proto = Object.prototype as Record<string, unknown>;
    Object.defineProperty(proto, 'pollutedKey', {
      configurable: true,
      set() {
        throw new Error('setter hit');
      },
      get() {
        return undefined;
      },
    });
    try {
      const encoded = encode(
        Object.defineProperty({}, 'pollutedKey', { value: 42, enumerable: true }),
      );
      expect(decode(encoded)).toEqual({ pollutedKey: 42 });
    } finally {
      delete proto.pollutedKey;
    }

    const shared = new SharedArrayBuffer(HEADER_BYTES + CAPACITY);
    let fail = true;
    const port = {
      postMessage() {
        if (fail)
          throw new RangeError(
            "Failed to execute 'postMessage': Maximum call stack size exceeded.",
          );
      },
    } as unknown as MessagePort;
    const sys = new Syscalls(port, shared, 50, CAPACITY);
    expect(() => sys.call('fs.constants', [])).toThrowError(/^Maximum call stack size exceeded$/);
    fail = false;
    // Not poisoned: next call times out (no responder) rather than failing as poisoned.
    expect(() => sys.call('fs.constants', [])).toThrowError(
      expect.objectContaining({ code: 'ETIMEDOUT' }),
    );
  });
});
