import { EventEmitter } from 'events';
import * as nodeAssertStrict from 'node:assert/strict';
import * as nodeStream from 'node:stream';
import * as nodeUtil from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  type TestRunnerBuiltinsDeps,
  registerTestRunnerBuiltins,
} from '../../src/builtins/test-runner';

interface MiniContext {
  name: string;
  signal: AbortSignal;
  error: (Error & { failureType?: string; cause?: unknown }) | null;
  passed: boolean;
  assert: { ok: (v: unknown) => void; strictEqual: (a: unknown, b: unknown) => void };
  test: (name: string, optsOrFn?: unknown, fn?: unknown) => Promise<void>;
  before: (
    fn: (ctx: MiniContext, done?: (err?: unknown) => void) => unknown,
    opts?: unknown,
  ) => void;
  after: (fn: (ctx: MiniContext) => unknown, opts?: unknown) => void;
  beforeEach: (fn: (ctx: MiniContext) => unknown, opts?: unknown) => void;
  afterEach: (fn: (ctx: MiniContext) => unknown, opts?: unknown) => void;
  plan: (n: number, opts?: { wait?: boolean | number }) => void;
  skip: (msg?: string) => void;
  todo: (msg?: string) => void;
  runOnly: (v?: boolean) => void;
  diagnostic: (msg: string) => void;
  waitFor: (
    cond: () => unknown,
    opts?: { timeout?: number; interval?: number },
  ) => Promise<unknown>;
}

