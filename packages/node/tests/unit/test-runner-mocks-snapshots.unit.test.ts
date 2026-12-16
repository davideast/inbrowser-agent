import { EventEmitter } from 'events';
import * as nodeAssertStrict from 'node:assert/strict';
import * as nodeStream from 'node:stream';
import * as nodeUtil from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  type TestRunnerBuiltinsDeps,
  registerTestRunnerBuiltins,
} from '../../src/builtins/test-runner';
import {
  getExecArgvValues,
  hasExecArgvFlag,
  parseExecArgv,
  splitNodeArgv,
  stripTestRunnerFlag,
  warningFlags,
} from '../../src/exec-argv';
import { extractCallerLocation } from '../../src/test-runner/types';

function makeFs(files: Map<string, string>): Record<string, unknown> {
  const isDirPath = (target: string): boolean => {
    const prefix = target === '/' ? '/' : `${target.replace(/\/+$/, '')}/`;
    for (const k of files.keys()) if (k.startsWith(prefix)) return true;
    return false;
  };
  return {
    readFileSync(fp: string): string {
      const val = files.get(fp);
      if (val === undefined) throw Object.assign(new Error(`ENOENT ${fp}`), { code: 'ENOENT' });
      return val;
    },
    writeFileSync(fp: string, data: string): void {
      files.set(fp, String(data));
    },
    mkdirSync(): void {},
    statSync(fp: string) {
      if (files.has(fp)) return { isFile: () => true, isDirectory: () => false };
      if (isDirPath(fp)) return { isFile: () => false, isDirectory: () => true };
      throw Object.assign(new Error(`ENOENT ${fp}`), { code: 'ENOENT' });
    },
    readdirSync(dir: string) {
      const prefix = dir === '/' ? '/' : `${dir.replace(/\/+$/, '')}/`;
      const entries = new Map<string, 'file' | 'dir'>();
      for (const k of files.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash === -1) entries.set(rest, 'file');
        else entries.set(rest.slice(0, slash), 'dir');
      }
      return [...entries.entries()].map(([name, kind]) => ({
        name,
        isFile: () => kind === 'file',
        isDirectory: () => kind === 'dir',
      }));
    },
  };
}

function makeEnv(opts?: { execArgv?: string[]; entryFile?: string }) {
  const files = new Map<string, string>();
  const stdout: string[] = [];
  const proc = Object.assign(new EventEmitter(), {
    exitCode: undefined as number | undefined,
    execArgv: opts?.execArgv ?? [],
    argv: ['node'],
    stdout: {
      isTTY: false,
      write(chunk: string) {
        stdout.push(String(chunk));
        return true;
      },
    },
    stderr: { isTTY: false, write: () => true },
  });
  let retained = 0;
  const waiters: Array<() => void> = [];
  const target: Record<string, unknown> = {};
  const deps: TestRunnerBuiltinsDeps = {
    process: proc,
    fs: makeFs(files),
    cwd: () => '/work',
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (t) => globalThis.clearTimeout(t as ReturnType<typeof setTimeout>),
    setInterval: (fn, d, ...a) => globalThis.setInterval(fn, typeof d === 'number' ? d : 1, ...a),
    clearInterval: (t) => globalThis.clearInterval(t as ReturnType<typeof setInterval>),
    setImmediate: (fn, ...a) => globalThis.setImmediate(fn, ...a),
    clearImmediate: (t) => globalThis.clearImmediate(t as ReturnType<typeof setImmediate>),
    hrtimeNs: () => process.hrtime.bigint(),
    retain: () => {
      retained += 1;
    },
    release: () => {
      retained -= 1;
      if (retained === 0) while (waiters.length > 0) waiters.shift()?.();
    },
    loadModule: (id: string) => {
      const bare = id.startsWith('node:') ? id.slice(5) : id;
      if (bare === 'assert/strict' || bare === 'assert') return nodeAssertStrict;
      if (bare in target) return target[bare];
      throw new Error(`Unexpected loadModule(${id})`);
    },
    importModule: async (spec: string) => {
      throw new Error(`Unexpected importModule(${spec})`);
    },
    events: EventEmitter,
    stream: nodeStream,
    util: nodeUtil as unknown as Record<string, unknown>,
    asyncHooks: {},
    entryFile: opts?.entryFile,
  };
  const handle = registerTestRunnerBuiltins(target, deps);
  const waitForIdle = async () => {
    if (retained === 0) {
      await new Promise<void>((r) => setImmediate(r));
      if (retained === 0) return;
    }
    await new Promise<void>((r) => waiters.push(r));
  };
  return { files, stdout, proc, deps, target, handle, waitForIdle };
}

