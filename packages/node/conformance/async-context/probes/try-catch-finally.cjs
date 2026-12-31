'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const out = {};

  // 1. await in try, catch, finally; rejection inside catch and finally.
  out.tcf = await als.run('tcf', async () => {
    const log = [];
    try {
      try {
        await null;
        log.push('try:' + cur());
        await Promise.reject(new Error('e1'));
      } catch (err) {
        log.push('catch-pre:' + err.message + ':' + cur());
        await Promise.reject(new Error('e2'));
      } finally {
        log.push('fin-pre:' + cur());
        await null;
        log.push('fin-post:' + cur());
      }
    } catch (err) {
      log.push('outer:' + err.message + ':' + cur());
    }
    return log;
  });

  // 2. `return p` vs `return await p` inside try/catch/finally.
  out.returnVsReturnAwait = await als.run('rvra', async () => {
    const log1 = [];
    async function bareReturn() {
      try {
        return new Promise((_, rej) =>
          setTimeout(() => {
            log1.push('reject');
            rej(new Error('bare'));
          }, 5),
        );
      } catch {
        log1.push('caught');
      } finally {
        log1.push('fin:' + cur());
      }
    }
    let bareErr = null;
    try {
      await bareReturn();
    } catch (err) {
      bareErr = err.message + ':' + cur();
    }

    const log2 = [];
    async function awaitedReturn() {
      try {
        return await new Promise((_, rej) =>
          setTimeout(() => {
            log2.push('reject');
            rej(new Error('awaited'));
          }, 5),
        );
      } catch (err) {
        log2.push('caught:' + err.message + ':' + cur());
        return 'recovered';
      } finally {
        log2.push('fin:' + cur());
      }
    }
    const awaitedVal = await awaitedReturn();
    return { log1, bareErr, log2, awaitedVal };
  });

  // 3. return in finally overrides return/throw.
  out.finallyOverride = await als.run('fo', async () => {
    async function f() {
      try {
        await Promise.reject(new Error('hidden'));
      } finally {
        await null;
        // biome-ignore lint/correctness/noUnsafeFinally: intentionally tests return in finally
        return 'override:' + cur();
      }
    }
    return await f();
  });

  // 4. Rejecting with falsy/non-Error values (including a thenable!).
  out.nonErrorRejects = await als.run('ner', async () => {
    const sym = Symbol('s');
    const thenable = Object.defineProperty({ tag: 'th' }, 'then', {
      value() {
        throw new Error('should-not-call');
      },
    });
    const cases = [undefined, null, 0, '', false, sym, thenable];
    const results = [];
    for (const val of cases) {
      try {
        await Promise.reject(val);
        results.push('no-throw');
      } catch (err) {
        results.push([Object.is(err, val), cur()]);
      }
    }
    return results;
  });

  // 5. Expression positions, precedence, nested await, and left-to-right enterWith.
  out.exprs = await als.run('e0', async () => {
    class Box {
      constructor(v) {
        this.v = v;
      }
    }
    const nested = await await Promise.resolve(Promise.resolve(9));
    const double = await await Promise.resolve(10);
    const pow = (await 2) ** 3;
    const neg = -(await 4);
    const box = new (await Promise.resolve(Box))(await 7);
    const called = (await Promise.resolve((x) => x + ':' + cur()))('hi');
    const opt = (await Promise.resolve(null))?.x ?? 'fallback';
    const short = (await false) && (await Promise.reject(new Error('unreachable')));
    const tpl = `${await 'a'}-${cur()}-${await 'b'}`;
    const arr = [...(await [1, 2]), await 3];
    const obj = { [await 'k']: await 'v' };
    const ltr = await als.run('l0', async () => {
      const sum =
        // biome-ignore lint/style/noCommaOperator: tests enterWith inside await operand sequence
        (await (als.enterWith('l1'), Promise.resolve('x'))) +
        ':' +
        cur() +
        ':' +
        (await Promise.resolve(cur()));
      return sum;
    });
    return {
      nested,
      double,
      pow,
      neg,
      box: box.v,
      called,
      opt,
      short,
      tpl,
      arr,
      obj,
      ltr,
      after: cur(),
    };
  });

  console.log(JSON.stringify(out));
}

main();
