import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'watch-dir');
fs.mkdirSync(base, { recursive: true });

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(pred, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!pred() && Date.now() < deadline) {
    await delay(10);
  }
}

// 1. Missing target throws ENOENT.
const missingErr = errCode(() => fs.watch(path.join(base, 'no-such-dir')));

// 2. fs.watch event delivery, ref/unref chaining, and close().
const seen = [];
let closedCount = 0;
const watcher = fs.watch(base, (eventType, filename) => {
  seen.push({ eventType, filename });
});
const unrefReturnsSelf = watcher.unref() === watcher;
const refReturnsSelf = watcher.ref() === watcher;
watcher.on('close', () => {
  closedCount++;
});

const target = path.join(base, 'alpha.txt');
fs.writeFileSync(target, 'v1');
await waitUntil(() => seen.some((e) => e.filename === 'alpha.txt'));
fs.writeFileSync(target, 'v2');
await delay(20);
fs.unlinkSync(target);
await delay(30);

const countBeforeClose = seen.length;
watcher.close();
await waitUntil(() => closedCount > 0);
fs.writeFileSync(path.join(base, 'after-close.txt'), 'ignored');
await delay(40);
const countAfterClose = seen.length;

// 3. AbortSignal closes callback watcher (both deferred and pre-aborted).
const ac1 = new AbortController();
let abortedClosed = false;
const abortWatcher = fs.watch(base, { signal: ac1.signal });
abortWatcher.on('close', () => {
  abortedClosed = true;
});
ac1.abort();
await waitUntil(() => abortedClosed);

const acPre = new AbortController();
acPre.abort();
let preAbortedClosed = false;
const preAbortWatcher = fs.watch(base, { signal: acPre.signal });
preAbortWatcher.on('close', () => {
  preAbortedClosed = true;
});
await waitUntil(() => preAbortedClosed);

// 4. fs.promises.watch delivers event and exits with AbortError when aborted.
const ac2 = new AbortController();
const asyncSeen = [];
let asyncAbortErr = null;
const iterDone = (async () => {
  try {
    for await (const ev of fs.promises.watch(base, { signal: ac2.signal })) {
      asyncSeen.push(ev.filename);
      if (ev.filename === 'beta.txt') ac2.abort();
    }
  } catch (err) {
    asyncAbortErr = err && typeof err === 'object' ? err.name : String(err);
  }
})();
await delay(20);
fs.writeFileSync(path.join(base, 'beta.txt'), 'hello');
await Promise.race([
  iterDone,
  delay(500).then(() => {
    ac2.abort();
  }),
]);
await iterDone;

// 5. Leave an unref'd watcher open; process must still exit naturally with code 0.
const dangling = fs.watch(base);
dangling.unref();

console.log(
  JSON.stringify({
    missingErr,
    unrefReturnsSelf,
    refReturnsSelf,
    sawAlpha: seen.some((e) => e.filename === 'alpha.txt'),
    validEventTypes: seen.every((e) => e.eventType === 'rename' || e.eventType === 'change'),
    closedCount,
    noEventsAfterClose: countAfterClose === countBeforeClose,
    abortedClosed,
    preAbortedClosed,
    sawBetaAsync: asyncSeen.includes('beta.txt'),
    asyncAbortErr,
  }),
);