describe('test execArgv parsing and splitting', () => {
  it('accepts test/mock/reporter flags, validates values, and ignores values as warning flags', () => {
    const argv = [
      '--experimental-test-module-mocks',
      '--test-only',
      '--test-update-snapshots',
      '--test-reporter=dot',
      '--test-reporter-destination',
      'stdout',
      '--test-name-pattern',
      '--no-warnings',
      '--test-isolation=none',
      '--test',
    ];
    expect(parseExecArgv(argv).argv).toEqual(argv);
    expect(warningFlags(argv).noWarnings).toBe(false);
    expect(hasExecArgvFlag(argv, '--test-only')).toBe(true);
    expect(hasExecArgvFlag(['--test-name-pattern', '--test-only'], '--test-only')).toBe(false);
    expect(getExecArgvValues(argv, '--test-reporter')).toEqual(['dot']);
    expect(getExecArgvValues(argv, '--test-reporter-destination')).toEqual(['stdout']);
    expect(stripTestRunnerFlag(['--test', '--test-name-pattern', '--test'])).toEqual([
      '--test-name-pattern',
      '--test',
    ]);

    expect(() => parseExecArgv(['--test-reporter'])).toThrow(/requires an argument/);
    expect(() => parseExecArgv(['--test-reporter='])).toThrow(/requires an argument/);
    expect(() => parseExecArgv(['--test-isolation=bogus'])).toThrow(/invalid value/);
    expect(() => parseExecArgv(['--test-unknown-xyz'])).toThrow(/Unsupported startup option/);

    expect(splitNodeArgv(['--test-only', '--test-reporter', 'tap', '--', '--script-arg'])).toEqual({
      execArgv: ['--test-only', '--test-reporter', 'tap'],
      argv: ['--script-arg'],
    });
    expect(splitNodeArgv(['-e', '1'])).toEqual({ execArgv: [], argv: ['-e', '1'] });
  });
});

describe('mock.fn/method/getter/setter hardening', () => {
  it('unhooks on restore and times exhaustion, handles once overwrite/times decrement, construct, and descriptor validation', () => {
    const env = makeEnv();
    const mock = (env.target.test as { mock: Record<string, (...a: unknown[]) => unknown> }).mock;

    // Default constructible implementation and construct record fields.
    const ctor = mock.fn() as unknown as (new (
      a: number,
    ) => object) & {
      mock: { calls: Array<Record<string, unknown>> };
    };
    const inst = new ctor(7);
    expect(inst.constructor.name).toBe('original');
    expect(ctor.mock.calls[0].arguments).toEqual([7]);
    expect(ctor.mock.calls[0].this).toBe(inst);
    expect(typeof ctor.mock.calls[0].target).toBe('function');
    expect(ctor.mock.calls[0].target).not.toBe(ctor);

    // Unindexed once overwrites at calls.length; once counts against times.
    const f1 = mock.fn(() => 'orig') as (() => string) & {
      mock: { mockImplementationOnce: (fn: () => string) => void };
    };
    f1.mock.mockImplementationOnce(() => 'x');
    f1.mock.mockImplementationOnce(() => 'y');
    expect([f1(), f1(), f1()]).toEqual(['y', 'orig', 'orig']);

    const f2 = mock.fn(
      () => 'orig',
      () => 'impl',
      { times: 2 },
    ) as typeof f1;
    f2.mock.mockImplementationOnce(() => 'once');
    expect([f2(), f2(), f2(), f2()]).toEqual(['once', 'impl', 'orig', 'orig']);

    // method restore / times unhook the property wrapper and stop incrementing calls.
    const obj = { run: () => 'real' };
    const m = mock.method(obj, 'run', () => 'fake', { times: 1 }) as {
      mock: { callCount: () => number; restore: () => void };
    };
    expect(obj.run()).toBe('fake');
    expect(obj.run()).toBe('real');
    expect(m.mock.callCount()).toBe(1);
    m.mock.restore();
    expect(obj.run()).toBe('real');

    // Non-configurable writable own method and proto-inherited cleanup on restore.
    const locked: Record<string, unknown> = {};
    Object.defineProperty(locked, 'ping', {
      value: () => 'base',
      writable: true,
      enumerable: true,
      configurable: false,
    });
    const lm = mock.method(locked, 'ping', () => 'over') as { mock: { restore: () => void } };
    expect((locked.ping as () => string)()).toBe('over');
    lm.mock.restore();
    expect((locked.ping as () => string)()).toBe('base');

    const proto = { hi: () => 1 };
    const derived = Object.create(proto) as { hi: () => number };
    const dm = mock.method(derived, 'hi', () => 2) as { mock: { restore: () => void } };
    expect(derived.hi()).toBe(2);
    dm.mock.restore();
    expect(Object.hasOwn(derived, 'hi')).toBe(true);
    expect(derived.hi()).toBe(1);

    // Rejects getter/setter on plain data props and bad options/times.
    const plain = {
      value: 10,
      get fn() {
        return () => 1;
      },
    };
    expect(() => mock.getter(plain, 'value')).toThrow(/must be a method/);
    expect(() => mock.setter(plain, 'value')).toThrow(/must be a method/);
    expect(() => mock.method(plain, 'fn')).toThrow(/must be a method/);
    expect(() => mock.getter(plain, 'fn', () => () => 2, 123)).toThrow(/ERR|options/);
    expect(() => mock.fn(() => {}, { times: 0 })).toThrow(/out of range/);
    expect(() => mock.fn(() => {}, { times: '1' })).toThrow(/number/);
    expect(() => mock.fn(() => {}, { times: Number.POSITIVE_INFINITY })).not.toThrow();

    // Non-configurable non-writable install failure rolls back cleanly (not tracked).
    const frozen: Record<string, unknown> = {};
    Object.defineProperty(frozen, 'nope', { value: () => 1, writable: false, configurable: false });
    expect(() => mock.method(frozen, 'nope', () => 2)).toThrow(TypeError);
    expect(() => mock.restoreAll()).not.toThrow();
  });
});

