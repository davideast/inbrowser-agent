'use strict';
const {
  AsyncResource,
  createHook,
  executionAsyncId,
  executionAsyncResource,
  triggerAsyncId,
} = require('node:async_hooks');

const inits = new Map();
const resolves = new Set();
const destroys = new Set();
const beforeSeen = new Set();
const afterSeen = new Set();
const stack = [];
let unbalanced = 0;

const hook = createHook({
  init(asyncId, type, triggerId) {
    inits.set(asyncId, { type, triggerId });
  },
  before(asyncId) {
    if (!inits.has(asyncId)) return;
    beforeSeen.add(asyncId);
    stack.push(asyncId);
  },
  after(asyncId) {
    if (!inits.has(asyncId)) return;
    afterSeen.add(asyncId);
    const top = stack.pop();
    if (top !== asyncId) unbalanced++;
  },
  destroy(asyncId) {
    if (inits.has(asyncId)) destroys.add(asyncId);
  },
  promiseResolve(asyncId) {
    if (inits.has(asyncId)) resolves.add(asyncId);
  },
});

async function main() {
  hook.enable();
  const rootId = executionAsyncId();

  // 1. AsyncResource init/before/after/destroy + executionAsyncResource.
  const ar = new AsyncResource('CustomHook');
  const arId = ar.asyncId();
  const arCheck = ar.runInAsyncScope(() => ({
    idMatch: executionAsyncId() === arId,
    trigMatch: triggerAsyncId() === rootId,
    resMatch: executionAsyncResource() === ar,
    stackTopMatch: stack[stack.length - 1] === arId,
  }));
  ar.emitDestroy();

  // 2. Calling an async function emits PROMISE init, promiseResolve, and changes
  // executionAsyncId across await (matching the active before/after hook frame).
  const beforeCallIds = new Set(inits.keys());
  async function step() {
    const id0 = executionAsyncId();
    await Promise.resolve(1);
    const id1 = executionAsyncId();
    const id1Type = inits.get(id1)?.type ?? null;
    const id1InBefore = beforeSeen.has(id1);
    const id1StackTop = stack[stack.length - 1] === id1;
    await null;
    const id2 = executionAsyncId();
    const id2Type = inits.get(id2)?.type ?? null;
    const id2StackTop = stack[stack.length - 1] === id2;
    return {
      id0MatchesCaller: id0 === rootId,
      changed1: id1 !== id0,
      changed2: id2 !== id1,
      id1Type,
      id1InBefore,
      id1StackTop,
      id2Type,
      id2StackTop,
      id1,
      id2,
    };
  }
  const p = step();
  const callNewPromises = [...inits.entries()]
    .filter(([id, v]) => !beforeCallIds.has(id) && v.type === 'PROMISE')
    .map(([id]) => id);

  const beforeThenIds = new Set(inits.keys());
  let thenInfo = null;
  const tp = p.then((res) => {
    const tid = executionAsyncId();
    thenInfo = {
      type: inits.get(tid)?.type ?? null,
      inBefore: beforeSeen.has(tid),
      stackTop: stack[stack.length - 1] === tid,
      triggerIsPromise: inits.get(triggerAsyncId())?.type === 'PROMISE',
      triggerFromCall: callNewPromises.includes(triggerAsyncId()),
    };
    return res;
  });
  const thenNewPromises = [...inits.entries()]
    .filter(([id, v]) => !beforeThenIds.has(id) && v.type === 'PROMISE')
    .map(([id]) => id);

  const stepRes = await tp;

  // 3. Zero-await async function emits PROMISE init + promiseResolve.
  const beforeZero = new Set(inits.keys());
  async function zero() {
    return 42;
  }
  const zp = zero();
  const zeroPromises = [...inits.entries()]
    .filter(([id, v]) => !beforeZero.has(id) && v.type === 'PROMISE')
    .map(([id]) => id);
  await zp;

  // 4. Timers, immediate, nextTick, queueMicrotask types.
  const timerType = await new Promise((r) =>
    setTimeout(() => r(inits.get(executionAsyncId())?.type ?? null), 5),
  );
  const immType = await new Promise((r) =>
    setImmediate(() => r(inits.get(executionAsyncId())?.type ?? null)),
  );
  const tickType = await new Promise((r) =>
    process.nextTick(() => r(inits.get(executionAsyncId())?.type ?? null)),
  );
  const microType = await new Promise((r) =>
    queueMicrotask(() => r(inits.get(executionAsyncId())?.type ?? null)),
  );

  // 5. Wait a turn so destroy callbacks and pending after hooks flush.
  await new Promise((r) => setTimeout(r, 15));

  // 6. Disable stops new init events.
  hook.disable();
  const afterDisable = new AsyncResource('Ignored');

  const out = {
    arInit: {
      type: inits.get(arId)?.type ?? null,
      triggerMatchesRoot: inits.get(arId)?.triggerId === rootId,
    },
    arCheck,
    arAfter: afterSeen.has(arId),
    arDestroyed: destroys.has(arId),
    callEmittedPromise: callNewPromises.length >= 1,
    callPromiseResolved: callNewPromises.every((id) => resolves.has(id)),
    thenEmittedPromise: thenNewPromises.length === 1,
    thenInfo,
    step: {
      id0MatchesCaller: stepRes.id0MatchesCaller,
      changed1: stepRes.changed1,
      changed2: stepRes.changed2,
      id1Type: stepRes.id1Type,
      id1InBefore: stepRes.id1InBefore,
      id1StackTop: stepRes.id1StackTop,
      id1After: afterSeen.has(stepRes.id1),
      id2Type: stepRes.id2Type,
      id2StackTop: stepRes.id2StackTop,
      id2After: afterSeen.has(stepRes.id2),
    },
    zeroEmittedPromise: zeroPromises.length === 1,
    zeroResolved: zeroPromises.length === 1 && resolves.has(zeroPromises[0]),
    timerType,
    immType,
    tickType,
    microType,
    unbalanced,
    disabledIgnored: !inits.has(afterDisable.asyncId()),
  };
  console.log(JSON.stringify(out));
}

main();
