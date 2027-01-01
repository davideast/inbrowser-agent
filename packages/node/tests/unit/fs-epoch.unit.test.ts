import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseExecArgv } from '../../src/exec-argv';
import { createFs } from '../../src/fs';
import { createLoader } from '../../src/loader';
import { CAPACITY, HEADER_BYTES, Syscalls, VERSION, record } from '../../src/protocol';
import { DEFAULT_RESOURCE_POLICY, installResourcePolicy } from '../../src/resource-policy';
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

let nextPid = 500;
function attachProc(withFsEpoch = true) {
  const pid = nextPid++;
  const shared = new SharedArrayBuffer(HEADER_BYTES + CAPACITY);
  const fsEpoch = withFsEpoch ? new SharedArrayBuffer(8) : undefined;
  const fsEpochView = fsEpoch ? new BigUint64Array(fsEpoch) : undefined;
  const mc = new MessageChannel();
  activePorts.push(mc.port1, mc.port2);
  Object.defineProperty(mc.port1, 'postMessage', {
    value: () => {},
    configurable: true,
  });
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
    ...(fsEpoch ? { fsEpoch } : {}),
  });
  activePids.push(pid);
  const stubPort = {
    postMessage: (data: unknown) => {
      const fn = mc.port1.onmessage as unknown as Handler | null;
      fn?.({ data });
    },
  } as unknown as MessagePort;
  const sys = new Syscalls(stubPort, shared, 500, CAPACITY);
  return {
    pid,
    sys,
    fsEpoch,
    fsEpochView,
    readEpoch: () => (fsEpochView ? Atomics.load(fsEpochView, 0) : 0n),
    detach: () => {
      const idx = activePids.indexOf(pid);
      if (idx >= 0) activePids.splice(idx, 1);
      rpc({ op: 'remove', pid });
    },
  };
}

interface SnapshotNode {
  path: string;
  type: 'dir' | 'file' | 'symlink';
  ino: number;
  mode: number;
  target: string;
  size: number;
  contentHex: string;
  mtimeMs: number;
}

function captureFullVolume(): SnapshotNode[] {
  const out: SnapshotNode[] = [];
  const walk = (dir: string) => {
    const st = kfs('lstatSync', dir) as {
      ino: number;
      mode: number;
      size: number;
      mtimeMs: number;
    };
    const prevMode = st.mode & 0o7777;
    out.push({
      path: dir,
      type: 'dir',
      ino: st.ino,
      mode: prevMode,
      target: '',
      size: 0,
      contentHex: '',
      mtimeMs: st.mtimeMs,
    });
    let names: string[];
    try {
      names = (kfs('readdirSync', dir) as string[]).slice().sort();
    } catch {
      return;
    }
    for (const name of names) {
      const child = dir === '/' ? `/${name}` : `${dir}/${name}`;
      const cst = kfs('lstatSync', child) as {
        ino: number;
        mode: number;
        size: number;
        mtimeMs: number;
      };
      const kind = cst.mode & 0o170000;
      if (kind === 0o040000) {
        walk(child);
      } else if (kind === 0o120000) {
        const target = String(kfs('readlinkSync', child));
        out.push({
          path: child,
          type: 'symlink',
          ino: cst.ino,
          mode: cst.mode & 0o7777,
          target,
          size: cst.size,
          contentHex: '',
          mtimeMs: cst.mtimeMs,
        });
      } else {
        let hex = '';
        try {
          const bytes = kfs('readFileSync', child) as Uint8Array;
          hex = Buffer.from(bytes).toString('hex');
        } catch {
          hex = '<unreadable>';
        }
        out.push({
          path: child,
          type: 'file',
          ino: cst.ino,
          mode: cst.mode & 0o7777,
          target: '',
          size: cst.size,
          contentHex: hex,
          mtimeMs: cst.mtimeMs,
        });
      }
    }
  };
  walk('/');
  return out;
}

function fullFingerprint(nodes: SnapshotNode[]): string {
  return JSON.stringify(
    nodes.map((n) => [n.path, n.type, n.ino, n.mode, n.target, n.size, n.contentHex, n.mtimeMs]),
  );
}

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

beforeAll(async () => {
  await import('../../src/kernel');
  installResourcePolicy(DEFAULT_RESOURCE_POLICY);
  expect(rpc({ op: 'ready', resources: DEFAULT_RESOURCE_POLICY })).toBe(VERSION);
});

beforeEach(() => {
  while (activePids.length > 0) {
    const pid = activePids.pop()!;
    try {
      rpc({ op: 'remove', pid });
    } catch {
      // Ignore already-removed pid.
    }
  }
  rpc({
    op: 'restore',
    snapshot: { version: 1, entries: [{ path: '/', type: 'directory', mode: 0o777 }] },
  });
});