describe('mock.timers hardening', () => {
  it('advances now upfront, runs immediates before to0, keeps intervals armed in runAll without chasing nested, supports refresh/close/toPrimitive/abort/promises interval/nested-guard and passthrough clear', async () => {
    const timersMod: Record<string, unknown> = {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      setImmediate: globalThis.setImmediate,
      clearImmediate: globalThis.clearImmediate,
    };
    const timersPromises: Record<string, unknown> = {};
    const env = makeEnv();
    env.target.timers = timersMod;
    env.target['timers/promises'] = timersPromises;

    type TimersApi = {
      enable: (o?: unknown) => void;
      tick: (ms?: number) => void;
      runAll: () => void;
      setTime: (ms?: number) => void;
      reset: () => void;
    };
    const timers = (env.target.test as { mock: { timers: TimersApi } }).mock.timers;
    const env2 = makeEnv();
    const timers2 = (env2.target.test as { mock: { timers: TimersApi } }).mock.timers;

    // Pre-existing real timer cleared while mocked.
    let leaked = false;
    const realHandle = setTimeout(() => {
      leaked = true;
    }, 5);

    try {
      timers.enable({
        apis: ['setTimeout', 'setInterval', 'setImmediate', 'Date', 'AbortSignal.timeout'],
      });
      clearTimeout(realHandle);
      expect(() => timers2.enable({ apis: ['Date'] })).toThrow(/Date is already being mocked/);

      const ev: string[] = [];
      setTimeout(() => ev.push('to'), 0);
      setImmediate(() => ev.push('imm'));
      timers.tick(0);
      expect(ev.splice(0)).toEqual(['imm', 'to']);

      // runAll advances to max pre-existing and leaves interval queued; nested t2 does not run.
      setTimeout(() => {
        ev.push(`to@${Date.now()}`);
        setTimeout(() => ev.push(`nested@${Date.now()}`), 5);
      }, 5);
      const iv = setInterval(() => ev.push(`iv@${Date.now()}`), 10);
      timers.runAll();
      expect(ev.splice(0)).toEqual(['to@10', 'iv@10']);
      timers.tick(10);
      expect(ev.splice(0)).toEqual(['nested@20', 'iv@20']);
      clearInterval(iv);

      // Forward setTime past pending does not rewind now; refresh re-arms cleared/fired timeout.
      const h = setTimeout(() => ev.push(`late@${Date.now()}`), 5) as unknown as {
        refresh: () => unknown;
        close: () => unknown;
        [Symbol.toPrimitive]: () => number;
      };
      expect(typeof +h).toBe('number');
      timers.setTime(100);
      timers.tick(0);
      expect(ev.splice(0)).toEqual(['late@100']);
      h.refresh();
      timers.tick(5);
      expect(ev.splice(0)).toEqual(['late@105']);
      h.refresh();
      h.close();
      timers.tick(10);
      expect(ev).toEqual([]);

      // Clamp huge/float delays.
      setTimeout(() => ev.push('huge'), 3_000_000_000);
      setTimeout(() => ev.push('float'), 2.9);
      timers.tick(1);
      expect(ev.splice(0)).toEqual(['huge']);
      timers.tick(1);
      expect(ev.splice(0)).toEqual(['float']);

      // Throw still leaves now at target and does not re-fire failed timeout.
      const beforeThrow = Date.now();
      setTimeout(() => {
        throw new Error('boom');
      }, 2);
      setTimeout(() => ev.push('ok'), 3);
      expect(() => timers.tick(5)).toThrow('boom');
      expect(Date.now()).toBe(beforeThrow + 5);
      timers.tick(0);
      expect(ev.splice(0)).toEqual(['ok']);

      // AbortSignal.timeout and promisified + signal cause + promises setInterval/setImmediate.
      const sig = AbortSignal.timeout(3);
      expect(sig.aborted).toBe(false);
      timers.tick(3);
      expect(sig.aborted).toBe(true);
      expect((sig.reason as Error).name).toBe('TimeoutError');

      const promTimeout = nodeUtil.promisify(globalThis.setTimeout);
      const p = promTimeout(4, 'ok-val');
      timers.tick(4);
      expect(await p).toBe('ok-val');

      const ac = new AbortController();
      const cause = new Error('why');
      const setImmP = timersPromises.setImmediate as (
        v: unknown,
        o: { signal: AbortSignal },
      ) => Promise<unknown>;
      const ip = setImmP('nope', { signal: ac.signal });
      ac.abort(cause);
      await expect(ip).rejects.toMatchObject({ code: 'ABORT_ERR', cause });

      const setIntP = timersPromises.setInterval as (
        ms: number,
        v: string,
      ) => AsyncGenerator<string>;
      const gen = setIntP(7, 'tick');
      const nextP = gen.next();
      timers.tick(7);
      expect(await nextP).toEqual({ value: 'tick', done: false });
      await gen.return(undefined);
    } finally {
      timers.reset();
      timers2.reset();
    }

    await new Promise((r) => setTimeout(r, 20));
    expect(leaked).toBe(false);
  });
});

