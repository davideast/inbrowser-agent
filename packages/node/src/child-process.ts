import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import path from 'path-browserify';
import { Readable, Writable } from 'readable-stream/lib/stream.js';
import * as util from 'util/';
import { validateAbortSignal } from './arg-errors';
import { isBuiltin } from './builtin-modules';
import { getLoadedDiagnosticsChannel } from './builtins/diagnostics-channel';
import { type StdioSlot, forkStdio, markHandleStream, normalizeStdio } from './child-stdio';
import { captured } from './context-hook';
import { parseExecArgv } from './exec-argv';
import { fileURLToPath } from './file-url';
import type { createFs } from './fs';
import { ERRNO } from './fs-errors';
import { attachIpc } from './ipc';
import {
  abortError,
  invalidArgType,
  invalidArgValue,
  nodeError,
  outOfRange,
  validateInt32,
  validateObject,
} from './node-errors';
import { OS_SIGNALS } from './node-internal/uv-errmap';
import { type OutputPipes, closeOutputPipe } from './output-pipe';
import { resolvePosixBuiltinCandidate } from './posix-builtins';
import { type StdioBindings, VERSION, fault, record } from './protocol';
import { resourceLimits } from './resource-policy';
import { kCustomPromisifiedSymbol } from './util-promisify';
import { isWasmBinary } from './wasi';
import { NativeMessageChannel } from './worker-threads-marks';

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);
const hostQueueMicrotask = globalThis.queueMicrotask.bind(globalThis);
const HostWorker = globalThis.Worker;
const savedHostSelf = typeof self !== 'undefined' ? self : undefined;
const savedHostPost =
  savedHostSelf !== undefined && typeof savedHostSelf.postMessage === 'function'
    ? savedHostSelf.postMessage
    : undefined;
const postToHost = (message: unknown, transfer?: Transferable[]): void => {
  if (savedHostPost !== undefined) {
    if (transfer !== undefined) Reflect.apply(savedHostPost, savedHostSelf, [message, transfer]);
    else Reflect.apply(savedHostPost, savedHostSelf, [message]);
    return;
  }
  if (transfer !== undefined) self.postMessage(message, transfer);
  else self.postMessage(message);
};
const textEncoder = new TextEncoder();

const MAX_BUFFER = 1024 * 1024;
const SYNC_EXTRA_OPTIONS = new Set(['input', 'maxBuffer', 'encoding']);
const SYNC_HEADER_BYTES = 64;
const SYNC_MIN_SAB_BYTES = SYNC_HEADER_BYTES + 1024;
const SYNC_DEFAULT_PAYLOAD_BYTES = 256 * 1024;

const SYNC_CTRL_OP = 0;
const SYNC_CTRL_LEN_OR_PID = 1;
const SYNC_CTRL_HAS_STATUS = 2;
const SYNC_CTRL_STATUS = 3;
const SYNC_CTRL_SIGNAL = 4;
const SYNC_CTRL_ERR_KIND = 5;
const SYNC_CTRL_ERR_LEN = 6;
const SYNC_CTRL_ACK = 8;

const SYNC_OP_IDLE = 0;
const SYNC_OP_PIPE_STDOUT = 1;
const SYNC_OP_PIPE_STDERR = 2;
const SYNC_OP_INHERIT_STDOUT = 3;
const SYNC_OP_INHERIT_STDERR = 4;
const SYNC_OP_DONE = 7;

const SYNC_ERR_NONE = 0;
const SYNC_ERR_TIMEOUT = 1;
const SYNC_ERR_MAXBUFFER = 2;
const SYNC_ERR_FAULT = 3;
const SYNC_ERR_OUTPUT_LIMIT = 4;

const MAX_SPAWN_TIMEOUT = 0x7fffffff;
const clampTimeout = (value: number): number =>
  value > MAX_SPAWN_TIMEOUT ? MAX_SPAWN_TIMEOUT : value;

const SIGNAL_FROM_CODE: Record<number, ExitSignal> = {
  0: null,
  1: 'SIGTERM',
  2: 'SIGINT',
  3: 'SIGKILL',
  4: 'SIGPIPE',
  5: 'SIGABRT',
};
const CODE_FROM_SIGNAL: Record<string, number> = {
  SIGTERM: 1,
  SIGINT: 2,
  SIGKILL: 3,
  SIGPIPE: 4,
  SIGABRT: 5,
};

export function installSyncWaitHelper(): void {
  let activeAbort: ((reason: unknown) => void) | null = null;
  self.addEventListener('error', (event: ErrorEvent) => {
    event.preventDefault();
    activeAbort?.(event.error ?? event.message);
  });
  self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    event.preventDefault();
    activeAbort?.(event.reason);
  });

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

export type SupportedSignal = 'SIGTERM' | 'SIGINT' | 'SIGKILL';
type ExitSignal = SupportedSignal | 'SIGPIPE' | 'SIGABRT' | (string & {}) | null;

function validateChildProcessSpawnOptions(options: unknown): {
  file: string;
  args: unknown[];
  cwd: unknown;
  envPairs: string[];
  stdio: unknown;
  detached: unknown;
  uid: unknown;
  gid: unknown;
} {
  validateObject(options, 'options');
  const raw = options as Record<string, unknown>;
  if (
    Array.isArray(raw.stdio) &&
    raw.stdio.includes('ipc') &&
    raw.envPairs !== undefined &&
    !Array.isArray(raw.envPairs)
  ) {
    throw invalidArgType('options.envPairs', 'Array', raw.envPairs);
  }
  if (typeof raw.file !== 'string') {
    throw invalidArgType('options.file', 'string', raw.file);
  }
  if (raw.args !== undefined && !Array.isArray(raw.args)) {
    throw invalidArgType('options.args', 'Array', raw.args);
  }
  const envPairs = Array.isArray(raw.envPairs)
    ? raw.envPairs.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    file: raw.file,
    args: raw.args === undefined ? [] : raw.args,
    cwd: raw.cwd,
    envPairs,
    stdio: raw.stdio,
    detached: raw.detached,
    uid: raw.uid,
    gid: raw.gid,
  };
}

const DISPOSE_SYMBOL: symbol =
  typeof Symbol.dispose === 'symbol' ? Symbol.dispose : Symbol.for('nodejs.dispose');

export class ChildProcess extends EventEmitter {
  stdin: Writable | null | undefined = undefined;
  stdout: Readable | null | undefined = undefined;
  stderr: Readable | null | undefined = undefined;
  stdio: Array<Writable | Readable | null | undefined> | undefined = undefined;
  pid: number | undefined = undefined;
  killed = false;
  connected = false;
  exitCode: number | null = null;
  signalCode: ExitSignal = null;
  spawnfile = '';
  spawnargs: string[] = [];

  kill(_signal?: unknown): boolean {
    return false;
  }

  spawn(options: unknown): this {
    validateChildProcessSpawnOptions(options);
    throw fault('ENOSYS', 'ChildProcess.prototype.spawn requires an active container runtime');
  }
}

Object.defineProperty(ChildProcess.prototype, DISPOSE_SYMBOL, {
  enumerable: false,
  configurable: true,
  writable: true,
  value(this: ChildProcess) {
    if (!this.killed) {
      this.kill();
    }
  },
});

function validateNullFreeString(value: string, name: string): void {
  if (value.includes('\0')) {
    throw invalidArgValue(name, value, 'must be a string without null bytes');
  }
}

export function validateTimeout(timeout: unknown): void {
  if (
    timeout != null &&
    !(typeof timeout === 'number' && Number.isInteger(timeout) && timeout >= 0)
  ) {
    throw outOfRange('timeout', 'an unsigned integer', timeout);
  }
}

export function validateMaxBuffer(maxBuffer: unknown): void {
  if (maxBuffer != null && !(typeof maxBuffer === 'number' && maxBuffer >= 0)) {
    throw outOfRange('options.maxBuffer', 'a positive number', maxBuffer);
  }
}

const SIGNAL_BY_NUMBER = (() => {
  const reverse = new Map<number, string>();
  for (const [name, code] of Object.entries(OS_SIGNALS)) {
    if (name === 'SIGIOT') continue;
    if (!reverse.has(code)) reverse.set(code, name);
  }
  return reverse;
})();

export function validateKillSignal(killSignal: unknown): string {
  if (killSignal == null) return 'SIGTERM';
  if (typeof killSignal === 'string') {
    const upper = killSignal.toUpperCase();
    if (Object.hasOwn(OS_SIGNALS, upper)) return upper;
    throw nodeError(TypeError, 'ERR_UNKNOWN_SIGNAL', `Unknown signal: ${killSignal}`);
  }
  if (typeof killSignal === 'number') {
    const name = Number.isInteger(killSignal) ? SIGNAL_BY_NUMBER.get(killSignal) : undefined;
    if (name) return name;
    throw nodeError(TypeError, 'ERR_UNKNOWN_SIGNAL', `Unknown signal: ${killSignal}`);
  }
  throw invalidArgType('options.killSignal', ['string', 'number'], killSignal);
}

export function sanitizeKillSignal(killSignal: unknown): SupportedSignal {
  const normalized = validateKillSignal(killSignal);
  if (normalized === 'SIGTERM' || normalized === 'SIGINT' || normalized === 'SIGKILL') {
    return normalized;
  }
  throw fault('ENOSYS', `Unsupported killSignal: ${normalized}`);
}

const ALLOWED_SPAWN_OPTIONS = new Set([
  'cwd',
  'env',
  'stdio',
  'windowsHide',
  'windowsVerbatimArguments',
  'shell',
  'stdioString',
  'argv0',
  'encoding',
  'serialization',
  'timeout',
  'killSignal',
  'detached',
  'uid',
  'gid',
  'signal',
]);

export interface NormalizedSpawnSpec {
  originalFile: string;
  spawnargs: string[];
  effectiveFile: string;
  effectiveArgs: string[];
  argv0?: string;
  serialization?: 'json' | 'advanced';
  cwd: string;
  env: Record<string, string>;
  stdio: unknown;
  timeout: number;
  killSignal: string;
  detached: boolean;
  uid?: number;
  gid?: number;
  signal?: AbortSignal;
}

