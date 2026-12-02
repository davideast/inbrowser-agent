import {
  EventEmitter,
  addAbortListener,
  getEventListeners,
  getMaxListeners,
  on,
  once,
  setMaxListeners,
} from 'node:events';

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? String(err);
  }
}

// 1. addAbortListener: active, disposed, pre-aborted, invalid signal
const ac1 = new AbortController();
const abortLog = [];
addAbortListener(ac1.signal, () => abortLog.push('fired'));
ac1.abort();

const ac2 = new AbortController();
let disposedFired = false;
const disp = addAbortListener(ac2.signal, () => {
  disposedFired = true;
});
disp[Symbol.dispose]();
ac2.abort();

const preEvents = [];
const preSig = AbortSignal.abort();
addAbortListener(preSig, () => preEvents.push('pre'));
const preSyncCount = preEvents.length;
await new Promise((r) => setTimeout(r, 0));
const preAfterTick = preEvents.length;

const badSignalErr = catchCode(() => addAbortListener({}, () => {}));

// 2. events.once: EventEmitter, error rejection, AbortSignal, EventTarget
const ee = new EventEmitter();
const onceP = once(ee, 'ping');
ee.emit('ping', 'a', 2);
const onceVal = await onceP;

const eeErr = new EventEmitter();
const onceErrP = once(eeErr, 'data');
eeErr.emit('error', new Error('fail'));
let onceErrMsg = null;
try {
  await onceErrP;
} catch (err) {
  onceErrMsg = err.message;
}

const acOnce = new AbortController();
const onceAbortP = once(new EventEmitter(), 'never', { signal: acOnce.signal });
acOnce.abort();
let onceAbortCode = null;
try {
  await onceAbortP;
} catch (err) {
  onceAbortCode = err?.code ?? null;
}

const et = new EventTarget();
const etOnceP = once(et, 'hello');
et.dispatchEvent(new Event('hello'));
const etOnceRes = await etOnceP;

// 3. events.on with AbortSignal on EventEmitter and EventTarget
const acOn = new AbortController();
const eeOn = new EventEmitter();
const collected = [];
const iter = on(eeOn, 'item', { signal: acOn.signal });
eeOn.emit('item', 10);
eeOn.emit('item', 20);
acOn.abort();
let onAbortCode = null;
try {
  for await (const args of iter) {
    collected.push(args[0]);
  }
} catch (err) {
  onAbortCode = err?.code ?? null;
}

// 4. getEventListeners / setMaxListeners / getMaxListeners
const eeMeta = new EventEmitter();
const fnA = () => {};
eeMeta.on('x', fnA);
setMaxListeners(25, eeMeta);
const etMeta = new EventTarget();
const etFn = () => {};
etMeta.addEventListener('y', etFn);

console.log(
  JSON.stringify({
    abortLog,
    disposedFired,
    preSyncCount,
    preAfterTick,
    badSignalErr,
    onceVal,
    onceErrMsg,
    onceAbortCode,
    etOnceType: etOnceRes[0]?.type ?? null,
    collected,
    onAbortCode,
    eeListenerCount: getEventListeners(eeMeta, 'x').length,
    eeMaxListeners: getMaxListeners(eeMeta),
    etListenerCount: getEventListeners(etMeta, 'y').length,
  }),
);