describe('run() discovery/validation, snapshots, reporters, and caller locations', () => {
  it('discovers ts/mts/cts/hidden/absolute globs and routes mts + esm ts to importModule', async () => {
    const env = makeEnv();
    env.files.set('/work/a.test.mts', 'export const x = 1;');
    env.files.set('/work/b.test.cts', 'module.exports = {};');
    env.files.set('/work/c.test.ts', "import t from 'node:test';");
    env.files.set('/work/.hidden/h.js', 'module.exports = {};');
    env.files.set('/work/badpkg/package.json', '{oops');
    env.files.set('/work/badpkg/d.test.js', 'module.exports = {};');
    env.files.set('/work/node_modules/pkg/ignored.test.js', '');

    const loaded: string[] = [];
    const imported: string[] = [];
    const origLoad = env.deps.loadModule;
    env.deps.loadModule = (id, parent) => {
      if (id.startsWith('/work/')) {
        loaded.push(id);
        return {};
      }
      return origLoad(id, parent);
    };
    env.deps.importModule = async (spec) => {
      imported.push(spec);
      return {};
    };

    const run = (env.target.test as { run: (o?: unknown) => AsyncIterable<unknown> }).run;
    for await (const _ of run()) {
      // default discovery
    }
    expect(imported.sort()).toEqual(['/work/a.test.mts', '/work/c.test.ts']);
    expect(loaded.sort()).toEqual(['/work/b.test.cts', '/work/badpkg/d.test.js']);

    loaded.length = 0;
    for await (const _ of run({
      globPatterns: ['.hidden/*.js', './b.test.cts', '/work/badpkg/d.test.js'],
    })) {
      // explicit patterns
    }
    expect(loaded.sort()).toEqual([
      '/work/.hidden/h.js',
      '/work/b.test.cts',
      '/work/badpkg/d.test.js',
    ]);

    expect(() => run({ isolation: 'bad' })).toThrow(/isolation/);
    expect(() => run({ concurrency: 0 })).toThrow(/out of range/);
    expect(() => run({ argv: [1] })).toThrow(/argv\[0\]/);
    expect(() => run({ execArgv: [1] })).toThrow(/execArgv\[0\]/);
    expect(() => run({ only: 'yes' })).toThrow(/boolean/);
  });

  it('catches setup throw and reports fail summary; aborts hung setup on signal', async () => {
    const env = makeEnv();
    const run = (
      env.target.test as {
        run: (o?: unknown) => AsyncIterable<{ type: string; data: Record<string, unknown> }>;
      }
    ).run;
    const types: string[] = [];
    let success: unknown;
    for await (const ev of run({
      files: ['/work/missing.cjs'],
      setup: async () => {
        throw new Error('setup boom');
      },
    })) {
      types.push(ev.type);
      if (ev.type === 'test:summary' && ev.data.file === undefined) success = ev.data.success;
    }
    expect(types).toContain('test:fail');
    expect(types).toContain('test:summary');
    expect(success).toBe(false);

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('stop-setup')), 10);
    let abortedFail = false;
    for await (const ev of run({
      files: [],
      signal: ac.signal,
      setup: () => new Promise(() => {}),
    })) {
      if (ev.type === 'test:fail') abortedFail = true;
    }
    expect(abortedFail).toBe(true);
  });

  it('prunes orphan snapshots, serializes undefined but rejects circular/bigint, escapes CR, and ignores script argv for update flag', async () => {
    const env = makeEnv({ execArgv: ['--test-update-snapshots'], entryFile: '/work/s.test.js' });
    env.files.set('/work/s.test.js.snapshot', 'exports[`orphan 1`] = `\n"gone"\n`;\n');
    const testMod = env.target.test as (
      name: string,
      fn: (t: { assert: { snapshot: (v: unknown, o?: unknown) => void } }) => void,
    ) => Promise<void>;

    await testMod('kept', (t) => {
      t.assert.snapshot(undefined);
      t.assert.snapshot('x', { serializers: [() => 'a\r\nb\rc\u2028d'] });
      const circ: Record<string, unknown> = {};
      circ.self = circ;
      expect(() => t.assert.snapshot(circ)).toThrow(/did not generate a string/);
      expect(() => t.assert.snapshot(1n)).toThrow(/did not generate a string/);
    });
    await env.waitForIdle();
    const snap = env.files.get('/work/s.test.js.snapshot') ?? '';
    expect(snap).not.toContain('orphan');
    expect(snap).toContain('undefined');
    expect(snap).toContain('\\r\nb\\rc\\u2028d');

    // Verify with fallback parser, and ensure script argv does NOT enable update.
    const check = makeEnv({ entryFile: '/work/s.test.js' });
    check.proc.argv = ['node', '/work/s.test.js', '--test-update-snapshots'];
    check.files.set('/work/s.test.js.snapshot', snap);
    const checkTest = check.target.test as typeof testMod;
    await checkTest('kept', (t) => {
      t.assert.snapshot(undefined);
      t.assert.snapshot('x', { serializers: [() => 'a\r\nb\rc\u2028d'] });
      let code: unknown;
      try {
        t.assert.snapshot('extra');
      } catch (err) {
        code = (err as { code?: unknown }).code;
      }
      expect(code).toBe('ERR_INVALID_STATE');
    });
    await check.waitForIdle();
    expect(check.proc.exitCode).toBeUndefined();
  });

  it('escapes odd-dash comments/C0 chars and surfaces failed parent body in junit, plus yaml-escapes tap quotes', async () => {
    const env = makeEnv();
    const reporters = env.target['test/reporters'] as {
      junit: (src: AsyncIterable<unknown>) => AsyncGenerator<string>;
      tap: (src: AsyncIterable<unknown>) => AsyncGenerator<string>;
    };
    const err = Object.assign(new Error('parent \x01 boom'), {
      code: 'ERR_TEST_FAILURE',
      failureType: 'testCodeFailure',
    });
    const events = [
      { type: 'test:start', data: { nesting: 0, name: 'outer' } },
      { type: 'test:start', data: { nesting: 1, name: 'ok-sub' } },
      {
        type: 'test:pass',
        data: {
          nesting: 1,
          name: 'ok-sub',
          testNumber: 1,
          details: { duration_ms: 1, type: 'test' },
        },
      },
      { type: 'test:diagnostic', data: { nesting: 1, message: '--- end-\x00' } },
      {
        type: 'test:fail',
        data: {
          nesting: 0,
          name: 'outer',
          testNumber: 1,
          file: "/work/it's.js",
          line: 2,
          column: 3,
          details: { duration_ms: 2, type: 'test', error: err },
        },
      },
    ];
    let xml = '';
    for await (const c of reporters.junit(nodeStream.Readable.from(events))) xml += c;
    expect(xml).toContain('failures="1"');
    expect(xml).toContain('<failure type="testCodeFailure"');
    expect(xml).toContain('parent  boom');
    expect(xml).not.toContain('\x01');
    expect(xml).not.toContain('\x00');
    const commentMatch = /<!--([\s\S]*?)-->/.exec(xml);
    expect(commentMatch).not.toBeNull();
    expect(commentMatch?.[1]).not.toContain('--');

    let tap = '';
    for await (const c of reporters.tap(nodeStream.Readable.from(events))) tap += c;
    expect(tap).toContain("location: '/work/it''s.js:2:3'");
  });

  it('extracts locations from guest: and published http ESM frames and skips eval virtuals', () => {
    const guestFn = new Function(
      'extract',
      'return extract();\n//# sourceURL=guest:/work/my%20test.cjs',
    ) as (fn: typeof extractCallerLocation) => ReturnType<typeof extractCallerLocation>;
    const gloc = guestFn(extractCallerLocation);
    expect(gloc.file).toBe('/work/my test.cjs');
    expect(gloc.line).toBe(1);

    const esmFn = new Function(
      'extract',
      'return extract();\n//# sourceURL=http://localhost:4740/__modules__/u/1/h/gabc/file%3A%2F%2F%2Fwork%2Fa.test.mjs%3FtestRun%3D1',
    ) as typeof guestFn;
    expect(esmFn(extractCallerLocation).file).toBe('/work/a.test.mjs');

    const evalFn = new Function(
      'extract',
      'return extract();\n//# sourceURL=guest:/work/%5Bworker%20eval%5D',
    ) as typeof guestFn;
    expect(evalFn(extractCallerLocation).file).toBeUndefined();

    // A user prepareStackTrace that does not rewrite lines must not suppress the -2 unwrap.
    const prevPrepare = (Error as unknown as Record<string, unknown>).prepareStackTrace;
    (Error as unknown as Record<string, unknown>).prepareStackTrace = (
      _err: Error,
      sites: ReadonlyArray<{ toString(): string }>,
    ) => `Custom\n${sites.map((s) => `    at ${s}`).join('\n')}`;
    try {
      expect(guestFn(extractCallerLocation).line).toBe(1);
    } finally {
      if (prevPrepare === undefined) Reflect.deleteProperty(Error, 'prepareStackTrace');
      else (Error as unknown as Record<string, unknown>).prepareStackTrace = prevPrepare;
    }
  });
});