type TestFn = ((name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>) & {
  only: (name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>;
  skip: (name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>;
  todo: (name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>;
  describe: ((name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>) & {
    only: (name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>;
    skip: (name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>;
    todo: (name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>;
  };
  it: TestFn;
  before: (fn: unknown, opts?: unknown) => void;
  after: (fn: unknown, opts?: unknown) => void;
  beforeEach: (fn: unknown, opts?: unknown) => void;
  afterEach: (fn: unknown, opts?: unknown) => void;
  run: (opts?: Record<string, unknown>) => AsyncIterable<{
    type: string;
    data: Record<string, unknown>;
  }> & { compose: (rep: unknown) => AsyncIterable<string> };
};

interface Env {
  testMod: TestFn;
  reporters: Record<string, unknown>;
  deps: TestRunnerBuiltinsDeps;
  processObj: EventEmitter & { exitCode?: number; execArgv: string[] };
  stdout: () => string;
  retained: () => number;
  waitForIdle: () => Promise<void>;
  flushExit: () => Promise<string>;
}

function makeEnv(execArgv: string[] = []): Env {
  const chunks: string[] = [];
  let retained = 0;
  const idleWaiters: Array<() => void> = [];
  const processObj = Object.assign(new EventEmitter(), {
    exitCode: undefined as number | undefined,
    execArgv,
    argv: ['node'],
    stdout: {
      isTTY: false,
      write(chunk: string): boolean {
        chunks.push(String(chunk));
        return true;
      },
    },
    stderr: { isTTY: false, write: () => true },
  });
  const target: Record<string, unknown> = {};
  const deps: TestRunnerBuiltinsDeps = {
    process: processObj,
    fs: {
      readdirSync: () => [],
      readFileSync: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    },
    cwd: () => '/work',
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (t) => globalThis.clearTimeout(t as ReturnType<typeof setTimeout>),
    setInterval: (fn, delay, ...args) =>
      globalThis.setInterval(fn, typeof delay === 'number' ? delay : 1, ...args),
    clearInterval: (t) => globalThis.clearInterval(t as ReturnType<typeof setInterval>),
    setImmediate: (fn, ...args) => globalThis.setImmediate(fn, ...args),
    clearImmediate: (t) => globalThis.clearImmediate(t as ReturnType<typeof setImmediate>),
    hrtimeNs: () => process.hrtime.bigint(),
    retain: () => {
      retained += 1;
    },
    release: () => {
      retained -= 1;
      if (retained === 0) {
        while (idleWaiters.length > 0) idleWaiters.shift()?.();
      }
    },
    loadModule: (id: string) => {
      const bare = id.startsWith('node:') ? id.slice(5) : id;
      if (bare === 'assert/strict' || bare === 'assert') return nodeAssertStrict;
      if (bare === 'os') return { hostname: () => 'localhost' };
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
    isEvaluating: () => false,
  };
  registerTestRunnerBuiltins(target, deps);
  const waitForIdle = async (): Promise<void> => {
    for (let i = 0; i < 3; i += 1) {
      if (retained === 0) {
        await new Promise<void>((r) => setImmediate(r));
        if (retained === 0) return;
      }
      await new Promise<void>((r) => idleWaiters.push(r));
    }
  };
  return {
    testMod: target.test as TestFn,
    reporters: target['test/reporters'] as Record<string, unknown>,
    deps,
    processObj,
    stdout: () => chunks.join(''),
    retained: () => retained,
    waitForIdle,
    flushExit: async () => {
      await waitForIdle();
      for (let i = 0; i < 5; i += 1) {
        if (processObj.listenerCount('beforeExit') === 0) break;
        processObj.emit('beforeExit', processObj.exitCode ?? 0);
        await waitForIdle();
      }
      return chunks.join('');
    },
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    if (typeof t === 'object' && t !== null && 'unref' in t && typeof t.unref === 'function') {
      t.unref();
    }
  });

describe('node:test harness hooks, cancellation, todo/skip inheritance and counting', () => {
  it('runs root before/after around top-level work and passes SuiteContext to suite before/after', async () => {
    const env = makeEnv();
    const order: string[] = [];
    env.testMod.before((ctx: Record<string, unknown>) => {
      order.push(`root-before:${String(ctx.name)}:${typeof ctx.assert}`);
    });
    env.testMod.after((ctx: Record<string, unknown>) => {
      order.push(`root-after:${String(ctx.name)}`);
    });
    void env.testMod('plain', () => {
      order.push('plain');
    });
    void env.testMod.describe('suite', () => {
      env.testMod.before((ctx: Record<string, unknown>) => {
        order.push(`suite-before:${'assert' in ctx}:${'test' in ctx}:${String(ctx.name)}`);
      });
      env.testMod.after((ctx: Record<string, unknown>) => {
        order.push(`suite-after:${'assert' in ctx}`);
      });
      void env.testMod.it('inner', () => {
        order.push('inner');
      });
    });

    const out = await env.flushExit();
    expect(order).toEqual([
      'root-before:<root>:object',
      'plain',
      'suite-before:false:false:suite',
      'inner',
      'suite-after:false',
      'root-after:<root>',
    ]);
    expect(out).toContain('# tests 2');
    expect(out).toContain('# suites 1');
    expect(out).toContain('# pass 2');
    expect(env.processObj.exitCode).toBeUndefined();
    expect(env.retained()).toBe(0);
  });

  it('cancels queued suite descendants on before failure and discovery error', async () => {
    const env = makeEnv();
    const afters: string[] = [];
    void env.testMod.describe('d-before', () => {
      env.testMod.before(() => {
        throw new Error('bf');
      });
      env.testMod.after(() => {
        afters.push('d-before-after');
      });
      void env.testMod.it('queued', () => {
        throw new Error('should not run');
      });
    });
    void env.testMod.describe('d-disc', () => {
      env.testMod.after(() => {
        afters.push('d-disc-after');
      });
      void env.testMod.it('queued-disc', () => {});
      throw new Error('disc-boom');
    });

    const out = await env.flushExit();
    expect(afters).toEqual(['d-before-after', 'd-disc-after']);
    expect(out).toContain('not ok 1 - queued');
    expect(out).toContain("failureType: 'cancelledByParent'");
    expect(out).toContain('test did not finish before its parent and was cancelled');
    expect(out).toContain('    1..1');
    expect(out).toContain("failureType: 'hookFailed'");
    expect(out).toContain('"disc-boom"');
    expect(out).toContain('# cancelled 2');
    expect(out).toContain('# fail 0');
    expect(env.processObj.exitCode).toBe(1);
  });

  it('fails t.before errors with no subtests and awaits in-flight before across parallel subtests', async () => {
    const env = makeEnv();
    void env.testMod('tb-no-sub-sync', async (t: MiniContext) => {
      t.before(() => {
        throw new Error('boom-sync');
      });
    });
    void env.testMod('tb-no-sub-async', async (t: MiniContext) => {
      t.before(async () => {
        await sleep(10);
        throw new Error('boom-async');
      });
    });
    const seen: string[] = [];
    void env.testMod('tb-concurrent', { concurrency: true }, async (t: MiniContext) => {
      let ready = false;
      t.before(async () => {
        await sleep(15);
        ready = true;
      });
      await Promise.all([
        t.test('s1', () => {
          seen.push(`s1:${ready}`);
        }),
        t.test('s2', () => {
          seen.push(`s2:${ready}`);
        }),
      ]);
    });

    const out = await env.flushExit();
    expect(out).toContain('not ok 1 - tb-no-sub-sync');
    expect(out).toContain('"boom-sync"');
    expect(out).toContain('not ok 2 - tb-no-sub-async');
    expect(out).toContain('"boom-async"');
    expect(out).toContain('ok 3 - tb-concurrent');
    expect(seen.sort()).toEqual(['s1:true', 's2:true']);
    expect(env.processObj.exitCode).toBe(1);
  });

  it('inherits todo from ancestor suites/tests, counts mid-body skip/todo and empty-string directives', async () => {
    const env = makeEnv();
    void env.testMod.describe.todo('dtodo', () => {
      void env.testMod.it('x', () => {
        throw new Error('known');
      });
    });
    void env.testMod('skip-mid', (t: MiniContext) => {
      t.skip('because');
    });
    void env.testMod('todo-mid', (t: MiniContext) => {
      t.todo();
      throw new Error('wip');
    });
    let emptySkipRan = false;
    void env.testMod('empty-skip', { skip: '' }, () => {
      emptySkipRan = true;
    });
    void env.testMod.describe('empty-skip-suite', { skip: '' }, () => {
      emptySkipRan = true;
      void env.testMod.it('never', () => {});
    });
    void env.testMod('normal', () => {});

    const out = await env.flushExit();
    expect(emptySkipRan).toBe(false);
    expect(out).toContain('not ok 1 - x # TODO');
    expect(out).toContain('ok 1 - dtodo # TODO');
    expect(out).toContain('ok 2 - skip-mid # SKIP because');
    expect(out).toContain('not ok 3 - todo-mid # TODO');
    expect(out).toContain('ok 4 - empty-skip # SKIP');
    expect(out).toContain('# tests 5');
    expect(out).toContain('# suites 2');
    expect(out).toContain('# pass 1');
    expect(out).toContain('# fail 0');
    expect(out).toContain('# skipped 2');
    expect(out).toContain('# todo 2');
    expect(env.processObj.exitCode).toBeUndefined();
  });
});

describe('node:test only filtering, ordering, async discovery and deferred summary', () => {
  it('applies implied only without --test-only, runs unflagged descendants, and activates ancestor of nested only', async () => {
    const env = makeEnv();
    const ran: string[] = [];
    void env.testMod('excluded-top', () => {
      ran.push('excluded-top');
    });
    void env.testMod.describe('d-wrap', () => {
      void env.testMod.it('excluded-sib', () => {
        ran.push('excluded-sib');
      });
      void env.testMod.it.only('selected', async (t: MiniContext) => {
        ran.push('selected');
        await t.test('sub-unflagged', () => {
          ran.push('sub-unflagged');
        });
      });
    });
    void env.testMod.describe.only('d-only', () => {
      void env.testMod.it('child-of-only', () => {
        ran.push('child-of-only');
      });
    });
    void env.testMod.describe('d-excluded', () => {
      env.testMod.before(() => {
        ran.push('excluded-before');
      });
      void env.testMod.it('never', () => {
        ran.push('never');
      });
    });

    const out = await env.flushExit();
    expect(ran).toEqual(['selected', 'sub-unflagged', 'child-of-only']);
    expect(out).not.toContain('excluded');
    expect(out).toContain('# tests 3');
    expect(out).toContain('# suites 2');
    expect(out).toContain('# skipped 0');
  });

  it('does not cascade defaultOnlyMode into descendants of a selected only when --test-only is set', async () => {
    const env = makeEnv(['--test-only']);
    const ran: string[] = [];
    void env.testMod('plain', () => {
      ran.push('plain');
    });
    void env.testMod.only('picked', async (t: MiniContext) => {
      ran.push('picked');
      await t.test('inner', () => {
        ran.push('inner');
      });
    });
    const out = await env.flushExit();
    expect(ran).toEqual(['picked', 'inner']);
    expect(out).toContain('# tests 2');
    expect(out).toContain('# skipped 0');
  });

  it('serializes unawaited subtests by default and orders concurrent output for tap/spec/junit', async () => {
    const env = makeEnv();
    const order: string[] = [];
    void env.testMod('serial-parent', async (t: MiniContext) => {
      const p1 = t.test('slow', async () => {
        order.push('a1');
        await sleep(20);
        order.push('a2');
      });
      const p2 = t.test('fast', () => {
        order.push('b1');
      });
      await Promise.all([p1, p2]);
    });
    const out = await env.flushExit();
    expect(order).toEqual(['a1', 'a2', 'b1']);
    expect(out.indexOf('ok 1 - slow')).toBeLessThan(out.indexOf('ok 2 - fast'));

    const runEnv = makeEnv();
    const concOrder: string[] = [];
    const origLoad = runEnv.deps.loadModule;
    runEnv.deps.loadModule = (id: string, parent?: string) => {
      if (id === '/work/conc.cjs') {
        void runEnv.testMod('conc', { concurrency: true }, async (t: MiniContext) => {
          await Promise.all([
            t.test('slow', async () => {
              await sleep(60);
              concOrder.push('slow-done');
            }),
            t.test('fast', async () => {
              await sleep(2);
              concOrder.push('fast-done');
            }),
          ]);
        });
        return {};
      }
      return origLoad(id, parent);
    };

    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    for await (const ev of runEnv.testMod.run({ files: ['/work/conc.cjs'] })) {
      events.push(ev);
    }
    expect(concOrder).toEqual(['fast-done', 'slow-done']);
    const startPass = events
      .filter((e) => e.type === 'test:start' || e.type === 'test:pass')
      .map((e) => `${e.type}:${String(e.data.name)}`);
    expect(startPass).toEqual([
      'test:start:conc',
      'test:start:slow',
      'test:pass:slow',
      'test:start:fast',
      'test:pass:fast',
      'test:pass:conc',
    ]);

    const collect = async (rep: unknown): Promise<string> => {
      let buf = '';
      const composed = nodeStream.Readable.from(events).compose(
        rep as Parameters<nodeStream.Readable['compose']>[0],
      );
      for await (const chunk of composed) buf += String(chunk);
      return buf;
    };
    const junitOut = await collect(runEnv.reporters.junit);
    expect(junitOut).toContain('<testsuite name="conc"');
    expect(junitOut).toContain('tests="2"');
    expect(junitOut.indexOf('name="slow"')).toBeLessThan(junitOut.indexOf('name="fast"'));
  });

  it('scopes it/beforeEach after await in async describe and keeps file harness active through drain', async () => {
    const env = makeEnv();
    const log: string[] = [];
    env.deps.importModule = async (spec: string) => {
      if (spec.startsWith('/work/async-desc.mjs')) {
        void env.testMod.describe('da', async () => {
          void env.testMod.it('before-await', () => {
            log.push('before-await');
          });
          await sleep(10);
          env.testMod.beforeEach(() => {
            log.push('be');
          });
          void env.testMod.it('after-await', async () => {
            log.push('after-await');
            await sleep(5);
            await env.testMod('dynamic-global', () => {
              log.push('dynamic-global');
            });
          });
        });
        void env.testMod.describe('bad-async', async () => {
          await Promise.resolve();
          throw new Error('async-build-fail');
        });
        return {};
      }
      throw new Error(`unexpected ${spec}`);
    };

    const outcomes: string[] = [];
    let finalSummary: Record<string, unknown> | undefined;
    for await (const ev of env.testMod.run({ files: ['/work/async-desc.mjs'] })) {
      if (ev.type === 'test:pass' || ev.type === 'test:fail') {
        outcomes.push(`${ev.type}:${String(ev.data.nesting)}:${String(ev.data.name)}`);
      } else if (ev.type === 'test:summary' && ev.data.file === undefined) {
        finalSummary = ev.data;
      }
    }
    expect(log).toEqual(['be', 'before-await', 'be', 'after-await', 'be', 'dynamic-global']);
    expect(outcomes).toEqual([
      'test:pass:1:before-await',
      'test:pass:2:dynamic-global',
      'test:pass:1:after-await',
      'test:pass:0:da',
      'test:fail:0:bad-async',
    ]);
    expect(finalSummary?.success).toBe(false);
    // Nothing leaked to the default harness stdout sink.
    await env.waitForIdle();
    expect(env.stdout()).toBe('');
  });

  it('serializes concurrent run() invocations and emits a single deferred summary after late registration', async () => {
    const env = makeEnv();
    const origLoad = env.deps.loadModule;
    env.deps.loadModule = (id: string, parent?: string) => {
      if (id === '/work/one.cjs') {
        void env.testMod('one', async () => {
          await sleep(10);
        });
        return {};
      }
      if (id === '/work/two.cjs') {
        void env.testMod('two', () => {});
        return {};
      }
      return origLoad(id, parent);
    };
    const drain = async (file: string): Promise<string[]> => {
      const names: string[] = [];
      for await (const ev of env.testMod.run({ files: [file] })) {
        if (ev.type === 'test:pass') names.push(String(ev.data.name));
      }
      return names;
    };
    const [r1, r2] = await Promise.all([drain('/work/one.cjs'), drain('/work/two.cjs')]);
    expect(r1).toEqual(['one']);
    expect(r2).toEqual(['two']);

    const tlaEnv = makeEnv();
    void tlaEnv.testMod('first', () => {});
    await tlaEnv.waitForIdle();
    expect(tlaEnv.stdout()).not.toContain('1..1');
    await sleep(10);
    void tlaEnv.testMod('second', () => {});
    const out = await tlaEnv.flushExit();
    expect(out.match(/^1\.\.\d+$/gm)).toEqual(['1..2']);
    expect(out.match(/# tests \d+/g)).toEqual(['# tests 2']);
  });
});

describe('node:test plan, abort, timeout budgets, waitFor, callbacks and uncaught handling', () => {
  it('counts subtests toward t.plan and does not impose a 1000ms fallback on wait:true', async () => {
    const env = makeEnv();
    void env.testMod('plan-sub', async (t: MiniContext) => {
      t.plan(2);
      t.assert.ok(true);
      await t.test('sub', () => {});
    });
    void env.testMod('plan-wait-long', (t: MiniContext) => {
      t.plan(1, { wait: true });
      setTimeout(() => {
        t.assert.ok(true);
      }, 1100);
    });
    void env.testMod('plan-wait-timeout', (t: MiniContext) => {
      t.plan(2, { wait: 15 });
      t.assert.ok(true);
    });

    const out = await env.flushExit();
    expect(out).toContain('ok 1 - plan-sub');
    expect(out).toContain('ok 2 - plan-wait-long');
    expect(out).toContain('not ok 3 - plan-wait-timeout');
    expect(out).toContain('plan timed out after 15ms with 1 assertions when expecting 2');
  });

  it('races mid-test abort with testAborted and unhooks shared signal listeners on completion', async () => {
    const env = makeEnv();
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('nope')), 20);
    const start = Date.now();
    void env.testMod('mid-abort', { signal: ac.signal }, async () => {
      await sleep(1000);
    });
    const pre = new AbortController();
    pre.abort(new Error('already'));
    void env.testMod('pre-abort', { signal: pre.signal }, () => {
      throw new Error('unreachable');
    });

    const out = await env.flushExit();
    expect(Date.now() - start).toBeLessThan(800);
    expect(out).toContain("failureType: 'testAborted'");
    expect(out).toContain('"nope"');
    expect(out).toContain('"already"');
    expect(out).toContain('# cancelled 2');
    expect(out).toContain('# fail 0');

    // Listener cleanup check on a long-lived signal.
    const shared = new AbortController();
    let adds = 0;
    let removes = 0;
    const origAdd = shared.signal.addEventListener.bind(shared.signal);
    const origRemove = shared.signal.removeEventListener.bind(shared.signal);
    shared.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
      adds += 1;
      return origAdd(...args);
    }) as AbortSignal['addEventListener'];
    shared.signal.removeEventListener = ((
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      removes += 1;
      return origRemove(...args);
    }) as AbortSignal['removeEventListener'];

    const env2 = makeEnv();
    void env2.testMod('ok-with-signal', { signal: shared.signal }, () => {});
    await env2.flushExit();
    expect(adds).toBe(1);
    expect(removes).toBe(1);
  });

  it('enforces suite total timeout and isolates hook timeout abort/failureType', async () => {
    const env = makeEnv();
    void env.testMod.describe('d', { timeout: 200 }, () => {
      void env.testMod.it('i', async () => {
        await sleep(130);
      });
      void env.testMod.it('j', async () => {
        await sleep(130);
      });
    });

    const out = await env.flushExit();
    expect(out).toContain('ok 1 - i');
    expect(out).toContain('not ok 2 - j');
    expect(out).toContain("failureType: 'cancelledByParent'");
    expect(out).toContain('not ok 1 - d');
    expect(out).toContain("failureType: 'testTimeoutFailure'");
    expect(out).toContain('test timed out after 200ms');

    const env2 = makeEnv();
    let afterEachAborted: boolean | undefined;
    let afterEachType: string | undefined;
    env2.testMod.beforeEach(
      async () => {
        await sleep(200);
      },
      { timeout: 20 },
    );
    env2.testMod.afterEach((ctx: MiniContext) => {
      afterEachAborted = ctx.signal.aborted;
      afterEachType = ctx.error?.failureType;
    });
    void env2.testMod('hook-to', () => {
      throw new Error('body should not run');
    });
    const out2 = await env2.flushExit();
    expect(afterEachAborted).toBe(false);
    expect(afterEachType).toBe('hookFailed');
    expect(out2).toContain("failureType: 'hookFailed'");
    expect(out2).toContain('failed running beforeEach hook');
  });

  it('races waitFor condition against timeout and abort, and surfaces failure as testCodeFailure', async () => {
    const env = makeEnv();
    const start = Date.now();
    void env.testMod('wf-hang', async (t: MiniContext) => {
      await t.waitFor(
        async () => {
          await sleep(800);
          return 'ok';
        },
        { timeout: 25, interval: 200 },
      );
    });
    const out = await env.flushExit();
    expect(Date.now() - start).toBeLessThan(700);
    expect(out).toContain("failureType: 'testCodeFailure'");
    expect(out).toContain('waitFor() timed out');

    const env2 = makeEnv();
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('stop-wf')), 20);
    const start2 = Date.now();
    void env2.testMod('wf-abort', { signal: ac.signal }, async (t: MiniContext) => {
      await t.waitFor(
        () => {
          throw new Error('not yet');
        },
        { timeout: 2000, interval: 500 },
      );
    });
    const out2 = await env2.flushExit();
    expect(Date.now() - start2).toBeLessThan(800);
    expect(out2).toContain("failureType: 'testAborted'");
  });

  it('rejects async+done, double done, late subtests, and captures uncaught/unhandled with pluralized subtestsFailed', async () => {
    const env = makeEnv();
    void env.testMod('cb-async', async (_t: MiniContext, done: () => void) => {
      done();
    });
    void env.testMod('cb-twice', (_t: MiniContext, done: () => void) => {
      done();
      done();
    });
    void env.testMod('one-sub-fail', async (t: MiniContext) => {
      t.diagnostic('diag-on-parent');
      await t.test('bad', () => {
        throw new Error('x');
      });
    });
    void env.testMod('during-ue', async () => {
      setTimeout(() => {
        env.processObj.emit('uncaughtException', new Error('ue-boom'), 'uncaughtException');
      }, 10);
      await sleep(500);
    });
    let lateCtx: MiniContext | undefined;
    void env.testMod('host-late', (t: MiniContext) => {
      lateCtx = t;
    });

    await env.waitForIdle();
    expect(lateCtx).toBeDefined();
    void lateCtx?.test('too-late', () => {});
    await env.waitForIdle();
    env.processObj.emit('unhandledRejection', new Error('ur-after'), Promise.resolve());

    const out = await env.flushExit();
    expect(out).toContain("failureType: 'callbackAndPromisePresent'");
    expect(out).toContain("failureType: 'multipleCallbackInvocations'");
    expect(out).toContain('"1 subtest failed"');
    expect(out).toMatch(/^# diag-on-parent$/m);
    expect(out).toContain("failureType: 'uncaughtException'");
    expect(out).toContain('"ue-boom"');
    expect(out).toContain("failureType: 'parentAlreadyFinished'");
    expect(out).toContain('ur-after');
    expect(env.processObj.listenerCount('uncaughtException')).toBe(0);
    expect(env.processObj.listenerCount('unhandledRejection')).toBe(0);
  });

  it('supports expectFailure, option precedence/validation, getTestContext, SuiteContext props, and filePath', async () => {
    const env = makeEnv();
    const testApi = env.testMod as TestFn & {
      expectFailure: (name: unknown, optsOrFn?: unknown, fn?: unknown) => Promise<void>;
      getTestContext: () => MiniContext | undefined;
    };

    expect(testApi.getTestContext()).toBeUndefined();
    expect(() => env.testMod('empty-xfail', { expectFailure: {} }, () => {})).toThrow(
      /must not be an empty object/,
    );
    expect(() => env.testMod({ timeout: -1 })).toThrowError(
      expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }),
    );
    expect(() => env.testMod({ concurrency: 0 })).toThrowError(
      expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }),
    );
    env.testMod({ timeout: null, concurrency: null, skip: true });
    env.testMod({ timeout: Number.POSITIVE_INFINITY, concurrency: 2 ** 31, skip: true });

    let precedenceSeen = '';
    void env.testMod(
      'ignored-name',
      {
        name: 'override-name',
        fn: (t: MiniContext) => {
          precedenceSeen = t.name;
        },
      },
      () => {
        precedenceSeen = 'wrong-fn';
      },
    );

    const hookNames: Array<string | undefined> = [];
    void env.testMod.describe('ctx-suite', (sCtx: unknown) => {
      const sc = sCtx as {
        passed: boolean;
        attempt: number;
        diagnostic: (m: string) => void;
        fullName: string;
      };
      expect(typeof sc.passed).toBe('boolean');
      expect(sc.attempt).toBe(0);
      sc.diagnostic('suite-diag');

      env.testMod.beforeEach(() => {
        hookNames.push(testApi.getTestContext()?.name);
      });
      env.testMod.afterEach(() => {
        hookNames.push(testApi.getTestContext()?.name);
      });
      void env.testMod('async-ctx-test', async (t: MiniContext) => {
        expect(testApi.getTestContext()).toBe(t);
        const later = await new Promise<MiniContext | undefined>((resolve) => {
          setImmediate(() => resolve(testApi.getTestContext()));
        });
        expect(later).toBe(t);
      });
    });

    void testApi.expectFailure('xfail-throws', () => {
      throw new Error('expected boom');
    });
    void env.testMod('xfail-empty-str', { expectFailure: '' }, () => {
      throw new Error('expected');
    });
    void env.testMod('xfail-pass', { expectFailure: 'known bug' }, () => {});
    void env.testMod(
      'xfail-match-ok',
      { expectFailure: { label: 'Bug #124', match: /boom/ } },
      () => {
        throw new Error('boom');
      },
    );

    const out = await env.flushExit();
    expect(precedenceSeen).toBe('override-name');
    expect(hookNames).toEqual(['ctx-suite', 'ctx-suite']);
    expect(out).toMatch(/ok \d+ - xfail-throws # EXPECTED FAILURE/);
    expect(out).toMatch(/ok \d+ - xfail-empty-str # EXPECTED FAILURE /);
    expect(out).toMatch(/not ok \d+ - xfail-pass # EXPECTED FAILURE known bug/);
    expect(out).toContain("failureType: 'expectedFailure'");
    expect(out).toMatch(/ok \d+ - xfail-match-ok # EXPECTED FAILURE Bug \\#124/);
    expect(out).toContain('# suite-diag');
  });
});
