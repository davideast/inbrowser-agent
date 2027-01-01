'use strict';

function runCase(fn) {
  return new Promise((done) => {
    setTimeout(() => {
      const log = [];
      fn(log);
      setTimeout(() => done(log), 15);
    }, 5);
  });
}

async function main() {
  const out = {};

  // 1. await null vs Promise.resolve().then vs queueMicrotask vs process.nextTick.
  out.awaitNull = await runCase((log) => {
    (async () => {
      log.push('a0');
      await null;
      log.push('a1');
      await null;
      log.push('a2');
    })();
    Promise.resolve()
      .then(() => log.push('p1'))
      .then(() => log.push('p2'))
      .then(() => log.push('p3'));
    queueMicrotask(() => log.push('q1'));
    process.nextTick(() => log.push('nt1'));
    log.push('sync');
  });

  // 2. await Promise.resolve() vs Promise.resolve().then.
  out.awaitResolved = await runCase((log) => {
    const p = Promise.resolve('v');
    (async () => {
      await p;
      log.push('aw');
    })();
    p.then(() => log.push('t1')).then(() => log.push('t2'));
  });

  // 3. await asyncFn() vs asyncFn().then.
  out.awaitAsyncFn = await runCase((log) => {
    async function inner() {
      return 1;
    }
    const p = inner();
    (async () => {
      await p;
      log.push('aw');
    })();
    p.then(() => log.push('t1')).then(() => log.push('t2'));
  });

  // 4. await thenable vs Promise.resolve chain.
  out.awaitThenable = await runCase((log) => {
    const th = Object.defineProperty({}, 'then', {
      value(resolve) {
        log.push('th');
        resolve(1);
      },
    });
    (async () => {
      await th;
      log.push('aw');
    })();
    Promise.resolve()
      .then(() => log.push('p1'))
      .then(() => log.push('p2'))
      .then(() => log.push('p3'));
  });

  // 5. return Promise.resolve() vs return await Promise.resolve().
  out.returnPromise = await runCase((log) => {
    async function bare() {
      return Promise.resolve(1);
    }
    async function awaited() {
      return await Promise.resolve(1);
    }
    bare().then(() => log.push('bare'));
    awaited().then(() => log.push('awaited'));
    Promise.resolve()
      .then(() => log.push('p1'))
      .then(() => log.push('p2'))
      .then(() => log.push('p3'))
      .then(() => log.push('p4'));
  });

  // 6. Two interleaved async functions.
  out.interleaved = await runCase((log) => {
    async function f(tag) {
      log.push(tag + '0');
      await null;
      log.push(tag + '1');
      await null;
      log.push(tag + '2');
    }
    f('A');
    f('B');
  });

  console.log(JSON.stringify(out));
}

main();