afterAll(() => {
  while (activePids.length > 0) {
    const pid = activePids.pop()!;
    try {
      rpc({ op: 'remove', pid });
    } catch {
      // Ignore.
    }
  }
  for (const p of activePorts) p.close();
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

describe('kernel per-process fsEpoch property and isolation tests', () => {
  it('increments fsEpoch on every volume delta across multiple seeds, fd churn, all mutating ops, and restore', () => {
    const p1 = attachProc(true);
    const p2 = attachProc(true);

    const dirs = ['/a', '/b', '/a/sub', '/b/sub'];
    const files = ['/a/f1', '/a/f2', '/b/f1', '/a/sub/f3', '/b/sub/f4'];
    const links = ['/a/link1', '/b/link2'];
    const allPaths = [...dirs, ...files, ...links];

    let mutationsObserved = 0;
    let fdWritesObserved = 0;
    let fdChurnCount = 0;

    for (const seed of [0x244beef, 0x9e3779b9, 0x1337c0de]) {
      const openFds: number[] = [];
      const rand = makePrng(seed);
      const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

      for (let step = 0; step < 320; step++) {
        const snapBefore = captureFullVolume();
        const fullBefore = fullFingerprint(snapBefore);
        const epochBefore1 = p1.readEpoch();
        const epochBefore2 = p2.readEpoch();
        expect(epochBefore1).toBe(epochBefore2);

        const op = Math.floor(rand() * 21);
        try {
          switch (op) {
            case 0:
              p1.sys.call('fs.mkdirSync', [pick(dirs), { recursive: rand() < 0.7 }]);
              break;
            case 1:
              p1.sys.call('fs.writeFileSync', [
                pick(files),
                `step-${seed}-${step}-${Math.floor(rand() * 100)}`,
              ]);
              break;
            case 2:
              p1.sys.call('fs.appendFileSync', [pick(files), `app-${step}`]);
              break;
            case 3:
              p1.sys.call('fs.unlinkSync', [pick([...files, ...links])]);
              break;
            case 4:
              p1.sys.call('fs.rmdirSync', [pick(dirs)]);
              break;
            case 5:
              p1.sys.call('fs.rmSync', [
                pick(allPaths),
                { recursive: rand() < 0.5, force: rand() < 0.3 },
              ]);
              break;
            case 6:
              p1.sys.call('fs.renameSync', [pick(allPaths), pick(allPaths)]);
              break;
            case 7:
              p1.sys.call('fs.symlinkSync', [pick(files), pick(links)]);
              break;
            case 8:
              p1.sys.call('fs.linkSync', [pick(files), pick(files)]);
              break;
            case 9:
              p1.sys.call('fs.copyFileSync', [pick(files), pick(files)]);
              break;
            case 10:
              // Keep owner read+exec so snapshot can inspect, while varying write/group/other bits.
              p1.sys.call('fs.chmodSync', [
                pick([...files, ...dirs]),
                pick([0o755, 0o744, 0o700, 0o555]),
              ]);
              break;
            case 11:
              p1.sys.call('fs.utimesSync', [pick(files), 1000 + step, 2000 + step]);
              break;
            case 12:
              p1.sys.call('fs.lutimesSync', [pick([...files, ...links]), 1500 + step, 2500 + step]);
              break;
            case 13: {
              // Churn descriptors: when at cap, replace an existing open fd so writes
              // continuously target freshly opened, renamed, and unlinked descriptors.
              if (openFds.length >= 4) {
                const idx = Math.floor(rand() * openFds.length);
                const oldFd = openFds.splice(idx, 1)[0]!;
                try {
                  p1.sys.call('fs.closeSync', [oldFd]);
                } catch {
                  // Ignore.
                }
                fdChurnCount++;
              }
              const flags = rand() < 0.5 ? 2 | 64 : 2 | 512;
              const fd = p1.sys.call('fs.openSync', [pick(files), flags, 0o644]) as number;
              openFds.push(fd);
              break;
            }
            case 14: {
              if (openFds.length > 0) {
                const fd = pick(openFds);
                const bytes = new TextEncoder().encode(`fd-${seed}-${step}`);
                p1.sys.call('fs.writeSync', [fd, bytes, 0, bytes.byteLength, 0]);
                fdWritesObserved++;
              }
              break;
            }
            case 15: {
              if (openFds.length > 0) {
                const fd = pick(openFds);
                p1.sys.call('fs.ftruncateSync', [fd, Math.floor(rand() * 12)]);
              }
              break;
            }
            case 16: {
              if (openFds.length > 0) {
                const fd = pick(openFds);
                p1.sys.call('fs.fchmodSync', [fd, pick([0o644, 0o755, 0o600])]);
              }
              break;
            }
            case 17: {
              if (openFds.length > 0) {
                const fd = pick(openFds);
                p1.sys.call('fs.futimesSync', [fd, 3000 + step, 4000 + step]);
              }
              break;
            }
            case 18: {
              if (rand() < 0.7) {
                rpc({
                  op: 'mount',
                  files: { [pick(files)]: new TextEncoder().encode(`mnt-${step}`) },
                });
              } else {
                rpc({
                  op: 'mount',
                  files: {
                    [pick(files)]: new TextEncoder().encode(`ok-${step}`),
                    '../bad': new TextEncoder().encode('fail'),
                  },
                });
              }
              break;
            }
            case 19: {
              if (rand() < 0.5) {
                kfs('writeFileSync', pick(files), `host-${step}`);
              } else if (rand() < 0.7) {
                rpc({
                  op: 'installCommit',
                  cwd: '/',
                  files: { '/node_modules/p/index.js': new TextEncoder().encode(`pkg-${step}`) },
                  executables: [],
                  links: [],
                });
              } else {
                rpc({
                  op: 'installCommit',
                  cwd: '/nonexistent-cwd',
                  files: {},
                  executables: [],
                  links: [],
                });
              }
              break;
            }
            case 20: {
              if (openFds.length > 0) {
                const idx = Math.floor(rand() * openFds.length);
                const fd = openFds.splice(idx, 1)[0]!;
                p1.sys.call('fs.closeSync', [fd]);
                fdChurnCount++;
              }
              break;
            }
          }
        } catch {
          // Expected on failing ops (ENOENT/EEXIST/EISDIR/invalid mount, etc.).
        }

        const snapAfter = captureFullVolume();
        const fullAfter = fullFingerprint(snapAfter);
        const epochAfter1 = p1.readEpoch();
        const epochAfter2 = p2.readEpoch();

        expect(epochAfter1).toBe(epochAfter2);

        if (fullAfter !== fullBefore) {
          mutationsObserved++;
          expect(epochAfter1).toBeGreaterThan(epochBefore1);
        }
      }

      for (const fd of openFds) {
        try {
          p1.sys.call('fs.closeSync', [fd]);
        } catch {
          // Ignore.
        }
      }
    }

    expect(mutationsObserved).toBeGreaterThan(150);
    expect(fdWritesObserved).toBeGreaterThan(20);
    expect(fdChurnCount).toBeGreaterThan(10);

    // Explicitly verify open-then-unlink and open-then-rename writes via fd.
    kfs('mkdirSync', '/fdtest', { recursive: true });
    kfs('writeFileSync', '/fdtest/orig.txt', 'hello');
    const fd = p1.sys.call('fs.openSync', ['/fdtest/orig.txt', 2, 0o644]) as number;
    p1.sys.call('fs.renameSync', ['/fdtest/orig.txt', '/fdtest/moved.txt']);
    const beforeRenamedWrite = p1.readEpoch();
    const payload = new TextEncoder().encode('world');
    p1.sys.call('fs.writeSync', [fd, payload, 0, payload.byteLength, 0]);
    expect(p1.readEpoch()).toBeGreaterThan(beforeRenamedWrite);
    p1.sys.call('fs.unlinkSync', ['/fdtest/moved.txt']);
    const beforeUnlinkedWrite = p1.readEpoch();
    p1.sys.call('fs.writeSync', [fd, payload, 0, payload.byteLength, 0]);
    expect(p1.readEpoch()).toBeGreaterThan(beforeUnlinkedWrite);
    p1.sys.call('fs.closeSync', [fd]);

    // Verify restore bumps the epoch and a newly attached process starts from the updated epoch.
    const preRestoreEpoch = p1.readEpoch();
    p1.detach();
    p2.detach();
    rpc({
      op: 'restore',
      snapshot: {
        version: 1,
        entries: [
          { path: '/', type: 'directory', mode: 0o777 },
          {
            path: '/restored.txt',
            type: 'file',
            mode: 0o644,
            data: new TextEncoder().encode('restored'),
          },
        ],
      },
    });
    const p3 = attachProc(true);
    expect(p3.readEpoch()).toBeGreaterThan(preRestoreEpoch);
    // Detached processes must not have been mutated by restore.
    expect(p1.readEpoch()).toBe(preRestoreEpoch);
    expect(p2.readEpoch()).toBe(preRestoreEpoch);
  });

  it('isolates per-process epoch buffers so one guest rewinding its buffer cannot mislead another', () => {
    const p1 = attachProc(true);
    const p2 = attachProc(true);
    kfs('writeFileSync', '/iso.txt', 'v1');
    const canonical = p2.readEpoch();
    expect(p1.readEpoch()).toBe(canonical);

    // Malicious guest in p1 rewinds its own SAB.
    Atomics.store(p1.fsEpochView!, 0, 1n);
    // p2 is completely unaffected.
    expect(p2.readEpoch()).toBe(canonical);

    // Next kernel mutation overwrites p1 back to the canonical epoch.
    kfs('writeFileSync', '/iso2.txt', 'v2');
    expect(p2.readEpoch()).toBeGreaterThan(canonical);
    expect(p1.readEpoch()).toBe(p2.readEpoch());
  });
});

describe('loader epoch ordering, in-flight race, mock safety, and blocking call counts', () => {
  it('does not cache stale results when the epoch moves during an in-flight lookup', () => {
    let epoch = 1n;
    let existsNow = false;
    let statCalls = 0;
    let realpathCalls = 0;
    let readFileCalls = 0;
    let raceStat = true;
    let raceRealpath = true;
    let raceRead = true;
    let manifestBody = JSON.stringify({ name: 'demo', main: './old.cjs' });
    let realTarget = '/app/v1/index.cjs';

    const fakeFs = {
      statSync: (p: string) => {
        statCalls++;
        if (p === '/app/race.cjs' && raceStat) {
          raceStat = false;
          // Simulate concurrent write from another process landing AFTER kernel ran statSync
          // (so statSync returns ENOENT, while epoch bumps before statSync returns to loader).
          existsNow = true;
          epoch++;
          const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          throw err;
        }
        if (p === '/app/race.cjs' && !existsNow) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        if (
          p === '/app/race.cjs' ||
          p === '/app/pkg/package.json' ||
          p === '/app/pkg/old.cjs' ||
          p === '/app/pkg/new.cjs'
        ) {
          return { isFile: () => true, isDirectory: () => false };
        }
        if (p === '/' || p === '/app' || p === '/app/pkg' || p === '/app/v1' || p === '/app/v2') {
          return { isFile: () => false, isDirectory: () => true };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      realpathSync: (p: string) => {
        realpathCalls++;
        if (p === '/app/race.cjs' && raceRealpath) {
          raceRealpath = false;
          const stale = realTarget;
          realTarget = '/app/v2/index.cjs';
          epoch++;
          return stale;
        }
        if (p === '/app/race.cjs') return realTarget;
        return p;
      },
      readFileSync: (p: string) => {
        readFileCalls++;
        if (p === '/app/pkg/package.json' && raceRead) {
          raceRead = false;
          const stale = manifestBody;
          manifestBody = JSON.stringify({ name: 'demo', main: './new.cjs' });
          epoch++;
          return stale;
        }
        if (p === '/app/pkg/package.json') return manifestBody;
        return 'module.exports = 1;';
      },
    } as unknown as ReturnType<typeof createFs>;

    const builtins: Record<string, unknown> = { fs: fakeFs };
    createLoader(
      fakeFs,
      builtins,
      {},
      {
        base: 'https://example.test/__modules__/',
        cwd: () => '/app',
        getFsVersion: () => epoch,
        publish: async () => {},
        retain: () => () => {},
      },
      parseExecArgv([]),
    );
    const mod = builtins.module as {
      _resolveFilename: (id: string, parent?: { filename?: string }) => string;
    };

    // 1. In-flight statSync ENOENT race: first attempt fails, second attempt must NOT hit stale ENOENT cache.
    expect(() => mod._resolveFilename('/app/race.cjs')).toThrow();
    const statCallsAfterFirst = statCalls;
    // Second call sees file exist; realpathSync races once (returns v1 while bumping epoch to v2).
    expect(mod._resolveFilename('/app/race.cjs')).toBe('/app/v1/index.cjs');
    expect(statCalls).toBeGreaterThan(statCallsAfterFirst);
    // Third call must NOT return stale v1 from realpathCache -- must see v2!
    const rpBefore = realpathCalls;
    expect(mod._resolveFilename('/app/race.cjs')).toBe('/app/v2/index.cjs');
    expect(realpathCalls).toBe(rpBefore + 1);
    // Fourth call with no epoch move hits both caches with 0 syscalls!
    const st4 = statCalls;
    const rp4 = realpathCalls;
    expect(mod._resolveFilename('/app/race.cjs')).toBe('/app/v2/index.cjs');
    expect(statCalls).toBe(st4);
    expect(realpathCalls).toBe(rp4);

    // 2. In-flight package.json read race: first call returns old.cjs while epoch moves;
    // second call must NOT hit stale manifestCache and must resolve new.cjs!
    expect(mod._resolveFilename('/app/pkg')).toBe('/app/pkg/old.cjs');
    const rfBefore = readFileCalls;
    expect(mod._resolveFilename('/app/pkg')).toBe('/app/pkg/new.cjs');
    expect(readFileCalls).toBe(rfBefore + 1);
  });

  it('keeps blocking call counts bounded for a fixed set of imports and zero on repeats', () => {
    const proc = attachProc(true);
    kfs('mkdirSync', '/app/node_modules/alpha/dist', { recursive: true });
    kfs('mkdirSync', '/app/node_modules/beta/dist', { recursive: true });
    kfs('mkdirSync', '/app/src', { recursive: true });
    kfs('writeFileSync', '/app/package.json', JSON.stringify({ name: 'app', version: '1.0.0' }));
    kfs(
      'writeFileSync',
      '/app/node_modules/alpha/package.json',
      JSON.stringify({
        name: 'alpha',
        exports: { '.': './dist/index.cjs', './util': './dist/util.cjs' },
      }),
    );
    kfs('writeFileSync', '/app/node_modules/alpha/dist/index.cjs', 'module.exports = "alpha";');
    kfs('writeFileSync', '/app/node_modules/alpha/dist/util.cjs', 'module.exports = "util";');
    kfs(
      'writeFileSync',
      '/app/node_modules/beta/package.json',
      JSON.stringify({ name: 'beta', main: './dist/main.cjs' }),
    );
    kfs('writeFileSync', '/app/node_modules/beta/dist/main.cjs', 'module.exports = "beta";');
    kfs('writeFileSync', '/app/src/entry.cjs', 'module.exports = 1;');

    const counts = { stat: 0, realpath: 0, readFile: 0, total: 0 };
    const rawCall = proc.sys.call.bind(proc.sys);
    proc.sys.call = (op: string, args: unknown[] = []) => {
      counts.total++;
      if (op === 'fs.statSync') counts.stat++;
      else if (op === 'fs.realpathSync') counts.realpath++;
      else if (op === 'fs.readFileSync') counts.readFile++;
      return rawCall(op, args);
    };

    const fs = createFs(proc.sys, () => '/app');
    const builtins: Record<string, unknown> = { fs };
    const loader = createLoader(
      fs,
      builtins,
      {},
      {
        base: 'https://example.test/__modules__/',
        cwd: () => '/app',
        getFsVersion: proc.readEpoch,
        publish: async () => {},
        retain: () => () => {},
      },
      parseExecArgv([]),
    );
    const mod = builtins.module as {
      _resolveFilename: (id: string, parent?: { filename?: string }) => string;
    };
    const parent = { filename: '/app/src/entry.cjs' };

    const resolveFixedSet = () => {
      expect(mod._resolveFilename('alpha', parent)).toBe('/app/node_modules/alpha/dist/index.cjs');
      expect(mod._resolveFilename('alpha/util', parent)).toBe(
        '/app/node_modules/alpha/dist/util.cjs',
      );
      expect(mod._resolveFilename('beta', parent)).toBe('/app/node_modules/beta/dist/main.cjs');
    };

    resolveFixedSet();
    const firstPass = { ...counts };
    expect(firstPass.stat).toBeLessThanOrEqual(20);
    expect(firstPass.realpath).toBeLessThanOrEqual(3);
    expect(firstPass.readFile).toBeLessThanOrEqual(3);

    // Repeating the fixed set 5 times with no fs changes makes ZERO blocking calls.
    for (let i = 0; i < 5; i++) resolveFixedSet();
    expect(counts).toEqual(firstPass);

    // Module mocks registered after a cached relative require must not be bypassed.
    kfs('writeFileSync', '/app/src/target.cjs', 'module.exports = "real";');
    kfs('writeFileSync', '/app/src/caller.cjs', 'module.exports = () => require("./target.cjs");');
    const callTarget = loader.load('/app/src/caller.cjs') as () => string;
    expect(callTarget()).toBe('real');
    const unmock = loader.moduleMocks.install(['file:///app/src/target.cjs'], {
      cache: false,
      loadCjs: () => 'mocked',
      getEsm: () => ({
        identity: 'file:///app/src/target.cjs',
        keys: ['default'],
        cjsLike: true,
        load: () => ({ default: 'mocked' }),
      }),
    });
    expect(callTarget()).toBe('mocked');
    unmock();
    expect(callTarget()).toBe('real');
  });

  it('treats an unwritten 0n epoch as uninitialized and does not cache relative resolution across an in-flight change', () => {
    // 1. Stale kernel / unwritten 0n epoch: a file created after a failed lookup must be found.
    let created = false;
    const staleFs = {
      statSync: (p: string) => {
        if (p === '/' || p === '/app') return { isFile: () => false, isDirectory: () => true };
        if (p === '/app/late.cjs' && created) {
          return { isFile: () => true, isDirectory: () => false };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      realpathSync: (p: string) => p,
      readFileSync: () => 'module.exports = "late-ok";',
    } as unknown as ReturnType<typeof createFs>;
    const staleBuiltins: Record<string, unknown> = { fs: staleFs };
    createLoader(
      staleFs,
      staleBuiltins,
      {},
      {
        base: 'https://example.test/__modules__/',
        cwd: () => '/app',
        getFsVersion: () => 0n,
        publish: async () => {},
        retain: () => () => {},
      },
      parseExecArgv([]),
    );
    const staleMod = staleBuiltins.module as { _resolveFilename: (id: string) => string };
    expect(() => staleMod._resolveFilename('/app/late.cjs')).toThrow();
    created = true;
    expect(staleMod._resolveFilename('/app/late.cjs')).toBe('/app/late.cjs');

    // 2. Relative resolution cache must not store a stale path under a later epoch when
    // the volume changes during Module._resolveFilename (kills resync-before-store mutation).
    let epoch = 1n;
    let useNewTarget = false;
    let injectedRace = false;
    const relFs = {
      statSync: (p: string) => {
        if (p === '/' || p === '/app') return { isFile: () => false, isDirectory: () => true };
        if (p === '/app/caller.cjs') return { isFile: () => true, isDirectory: () => false };
        if (p === '/app/rel.js' && !useNewTarget) {
          return { isFile: () => true, isDirectory: () => false };
        }
        if (p === '/app/rel.json' && useNewTarget) {
          return { isFile: () => true, isDirectory: () => false };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      realpathSync: (p: string) => {
        if (p === '/app/rel.js' && !injectedRace) {
          injectedRace = true;
          // Volume swaps ./rel.js -> ./rel.json while resolving ./rel.
          useNewTarget = true;
          epoch++;
        }
        return p;
      },
      readFileSync: (p: string) => {
        if (p === '/app/caller.cjs') return 'module.exports = () => require("./rel");';
        if (p === '/app/rel.js') return 'module.exports = "old-js";';
        if (p === '/app/rel.json') return '{"v":"new-json"}';
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    } as unknown as ReturnType<typeof createFs>;
    const relBuiltins: Record<string, unknown> = { fs: relFs };
    const relLoader = createLoader(
      relFs,
      relBuiltins,
      {},
      {
        base: 'https://example.test/__modules__/',
        cwd: () => '/app',
        getFsVersion: () => epoch,
        publish: async () => {},
        retain: () => () => {},
      },
      parseExecArgv([]),
    );
    const callRel = relLoader.load('/app/caller.cjs') as () => unknown;
    expect(callRel()).toBe('old-js');
    // Second call must NOT hit a stale relativeResolveCache entry stored under epoch=2.
    expect(callRel()).toEqual({ v: 'new-json' });
  });
});

describe('WASI validateDir epoch caching and security invariants', () => {
  it('skips lstat walks when structEpoch is unchanged and rejects immediately on rename/remove/symlink', () => {
    const proc = attachProc(true);
    kfs('mkdirSync', '/sandbox/nested/deep', { recursive: true });
    kfs('writeFileSync', '/sandbox/nested/deep/hello.txt', 'hi');

    let lstatCalls = 0;
    const rawCall = proc.sys.call.bind(proc.sys);
    proc.sys.call = (op: string, args: unknown[] = []) => {
      if (op === 'fs.lstatSync') lstatCalls++;
      return rawCall(op, args);
    };
    const fs = createFs(proc.sys, () => '/');
    const WASI = createWasiClass({
      fs,
      sys: proc.sys,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: ((code: number) => {
        throw new Error(`exit ${code}`);
      }) as (code: number) => never,
      getFsEpoch: proc.readEpoch,
    });
    const wasi = new WASI({
      version: 'preview1',
      preopens: { '/sandbox': '/sandbox' },
      returnOnExit: true,
    });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const imp = wasi.wasiImport as Record<string, (...a: number[]) => number>;
    // Bind memory through start/initialize-like instance export.
    wasi.initialize({ exports: { memory } } as unknown as WebAssembly.Instance);
    const bytes = new Uint8Array(memory.buffer);
    const writeStr = (ptr: number, s: string) => {
      const enc = new TextEncoder().encode(s);
      bytes.set(enc, ptr);
      return enc.byteLength;
    };

    // Open /sandbox/nested/deep as a directory fd via path_open on preopen fd 3.
    const subLen = writeStr(64, 'nested/deep');
    expect(
      imp.path_open!(
        3,
        0,
        64,
        subLen,
        2 /* OFLAGS_DIRECTORY */,
        (1n << 21n) as unknown as number,
        0n as unknown as number,
        0,
        256,
      ),
    ).toBe(0);
    const dirFd = new DataView(memory.buffer).getUint32(256, true);
    expect(dirFd).toBeGreaterThan(3);

    // First fd_filestat_get validates /, /sandbox, /sandbox/nested, /sandbox/nested/deep + final lstat.
    lstatCalls = 0;
    expect(imp.fd_filestat_get!(dirFd, 512)).toBe(0);
    const firstCalls = lstatCalls;
    expect(firstCalls).toBeGreaterThanOrEqual(4);

    // Subsequent 10 fd_filestat_get calls skip validateDir (only 1 lstat for the target itself each).
    lstatCalls = 0;
    for (let i = 0; i < 10; i++) {
      expect(imp.fd_filestat_get!(dirFd, 512)).toBe(0);
    }
    expect(lstatCalls).toBe(10);

    // Replace /sandbox/nested with a symlink from outside WASI: epoch bumps ->
    // next fd_filestat_get re-walks and rejects with ENOTCAPABLE (76) or ENOENT (44)!
    kfs('renameSync', '/sandbox/nested', '/sandbox/nested_moved');
    kfs('symlinkSync', '/sandbox/nested_moved', '/sandbox/nested');
    const errno = imp.fd_filestat_get!(dirFd, 512);
    expect(errno).not.toBe(0);
  });

  it('caches intermediate path components for deep-folder WASI stats and invalidates on chmod or symlink swap', () => {
    const proc = attachProc(true);
    const deepDir = '/ws/a/b/c/d/e';
    kfs('mkdirSync', deepDir, { recursive: true });
    for (let i = 0; i < 20; i++) {
      kfs('writeFileSync', `${deepDir}/file-${i}.txt`, `payload-${i}`);
    }

    let lstatCalls = 0;
    const rawCall = proc.sys.call.bind(proc.sys);
    proc.sys.call = (op: string, args: unknown[] = []) => {
      if (op === 'fs.lstatSync') lstatCalls++;
      return rawCall(op, args);
    };
    const fs = createFs(proc.sys, () => '/');
    const WASI = createWasiClass({
      fs,
      sys: proc.sys,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: ((code: number) => {
        throw new Error(`exit ${code}`);
      }) as (code: number) => never,
      getFsEpoch: proc.readEpoch,
    });
    const wasi = new WASI({
      version: 'preview1',
      preopens: { '/ws': '/ws' },
      returnOnExit: true,
    });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const imp = wasi.wasiImport as Record<string, (...a: number[]) => number>;
    wasi.initialize({ exports: { memory } } as unknown as WebAssembly.Instance);
    const bytes = new Uint8Array(memory.buffer);
    const writeStr = (ptr: number, s: string) => {
      const enc = new TextEncoder().encode(s);
      bytes.set(enc, ptr);
      return enc.byteLength;
    };

    // Stat 20 files in /ws/a/b/c/d/e (5 intermediate dirs + 1 final file + 2 validateDir lstats).
    // Without caching this would be 20 * (2 + 6) = 160 lstatSync calls.
    // With validateDir + intermediate component caching: 2 (validateDir) + 5 (intermediate dirs) + 20 (finals) = 27!
    lstatCalls = 0;
    for (let i = 0; i < 20; i++) {
      const len = writeStr(64, `a/b/c/d/e/file-${i}.txt`);
      expect(imp.path_filestat_get!(3, 0, 64, len, 512)).toBe(0);
    }
    expect(lstatCalls).toBe(27);

    // Writing to an existing file bumps the epoch and updates the reported size immediately.
    kfs('writeFileSync', `${deepDir}/file-0.txt`, 'much-longer-updated-payload');
    const f0Len = writeStr(64, 'a/b/c/d/e/file-0.txt');
    expect(imp.path_filestat_get!(3, 0, 64, f0Len, 512)).toBe(0);
    const newSize = new DataView(memory.buffer).getBigUint64(512 + 32, true);
    expect(newSize).toBe(BigInt('much-longer-updated-payload'.length));

    // Removing search permission on an intermediate dir bumps the epoch -> EACCES (2).
    kfs('chmodSync', '/ws/a/b/c', 0o600);
    expect(imp.path_filestat_get!(3, 0, 64, f0Len, 512)).toBe(2);
    kfs('chmodSync', '/ws/a/b/c', 0o755);
    expect(imp.path_filestat_get!(3, 0, 64, f0Len, 512)).toBe(0);

    // Swapping an intermediate dir for an escaping symlink bumps the epoch -> ENOTCAPABLE (76).
    kfs('mkdirSync', '/outside', { recursive: true });
    kfs('writeFileSync', '/outside/secret.txt', 'nope');
    kfs('renameSync', '/ws/a/b/c/d', '/ws/a/b/c/d_orig');
    kfs('symlinkSync', '/outside', '/ws/a/b/c/d');
    const secLen = writeStr(64, 'a/b/c/d/secret.txt');
    expect(imp.path_filestat_get!(3, 0, 64, secLen, 512)).toBe(76);
  });

  it('kills WASI safety mutations: mid-walk swaps, cached non-exec dir, cached absolute symlink, and cached symlink hop limit', () => {
    const proc = attachProc(true);
    kfs('mkdirSync', '/jail/nested/deep', { recursive: true });
    kfs('mkdirSync', '/jail/noexec/sub', { recursive: true });
    kfs('writeFileSync', '/jail/noexec/sub/f.txt', 'ok');
    kfs('chmodSync', '/jail/noexec', 0o600);
    kfs('mkdirSync', '/outside', { recursive: true });
    kfs('writeFileSync', '/outside/secret.txt', 'nope');
    kfs('symlinkSync', '/outside', '/jail/abs');
    // 33-hop symlink chain (> MAX_SYMLINK_HOPS = 32) ending at a real file.
    kfs('mkdirSync', '/jail/chain', { recursive: true });
    kfs('writeFileSync', '/jail/chain/target.txt', 'ok');
    for (let i = 0; i < 33; i++) {
      const next = i === 32 ? 'target.txt' : `s${i + 1}`;
      kfs('symlinkSync', next, `/jail/chain/s${i}`);
    }

    let midWalkAction: ((p: string) => void) | undefined;
    const rawFs = createFs(proc.sys, () => '/');
    const wrappedFs = {
      ...rawFs,
      lstatSync: ((p: unknown, ...rest: unknown[]) => {
        const res = Reflect.apply(rawFs.lstatSync, rawFs, [p, ...rest]);
        if (typeof p === 'string' && midWalkAction) midWalkAction(p);
        return res;
      }) as typeof rawFs.lstatSync,
    };

    const WASI = createWasiClass({
      fs: wrappedFs,
      sys: proc.sys,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: ((code: number) => {
        throw new Error(`exit ${code}`);
      }) as (code: number) => never,
      getFsEpoch: proc.readEpoch,
    });
    const wasi = new WASI({
      version: 'preview1',
      preopens: { '/jail': '/jail' },
      returnOnExit: true,
    });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const imp = wasi.wasiImport as Record<string, (...a: number[]) => number>;
    wasi.initialize({ exports: { memory } } as unknown as WebAssembly.Instance);
    const bytes = new Uint8Array(memory.buffer);
    const writeStr = (ptr: number, s: string) => {
      const enc = new TextEncoder().encode(s);
      bytes.set(enc, ptr);
      return enc.byteLength;
    };

    // 1. Cached non-exec directory must still enforce EACCES (2) on the second lookup
    // (using `noexec/.` so dotLast() would otherwise succeed on lstat('/jail/noexec')).
    const noexecLen = writeStr(64, 'noexec/.');
    expect(imp.path_filestat_get!(3, 0, 64, noexecLen, 512)).toBe(2);
    expect(imp.path_filestat_get!(3, 0, 64, noexecLen, 512)).toBe(2);

    // 2. Cached absolute symlink in sub-preopen must still enforce ENOTCAPABLE (76) on 2nd lookup.
    const absLen = writeStr(64, 'abs/secret.txt');
    expect(imp.path_filestat_get!(3, 0, 64, absLen, 512)).toBe(76);
    expect(imp.path_filestat_get!(3, 0, 64, absLen, 512)).toBe(76);

    // 3. Cached 33-symlink chain must still enforce MAX_SYMLINK_HOPS -> ELOOP (32) on 2nd lookup.
    const chainLen = writeStr(64, 'chain/s0');
    expect(imp.path_filestat_get!(3, 1 /* LOOKUP_SYMLINK_FOLLOW */, 64, chainLen, 512)).toBe(32);
    expect(imp.path_filestat_get!(3, 1 /* LOOKUP_SYMLINK_FOLLOW */, 64, chainLen, 512)).toBe(32);

    // 4. Mid-walk mutation during validateDir must NOT stamp the post-mutation epoch.
    const deepLen = writeStr(64, 'nested/deep');
    expect(
      imp.path_open!(
        3,
        0,
        64,
        deepLen,
        2 /* OFLAGS_DIRECTORY */,
        (1n << 21n) as unknown as number,
        0n as unknown as number,
        0,
        256,
      ),
    ).toBe(0);
    const dirFd = new DataView(memory.buffer).getUint32(256, true);
    let swappedValidateDir = false;
    midWalkAction = (p: string) => {
      if (!swappedValidateDir && p === '/jail/nested/deep') {
        swappedValidateDir = true;
        // Swap ancestor /jail/nested to a symlink right after validateDir's last lstat.
        kfs('renameSync', '/jail/nested', '/jail/nested_moved');
        kfs('symlinkSync', '/jail/nested_moved', '/jail/nested');
      }
    };
    // First call completes its walk before seeing the swap; MUST NOT stamp the new epoch.
    imp.fd_filestat_get!(dirFd, 512);
    midWalkAction = undefined;
    expect(swappedValidateDir).toBe(true);
    // Next call MUST re-walk and reject with ENOTCAPABLE (76).
    expect(imp.fd_filestat_get!(dirFd, 512)).toBe(76);

    // 5. Mid-walk mutation during resolvePath intermediate lookup must NOT store the
    // stale directory component under the later epoch.
    kfs('mkdirSync', '/jail/swapdir/inner', { recursive: true });
    kfs('writeFileSync', '/jail/swapdir/inner/ok.txt', 'ok');
    let swappedComp = false;
    midWalkAction = (p: string) => {
      if (!swappedComp && p === '/jail/swapdir') {
        swappedComp = true;
        kfs('renameSync', '/jail/swapdir', '/jail/swapdir_orig');
        kfs('symlinkSync', '/outside', '/jail/swapdir');
      }
    };
    const swapLen = writeStr(64, 'swapdir/inner/ok.txt');
    imp.path_filestat_get!(3, 0, 64, swapLen, 512);
    midWalkAction = undefined;
    expect(swappedComp).toBe(true);
    // Next lookup of swapdir/secret.txt MUST see the symlink and reject with ENOTCAPABLE (76).
    const secSwapLen = writeStr(64, 'swapdir/secret.txt');
    expect(imp.path_filestat_get!(3, 0, 64, secSwapLen, 512)).toBe(76);
  });
});

function countErrorsConstructed<T>(fn: () => T): { result: T; count: number } {
  const OrigError = globalThis.Error;
  const OrigTypeError = globalThis.TypeError;
  let count = 0;
  const wrap = <C extends ErrorConstructor | TypeErrorConstructor>(orig: C): C =>
    new Proxy(orig, {
      construct(target, args, newTarget) {
        count++;
        return Reflect.construct(
          target,
          args,
          newTarget === proxyMap.get(orig) ? target : newTarget,
        );
      },
      apply(target, thisArg, args) {
        count++;
        return Reflect.apply(target, thisArg, args);
      },
    });
  const proxyMap = new Map<object, object>();
  const SpyError = wrap(OrigError);
  const SpyTypeError = wrap(OrigTypeError);
  proxyMap.set(OrigError, SpyError);
  proxyMap.set(OrigTypeError, SpyTypeError);
  globalThis.Error = SpyError;
  globalThis.TypeError = SpyTypeError;
  try {
    return { result: fn(), count };
  } finally {
    globalThis.Error = OrigError;
    globalThis.TypeError = OrigTypeError;
  }
}

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('Expected function to throw');
}

describe('ENOENT fast path (kernel, loader, WASI)', () => {
  it('matches Node 24 statSync/lstatSync/existsSync parity and constructs no Error on suppressed misses', async () => {
    const proc = attachProc(true);
    const fs = createFs(proc.sys, () => '/');
    const noEntry = { throwIfNoEntry: false };

    kfs('writeFileSync', '/file', 'hello');
    kfs('symlinkSync', '/file', '/symToFile');
    kfs('symlinkSync', '/does-not-exist', '/dangling');
    kfs('symlinkSync', '/loop', '/loop');
    kfs('mkdirSync', '/locked', { recursive: true });
    kfs('writeFileSync', '/locked/child', 'secret');
    kfs('chmodSync', '/locked', 0o000);

    // Positive control: verify the spy observes kernel-side Error construction directly.
    const rawKernelMiss = countErrorsConstructed(() => {
      const id = nextRpc++;
      replies.length = 0;
      fakeSelf.onmessage!({ data: { id, op: 'fs', method: 'statSync', args: ['/missing'] } });
      return replies[0] as Record<string, unknown>;
    });
    expect(rawKernelMiss.result.ok).toBe(false);
    expect(rawKernelMiss.count).toBe(1);

    const rawLstatEnotdir = countErrorsConstructed(() => {
      const id = nextRpc++;
      replies.length = 0;
      fakeSelf.onmessage!({
        data: { id, op: 'fs', method: 'lstatSync', args: ['/file/child', noEntry] },
      });
      return replies[0] as Record<string, unknown>;
    });
    expect(rawLstatEnotdir.result.ok).toBe(false);
    expect(rawLstatEnotdir.count).toBe(1);

    const expectNoError = <T>(fn: () => T, expected: T) => {
      const { result, count } = countErrorsConstructed(fn);
      expect(result).toBe(expected);
      expect(count).toBe(0);
    };

    // Missing leaf, missing intermediate, empty string, and empty Uint8Array.
    for (const p of [
      '/missing',
      '/no/such/leaf',
      '/dangling/',
      '/dangling/child',
      '',
      new Uint8Array(0),
    ]) {
      expectNoError(() => kfs('statSync', p, noEntry), undefined);
      expectNoError(() => kfs('lstatSync', p, noEntry), undefined);
      expectNoError(() => kfs('existsSync', p), false);
      expectNoError(() => fs.statSync(p, noEntry), undefined);
      expectNoError(() => fs.lstatSync(p, noEntry), undefined);
      expectNoError(() => fs.existsSync(p), false);
    }

    // Dangling symlink itself: statSync -> undefined, lstatSync -> symlink stat, existsSync -> false.
    expectNoError(() => kfs('statSync', '/dangling', noEntry), undefined);
    expectNoError(() => fs.statSync('/dangling', noEntry), undefined);
    expectNoError(() => kfs('existsSync', '/dangling'), false);
    expectNoError(() => fs.existsSync('/dangling'), false);
    const danglingStat = countErrorsConstructed(
      () => kfs('lstatSync', '/dangling', noEntry) as { mode: number },
    );
    expect(danglingStat.count).toBe(0);
    expect(danglingStat.result.mode & 0o170000).toBe(0o120000);

    // ENOTDIR: statSync suppresses (no Error), lstatSync MUST still throw ENOTDIR, existsSync -> false.
    for (const p of ['/file/child', '/file/', '/symToFile/', '/symToFile/child']) {
      expectNoError(() => kfs('statSync', p, noEntry), undefined);
      expectNoError(() => fs.statSync(p, noEntry), undefined);
      expectNoError(() => kfs('existsSync', p), false);
      expectNoError(() => fs.existsSync(p), false);
      expect(catchError(() => kfs('lstatSync', p, noEntry))).toMatchObject({
        code: 'ENOTDIR',
        errno: -20,
        syscall: 'lstat',
        path: p,
      });
      expect(catchError(() => fs.lstatSync(p, noEntry))).toMatchObject({
        code: 'ENOTDIR',
        errno: -20,
        syscall: 'lstat',
        path: p,
      });
    }

    // Symlink loop: statSync throws ELOOP; lstatSync returns symlink stat on /loop, throws on /loop/ and /loop/child.
    expect(catchError(() => kfs('statSync', '/loop', noEntry))).toMatchObject({
      code: 'ELOOP',
      errno: -40,
      syscall: 'stat',
      path: '/loop',
    });
    const loopStat = kfs('lstatSync', '/loop', noEntry) as { mode: number };
    expect(loopStat.mode & 0o170000).toBe(0o120000);
    expectNoError(() => kfs('existsSync', '/loop'), false);
    for (const p of ['/loop/', '/loop/child']) {
      expect(catchError(() => kfs('statSync', p, noEntry))).toMatchObject({
        code: 'ELOOP',
        syscall: 'stat',
        path: p,
      });
      expect(catchError(() => kfs('lstatSync', p, noEntry))).toMatchObject({
        code: 'ELOOP',
        syscall: 'lstat',
        path: p,
      });
      expectNoError(() => kfs('existsSync', p), false);
    }

    // 0o000 directory child: both throw EACCES; existsSync returns false with no Error.
    expect(catchError(() => kfs('statSync', '/locked/child', noEntry))).toMatchObject({
      code: 'EACCES',
      errno: -13,
      syscall: 'stat',
      path: '/locked/child',
    });
    expect(catchError(() => kfs('lstatSync', '/locked/child', noEntry))).toMatchObject({
      code: 'EACCES',
      errno: -13,
      syscall: 'lstat',
      path: '/locked/child',
    });
    expectNoError(() => kfs('existsSync', '/locked/child'), false);

    // Path > MAX_PATH_BYTES (4096): both throw ENAMETOOLONG; existsSync returns false.
    const tooLong = '/' + 'a'.repeat(4096);
    const tooLongBytes = new Uint8Array(4097).fill(0x61);
    for (const p of [tooLong, tooLongBytes]) {
      expect(catchError(() => kfs('statSync', p, noEntry))).toMatchObject({
        code: 'ENAMETOOLONG',
        syscall: 'stat',
      });
      expect(catchError(() => kfs('lstatSync', p, noEntry))).toMatchObject({
        code: 'ENAMETOOLONG',
        syscall: 'lstat',
      });
      expect(kfs('existsSync', p)).toBe(false);
    }

    // Embedded NUL: both throw ERR_INVALID_ARG_VALUE (TypeError); existsSync returns false.
    for (const p of ['/a\0b', new Uint8Array([0x2f, 0x61, 0, 0x62])]) {
      for (const method of ['statSync', 'lstatSync']) {
        const err = catchError(() => kfs(method, p, noEntry));
        expect(err).toBeInstanceOf(TypeError);
        expect(err).toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
      }
      expect(kfs('existsSync', p)).toBe(false);
    }

    // Non-string / non-Uint8Array: both throw TypeError ERR_INVALID_ARG_TYPE; existsSync returns false.
    for (const bad of [123, null, undefined, {}]) {
      for (const method of ['statSync', 'lstatSync']) {
        const err = catchError(() => kfs(method, bad, noEntry));
        expect(err).toBeInstanceOf(TypeError);
        expect(err).toMatchObject({ code: 'ERR_INVALID_ARG_TYPE' });
      }
      expect(kfs('existsSync', bad)).toBe(false);
    }

    // Hits and bigint option parity, plus throwing defaults when throwIfNoEntry is omitted/true.
    expectNoError(() => kfs('existsSync', '/file'), true);
    expectNoError(() => kfs('existsSync', '/symToFile'), true);
    expect(
      (kfs('statSync', '/file', { bigint: true, throwIfNoEntry: false }) as { size: bigint }).size,
    ).toBe(5n);
    expectNoError(
      () => kfs('statSync', '/missing', { bigint: true, throwIfNoEntry: false }),
      undefined,
    );
    expect(catchError(() => kfs('statSync', '/missing'))).toMatchObject({
      code: 'ENOENT',
      errno: -2,
      syscall: 'stat',
      path: '/missing',
      message: "ENOENT: no such file or directory, stat '/missing'",
    });
    expect(catchError(() => kfs('statSync', '', { throwIfNoEntry: true }))).toMatchObject({
      code: 'ENOENT',
      syscall: 'stat',
      path: '',
    });
    expect(catchError(() => kfs('lstatSync', new Uint8Array(0)))).toMatchObject({
      code: 'ENOENT',
      syscall: 'lstat',
      path: '',
    });

    // Empty and NUL symlink targets are rejected at ingress; also exercise the
    // defensive tryLookupPath branch directly if an in-memory node carries one.
    expect(catchError(() => kfs('symlinkSync', '', '/bad-empty'))).toMatchObject({
      code: 'ENOENT',
    });
    expect(catchError(() => kfs('symlinkSync', 'a\0b', '/bad-nul'))).toMatchObject({
      code: 'ERR_INVALID_ARG_VALUE',
    });
    const { Volume } = await import('memfs');
    const volProto = Volume.prototype as unknown as {
      createNode: (mode?: number) => { symlink?: string };
    };
    const origCreateNode = volProto.createNode;
    const captured: Array<{ symlink?: string }> = [];
    volProto.createNode = function (this: unknown, mode?: number) {
      const node = origCreateNode.call(this, mode);
      captured.push(node);
      return node;
    };
    try {
      kfs('symlinkSync', 'placeholder', '/empty-sym');
      kfs('symlinkSync', 'placeholder', '/nul-sym');
    } finally {
      volProto.createNode = origCreateNode;
    }
    expect(captured.length).toBe(2);
    captured[0]!.symlink = '';
    captured[1]!.symlink = 'a\0b';
    for (const p of ['/empty-sym', '/nul-sym']) {
      expectNoError(() => kfs('statSync', p, noEntry), undefined);
      expectNoError(() => kfs('lstatSync', `${p}/`, noEntry), undefined);
      expectNoError(() => kfs('lstatSync', `${p}/child`, noEntry), undefined);
      expectNoError(() => kfs('existsSync', p), false);
      expect((kfs('lstatSync', p, noEntry) as { mode: number }).mode & 0o170000).toBe(0o120000);
      expect(catchError(() => kfs('statSync', p))).toMatchObject({
        code: 'ENOENT',
        errno: -2,
        syscall: 'stat',
        path: p,
      });
    }
  });

  it('loader statKind treats undefined as missing with epoch guards, rethrows EACCES/ELOOP, and keeps Module._stat errno', async () => {
    let epoch = 1n;
    let raceMissing = true;
    let raceCreated = false;
    let missingCreated = false;
    const seenCalls: Array<{ path: string; opts: unknown }> = [];
    const errors: Record<string, string> = {
      '/app/denied.js': 'EACCES',
      '/app/loop.js': 'ELOOP',
    };

    const fakeFs = {
      statSync: (p: string, opts?: unknown) => {
        seenCalls.push({ path: p, opts });
        if (Object.hasOwn(errors, p)) {
          const code = errors[p]!;
          throw Object.assign(new Error(code), { code });
        }
        if (p === '/' || p === '/app') return { isFile: () => false, isDirectory: () => true };
        if (p === '/app/entry.mjs') return { isFile: () => true, isDirectory: () => false };
        if (p === '/app/missing' && missingCreated)
          return { isFile: () => true, isDirectory: () => false };
        if (p === '/app/race.cjs') {
          if (raceMissing) {
            raceMissing = false;
            raceCreated = true;
            epoch++;
            return undefined;
          }
          if (raceCreated) return { isFile: () => true, isDirectory: () => false };
        }
        return undefined;
      },
      realpathSync: (p: string) => p,
      readFileSync: () => 'export const ok = 1;',
    } as unknown as ReturnType<typeof createFs>;

    const builtins: Record<string, unknown> = { fs: fakeFs };
    const loader = createLoader(
      fakeFs,
      builtins,
      {},
      {
        base: 'https://example.test/__modules__/',
        cwd: () => '/app',
        getFsVersion: () => epoch,
        publish: async () => {},
        retain: () => () => {},
      },
      parseExecArgv([]),
    );
    const mod = builtins.module as {
      _resolveFilename: (id: string, parent?: { filename?: string }) => string;
      _stat: (filename: string) => number;
    };

    // undefined -> 'missing' (NOT 'dir' or 'other'): bare lookup must skip missing
    // node_modules directories without probing inside them, and ESM import must
    // report ERR_MODULE_NOT_FOUND rather than ERR_UNSUPPORTED_DIR_IMPORT.
    expect(
      catchError(() => mod._resolveFilename('no-such-pkg', { filename: '/app/entry.mjs' })),
    ).toMatchObject({ code: 'MODULE_NOT_FOUND' });
    expect(seenCalls.some((c) => c.path.includes('/node_modules/no-such-pkg'))).toBe(false);
    expect(catchError(() => mod._resolveFilename('/app/missing'))).toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });
    expect(seenCalls.length).toBeGreaterThan(0);
    for (const c of seenCalls) expect(c.opts).toEqual({ throwIfNoEntry: false });
    await expect(loader.import('/app/entry.mjs', './missing')).rejects.toMatchObject({
      code: 'ERR_MODULE_NOT_FOUND',
    });

    // Cached on stable epoch: repeat lookup issues zero statSync calls.
    const callsAfterFirst = seenCalls.length;
    expect(catchError(() => mod._resolveFilename('/app/missing'))).toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });
    expect(seenCalls.length).toBe(callsAfterFirst);

    // Epoch bump invalidates the cached 'missing' entry.
    missingCreated = true;
    epoch++;
    expect(mod._resolveFilename('/app/missing')).toBe('/app/missing');

    // Mid-call epoch bump while statSync returns undefined must NOT cache 'missing'.
    expect(catchError(() => mod._resolveFilename('/app/race.cjs'))).toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });
    expect(mod._resolveFilename('/app/race.cjs')).toBe('/app/race.cjs');

    // EACCES and ELOOP still rethrow and are not cached.
    expect(catchError(() => mod._resolveFilename('/app/denied.js'))).toMatchObject({
      code: 'EACCES',
    });
    expect(catchError(() => mod._resolveFilename('/app/loop.js'))).toMatchObject({
      code: 'ELOOP',
    });
    delete errors['/app/denied.js'];
    delete errors['/app/loop.js'];
    expect(catchError(() => mod._resolveFilename('/app/denied.js'))).toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });
    expect(catchError(() => mod._resolveFilename('/app/loop.js'))).toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });

    // Uninitialized 0n epoch must NOT cache undefined -> 'missing'.
    let zeroCreated = false;
    const zeroFs = {
      statSync: (p: string) => {
        if (p === '/' || p === '/app') return { isFile: () => false, isDirectory: () => true };
        if (p === '/app/late.cjs' && zeroCreated)
          return { isFile: () => true, isDirectory: () => false };
        return undefined;
      },
      realpathSync: (p: string) => p,
      readFileSync: () => 'module.exports = 1;',
    } as unknown as ReturnType<typeof createFs>;
    const zeroBuiltins: Record<string, unknown> = { fs: zeroFs };
    createLoader(
      zeroFs,
      zeroBuiltins,
      {},
      {
        base: 'https://example.test/__modules__/',
        cwd: () => '/app',
        getFsVersion: () => 0n,
        publish: async () => {},
        retain: () => () => {},
      },
      parseExecArgv([]),
    );
    const zeroMod = zeroBuiltins.module as { _resolveFilename: (id: string) => string };
    expect(catchError(() => zeroMod._resolveFilename('/app/late.cjs'))).toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });
    zeroCreated = true;
    expect(zeroMod._resolveFilename('/app/late.cjs')).toBe('/app/late.cjs');

    // Real kernel: Module._stat distinguishes ENOENT (-2) vs ENOTDIR (-20), and
    // resolving an extensionless specifier across ENOENT probes constructs zero Errors.
    const proc = attachProc(true);
    kfs('mkdirSync', '/app/dir', { recursive: true });
    kfs('writeFileSync', '/app/mod.js', 'module.exports = 42;');
    const realFs = createFs(proc.sys, () => '/app');
    const realBuiltins: Record<string, unknown> = { fs: realFs };
    createLoader(
      realFs,
      realBuiltins,
      {},
      {
        base: 'https://example.test/__modules__/',
        cwd: () => '/app',
        getFsVersion: proc.readEpoch,
        publish: async () => {},
        retain: () => () => {},
      },
      parseExecArgv([]),
    );
    const realMod = realBuiltins.module as {
      _resolveFilename: (id: string, parent?: { filename?: string }) => string;
      _stat: (filename: string) => number;
    };
    expect(realMod._stat('/app/mod.js')).toBe(0);
    expect(realMod._stat('/app/dir')).toBe(1);
    expect(realMod._stat('/app/nope')).toBe(-2);
    expect(realMod._stat('/app/mod.js/child')).toBe(-20);

    const resolved = countErrorsConstructed(() =>
      realMod._resolveFilename('./mod', { filename: '/app/entry.js' }),
    );
    expect(resolved.result).toBe('/app/mod.js');
    expect(resolved.count).toBe(0);
  });

  it('WASI handles non-throwing lstatSync misses across path_filestat_get, path_open, dotLast, and validateDir', () => {
    const proc = attachProc(true);
    kfs('mkdirSync', '/sb/sub', { recursive: true });
    kfs('mkdirSync', '/sb/sub2', { recursive: true });
    kfs('mkdirSync', '/sb/dotsub', { recursive: true });
    kfs('mkdirSync', '/sb/dotfile', { recursive: true });
    kfs('mkdirSync', '/sb/noexec', { recursive: true });
    kfs('writeFileSync', '/sb/noexec/child', 'x');
    kfs('chmodSync', '/sb/noexec', 0o000);
    kfs('writeFileSync', '/sb/file', 'hello');
    kfs('symlinkSync', 'nope', '/sb/dangling');
    kfs('symlinkSync', 'loop', '/sb/loop');

    let epochOverride: bigint | undefined;
    let lstatCalls = 0;
    let afterLstat: ((p: string) => void) | undefined;
    const rawFs = createFs(proc.sys, () => '/');
    const wrappedFs = {
      ...rawFs,
      lstatSync: ((p: unknown, ...rest: unknown[]) => {
        lstatCalls++;
        const res = Reflect.apply(rawFs.lstatSync, rawFs, [p, ...rest]);
        if (typeof p === 'string' && afterLstat) afterLstat(p);
        return res;
      }) as typeof rawFs.lstatSync,
    };

    const WASI = createWasiClass({
      fs: wrappedFs,
      sys: proc.sys,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: ((code: number) => {
        throw new Error(`exit ${code}`);
      }) as (code: number) => never,
      getFsEpoch: () => epochOverride ?? proc.readEpoch(),
    });
    const wasi = new WASI({
      version: 'preview1',
      preopens: { '/sb': '/sb' },
      returnOnExit: true,
    });
    const memory = new WebAssembly.Memory({ initial: 1 });
    wasi.initialize({ exports: { memory } } as unknown as WebAssembly.Instance);
    const imp = wasi.wasiImport;
    const bytes = new Uint8Array(memory.buffer);
    const dv = new DataView(memory.buffer);
    const put = (s: string) => {
      const enc = new TextEncoder().encode(s);
      bytes.set(enc, 64);
      return enc.byteLength;
    };
    const rwRights = 0x00000042n; // RIGHT_FD_READ | RIGHT_FD_WRITE

    // path_filestat_get on missing leaf/intermediate/dangling: ENOENT (44) with zero Errors.
    for (const [p, flags] of [
      ['missing', 0],
      ['no/such/leaf', 0],
      ['missing/.', 0],
      ['dangling', 1],
    ] as const) {
      const len = put(p);
      const res = countErrorsConstructed(() => imp.path_filestat_get(3, flags, 64, len, 512));
      expect(res.result).toBe(44);
      expect(res.count).toBe(0);
    }
    // Dangling symlink without follow succeeds.
    expect(imp.path_filestat_get(3, 0, 64, put('dangling'), 512)).toBe(0);

    // ENOTDIR (54), EACCES (2), ELOOP (32) preserved.
    for (const p of ['file/child', 'file/', 'file/.']) {
      expect(imp.path_filestat_get(3, 0, 64, put(p), 512)).toBe(54);
    }
    expect(imp.path_filestat_get(3, 0, 64, put('noexec/child'), 512)).toBe(2);
    expect(imp.path_filestat_get(3, 1, 64, put('loop'), 512)).toBe(32);
    expect(imp.path_filestat_get(3, 0, 64, put('loop/child'), 512)).toBe(32);

    // path_open without O_CREAT on missing leaf and missing intermediate -> ENOENT (44), no Error.
    for (const p of ['missing-open', 'no/such/open']) {
      const len = put(p);
      const res = countErrorsConstructed(() => imp.path_open(3, 0, 64, len, 0, 2n, 0n, 0, 256));
      expect(res.result).toBe(44);
      expect(res.count).toBe(0);
    }

    // path_open with O_CREAT (1) and O_CREAT | O_EXCL (5) on missing leaf succeeds (not EEXIST).
    expect(imp.path_open(3, 0, 64, put('created1'), 1, rwRights, 0n, 0, 256)).toBe(0);
    expect(imp.fd_close(dv.getUint32(256, true))).toBe(0);
    expect(imp.path_open(3, 0, 64, put('created2'), 1 | 4, rwRights, 0n, 0, 256)).toBe(0);
    expect(imp.fd_close(dv.getUint32(256, true))).toBe(0);
    expect(kfs('existsSync', '/sb/created1')).toBe(true);
    expect(kfs('existsSync', '/sb/created2')).toBe(true);
    // path_open with O_CREAT on missing intermediate -> ENOENT (44); trailing slash -> EISDIR (31).
    expect(imp.path_open(3, 0, 64, put('no/such/created'), 1, rwRights, 0n, 0, 256)).toBe(44);
    expect(imp.path_open(3, 0, 64, put('newdir/'), 1, rwRights, 0n, 0, 256)).toBe(31);

    // dotLast directly: remove /sb/dotsub after intermediate check -> ENOENT (44), NOT ENOTDIR (54).
    let removedDot = false;
    afterLstat = (p) => {
      if (!removedDot && p === '/sb/dotsub') {
        removedDot = true;
        kfs('rmdirSync', '/sb/dotsub');
      }
    };
    expect(imp.path_filestat_get(3, 0, 64, put('dotsub/.'), 512)).toBe(44);
    expect(removedDot).toBe(true);

    // dotLast directly: replace /sb/dotfile with a regular file after intermediate check -> ENOTDIR (54).
    let swappedDot = false;
    afterLstat = (p) => {
      if (!swappedDot && p === '/sb/dotfile') {
        swappedDot = true;
        kfs('rmdirSync', '/sb/dotfile');
        kfs('writeFileSync', '/sb/dotfile', 'not-a-dir');
      }
    };
    expect(imp.path_filestat_get(3, 0, 64, put('dotfile/.'), 512)).toBe(54);
    expect(swappedDot).toBe(true);
    afterLstat = undefined;

    // validateDir: removed subdir returns ENOENT (44, NOT ENOTCAPABLE 76) and resets validatedEpoch.
    expect(imp.path_open(3, 0, 64, put('sub'), 2, 1n << 21n, 0n, 0, 256)).toBe(0);
    const subFd = dv.getUint32(256, true);
    expect(imp.path_open(3, 0, 64, put('sub2'), 2, 1n << 21n, 0n, 0, 256)).toBe(0);
    const sub2Fd = dv.getUint32(256, true);

    const validatedAt = proc.readEpoch();
    expect(imp.fd_filestat_get(subFd, 512)).toBe(0);
    expect(imp.fd_filestat_get(sub2Fd, 512)).toBe(0);

    kfs('rmdirSync', '/sb/sub');
    const removedRes = countErrorsConstructed(() => imp.fd_filestat_get(subFd, 512));
    expect(removedRes.result).toBe(44);
    expect(removedRes.count).toBe(0);

    // Rewind observed epoch back to validatedAt: if validatedEpoch was reset to 0n,
    // validateDir MUST re-walk /, /sb, /sb/sub (3 lstats) instead of skipping to 1 lstat.
    epochOverride = validatedAt;
    lstatCalls = 0;
    expect(imp.fd_filestat_get(subFd, 512)).toBe(44);
    expect(lstatCalls).toBe(3);
    epochOverride = undefined;

    // validateDir: subdir replaced with a regular file returns ENOTCAPABLE (76).
    kfs('rmdirSync', '/sb/sub2');
    kfs('writeFileSync', '/sb/sub2', 'file-now');
    expect(imp.fd_filestat_get(sub2Fd, 512)).toBe(76);
    epochOverride = validatedAt;
    lstatCalls = 0;
    expect(imp.fd_filestat_get(sub2Fd, 512)).toBe(76);
    expect(lstatCalls).toBe(3);
    epochOverride = undefined;
  });

  it('WASI distinguishes absent lstatSync from undefined return and supports throwing and non-throwing mocks', () => {
    const dirStat = (ino: number) => ({
      ino,
      mode: 0o040755,
      size: 0,
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    });
    const fileStat = (ino: number) => ({
      ino,
      mode: 0o100644,
      size: 3,
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
    });
    const makeExit = ((code: number) => {
      throw new Error(`exit ${code}`);
    }) as (code: number) => never;

    // 1. Minimal fs: {} compatibility (and preopen with statSync only, no lstatSync).
    const EmptyWASI = createWasiClass({
      fs: {} as ReturnType<typeof createFs>,
      sys: {} as Syscalls,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: makeExit,
    });
    const emptyWasi = new EmptyWASI({ version: 'preview1' });
    emptyWasi.finalizeBindings({ exports: { memory: new WebAssembly.Memory({ initial: 1 }) } });

    const NoLstatWASI = createWasiClass({
      fs: { statSync: () => dirStat(1) } as unknown as ReturnType<typeof createFs>,
      sys: {} as Syscalls,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: makeExit,
    });
    expect(
      catchError(() => new NoLstatWASI({ version: 'preview1', preopens: { '/sb': '/sb' } })),
    ).toMatchObject({ code: 'UVWASI_ENOENT' });

    // 2. Absent lstatSync vs returned undefined at validateDir and dotLast.
    let epoch = 1n;
    const mutableFs: Record<string, unknown> = {
      statSync: () => dirStat(2),
      realpathSync: (p: string) => p,
      lstatSync: (p: string) => {
        if (p === '/') return dirStat(1);
        if (p === '/sb') return dirStat(2);
        if (p === '/sb/sub') return dirStat(3);
        return undefined;
      },
    };
    const MutableWASI = createWasiClass({
      fs: mutableFs as unknown as ReturnType<typeof createFs>,
      sys: {} as Syscalls,
      cwd: () => '/',
      hrtimeNs: () => 0n,
      exit: makeExit,
      getFsEpoch: () => epoch,
    });
    const mw = new MutableWASI({ version: 'preview1', preopens: { '/sb': '/sb' } });
    const mmem = new WebAssembly.Memory({ initial: 1 });
    mw.initialize({ exports: { memory: mmem } } as unknown as WebAssembly.Instance);
    const mbytes = new Uint8Array(mmem.buffer);
    const mdv = new DataView(mmem.buffer);
    const mput = (s: string) => {
      const enc = new TextEncoder().encode(s);
      mbytes.set(enc, 64);
      return enc.byteLength;
    };
    // Open /sb/sub and populate validatedEpoch on fd 3 (epoch = 1n).
    expect(mw.wasiImport.path_open(3, 0, 64, mput('sub'), 2, 1n << 21n, 0n, 0, 256)).toBe(0);
    const mSubFd = mdv.getUint32(256, true);
    // Delete lstatSync while fd 3 stays cached at epoch 1n: dotLast sees absent method -> ENOTDIR (54), not ENOENT (44).
    const savedLstat = mutableFs.lstatSync;
    delete mutableFs.lstatSync;
    expect(mw.wasiImport.path_filestat_get(3, 0, 64, mput('.'), 512)).toBe(54);
    // Restore lstatSync only for / and /sb, then delete it before subSegs check in validateDir -> ENOTCAPABLE (76), not ENOENT (44).
    epoch = 2n;
    mutableFs.lstatSync = (p: string) => {
      if (p === '/') return dirStat(1);
      if (p === '/sb') {
        delete mutableFs.lstatSync;
        return dirStat(2);
      }
      return (savedLstat as (x: string) => unknown)(p);
    };
    expect(mw.wasiImport.fd_filestat_get(mSubFd, 512)).toBe(76);

    // 3. Throwing mock AND non-throwing undefined-returning mock parity (plus `this` binding
    // and verifying missing intermediates are not cached in pathComponentCache).
    for (const mode of ['throwing', 'undefined'] as const) {
      let mockEpoch = 1n;
      let subExists = true;
      let lateDirExists = false;
      let dropDot = false;
      let thisMatched = true;
      const seenOpts: unknown[] = [];
      let nextHostFd = 10;
      const mockFs = {
        tag: 'mock-fs',
        statSync: () => dirStat(2),
        realpathSync: (p: string) => p,
        openSync: () => nextHostFd++,
        fstatSync: () => fileStat(99),
        closeSync: () => {},
        lstatSync(this: { tag?: string }, p: string, opts?: unknown) {
          if (this?.tag !== 'mock-fs') thisMatched = false;
          seenOpts.push(opts);
          if (p === '/') return dirStat(1);
          if (p === '/sb') return dirStat(2);
          if (p === '/sb/sub' && subExists) {
            if (dropDot) subExists = false;
            return dirStat(3);
          }
          if (p === '/sb/file') return fileStat(4);
          if (p === '/sb/late' && lateDirExists) return dirStat(5);
          if (p === '/sb/late/ok' && lateDirExists) return fileStat(6);
          if (p === '/sb/err-notdir')
            throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
          if (p === '/sb/err-acces') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          if (p === '/sb/err-loop') throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' });
          if (mode === 'throwing') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return undefined;
        },
      };
      const MockWASI = createWasiClass({
        fs: mockFs as unknown as ReturnType<typeof createFs>,
        sys: {} as Syscalls,
        cwd: () => '/',
        hrtimeNs: () => 0n,
        exit: makeExit,
        getFsEpoch: () => mockEpoch,
      });
      const w = new MockWASI({ version: 'preview1', preopens: { '/sb': '/sb' } });
      const mem = new WebAssembly.Memory({ initial: 1 });
      w.initialize({ exports: { memory: mem } } as unknown as WebAssembly.Instance);
      const u8 = new Uint8Array(mem.buffer);
      const view = new DataView(mem.buffer);
      const put = (s: string) => {
        const enc = new TextEncoder().encode(s);
        u8.set(enc, 64);
        return enc.byteLength;
      };
      const wi = w.wasiImport;

      expect(wi.path_filestat_get(3, 0, 64, put('missing'), 512)).toBe(44);
      expect(wi.path_filestat_get(3, 0, 64, put('late/ok'), 512)).toBe(44);
      // Missing intermediate was not cached as valid (or stale) even at the same epoch.
      lateDirExists = true;
      expect(wi.path_filestat_get(3, 0, 64, put('late/ok'), 512)).toBe(0);

      expect(wi.path_filestat_get(3, 0, 64, put('err-notdir'), 512)).toBe(54);
      expect(wi.path_filestat_get(3, 0, 64, put('err-acces'), 512)).toBe(2);
      expect(wi.path_filestat_get(3, 0, 64, put('err-loop'), 512)).toBe(32);

      expect(wi.path_open(3, 0, 64, put('newfile'), 0, 2n, 0n, 0, 256)).toBe(44);
      expect(wi.path_open(3, 0, 64, put('newfile'), 1 | 4, 2n, 0n, 0, 256)).toBe(0);
      expect(wi.fd_close(view.getUint32(256, true))).toBe(0);

      expect(wi.path_open(3, 0, 64, put('sub'), 2, 1n << 21n, 0n, 0, 256)).toBe(0);
      const sfd = view.getUint32(256, true);
      // dotLast sees missing /sb/sub -> ENOENT (44).
      dropDot = true;
      expect(wi.path_filestat_get(3, 0, 64, put('sub/.'), 512)).toBe(44);
      dropDot = false;
      // validateDir sees missing /sb/sub after epoch bump -> ENOENT (44).
      mockEpoch = 2n;
      expect(wi.fd_filestat_get(sfd, 512)).toBe(44);

      expect(thisMatched).toBe(true);
      expect(seenOpts.length).toBeGreaterThan(0);
      for (const o of seenOpts) expect(o).toEqual({ throwIfNoEntry: false });
    }
  });
});