export function normalizeSpawnSpec(
  file: unknown,
  args: unknown,
  options: unknown,
  defaults: () => { cwd: string; env: Record<string, unknown>; execArgv: string[] },
  extraAllowedKeys?: ReadonlySet<string>,
  onShellArgsWarning?: () => void,
): { spec: NormalizedSpawnSpec; rawOptions: Record<string, unknown> } {
  if (typeof file !== 'string') throw invalidArgType('file', 'string', file);
  validateNullFreeString(file, 'file');
  if (file.length === 0) throw invalidArgValue('file', file, 'cannot be empty');

  let rawArgs: unknown[];
  let rawOpts: unknown = options;
  if (Array.isArray(args)) {
    rawArgs = Array.from(args);
  } else if (args == null) {
    rawArgs = [];
  } else if (typeof args !== 'object') {
    throw invalidArgType('args', 'object', args);
  } else {
    rawOpts = args;
    rawArgs = [];
  }

  const stringArgs: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const item = rawArgs[i];
    if (typeof item === 'symbol') {
      throw new TypeError('Cannot convert a Symbol value to a string');
    }
    const str = String(item);
    validateNullFreeString(str, `args[${i}]`);
    stringArgs.push(str);
  }

  let opts: Record<string, unknown>;
  if (rawOpts === undefined) {
    opts = {};
  } else {
    validateObject(rawOpts, 'options');
    opts = { ...rawOpts };
  }

  if (opts.stdioString !== undefined) {
    throw fault('ENOSYS', 'stdioString is not a child spawn option');
  }
  for (const key of Object.keys(opts)) {
    if (!ALLOWED_SPAWN_OPTIONS.has(key) && !extraAllowedKeys?.has(key)) {
      throw fault('ENOSYS', 'Unsupported child spawn option');
    }
  }
  const signal = validateAbortSignal(opts.signal, 'options.signal');
  if (opts.detached != null && typeof opts.detached !== 'boolean') {
    throw invalidArgType('options.detached', 'boolean', opts.detached);
  }
  if (opts.windowsHide != null && typeof opts.windowsHide !== 'boolean') {
    throw invalidArgType('options.windowsHide', 'boolean', opts.windowsHide);
  }
  if (opts.uid != null) {
    validateInt32(opts.uid, 'options.uid');
  }
  if (opts.gid != null) {
    validateInt32(opts.gid, 'options.gid');
  }
  if (opts.windowsVerbatimArguments != null && typeof opts.windowsVerbatimArguments !== 'boolean') {
    throw invalidArgType(
      'options.windowsVerbatimArguments',
      'boolean',
      opts.windowsVerbatimArguments,
    );
  }
  if (opts.shell != null && typeof opts.shell !== 'boolean' && typeof opts.shell !== 'string') {
    throw invalidArgType('options.shell', ['boolean', 'string'], opts.shell);
  }
  if (opts.argv0 != null) {
    if (typeof opts.argv0 !== 'string') throw invalidArgType('options.argv0', 'string', opts.argv0);
    validateNullFreeString(opts.argv0, 'options.argv0');
  }
  if (
    opts.serialization !== undefined &&
    opts.serialization !== 'json' &&
    opts.serialization !== 'advanced'
  ) {
    throw invalidArgValue(
      'options.serialization',
      opts.serialization,
      "must be one of: undefined, 'json', 'advanced'",
    );
  }

  validateTimeout(opts.timeout);
  const timeout = typeof opts.timeout === 'number' ? opts.timeout : 0;
  const killSignal = validateKillSignal(opts.killSignal);

  const inherited = defaults();
  let cwd = inherited.cwd;
  if (opts.cwd != null) {
    let cwdStr: string;
    if (opts.cwd instanceof URL) {
      cwdStr = fileURLToPath(opts.cwd);
    } else if (
      record(opts.cwd) &&
      typeof opts.cwd.href === 'string' &&
      opts.cwd.protocol === 'file:'
    ) {
      cwdStr = fileURLToPath(new URL(opts.cwd.href));
    } else if (Buffer.isBuffer(opts.cwd)) {
      cwdStr = opts.cwd.toString('utf8');
    } else if (typeof opts.cwd === 'string') {
      cwdStr = opts.cwd;
    } else {
      throw invalidArgType('options.cwd', ['string', 'Buffer', 'URL'], opts.cwd);
    }
    validateNullFreeString(cwdStr, 'options.cwd');
    cwd = path.resolve(inherited.cwd, cwdStr);
  }

  let effectiveFile = file;
  let effectiveArgs = stringArgs;
  if (opts.shell) {
    if (stringArgs.length > 0) {
      onShellArgsWarning?.();
    }
    if (typeof opts.shell === 'string') {
      validateNullFreeString(opts.shell, 'options.shell');
      effectiveFile = opts.shell;
    } else {
      effectiveFile = '/bin/sh';
    }
    effectiveArgs = ['-c', [file, ...stringArgs].join(' ')];
  }

  const suppliedEnv = opts.env ?? inherited.env;
  if (!record(suppliedEnv)) {
    throw fault('EINVAL', 'Invalid child cwd or environment');
  }
  const env: Record<string, string> = {};
  for (const key in suppliedEnv) {
    if (key === '__proto__') continue;
    const value = suppliedEnv[key];
    if (value !== undefined) {
      if (typeof value === 'symbol') {
        throw new TypeError('Cannot convert a Symbol value to a string');
      }
      validateNullFreeString(key, `options.env['${key}']`);
      const coerced = String(value);
      validateNullFreeString(coerced, `options.env['${key}']`);
      Object.defineProperty(env, key, {
        value: coerced,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  return {
    spec: {
      originalFile: effectiveFile,
      spawnargs: effectiveArgs,
      effectiveFile,
      effectiveArgs,
      ...(typeof opts.argv0 === 'string' ? { argv0: opts.argv0 } : {}),
      ...(opts.serialization !== undefined ? { serialization: opts.serialization } : {}),
      cwd,
      env,
      stdio: opts.stdio,
      timeout,
      killSignal,
      detached: opts.detached === true,
      ...(typeof opts.uid === 'number' ? { uid: opts.uid } : {}),
      ...(typeof opts.gid === 'number' ? { gid: opts.gid } : {}),
      ...(signal !== undefined ? { signal } : {}),
    },
    rawOptions: opts,
  };
}

export type ResolvedTarget =
  | { ok: true; command: 'node' | 'sh' | 'posix'; args: string[] }
  | { ok: false; code: 'ENOENT' | 'EACCES'; errno: -2 | -13 };

export function resolveSpawnTarget(
  effectiveFile: string,
  effectiveArgs: string[],
  cwd: string,
  env: Record<string, string>,
  fs: ReturnType<typeof createFs>,
): ResolvedTarget {
  if (effectiveFile === 'node' || effectiveFile === '/bin/node') {
    return { ok: true, command: 'node', args: effectiveArgs };
  }
  if (effectiveFile === 'sh' || effectiveFile === '/bin/sh') {
    return { ok: true, command: 'sh', args: effectiveArgs };
  }

  const searchPath = typeof env.PATH === 'string' ? env.PATH : '/bin';
  const candidates = effectiveFile.includes('/')
    ? [path.resolve(cwd, effectiveFile)]
    : searchPath.split(':').map((dir) => path.resolve(cwd, dir || '.', effectiveFile));

  let denied = false;
  for (const candidate of candidates) {
    if (fs.statSync) {
      try {
        const stat = fs.statSync(candidate);
        if (record(stat) && typeof stat.isFile === 'function' && stat.isFile()) {
          if (isWasmBinary(fs, candidate)) {
            return { ok: true, command: 'node', args: [candidate, ...effectiveArgs] };
          }
          if (fs.accessSync) {
            try {
              fs.accessSync(candidate, 1);
            } catch (err) {
              if (!record(err) || err.code !== 'EACCES') throw err;
              denied = true;
              continue;
            }
          }
          if (fs.readFileSync) {
            const source = fs.readFileSync(candidate, 'utf8');
            if (typeof source === 'string') {
              const header = source.split('\n', 1)[0]?.trim();
              if (header === '#!/usr/bin/env node' || header === '#!/bin/node') {
                return { ok: true, command: 'node', args: [candidate, ...effectiveArgs] };
              }
            }
          }
          throw fault('ENOSYS', `Unsupported executable interpreter: ${candidate}`);
        }
        if (record(stat) && typeof stat.isDirectory === 'function' && stat.isDirectory()) {
          denied = true;
          continue;
        }
      } catch (err) {
        if (!record(err) || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) throw err;
      }
    }
    if (candidate === '/bin/node') {
      if (effectiveArgs.length === 0) {
        throw fault('ENOSYS', 'Child spawn requires a Node entry file');
      }
      return { ok: true, command: 'node', args: effectiveArgs };
    }
    if (candidate === '/bin/sh') {
      if (effectiveArgs.length === 0) {
        throw fault('ENOSYS', 'Child spawn requires shell arguments');
      }
      return { ok: true, command: 'sh', args: effectiveArgs };
    }
    const posixBuiltin = resolvePosixBuiltinCandidate(candidate);
    if (posixBuiltin) {
      return { ok: true, command: 'posix', args: [posixBuiltin, ...effectiveArgs] };
    }
  }

  return denied
    ? { ok: false, code: 'EACCES', errno: -13 }
    : { ok: false, code: 'ENOENT', errno: -2 };
}

export function makeSpawnErrnoError(
  syscallPrefix: string,
  code: 'ENOENT' | 'ENOTDIR' | 'EACCES' | 'EPERM' | 'EINVAL' | 'ETIMEDOUT' | 'ENOBUFS',
  errno: number,
  file: string,
  spawnargs: string[],
): Error {
  const syscall = `${syscallPrefix} ${file}`;
  return Object.assign(new Error(`${syscall} ${code}`), {
    errno,
    code,
    syscall,
    path: file,
    spawnargs: Array.from(spawnargs),
  });
}

export type PrepareSyncChild = (
  entryPath: string,
  preloads: string[],
  cwd: string,
  evalSource?: string,
) => Promise<void>;

export function createChildProcess(
  defaults: () => { cwd: string; env: Record<string, unknown>; execArgv: string[] },
  retain: () => void,
  release: () => void,
  inheritedOutput: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => void,
  inheritedPipes: OutputPipes,
  prepareStdio: (bindings: StdioBindings) => { bindings: StdioBindings; release: () => void },
  fs: ReturnType<typeof createFs>,
  onPrepareSync?: (prepare: PrepareSyncChild) => void,
  emitWarning?: (message: string, type?: string, code?: string) => void,
  allocPid?: () => number | undefined,
) {
  let syncHelper: Worker | null = null;
  let syncHelperReady: Promise<void> | null = null;
  let warnedDep0190 = false;
  const warnShellArgs = () => {
    if (warnedDep0190) return;
    warnedDep0190 = true;
    emitWarning?.(
      'Passing args to a child process with shell option true can lead to security ' +
        'vulnerabilities, as the arguments are not escaped, only concatenated.',
      'DeprecationWarning',
      'DEP0190',
    );
  };

  const mayUseSyncChild = (
    entryPath: string,
    preloads: string[],
    cwd: string,
    evalSource?: string,
  ): boolean => {
    if (preloads.some((preload) => !preload.startsWith('.') && !preload.startsWith('/'))) {
      return true;
    }
    const canonicalizeFile = (file: string): string | null => {
      if (!fs.realpathSync) return null;
      try {
        const real = fs.realpathSync(file);
        return typeof real === 'string' ? real : null;
      } catch {
        return null;
      }
    };
    const resolveLocalFile = (baseDir: string, spec: string): string | null => {
      if (!spec || spec === '-') return null;
      const candidate = path.resolve(baseDir, spec);
      for (const file of [candidate, `${candidate}.js`, `${candidate}.cjs`, `${candidate}.mjs`]) {
        try {
          const st = fs.statSync(file);
          if (record(st) && typeof st.isFile === 'function' && st.isFile()) {
            return canonicalizeFile(file);
          }
        } catch {
          // Continue probing extensions.
        }
      }
      try {
        const dirSt = fs.statSync(candidate);
        if (record(dirSt) && typeof dirSt.isDirectory === 'function' && dirSt.isDirectory()) {
          // Directory packages with package.json ("main" / "exports") are treated
          // conservatively as sync-capable rather than duplicating full CJS/ESM resolution.
          try {
            const pkgSt = fs.statSync(path.join(candidate, 'package.json'));
            if (record(pkgSt) && typeof pkgSt.isFile === 'function' && pkgSt.isFile()) {
              return null;
            }
          } catch {
            // No package.json in directory; probe index files below.
          }
          for (const indexName of ['index.js', 'index.cjs', 'index.mjs']) {
            const indexFile = path.join(candidate, indexName);
            try {
              const idxSt = fs.statSync(indexFile);
              if (record(idxSt) && typeof idxSt.isFile === 'function' && idxSt.isFile()) {
                return canonicalizeFile(indexFile);
              }
            } catch {
              // Continue probing index extensions.
            }
          }
        }
      } catch {
        // Directory does not exist.
      }
      return null;
    };

    const queue: string[] = [];
    for (const preload of preloads) {
      const resolvedPreload = resolveLocalFile(cwd, preload);
      if (!resolvedPreload) return true;
      queue.push(resolvedPreload);
    }
    if (evalSource !== undefined) {
      queue.push('\0eval');
    } else {
      const rootFile = resolveLocalFile(cwd, entryPath);
      if (!rootFile) return true;
      queue.push(rootFile);
    }

    const visited = new Set<string>();
    const dynamicCallPattern =
      /\b(?:require|import|getBuiltinModule)\s*\(\s*(?!['"][^'"]+['"]\s*\))/;
    const dynamicEvalPattern = /\b(?:eval|Function|vm|createRequire|_load|_compile|Reflect)\b/;
    const computedProcessPattern = /\bprocess\s*\[/;
    const specPattern =
      /\b(?:require|import|getBuiltinModule)\s*\(\s*(['"])([^'"]+)\1\s*\)|\b(?:from|import)\s*(['"])([^'"]+)\3/g;

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || visited.has(current)) continue;
      if (visited.size >= 24) return true;
      visited.add(current);
      if (current.endsWith('.json') || current.endsWith('.node')) continue;

      let source: unknown;
      if (current === '\0eval') {
        source = evalSource;
      } else {
        try {
          source = fs.readFileSync(current, 'utf8');
        } catch {
          return true;
        }
      }
      if (typeof source !== 'string') return true;

      if (
        source.includes('child_process') ||
        (source.includes('node:test') && /\brun\b/.test(source)) ||
        source.includes('spawnSync') ||
        source.includes('execFileSync') ||
        source.includes('execSync') ||
        source.includes('getBuiltin') ||
        computedProcessPattern.test(source) ||
        dynamicEvalPattern.test(source) ||
        dynamicCallPattern.test(source) ||
        /\\[xu]/i.test(source)
      ) {
        return true;
      }

      for (const match of source.matchAll(specPattern)) {
        const spec = match[2] ?? match[4];
        if (!spec) continue;
        if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
          const next = resolveLocalFile(current === '\0eval' ? cwd : path.dirname(current), spec);
          if (!next) return true;
          if (!visited.has(next)) queue.push(next);
        } else if (spec.startsWith('#') || !isBuiltin(spec)) {
          return true;
        }
      }
    }
    return false;
  };

  // PlzDedicatedWorker in Chromium delivers DedicatedWorker::OnScriptLoadStarted on
  // this parent Worker's task runner before starting the nested Worker thread, so a
  // nested Worker cannot finish starting if constructed synchronously inside spawnSync
  // right before Atomics.wait. Pre-booting asynchronously when mayUseSyncChild holds—and
  // never calling worker.terminate() before Atomics.wait / self.close on process exit so
  // Blink's ContextDestroyed() tears it down synchronously—avoids both deadlocks and leaks.
  const prepareSyncHelper: PrepareSyncChild = (entryPath, preloads, cwd, evalSource) => {
    if (syncHelperReady !== null) return syncHelperReady;
    if (typeof HostWorker !== 'function') return Promise.resolve();
    if (!mayUseSyncChild(entryPath, preloads, cwd, evalSource)) return Promise.resolve();
    syncHelperReady = new Promise<void>((resolve, reject) => {
      let settled = false;
      const worker = new HostWorker(new URL('process.js', import.meta.url), { type: 'module' });
      const timer = hostSetTimeout(() => {
        if (settled) return;
        settled = true;
        worker.terminate();
        reject(fault('ETIMEDOUT', 'Sync child helper worker startup timed out'));
      }, 5000);
      worker.onmessage = (ev: MessageEvent<unknown>) => {
        if (settled) return;
        if (record(ev.data) && ev.data.type === 'sync-wait-ready' && ev.data.version === VERSION) {
          settled = true;
          hostClearTimeout(timer);
          syncHelper = worker;
          resolve();
        }
      };
      worker.onerror = (ev) => {
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
        if (syncHelper === worker) syncHelper = null;
        if (settled) {
          worker.terminate();
          return;
        }
        settled = true;
        hostClearTimeout(timer);
        worker.terminate();
        reject(fault('EASSET', ev.message || 'Sync child helper worker failed to start'));
      };
      worker.postMessage({ type: 'sync-wait-helper', version: VERSION });
    });
    return syncHelperReady;
  };

  onPrepareSync?.(prepareSyncHelper);

  const prepareStdioRoutes = (slots: readonly StdioSlot[]) => {
    // Acquire file references synchronously, before spawn returns to the guest.
    // A parent's own standard descriptor in its own slot is plain inheritance.
    const prepared = prepareStdio(
      slots.map((slot, index) =>
        slot === 'inherit' || slot === index ? 'inherit' : typeof slot === 'number' ? slot : null,
      ),
    );
    // A binding the kernel left as 'inherit' or as a standard descriptor number is
    // one of this process's own streams; a file-backed one came back as an alias.
    const inheritedStream = (index: 1 | 2): 'stdout' | 'stderr' | undefined => {
      const binding = prepared.bindings[index];
      if (binding === 'inherit') return index === 1 ? 'stdout' : 'stderr';
      return binding === 1 ? 'stdout' : binding === 2 ? 'stderr' : undefined;
    };
    const routes = { stdout: inheritedStream(1), stderr: inheritedStream(2) };
    if (
      prepared.bindings[0] === 1 ||
      prepared.bindings[0] === 2 ||
      prepared.bindings[1] === 0 ||
      prepared.bindings[2] === 0
    ) {
      prepared.release();
      throw fault(
        'ENOSYS',
        'Reading from an inherited output stream or writing to inherited input is unsupported',
      );
    }
    return { prepared, routes };
  };

  const spawnInternal = (
    command: unknown,
    args: unknown = [],
    options: unknown = {},
    ipcSerialization: 'json' | 'advanced' = 'json',
    execArgv: string[] = [],
    targetChild?: ChildProcess,
  ) => {
    const { spec } = normalizeSpawnSpec(command, args, options, defaults, undefined, warnShellArgs);
    const resolvedSerialization = spec.serialization ?? ipcSerialization;
    if (
      (spec.uid !== undefined && spec.uid >= 0 && spec.uid !== 1000) ||
      (spec.gid !== undefined && spec.gid >= 0 && spec.gid !== 1000)
    ) {
      throw makeSpawnErrnoError('spawn', 'EPERM', -1, spec.originalFile, spec.spawnargs);
    }
    const resolved = resolveSpawnTarget(
      spec.effectiveFile,
      spec.effectiveArgs,
      spec.cwd,
      spec.env,
      fs,
    );
    // Node reads a falsy stdio as its default; fork and spawn share this normalization.
    const {
      slots,
      pipes,
      ipc: wantsIpc,
      entries,
    } = normalizeStdio(spec.stdio || 'pipe', util.inspect);
    const shell = resolved.ok && resolved.command === 'sh';
    if (wantsIpc && shell) {
      throw fault('ENOSYS', 'An IPC channel is only supported for Node children');
    }
    const { prepared, routes } = prepareStdioRoutes(slots);
    const ignored = { stdout: slots[1] === 'ignore', stderr: slots[2] === 'ignore' };
    const ipcPorts = wantsIpc ? new NativeMessageChannel() : undefined;
    const channel = new NativeMessageChannel();
    let settled = false;
    let finished = false;
    let exitPending = false;
    let nextWrite = 0;
    const writes = new Map<number, (error?: Error | null, ignored?: boolean) => void>();
    const stdinStep = Math.min(65536, resourceLimits().child.inputQueueBytes);
    let stdinRef: Writable | null = null;
    const hasStdinErrorListener = () => (stdinRef?.listenerCount('error') ?? 0) > 0;
    const sendOne = (
      bytes: Uint8Array | null,
      cb: (error?: Error | null, ignored?: boolean) => void,
    ) => {
      if (settled) {
        cb(fault('EPIPE', 'Child exited'), !finished);
        return;
      }
      const id = ++nextWrite;
      writes.set(id, cb);
      if (exitPending) return;
      try {
        if (bytes === null) {
          channel.port1.postMessage({ type: 'stdin', version: VERSION, id, bytes: null });
        } else {
          const copy = new Uint8Array(bytes);
          channel.port1.postMessage({ type: 'stdin', version: VERSION, id, bytes: copy }, [
            copy.buffer,
          ]);
        }
      } catch (error) {
        writes.delete(id);
        cb(error instanceof Error ? error : fault('EIO', String(error)));
      }
    };
    const sendInput = (bytes: Uint8Array | null, complete: (error?: Error | null) => void) => {
      const callback = captured(complete);
      if ((settled || exitPending) && !finished && !hasStdinErrorListener()) {
        callback();
        return;
      }
      const parts: Array<Uint8Array | null> = [];
      if (bytes === null) parts.push(null);
      else if (bytes.byteLength === 0) parts.push(bytes);
      else
        for (let off = 0; off < bytes.byteLength; off += stdinStep)
          parts.push(bytes.subarray(off, Math.min(off + stdinStep, bytes.byteLength)));
      let idx = 0;
      const step = (err?: Error | null, ignoredFlag?: boolean) => {
        if (ignoredFlag) {
          if (!hasStdinErrorListener()) {
            callback();
            return;
          }
          callback(err ?? fault('EPIPE', 'Child exited'));
          return;
        }
        if (err) {
          callback(err);
          return;
        }
        if (idx >= parts.length) {
          callback();
          return;
        }
        sendOne(parts[idx++]!, step);
      };
      step();
    };
    const stdin =
      slots[0] === 'pipe'
        ? markHandleStream(
            new Writable({
              write(chunk: unknown, _encoding, callback) {
                if (!(chunk instanceof Uint8Array)) {
                  callback(fault('EINVAL', 'Invalid stdin bytes'));
                  return;
                }
                sendInput(chunk, callback);
              },
              final(callback) {
                sendInput(null, callback);
              },
            }),
          )
        : null;
    if (stdin) {
      Object.defineProperty(stdin, 'readable', {
        value: false,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    }
    stdinRef = stdin;
    const outputPipes: OutputPipes = {
      stdout: routes.stdout ? inheritedPipes[routes.stdout] : new SharedArrayBuffer(4),
      stderr: routes.stderr ? inheritedPipes[routes.stderr] : new SharedArrayBuffer(4),
    };
    const outInfo = {
      stdout: { wants: false, touched: false, unacked: 0 },
      stderr: { wants: false, touched: false, unacked: 0 },
    };
    let untouchedTimer: ReturnType<typeof setTimeout> | undefined;
    const markTouched = (name: 'stdout' | 'stderr') => {
      outInfo[name].touched = true;
      flushOutputAcks();
    };
    const reader = (name: 'stdout' | 'stderr') => {
      const stream = markHandleStream(
        new Readable({
          highWaterMark: Math.min(16384, resourceLimits().child.outputBytes),
          read() {
            // maybeReadMore calls _read even on unconsumed streams, so do not
            // mark touched here; real Node also drains flowing=null on exit.
            outInfo[name].wants = true;
            // _read runs before read() dequeues; defer when over limit so a
            // draining read does not spuriously arm the deadlock timer and stall.
            if (this.readableLength <= resourceLimits().child.outputBytes) flushOutputAcks();
            if (outInfo[name].unacked > 0 || untouchedTimer !== undefined)
              hostQueueMicrotask(flushOutputAcks);
          },
          destroy(error, callback) {
            closeOutputPipe(outputPipes[name]);
            callback(error);
            flushOutputAcks();
          },
        }),
      );
      stream.on('newListener', (ev: string | symbol) => {
        if (ev === 'data' || ev === 'readable') hostQueueMicrotask(() => markTouched(name));
      });
      stream.on('resume', () => {
        // Do not force wants: resume() defers flow and a slow/pausing consumer
        // would ratchet readableLength up to outputBytes. _read signals demand.
        markTouched(name);
      });
      return stream;
    };
    const initialState: {
      pid: number | undefined;
      exitCode: number | null;
      signalCode: ExitSignal;
    } = {
      pid: undefined,
      exitCode: null,
      signalCode: null,
    };
    const child = Object.assign(targetChild ?? new BoundChildProcess(), {
      ...initialState,
      spawnfile: spec.effectiveFile,
      spawnargs: [spec.argv0 ?? spec.effectiveFile, ...spec.effectiveArgs],
      killed: false,
      kill(signal: unknown = 'SIGTERM') {
        let sigName: 'SIGINT' | 'SIGTERM' | 'SIGKILL' | undefined;
        if (signal === 0) return !settled && !exitPending;
        if (typeof signal === 'number') {
          if (signal === OS_SIGNALS.SIGTERM) sigName = 'SIGTERM';
          else if (signal === OS_SIGNALS.SIGINT) sigName = 'SIGINT';
          else if (signal === OS_SIGNALS.SIGKILL) sigName = 'SIGKILL';
          else if (!Object.values(OS_SIGNALS).includes(signal)) {
            throw nodeError(TypeError, 'ERR_UNKNOWN_SIGNAL', `Unknown signal: ${String(signal)}`);
          }
        } else if (typeof signal === 'string') {
          if (signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGKILL') sigName = signal;
          else if (!Object.hasOwn(OS_SIGNALS, signal)) {
            throw nodeError(TypeError, 'ERR_UNKNOWN_SIGNAL', `Unknown signal: ${signal}`);
          }
        } else {
          throw nodeError(TypeError, 'ERR_UNKNOWN_SIGNAL', `Unknown signal: ${String(signal)}`);
        }
        if (!sigName) throw fault('ENOSYS', 'Only SIGTERM, SIGINT and SIGKILL are supported');
        if (settled || exitPending) return false;
        channel.port1.postMessage({ type: 'kill', version: VERSION, signal: sigName });
        child.killed = true;
        return true;
      },
      stdout: slots[1] === 'pipe' && !pipes[1] ? reader('stdout') : null,
      stderr: slots[2] === 'pipe' && !pipes[2] ? reader('stderr') : null,
      stdin: pipes[0] ? null : stdin,
      connected: false,
    });
    const outStreams = {
      stdout: child.stdout ?? (slots[1] === 'pipe' ? reader('stdout') : null),
      stderr: child.stderr ?? (slots[2] === 'pipe' ? reader('stderr') : null),
    };
    const bridgedInput = pipes[0] && stdin ? (pipes[0] as Readable) : null;
    if (bridgedInput && stdin) bridgedInput.pipe(stdin);
    for (const [idx, name] of [
      [1, 'stdout'],
      [2, 'stderr'],
    ] as const) {
      const target = pipes[idx] as Writable | null;
      const source = outStreams[name];
      if (!target || !source) continue;
      source.pipe(target, { end: false });
      const detach = () => {
        source.unpipe(target);
      };
      source.once('end', detach);
      source.once('close', detach);
    }
    const dc = getLoadedDiagnosticsChannel();
    const spawnTrace = dc?.tracingChannel('child_process.spawn');
    const hasSpawnTrace = Boolean(spawnTrace?.hasSubscribers);
    if (hasSpawnTrace && spawnTrace) {
      spawnTrace.start.publish({
        process: child,
        options: {
          file: spec.originalFile,
          args: [spec.originalFile, ...spec.effectiveArgs],
          cwd: spec.cwd,
          stdio: prepared.bindings,
          envPairs: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
        },
      });
    }
    const isTouched = (name: 'stdout' | 'stderr', stream: Readable): boolean => {
      if (outInfo[name].touched) return true;
      if (stream.readableFlowing !== null || stream.listenerCount('readable') > 0) {
        outInfo[name].touched = true;
        return true;
      }
      return false;
    };
    function flushOutputAcks() {
      if (settled) return;
      if (
        untouchedTimer === undefined &&
        outInfo.stdout.unacked <= 0 &&
        outInfo.stderr.unacked <= 0
      )
        return;
      const limit = resourceLimits().child.outputBytes;
      let totalAck = 0;
      for (const name of ['stdout', 'stderr'] as const) {
        const info = outInfo[name];
        if (info.unacked <= 0) continue;
        const stream = outStreams[name];
        const canAck =
          !stream ||
          stream.destroyed ||
          (stream.readableLength <= limit &&
            (!isTouched(name, stream) || info.wants || stream.readableLength === 0));
        if (canAck) {
          totalAck += info.unacked;
          info.unacked = 0;
        }
      }
      if (totalAck > 0) {
        try {
          channel.port1.postMessage({ type: 'output-ack', version: VERSION, bytes: totalAck });
        } catch {
          // Port closed concurrently.
        }
      }
      const isDeadlocked = (lim: number) =>
        (['stdout', 'stderr'] as const).some((name) => {
          const stream = outStreams[name];
          if (!stream || stream.destroyed || outInfo[name].unacked <= 0) return false;
          if (stream.readableLength <= lim) return false;
          return !isTouched(name, stream) || outInfo[name].wants;
        });
      if (isDeadlocked(limit)) {
        if (untouchedTimer === undefined) {
          untouchedTimer = hostSetTimeout(
            captured(() => {
              untouchedTimer = undefined;
              if (settled || exitPending) return;
              if (isDeadlocked(resourceLimits().child.outputBytes)) {
                try {
                  channel.port1.postMessage({ type: 'kill', version: VERSION });
                } catch {
                  // Already gone.
                }
                finish(1, fault('E2BIG', 'Child output exceeds limit'));
              } else {
                flushOutputAcks();
              }
            }),
            500,
          );
        }
      } else if (untouchedTimer !== undefined) {
        hostClearTimeout(untouchedTimer);
        untouchedTimer = undefined;
      }
    }
    Object.assign(child, {
      stdio: [
        child.stdin,
        child.stdout,
        child.stderr,
        ...Array.from({ length: entries - 3 }, () => null),
      ],
    });
    let relayed = 0;
    const ipc = ipcPorts
      ? attachIpc(child, ipcPorts.port1, retain, release, false, resolvedSerialization, {
          relayed: () => relayed,
        })
      : undefined;
    let held = false;
    let unretained = false;
    const references = new Set([
      'process',
      ...(outStreams.stdout ? ['stdout'] : []),
      ...(stdin ? ['stdin'] : []),
      ...(outStreams.stderr ? ['stderr'] : []),
    ]);
    const syncReferences = () => {
      // Once settled and EOF is pushed there is no remaining cross-worker work;
      // deferring retain on close would hang natural exit when a touched paused
      // or readable-only pipe keeps unconsumed leftover (matching real uv).
      const needed = !unretained && !finished && references.size > 0;
      if (needed === held) return;
      held = needed;
      if (held) retain();
      else release();
    };
    Object.assign(child, {
      ref() {
        references.add('process');
        syncReferences();
      },
      unref() {
        references.delete('process');
        syncReferences();
      },
    });
    for (const [name, pipe] of [
      ['stdin', stdin],
      ['stdout', outStreams.stdout],
      ['stderr', outStreams.stderr],
    ] as const) {
      if (!pipe) continue;
      pipe.once('close', () => {
        references.delete(name);
        syncReferences();
      });
      Object.assign(pipe, {
        ref() {
          if (!pipe.destroyed) references.add(name);
          syncReferences();
          return pipe;
        },
        unref() {
          references.delete(name);
          syncReferences();
          return pipe;
        },
      });
    }
    syncReferences();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let ipcExitTimer: ReturnType<typeof setTimeout> | undefined;
    let removeAbortListener: (() => void) | undefined;
    const dispose = () => {
      settled = true;
      exitPending = false;
      removeAbortListener?.();
      removeAbortListener = undefined;
      if (timeoutHandle !== undefined) {
        hostClearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (untouchedTimer !== undefined) {
        hostClearTimeout(untouchedTimer);
        untouchedTimer = undefined;
      }
      if (ipcExitTimer !== undefined) {
        hostClearTimeout(ipcExitTimer);
        ipcExitTimer = undefined;
      }
      prepared.release();
      channel.port1.onmessage = null;
      channel.port1.close();
      const pendingWrites = [...writes.values()];
      writes.clear();
      const teardowns: Array<() => void> = [];
      if (ipc) teardowns.push(() => ipc.stop());
      if (bridgedInput && stdin) {
        teardowns.push(() => {
          if (typeof bridgedInput.unpipe === 'function') bridgedInput.unpipe(stdin);
        });
      }
      for (const callback of pendingWrites)
        teardowns.push(() => callback(fault('EPIPE', 'Child exited'), true));
      const runTeardowns = (start: number) => {
        for (let i = start; i < teardowns.length; i++) {
          let ok = false;
          try {
            teardowns[i]!();
            ok = true;
          } finally {
            if (!ok && i + 1 < teardowns.length)
              hostQueueMicrotask(captured(() => runTeardowns(i + 1)));
          }
        }
      };
      runTeardowns(0);
    };
    const finish = (code: number, error?: Error, signal: ExitSignal = null) => {
      if (settled) return;
      relayed = Number.POSITIVE_INFINITY;
      try {
        ipc?.advance();
      } catch (advanceErr) {
        // Defer exit/close behind any remaining microtask-scheduled ipc drain
        // so unhandled-exception propagation doesn't skip finish entirely.
        exitPending = true;
        ipc!.whenDrained(
          0,
          captured(() => finish(code, error, signal)),
        );
        throw advanceErr;
      }
      if (settled) return;
      let disposeError: unknown;
      let hasDisposeError = false;
      try {
        dispose();
      } catch (err) {
        disposeError = err;
        hasDisposeError = true;
      }
      const complete = () => {
        child.exitCode = signal ? null : code;
        child.signalCode = signal;
        try {
          const outputs = [
            ...(outStreams.stdout ? [outStreams.stdout] : []),
            ...(outStreams.stderr ? [outStreams.stderr] : []),
          ];
          let remaining = Math.max(1, outputs.length);
          const ended = () => {
            if (--remaining === 0) {
              try {
                child.emit('close', child.exitCode, signal);
              } finally {
                finished = true;
                syncReferences();
              }
            }
          };
          for (const output of outputs) {
            let outputSettled = false;
            const onOutputDone = () => {
              if (outputSettled) return;
              outputSettled = true;
              ended();
            };
            if (output.destroyed) {
              if (output.closed) hostQueueMicrotask(onOutputDone);
              else output.once('close', onOutputDone);
              continue;
            }
            output.once('end', onOutputDone);
            output.once('close', onOutputDone);
            const autoResume = !isTouched(
              output === outStreams.stdout ? 'stdout' : 'stderr',
              output,
            );
            output.push(null);
            if (autoResume) output.resume();
          }
          if (outputs.length === 0) hostQueueMicrotask(ended);
          if (error) child.emit('error', error);
          else child.emit('exit', child.exitCode, signal);
        } finally {
          hostQueueMicrotask(() => {
            unretained = true;
            syncReferences();
          });
        }
      };
      if (hasDisposeError) {
        // A disconnect/write callback threw synchronously; defer EOF + exit so
        // uncaught-exception handling does not strand streams or leak retain.
        hostQueueMicrotask(captured(complete));
        throw disposeError;
      }
      complete();
    };

    const makeChildAbortError = (abortSignal: AbortSignal) =>
      abortError('The operation was aborted', { cause: abortSignal.reason });

    if (spec.signal?.aborted) {
      const abortSignal = spec.signal;
      channel.port2.close();
      ipcPorts?.port2.close();
      prepared.release();
      const err = makeChildAbortError(abortSignal);
      hostQueueMicrotask(
        captured(() => {
          if (settled) return;
          stdin?.destroy();
          child.killed = true;
          try {
            child.emit('error', err);
          } finally {
            finish(0, undefined, spec.killSignal);
          }
        }),
      );
      return child;
    }

    if (!resolved.ok) {
      channel.port2.close();
      ipcPorts?.port2.close();
      prepared.release();
      const err = makeSpawnErrnoError(
        'spawn',
        resolved.code,
        resolved.errno,
        spec.originalFile,
        spec.spawnargs,
      );
      if (hasSpawnTrace && spawnTrace) {
        spawnTrace.error.publish({ process: child, error: err });
      }
      hostQueueMicrotask(
        captured(() => {
          stdin?.destroy();
          finish(resolved.errno, err, null);
        }),
      );
      return child;
    }

    if ((spec.uid !== undefined && spec.uid < 0) || (spec.gid !== undefined && spec.gid < 0)) {
      channel.port2.close();
      ipcPorts?.port2.close();
      prepared.release();
      const err = makeSpawnErrnoError('spawn', 'EINVAL', -22, spec.originalFile, spec.spawnargs);
      if (hasSpawnTrace && spawnTrace) {
        spawnTrace.error.publish({ process: child, error: err });
      }
      hostQueueMicrotask(
        captured(() => {
          stdin?.destroy();
          finish(-22, err, null);
        }),
      );
      return child;
    }

    if (spec.detached) {
      dispose();
      channel.port2.close();
      ipcPorts?.port2.close();
      stdin?.destroy();
      outStreams.stdout?.destroy();
      outStreams.stderr?.destroy();
      finished = true;
      syncReferences();
      throw fault('ENOSYS', 'Unsupported child spawn option');
    }

    let preallocatedPid: number | undefined;
    let cwdValid = true;
    let cwdErrorCode: 'ENOENT' | 'ENOTDIR' | 'EACCES' | 'EPERM' | 'EINVAL' = 'ENOENT';
    try {
      const st = fs.statSync?.(spec.cwd);
      if (record(st) && typeof st.isDirectory === 'function' && !st.isDirectory()) {
        cwdValid = false;
        cwdErrorCode = 'ENOTDIR';
      }
    } catch (error) {
      if (spec.cwd === '/bin' && record(error) && error.code === 'ENOENT') {
        cwdValid = true;
      } else {
        cwdValid = false;
        if (
          record(error) &&
          (error.code === 'ENOENT' ||
            error.code === 'ENOTDIR' ||
            error.code === 'EACCES' ||
            error.code === 'EPERM' ||
            error.code === 'EINVAL')
        ) {
          cwdErrorCode = error.code;
        }
      }
    }
    if (!cwdValid) {
      const cwdErrno = ERRNO[cwdErrorCode]?.[0] ?? -2;
      channel.port2.close();
      ipcPorts?.port2.close();
      prepared.release();
      const err = makeSpawnErrnoError(
        'spawn',
        cwdErrorCode,
        cwdErrno,
        spec.originalFile,
        spec.spawnargs,
      );
      if (hasSpawnTrace && spawnTrace) {
        spawnTrace.error.publish({ process: child, error: err });
      }
      hostQueueMicrotask(
        captured(() => {
          stdin?.destroy();
          finish(cwdErrno, err, null);
        }),
      );
      return child;
    }
    if (allocPid) {
      try {
        const allocated = allocPid();
        if (typeof allocated === 'number' && Number.isSafeInteger(allocated) && allocated > 0) {
          preallocatedPid = allocated;
        }
      } catch {
        // Mock syscall hosts in unit tests may omit proc.allocPid.
      }
    }
    if (preallocatedPid !== undefined) {
      child.pid = preallocatedPid;
    }
    let hasSpawned = false;

    channel.port1.onmessage = captured((event: MessageEvent<unknown>) => {
      const message = event.data;
      if (!record(message) || message.version !== VERSION || settled || exitPending) return;
      if (message.type === 'stdin-error' && typeof message.error === 'string') {
        stdin?.destroy(
          fault(typeof message.code === 'string' ? message.code : 'EIO', message.error),
        );
      } else if (message.type === 'stdin-ack' && typeof message.id === 'number') {
        const callback = writes.get(message.id);
        if (!callback) return;
        writes.delete(message.id);
        if (message.ignored === true) callback(fault('EPIPE', 'Child exited'), true);
        else
          callback(
            typeof message.error === 'string'
              ? fault(typeof message.code === 'string' ? message.code : 'EIO', message.error)
              : undefined,
          );
      } else if (message.type === 'spawned' && typeof message.pid === 'number') {
        prepared.release();
        hasSpawned = true;
        child.pid = message.pid;
        child.emit('spawn');
      } else if (
        message.type === 'output' &&
        (message.stream === 'stdout' || message.stream === 'stderr') &&
        message.bytes instanceof Uint8Array
      ) {
        if (message.bytes.byteLength === 0) return;
        relayed++;
        const cost =
          typeof message.cost === 'number' && Number.isSafeInteger(message.cost) && message.cost > 0
            ? message.cost
            : message.bytes.byteLength;
        outInfo[message.stream].unacked += cost;
        try {
          const route = routes[message.stream];
          if (!ignored[message.stream]) {
            if (route) inheritedOutput(route, message.bytes);
            else {
              const stream = outStreams[message.stream];
              if (stream && !stream.destroyed)
                outInfo[message.stream].wants = stream.push(Buffer.from(message.bytes));
            }
          }
          flushOutputAcks();
          ipc?.advance();
        } finally {
          flushOutputAcks();
        }
      } else if (message.type === 'exit' && typeof message.code === 'number') {
        if (
          message.signal === undefined ||
          message.signal === 'SIGTERM' ||
          message.signal === 'SIGINT' ||
          message.signal === 'SIGPIPE' ||
          message.signal === 'SIGKILL' ||
          message.signal === 'SIGABRT'
        ) {
          const sig: ExitSignal = message.signal ?? null;
          const code = message.code;
          if (ipc && ipc.isOpen()) {
            relayed = Number.POSITIVE_INFINITY;
            exitPending = true;
            if (typeof message.ipcSent === 'number' && Number.isSafeInteger(message.ipcSent)) {
              const target = message.ipcSent;
              const doExit = captured(() => finish(code, undefined, sig));
              const armFallback = () => {
                if (!settled && ipcExitTimer === undefined)
                  ipcExitTimer = hostSetTimeout(() => {
                    ipcExitTimer = undefined;
                    doExit();
                  }, 1000);
              };
              let inline = false;
              try {
                ipc.advance();
                if (!settled) inline = ipc.whenDrained(target, doExit);
              } catch (advanceErr) {
                if (!settled) ipc.whenDrained(target, doExit);
                armFallback();
                throw advanceErr;
              }
              if (!inline) armFallback();
            } else {
              // Ungraceful force-kill or worker failure carries no send count;
              // yield briefly so direct B->A IPC posted before termination wins.
              ipcExitTimer = hostSetTimeout(
                captured(() => {
                  ipcExitTimer = undefined;
                  finish(code, undefined, sig);
                }),
                4,
              );
            }
          } else {
            finish(code, undefined, sig);
          }
        }
      } else if (message.type === 'error' && typeof message.message === 'string') {
        if (!hasSpawned) child.pid = undefined;
        finish(1, fault(typeof message.code === 'string' ? message.code : 'EIO', message.message));
      }
    });
    try {
      postToHost(
        {
          type: 'spawn-child',
          version: VERSION,
          ...(preallocatedPid !== undefined ? { pid: preallocatedPid } : {}),
          command: resolved.command,
          stdinPipe: slots[0] === 'pipe',
          stdinInherit: prepared.bindings[0] === 'inherit',
          outputPipes,
          stdio: prepared.bindings,
          args: resolved.args,
          execArgv,
          options: {
            cwd: spec.cwd,
            env: spec.env,
            ...(spec.argv0 !== undefined ? { argv0: spec.argv0 } : {}),
          },
          port: channel.port2,
          ipcPort: ipcPorts?.port2,
          ipcSerialization: resolvedSerialization,
        },
        [channel.port2, ...(ipcPorts ? [ipcPorts.port2] : [])],
      );
      if (hasSpawnTrace && spawnTrace) {
        spawnTrace.end.publish({ process: child });
      }
    } catch (error) {
      if (hasSpawnTrace && spawnTrace) {
        spawnTrace.error.publish({ process: child, error });
      }
      dispose();
      channel.port2.close();
      ipcPorts?.port2.close();
      stdin?.destroy();
      outStreams.stdout?.destroy();
      outStreams.stderr?.destroy();
      finished = true;
      syncReferences();
      throw error;
    }
    if (spec.signal) {
      const abortSignal = spec.signal;
      let abortEmitted = false;
      const onAbort = captured(() => {
        if (settled || exitPending || abortEmitted) return;
        abortEmitted = true;
        const err = makeChildAbortError(abortSignal);
        try {
          child.kill(spec.killSignal);
        } catch {
          // Channel may already be closing.
        }
        child.emit('error', err);
      });
      abortSignal.addEventListener('abort', onAbort, { once: true });
      removeAbortListener = () => abortSignal.removeEventListener('abort', onAbort);
    }

    if (spec.timeout > 0) {
      timeoutHandle = hostSetTimeout(
        captured(() => {
          timeoutHandle = undefined;
          if (!settled) {
            child.kill(spec.killSignal);
          }
        }),
        clampTimeout(spec.timeout),
      );
    }
    return child;
  };

  const spawn = (command: unknown, args?: unknown, options?: unknown) =>
    spawnInternal(command, args, options);

  function normalizeExecFileArgs(
    file: unknown,
    args?: unknown,
    options?: unknown,
    callback?: unknown,
  ): {
    file: unknown;
    args: unknown[];
    options: Record<string, unknown>;
    callback:
      | ((error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void)
      | null;
  } {
    let parsedArgs: unknown[] | null = null;
    let parsedOpts: unknown = options;
    let parsedCb: unknown = callback;

    if (Array.isArray(args)) {
      parsedArgs = Array.from(args);
    } else if (args != null && typeof args === 'object') {
      parsedCb = options;
      parsedOpts = args;
    } else if (typeof args === 'function') {
      parsedCb = args;
      parsedOpts = null;
    }

    let optsObj: Record<string, unknown> = {};
    if (typeof parsedOpts === 'function') {
      parsedCb = parsedOpts;
    } else if (parsedOpts != null) {
      validateObject(parsedOpts, 'options');
      optsObj = { ...parsedOpts };
    }

    if (parsedCb != null && typeof parsedCb !== 'function') {
      throw invalidArgType('callback', 'Function', parsedCb);
    }

    if (optsObj.argv0 != null) {
      if (typeof optsObj.argv0 !== 'string') {
        throw invalidArgType('options.argv0', 'string', optsObj.argv0);
      }
      validateNullFreeString(optsObj.argv0, 'options.argv0');
    }

    return {
      file,
      args: parsedArgs ?? [],
      options: optsObj,
      // Invariant: validated above as either null/undefined or a function.
      callback: (parsedCb ?? null) as
        | ((error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void)
        | null,
    };
  }

  function execFile(file: unknown, args?: unknown, options?: unknown, callback?: unknown) {
    const normalized = normalizeExecFileArgs(file, args, options, callback);
    const opts: Record<string, unknown> = {
      encoding: 'utf8',
      timeout: 0,
      maxBuffer: MAX_BUFFER,
      killSignal: 'SIGTERM',
      cwd: undefined,
      env: undefined,
      shell: false,
      ...normalized.options,
    };

    validateTimeout(opts.timeout);
    validateMaxBuffer(opts.maxBuffer);
    const killSignal = validateKillSignal(opts.killSignal);
    const maxBuffer = Math.min(
      typeof opts.maxBuffer === 'number' ? opts.maxBuffer : MAX_BUFFER,
      resourceLimits().child.outputBytes,
    );
    const timeout = typeof opts.timeout === 'number' ? opts.timeout : 0;

    for (const key of Object.keys(normalized.options)) {
      if (!ALLOWED_SPAWN_OPTIONS.has(key) && key !== 'encoding' && key !== 'maxBuffer') {
        throw fault('ENOSYS', 'Unsupported child spawn option');
      }
    }

    const child = spawnInternal(normalized.file, normalized.args, {
      cwd: opts.cwd,
      env: opts.env,
      gid: opts.gid,
      uid: opts.uid,
      detached: opts.detached,
      signal: opts.signal,
      killSignal,
      shell: opts.shell,
      argv0: opts.argv0,
      ...(opts.serialization !== undefined ? { serialization: opts.serialization } : {}),
      windowsHide: Boolean(opts.windowsHide),
      windowsVerbatimArguments: Boolean(opts.windowsVerbatimArguments),
    });

    const strEncoding =
      typeof opts.encoding === 'string' &&
      opts.encoding !== 'buffer' &&
      Buffer.isEncoding(opts.encoding)
        ? opts.encoding
        : null;

    const stdoutChunks: Array<string | Buffer> = [];
    const stderrChunks: Array<string | Buffer> = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let killed = false;
    let exited = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let ex: Error | null = null;
    let cmd = String(normalized.file);

    const userCb = normalized.callback ? captured(normalized.callback) : null;

    function exitHandler(code?: number | null, signal?: ExitSignal) {
      if (exited) return;
      exited = true;

      if (timeoutId !== null) {
        hostClearTimeout(timeoutId);
        timeoutId = null;
      }

      if (!userCb) return;

      const stdout =
        strEncoding || stdoutChunks.some((c) => typeof c === 'string')
          ? stdoutChunks.join('')
          : Buffer.concat(stdoutChunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c)));
      const stderr =
        strEncoding || stderrChunks.some((c) => typeof c === 'string')
          ? stderrChunks.join('')
          : Buffer.concat(stderrChunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c)));

      if (!ex && code === 0 && (signal === null || signal === undefined)) {
        userCb(null, stdout, stderr);
        return;
      }

      if (normalized.args.length > 0) {
        cmd += ` ${normalized.args.map(String).join(' ')}`;
      }

      const finalErr =
        ex ??
        Object.assign(
          new Error(
            `Command failed: ${cmd}\n${typeof stderr === 'string' ? stderr : stderr.toString('utf8')}`,
          ),
          {
            code: code ?? null,
            killed: child.killed || killed,
            signal: signal ?? null,
          },
        );
      Object.assign(finalErr, { cmd });
      userCb(finalErr, stdout, stderr);
    }

    function errorHandler(err: Error) {
      ex = err;
      child.stdout?.destroy();
      child.stderr?.destroy();
      exitHandler(null, null);
    }

    function killChild() {
      child.stdout?.destroy();
      child.stderr?.destroy();
      killed = true;
      try {
        child.kill(killSignal);
      } catch (err) {
        ex = err instanceof Error ? err : new Error(String(err));
        exitHandler(null, null);
      }
    }

    if (timeout > 0) {
      timeoutId = hostSetTimeout(() => {
        timeoutId = null;
        killChild();
      }, clampTimeout(timeout));
    }

    const appendExecChunk = (
      chunks: Array<string | Buffer>,
      chunk: string | Uint8Array,
      currentLen: number,
      streamName: 'stdout' | 'stderr',
    ): { nextLen: number; overflowError?: Error } => {
      if (maxBuffer === Number.POSITIVE_INFINITY) {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk));
        return { nextLen: currentLen };
      }
      const length =
        typeof chunk === 'string'
          ? Buffer.byteLength(chunk, strEncoding ?? 'utf8')
          : chunk.byteLength;
      const nextLen = currentLen + length;
      if (nextLen > maxBuffer) {
        const keep = Math.max(0, maxBuffer - currentLen);
        if (typeof chunk === 'string') {
          chunks.push(chunk.slice(0, keep));
        } else {
          chunks.push(Buffer.from(chunk.subarray(0, keep)));
        }
        return {
          nextLen,
          overflowError: nodeError(
            RangeError,
            'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            `${streamName} maxBuffer length exceeded`,
          ),
        };
      }
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk));
      return { nextLen };
    };

    if (child.stdout) {
      if (strEncoding) child.stdout.setEncoding(strEncoding);
      child.stdout.on('data', (chunk: string | Uint8Array) => {
        if (killed || exited) return;
        const step = appendExecChunk(stdoutChunks, chunk, stdoutLen, 'stdout');
        stdoutLen = step.nextLen;
        if (step.overflowError) {
          ex = step.overflowError;
          killChild();
        }
      });
    }

    if (child.stderr) {
      if (strEncoding) child.stderr.setEncoding(strEncoding);
      child.stderr.on('data', (chunk: string | Uint8Array) => {
        if (killed || exited) return;
        const step = appendExecChunk(stderrChunks, chunk, stderrLen, 'stderr');
        stderrLen = step.nextLen;
        if (step.overflowError) {
          ex = step.overflowError;
          killChild();
        }
      });
    }

    child.addListener('close', exitHandler);
    child.addListener('error', errorHandler);
    return child;
  }

  function normalizeExecArgs(
    command: unknown,
    options?: unknown,
    callback?: unknown,
  ): { file: string; options: Record<string, unknown>; callback: unknown } {
    if (typeof command !== 'string') throw invalidArgType('command', 'string', command);
    validateNullFreeString(command, 'command');
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = undefined;
    }
    const copied: Record<string, unknown> = record(opts) ? { ...opts } : {};
    copied.shell = typeof copied.shell === 'string' ? copied.shell : true;
    return { file: command, options: copied, callback: cb };
  }

  function exec(command: unknown, options?: unknown, callback?: unknown) {
    const normalized = normalizeExecArgs(command, options, callback);
    return execFile(normalized.file, normalized.options, normalized.callback);
  }

  function attachCustomPromisify(
    fn: (...args: unknown[]) => ReturnType<typeof spawnInternal>,
    fnName: string,
  ): void {
    const promisified = (...callArgs: unknown[]) => {
      let resolvePromise!: (value: { stdout: string | Buffer; stderr: string | Buffer }) => void;
      let rejectPromise!: (reason: unknown) => void;
      const promise = new Promise<{ stdout: string | Buffer; stderr: string | Buffer }>(
        (resolve, reject) => {
          resolvePromise = resolve;
          rejectPromise = reject;
        },
      );
      const child = fn(
        ...callArgs,
        (err: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
          if (err !== null) {
            Object.assign(err, { stdout, stderr });
            rejectPromise(err);
          } else {
            resolvePromise({ stdout, stderr });
          }
        },
      );
      return Object.assign(promise, { child });
    };
    Object.defineProperty(promisified, 'name', { value: fnName, configurable: true });
    Object.defineProperty(fn, kCustomPromisifiedSymbol, {
      enumerable: false,
      configurable: true,
      value: promisified,
    });
  }

  attachCustomPromisify(execFile, 'execFile');
  attachCustomPromisify(exec, 'exec');

  function normalizeSyncStdio(value: unknown): {
    slots: [StdioSlot, StdioSlot, StdioSlot];
    stdioInput: string | ArrayBufferView | undefined;
  } {
    const invalid = (item: unknown) => invalidArgValue('stdio', item);
    let stdio: unknown[];
    if (typeof value === 'string') {
      if (value === 'ignore' || value === 'pipe' || value === 'overlapped') {
        stdio = [value, value, value];
      } else if (value === 'inherit') {
        stdio = [0, 1, 2];
      } else {
        throw invalid(value);
      }
    } else if (Array.isArray(value)) {
      stdio = value;
    } else {
      throw invalid(value);
    }

    const entries = Math.max(3, stdio.length);
    const slots: [StdioSlot, StdioSlot, StdioSlot] = ['pipe', 'pipe', 'pipe'];
    let stdioInput: string | ArrayBufferView | undefined;
    let unsupported: string | undefined;

    for (let index = 0; index < entries; index++) {
      const raw: unknown = stdio[index];
      const entry = raw ?? (index < 3 ? 'pipe' : 'ignore');
      let slot: StdioSlot;
      if (entry === 'ignore' || entry === 'inherit') {
        slot = entry;
      } else if (entry === 'pipe' || entry === 'overlapped') {
        slot = 'pipe';
      } else if (typeof entry === 'number' && entry < 0) {
        slot = 'pipe';
      } else if (entry === 'ipc') {
        throw nodeError(Error, 'ERR_IPC_SYNC_FORK', 'IPC cannot be used with synchronous forks');
      } else if (typeof entry === 'number' || (record(entry) && typeof entry.fd === 'number')) {
        const fd = typeof entry === 'number' ? entry : entry.fd;
        if (typeof fd !== 'number' || !Number.isInteger(fd) || fd > 0x7fffffff) {
          throw fault('EINVAL', 'Child stdio descriptors must be 32-bit integers');
        }
        if (fd < 0) throw fault('EINVAL', 'spawn EINVAL');
        slot = fd;
      } else if (typeof entry === 'string' || ArrayBuffer.isView(entry)) {
        if (index === 0) {
          stdioInput = entry;
          slot = 'pipe';
        } else {
          unsupported ??= 'Input buffers on non-stdin descriptors are unsupported';
          slot = 'ignore';
        }
      } else {
        throw invalid(entry);
      }
      if (index < 3) slots[index] = slot;
      else if (slot !== 'ignore') {
        unsupported ??= 'Child descriptors beyond the three standard streams are unsupported';
      }
    }
    if (unsupported !== undefined) throw fault('ENOSYS', unsupported);
    return { slots, stdioInput };
  }

  interface SpawnSyncResult {
    error?: Error;
    status: number | null;
    signal: ExitSignal;
    output: [null, Buffer | string | null, Buffer | string | null] | null;
    pid: number;
    stdout: Buffer | string | null | undefined;
    stderr: Buffer | string | null | undefined;
  }

  function spawnSync(command: unknown, args: unknown = [], options: unknown = {}): SpawnSyncResult {
    const { spec, rawOptions } = normalizeSpawnSpec(
      command,
      args,
      options,
      defaults,
      SYNC_EXTRA_OPTIONS,
      warnShellArgs,
    );
    const maxBufferRaw = rawOptions.maxBuffer === undefined ? MAX_BUFFER : rawOptions.maxBuffer;
    validateMaxBuffer(maxBufferRaw);
    const userMaxBuffer =
      typeof maxBufferRaw === 'number'
        ? maxBufferRaw === 0
          ? Number.POSITIVE_INFINITY
          : maxBufferRaw
        : MAX_BUFFER;
    const outputCap = resourceLimits().child.outputBytes;
    const limitIsOutputBytes = outputCap < userMaxBuffer;
    const maxBuffer = limitIsOutputBytes ? outputCap : userMaxBuffer;

    const { slots, stdioInput } = normalizeSyncStdio(spec.stdio || 'pipe');

    const childLimits = resourceLimits().child;
    const inputCap = Math.max(
      childLimits.pipeBytes,
      childLimits.stdinChunkBytes,
      childLimits.inputQueueBytes,
    );
    let inputBytes: Uint8Array | null = null;
    let inputTooLarge = 0;
    const rawInput = rawOptions.input ? rawOptions.input : stdioInput;
    if (rawInput != null) {
      if (ArrayBuffer.isView(rawInput)) {
        if (rawInput.byteLength > inputCap) inputTooLarge = rawInput.byteLength;
        else
          inputBytes = new Uint8Array(
            new Uint8Array(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength),
          );
      } else if (typeof rawInput === 'string') {
        const enc =
          typeof rawOptions.encoding === 'string' &&
          rawOptions.encoding !== 'buffer' &&
          Buffer.isEncoding(rawOptions.encoding)
            ? rawOptions.encoding
            : 'utf8';
        const bl = Buffer.byteLength(rawInput, enc);
        if (bl > inputCap) inputTooLarge = bl;
        else inputBytes = new Uint8Array(Buffer.from(rawInput, enc));
      } else {
        throw invalidArgType(
          'options.stdio[0]',
          ['Buffer', 'TypedArray', 'DataView', 'string'],
          rawInput,
        );
      }
    }

    if (
      (spec.uid !== undefined && spec.uid >= 0 && spec.uid !== 1000) ||
      (spec.gid !== undefined && spec.gid >= 0 && spec.gid !== 1000)
    ) {
      return {
        error: makeSpawnErrnoError('spawnSync', 'EPERM', -1, spec.originalFile, spec.spawnargs),
        status: null,
        signal: null,
        output: null,
        pid: 0,
        stdout: undefined,
        stderr: undefined,
      };
    }

    const resolved = resolveSpawnTarget(
      spec.effectiveFile,
      spec.effectiveArgs,
      spec.cwd,
      spec.env,
      fs,
    );
    if (!resolved.ok) {
      return {
        error: makeSpawnErrnoError(
          'spawnSync',
          resolved.code,
          resolved.errno,
          spec.originalFile,
          spec.spawnargs,
        ),
        status: null,
        signal: null,
        output: null,
        pid: 0,
        stdout: undefined,
        stderr: undefined,
      };
    }

    if ((spec.uid !== undefined && spec.uid < 0) || (spec.gid !== undefined && spec.gid < 0)) {
      return {
        error: makeSpawnErrnoError('spawnSync', 'EINVAL', -22, spec.originalFile, spec.spawnargs),
        status: null,
        signal: null,
        output: null,
        pid: 0,
        stdout: undefined,
        stderr: undefined,
      };
    }

    if (spec.detached) {
      throw fault('ENOSYS', 'Unsupported child spawn option');
    }

    if (inputTooLarge > 0 && slots[0] === 'pipe') {
      return {
        error: fault('E2BIG', `spawnSync input exceeds ${inputCap} byte limit`, {
          limit: inputCap,
          actual: inputTooLarge,
        }),
        status: null,
        signal: null,
        output: null,
        pid: 0,
        stdout: undefined,
        stderr: undefined,
      };
    }

    if (syncHelper === null) {
      throw fault('EIO', 'Sync child helper worker is unavailable');
    }
    const helper = syncHelper;
    const { prepared, routes } = prepareStdioRoutes(slots);

    const outputPipes: OutputPipes = {
      stdout: routes.stdout ? inheritedPipes[routes.stdout] : new SharedArrayBuffer(4),
      stderr: routes.stderr ? inheritedPipes[routes.stderr] : new SharedArrayBuffer(4),
    };
    const channel = new NativeMessageChannel();
    const hasInputBytes = slots[0] === 'pipe' && inputBytes !== null && inputBytes.byteLength > 0;
    const sab = new SharedArrayBuffer(SYNC_HEADER_BYTES + SYNC_DEFAULT_PAYLOAD_BYTES);
    const control = new Int32Array(sab, 0, 16);
    const payload = new Uint8Array(sab, SYNC_HEADER_BYTES);

    let childSpawnPosted = false;
    let helperRunPosted = false;
    try {
      postToHost(
        {
          type: 'spawn-child',
          version: VERSION,
          command: resolved.command,
          stdinPipe: hasInputBytes,
          stdinInherit: prepared.bindings[0] === 'inherit',
          outputPipes,
          stdio: prepared.bindings,
          args: resolved.args,
          execArgv: [],
          options: {
            cwd: spec.cwd,
            env: spec.env,
            ...(spec.argv0 !== undefined ? { argv0: spec.argv0 } : {}),
          },
          port: channel.port2,
          ipcPort: undefined,
          ipcSerialization: 'json',
        },
        [channel.port2],
      );
      childSpawnPosted = true;

      const transferList: Transferable[] = [channel.port1];
      if (
        hasInputBytes &&
        inputBytes !== null &&
        !(inputBytes.buffer instanceof SharedArrayBuffer)
      ) {
        transferList.push(inputBytes.buffer);
      }
      helper.postMessage(
        {
          type: 'run',
          port: channel.port1,
          sab,
          version: VERSION,
          timeout: spec.timeout,
          killSignal: spec.killSignal,
          maxBuffer,
          limitIsOutputBytes,
          ignoredStdout: slots[1] === 'ignore',
          ignoredStderr: slots[2] === 'ignore',
          routeStdout: routes.stdout ?? null,
          routeStderr: routes.stderr ?? null,
          pipeStdout: slots[1] === 'pipe',
          pipeStderr: slots[2] === 'pipe',
          inputBytes: hasInputBytes ? inputBytes : null,
          inputQueueBytes: childLimits.inputQueueBytes,
          maxInflight: Math.max(
            1,
            Math.min(
              4,
              childLimits.inputQueueDeliveries,
              Math.floor(childLimits.inputQueueBytes / 65536),
            ),
          ),
        },
        transferList,
      );
      helperRunPosted = true;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      for (;;) {
        Atomics.wait(control, SYNC_CTRL_OP, SYNC_OP_IDLE);
        const op = Atomics.load(control, SYNC_CTRL_OP);
        if (op === SYNC_OP_IDLE) continue;
        if (op === SYNC_OP_DONE) break;

        const len = Atomics.load(control, SYNC_CTRL_LEN_OR_PID);
        if (len < 0 || len > payload.byteLength) {
          throw fault('EPROTO', 'Invalid sync child packet length');
        }
        const copy = Buffer.from(payload.slice(0, len));
        Atomics.store(control, SYNC_CTRL_OP, SYNC_OP_IDLE);
        Atomics.store(control, SYNC_CTRL_ACK, 1);
        Atomics.notify(control, SYNC_CTRL_ACK, 1);

        if (op === SYNC_OP_PIPE_STDOUT) {
          stdoutChunks.push(copy);
        } else if (op === SYNC_OP_PIPE_STDERR) {
          stderrChunks.push(copy);
        } else if (op === SYNC_OP_INHERIT_STDOUT) {
          inheritedOutput('stdout', copy);
        } else if (op === SYNC_OP_INHERIT_STDERR) {
          inheritedOutput('stderr', copy);
        } else {
          throw fault('EPROTO', `Unknown sync child packet opcode: ${op}`);
        }
      }

      const pid = Atomics.load(control, SYNC_CTRL_LEN_OR_PID);
      const hasStatus = Atomics.load(control, SYNC_CTRL_HAS_STATUS) === 1;
      const status = hasStatus ? Atomics.load(control, SYNC_CTRL_STATUS) : null;
      const signal = SIGNAL_FROM_CODE[Atomics.load(control, SYNC_CTRL_SIGNAL)] ?? null;
      const errorKind = Atomics.load(control, SYNC_CTRL_ERR_KIND);

      let syncError: Error | undefined;
      if (errorKind === SYNC_ERR_NONE) {
        syncError = undefined;
      } else if (errorKind === SYNC_ERR_TIMEOUT) {
        syncError = makeSpawnErrnoError(
          'spawnSync',
          'ETIMEDOUT',
          -110,
          spec.originalFile,
          spec.spawnargs,
        );
      } else if (errorKind === SYNC_ERR_MAXBUFFER) {
        syncError = makeSpawnErrnoError(
          'spawnSync',
          'ENOBUFS',
          -105,
          spec.originalFile,
          spec.spawnargs,
        );
      } else if (errorKind === SYNC_ERR_OUTPUT_LIMIT) {
        syncError = fault('E2BIG', 'Child output exceeds limit', { limit: outputCap });
      } else if (errorKind === SYNC_ERR_FAULT) {
        const errLen = Atomics.load(control, SYNC_CTRL_ERR_LEN);
        if (errLen < 0 || errLen > payload.byteLength) {
          throw fault('EPROTO', 'Invalid sync child error length');
        }
        const rawErr = new TextDecoder().decode(payload.slice(0, errLen));
        const nl = rawErr.indexOf('\n');
        const errCode = nl >= 0 ? rawErr.slice(0, nl) : 'EIO';
        const errMsg = nl >= 0 ? rawErr.slice(nl + 1) : rawErr;
        syncError = fault(errCode, errMsg);
      } else {
        throw fault('EPROTO', `Unknown sync child error kind: ${errorKind}`);
      }

      const out1: Buffer | null = slots[1] === 'pipe' ? Buffer.concat(stdoutChunks) : null;
      const out2: Buffer | null = slots[2] === 'pipe' ? Buffer.concat(stderrChunks) : null;
      const output: [null, Buffer | string | null, Buffer | string | null] = [null, out1, out2];

      if (rawOptions.encoding && rawOptions.encoding !== 'buffer') {
        const enc = String(rawOptions.encoding);
        if (!Buffer.isEncoding(enc)) {
          if ((out1 && out1.length > 0) || (out2 && out2.length > 0)) {
            throw nodeError(TypeError, 'ERR_UNKNOWN_ENCODING', `Unknown encoding: ${enc}`);
          }
          if (out1 !== null) output[1] = '';
          if (out2 !== null) output[2] = '';
        } else {
          if (out1 !== null) output[1] = out1.toString(enc);
          if (out2 !== null) output[2] = out2.toString(enc);
        }
      }

      if (syncError !== undefined) {
        return {
          error: syncError,
          status,
          signal,
          output,
          pid,
          stdout: output[1],
          stderr: output[2],
        };
      }
      return {
        status,
        signal,
        output,
        pid,
        stdout: output[1],
        stderr: output[2],
      };
    } finally {
      prepared.release();
      if (childSpawnPosted && !helperRunPosted) {
        try {
          channel.port1.postMessage({ type: 'kill', version: VERSION, signal: 'SIGKILL' });
        } catch {
          // Port may already be closed or transferred.
        }
      }
      try {
        channel.port1.close();
      } catch {
        // Port may already be transferred.
      }
      try {
        channel.port2.close();
      } catch {
        // Port may already be transferred.
      }
    }
  }

  function writeInheritedStderr(stderrVal: Buffer | string | null | undefined): void {
    if (!stderrVal) return;
    const bytes = typeof stderrVal === 'string' ? Buffer.from(stderrVal) : stderrVal;
    if (bytes.byteLength === 0) return;
    if (fs.writeSync) {
      const wl = Math.max(1, resourceLimits().filesystem.descriptorWriteBytes);
      for (let off = 0; off < bytes.byteLength; off += wl)
        fs.writeSync(2, bytes, off, Math.min(wl, bytes.byteLength - off), null);
    } else {
      inheritedOutput('stderr', bytes);
    }
  }

  function checkExecSyncError(
    ret: SpawnSyncResult,
    errArgs: string[],
    cmd?: string,
  ): Error | undefined {
    if (ret.error) {
      return Object.assign(ret.error, ret);
    }
    if (ret.status !== 0) {
      let msg = `Command failed: ${cmd ?? errArgs.join(' ')}`;
      if (ret.stderr && ret.stderr.length > 0) {
        msg += `\n${typeof ret.stderr === 'string' ? ret.stderr : ret.stderr.toString('utf8')}`;
      }
      return Object.assign(new Error(msg), ret);
    }
    return undefined;
  }

  function execFileSync(
    file: unknown,
    args?: unknown,
    options?: unknown,
  ): Buffer | string | null | undefined {
    const normalized = normalizeExecFileArgs(file, args, options);
    const inheritStderr = !normalized.options.stdio;
    const ret = spawnSync(normalized.file, normalized.args, normalized.options);
    if (inheritStderr) {
      writeInheritedStderr(ret.stderr);
    }
    const errArgs = [
      typeof normalized.options.argv0 === 'string'
        ? normalized.options.argv0
        : String(normalized.file),
      ...normalized.args.map(String),
    ];
    const err = checkExecSyncError(ret, errArgs);
    if (err) throw err;
    return ret.stdout;
  }

  function execSync(command: unknown, options?: unknown): Buffer | string | null | undefined {
    const normalized = normalizeExecArgs(command, options);
    const inheritStderr = !normalized.options.stdio;
    const ret = spawnSync(normalized.file, normalized.options);
    if (inheritStderr) {
      writeInheritedStderr(ret.stderr);
    }
    const err = checkExecSyncError(ret, [], normalized.file);
    if (err) throw err;
    return ret.stdout;
  }

  class BoundChildProcess extends ChildProcess {
    override spawn(options: unknown): this {
      const normalized = validateChildProcessSpawnOptions(options);
      const env: Record<string, string> = {};
      for (const entry of normalized.envPairs) {
        const eq = entry.indexOf('=');
        if (eq !== -1) env[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
      const childArgs =
        normalized.args.length > 0 &&
        (normalized.args[0] === normalized.file ||
          normalized.args[0] === path.posix.basename(normalized.file) ||
          (normalized.file === '/bin/node' && normalized.args[0] === 'node'))
          ? normalized.args.slice(1)
          : normalized.args;
      this.spawnfile = normalized.file;
      this.spawnargs = normalized.args.map(String);
      spawnInternal(
        normalized.file,
        childArgs,
        {
          cwd: normalized.cwd,
          env,
          stdio: normalized.stdio,
          detached: normalized.detached,
          uid: normalized.uid,
          gid: normalized.gid,
        },
        'json',
        [],
        this,
      );
      return this;
    }
  }

  return {
    ChildProcess: BoundChildProcess,
    spawn,
    spawnSync,
    execFile,
    execFileSync,
    exec,
    execSync,
    fork(modulePath: unknown, args: unknown = [], options: unknown = {}) {
      if (!Array.isArray(args)) {
        options = args;
        args = [];
      }
      if (typeof modulePath !== 'string' || !modulePath) {
        throw invalidArgValue('modulePath', modulePath, 'must be a non-empty string');
      }
      validateNullFreeString(modulePath, 'modulePath');
      if (!record(options) || !Array.isArray(args)) {
        throw fault('EINVAL', 'Invalid fork arguments');
      }
      if (
        Object.keys(options).some(
          (key) =>
            ![
              'cwd',
              'env',
              'silent',
              'stdio',
              'serialization',
              'execArgv',
              'execPath',
              'argv0',
              'signal',
              'killSignal',
              'timeout',
              'shell',
            ].includes(key),
        )
      )
        throw fault('ENOSYS', 'Unsupported fork option');
      if (
        options.serialization !== undefined &&
        options.serialization !== 'json' &&
        options.serialization !== 'advanced'
      )
        throw invalidArgValue(
          'options.serialization',
          options.serialization,
          "must be one of: undefined, 'json', 'advanced'",
        );
      let execCommand = 'node';
      if (options.execPath !== undefined) {
        if (typeof options.execPath !== 'string') {
          throw invalidArgType('options.execPath', 'string', options.execPath);
        }
        validateNullFreeString(options.execPath, 'options.execPath');
        execCommand = options.execPath;
      }
      if (options.argv0 !== undefined) {
        if (typeof options.argv0 !== 'string') {
          throw invalidArgType('options.argv0', 'string', options.argv0);
        }
        validateNullFreeString(options.argv0, 'options.argv0');
      }
      if (options.execArgv !== undefined) {
        if (!Array.isArray(options.execArgv)) {
          throw invalidArgType('options.execArgv', 'Array', options.execArgv);
        }
        for (let i = 0; i < options.execArgv.length; i++) {
          const item = options.execArgv[i];
          if (typeof item !== 'string') {
            throw invalidArgType(`options.execArgv[${i}]`, 'string', item);
          }
          validateNullFreeString(item, `options.execArgv[${i}]`);
        }
      }
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (typeof arg === 'symbol') {
          throw new TypeError('Cannot convert a Symbol value to a string');
        }
        validateNullFreeString(String(arg), `args[${i + 1}]`);
      }
      const stdio = forkStdio(options.stdio, options.silent, util.inspect);
      const execArgv = parseExecArgv(
        options.execArgv === undefined ? defaults().execArgv : options.execArgv,
      ).argv;
      return spawnInternal(
        execCommand,
        [modulePath, ...args],
        {
          cwd: options.cwd,
          env: options.env,
          stdio,
          ...(options.argv0 !== undefined ? { argv0: options.argv0 } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.killSignal !== undefined ? { killSignal: options.killSignal } : {}),
          ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
        },
        options.serialization ?? 'json',
        execArgv,
      );
    },
  };
}
