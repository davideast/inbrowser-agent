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
