import './dispose-symbols';
import { OS_SIGNALS } from './node-internal/uv-errmap';
import { VERSION, fault, record } from './protocol';
import {
  CODE_FROM_SIGNAL,
  SYNC_CTRL_ACK,
  SYNC_CTRL_ERR_KIND,
  SYNC_CTRL_ERR_LEN,
  SYNC_CTRL_HAS_STATUS,
  SYNC_CTRL_LEN_OR_PID,
  SYNC_CTRL_OP,
  SYNC_CTRL_SIGNAL,
  SYNC_CTRL_STATUS,
  SYNC_ERR_FAULT,
  SYNC_ERR_MAXBUFFER,
  SYNC_ERR_NONE,
  SYNC_ERR_OUTPUT_LIMIT,
  SYNC_ERR_TIMEOUT,
  SYNC_HEADER_BYTES,
  SYNC_MIN_SAB_BYTES,
  SYNC_OP_DONE,
  SYNC_OP_INHERIT_STDERR,
  SYNC_OP_INHERIT_STDOUT,
  SYNC_OP_PIPE_STDERR,
  SYNC_OP_PIPE_STDOUT,
  clampTimeout,
} from './sync-wait-protocol';

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);
const textEncoder = new TextEncoder();

let activeAbort: ((reason: unknown) => void) | null = null;
self.addEventListener('error', (event: ErrorEvent) => {
  if (activeAbort !== null) {
    event.preventDefault();
    activeAbort(event.error ?? event.message);
  }
});
self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
  if (activeAbort !== null) {
    event.preventDefault();
    activeAbort(event.reason);
  }
});

