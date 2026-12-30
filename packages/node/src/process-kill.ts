import { recordBenchSyscall } from './bench-counters';
import { signalFlow } from './output-pipe';
import { VERSION, fault } from './protocol';

const KILL_SHARED_BYTES = 8;
const ERRNO_ESRCH = -3;
const ERRNO_EINVAL = -22;
const ERRNO_ENOSYS = -38;
const SIGINT_NUM = 2;
const SIGKILL_NUM = 9;
const SIGTERM_NUM = 15;
const savedHostSelf = typeof self !== 'undefined' ? self : undefined;
const savedHostPost =
  savedHostSelf !== undefined && typeof savedHostSelf.postMessage === 'function'
    ? savedHostSelf.postMessage
    : undefined;

export interface ProcessKillTarget {
  flow: Int32Array;
  worker: { postMessage(message: unknown): void };
  threadScope?: string;
}

/** Host side: fulfills one synchronous `process-kill` request within this container. */
export function answerProcessKill(
  targetPid: unknown,
  signal: unknown,
  shared: unknown,
  processes: ReadonlyMap<number, ProcessKillTarget>,
  onSigkill: (pid: number) => void,
  onPending?: (targetPid: number, signal: number) => number | undefined,
): void {
  if (!(shared instanceof SharedArrayBuffer) || shared.byteLength !== KILL_SHARED_BYTES) return;
  const control = new Int32Array(shared, 0, 2);
  let status = ERRNO_EINVAL;
  if (
    typeof targetPid === 'number' &&
    Number.isSafeInteger(targetPid) &&
    typeof signal === 'number' &&
    Number.isSafeInteger(signal) &&
    signal >= 0 &&
    signal <= 31
  ) {
    const target = targetPid > 0 ? processes.get(targetPid) : undefined;
    if (!target) {
      const pendingStatus = targetPid > 0 ? onPending?.(targetPid, signal) : undefined;
      status = pendingStatus ?? ERRNO_ESRCH;
    } else if (target.threadScope !== undefined) {
      status = ERRNO_ESRCH;
    } else if (signal === 0) {
      status = 0;
    } else if (signal === SIGKILL_NUM) {
      onSigkill(targetPid);
      status = 0;
    } else if (signal === SIGINT_NUM || signal === SIGTERM_NUM) {
      const sigName = signal === SIGINT_NUM ? 'SIGINT' : 'SIGTERM';
      signalFlow(target.flow, sigName);
      target.worker.postMessage({ type: 'signal', version: VERSION, signal: sigName });
      status = 0;
    } else {
      status = ERRNO_ENOSYS;
    }
  }
  Atomics.store(control, 1, status);
  Atomics.store(control, 0, 1);
  Atomics.notify(control, 0);
}

/** Process side: synchronizes a `process._kill` call with the host container. */
export function requestProcessKill(targetPid: number, signal: number, timeoutMs: number): number {
  if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
    recordBenchSyscall('host.processKill');
  }
  const shared = new SharedArrayBuffer(KILL_SHARED_BYTES);
  const control = new Int32Array(shared, 0, 2);
  const payload = { type: 'process-kill', version: VERSION, targetPid, signal, shared };
  if (savedHostPost !== undefined) Reflect.apply(savedHostPost, savedHostSelf, [payload]);
  else self.postMessage(payload);
  const deadline = Date.now() + timeoutMs;
  while (Atomics.load(control, 0) === 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw fault('ETIMEDOUT', 'Host page did not answer the signal query');
    Atomics.wait(control, 0, 0, remaining);
  }
  return Atomics.load(control, 1);
}
