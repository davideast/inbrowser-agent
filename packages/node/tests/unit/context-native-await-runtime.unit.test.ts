import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAsyncContext } from '../../src/async-context';
import {
  createContextCompiler,
  describeBytes,
  replyTooLarge,
  sourceTooLarge,
} from '../../src/context-compiler';
import { LimitError } from '../../src/errors';
import { createLifecycle } from '../../src/process-lifecycle';
import {
  DEFAULT_RESOURCE_POLICY,
  installResourcePolicy,
  resolveResourcePolicy,
} from '../../src/resource-policy';
import { functionKind, setLoweredFunctionKind } from '../../src/util-inspect';

const SavedPromise = globalThis.Promise;
const savedPromiseDesc = Object.getOwnPropertyDescriptor(globalThis, 'Promise')!;
const savedThenDesc = Object.getOwnPropertyDescriptor(SavedPromise.prototype, 'then')!;
const savedQueueMicrotask = globalThis.queueMicrotask;
const savedMessageChannelDesc = Object.getOwnPropertyDescriptor(globalThis, 'MessageChannel');
const savedBroadcastChannelDesc = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
const savedPrepareStackDesc = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');

function restoreGlobals() {
  Object.defineProperty(globalThis, 'Promise', savedPromiseDesc);
  Object.defineProperty(SavedPromise.prototype, 'then', savedThenDesc);
  globalThis.queueMicrotask = savedQueueMicrotask;
  if (savedMessageChannelDesc)
    Object.defineProperty(globalThis, 'MessageChannel', savedMessageChannelDesc);
  if (savedBroadcastChannelDesc)
    Object.defineProperty(globalThis, 'BroadcastChannel', savedBroadcastChannelDesc);
  if (savedPrepareStackDesc)
    Object.defineProperty(Error, 'prepareStackTrace', savedPrepareStackDesc);
  else delete (Error as { prepareStackTrace?: unknown }).prepareStackTrace;
  setLoweredFunctionKind(() => undefined);
  installResourcePolicy(DEFAULT_RESOURCE_POLICY);
}