describe('run/mock/reporter follow-up regressions', () => {
  type RunApi = (opts?: unknown) => AsyncIterable<{ type: string; data: Record<string, unknown> }>;
  type TestApi = ((name: string, fn: () => unknown) => Promise<void>) & {
    run: RunApi;
    mock: {
      module?: unknown;
      timers: {
        enable: (o?: unknown) => void;
        tick: (ms?: number) => void;
        runAll: () => void;
        reset: () => void;
      };
    };
  };

  it('keeps isolation:process intra-file serial, swaps argv by default, exposes lazy mock.module, disables timeout:0 and resets /g patterns', async () => {
    const env = makeEnv({ execArgv: ['--test-timeout=5'] });
    env.proc.argv = ['node', '/runner.js', 'leak'];
    const testMod = env.target.test as TestApi;
    expect('module' in testMod.mock).toBe(false);

    const order: string[] = [];
    let seenArgv: unknown;
    let seenModule = false;
    const origLoad = env.deps.loadModule;
    env.deps.loadModule = (id: string) => {
      if (id === '/work/a.cjs') {
        seenArgv = [...env.proc.argv];
        seenModule = typeof testMod.mock.module === 'function';
        void testMod('foo-1', async () => {
          order.push('1s');
          await new Promise<void>((r) => setTimeout(r, 25));
          order.push('1e');
        });
        void testMod('foo-2', async () => {
          order.push('2s');
          await new Promise<void>((r) => setTimeout(r, 1));
          order.push('2e');
        });
        return {};
      }
      return origLoad(id);
    };

    const runOnce = async (opts: Record<string, unknown>) => {
      let ok = false;
      let pass = 0;
      for await (const ev of testMod.run(opts)) {
        if (ev.type === 'test:summary' && ev.data.file === undefined) {
          ok = ev.data.success === true;
          pass = (ev.data.counts as { pass: number }).pass;
        }
      }
      return { ok, pass };
    };

    const first = await runOnce({
      files: ['/work/a.cjs'],
      concurrency: 4,
      execArgv: ['--experimental-test-module-mocks', '--test-timeout=0'],
      testNamePatterns: /foo/g,
    });
    expect(first).toEqual({ ok: true, pass: 2 });
    expect(order).toEqual(['1s', '1e', '2s', '2e']);
    expect(seenArgv).toEqual(['node', '/work/a.cjs']);
    expect(seenModule).toBe(true);
    expect('module' in testMod.mock).toBe(false);
    expect(env.proc.argv).toEqual(['node', '/runner.js', 'leak']);
    expect(env.proc.execArgv).toEqual(['--test-timeout=5']);

    // isolation: none forwards concurrency; explicit timeout:0 also disables parent 5ms timeout.
    order.length = 0;
    const second = await runOnce({
      files: ['/work/a.cjs'],
      isolation: 'none',
      concurrency: 4,
      timeout: 0,
    });
    expect(second).toEqual({ ok: true, pass: 2 });
    expect(order).toEqual(['1s', '2s', '2e', '1e']);
  });

  it('does not rerun importFile when a cjs file or already-executed ambiguous file hits require-of-ESM', async () => {
    const env = makeEnv();
    env.files.set('/work/ambig.js', 'require("./dep.mjs");');
    const testMod = env.target.test as TestApi;
    let loadCalls = 0;
    let importCalls = 0;
    const origLoad = env.deps.loadModule;
    env.deps.loadModule = (id: string) => {
      if (id === '/work/definite.cjs' || id === '/work/ambig.js' || id === '/work/early.js') {
        loadCalls += 1;
        if (id === '/work/ambig.js') {
          void testMod('registered-before-throw', () => {});
        }
        const err = Object.assign(
          new Error('Native addons and synchronous require of ESM are not supported'),
          { code: 'ENOSYS' },
        );
        if (id === '/work/early.js') {
          err.stack = 'Error\n    at guest:/work/early.js:3:1';
        }
        throw err;
      }
      return origLoad(id);
    };
    env.deps.importModule = async () => {
      importCalls += 1;
      return {};
    };
    let fails = 0;
    for await (const ev of testMod.run({
      files: ['/work/definite.cjs', '/work/ambig.js', '/work/early.js'],
    })) {
      if (ev.type === 'test:fail') fails += 1;
    }
    expect(loadCalls).toBe(3);
    expect(importCalls).toBe(0);
    expect(fails).toBe(3);
  });

  it('preserves interval registration order and closes cross-instance disjoint timer handles cleanly', () => {
    const env1 = makeEnv();
    const env2 = makeEnv();
    const t1 = (env1.target.test as TestApi).mock.timers;
    const t2 = (env2.target.test as TestApi).mock.timers;

    t1.enable({ apis: ['setTimeout', 'setInterval', 'setImmediate'] });
    try {
      const out: string[] = [];
      const iv = setInterval(() => out.push('iv'), 5);
      setTimeout(() => out.push('to'), 20);
      t1.runAll();
      expect(out.splice(0)).toEqual(['iv', 'iv', 'iv', 'iv', 'to']);
      clearInterval(iv);

      const a = setInterval(() => out.push('a'), 2);
      const b = setInterval(() => out.push('b'), 3);
      t1.tick(6);
      expect(out.splice(0)).toEqual(['a', 'b', 'a', 'a', 'b']);
      clearInterval(a);
      clearInterval(b);

      // Immediate refresh inside callback is ignored and does not chase iteration cap.
      let imRuns = 0;
      const im = setImmediate(() => {
        imRuns += 1;
        (im as unknown as { refresh: () => void }).refresh();
      });
      t1.tick(0);
      expect(imRuns).toBe(1);
    } finally {
      t1.reset();
    }

    t1.enable({ apis: ['setTimeout'] });
    t2.enable({ apis: ['setInterval'] });
    try {
      let toRuns = 0;
      let ivRuns = 0;
      setTimeout(() => {
        toRuns += 1;
      }, 5);
      const ivHandle = setInterval(() => {
        ivRuns += 1;
      }, 5) as unknown as { refresh: () => void; [Symbol.toPrimitive]: () => number };
      clearTimeout(ivHandle as unknown as ReturnType<typeof setTimeout>);
      ivHandle.refresh();
      t1.tick(10);
      t2.tick(10);
      expect(toRuns).toBe(1);
      expect(ivRuns).toBe(0);

      // Numeric cross-instance clear also resolves to inner owner without colliding with outer.
      let toRuns2 = 0;
      let ivRuns2 = 0;
      setTimeout(() => {
        toRuns2 += 1;
      }, 5);
      const iv2 = setInterval(() => {
        ivRuns2 += 1;
      }, 5) as unknown as { [Symbol.toPrimitive]: () => number };
      clearTimeout(+iv2 as unknown as ReturnType<typeof setTimeout>);
      t1.tick(10);
      t2.tick(10);
      expect(toRuns2).toBe(1);
      expect(ivRuns2).toBe(0);
    } finally {
      t2.reset();
      t1.reset();
    }
  });

  it('rejects reporter/destination count mismatches and escapes bare CR in tap', async () => {
    const bad1 = makeEnv({ execArgv: ['--test-reporter=tap', '--test-reporter=spec'] });
    expect(() => bad1.target.test).toThrow(/--test-reporter-destination/);
    const bad2 = makeEnv({ execArgv: ['--test-reporter-destination=stdout'] });
    expect(() => bad2.target.test).toThrow(/--test-reporter-destination/);

    const env = makeEnv();
    const reporters = env.target['test/reporters'] as {
      tap: (src: AsyncIterable<unknown>) => AsyncIterable<string>;
    };
    let out = '';
    for await (const c of reporters.tap(
      nodeStream.Readable.from([
        {
          type: 'test:pass',
          data: {
            nesting: 0,
            name: 'a\rb',
            testNumber: 1,
            file: '/work/c\rd.js',
            line: 1,
            column: 1,
            details: { duration_ms: 0, type: 'test' },
          },
        },
      ]),
    )) {
      out += c;
    }
    expect(out).not.toContain('\r');
    expect(out).toContain('ok 1 - a b');
  });

  it('exposes t.assert mock matchers, filtered keys, MockDate metadata, and mock.property lifecycle', async () => {
    const env = makeEnv();
    const testMod = env.target.test as (name: string, fn: (t: unknown) => unknown) => Promise<void>;

    let failureMsg = '';
    await testMod('assert + property + date', async (rawT: unknown) => {
      const t = rawT as {
        plan: (n: number) => void;
        assert: Record<string, (...args: unknown[]) => unknown>;
        mock: {
          fn: () => ((...args: unknown[]) => unknown) & { mock: Record<string, unknown> };
          property: (
            obj: unknown,
            prop: PropertyKey,
            val?: unknown,
          ) => {
            mock: {
              accesses: Array<{ type: string; value: unknown }>;
              accessCount: () => number;
              mockImplementation: (v: unknown) => void;
              mockImplementationOnce: (v: unknown, onAccess?: number) => void;
              resetAccesses: () => void;
              restore: () => void;
            };
          };
          timers: {
            enable: (opts?: unknown) => void;
            reset: () => void;
          };
        };
      };

      for (const excluded of ['AssertionError', 'CallTracker', 'strict', 'Assert', 'options']) {
        expect(Object.keys(t.assert)).not.toContain(excluded);
      }

      t.plan(5);
      const fn = t.mock.fn();
      expect(() => t.assert.called(fn)).toThrow(/Expected mock function to have been called/);
      expect(() => t.assert.called({})).toThrow(/mock function/);
      expect(() => t.assert.callCount(fn, -1)).toThrow(/out of range/);
      expect(() => t.assert.nthCalledWith(fn, 0, 1)).toThrow(/out of range/);
      fn(1, { ok: true });
      t.assert.called(fn);
      t.assert.callCount(fn, 1);
      t.assert.nthCalledWith(fn, 1, 1, { ok: true });
      t.assert.lastCalledWith(fn, 1, { ok: true });
      expect(() => t.assert.lastCalledWith(fn, 2)).toThrow(/Expected call 1 of mock function/);

      const sym = Symbol('tag');
      const box: Record<PropertyKey, unknown> = { a: 10, [sym]: 'x' };
      const prop = t.mock.property(box, 'a', 20);
      expect(box.a).toBe(20);
      prop.mock.mockImplementation(99);
      expect(box.a).toBe(99);
      expect(prop.mock.accessCount()).toBe(3);
      prop.mock.mockImplementationOnce(42);
      expect(box.a).toBe(42);
      expect(box.a).toBe(99);
      expect(() => prop.mock.mockImplementationOnce(1, 0)).toThrow(/out of range/);
      prop.mock.resetAccesses();
      expect(prop.mock.accessCount()).toBe(0);
      prop.mock.restore();
      expect(box.a).toBe(10);

      const symProp = t.mock.property(box, sym, undefined);
      expect(box[sym]).toBeUndefined();
      symProp.mock.restore();
      expect(box[sym]).toBe('x');

      const ro: Record<string, unknown> = {};
      Object.defineProperty(ro, 'fixed', { value: 1, writable: false, configurable: true });
      t.mock.property(ro, 'fixed', 2);
      expect(() => {
        ro.fixed = 3;
      }).toThrow(/cannot be set/);

      t.mock.timers.enable({ apis: ['Date'], now: 500 });
      try {
        expect((Date as unknown as { isMock?: boolean }).isMock).toBe(true);
        expect(Date.toString()).toBe('function Date() { [native code] }');
        const env2 = makeEnv();
        const t2 = env2.target.test as {
          mock: { timers: { enable: (opts?: unknown) => void; reset: () => void } };
        };
        try {
          t2.mock.timers.enable({ apis: ['Date'] });
        } catch (err) {
          failureMsg = err instanceof Error ? err.message : String(err);
        }
      } finally {
        t.mock.timers.reset();
      }
      t.assert.ok(true);
    });

    await env.waitForIdle();
    expect(failureMsg).toContain('Date is already being mocked!');
    expect(env.stdout.join('')).toContain('ok 1 - assert + property + date');
  });
});