function installRunHandler(): void {
  self.onmessage = (initEvent: MessageEvent<unknown>) => {
    const cfg = initEvent.data;
    const closeInitPorts = () => {
      for (const p of initEvent.ports) {
        try {
          p.close();
        } catch {
          // Port may already be closed.
        }
      }
      if (record(cfg) && cfg.port instanceof MessagePort) {
        try {
          cfg.port.close();
        } catch {
          // Port may already be closed.
        }
      }
    };
    if (
      !record(cfg) ||
      cfg.type !== 'run' ||
      cfg.version !== VERSION ||
      !(cfg.port instanceof MessagePort) ||
      !(cfg.sab instanceof SharedArrayBuffer) ||
      cfg.sab.byteLength < SYNC_MIN_SAB_BYTES ||
      typeof cfg.timeout !== 'number' ||
      !Number.isInteger(cfg.timeout) ||
      cfg.timeout < 0 ||
      typeof cfg.killSignal !== 'string' ||
      !Object.hasOwn(OS_SIGNALS, cfg.killSignal) ||
      typeof cfg.maxBuffer !== 'number' ||
      Number.isNaN(cfg.maxBuffer) ||
      cfg.maxBuffer < 0
    ) {
      closeInitPorts();
      return;
    }
    const port = cfg.port;
    const version = cfg.version;
    const killSignal = cfg.killSignal;
    const maxBuffer = cfg.maxBuffer;
    const ignoredStdout = cfg.ignoredStdout === true;
    const ignoredStderr = cfg.ignoredStderr === true;
    const routeStdout =
      cfg.routeStdout === 'stdout' ? 'stdout' : cfg.routeStdout === 'stderr' ? 'stderr' : null;
    const routeStderr =
      cfg.routeStderr === 'stdout' ? 'stdout' : cfg.routeStderr === 'stderr' ? 'stderr' : null;
    const pipeStdout = cfg.pipeStdout === true;
    const pipeStderr = cfg.pipeStderr === true;

    const control = new Int32Array(cfg.sab, 0, 16);
    const payload = new Uint8Array(cfg.sab, SYNC_HEADER_BYTES);
    const chunkCap = payload.byteLength;

    let pid = 0;
    let done = false;
    let capturedBytes = 0;
    let errorKind = SYNC_ERR_NONE;
    let errorText = '';
    let killedByLimit = false;
    let recordedSignal = 0;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

    const sendPacket = (op: number, bytes: Uint8Array) => {
      if (bytes.byteLength === 0) return;
      let offset = 0;
      const total = bytes.byteLength;
      while (offset < total) {
        const len = Math.min(total - offset, chunkCap);
        payload.set(bytes.subarray(offset, offset + len), 0);
        Atomics.store(control, SYNC_CTRL_LEN_OR_PID, len);
        Atomics.store(control, SYNC_CTRL_ACK, 0);
        Atomics.store(control, SYNC_CTRL_OP, op);
        Atomics.notify(control, SYNC_CTRL_OP, 1);
        Atomics.wait(control, SYNC_CTRL_ACK, 0);
        offset += len;
      }
    };

    const finish = (hasStatus: number, status: number, signalCode: number) => {
      if (done) return;
      done = true;
      activeAbort = null;
      if (timeoutTimer !== null) hostClearTimeout(timeoutTimer);
      if (forceKillTimer !== null) hostClearTimeout(forceKillTimer);
      let errLen = 0;
      if (errorKind === SYNC_ERR_FAULT && errorText) {
        const encoded = textEncoder.encode(errorText);
        errLen = Math.min(encoded.byteLength, chunkCap);
        payload.set(encoded.subarray(0, errLen), 0);
      }
      Atomics.store(control, SYNC_CTRL_LEN_OR_PID, pid);
      Atomics.store(control, SYNC_CTRL_HAS_STATUS, killedByLimit ? 0 : hasStatus);
      Atomics.store(control, SYNC_CTRL_STATUS, status | 0);
      Atomics.store(control, SYNC_CTRL_SIGNAL, killedByLimit ? recordedSignal : signalCode);
      Atomics.store(control, SYNC_CTRL_ERR_KIND, errorKind);
      Atomics.store(control, SYNC_CTRL_ERR_LEN, errLen);
      Atomics.store(control, SYNC_CTRL_OP, SYNC_OP_DONE);
      Atomics.notify(control, SYNC_CTRL_OP, 1);
      try {
        port.onmessage = null;
        port.close();
      } catch {
        // Port already closed.
      }
    };

    const abortWithFault = (reason: unknown) => {
      if (done) return;
      try {
        port.postMessage({ type: 'kill', version, signal: 'SIGKILL' });
      } catch {
        // Ignore closed port.
      }
      const code = record(reason) && typeof reason.code === 'string' ? reason.code : 'EIO';
      const msg = reason instanceof Error ? reason.message : String(reason);
      errorKind = SYNC_ERR_FAULT;
      errorText = `${code}\n${msg}`;
      finish(0, 0, 0);
    };
    activeAbort = abortWithFault;

    const triggerKill = (kind: number) => {
      if (done || killedByLimit) return;
      if (killSignal !== 'SIGTERM' && killSignal !== 'SIGINT' && killSignal !== 'SIGKILL') {
        abortWithFault(fault('ENOSYS', `Unsupported killSignal: ${killSignal}`));
        return;
      }
      killedByLimit = true;
      errorKind = kind;
      recordedSignal = CODE_FROM_SIGNAL[killSignal] ?? 1;
      try {
        port.postMessage({ type: 'kill', version, signal: killSignal });
      } catch {
        // Ignore closed port.
      }
      if (killSignal !== 'SIGKILL') {
        forceKillTimer = hostSetTimeout(() => {
          if (!done) {
            try {
              port.postMessage({ type: 'kill', version, signal: 'SIGKILL' });
            } catch {
              // Ignore closed port.
            }
          }
        }, 25);
      }
    };

    try {
      if (cfg.timeout > 0) {
        timeoutTimer = hostSetTimeout(() => {
          timeoutTimer = null;
          triggerKill(SYNC_ERR_TIMEOUT);
        }, clampTimeout(cfg.timeout));
      }

      const inputSource = cfg.inputBytes instanceof Uint8Array ? cfg.inputBytes : null;
      let inputOffset = 0;
      let nextInputId = 1;
      let inFlightInputs = 0;
      let inputEofSent = false;
      let inputClosed = false;
      const inputChunkSize = Math.min(
        65536,
        typeof cfg.inputQueueBytes === 'number' && cfg.inputQueueBytes > 0
          ? cfg.inputQueueBytes
          : 65536,
      );
      const maxInflight =
        typeof cfg.maxInflight === 'number' && cfg.maxInflight >= 1
          ? Math.min(4, cfg.maxInflight)
          : 4;
      const limitErrKind =
        cfg.limitIsOutputBytes === true ? SYNC_ERR_OUTPUT_LIMIT : SYNC_ERR_MAXBUFFER;

      const pumpStdin = () => {
        if (!inputSource || done || inputClosed || inputEofSent) return;
        while (inFlightInputs < maxInflight && inputOffset < inputSource.byteLength) {
          const end = Math.min(inputOffset + inputChunkSize, inputSource.byteLength);
          const slice = new Uint8Array(inputSource.subarray(inputOffset, end));
          inputOffset = end;
          inFlightInputs++;
          try {
            port.postMessage(
              {
                type: 'stdin',
                version,
                id: nextInputId++,
                bytes: slice,
              },
              [slice.buffer],
            );
          } catch {
            inputClosed = true;
            return;
          }
        }
        if (inputOffset >= inputSource.byteLength && inFlightInputs === 0 && !inputEofSent) {
          inputEofSent = true;
          try {
            port.postMessage({ type: 'stdin', version, id: nextInputId++, bytes: null });
          } catch {
            inputClosed = true;
          }
        }
      };

      port.onmessage = (ev: MessageEvent<unknown>) => {
        try {
          const msg = ev.data;
          if (!record(msg) || msg.version !== version || done) return;
          if (msg.type === 'stdin-ack') {
            if (typeof msg.error === 'string') {
              inputClosed = true;
              // EPIPE/ESRCH with un-fully-consumed input is the child exiting
              // or closing fd 0 of its own accord (exit follows). Any other
              // failure (e.g. a real queue/protocol fault) must abort cleanly
              // rather than leaving the child unterminated/un-EOFed hanging
              // `Atomics.wait` in spawnSync.
              if (msg.code !== 'EPIPE' && msg.code !== 'ESRCH') {
                abortWithFault(
                  Object.assign(new Error(msg.error), {
                    code: typeof msg.code === 'string' ? msg.code : 'EIO',
                  }),
                );
              }
            } else if (msg.ignored === true) {
              inputClosed = true;
            } else {
              if (inFlightInputs > 0) inFlightInputs--;
              pumpStdin();
            }
          } else if (msg.type === 'stdin-error') {
            inputClosed = true;
          } else if (msg.type === 'spawned' && typeof msg.pid === 'number') {
            pid = msg.pid;
            pumpStdin();
          } else if (
            msg.type === 'output' &&
            (msg.stream === 'stdout' || msg.stream === 'stderr') &&
            msg.bytes instanceof Uint8Array
          ) {
            const isOut = msg.stream === 'stdout';
            const outBytes = msg.bytes;
            const ackBytes =
              typeof msg.cost === 'number' && Number.isSafeInteger(msg.cost) && msg.cost > 0
                ? msg.cost
                : outBytes.byteLength;
            const ackOut = () => {
              if (done || killedByLimit || ackBytes === 0) return;
              try {
                port.postMessage({ type: 'output-ack', version, bytes: ackBytes });
              } catch {
                // Ignore closed port.
              }
            };
            if (isOut ? ignoredStdout : ignoredStderr) {
              ackOut();
              return;
            }
            const route = isOut ? routeStdout : routeStderr;
            if (route === 'stdout') {
              sendPacket(SYNC_OP_INHERIT_STDOUT, outBytes);
            } else if (route === 'stderr') {
              sendPacket(SYNC_OP_INHERIT_STDERR, outBytes);
            } else if (isOut ? pipeStdout : pipeStderr) {
              if (!killedByLimit) {
                const remain = Math.max(0, Math.floor(maxBuffer) - capturedBytes);
                capturedBytes += outBytes.byteLength;
                if (capturedBytes > maxBuffer) {
                  if (cfg.limitIsOutputBytes === true) {
                    if (remain > 0)
                      sendPacket(
                        isOut ? SYNC_OP_PIPE_STDOUT : SYNC_OP_PIPE_STDERR,
                        outBytes.subarray(0, Math.min(remain, outBytes.byteLength)),
                      );
                  } else {
                    sendPacket(isOut ? SYNC_OP_PIPE_STDOUT : SYNC_OP_PIPE_STDERR, outBytes);
                  }
                  triggerKill(limitErrKind);
                } else {
                  sendPacket(isOut ? SYNC_OP_PIPE_STDOUT : SYNC_OP_PIPE_STDERR, outBytes);
                }
              }
            }
            ackOut();
          } else if (msg.type === 'exit' && typeof msg.code === 'number') {
            const sig = typeof msg.signal === 'string' ? (CODE_FROM_SIGNAL[msg.signal] ?? 0) : 0;
            finish(sig ? 0 : 1, msg.code, sig);
          } else if (msg.type === 'error' && typeof msg.message === 'string') {
            errorKind = SYNC_ERR_FAULT;
            errorText = (typeof msg.code === 'string' ? msg.code : 'EIO') + '\n' + msg.message;
            finish(0, 0, 0);
          }
        } catch (error) {
          abortWithFault(error);
        }
      };
    } catch (error) {
      abortWithFault(error);
    }
  };
}

// Require a full parent -> helper -> parent round-trip before replying
// sync-wait-ready. By the time the parent handles sync-wait-ready, its task
// queue has already delivered DedicatedWorker::OnScriptLoadStarted, this
// module worker has finished top-level evaluation and entered its event loop
// (receiving sync-wait-helper), and the parent->helper message channel has
// delivered a message end-to-end. Empirically, posting sync-wait-ready at
// top level during module evaluation deadlocked CJS entries that entered
// Atomics.wait in the onmessage microtask in Chromium (exact Blink internal
// ordering between post-evaluation startup and message dispatch was not
// traced, so keep the round-trip handshake).
self.onmessage = (bootEvent: MessageEvent<unknown>) => {
  const boot = bootEvent.data;
  if (record(boot) && boot.type === 'sync-wait-helper' && boot.version === VERSION) {
    installRunHandler();
    self.postMessage({ type: 'sync-wait-ready', version: VERSION });
  }
};
