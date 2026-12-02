import { AsyncLocalStorage, AsyncResource, executionAsyncId } from 'node:async_hooks';

const als = new AsyncLocalStorage();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 1. Concurrent interleaved async/await + timers + microtasks + nextTick + AsyncResource
async function runRequest(reqId, waitMs) {
  return als.run({ reqId }, async () => {
    const resource = new AsyncResource('DeferredProbe');
    const creatorId = executionAsyncId();
    const resAsyncId = resource.asyncId();
    const resTriggerId = resource.triggerAsyncId();
    const inScopeIdMatches = resource.runInAsyncScope(() => executionAsyncId() === resAsyncId);

    const viaPromise = await Promise.resolve().then(() => als.getStore()?.reqId);
    const viaMicrotask = await new Promise((resolve) => {
      queueMicrotask(() => resolve(als.getStore()?.reqId));
    });
    const viaNextTick = await new Promise((resolve) => {
      process.nextTick(() => resolve(als.getStore()?.reqId));
    });

    await delay(waitMs);
    const afterAwaitTimer = als.getStore()?.reqId;

    const viaNestedTimer = await new Promise((resolve) => {
      setTimeout(() => resolve(als.getStore()?.reqId), 5);
    });

    const viaResource = await new Promise((resolve) => {
      setTimeout(() => {
        resolve(resource.runInAsyncScope(() => als.getStore()?.reqId));
      }, 5);
    });

    return {
      reqId,
      viaPromise,
      viaMicrotask,
      viaNextTick,
      afterAwaitTimer,
      viaNestedTimer,
      viaResource,
      idsValid:
        Number.isInteger(creatorId) &&
        creatorId >= 0 &&
        Number.isInteger(resAsyncId) &&
        resAsyncId > 0 &&
        resTriggerId === creatorId &&
        inScopeIdMatches,
    };
  });
}

const concurrent = await Promise.all([
  runRequest('req-A', 25),
  runRequest('req-B', 5),
  runRequest('req-C', 15),
  runRequest('req-D', 10),
]);

// 2. Nested als.run + restoration on throw
let nestedBefore;
let nestedInner;
let nestedAfterInner;
let nestedAfterThrow;
let nestedCaught = false;
als.run('outer', () => {
  nestedBefore = als.getStore();
  als.run('inner', () => {
    nestedInner = als.getStore();
  });
  nestedAfterInner = als.getStore();
  try {
    als.run('boom-ctx', () => {
      throw new Error('expected');
    });
  } catch {
    nestedCaught = true;
  }
  nestedAfterThrow = als.getStore();
});
const afterOuter = als.getStore() ?? null;

// 3. als.exit hides store synchronously and for async ops created inside exit
let exitSyncStore = 'unset';
let exitAfterStore = 'unset';
const exitAsyncStore = await als.run('outer-exit', async () => {
  const innerPromise = als.exit(() => {
    exitSyncStore = als.getStore() ?? null;
    return Promise.resolve().then(() => als.getStore() ?? null);
  });
  exitAfterStore = als.getStore() ?? null;
  return await innerPromise;
});

// 4. als.enterWith scoped to a timer callback without leaking to sibling timers
const enterWithResult = await new Promise((resolve) => {
  let enteredChild = null;
  let siblingStore = 'unset';
  let doneCount = 0;
  const maybeDone = () => {
    doneCount++;
    if (doneCount === 2) resolve({ enteredChild, siblingStore });
  };

  setTimeout(() => {
    als.enterWith('entered-timer');
    setTimeout(() => {
      enteredChild = als.getStore() ?? null;
      maybeDone();
    }, 5);
  }, 5);

  setTimeout(() => {
    siblingStore = als.getStore() ?? null;
    maybeDone();
  }, 15);
});

// 5. AsyncResource.bind, AsyncLocalStorage.bind, AsyncLocalStorage.snapshot
let boundResourceFn;
let boundAlsFn;
let snapshotFn;
als.run('captured-ctx', () => {
  boundResourceFn = AsyncResource.bind(() => als.getStore());
  boundAlsFn = AsyncLocalStorage.bind(() => als.getStore());
  snapshotFn = AsyncLocalStorage.snapshot();
});
const bindingChecks = als.run('other-ctx', () => ({
  duringOther: als.getStore(),
  viaResourceBind: boundResourceFn(),
  viaAlsBind: boundAlsFn(),
  viaSnapshot: snapshotFn(() => als.getStore()),
  stillOther: als.getStore(),
}));

// 6. disable() stops store lookup & propagation; subsequent run() re-enables
const disableAls = new AsyncLocalStorage();
let disabledInside = 'unset';
let disabledTimer = 'unset';
let reenabledStore = 'unset';
await disableAls.run('live', async () => {
  disableAls.disable();
  disabledInside = disableAls.getStore() ?? null;
  disabledTimer = await new Promise((resolve) => {
    setTimeout(() => resolve(disableAls.getStore() ?? null), 5);
  });
});
reenabledStore = await disableAls.run('revived', async () => {
  await delay(5);
  return disableAls.getStore() ?? null;
});

// 7. Dynamic Function and AsyncFunction constructors preserve AsyncLocalStorage
const viaFunctionCtor = new Function(
  'store',
  'return store.run("fn-ctor-ok", async () => { await Promise.resolve(); return store.getStore(); })',
);
const AsyncFn = Object.getPrototypeOf(async () => {}).constructor;
const asyncConstructed = new AsyncFn('store', 'await Promise.resolve(); return store.getStore();');
const dynamicCtors = {
  fromFunction: await viaFunctionCtor(als),
  fromAsyncFunction: await als.run('async-fn-ctor-ok', () => asyncConstructed(als)),
};

console.log(
  JSON.stringify({
    concurrent,
    nested: {
      nestedBefore,
      nestedInner,
      nestedAfterInner,
      nestedCaught,
      nestedAfterThrow,
      afterOuter,
    },
    exit: {
      exitSyncStore,
      exitAsyncStore,
      exitAfterStore,
    },
    enterWith: enterWithResult,
    bindingChecks,
    disableCheck: {
      disabledInside,
      disabledTimer,
      reenabledStore,
    },
    dynamicCtors,
  }),
);
