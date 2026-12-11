import { fault, record } from './protocol';

export type OutputPipes = { stdout: SharedArrayBuffer; stderr: SharedArrayBuffer };

export function createOutputPipes(): OutputPipes {
  return { stdout: new SharedArrayBuffer(4), stderr: new SharedArrayBuffer(4) };
}

export function isOutputPipes(value: unknown): value is OutputPipes {
  return (
    record(value) &&
    value.stdout instanceof SharedArrayBuffer &&
    value.stdout.byteLength === 4 &&
    value.stderr instanceof SharedArrayBuffer &&
    value.stderr.byteLength === 4
  );
}

export function closeOutputPipe(buffer: SharedArrayBuffer) {
  Atomics.store(new Int32Array(buffer), 0, 1);
}

export function checkOutputPipe(buffer: SharedArrayBuffer) {
  if (Atomics.load(new Int32Array(buffer), 0) !== 0)
    throw fault('EPIPE', 'Output pipe reader is closed');
}

// Per-process-worker backpressure, stdin wake, and cooperative signal markers.
// [0] unacked output cost sent to host; host/consumers subtract and notify.
// [1] aborted/terminated (1 = unblock emitOutput or readSync-wait loops).
// [2] stdin readable/eof epoch for this process's input pipe; kernel increments
//     and notifies on stdin activity so a blocked sync read can retry.
// [3] SIGTERM requests; [4] non-terminal SIGINT requests from bridge kills.
export const FLOW_BYTES = 32;
export const OUTPUT_CHUNK_MAX = 65536;
export const OUTPUT_WINDOW_MAX = 512 * 1024;
export const OUTPUT_MIN_COST = 512;

export function createFlowBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(FLOW_BYTES);
}

export function isFlowBuffer(value: unknown): value is SharedArrayBuffer {
  return value instanceof SharedArrayBuffer && value.byteLength === FLOW_BYTES;
}

export function outputWindow(observerBytes: number, outputBytes: number): number {
  const obsHalf = observerBytes <= 1 ? 1 : Math.floor(observerBytes / 2);
  return Math.max(1, Math.min(OUTPUT_WINDOW_MAX, obsHalf, outputBytes));
}

export function outputChunkSize(window: number): number {
  return Math.max(1, Math.min(OUTPUT_CHUNK_MAX, window));
}

/**
 * Per-message window charge: floors tiny writes so a runaway loop cannot flood
 * host or bridge mailboxes with hundreds of thousands of in-flight messages.
 */
export function outputCost(len: number, window: number): number {
  return Math.max(len, Math.min(window, OUTPUT_MIN_COST));
}

/**
 * Guest: block until unacked + len fits. Returns false if aborted or signaled
 * past deadline (bytes dropped so unblocked code can yield to teardown/handler).
 */
export function acquireOutput(
  flow: Int32Array,
  len: number,
  window: number,
  pipe?: SharedArrayBuffer,
  onBlocked?: () => 'wait' | 'drop',
): boolean {
  for (;;) {
    if (Atomics.load(flow, 1) !== 0) return false;
    if (pipe && Atomics.load(new Int32Array(pipe), 0) !== 0)
      throw fault('EPIPE', 'Output pipe reader is closed');
    const used = Atomics.load(flow, 0);
    if (used + len <= window) {
      Atomics.add(flow, 0, len);
      if (Atomics.load(flow, 1) !== 0) return false;
      return true;
    }
    if (onBlocked && onBlocked() === 'drop') return false;
    Atomics.wait(flow, 0, used, 50);
  }
}

/** Host: release unacked output. */
export function releaseOutput(flow: Int32Array, len: number): void {
  if (len <= 0) return;
  Atomics.sub(flow, 0, len);
  Atomics.notify(flow, 0);
}

/** Host: unblock any guest wait during teardown/kill. */
export function abortFlow(flow: Int32Array): void {
  Atomics.store(flow, 1, 1);
  // Flip used so a racing load/wait observes a mismatch or not-equal.
  Atomics.sub(flow, 0, 1);
  Atomics.notify(flow, 0);
  Atomics.add(flow, 2, 1);
  Atomics.notify(flow, 2);
}

/** Host: note a bridge SIGTERM/SIGINT so unconsumed blocked sync calls can break out. */
export function signalFlow(flow: Int32Array, signal: 'SIGTERM' | 'SIGINT'): void {
  Atomics.add(flow, signal === 'SIGTERM' ? 3 : 4, 1);
  Atomics.notify(flow, 0);
  Atomics.add(flow, 2, 1);
  Atomics.notify(flow, 2);
}

/** Kernel: notify a process's blocked stdin reads. */
export function notifyStdinFlow(flow: Int32Array): void {
  Atomics.add(flow, 2, 1);
  Atomics.notify(flow, 2);
}
