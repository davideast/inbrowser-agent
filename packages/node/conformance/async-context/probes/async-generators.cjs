'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { types } = require('node:util');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const out = {};

  // 1. Basic yield, yield promise, await before/after yield, return promise.
  async function* basic() {
    yield '1:' + cur();
    await null;
    yield Promise.resolve('2:' + cur());
    const sent = yield '3:' + cur();
    await Promise.resolve();
    return 'done:' + sent + ':' + cur();
  }
  out.meta = {
    ctorName: Object.getPrototypeOf(basic).constructor.name,
    isAsyncFn: types.isAsyncFunction(basic),
    isGenFn: types.isGeneratorFunction(basic),
  };
  out.basic = await als.run('base', async () => {
    const g = basic();
    const firstP = g.next();
    const pMeta = {
      isPromise: firstP instanceof Promise,
      ctorIsPromise: firstP.constructor === Promise,
      selfIter: g[Symbol.asyncIterator]() === g,
    };
    const r1 = await firstP;
    const r2 = await g.next();
    const r3 = await g.next();
    const r4 = await g.next('hi');
    return { pMeta, steps: [r1, r2, r3, r4], after: cur() };
  });

  // 2. Yielding a rejected promise is caught inside the async generator.
  async function* yieldRej() {
    try {
      yield Promise.reject(new Error('yr'));
    } catch (err) {
      yield 'caught:' + err.message + ':' + cur();
    } finally {
      await null;
      yield 'fin:' + cur();
    }
  }
  out.yieldRej = await als.run('yr-ctx', async () => {
    const items = [];
    for await (const x of yieldRej()) items.push(x);
    return { items, after: cur() };
  });

  // 3. Created in A, sequential .next() called in B and C, plus enterWith.
  async function* stepped() {
    const s1 = cur();
    await null;
    const s2 = cur();
    als.enterWith('gen-entered');
    yield { s1, s2, s3: cur() };
    const s4 = cur();
    await null;
    yield { s4, s5: cur() };
  }
  const gStep = als.run('A', () => stepped());
  const stepB = await als.run('B', () => gStep.next());
  const stepC = await als.run('C', () => gStep.next());
  out.stepped = { stepB: stepB.value, stepC: stepC.value, outside: cur() };

  // 4. Concurrently queued .next() calls from B and C while suspended on await.
  let openGate;
  const gate = new Promise((r) => {
    openGate = r;
  });
  async function* queued() {
    await gate;
    yield 'q1:' + cur();
    yield 'q2:' + cur();
  }
  const gQ = als.run('Q-A', () => queued());
  const qp1 = als.run('Q-B', () => gQ.next());
  const qp2 = als.run('Q-C', () => gQ.next());
  als.run('Q-D', () => openGate());
  out.queued = (await Promise.all([qp1, qp2])).map((r) => r.value);

  // 5. gen.throw() and gen.return() with await inside finally.
  async function* withFinally(log) {
    try {
      yield 'start:' + cur();
      yield 'unreachable';
    } catch (err) {
      log.push('catch:' + err.message + ':' + cur());
      await null;
      yield 'recovered:' + cur();
    } finally {
      log.push('fin-pre:' + cur());
      await null;
      log.push('fin-post:' + cur());
    }
  }
  const throwLog = [];
  const gT = withFinally(throwLog);
  await als.run('T1', () => gT.next());
  const tRes = await als.run('T2', () => gT.throw(new Error('injected')));
  const rRes = await als.run('T3', () => gT.return('stop'));
  out.throwReturn = { tRes, rRes, throwLog };

  // 6. yield* delegating to sync iterable (with promises) and async iterable.
  async function* innerAsync() {
    await null;
    yield 'ia:' + cur();
    return 'ia-ret';
  }
  async function* delegator() {
    yield* [Promise.resolve('s1'), 's2'];
    const afterSync = cur();
    const ret = yield* innerAsync();
    yield afterSync + ':' + ret + ':' + cur();
  }
  out.delegate = await als.run('del', async () => {
    const items = [];
    for await (const x of delegator()) items.push(x);
    return items;
  });

  console.log(JSON.stringify(out));
}

main();