describe('native-await runtime execution', () => {
  let ac: ReturnType<typeof createAsyncContext>;
  let compile: ReturnType<typeof createContextCompiler>;
  const unhandled: { reason: unknown; promise: object }[] = [];
  const onUnhandled = (reason: unknown, promise: Promise<unknown>) => {
    unhandled.push({ reason, promise });
  };

  const run = (src: string, env: Record<string, unknown> = {}) => {
    const compiled = compile(src, 'test.cjs');
    const keys = Object.keys(env);
    return new Function(...keys, compiled)(...keys.map((k) => env[k]));
  };

  beforeAll(() => {
    process.on('unhandledRejection', onUnhandled);
    ac = createAsyncContext();
    compile = createContextCompiler(ac.modules);
    ac.install();
  });

  afterAll(() => {
    process.off('unhandledRejection', onUnhandled);
    restoreGlobals();
  });

  it('preserves sloppy arguments, mapped params, and unmapped callee semantics', async () => {
    expect(
      await run(
        'async function f(a) { var arguments; return arguments && arguments[0]; } return f(42);',
      ),
    ).toBe(42);
    expect(
      await run(
        'async function f(a) { var arguments; await 0; return arguments && arguments[0]; } return f(42);',
      ),
    ).toBe(42);
    expect(
      await run(
        'async function f(a = 1) { var arguments; return arguments && arguments.length; } return f(1, 2);',
      ),
    ).toBe(2);
    expect(
      await run(
        'async function f(a = 1) { var arguments; await 0; return arguments && arguments.length; } return f(1, 2);',
      ),
    ).toBe(2);
    expect(
      await run('async function f() { var arguments; return arguments[0]; } return f(7);'),
    ).toBe(7);
    expect(
      await run('async function f(a) { var a; arguments[0] = 99; return a; } return f(1);'),
    ).toBe(99);
    expect(
      await run(
        'async function f(a) { var a = 2, b = 3; await 0; arguments[0] = 55; return [a, b]; } return f(1);',
      ),
    ).toEqual([55, 3]);
    expect(
      await run(
        'async function f(a) { for (var a of [10, 20]) {} return [a, arguments[0]]; } return f(1);',
      ),
    ).toEqual([20, 20]);
    expect(
      await run(
        'async function f(a) { for await (var a of [3, 4]) {} return [a, arguments[0]]; } return f(1);',
      ),
    ).toEqual([4, 4]);
    expect(
      await run(
        'async function f(a) { "use strict"; var a; arguments[0] = 99; return a; } return f(1);',
      ),
    ).toBe(1);
    expect(
      await run(
        'async function f(a = 1) { try { return typeof arguments.callee; } catch (e) { return [e.name, f.length]; } } return f();',
      ),
    ).toEqual(['TypeError', 0]);
    expect(
      await run(
        'async function f(x, a = 1) { await 0; try { return typeof arguments.callee; } catch (e) { return [e.name, f.length]; } } return f(1);',
      ),
    ).toEqual(['TypeError', 1]);
    expect(
      await run(
        'async function* g(a = 1) { try { yield typeof arguments.callee; } catch (e) { yield [e.name, g.length]; } } return g().next().then(r => r.value);',
      ),
    ).toEqual(['TypeError', 0]);
    expect(
      await run(
        'async function* g(a) { arguments[0] = 99; yield a; } return g(1).next().then(r => r.value);',
      ),
    ).toBe(99);
    expect(
      await run(
        'async function* g(a) { "use strict"; yield this; } return g.call(undefined, 1).next().then(r => r.value);',
      ),
    ).toBeUndefined();
    expect(
      await run(
        'async function f(g) { await 0; function g() { return 1; } return [typeof g, typeof arguments[0]]; } return f(42);',
      ),
    ).toEqual(['function', 'function']);
    expect(
      await run(
        'async function f(g) { function g() { return 1; } return [typeof g, typeof arguments[0]]; } return f(42);',
      ),
    ).toEqual(['function', 'function']);
  });

  it('rejects new on async generators before evaluating default parameters', () => {
    expect(
      run(`
        let ran = false;
        async function* g(a = (ran = true, (() => { throw new RangeError('def'); })())) { yield a; }
        try { new g(); return 'no-throw'; } catch (e) { return e.name + ':' + ran; }
      `),
    ).toBe('TypeError:false');
  });

  it('matches sloppy Annex B, labeled functions, and eval completion semantics', async () => {
    expect(
      run(`
        function outer() {
          var f = 'keep';
          { async function f() { return 1; } }
          return f;
        }
        return outer();
      `),
    ).toBe('keep');
    expect(
      await run(`
        function outer() {
          var f = 'keep';
          let inner;
          { inner = [f.name, f()]; async function f() { return 7; } }
          return inner[1].then(v => [f, inner[0], v]);
        }
        return outer();
      `),
    ).toEqual(['keep', 'f', 7]);
    expect(
      await run(`
        async function f() {
          await 0;
          function g() { return 1; }
          if (true) { function g() { return 2; } }
          return g();
        }
        return f();
      `),
    ).toBe(2);
    expect(
      await run(`
        async function f() {
          await 0;
          eval('var g = 1');
          function g() { return 2; }
          return g;
        }
        return f();
      `),
    ).toBe(1);
    expect(
      run(`
        const AF = Object.getPrototypeOf(async function(){}).constructor;
        function outer() {
          async function f() { return 1; }
          if (false) function f() { return 2; }
          return f instanceof AF;
        }
        return outer();
      `),
    ).toBe(true);
    expect(
      await run(`
        async function f() {
          await 0;
          a: b: function g() { return 11; }
          var g;
          return [g.name, g()];
        }
        return f();
      `),
    ).toEqual(['g', 11]);
    expect(
      await run(`
        'use strict';
        async function* g() {
          await using r = null;
          function h() { return 1; }
          function h() { return 2; }
          var k;
          function k() { return 3; }
          yield [h(), k()];
        }
        return g().next().then(r => r.value);
      `),
    ).toEqual([2, 3]);
    expect(
      run(`return [typeof eval('async function f() {}'), eval('1; async function f() {}')];`),
    ).toEqual(['undefined', 1]);
  });

  it('executes class field ASI, Unicode Zs whitespace, new-callee parens, and sloppy CJS using/new.target', async () => {
    expect(
      await run(`
        class C {
          a = 1
          async in() { return 1; }
          b = 2
          async instanceof() { return 2; }
          c = 3
          async *inGen() { yield 3; }
          d = 4
          static\u2000async s() { return 4; }
          async m /*c*/ (x = 5) { return x; }
        }
        class D {
          a = 1
          async *in() { yield 6; }
        }
        const c = new C();
        return Promise.all([
          c.in(),
          c.instanceof(),
          c.inGen().next().then(r => r.value),
          C.s(),
          c.m(),
          new D().in().next().then(r => r.value),
        ]);
      `),
    ).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await run('async\u3000function f(a = 9) { return a; } return f();')).toBe(9);
    expect(run('return new { async m() {}, C: class { x = 1 } }.C().x;')).toBe(1);
    expect(
      await run(`
        const log = [];
        using r = { [Symbol.dispose]() { log.push('d'); } };
        var implements = 42;
        const nt = new.target;
        const o = { implements };
        async function f() { await 0; return [o.implements, nt, log.slice()]; }
        return f();
      `),
    ).toEqual([42, undefined, ['d']]);
    expect(
      await run("'use strict'; async function f() { return delete await 1; } return f();"),
    ).toBe(true);
  });

  it('handles async generator super, return, yield*, and 15,000 queued next() calls', async () => {
    const uhBefore = unhandled.length;
    expect(
      await run(`
        class B {
          x() { return this?.v; }
          tag(s) { return this?.v + ':' + s[0]; }
          get def() { return 9; }
        }
        B.prototype.X = class { constructor(n) { this.n = n; } };
        B.prototype.ns = { Y: class { constructor(n) { this.n = n * 2; } } };
        class C extends B {
          v = 42;
          async *m(d = super.def) {
            let called = false;
            const opt = super.missing?.((called = true));
            yield [
              d,
              super.x(),
              super.x?.(),
              opt,
              called,
              super.tag\`hi\`,
              (new super.X(7)).n,
              (new super.ns.Y(4)).n,
            ];
          }
        }
        return new C().m().next().then(r => r.value);
      `),
    ).toEqual([9, 42, 42, undefined, false, '42:hi', 7, 8]);

    expect(
      await run(`
        async function* g() {
          try { return Promise.reject('boom'); } catch (e) { yield 'caught:' + e; }
        }
        return g().next();
      `),
    ).toEqual({ value: 'caught:boom', done: false });

    expect(
      await run(`
        const log = [];
        async function* g() {
          try {
            return new Promise(r => setTimeout(() => { log.push('settled'); r('ok'); }, 5));
          } finally {
            log.push('finally');
          }
        }
        return g().next().then(r => ({ r, log }));
      `),
    ).toEqual({ r: { value: 'ok', done: true }, log: ['settled', 'finally'] });

    expect(
      await run(`
        const inner = {
          [Symbol.asyncIterator]() {
            let i = 0;
            return {
              next() {
                if (i++ === 0) return Promise.resolve({ value: Promise.resolve(42), done: false });
                return Promise.resolve({ value: undefined, done: true });
              },
            };
          },
        };
        async function* g() { yield* inner; }
        const it = g();
        return it.next().then(r => ({ isPromise: r.value instanceof Promise, keys: Object.keys(it) }));
      `),
    ).toEqual({ isPromise: true, keys: [] });

    // yield* throw() without inner.throw awaits inner.return() (both reject and fulfill).
    expect(
      await run(`
        const log = [];
        const make = (reject) => ({
          [Symbol.asyncIterator]() {
            return {
              next() { return Promise.resolve({ value: 1, done: false }); },
              return() {
                return new Promise((res, rej) =>
                  setTimeout(() => {
                    log.push(reject ? 'rej' : 'res');
                    if (reject) rej('ret-err');
                    else res({ done: true });
                  }, 5),
                );
              },
            };
          },
        });
        async function* g(src) { yield* src; }
        const a = g(make(true));
        const r1 = a.next().then(() => a.throw('e')).catch(e => ({ e: String(e), log: [...log] }));
        return r1.then(first => {
          const b = g(make(false));
          return b.next().then(() => b.throw('e')).catch(e => [first, { e: e.name, log: [...log] }]);
        });
      `),
    ).toEqual([
      { e: 'ret-err', log: ['rej'] },
      { e: 'TypeError', log: ['rej', 'res'] },
    ]);

    // yield* reads iter.return lazily.
    expect(
      await run(`
        let gotReturn = false;
        const inner = {
          [Symbol.asyncIterator]() {
            return {
              next() { return Promise.resolve({ value: 1, done: true }); },
              get return() { gotReturn = true; return () => Promise.resolve({ done: true }); },
            };
          },
        };
        async function* g() { yield* inner; }
        return g().next().then(() => gotReturn);
      `),
    ).toBe(false);

    // Implicit return microtask timing and 15,000 queued next() calls.
    expect(
      await run(`
        const log = [];
        async function* g() {}
        g().next().then(() => log.push('done'));
        queueMicrotask(() => { log.push('m1'); queueMicrotask(() => log.push('m2')); });
        return new Promise(r => setTimeout(() => r(log), 5));
      `),
    ).toEqual(['done', 'm1', 'm2']);

    expect(
      await run(`
        let rel;
        const gate = new Promise(r => { rel = r; });
        async function* g() { await gate; }
        const it = g();
        const ps = [];
        for (let i = 0; i < 15000; i++) ps.push(it.next());
        rel();
        return Promise.all(ps).then(a => a.length);
      `),
    ).toBe(15000);

    await new SavedPromise((r) => setTimeout(r, 10));
    expect(unhandled.length).toBe(uhBefore);
  });

  it('handles for-await return(), arg count, value getter throw, and lexical TDZ', async () => {
    const uhBefore = unhandled.length;
    expect(
      await run(`
        let retCalls = 0;
        const sync = {
          [Symbol.iterator]() {
            return {
              next() { return { value: 1, done: false }; },
              return() { retCalls++; return { value: Promise.reject('rerr'), done: false }; },
            };
          },
        };
        async function f() {
          try { for await (const x of sync) { break; } } catch (e) { return { e, retCalls }; }
        }
        return f();
      `),
    ).toEqual({ e: 'rerr', retCalls: 1 });

    expect(
      await run(`
        const counts = [];
        const sync = {
          [Symbol.iterator]() {
            return {
              next() { counts.push('n:' + arguments.length); return { value: 1, done: false }; },
              return() { counts.push('r:' + arguments.length); return { value: undefined, done: true }; },
            };
          },
        };
        async function f() { for await (const x of sync) { break; } return counts; }
        return f();
      `),
    ).toEqual(['n:0', 'r:0']);

    expect(
      await run(`
        let retCalls = 0;
        const it = {
          [Symbol.asyncIterator]() {
            return {
              next() { return Promise.resolve({ done: false, get value() { throw 'vg'; } }); },
              return() { retCalls++; return Promise.resolve({ done: true }); },
            };
          },
        };
        async function f() {
          try { for await (const x of it) {} } catch (e) { return { e, retCalls }; }
        }
        return f();
      `),
    ).toEqual({ e: 'vg', retCalls: 0 });

    for (const head of ['let x of x', 'const x of x', 'let { a } of a', 'const [a] of a']) {
      expect(
        await run(`
          let x = [1], a = [{ a: 1 }];
          async function f() { for await (${head}) { return 'bad'; } }
          return f().catch(e => e.name);
        `),
        head,
      ).toBe('ReferenceError');
    }

    await new SavedPromise((r) => setTimeout(r, 10));
    expect(unhandled.length).toBe(uhBefore);
  });

  it('keeps FIFO waiter order when a promiseResolve hook calls p.then()', async () => {
    const log: string[] = [];
    let targetId: number | undefined;
    const h0 = ac.hooks
      .createHook({
        init(id: unknown, type: unknown) {
          if (type === 'PROMISE' && targetId === undefined) targetId = id as number;
        },
      })
      .enable();
    let resolve!: (v: number) => void;
    const p = new Promise<number>((r) => {
      resolve = r;
    });
    h0.disable();
    const h1 = ac.hooks
      .createHook({
        promiseResolve(id: unknown) {
          if (id === targetId) p.then(() => log.push('from-hook'));
        },
      })
      .enable();
    p.then(() => log.push('before'));
    resolve(1);
    h1.disable();
    await new SavedPromise((r) => setTimeout(r, 5));
    expect(log).toEqual(['before', 'from-hook']);
  });

  it('awaits once for multiple null await using bindings and preserves ALS', async () => {
    expect(
      await run(
        `
        const als = new ALS();
        const log = [];
        async function f() {
          await using a = null;
          await using b = null;
          log.push('body:' + als.getStore());
        }
        als.run('S', () => f()).then(() => log.push('done'));
        queueMicrotask(() => {
          log.push('m1');
          queueMicrotask(() => {
            log.push('m2');
            queueMicrotask(() => log.push('m3'));
          });
        });
        return new Promise(r => setTimeout(() => r(log), 5));
      `,
        { ALS: ac.hooks.AsyncLocalStorage },
      ),
    ).toEqual(['body:S', 'm1', 'done', 'm2', 'm3']);
  });

  it('survives guest monkey-patching of WeakMap, Object.create, Array, Reflect, and RangeError', async () => {
    const compiled = compile(
      `
      async function work(x = 1) {
        await using r = { [Symbol.asyncDispose]() { return Promise.resolve(); } };
        const a = await Promise.resolve(x + 1);
        let rel;
        const gate = new Promise(res => { rel = res; });
        const p1 = gate.then(v => v + 1);
        const p2 = gate.then(v => v + 2);
        rel(a);
        return [await p1, await p2];
      }
      async function* gen() { yield await 10; }
      return { work, gen };
    `,
      'prim.cjs',
    );
    const origWmGet = WeakMap.prototype.get;
    const origWmSet = WeakMap.prototype.set;
    const origCreate = Object.create;
    const origPush = Array.prototype.push;
    const origPop = Array.prototype.pop;
    const origApply = Reflect.apply;
    const origRangeError = globalThis.RangeError;
    const boom = () => {
      throw new Error('patched primordial called');
    };
    let result: unknown;
    let workKind: string | undefined;
    let genKind: string | undefined;
    let genVal: unknown;
    let orphanErr: unknown;
    try {
      WeakMap.prototype.get = boom;
      WeakMap.prototype.set = boom;
      Object.create = boom;
      Array.prototype.push = boom;
      Array.prototype.pop = boom;
      Reflect.apply = boom;
      globalThis.RangeError = boom as unknown as RangeErrorConstructor;

      const { work, gen } = new Function(compiled)() as {
        work: (x?: number) => Promise<number[]>;
        gen: () => AsyncGenerator<number>;
      };
      workKind = functionKind(work);
      genKind = functionKind(gen);
      result = await work(4);
      genVal = (await gen().next()).value;
      const na = ac.modules.nativeAwait as { fn: (s: (ctx: unknown) => unknown) => unknown };
      try {
        na.fn(() => SavedPromise.resolve());
      } catch (err) {
        orphanErr = err;
      }
    } finally {
      WeakMap.prototype.get = origWmGet;
      WeakMap.prototype.set = origWmSet;
      Object.create = origCreate;
      Array.prototype.push = origPush;
      Array.prototype.pop = origPop;
      Reflect.apply = origApply;
      globalThis.RangeError = origRangeError;
    }
    expect(workKind).toBe('AsyncFunction');
    expect(genKind).toBe('AsyncGeneratorFunction');
    expect(result).toEqual([6, 7]);
    expect(genVal).toBe(10);
    expect(orphanErr).toBeInstanceOf(origRangeError);
  });

  it('guards abandoned async shells and suppresses orphaned rejections in lifecycle', async () => {
    const uhBefore = unhandled.length;
    const na = ac.modules.nativeAwait as {
      fn: (
        s: (ctx: { reject: (e: unknown) => void; done: boolean; pending: unknown }) => unknown,
      ) => unknown;
    };
    const inner = SavedPromise.reject(new RangeError('overflow'));
    expect(() =>
      na.fn((ctx) => {
        // Simulate en() rejecting the shell then overflowing before ctx.done = true.
        ctx.reject(new RangeError('shell'));
        ctx.pending = undefined;
        return inner;
      }),
    ).toThrow(RangeError);

    const emitted: string[] = [];
    const lc = createLifecycle({
      process: {
        emit: (name) => {
          emitted.push(name);
          return true;
        },
        on: () => undefined,
        listenerCount: () => 1,
        exitCode: undefined,
        pid: 1,
        _exiting: false,
      },
      mode: () => 'warn',
      terminate: () => {
        throw new Error('terminate');
      },
      report: () => {},
      diagnostic: () => {},
      unsettled: () => {},
      alive: () => true,
      evaluating: () => false,
      recheck: () => {},
      later: () => {},
      microtask: () => {},
      tick: () => {},
      context: ac.lifecycle,
    });
    lc.rejected(new RangeError('overflow'), inner);
    expect(emitted).toEqual([]);
    // Non-orphan promises still report normally.
    const other = {};
    lc.rejected(new Error('real'), other);
    expect(emitted).toEqual(['unhandledRejection']);

    // Direct recursive async overflow (zero-await and awaiting) settles without hanging.
    const als = new ac.hooks.AsyncLocalStorage();
    const rec = run(`
      async function arec() { return arec(); }
      async function awrec() { return await awrec(); }
      async function awrecParam(a = 1) { return await awrecParam(a); }
      return [arec, awrec, awrecParam];
    `) as Array<() => Promise<unknown>>;
    for (const fn of rec) {
      const p = als.run('R', () => fn()) as Promise<unknown>;
      expect(als.getStore()).toBeUndefined();
      const outcome = await SavedPromise.race([
        p.then(
          () => 'ok',
          (e: Error) => e.name,
        ),
        new SavedPromise((r) => setTimeout(() => r('HUNG'), 1000)),
      ]);
      expect(outcome).toBe('RangeError');
    }

    await new SavedPromise((r) => setTimeout(r, 10));
    expect(unhandled.length).toBe(uhBefore);
  });

  it('enforces contextSourceBytes on generated import()-only code and contextOutputBytes', () => {
    const MiB = 1024 * 1024;
    expect(describeBytes(8 * MiB)).toBe('8 MiB');
    expect(describeBytes(64 * 1024)).toBe('64 KiB');
    expect(describeBytes(1000)).toBe('1000 bytes');
    const sourceErr = sourceTooLarge(32 * MiB, 33 * MiB + 5);
    expect(sourceErr).toBeInstanceOf(LimitError);
    expect(sourceErr).toMatchObject({
      code: 'E2BIG',
      kind: 'limit',
      message: 'Context compiler source exceeds 32 MiB',
      limit: 32 * MiB,
      actual: 33 * MiB + 5,
    });
    const replyErr = replyTooLarge(64 * 1024, 70000);
    expect(replyErr).toBeInstanceOf(LimitError);
    expect(replyErr).toMatchObject({
      code: 'E2BIG',
      kind: 'limit',
      message: 'Compiled context source exceeds 64 KiB',
      limit: 65536,
      actual: 70000,
    });

    installResourcePolicy(
      resolveResourcePolicy({
        modules: { contextSourceBytes: 64, contextOutputBytes: 128 },
      }),
    );
    try {
      const tiny = createContextCompiler(ac.modules);
      const bigImport = `// ${'x'.repeat(80)}\nreturn import('./a.mjs');`;
      expect(() => tiny(bigImport, 'eval', { generated: true })).toThrow(LimitError);
      // Non-generated import()-only code is not rewritten and skips the limit.
      expect(tiny(bigImport, 'a.mjs')).toBe(bigImport);
      // Output expansion beyond contextOutputBytes throws E2BIG.
      expect(() => tiny('async function f(){return await 1}', 'a.cjs')).toThrow(LimitError);
    } finally {
      installResourcePolicy(DEFAULT_RESOURCE_POLICY);
    }
  });
});
