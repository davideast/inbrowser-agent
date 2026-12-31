'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const events = [];
  const handled = [];
  const refs = new Map();

  process.on('unhandledRejection', (reason, promise) => {
    const tag = reason && reason.message ? reason.message : String(reason);
    events.push({
      tag,
      samePromise: refs.get(tag) === promise,
      store: cur(),
    });
  });
  process.on('rejectionHandled', (promise) => {
    for (const [tag, p] of refs.entries()) {
      if (p === promise) handled.push(tag);
    }
  });

  // 1. Async function throwing synchronously before first await.
  async function failPre() {
    throw new Error('pre');
  }
  refs.set(
    'pre',
    als.run('ctx-pre', () => failPre()),
  );

  // 2. Async function throwing after await with enterWith (settlement-time store).
  async function failPost() {
    await null;
    als.enterWith('ctx-post-entered');
    throw new Error('post');
  }
  refs.set(
    'post',
    als.run('ctx-post', () => failPost()),
  );

  // 3. Async function awaiting a rejected promise without catching (no double event).
  async function failForward() {
    await Promise.reject(new Error('fwd'));
  }
  refs.set(
    'fwd',
    als.run('ctx-fwd', () => failForward()),
  );

  // 4. Async function awaiting a rejected promise and catching it (no event).
  await als.run('ctx-caught', async () => {
    try {
      await Promise.reject(new Error('caught-should-not-fire'));
    } catch {
      // handled
    }
  });

  // 5. Deferred Promise created in A, rejected in B.
  let rej;
  const deferred = als.run(
    'ctx-def-A',
    () =>
      new Promise((_, r) => {
        rej = r;
      }),
  );
  refs.set('def', deferred);
  als.run('ctx-def-B', () => rej(new Error('def')));

  // 6. Wait for unhandledRejection events to flush, then attach late .catch to 'pre'.
  await new Promise((r) => setTimeout(r, 80));
  refs.get('pre').catch(() => {});
  await new Promise((r) => setTimeout(r, 80));

  events.sort((a, b) => a.tag.localeCompare(b.tag));
  handled.sort();
  console.log(JSON.stringify({ events, handled }));
}

main();
