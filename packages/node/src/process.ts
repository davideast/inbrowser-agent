import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import path from 'path-browserify';
import browserProcess from 'process/browser';
import { createAsyncContext } from './async-context';
import { AsyncLocalStorage, AsyncResource } from './async-local-storage';
import { installBenchCounters, recordBenchSyscall } from './bench-counters';
import { getGuestBuffer, installBufferOutputEncodings } from './buffer-encoding';
import { GuestConsole, writeConsoleAssertion } from './console';
import { createContextCompiler } from './context-compiler';
import { installCapture } from './context-hook';
import { markGuestRealm } from './errors';
import { attachIpc } from './ipc';
import { CAPACITY, SYSCALL_FRAMING_SLACK, Syscalls, VERSION, decoder } from './protocol';
import {
  installResourcePolicy,
  isResourcePolicy,
  requireResourcePolicy,
  resourceLimits,
} from './resource-policy';
import { fault, record, unwrap } from './value-guards';
// This module is the process Worker entry: every error it builds may reach guest
// code, which expects Node's plain Error shape. See errors.ts.
markGuestRealm();
import { isBuiltin } from './builtin-modules';
import { createAssertBuiltins } from './builtins/assert';
import { createBufferBuiltin } from './builtins/buffer';
import { createChildProcessBuiltin } from './builtins/child-process';
import { createConsoleBuiltin } from './builtins/console-module';
import { createCryptoBuiltin } from './builtins/crypto';
import { createDiagnosticsChannelBuiltin } from './builtins/diagnostics-channel';
import { createDnsBuiltins } from './builtins/dns';
import { createEventsBuiltin } from './builtins/events';
import { registerExtraLibBuiltins } from './builtins/extra-lib';
import { createFsBuiltins } from './builtins/fs';
import { createHttpBuiltins } from './builtins/http';
import { createHttp2Builtin } from './builtins/http2';
import { defineLazyProperties, memoizeOnce } from './builtins/lazy';
import { createNetBuiltin } from './builtins/net';
import { createConstantsBuiltin, createOsBuiltin } from './builtins/os';
import { createPathBuiltins } from './builtins/path';
import { createPerfHooksBuiltin } from './builtins/perf-hooks';
import { createQuerystringBuiltin } from './builtins/querystring';
import { createReadlineBuiltins } from './builtins/readline';
import { createSqliteBuiltin } from './builtins/sqlite';
import { createStreamBuiltins } from './builtins/stream';
import { createStringDecoderBuiltin } from './builtins/string-decoder';
import { registerTestRunnerBuiltins } from './builtins/test-runner';
import { createTimersBuiltins } from './builtins/timers';
import { createTlsBuiltin } from './builtins/tls';
import { createTtyBuiltin } from './builtins/tty';
import { createUtilBuiltins } from './builtins/util';
import { createV8Builtin } from './builtins/v8';
import { createWasiBuiltin } from './builtins/wasi';
import { createWorkerThreadsBuiltin } from './builtins/worker-threads';
import { createZlibBuiltin } from './builtins/zlib';
import type { PrepareSyncChild } from './child-process';
import { installSubtleCryptoKeyCapture } from './crypto-keys';
import { parseEnv } from './env-file';
import {
  cliEvalFlags,
  hasExecArgvFlag,
  nodeOptionsRejectionMode,
  parseExecArgv,
  splitNodeCliArgv,
  stripTestRunnerFlag,
  warningFlags,
} from './exec-argv';
import { fileURLToPath } from './file-url';
import { createFs } from './fs';
import { ERRNO, nodeError } from './fs-errors';
import { validateHttpHeaderPolicy } from './http-header-policy';
import { createInspector } from './inspector';
import { runInteractiveShell } from './interactive-shell';
import { createLoader, detectModuleSyntax, isMutatingFsSyscall } from './loader';
import { retainNativeReads } from './native-read-retention';
import {
  nodeError as nodeArgError,
  invalidArgType as nodeInvalidArgType,
  validateNumber,
  validateObject,
} from './node-errors';
import { installNullProtoCtorTracking } from './node-internal/internal-binding';
import { setGuestProcess } from './node-internal/process-ref';
import { installGuestWhatwg } from './node-internal/url';
import { OS_SIGNALS, uvErrmapGet } from './node-internal/uv-errmap';
import {
  acquireOutput,
  checkOutputPipe,
  isFlowBuffer,
  isOutputPipes,
  outputChunkSize,
  outputCost,
  outputWindow,
} from './output-pipe';
import { requestPageHeap } from './page-memory';
import { type PosixBuiltinName, isPosixBuiltinName, runPosixBuiltin } from './posix-builtins';
import { createFinalization } from './process-finalization';
import { requestProcessKill } from './process-kill';
import { parseKillPid, parseKillSignal } from './process-kill-args';
import { type ExceptionOrigin, createLifecycle, printable } from './process-lifecycle';
import { allowedFlags, buildConfig, installIdentity, release } from './process-metadata';
import { createReport } from './process-report';
import { createWarnings, invalidArgType } from './process-warning';
import {
  type ShellEntryTarget,
  ShellError,
  expandShellWords,
  parseShell,
  runShellBuiltin,
  shellTarget,
} from './shell';
import { runShell } from './shell-runner';
import { createStdin } from './stdin';
import { stripTypeScriptTypes } from './strip-types';
import { type TerminalDimensions, terminalDimensions } from './terminal';
import { closeAllThreadPortsOnExit, installPortLiveness } from './thread-port';
import { installUncaughtOffer } from './uncaught-hook';
import { formatWithOptions } from './util-format';
import { setLoweredFunctionKind } from './util-inspect';
import { kCustomPromisifiedSymbol } from './util-promisify';
import { createWasiClass, isWasmBinary } from './wasi';
import { createWebCompressionStreams } from './web-compression-stream';
import { installWhatwgEncoding } from './whatwg-encoding';
import { serializeThreadError } from './worker-threads';
import { NativeMessageChannel, registerCustomCloneHook } from './worker-threads-marks';

installBufferOutputEncodings();
installWhatwgEncoding();
installGuestWhatwg();
const rawUrlPattern: unknown = Reflect.get(globalThis, 'URLPattern');
if (typeof rawUrlPattern === 'function') {
  Object.defineProperty(globalThis, 'URLPattern', {
    configurable: true,
    writable: true,
    enumerable: false,
    value: new Proxy(rawUrlPattern as new (...args: unknown[]) => object, {
      apply() {
        throw nodeArgError(
          TypeError,
          'ERR_CONSTRUCT_CALL_REQUIRED',
          'Cannot call constructor as function',
        );
      },
    }),
  });
}

// Preserve host timers before the loader installs guest globals in this realm.
const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);
const hostQueueMicrotask = globalThis.queueMicrotask.bind(globalThis);
const hostAtomicsLoad = Atomics.load.bind(Atomics);
const HostBigUint64Array = BigUint64Array;
const HostWorker = globalThis.Worker;
// Preserve the host Worker channel before guest code can overwrite
// globalThis.self, globalThis.postMessage, or globalThis.close.
const rawHostPostMessage = self.postMessage;
const rawHostClose = self.close;
const hostPostMessage = (message: unknown, transfer?: Transferable[]): void => {
  if (transfer !== undefined) Reflect.apply(rawHostPostMessage, globalThis, [message, transfer]);
  else Reflect.apply(rawHostPostMessage, globalThis, [message]);
};
const hostClose = (): void => {
  Reflect.apply(rawHostClose, globalThis, []);
};
// Saved before guest code runs: guests may replace these built-ins.
const savedFunctionToString = Function.prototype.toString;
const savedGetPrototypeOf = Reflect.getPrototypeOf;
// This bundle is not compiled, so these are the engine's own prototypes.
const asyncFunctionPrototype = Reflect.getPrototypeOf(async () => {});
const asyncGeneratorFunctionPrototype = Reflect.getPrototypeOf(async function* () {});
const shimNextTick = browserProcess.nextTick.bind(browserProcess);

function createProcessEnvProxy(initial: unknown): Record<string, string | undefined> {
  const backing: Record<string, string> = Object.create(null);
  if (record(initial)) {
    for (const [key, value] of Object.entries(initial)) {
      if (value !== undefined) backing[key] = String(value);
    }
  }
  const definePropErr = (message: string) =>
    Object.assign(new TypeError(message), { code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY' });
  const proxy = new Proxy(backing, {
    get(target, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (Object.hasOwn(target, prop)) return Reflect.get(target, prop, target);
      if (Object.hasOwn(Object.prototype, prop)) return Reflect.get(Object.prototype, prop, target);
      return undefined;
    },
    set(target, prop, value) {
      if (typeof prop === 'symbol')
        throw new TypeError('Cannot convert a Symbol value to a string');
      if (typeof value === 'symbol')
        throw new TypeError('Cannot convert a Symbol value to a string');
      if (prop === '') return true;
      return Reflect.defineProperty(target, prop, {
        value: String(value),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
    has(target, prop) {
      if (typeof prop === 'symbol') return false;
      return prop in target;
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'symbol') return true;
      return Reflect.deleteProperty(target, prop);
    },
    defineProperty(target, prop, descriptor) {
      if ('get' in descriptor || 'set' in descriptor) {
        throw definePropErr("'process.env' does not accept an accessor(getter/setter) descriptor");
      }
      if (!descriptor.configurable || !descriptor.writable || !descriptor.enumerable) {
        throw definePropErr(
          "'process.env' only accepts a configurable, writable, and enumerable data descriptor",
        );
      }
      if (typeof prop === 'symbol')
        throw new TypeError('Cannot convert a Symbol value to a string');
      if (typeof descriptor.value === 'symbol')
        throw new TypeError('Cannot convert a Symbol value to a string');
      return Reflect.defineProperty(target, prop, {
        value: String(descriptor.value),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  });
  registerCustomCloneHook((value) => {
    if (value !== proxy) return undefined;
    const snapshot: Record<string, string> = {};
    let sizeBytes = 32;
    for (const key of Object.keys(backing)) {
      const val = backing[key];
      if (val !== undefined) {
        Reflect.defineProperty(snapshot, key, {
          value: val,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        sizeBytes += key.length * 2 + val.length * 2 + 16;
      }
    }
    return { sizeBytes, clone: () => snapshot };
  });
  return proxy;
}

// process.hrtime has no syscall: it derives a monotonic nanosecond count from
// the browser's own performance clock rather than a host time source. Browser
// engines coarsen performance.now() for fingerprinting resistance, so this
// does not provide native nanosecond resolution; only monotonicity within a
// process, and consistency between the tuple and bigint forms, are promised.
const hrtimeNs = (): bigint => {
  const millisecondsSinceEpoch = performance.timeOrigin + performance.now();
  return BigInt(Math.round(millisecondsSinceEpoch * 1_000_000));
};
/** Node's process.ref/unref: the refable protocol symbol first, then the method. */
const refable = (value: unknown, method: 'ref' | 'unref'): void => {
  if (value === null || value === undefined) return;
  const target = Object(value);
  const fn: unknown =
    Reflect.get(target, Symbol.for(`nodejs.${method}`), value) ||
    Reflect.get(target, method, value);
  if (typeof fn === 'function') Reflect.apply(fn, value, []);
};
const hrtimeTuple = (nanoseconds: bigint): [number, number] => {
  const seconds = nanoseconds / 1_000_000_000n;
  const remainder = nanoseconds % 1_000_000_000n;
  return [Number(seconds), Number(remainder)];
};

const earlyThreadMessages: Array<Record<string, unknown>> = [];
self.onmessage = async (event: MessageEvent<unknown>) => {
  const boot = event.data;
  if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
    if (record(boot) && boot.type === 'bench-counters') {
      installBenchCounters(boot.buffer);
      return;
    }
  }
  if (record(boot) && boot.type === 'thread-message' && boot.version === VERSION) {
    earlyThreadMessages.push(boot);
    return;
  }
  if (record(boot) && boot.type === 'boot' && boot.version !== VERSION) {
    hostPostMessage({
      type: 'output',
      stream: 'stderr',
      bytes: new TextEncoder().encode('EPROTO: Incompatible process bootstrap version\n'),
    });
    hostPostMessage({ type: 'exit', code: 1 });
    hostClose();
    return;
  }
  if (
    !record(boot) ||
    boot.type !== 'boot' ||
    typeof boot.pid !== 'number' ||
    !Number.isSafeInteger(boot.pid) ||
    boot.pid < 1 ||
    (boot.ppid !== undefined &&
      (typeof boot.ppid !== 'number' || !Number.isSafeInteger(boot.ppid) || boot.ppid < 0)) ||
    (boot.thread !== undefined &&
      (!record(boot.thread) ||
        !(boot.thread.port instanceof MessagePort) ||
        typeof boot.thread.processId !== 'number' ||
        !Number.isSafeInteger(boot.thread.processId) ||
        boot.thread.processId < 1 ||
        (boot.thread.name !== undefined && typeof boot.thread.name !== 'string') ||
        (boot.thread.evalSource !== undefined && typeof boot.thread.evalSource !== 'string') ||
        (boot.thread.threadId !== undefined &&
          (typeof boot.thread.threadId !== 'number' ||
            !Number.isSafeInteger(boot.thread.threadId) ||
            boot.thread.threadId < 1)) ||
        (boot.thread.parentTid !== undefined &&
          (typeof boot.thread.parentTid !== 'number' ||
            !Number.isSafeInteger(boot.thread.parentTid) ||
            boot.thread.parentTid < 0)) ||
        (boot.thread.tidSab !== undefined &&
          (!(boot.thread.tidSab instanceof SharedArrayBuffer) ||
            boot.thread.tidSab.byteLength !== 4)) ||
        (boot.thread.timeOrigin !== undefined &&
          (typeof boot.thread.timeOrigin !== 'number' ||
            !Number.isFinite(boot.thread.timeOrigin) ||
            boot.thread.timeOrigin <= 0)) ||
        (boot.thread.scope !== undefined &&
          (typeof boot.thread.scope !== 'string' || boot.thread.scope.length > 128)) ||
        (boot.thread.dataUrl !== undefined && typeof boot.thread.dataUrl !== 'boolean') ||
        (boot.thread.resourceLimits !== undefined && !record(boot.thread.resourceLimits)) ||
        (boot.thread.threadPorts !== undefined &&
          (!Array.isArray(boot.thread.threadPorts) ||
            !boot.thread.threadPorts.every((item) => item instanceof MessagePort))))) ||
    (boot.httpAgentMode !== 'socket' && boot.httpAgentMode !== 'fetch') ||
    (boot.command !== 'node' && boot.command !== 'sh' && boot.command !== 'posix') ||
    !(boot.port instanceof MessagePort) ||
    (boot.ipcPort !== undefined && !(boot.ipcPort instanceof MessagePort)) ||
    (boot.ipcSerialization !== undefined &&
      boot.ipcSerialization !== 'json' &&
      boot.ipcSerialization !== 'advanced') ||
    !(boot.shared instanceof SharedArrayBuffer) ||
    !isFlowBuffer(boot.flow) ||
    !isResourcePolicy(boot.resources) ||
    !Array.isArray(boot.argv) ||
    (boot.command === 'posix' && typeof boot.argv[0] !== 'string') ||
    Array.from(boot.argv).some((arg) => typeof arg !== 'string' || arg.includes('\0')) ||
    typeof boot.moduleBase !== 'string' ||
    !record(boot.options) ||
    (boot.options.argv0 !== undefined &&
      (typeof boot.options.argv0 !== 'string' || boot.options.argv0.includes('\0'))) ||
    !isOutputPipes(boot.outputPipes) ||
    !Array.isArray(boot.fileStdio) ||
    boot.fileStdio.length > 3 ||
    Array.from(boot.fileStdio).some((fd) => fd !== 0 && fd !== 1 && fd !== 2)
  ) {
    if (record(boot) && boot.type === 'boot') {
      hostPostMessage({ type: 'exit', code: 1 });
      hostClose();
    }
    return;
  }
  if (boot.asyncContext !== undefined && boot.asyncContext !== 'experimental') {
    hostPostMessage({ type: 'exit', code: 1 });
    hostClose();
    return;
  }
  if (
    boot.contextCompilerWasmURL !== undefined &&
    typeof boot.contextCompilerWasmURL !== 'string'
  ) {
    hostPostMessage({ type: 'exit', code: 1 });
    hostClose();
    return;
  }
  // The host's resolved policy arrives with the boot message, before the guest
  // realm exists, so every bound in this Worker reads from it.
  installResourcePolicy(requireResourcePolicy(boot.resources));
  const processStartTime = globalThis.performance.now();
  const limits = resourceLimits();
  const flow = new Int32Array(boot.flow);
  const outWindow = outputWindow(limits.child.outputObserverBytes, limits.child.outputBytes);
  const outChunk = outputChunkSize(outWindow);
  let handledSigterm = 0;
  let handledSigint = 0;
  let getIpcSent: (() => number) | undefined = undefined;
  let getThreadSent: (() => number) | undefined = undefined;
  const bootThreadRec = record(boot.thread) ? boot.thread : undefined;
  const processScope =
    typeof bootThreadRec?.scope === 'string' ? bootThreadRec.scope : crypto.randomUUID();
  const threadIdSab =
    bootThreadRec?.tidSab instanceof SharedArrayBuffer
      ? bootThreadRec.tidSab
      : new SharedArrayBuffer(4);
  const logicalThreadId = bootThreadRec
    ? typeof bootThreadRec.threadId === 'number'
      ? bootThreadRec.threadId
      : boot.pid
    : 0;
  installPortLiveness(processScope, logicalThreadId);
  let vmIsContext: ((obj: object) => boolean) | undefined;
  let getListenerCount: ((sig: 'SIGTERM' | 'SIGINT') => number) | undefined = undefined;
  const asyncContext = boot.asyncContext === 'experimental' ? createAsyncContext() : undefined;
  if (asyncContext) installCapture(asyncContext.capture);
  const maxSyscallBytes =
    Math.max(
      CAPACITY,
      limits.filesystem.descriptorReadBytes,
      limits.filesystem.descriptorWriteBytes,
      limits.filesystem.fileReadBytes,
    ) + SYSCALL_FRAMING_SLACK;
  const sys = new Syscalls(boot.port, boot.shared, limits.syscall.callTimeoutMs, maxSyscallBytes);
  // Per-process kernel-written 64-bit VFS change counter. Captured in closure
  // scope before guest code runs and never exposed on any guest-reachable object.
  // Only enabled once a nonzero value has been written by the kernel (protects
  // against a stale cached kernel.js or any failure to initialize the buffer);
  // otherwise falls back to the local counter and microtask reset.
  const rawFsEpochView =
    boot.fsEpoch instanceof SharedArrayBuffer && boot.fsEpoch.byteLength === 8
      ? new HostBigUint64Array(boot.fsEpoch)
      : undefined;
  const fsEpochView =
    rawFsEpochView && hostAtomicsLoad(rawFsEpochView, 0) !== 0n ? rawFsEpochView : undefined;
  const readFsEpoch = fsEpochView ? (): bigint => hostAtomicsLoad(fsEpochView, 0) : undefined;
  let fsVersion = 0;
  let loaderFsDepth = 0;
  const rawSysCall = sys.call.bind(sys);
  sys.call = (op: string, args: unknown[] = []) => {
    if (hostAtomicsLoad(flow, 1) !== 0) terminate(137);
    if (allowImmediateSignalExit) onBlocked(false);
    if (typeof __INBROWSER_BENCH_COUNTERS__ !== 'undefined' && __INBROWSER_BENCH_COUNTERS__) {
      recordBenchSyscall(op, args);
    }
    try {
      return rawSysCall(op, args);
    } finally {
      if (
        !fsEpochView &&
        (isMutatingFsSyscall(op, args) || (loaderFsDepth === 0 && op.startsWith('fs.')))
      )
        fsVersion++;
    }
  };
  // Cross-thread sync/polling can unblock a sibling VFS write inside one task
  // when running without the kernel-written shared epoch buffer.
  const rawAtomicsWait = Atomics.wait.bind(Atomics);
  const wrappedWait = {
    wait(...args: Parameters<typeof Atomics.wait>) {
      try {
        return rawAtomicsWait(...args);
      } finally {
        if (!fsEpochView && loaderFsDepth === 0) fsVersion++;
      }
    },
  }.wait;
  Object.defineProperty(wrappedWait, 'length', {
    value: Atomics.wait.length,
    configurable: true,
  });
  Object.defineProperty(Atomics, 'wait', {
    configurable: true,
    writable: true,
    value: wrappedWait,
  });
  const waitAsyncFn = Reflect.get(Atomics, 'waitAsync');
  if (typeof waitAsyncFn === 'function') {
    const wrappedWaitAsync = {
      waitAsync(...args: unknown[]): unknown {
        const result: unknown = Reflect.apply(waitAsyncFn, Atomics, args);
        if (record(result) && result.async === true && result.value instanceof Promise) {
          void result.value.then(
            () => {
              if (loaderFsDepth === 0) fsVersion++;
            },
            () => {
              if (loaderFsDepth === 0) fsVersion++;
            },
          );
        } else if (loaderFsDepth === 0) {
          fsVersion++;
        }
        return result;
      },
    }.waitAsync;
    Object.defineProperty(wrappedWaitAsync, 'length', {
      value: waitAsyncFn.length,
      configurable: true,
    });
    Object.defineProperty(Atomics, 'waitAsync', {
      configurable: true,
      writable: true,
      value: wrappedWaitAsync,
    });
  }
  let cwd =
    typeof boot.options.cwd === 'string' &&
    boot.options.cwd.startsWith('/') &&
    !boot.options.cwd.includes('\0')
      ? boot.options.cwd
      : '/';
  const outputPipes = boot.outputPipes;
  const fileStdio = boot.fileStdio;
  const closedStdio = new Set<number>();
  // Counted so a forked child's IPC messages can be ordered after its output.
  let emittedOutputs = 0;
  const outputBlockState = { since: 0, key: '' };
  const immediateBlockState = { since: 0, key: '' };
  let allowImmediateSignalExit = false;
  let fatalOutput = false;
  const resetBlock = (state: { since: number; key: string }) => {
    state.since = 0;
    state.key = '';
  };
  const onBlocked = (
    isOutput: boolean,
    state: { since: number; key: string } = isOutput ? outputBlockState : immediateBlockState,
  ): 'wait' | 'drop' => {
    const termVal = Atomics.load(flow, 3);
    const intVal = Atomics.load(flow, 4);
    const termPending = termVal > handledSigterm;
    const intPending = intVal > handledSigint;
    const fatal = isOutput && fatalOutput;
    if (!termPending && !intPending && !fatal) {
      resetBlock(state);
      return 'wait';
    }
    const key = `${handledSigterm}:${handledSigint}:${fatal ? 1 : 0}`;
    if (state.since === 0 || state.key !== key) {
      state.since = Date.now();
      state.key = key;
    }
    if (termPending || intPending) {
      // A default-handled signal can terminate inline so unconsumed backpressure
      // or blocked sync stdin does not wedge shutdown. The short non-wasm grace
      // lets a racing stdin/ack unblock setup that installs a handler afterwards.
      // Prefer whichever pending signal lacks a handler so handled SIGTERM does
      // not mask unhandled SIGINT.
      const unhandled = (sig: 'SIGTERM' | 'SIGINT') =>
        !getListenerCount || getListenerCount(sig) === 0;
      const sig: 'SIGTERM' | 'SIGINT' | undefined =
        termPending && unhandled('SIGTERM')
          ? 'SIGTERM'
          : intPending && unhandled('SIGINT')
            ? 'SIGINT'
            : undefined;
      if (sig && (allowImmediateSignalExit || Date.now() - state.since > 250))
        terminate(sig === 'SIGINT' ? 130 : 143, sig);
    }
    if (!isOutput) return 'wait';
    return Date.now() - state.since > (fatalOutput ? 500 : 1500) ? 'drop' : 'wait';
  };
  const onOutputBlocked = () => onBlocked(true);
  const emitOutput = (
    name: 'stdout' | 'stderr',
    value: unknown,
    pipe?: SharedArrayBuffer,
  ): boolean => {
    const bytes = value instanceof Uint8Array ? value : Buffer.from(String(value));
    if (bytes.byteLength === 0) return true;
    for (let off = 0; off < bytes.byteLength; off += outChunk) {
      const end = Math.min(off + outChunk, bytes.byteLength);
      const cost = outputCost(end - off, outWindow);
      if (!acquireOutput(flow, cost, outWindow, pipe, onOutputBlocked)) {
        if (Atomics.load(flow, 1) !== 0) terminate(137);
        return true;
      }
      // Forward progress: measure drop/terminate deadlines per stall, not since
      // the first brief backpressure after a handled signal arrived.
      if (outputBlockState.since !== 0) resetBlock(outputBlockState);
      const chunk = new Uint8Array(bytes.subarray(off, end));
      emittedOutputs++;
      hostPostMessage({ type: 'output', stream: name, bytes: chunk }, [chunk.buffer]);
    }
    return true;
  };
  const activeRequests = new Set<object>();
  const fs = createFs(
    sys,
    () => cwd,
    limits.filesystem.descriptorReadBytes,
    // A callback operation is loop work to `beforeExit`, though it settles in a microtask.
    () => lifecycle.worked(),
    {
      writeOutput: (stream, bytes) => {
        checkOutputPipe(outputPipes[stream]);
        if (bytes.byteLength > 0) emitOutput(stream, bytes, outputPipes[stream]);
      },
      onCloseFd: (fd) => {
        if (fd === 0 || fd === 1 || fd === 2) closedStdio.add(fd);
        if (fd === 0) input.closeDescriptor();
      },
      loadStdinEpoch: () => Atomics.load(flow, 2),
      waitStdin: (epoch, state, maxMs) => {
        if (Atomics.load(flow, 1) !== 0) terminate(137);
        const ms = maxMs !== undefined && maxMs >= 0 && maxMs < 50 ? Math.trunc(maxMs) : 50;
        const res = Atomics.wait(flow, 2, epoch, ms);
        if (Atomics.load(flow, 1) !== 0) terminate(137);
        if (res === 'timed-out') onBlocked(false, state ?? immediateBlockState);
      },
      isAsyncStdin: (fd) => fd === 0 && !fileStdio.includes(0) && !closedStdio.has(0),
      asyncRead: (buf, off, len, cb) => input.read(buf, off, len, null, cb),
      onRequestStart: (req) => {
        activeRequests.add(req);
      },
      onRequestEnd: (req) => {
        activeRequests.delete(req);
      },
    },
  );
  const output = (name: 'stdout' | 'stderr', value: unknown) => {
    const fd = name === 'stdout' ? 1 : 2;
    if (fileStdio.includes(fd)) {
      const bytes = value instanceof Uint8Array ? value : Buffer.from(String(value));
      if (!fs.writeSync) throw fault('EPROTO', 'Missing filesystem write');
      const wl = Math.max(1, limits.filesystem.descriptorWriteBytes);
      if (bytes.byteLength === 0) fs.writeSync(fd, bytes);
      for (let off = 0; off < bytes.byteLength; off += wl)
        fs.writeSync(fd, bytes, off, Math.min(wl, bytes.byteLength - off), null);
      return true;
    }
    if (closedStdio.has(fd))
      throw Object.assign(new Error('EBADF: bad file descriptor, write'), {
        errno: -9,
        code: 'EBADF',
        syscall: 'write',
      });
    checkOutputPipe(outputPipes[name]);
    return emitOutput(name, value, outputPipes[name]);
  };
  let prepareSyncChild: PrepareSyncChild | undefined;
  let exitPosted = false;
  const postExit = (
    rawCode: number,
    signal?: 'SIGABRT' | 'SIGTERM' | 'SIGINT' | 'SIGPIPE',
  ): void => {
    if (exitPosted) return;
    exitPosted = true;
    const code = Number.isFinite(rawCode) ? Math.trunc(rawCode) | 0 : 1;
    try {
      closeAllThreadPortsOnExit();
    } catch {
      // Best-effort teardown notification.
    }
    const ipcSent = getIpcSent?.() ?? (boot.thread ? getThreadSent?.() : undefined);
    hostPostMessage({
      type: 'exit',
      code,
      ...(signal ? { signal } : {}),
      ...(ipcSent !== undefined ? { ipcSent } : {}),
    });
  };
  // Reports the status and stops this thread where it stands. Node runs nothing
  // after an exit, not even a pending reaction or a `finally` around
  // process.exit(); the host terminates the Worker when it receives the message.
  const terminate = (code: number, signal?: 'SIGABRT' | 'SIGTERM' | 'SIGINT'): never => {
    postExit(code, signal);
    const parked = new Int32Array(new SharedArrayBuffer(4));
    for (;;) Atomics.wait(parked, 0, 0);
  };
  const report = (error: unknown) => {
    if (boot.thread) {
      let errName = 'Error';
      let errMsg: string;
      if (error instanceof Error) {
        try {
          if (typeof error.name === 'string') errName = error.name;
        } catch {
          // Ignore accessor failures.
        }
        try {
          errMsg = typeof error.message === 'string' ? error.message : String(error.message);
        } catch {
          errMsg = 'Worker error';
        }
      } else {
        errMsg = printable(error);
      }
      const serialized = serializeThreadError(error);
      const threadSent = getThreadSent?.();
      hostPostMessage({
        type: 'thread-error',
        version: VERSION,
        name: errName,
        message: errMsg,
        ...(serialized !== undefined ? { serialized } : {}),
        ...(threadSent !== undefined ? { threadSent } : {}),
      });
    } else {
      fatalOutput = true;
      try {
        let text: string;
        if (error instanceof Error) {
          text = typeof error.stack === 'string' && error.stack ? error.stack : printable(error);
          const code = Reflect.get(error, 'code');
          if (typeof code === 'string' && !text.includes(code)) {
            text += ` {\n  code: '${code.replace(/'/g, "\\'")}'\n}`;
          }
        } else {
          text = printable(error);
        }
        output('stderr', text);
      } catch (writeError) {
        // Node failure termination must complete even when stderr has closed,
        // is unwritable (e.g. read-only inherited fd), or hits quota on redirect.
        void writeError;
      } finally {
        fatalOutput = false;
        resetBlock(outputBlockState);
      }
    }
  };
  // A failure before the guest `process` exists has no listeners to consult.
  const fail = (error: unknown) => {
    report(error);
    postExit(1);
    hostClose();
  };
  let uncaught: (error: unknown, origin: ExceptionOrigin) => void = fail;
  let rejected: (reason: unknown, promise: object) => void = fail;
  let rejectionHandled: (promise: object) => void = () => {};
  self.addEventListener('error', (event: ErrorEvent) => {
    event.preventDefault();
    // Guest errors must use this process's stderr binding, including file
    // redirection. The event carries the thrown value; only a thrown null or
    // undefined is indistinguishable from an event without one, so those two
    // are recovered from the engine's message.
    const thrown: unknown = event.error;
    uncaught(
      thrown ??
        (event.message === 'Uncaught null'
          ? null
          : event.message === 'Uncaught undefined'
            ? undefined
            : event.message),
      'uncaughtException',
    );
  });
  self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    event.preventDefault();
    rejected(event.reason, event.promise);
  });
  self.addEventListener('rejectionhandled', (event: PromiseRejectionEvent) => {
    rejectionHandled(event.promise);
  });
  let terminal: TerminalDimensions | undefined;
  let terminalFds: boolean[] = [false, false, false];
  try {
    terminal =
      boot.options.terminal === undefined ? undefined : terminalDimensions(boot.options.terminal);
    if (
      boot.terminalFds !== undefined &&
      (!Array.isArray(boot.terminalFds) ||
        boot.terminalFds.length !== 3 ||
        Array.from(boot.terminalFds).some((value) => typeof value !== 'boolean'))
    )
      throw fault('EPROTO', 'Invalid terminal descriptor mask');
    terminalFds = terminal ? (boot.terminalFds ?? [true, true, true]) : [false, false, false];
  } catch (error) {
    fail(error);
    return;
  }
  const outputStream = (name: 'stdout' | 'stderr') => {
    const events = new EventEmitter();
    let errorEmitted = false;
    const tty = terminalFds[name === 'stdout' ? 1 : 2] === true;
    return Object.assign(events, {
      fd: name === 'stdout' ? 1 : 2,
      writable: true,
      isTTY: tty,
      columns: tty ? terminal?.columns : undefined,
      rows: tty ? terminal?.rows : undefined,
      write: (value: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
        const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
        try {
          const result = output(name, value);
          if (typeof done === 'function') queueMicrotask(() => done());
          return result;
        } catch (error) {
          const fd = name === 'stdout' ? 1 : 2;
          if (
            !record(error) ||
            (error.code !== 'EPIPE' &&
              !(error.code === 'EBADF' && (fileStdio.includes(fd) || closedStdio.has(fd))))
          )
            throw error;
          queueMicrotask(() => {
            if (typeof done === 'function') done(error);
            if (!errorEmitted) {
              errorEmitted = true;
              events.emit('error', error);
            }
          });
          return false;
        }
      },
    });
  };
  const input = createStdin(
    sys,
    boot.port,
    () => retainHandle(),
    () => releaseHandle(),
    boot.command === 'sh' && boot.argv.length === 1 && boot.argv[0] === '-i',
    () => closedStdio.add(0),
  );
  input.stream.isTTY = terminalFds[0] === true;
  if (input.stream.isTTY) {
    Object.assign(input.stream, {
      isRaw: false,
      setRawMode(mode: boolean) {
        if (typeof mode !== 'boolean') throw fault('EINVAL', 'Raw mode requires a boolean');
        // Native TTY streams update their flag without an ioctl once the
        // destroyed stream no longer owns an input handle.
        if (!input.stream.destroyed && !closedStdio.has(0)) sys.call('stdin.rawMode', [mode]);
        Object.assign(input.stream, { isRaw: mode });
        return input.stream;
      },
    });
  }
  let startup: ReturnType<typeof parseExecArgv>;
  let initialNodeArgv: string[] = boot.argv;
  try {
    if (
      boot.command === 'node' &&
      !boot.thread &&
      Array.isArray(boot.argv) &&
      typeof boot.argv[0] === 'string' &&
      boot.argv[0].startsWith('-') &&
      (boot.execArgv === undefined || Array.isArray(boot.execArgv))
    ) {
      const baseExecArgv = Array.isArray(boot.execArgv) ? boot.execArgv : [];
      const split = splitNodeCliArgv(boot.argv);
      initialNodeArgv = split.argv;
      try {
        startup = parseExecArgv([...baseExecArgv, ...split.execArgv]);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        try {
          output('stderr', `/bin/node: ${msg}\n`);
        } catch {
          // Best-effort startup diagnostic.
        }
        postExit(9);
        hostClose();
        return;
      }
    } else {
      startup = parseExecArgv(boot.execArgv);
    }
  } catch (error) {
    fail(error);
    return;
  }
  // os.md "os.freemem()" has no unavailable value and no browser API reports
  // free system memory. The advisory is totalmem() minus the host page's
  // current used heap, clamped to [0, totalmem]: an upper-bound estimate that
  // ignores every other consumer. Either missing source fails explicitly.
  const advisoryFreeMemory = () => {
    const gib: unknown = Reflect.get(navigator, 'deviceMemory');
    if (typeof gib !== 'number' || !Number.isFinite(gib) || gib <= 0)
      throw fault('ENOSYS', 'Browser device memory is unavailable');
    const heap = requestPageHeap(limits.syscall.callTimeoutMs);
    if (!heap) throw fault('ENOSYS', 'Browser page heap measurement is unavailable');
    const total = Math.round(gib * 1024 ** 3);
    return Math.min(total, Math.max(0, Math.trunc(total - heap.used)));
  };
  const resolvedArgv0 =
    boot.command === 'node' && typeof boot.options.argv0 === 'string'
      ? boot.options.argv0
      : '/bin/node';
  const processHolder = { process: class extends EventEmitter {} };
  const ProcessCtor = Reflect.get(processHolder, 'process') as typeof processHolder.process;
  const process = Object.assign(new ProcessCtor(), {
    argv:
      bootThreadRec?.dataUrl === true
        ? ['/bin/node', ...initialNodeArgv.slice(1)]
        : ['/bin/node', ...initialNodeArgv],
    // Metadata is mutable without changing the already parsed startup behavior.
    execArgv: [...startup.argv],
    execPath: '/bin/node',
    argv0: resolvedArgv0,
    env: createProcessEnvProxy(boot.options.env),
    pid:
      record(boot.thread) && typeof boot.thread.processId === 'number'
        ? boot.thread.processId
        : boot.pid,
    ppid: typeof boot.ppid === 'number' ? boot.ppid : 0,
    platform: 'browser',
    // Runtime identity, like platform: a browser Worker is not a compiled Node
    // binary and Node's documented architecture list (process.md, process.arch)
    // has no value for it. No host CPU architecture is probed or invented.
    arch: 'browser',
    // process.md "process.features.*": each member reports whether the runtime
    // supports a build/loader capability. Keep honest false values for features
    // absent in the browser Worker (no inspector, libuv, TLS/IPv6/QUIC sockets,
    // builtin code cache, or debug build), report true for synchronous
    // require(esm) and 'strip' for direct TypeScript execution via type
    // stripping, and match Node 24's getter descriptor shape for
    // cached_builtins, require_module, quic, and typescript.
    features: {
      inspector: false,
      debug: false,
      uv: false,
      ipv6: false,
      tls_alpn: false,
      tls_sni: false,
      tls_ocsp: false,
      tls: false,
      openssl_is_boringssl: false,
      get cached_builtins() {
        return false;
      },
      get require_module() {
        return true;
      },
      get quic() {
        return false;
      },
      get typescript() {
        return 'strip';
      },
    },
    version: 'v24.23.0',
    // v8/openssl/uv/modules/napi and similar native-build or unimplemented wire
    // components are omitted (no addon ABI, real v8/openssl, or libuv loop);
    // codec and embedded-db gates report the v24.23 census versions whose
    // node: surface and constants this runtime ships via pako/wasm shims
    // (bundled node-sqlite3-wasm is also exactly SQLite 3.54.1).
    versions: {
      node: '24.23.0',
      acorn: '8.18.0',
      brotli: '1.2.1',
      sqlite: '3.54.1',
      uvwasi: '0.0.23',
      zlib: '1.3.2.1-motley-9f9f52c',
      zstd: '1.5.7',
    } as Record<string, string>,
    // process.md "process.memoryUsage()" (2807-2862) requires five integers and
    // defines no unavailable value. No browser API reports a process resident set
    // size, so these are ADVISORY page-wide figures built only from the host
    // page's current performance.memory (see page-memory.ts), sampled on each
    // call: heapTotal and heapUsed are totalJSHeapSize and usedJSHeapSize; rss is
    // a documented lower bound equal to heapTotal; external and arrayBuffers are
    // 0, meaning "not measured". Without a valid page measurement both forms
    // throw ENOSYS rather than substituting constants.
    memoryUsage: (() => {
      const sample = () => {
        const heap = requestPageHeap(limits.syscall.callTimeoutMs);
        if (!heap) throw fault('ENOSYS', 'Browser page heap measurement is unavailable');
        return heap;
      };
      return Object.assign(
        () => {
          const heap = sample();
          return {
            rss: heap.total,
            heapTotal: heap.total,
            heapUsed: heap.used,
            external: 0,
            arrayBuffers: 0,
          };
        },
        { rss: () => sample().total },
      );
    })(),
    // process.md "process.constrainedMemory()": 0 when "there is no such
    // constraint, or the constraint is unknown". No OS-imposed limit is known here.
    constrainedMemory: () => 0,
    // uv_get_available_memory: with no known constraint it is "identical to
    // uv_get_free_memory()", so this is os.freemem()'s advisory and fails as it does.
    availableMemory: () => advisoryFreeMemory(),
    // Advisory profiling: browsers expose no per-worker CPU counters or getrusage.
    // Like eventLoopUtilization's unmeasured idle and zero external/arrayBuffers
    // above, user CPU reports elapsed worker time in microseconds and all other
    // fields are 0 ("not measured") so probes guarding on typeof === 'function'
    // do not crash on ENOSYS.
    cpuUsage: (prevValue?: unknown) => {
      const valid = (value: unknown): value is number =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0;
      let prevUser = 0;
      let prevSystem = 0;
      if (prevValue) {
        const userPrev = (prevValue as { user?: unknown }).user;
        if (!valid(userPrev)) {
          validateObject(prevValue, 'prevValue');
          validateNumber(userPrev, 'prevValue.user');
          throw Object.assign(
            new RangeError(`The property 'prevValue.user' is invalid. Received ${userPrev}`),
            { code: 'ERR_INVALID_ARG_VALUE' },
          );
        }
        const systemPrev = (prevValue as { system?: unknown }).system;
        if (!valid(systemPrev)) {
          validateNumber(systemPrev, 'prevValue.system');
          throw Object.assign(
            new RangeError(`The property 'prevValue.system' is invalid. Received ${systemPrev}`),
            { code: 'ERR_INVALID_ARG_VALUE' },
          );
        }
        prevUser = userPrev;
        prevSystem = systemPrev;
      }
      const user = Math.max(0, Math.round(performance.now() * 1000));
      return prevValue ? { user: user - prevUser, system: 0 - prevSystem } : { user, system: 0 };
    },
    threadCpuUsage: (prevValue?: unknown) => {
      const valid = (value: unknown): value is number =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0;
      let prevUser = 0;
      let prevSystem = 0;
      if (prevValue != null) {
        validateObject(prevValue, 'prevValue');
        const userPrev = prevValue.user;
        if (!valid(userPrev)) {
          validateNumber(userPrev, 'prevValue.user');
          throw Object.assign(
            new RangeError(`The property 'prevValue.user' is invalid. Received ${userPrev}`),
            { code: 'ERR_INVALID_ARG_VALUE' },
          );
        }
        const systemPrev = prevValue.system;
        if (systemPrev !== undefined && !valid(systemPrev)) {
          validateNumber(systemPrev, 'prevValue.system');
          throw Object.assign(
            new RangeError(`The property 'prevValue.system' is invalid. Received ${systemPrev}`),
            { code: 'ERR_INVALID_ARG_VALUE' },
          );
        }
        prevUser = userPrev;
        prevSystem = systemPrev ?? 0;
      }
      const user = Math.max(0, Math.round(performance.now() * 1000));
      return prevValue != null
        ? { user: user - prevUser, system: 0 - prevSystem }
        : { user, system: 0 };
    },
    resourceUsage: () => ({
      userCPUTime: Math.max(0, Math.round(performance.now() * 1000)),
      systemCPUTime: 0,
      maxRSS: 0,
      sharedMemorySize: 0,
      unsharedDataSize: 0,
      unsharedStackSize: 0,
      minorPageFault: 0,
      majorPageFault: 0,
      swappedOut: 0,
      fsRead: 0,
      fsWrite: 0,
      ipcSent: 0,
      ipcReceived: 0,
      signalsCount: 0,
      voluntaryContextSwitches: 0,
      involuntaryContextSwitches: 0,
    }),
    hrtime: Object.assign(
      (previous?: unknown): [number, number] => {
        const now = hrtimeNs();
        if (previous === undefined) return hrtimeTuple(now);
        if (!Array.isArray(previous))
          throw Object.assign(
            new TypeError(
              `The "time" argument must be an instance of Array. Received ${
                previous === null ? 'null' : typeof previous
              }`,
            ),
            { code: 'ERR_INVALID_ARG_TYPE' },
          );
        if (previous.length !== 2)
          throw Object.assign(
            new RangeError(
              `The value of "time" is out of range. It must be 2. Received ${previous.length}`,
            ),
            { code: 'ERR_OUT_OF_RANGE' },
          );
        const previousNs =
          BigInt(Math.trunc(Number(previous[0]))) * 1_000_000_000n +
          BigInt(Math.trunc(Number(previous[1])));
        return hrtimeTuple(now - previousNs);
      },
      { bigint: (): bigint => hrtimeNs() },
    ),
    umask: (mask?: unknown) => {
      if (mask !== undefined) {
        if (boot.thread) {
          throw Object.assign(
            new TypeError('Setting process.umask() is not supported in workers'),
            { code: 'ERR_WORKER_UNSUPPORTED_OPERATION' },
          );
        }
        throw fault('ENOSYS', 'Changing the virtual creation mask is unsupported');
      }
      // The canonical virtual filesystem applies creation modes without a mask.
      return 0;
    },
    // Single-owner unprivileged model: non-zero IDs match stat() and unprivileged
    // permission/chown semantics. Identity-changing syscalls are omitted.
    getuid: () => 1000,
    geteuid: () => 1000,
    getgid: () => 1000,
    getegid: () => 1000,
    getgroups: () => [1000],
    cwd: () => cwd,
    chdir: (value: unknown) => {
      if (typeof value !== 'string') throw invalidArgType('directory', 'of type string', value);
      if (value.length === 0) throw nodeError('ENOENT', 'chdir', cwd, '');
      if (value.includes('\0'))
        throw Object.assign(
          new TypeError("The argument 'directory' must be a string without null bytes"),
          { code: 'ERR_INVALID_ARG_VALUE' },
        );
      // Do not path.resolve: let the kernel follow intermediates and `..` in order.
      const joined = value.startsWith('/') ? value : cwd === '/' ? '/' + value : cwd + '/' + value;
      try {
        const stat = fs.statSync(joined);
        if (!record(stat) || typeof stat.isDirectory !== 'function' || !stat.isDirectory())
          throw nodeError('ENOTDIR', 'chdir', cwd, value);
        fs.accessSync(joined, 1);
        const resolved = fs.realpathSync(joined);
        if (typeof resolved !== 'string' || !resolved.startsWith('/'))
          throw fault('EPROTO', 'Invalid realpath');
        cwd = resolved;
      } catch (error) {
        if (
          record(error) &&
          typeof error.code === 'string' &&
          error.syscall !== 'chdir' &&
          Object.prototype.hasOwnProperty.call(ERRNO, error.code)
        )
          throw nodeError(error.code, 'chdir', cwd, value);
        throw error;
      }
    },
    // Node begins unset; guest assignment can subsequently supply a numeric status.
    exitCode: undefined as number | undefined,
    stdin: input.stream,
    stdout: outputStream('stdout'),
    stderr: outputStream('stderr'),
    nextTick: function nextTick(fn: (...args: unknown[]) => void): void {
      if (typeof fn !== 'function') throw invalidArgType('callback', 'of type function', fn);
      // Node drops ticks scheduled once `exit` has been emitted.
      if (process._exiting) return;
      // Node's tick is a TickObject resource, announced when it is scheduled.
      const invoke = asyncContext ? asyncContext.once(fn, 'TickObject') : fn;
      const dom = (process as { domain?: unknown }).domain != null ? captureDomain() : undefined;
      let args: unknown[] | undefined;
      if (arguments.length > 1) {
        args = new Array<unknown>(arguments.length - 1);
        for (let i = 1; i < arguments.length; i++) args[i - 1] = arguments[i];
      }
      if (nextTickBuffer !== null) {
        nextTickBuffer.push(() => {
          if (exitPosted) return;
          try {
            if (dom) dom.enter();
            if (args === undefined) invoke();
            else Reflect.apply(invoke, undefined, args);
            if (dom) dom.exit();
          } catch (error) {
            uncaught(error, 'uncaughtException');
          }
        });
        return;
      }
      nextTickQueue.push({ invoke, dom, args });
      if (!nextTickScheduled) {
        nextTickScheduled = true;
        hostQueueMicrotask(drainNextTicks);
      }
    } as (fn: (...args: unknown[]) => void, ...args: unknown[]) => void,
    // True from the moment `exit` is emitted, as in Node.
    _exiting: false,
    exit: (...args: [code?: number]): never => lifecycle.exit(args),
    setUncaughtExceptionCaptureCallback: (fn: unknown) =>
      lifecycle.setUncaughtExceptionCaptureCallback(fn),
    hasUncaughtExceptionCaptureCallback: () => lifecycle.hasUncaughtExceptionCaptureCallback(),
  });
  // The bundled stream implementation identifies stdio through its browser
  // process shim so pipe() leaves these process-owned outputs open at EOF.
  Object.assign(browserProcess, { stdout: process.stdout, stderr: process.stderr });
  // The same formatter as util.format, so console output describes values as
  // util.inspect does.
  const formatConsole = (...args: unknown[]) => formatWithOptions({}, ...args);
  const consoleOutput = (name: 'stdout' | 'stderr', text: string) => {
    try {
      output(name, text);
    } catch (error) {
      if (!record(error) || (error.code !== 'EPIPE' && error.code !== 'EBADF')) throw error;
    }
  };
  const consoleMethods = new GuestConsole(process.stdout, process.stderr);
  const unsupportedConsoleDiagnostic = () => {
    throw fault('ENOSYS', 'Console timers, counters and traces are not implemented');
  };
  const guestConsole = {
    assert: (condition?: unknown, ...args: unknown[]): void =>
      writeConsoleAssertion(condition, args, (...values) => guestConsole.warn(...values)),
    dir: consoleMethods.dir,
    time: unsupportedConsoleDiagnostic,
    timeEnd: unsupportedConsoleDiagnostic,
    timeLog: unsupportedConsoleDiagnostic,
    count: unsupportedConsoleDiagnostic,
    trace: unsupportedConsoleDiagnostic,
    Console: GuestConsole,
    log: (...args: unknown[]) => consoleOutput('stdout', formatConsole(...args) + '\n'),
    error: (...args: unknown[]) => consoleOutput('stderr', formatConsole(...args) + '\n'),
    warn: (...args: unknown[]) => consoleOutput('stderr', formatConsole(...args) + '\n'),
  };
  type CapturedDomain = { enter(): void; exit(): void };
  const captureDomain = (): CapturedDomain | undefined => {
    const dom: unknown = Reflect.get(process, 'domain');
    if (record(dom) && typeof dom.enter === 'function' && typeof dom.exit === 'function')
      return dom as unknown as CapturedDomain;
    return undefined;
  };
  interface NextTickEntry {
    invoke: (...args: unknown[]) => void;
    dom: CapturedDomain | undefined;
    args: unknown[] | undefined;
  }
  const nextTickQueue: NextTickEntry[] = [];
  let nextTickHead = 0;
  let nextTickScheduled = false;
  const drainNextTicks = () => {
    nextTickScheduled = false;
    while (nextTickHead < nextTickQueue.length && !exitPosted) {
      const entry = nextTickQueue[nextTickHead++]!;
      if (nextTickHead === nextTickQueue.length) {
        nextTickQueue.length = 0;
        nextTickHead = 0;
      }
      try {
        const cb = entry.invoke;
        if (entry.dom) entry.dom.enter();
        if (entry.args === undefined) cb();
        else Reflect.apply(cb, undefined, entry.args);
        if (entry.dom) entry.dom.exit();
      } catch (error) {
        if (nextTickHead < nextTickQueue.length && !nextTickScheduled && !exitPosted) {
          nextTickScheduled = true;
          hostQueueMicrotask(drainNextTicks);
        }
        uncaught(error, 'uncaughtException');
      }
    }
    if (nextTickHead >= nextTickQueue.length) {
      nextTickQueue.length = 0;
      nextTickHead = 0;
    }
  };
  let nextTickBuffer: Array<() => void> | null = null;
  let active = 0;
  let evaluating = true;
  let refImmediateCount = 0;
  let refTimerCount = 0;
  let hasOutstandingImmediates = false;
  let wakeParkedImmediates = () => {};
  let finishParkedImmediates = () => {};
  const timers = new Map<number, GuestTimeout>();
  const parkedUnrefTimers = new Map<number, GuestTimeout>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const isAlive = () =>
    active > 0 || refImmediateCount > 0 || hasOutstandingImmediates || refTimerCount > 0;
  const cancelIdleTimer = () => {
    if (idleTimer === undefined) return;
    hostClearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const flushParkedTimers = () => {
    if (lifecycle.finishing() || exitPosted) return;
    if (parkedUnrefTimers.size > 0) {
      const pending = Array.from(parkedUnrefTimers.values());
      parkedUnrefTimers.clear();
      for (const timer of pending) timer.resumeParked();
    }
    wakeParkedImmediates();
  };
  const dropParkedTimers = () => {
    finishParkedImmediates();
    for (const timer of parkedUnrefTimers.values()) timer.dropParked();
    parkedUnrefTimers.clear();
  };
  const idle = () => {
    if (exitPosted) return;
    if (isAlive()) {
      cancelIdleTimer();
      return;
    }
    if (idleTimer !== undefined) return;
    // Browser unhandled-rejection reporting is a queued task. Keep an armed
    // two-turn window intact so unreferenced timer churn cannot starve drain,
    // while starting a fresh two-turn window on every alive -> idle transition.
    idleTimer = hostSetTimeout(() => {
      if (exitPosted || isAlive()) {
        idleTimer = undefined;
        return;
      }
      idleTimer = hostSetTimeout(() => {
        idleTimer = undefined;
        if (!exitPosted) lifecycle.drain();
      }, 0);
    }, 0);
  };
  let aliveCheckQueued = false;
  const scheduleAliveCheck = () => {
    if (aliveCheckQueued) return;
    aliveCheckQueued = true;
    hostQueueMicrotask(() => {
      aliveCheckQueued = false;
      if (exitPosted) return;
      if (isAlive()) {
        cancelIdleTimer();
        lifecycle.worked();
        flushParkedTimers();
      }
    });
  };
  let sealAllowedImmediates = () => {};
  const retainHandle = () => {
    active++;
    scheduleAliveCheck();
  };
  const releaseHandle = () => {
    active--;
    idle();
  };
  const holdHandle = () => {
    retainHandle();
    return releaseHandle;
  };
  const diagnostic = (text: string) => {
    try {
      output('stderr', text);
    } catch {
      // Diagnostic output is best-effort.
    }
  };
  // Node sets each of these only when its flag is given; guests may assign them.
  const warningFlag = warningFlags(startup.argv);
  let cliEval = cliEvalFlags(startup.argv);
  const disabledWarnings = new Set(cliEval.disableWarnings);
  if (warningFlag.noDeprecation) Object.assign(process, { noDeprecation: true });
  if (warningFlag.throwDeprecation) Object.assign(process, { throwDeprecation: true });
  if (warningFlag.traceDeprecation) Object.assign(process, { traceDeprecation: true });
  if (warningFlag.traceWarnings) Object.assign(process, { traceProcessWarnings: true });
  // Installed before any other listener: the reporter is the first `warning` listener.
  const warnings = createWarnings({
    process,
    print: !warningFlag.noWarnings && process.env.NODE_NO_WARNINGS !== '1',
    disabledWarnings,
    diagnostic: (text: string) => {
      const se: unknown = Reflect.get(process, 'stderr');
      const wr: unknown = record(se) ? se.write : undefined;
      if (Reflect.get(process, '_exiting') === true || typeof wr !== 'function') {
        diagnostic(text);
        return;
      }
      const noop = () => {};
      try {
        if (record(se) && typeof se.once === 'function')
          Reflect.apply(se.once, se, ['error', noop]);
        Reflect.apply(wr, se, [
          text,
          (err?: unknown) => {
            if (err != null && record(se) && typeof se.once === 'function') {
              Reflect.apply(se.once, se, ['error', noop]);
              queueMicrotask(() => {
                if (typeof se.removeListener === 'function')
                  Reflect.apply(se.removeListener, se, ['error', noop]);
              });
            }
          },
        ]);
      } catch {
        // Best-effort per upstream writeOut via ignoreErrors console.error.
      } finally {
        if (record(se) && typeof se.removeListener === 'function') {
          try {
            Reflect.apply(se.removeListener, se, ['error', noop]);
          } catch {
            /* noop */
          }
        }
      }
    },
  });
  let pendingSelfSignals = 0;
  const defaultReallyExit = (code?: unknown): never =>
    terminate(
      code === undefined
        ? ((Reflect.get(process, 'exitCode') as number | undefined) ?? 0)
        : Number(code) | 0,
    );
  const processKillImpl = (targetPid: unknown, sigNum: unknown): number => {
    if (
      typeof targetPid !== 'number' ||
      !Number.isSafeInteger(targetPid) ||
      typeof sigNum !== 'number' ||
      !Number.isSafeInteger(sigNum) ||
      sigNum < 0 ||
      sigNum > 31
    )
      return -22;
    const isSelf = targetPid === boot.pid && !boot.thread;
    const needsSelfHold = isSelf && (sigNum === OS_SIGNALS.SIGINT || sigNum === OS_SIGNALS.SIGTERM);
    if (needsSelfHold) {
      retainHandle();
      pendingSelfSignals++;
    }
    let res: number;
    try {
      res = requestProcessKill(targetPid, sigNum, limits.syscall.callTimeoutMs);
    } catch (error) {
      if (needsSelfHold) {
        pendingSelfSignals--;
        releaseHandle();
      }
      throw error;
    }
    if (needsSelfHold && res < 0) {
      pendingSelfSignals--;
      releaseHandle();
    }
    if (isSelf && sigNum === OS_SIGNALS.SIGKILL && res === 0) {
      const parked = new Int32Array(new SharedArrayBuffer(4));
      for (;;) Atomics.wait(parked, 0, 0);
    }
    return res;
  };
  Object.assign(process, {
    emitWarning: warnings.emitWarning,
    finalization: createFinalization(process),
    release,
    config: buildConfig(),
    uptime: () => Math.max(0, (globalThis.performance.now() - processStartTime) / 1000),
    _rawDebug: (...args: unknown[]) => {
      diagnostic(`${formatConsole(...args)}\n`);
    },
    reallyExit: defaultReallyExit,
    _kill: processKillImpl,
    kill: (rawPid: unknown, rawSignal?: unknown): true => {
      const targetPid = parseKillPid(rawPid);
      const sigNum = parseKillSignal(rawSignal);
      const killFn: unknown = Reflect.get(process, '_kill');
      if (typeof killFn !== 'function') throw fault('ENOSYS', 'process._kill is unavailable');
      const result: unknown = Reflect.apply(killFn, process, [targetPid, sigNum]);
      if (typeof result === 'number' && result < 0) {
        const [code] = uvErrmapGet(result) ?? ['EINVAL'];
        throw Object.assign(new Error(`kill ${code}`), { errno: result, code, syscall: 'kill' });
      }
      return true;
    },
    // NODE_OPTIONS is read for this flag only (nodeOptionsRejectionMode).
    allowedNodeEnvironmentFlags: allowedFlags(['--unhandled-rejections']),
    _getActiveRequests: () => Array.from(activeRequests),
    getActiveResourcesInfo: () => {
      const info: string[] = [];
      const timerCount = timers.size + (firingTimeout && !firingTimeout._destroyed ? 1 : 0);
      for (let i = 0; i < timerCount; i++) info.push('Timeout');
      let immCount = pendingImmediates.length + parkedImmediates.length;
      if (activeBatch) immCount += batchRemaining(activeBatch);
      for (let i = sealedHead; i < sealedBatches.length; i++) {
        immCount += batchRemaining(sealedBatches[i]!);
      }
      for (let i = 0; i < immCount; i++) info.push('Immediate');
      for (let i = 0; i < activeRequests.size; i++) info.push('FSReqCallback');
      return info;
    },
    get sourceMapsEnabled() {
      return false;
    },
    setSourceMapsEnabled: (enabled: unknown) => {
      if (typeof enabled !== 'boolean') {
        throw nodeInvalidArgType('enabled', 'boolean', enabled);
      }
      // Accepted without rewriting stack traces so callers that gate on the
      // method's presence (such as Vite's module runner) can start;
      // sourceMapsEnabled stays false because no source-map pipeline is active.
    },
    // No Node internal binding or builtin module source is loaded in this runtime.
    moduleLoadList: [],
    // No `domain` module exists here, so no domain is ever active.
    domain: null,
    // Node's per_thread.js: the refable protocol symbol first, then ref()/unref().
    ref: (maybeRefable: unknown) => refable(maybeRefable, 'ref'),
    unref: (maybeRefable: unknown) => refable(maybeRefable, 'unref'),
    // Ends the process at once by SIGABRT (status 134): no `exit` listener runs.
    // No core file or native stack exists to write in a browser Worker.
    abort: boot.thread
      ? Object.assign(
          (): never => {
            throw Object.assign(new TypeError('process.abort() is not supported in workers'), {
              code: 'ERR_WORKER_UNSUPPORTED_OPERATION',
            });
          },
          { disabled: true },
        )
      : (): never => terminate(134, 'SIGABRT'),
    _fatalException: (error: unknown, fromPromise?: unknown) =>
      lifecycle.fatalException(error, fromPromise),
    loadEnvFile: (path: unknown = undefined) => {
      let target = '.env';
      if (path != null) {
        if (path instanceof URL) target = fileURLToPath(path);
        else if (typeof path === 'string') target = path;
        else if (Buffer.isBuffer(path)) target = String(path);
        else if (path instanceof Uint8Array) target = decoder.decode(path);
        else throw invalidArgType('path', 'of type string or an instance of Buffer or URL', path);
        if (target.includes('\0'))
          throw Object.assign(
            new TypeError(
              "The argument 'path' must be a string, Uint8Array, or URL without null bytes. " +
                `Received '${target.replace(/\0/g, '\\x00')}'`,
            ),
            { code: 'ERR_INVALID_ARG_VALUE' },
          );
      }
      if (!fs.readFileSync) throw fault('EPROTO', 'Missing filesystem read');
      let text: string;
      try {
        text = String(fs.readFileSync(target, 'utf8'));
      } catch (error) {
        // Node reports the failed open with its syscall and path, as fs does.
        if (record(error) && typeof error.code === 'string' && !('syscall' in error))
          Object.assign(error, { syscall: 'open', path: target });
        throw error;
      }
      const variables = parseEnv(text);
      // A variable the environment already has keeps its value.
      for (const [key, value] of variables)
        if (!Object.hasOwn(process.env, key)) process.env[key] = value;
    },
  });
  installIdentity(process, resolvedArgv0);
  if (boot.thread) {
    const workerUnsupportedMethod = (name: string) =>
      Object.assign(
        () => {
          throw Object.assign(new TypeError(`process.${name}() is not supported in workers`), {
            code: 'ERR_WORKER_UNSUPPORTED_OPERATION',
          });
        },
        { disabled: true },
      );
    const workerUnsupportedNames = [
      'chdir',
      'setuid',
      'seteuid',
      'setgid',
      'setegid',
      'setgroups',
      'initgroups',
    ];
    if (process.env.NODE_CHANNEL_FD) {
      workerUnsupportedNames.push('send', 'disconnect');
      for (const prop of ['channel', 'connected']) {
        Object.defineProperty(process, prop, {
          enumerable: true,
          configurable: true,
          get() {
            throw Object.assign(new TypeError(`process.${prop} is not supported in workers`), {
              code: 'ERR_WORKER_UNSUPPORTED_OPERATION',
            });
          },
        });
      }
    }
    for (const name of workerUnsupportedNames) {
      Object.defineProperty(process, name, {
        value: workerUnsupportedMethod(name),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    Object.defineProperty(process, 'execve', {
      value: () => {
        throw Object.assign(new TypeError('Calling process.execve is not supported in workers'), {
          code: 'ERR_WORKER_UNSUPPORTED_OPERATION',
        });
      },
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  const diagnosticReport = createReport({
    process,
    // The worker thread's logical id (or 0 on the main thread).
    threadId: logicalThreadId,
    writeFile: (target, text) => {
      if (!fs.writeFileSync) throw fault('EPROTO', 'Missing filesystem write');
      fs.writeFileSync(target, text);
    },
    write: (name, text) => (name === 'stderr' ? diagnostic(text) : output(name, text)),
  });
  // A getter, as in Node.
  Object.defineProperty(process, 'report', {
    enumerable: true,
    configurable: true,
    get: () => diagnosticReport,
  });
  let loopExitedAt = -1;
  let loopStartedAt = -1;
  let loopTurnCount = 0;
  let loopIdleTimeMs = 0;
  let lastTurnEndedAt: number | undefined;
  let processBootNowRef = 0;
  const markLoopWaitStart = () => {
    if (lastTurnEndedAt === undefined) lastTurnEndedAt = performance.now();
  };
  const beginEventLoopTurn = () => {
    const now = performance.now();
    if (lastTurnEndedAt !== undefined) {
      if (loopStartedAt < 0) loopStartedAt = Math.max(processBootNowRef, lastTurnEndedAt);
      const gap = now - lastTurnEndedAt;
      if (gap > 0) loopIdleTimeMs += gap;
      lastTurnEndedAt = undefined;
    } else if (loopStartedAt < 0) {
      loopStartedAt = Math.max(processBootNowRef, now);
    }
    loopTurnCount++;
  };
  const endEventLoopTurn = () => {
    lastTurnEndedAt = performance.now();
  };
  const lifecycle = createLifecycle({
    process,
    mode: () => rejectionMode,
    terminate,
    abort: () => terminate(134, 'SIGABRT'),
    abortOnUncaught: () =>
      hasExecArgvFlag(startup.argv, '--abort-on-uncaught-exception') ||
      hasExecArgvFlag(startup.argv, '--abort_on_uncaught_exception'),
    reallyExit: (code: number) => {
      const fn: unknown = Reflect.get(process, 'reallyExit');
      if (typeof fn === 'function' && fn !== defaultReallyExit) {
        return Reflect.apply(fn, process, [code]) as never;
      }
      return terminate(code);
    },
    report,
    diagnostic,
    unsettled: () => {
      diagnostic('Warning: Detected unsettled top-level await\n');
    },
    alive: isAlive,
    evaluating: () => evaluating,
    recheck: idle,
    wake: () => {
      flushParkedTimers();
      if (idleTimer !== undefined) {
        hostClearTimeout(idleTimer);
        idleTimer = undefined;
        if (!isAlive()) idle();
      }
    },
    loopExit: () => {
      loopExitedAt = performance.now();
    },
    finish: dropParkedTimers,
    // Two turns, like the drain check: rejection reporting is itself a queued task.
    later: (fn) => {
      hostSetTimeout(() => hostSetTimeout(fn, 0), 0);
    },
    microtask: hostQueueMicrotask,
    tick: (fn) => process.nextTick(fn),
    context: asyncContext?.lifecycle,
    isThread: Boolean(boot.thread),
  });
  let rejectionMode = startup.unhandledRejections ?? 'throw';
  uncaught = lifecycle.uncaught;
  if (!asyncContext) {
    Object.defineProperty(globalThis, 'queueMicrotask', {
      configurable: true,
      writable: true,
      enumerable: true,
      value: function queueMicrotask(callback: unknown): void {
        if (typeof callback !== 'function') {
          throw nodeInvalidArgType('callback', 'Function', callback);
        }
        hostQueueMicrotask(() => {
          try {
            Reflect.apply(callback, undefined, []);
          } catch (error) {
            uncaught(error, 'uncaughtException');
          }
        });
      },
    });
  }
  rejected = (reason, promise) => {
    lifecycle.rejected(reason, promise);
    // An `unhandledRejection` handler (or `throw`-mode fatal avoided by capture)
    // can queue nextTicks/microtasks producing further unhandled rejections with
    // no handle ref; restart the two-turn window so drain doesn't outrun them.
    if (idleTimer !== undefined && !exitPosted && !lifecycle.finishing()) {
      cancelIdleTimer();
      idle();
    }
  };
  rejectionHandled = (promise) => {
    lifecycle.handled(promise);
    if (idleTimer !== undefined && !exitPosted && !lifecycle.finishing()) {
      cancelIdleTimer();
      idle();
    }
  };
  installUncaughtOffer(lifecycle.offer);
  // Browser stream dependencies schedule through process/browser, whose cached
  // host timers bypass guest Timeout bookkeeping. Own each queued callback until
  // delivery so idle exit cannot discard stream completion or error callbacks.
  browserProcess.nextTick = (callback, ...args) => {
    // Node drops ticks scheduled once `exit` has been emitted.
    if (process._exiting) return;
    const invoke = asyncContext ? asyncContext.once(callback, 'TickObject') : callback;
    retainHandle();
    try {
      shimNextTick(() => {
        try {
          if (args.length > 0) {
            Reflect.apply(invoke, undefined, args);
          } else {
            invoke();
          }
        } finally {
          releaseHandle();
        }
      });
    } catch (error) {
      releaseHandle();
      throw error;
    }
  };
  const ipc =
    boot.ipcPort instanceof MessagePort
      ? attachIpc(
          process,
          boot.ipcPort,
          retainHandle,
          releaseHandle,
          true,
          boot.ipcSerialization ?? 'json',
          { emitted: () => emittedOutputs },
        )
      : undefined;
  if (ipc) getIpcSent = () => ipc.sentCount();
  getListenerCount = (sig) => process.listenerCount(sig);
  const disposeSymbol: symbol =
    typeof Symbol.dispose === 'symbol' ? Symbol.dispose : Symbol.for('Symbol.dispose');
  let warnedNegativeNumber = false;
  let warnedNotNumber = false;
  const coerceTimeoutDelay = (after: unknown): number => {
    // Follows `after *= 1` in node internal/timers: symbols/bigints throw.
    let coerced = after === undefined ? 1 : Number(after as number);
    if (typeof after === 'bigint') throw new TypeError('Cannot convert a BigInt value to a number');
    if (!(coerced >= 1 && coerced <= 2147483647)) {
      if (coerced > 2147483647) {
        warnings.emitWarning(
          `${coerced} does not fit into a 32-bit signed integer.\nTimeout duration was set to 1.`,
          'TimeoutOverflowWarning',
        );
      } else if (coerced < 0 && !warnedNegativeNumber) {
        warnedNegativeNumber = true;
        warnings.emitWarning(
          `${coerced} is a negative number.\nTimeout duration was set to 1.`,
          'TimeoutNegativeWarning',
        );
      } else if (Number.isNaN(coerced) && !warnedNotNumber) {
        warnedNotNumber = true;
        warnings.emitWarning(
          `${coerced} is not a number.\nTimeout duration was set to 1.`,
          'TimeoutNaNWarning',
        );
      }
      coerced = 1;
    }
    return coerced;
  };
  type TimerResource = {
    run(fn: (...args: unknown[]) => unknown, receiver: unknown, args: unknown[]): unknown;
    destroy(): void;
  };
  let nextTimeoutId = 1;
  let firingTimeout: GuestTimeout | undefined;
  // One handle type for timeouts and intervals, as in Node. A handle is in
  // `timers` exactly while a host timer is armed for it, which is what keeps the
  // process alive; an unreferenced timer whose host delay elapses during drain is
  // disarmed and parked in `parkedUnrefTimers` until referenced work wakes the
  // loop or natural exit commits. Internal `_idleTimeout`/`_repeat`/`_onTimeout`/
  // `_destroyed` fields are exposed since upstream code and tests poke at them.
  class GuestTimeout {
    #referenced = true;
    #countedRef = false;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #id = nextTimeoutId++;
    #domain: CapturedDomain | undefined = captureDomain();
    // Experimental async context: the handle is a resource, so the callback runs
    // in the context that created the timer on every repeat, and hooks see it.
    #resource: TimerResource | undefined;
    _idleTimeout: number;
    _idlePrev: unknown = null;
    _idleNext: unknown = null;
    _idleStart: number | null = null;
    _onTimeout: unknown;
    _timerArgs: unknown[] | undefined;
    _repeat: number | null;
    _destroyed = false;

    constructor(fn: (...args: unknown[]) => void, delay: number, args: unknown[], repeat: boolean) {
      this._idleTimeout = delay;
      this._onTimeout = fn;
      this._timerArgs = args.length > 0 ? args : undefined;
      this._repeat = repeat ? delay : null;
      this.#arm(delay);
    }

    #syncRefCount() {
      const want = this.#timer !== undefined && this.#referenced;
      if (want === this.#countedRef) return;
      this.#countedRef = want;
      refTimerCount += want ? 1 : -1;
    }

    #arm(delay: number) {
      this._destroyed = false;
      this.#resource ??= asyncContext?.resource('Timeout', this);
      this._idleStart = performance.now();
      const ms = Number.isFinite(delay) && delay >= 0 ? Math.min(2147483647, Math.trunc(delay)) : 0;
      this.#timer = hostSetTimeout(() => this.#fire(), ms);
      timers.set(this.#id, this);
      this.#syncRefCount();
      if (this.#referenced) scheduleAliveCheck();
    }

    #fire() {
      if (exitPosted || lifecycle.finishing()) {
        this.#disarm();
        this.#resource = undefined;
        return;
      }
      // Node runs no unreferenced timer once `beforeExit` has begun without
      // referenced work waking the loop; park it so ref() or later wakeup still
      // runs its callback instead of stranding a dead handle in `timers`.
      if (!this.#referenced && lifecycle.draining()) {
        this.#disarm();
        parkedUnrefTimers.set(this.#id, this);
        return;
      }
      const cb = this._onTimeout;
      if (typeof cb !== 'function') {
        this.#disarm();
        if (!this._destroyed) {
          this._destroyed = true;
          this._onTimeout = undefined;
          this._timerArgs = undefined;
          this.#domain = undefined;
          this.#release();
        }
        idle();
        return;
      }
      // A referenced timer that runs is loop work between two `beforeExit` events.
      if (this.#referenced) {
        sealAllowedImmediates();
        lifecycle.worked();
      }
      const started = this._repeat ? performance.now() : undefined;
      this.#disarm();
      asyncContext?.flushDestroys();
      const dom = this.#domain;
      const prevFiring = firingTimeout;
      firingTimeout = this;
      let threw = true;
      let thrownErr: unknown;
      beginEventLoopTurn();
      try {
        const args = Array.isArray(this._timerArgs) ? Array.from(this._timerArgs) : [];
        if (dom) dom.enter();
        if (this.#resource) this.#resource.run(cb as (...a: unknown[]) => unknown, this, args);
        else Reflect.apply(cb, this, args);
        if (dom) dom.exit();
        threw = false;
      } catch (error) {
        thrownErr = error;
      } finally {
        firingTimeout = prevFiring;
        endEventLoopTurn();
        // Node schedules the next run from the start of this one when `_repeat`
        // is set (including a timeout mutated into an interval) and `_idleTimeout`
        // has not been cleared to -1. A refresh() in the callback already armed.
        const rep = this._repeat;
        if (
          rep &&
          this._idleTimeout !== -1 &&
          this.#timer === undefined &&
          !parkedUnrefTimers.has(this.#id)
        ) {
          let rn = typeof rep === 'bigint' ? Number.NaN : Number(rep);
          if (!(rn >= 1 && rn <= 2147483647)) rn = 1;
          this._idleTimeout = rn;
          const elapsed = started !== undefined ? Math.max(0, performance.now() - started) : 0;
          this.#arm(Math.max(1, Math.trunc(rn) - elapsed));
        } else if (this.#timer === undefined && !parkedUnrefTimers.has(this.#id)) {
          if (this._destroyed) {
            this._onTimeout = undefined;
            this._timerArgs = undefined;
          } else {
            this._destroyed = true;
          }
          this.#domain = undefined;
          this.#release();
        }
      }
      if (threw) uncaught(thrownErr, 'uncaughtException');
      if (!exitPosted) idle();
    }

    #release() {
      this.#resource?.destroy();
      this.#resource = undefined;
    }

    #disarm() {
      if (this.#timer === undefined) return;
      hostClearTimeout(this.#timer);
      this.#timer = undefined;
      timers.delete(this.#id);
      this.#syncRefCount();
    }

    resumeParked() {
      if (this._destroyed || this.#timer !== undefined) return;
      this.#arm(0);
    }

    dropParked() {
      this.#resource = undefined;
    }

    ref() {
      if (!(#id in this)) return this;
      if (!this.#referenced) {
        this.#referenced = true;
        if (!this._destroyed) {
          if (parkedUnrefTimers.delete(this.#id)) {
            this.#arm(0);
          } else if (this.#timer !== undefined) {
            this.#syncRefCount();
            scheduleAliveCheck();
          }
        }
      }
      return this;
    }

    unref() {
      if (!(#id in this)) return this;
      if (this.#referenced) {
        this.#referenced = false;
        this.#syncRefCount();
        if (!this._destroyed) idle();
      }
      return this;
    }

    hasRef() {
      if (!(#id in this)) return false;
      return this.#referenced;
    }

    /** Restarts `_idleTimeout` without allocating a handle; cleared `_idleTimeout === -1` is ignored. */
    refresh() {
      if (!(#id in this)) return this;
      const msecs = this._idleTimeout;
      if (typeof msecs !== 'number' || !Number.isFinite(msecs) || msecs < 0) return this;
      if (this._destroyed && typeof this._onTimeout !== 'function') return this;
      if (this._destroyed) this.#domain = captureDomain();
      parkedUnrefTimers.delete(this.#id);
      this.#disarm();
      this.#arm(Math.max(1, msecs));
      return this;
    }

    close() {
      guestClearTimeout(this);
      return this;
    }

    [Symbol.toPrimitive]() {
      if (!(#id in this)) return undefined as unknown as number;
      return this.#id;
    }

    cancel() {
      if (!(#id in this)) return;
      const wasEnrolled = this.#timer !== undefined || parkedUnrefTimers.has(this.#id);
      parkedUnrefTimers.delete(this.#id);
      this.#domain = undefined;
      this.#release();
      const hadTimer = this.#timer !== undefined;
      if (hadTimer) this.#disarm();
      if (this._destroyed) {
        this._onTimeout = undefined;
        this._timerArgs = undefined;
        if (hadTimer) idle();
        return;
      }
      this._onTimeout = null;
      this._destroyed = true;
      if (wasEnrolled) {
        this._onTimeout = undefined;
        this._timerArgs = undefined;
      }
      this._idleTimeout = -1;
      if (hadTimer) idle();
    }

    static getId(t: GuestTimeout): number {
      return t.#id;
    }
  }
  Object.defineProperty(GuestTimeout, 'name', { configurable: true, value: 'Timeout' });
  Object.defineProperty(GuestTimeout.prototype, disposeSymbol, {
    configurable: true,
    writable: true,
    value(this: unknown) {
      guestClearTimeout(this);
    },
  });
  const guestSetTimeout = (
    fn: (...args: unknown[]) => void,
    delay?: unknown,
    ...args: unknown[]
  ) => {
    if (typeof fn !== 'function') throw invalidArgType('callback', 'of type function', fn);
    return new GuestTimeout(fn, coerceTimeoutDelay(delay), args, false);
  };
  const guestClearTimeout = (timer: unknown) => {
    if (timer instanceof GuestTimeout) {
      if (timer._onTimeout) timer.cancel();
      return;
    }
    if (record(timer) && timer._onTimeout) {
      timer._onTimeout = undefined;
      timer._timerArgs = undefined;
      timer._destroyed = true;
      timer._idleTimeout = -1;
      return;
    }
    if (typeof timer === 'number' || typeof timer === 'string') {
      const id = Number(timer);
      const found =
        timers.get(id) ??
        parkedUnrefTimers.get(id) ??
        (firingTimeout && GuestTimeout.getId(firingTimeout) === id ? firingTimeout : undefined);
      if (found?._onTimeout) found.cancel();
    }
  };
  const guestSetInterval = (
    fn: (...args: unknown[]) => void,
    delay?: unknown,
    ...args: unknown[]
  ) => {
    if (typeof fn !== 'function') throw invalidArgType('callback', 'of type function', fn);
    return new GuestTimeout(fn, coerceTimeoutDelay(delay), args, true);
  };

  type ImmBatch = { items: GuestImmediate[]; head: number; allowed: boolean };
  const batchRemaining = (b: ImmBatch): number => b.items.length - b.head;
  let pendingImmediates: GuestImmediate[] = [];
  const parkedImmediates: GuestImmediate[] = [];
  const sealedBatches: ImmBatch[] = [];
  let sealedHead = 0;
  let activeBatch: ImmBatch | null = null;
  // Use a lazy captured MessageChannel for setImmediate macrotask turns so chained
  // immediates avoid Chromium's 4 ms nested setTimeout(0) clamp while keeping
  // microtask interleaving between turns.
  let immChannel: MessageChannel | null = null;
  let immPendingKicks = 0;
  let immPosted = false;
  let immFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  const ensureImmChannel = (): MessageChannel | null => {
    if (immChannel !== null) return immChannel;
    if (typeof NativeMessageChannel !== 'function') return null;
    const ch = new NativeMessageChannel();
    ch.port1.onmessage = () => {
      immPosted = false;
      dispatchImmKick();
    };
    immChannel = ch;
    return ch;
  };
  const scheduleImmDelivery = () => {
    if (immPosted || immPendingKicks <= 0 || exitPosted || lifecycle.finishing()) return;
    const ch = ensureImmChannel();
    if (ch) {
      immPosted = true;
      ch.port2.postMessage(undefined);
    } else {
      immPosted = true;
      immFallbackTimer = hostSetTimeout(() => {
        immFallbackTimer = undefined;
        immPosted = false;
        dispatchImmKick();
      }, 0);
    }
  };
  const dropKick = () => {
    if (immPendingKicks > 0) immPendingKicks--;
  };
  const closeImmChannel = () => {
    immPendingKicks = 0;
    immPosted = false;
    if (immFallbackTimer !== undefined) {
      hostClearTimeout(immFallbackTimer);
      immFallbackTimer = undefined;
    }
    if (immChannel) {
      immChannel.port1.onmessage = null;
      immChannel.port1.close();
      immChannel.port2.close();
      immChannel = null;
    }
  };
  const syncOutstanding = () => {
    if (activeBatch !== null && batchRemaining(activeBatch) > 0) {
      hasOutstandingImmediates = true;
      return;
    }
    for (let i = sealedHead; i < sealedBatches.length; i++) {
      if (batchRemaining(sealedBatches[i]!) > 0) {
        hasOutstandingImmediates = true;
        return;
      }
    }
    hasOutstandingImmediates = false;
  };
  sealAllowedImmediates = () => {
    if (pendingImmediates.length === 0) return;
    sealedBatches.push({
      items: pendingImmediates,
      head: 0,
      allowed: true,
    });
    pendingImmediates = [];
    hasOutstandingImmediates = true;
  };
  const ensureBatch = (): ImmBatch | null => {
    if (activeBatch && batchRemaining(activeBatch) > 0) return activeBatch;
    activeBatch = null;
    while (sealedHead < sealedBatches.length && batchRemaining(sealedBatches[sealedHead]!) === 0) {
      sealedHead++;
    }
    if (sealedHead < sealedBatches.length) {
      activeBatch = sealedBatches[sealedHead++]!;
      if (sealedHead === sealedBatches.length) {
        sealedBatches.length = 0;
        sealedHead = 0;
      }
      hasOutstandingImmediates = true;
      return activeBatch;
    }
    if (sealedBatches.length > 0) {
      sealedBatches.length = 0;
      sealedHead = 0;
    }
    hasOutstandingImmediates = false;
    if (pendingImmediates.length === 0) return null;
    const allowed = isAlive();
    const items = pendingImmediates;
    pendingImmediates = [];
    if (!allowed) {
      for (const im of items) parkedImmediates.push(im);
      immPendingKicks = 0;
      idle();
      return null;
    }
    activeBatch = { items, head: 0, allowed: true };
    hasOutstandingImmediates = true;
    return activeBatch;
  };
  const runBufferedTicks = (buf: Array<() => void>) => {
    const prev = nextTickBuffer;
    nextTickBuffer = buf;
    try {
      for (let i = 0; i < buf.length && !exitPosted; i++) buf[i]!();
    } finally {
      buf.length = 0;
      nextTickBuffer = prev;
    }
  };
  const runOneImmediate = (batch: ImmBatch): boolean => {
    const imm = batch.items[batch.head++]!;
    if (batch.head >= batch.items.length) {
      batch.items.length = 0;
      batch.head = 0;
      activeBatch = null;
      syncOutstanding();
    }
    if (imm.hasRef()) lifecycle.worked();
    asyncContext?.flushDestroys();
    return GuestImmediate.run(imm);
  };
  const onImmTick = () => {
    if (exitPosted || lifecycle.finishing()) {
      hasOutstandingImmediates = false;
      closeImmChannel();
      return;
    }
    const batch = ensureBatch();
    if (!batch) return;
    // Immediates each run in their own turn for microtask interleaving, but if a
    // callback throws node resumes outstanding-queue processing and defers queued
    // ticks until the next successful outstanding callback completes (or batch end).
    const tickBuf: Array<() => void> = [];
    const prevBuf = nextTickBuffer;
    nextTickBuffer = tickBuf;
    beginEventLoopTurn();
    try {
      let ok = runOneImmediate(batch);
      while (!ok && !exitPosted && activeBatch === batch && batchRemaining(batch) > 0) {
        dropKick();
        ok = runOneImmediate(batch);
      }
      if (!exitPosted) runBufferedTicks(tickBuf);
    } finally {
      tickBuf.length = 0;
      nextTickBuffer = prevBuf;
      endEventLoopTurn();
    }
    if (!exitPosted) {
      cancelIdleTimer();
      idle();
    }
  };
  const dispatchImmKick = () => {
    if (immPendingKicks <= 0) return;
    immPendingKicks--;
    onImmTick();
    scheduleImmDelivery();
  };
  const addKick = () => {
    immPendingKicks++;
    scheduleImmDelivery();
  };
  wakeParkedImmediates = () => {
    if (parkedImmediates.length === 0) return;
    const woke = parkedImmediates.splice(0, parkedImmediates.length);
    // Woken parked immediates were enqueued before any newly pending unbatched ones.
    if (pendingImmediates.length === 0) {
      pendingImmediates = woke;
    } else {
      for (let i = 0; i < pendingImmediates.length; i++) woke.push(pendingImmediates[i]!);
      pendingImmediates = woke;
    }
    immPendingKicks += woke.length;
    scheduleImmDelivery();
  };
  finishParkedImmediates = () => {
    closeImmChannel();
    for (const im of pendingImmediates) GuestImmediate.drop(im);
    pendingImmediates.length = 0;
    for (const im of parkedImmediates) GuestImmediate.drop(im);
    parkedImmediates.length = 0;
    if (activeBatch) {
      for (let i = activeBatch.head; i < activeBatch.items.length; i++) {
        GuestImmediate.drop(activeBatch.items[i]!);
      }
      activeBatch.items.length = 0;
      activeBatch.head = 0;
      activeBatch = null;
    }
    for (let b = sealedHead; b < sealedBatches.length; b++) {
      const batch = sealedBatches[b]!;
      for (let i = batch.head; i < batch.items.length; i++) {
        GuestImmediate.drop(batch.items[i]!);
      }
      batch.items.length = 0;
      batch.head = 0;
    }
    sealedBatches.length = 0;
    sealedHead = 0;
    hasOutstandingImmediates = false;
    refImmediateCount = 0;
  };
  const removeFrom = (arr: GuestImmediate[], im: GuestImmediate, from = 0): boolean => {
    const idx = arr.indexOf(im, from);
    if (idx === -1) return false;
    arr.splice(idx, 1);
    return true;
  };
  const removeFromBatch = (batch: ImmBatch, im: GuestImmediate): boolean => {
    const idx = batch.items.indexOf(im, batch.head);
    if (idx === -1) return false;
    if (idx === batch.head) {
      batch.head++;
      if (batch.head >= batch.items.length) {
        batch.items.length = 0;
        batch.head = 0;
      }
    } else {
      batch.items.splice(idx, 1);
    }
    return true;
  };

  class GuestImmediate {
    #refed: boolean | null = true;
    #domain: CapturedDomain | undefined = captureDomain();
    #resource: TimerResource | undefined = asyncContext?.resource('Immediate', this);
    _idleNext: unknown = null;
    _idlePrev: unknown = null;
    _onImmediate: unknown;
    _argv: unknown[] | undefined;
    _destroyed = false;

    constructor(fn: (...args: unknown[]) => void, args: unknown[]) {
      this._onImmediate = fn;
      this._argv = args.length > 0 ? args : undefined;
      refImmediateCount++;
      pendingImmediates.push(this);
      addKick();
      scheduleAliveCheck();
    }

    ref() {
      if (!(#refed in this)) return this;
      if (this.#refed === false) {
        this.#refed = true;
        refImmediateCount++;
        wakeParkedImmediates();
        scheduleAliveCheck();
      }
      return this;
    }

    unref() {
      if (!(#refed in this)) return this;
      if (this.#refed === true) {
        this.#refed = false;
        refImmediateCount--;
        idle();
      }
      return this;
    }

    hasRef() {
      if (!(#refed in this)) return false;
      return this.#refed === true;
    }

    #release() {
      this.#resource?.destroy();
      this.#resource = undefined;
    }

    cancel() {
      if (!(#refed in this) || this._destroyed || this.#refed === null) return;
      this._destroyed = true;
      const wasRef = this.#refed === true;
      if (wasRef) refImmediateCount--;
      this.#refed = null;
      this.#domain = undefined;
      this.#release();
      this._onImmediate = undefined;
      this._argv = undefined;
      if (removeFrom(pendingImmediates, this)) dropKick();
      else if (activeBatch && removeFromBatch(activeBatch, this)) {
        dropKick();
        if (batchRemaining(activeBatch) === 0) activeBatch = null;
        syncOutstanding();
      } else {
        let removedSealed = false;
        for (let i = sealedHead; i < sealedBatches.length; i++) {
          if (removeFromBatch(sealedBatches[i]!, this)) {
            removedSealed = true;
            break;
          }
        }
        if (removedSealed) {
          dropKick();
          syncOutstanding();
        } else {
          removeFrom(parkedImmediates, this);
        }
      }
      if (wasRef || !hasOutstandingImmediates) idle();
    }

    static run(im: GuestImmediate): boolean {
      const cb = im._onImmediate;
      const args = Array.isArray(im._argv) ? Array.from(im._argv) : [];
      const dom = im.#domain;
      im._destroyed = true;
      if (im.#refed === true) refImmediateCount--;
      im.#refed = null;
      let threw = true;
      let thrownErr: unknown;
      try {
        if (typeof cb === 'function') {
          if (dom) dom.enter();
          if (im.#resource) im.#resource.run(cb as (...a: unknown[]) => unknown, im, args);
          else Reflect.apply(cb, im, args);
          if (dom) dom.exit();
        }
        threw = false;
      } catch (error) {
        thrownErr = error;
      } finally {
        im._onImmediate = undefined;
        im._argv = undefined;
        im.#domain = undefined;
        im.#release();
      }
      if (threw) {
        uncaught(thrownErr, 'uncaughtException');
        return false;
      }
      return true;
    }

    static drop(im: GuestImmediate) {
      im.#resource = undefined;
      im.#domain = undefined;
      im.#refed = null;
    }
  }
  Object.defineProperty(GuestImmediate, 'name', { configurable: true, value: 'Immediate' });
  Object.defineProperty(GuestImmediate.prototype, disposeSymbol, {
    configurable: true,
    writable: true,
    value(this: unknown) {
      guestClearImmediate(this);
    },
  });
  const guestSetImmediate = (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
    if (typeof fn !== 'function') throw invalidArgType('callback', 'of type function', fn);
    return new GuestImmediate(fn, args);
  };
  const guestClearImmediate = (immediate: unknown) => {
    if (immediate instanceof GuestImmediate) {
      if (immediate._onImmediate && !immediate._destroyed) immediate.cancel();
      return;
    }
    if (record(immediate) && immediate._onImmediate && !immediate._destroyed) {
      immediate._destroyed = true;
      immediate._onImmediate = undefined;
      immediate._argv = undefined;
    }
  };
  const guestClearInterval = (timer: unknown) => guestClearTimeout(timer);
  Object.defineProperty(guestSetTimeout, 'name', { configurable: true, value: 'setTimeout' });
  Object.defineProperty(guestClearTimeout, 'name', { configurable: true, value: 'clearTimeout' });
  Object.defineProperty(guestSetInterval, 'name', { configurable: true, value: 'setInterval' });
  Object.defineProperty(guestClearInterval, 'name', { configurable: true, value: 'clearInterval' });
  Object.defineProperty(guestSetImmediate, 'name', { configurable: true, value: 'setImmediate' });
  Object.defineProperty(guestClearImmediate, 'name', {
    configurable: true,
    value: 'clearImmediate',
  });
  const guestTimers = {
    setTimeout: guestSetTimeout,
    clearTimeout: guestClearTimeout,
    setImmediate: guestSetImmediate,
    clearImmediate: guestClearImmediate,
    setInterval: guestSetInterval,
    // Node's clearInterval and clearTimeout accept each other's handles.
    clearInterval: guestClearInterval,
  };
  const timersBuiltins = createTimersBuiltins({
    guestTimers,
    guestSetTimeout,
    guestClearTimeout,
    kCustomPromisifiedSymbol,
  });
  if (asyncContext) {
    // A throwing hook is fatal in Node: its stack is printed and the process exits 1.
    asyncContext.setFatal((error) => {
      diagnostic((error instanceof Error ? error.stack : String(error)) + '\n');
      // No guest frame may run again, not even a catch block around the code
      // that created the resource. The host terminates this Worker on exit.
      terminate(1);
    });
  }
  const GuestEventEmitter = createEventsBuiltin({
    nextTick: (callback, ...args) => process.nextTick(callback, ...args),
    setTimeout: guestSetTimeout,
    createEventEmitterAsyncResource: asyncContext
      ? (base) => asyncContext.createEventEmitterAsyncResource(base)
      : undefined,
  });
  // Experimental mode lowers async functions to ordinary ones, so the engine no
  // longer classifies them. A function the compiler lowered is recognizable from
  // its source, read through the saved built-in: its whole body is one call to
  // the compiler's helper, after the guard against `new` that the runtime gives
  // lowered `function` forms. It must also carry the async prototype the
  // runtime's marking gave it, so a package's own down-levelled function with
  // the same shape stays an ordinary function, as in Node.
  if (asyncContext)
    setLoweredFunctionKind((value) => {
      const helper =
        /^(?:[^{=]*\{\s*(?:if \(new\.target\) __contextEval_\w+\.x\(new\.target\);\s*)?return\s+|[^{=]*=>\s*)(__async(?:Generator)?)\d*\((?:this|null),/.exec(
          Reflect.apply(savedFunctionToString, value, []) as string,
        )?.[1];
      if (helper === undefined) return undefined;
      const generator = helper === '__asyncGenerator';
      const marked = generator ? asyncGeneratorFunctionPrototype : asyncFunctionPrototype;
      if (savedGetPrototypeOf(value) !== marked) return undefined;
      return generator ? 'AsyncGeneratorFunction' : 'AsyncFunction';
    });
  setGuestProcess(process);
  installNullProtoCtorTracking();
  if (!Object.prototype.hasOwnProperty.call(process, Symbol.toStringTag)) {
    Object.defineProperty(process, Symbol.toStringTag, {
      value: 'process',
      writable: true,
      enumerable: false,
      configurable: false,
    });
  }
  const gtDesc = Object.getOwnPropertyDescriptor(globalThis, Symbol.toStringTag);
  if (!gtDesc || gtDesc.configurable) {
    Object.defineProperty(globalThis, Symbol.toStringTag, {
      value: 'global',
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
  const parentTimeOrigin =
    bootThreadRec &&
    typeof bootThreadRec.timeOrigin === 'number' &&
    Number.isFinite(bootThreadRec.timeOrigin) &&
    bootThreadRec.timeOrigin > 0
      ? bootThreadRec.timeOrigin
      : undefined;
  if (parentTimeOrigin !== undefined) {
    const perfObj = globalThis.performance;
    const nativeTimeOrigin = perfObj.timeOrigin;
    const perfProto = Object.getPrototypeOf(perfObj) as Record<string, unknown> | null;
    const nativeNowFn =
      typeof perfProto?.now === 'function'
        ? (perfProto.now as (this: Performance) => number)
        : perfObj.now.bind(perfObj);
    const originDelta = nativeTimeOrigin - parentTimeOrigin;
    Object.defineProperties(perfObj, {
      timeOrigin: {
        enumerable: true,
        configurable: true,
        get: () => parentTimeOrigin,
      },
      now: {
        enumerable: true,
        configurable: true,
        writable: true,
        value: function now(this: Performance) {
          return Reflect.apply(nativeNowFn, perfObj, []) + originDelta;
        },
      },
    });
  }
  const processBootNow = globalThis.performance.now();
  processBootNowRef = processBootNow;
  if (boot.thread) loopStartedAt = processBootNow;
  const httpAgentMode = boot.httpAgentMode;
  const httpOmitHeaders = boot.httpOmitHeaders;
  validateHttpHeaderPolicy(httpOmitHeaders);
  const getInspectorBuiltins = memoizeOnce(() => createInspector(Boolean(boot.thread)));
  // WebCrypto operations settle off-thread, and pending guest promises alone do not
  // keep a process alive, so installSubtleCryptoKeyCapture replaces all twelve
  // SubtleCrypto.prototype methods once per Worker to hold process retention until
  // settlement, materialize synthetic KeyObject#toCryptoKey keys, and capture key
  // material for KeyObject.from across importKey, generateKey, deriveKey, and unwrapKey.
  installSubtleCryptoKeyCapture(holdHandle);
  // Native Blob and body reads settle off-thread too; see native-read-retention.ts.
  retainNativeReads(holdHandle, `ibl:${processScope}:`);
  let webZlib: ReturnType<typeof createZlibBuiltin> | undefined;
  const webCompression = createWebCompressionStreams({
    retain: holdHandle,
    getZlib: () => {
      webZlib ??= createZlibBuiltin({
        retain: holdHandle,
        setImmediate: (callback) => guestTimers.setImmediate(callback),
      });
      return webZlib;
    },
  });
  const streamBuiltins = createStreamBuiltins(asyncContext?.capture, webCompression);
  const getNetBuiltin = memoizeOnce(() =>
    createNetBuiltin({
      sys,
      process,
      retain: retainHandle,
      release: releaseHandle,
      events: GuestEventEmitter,
      stream: streamBuiltins.stream,
      setTimeout: guestSetTimeout,
      clearTimeout: guestClearTimeout,
      setImmediate: guestTimers.setImmediate,
    }),
  );
  const getTlsBuiltin = memoizeOnce(() => createTlsBuiltin({ net: getNetBuiltin() }));
  const getHttpBuiltins = memoizeOnce(() =>
    createHttpBuiltins({
      sys,
      retain: retainHandle,
      release: releaseHandle,
      httpAgentMode,
      httpOmitHeaders,
      responseBytes: limits.http.responseBytes,
      process,
      events: GuestEventEmitter,
      stream: streamBuiltins.stream,
      net: getNetBuiltin(),
      tls: getTlsBuiltin(),
      setTimeout: guestSetTimeout,
      clearTimeout: guestClearTimeout,
      setImmediate: guestTimers.setImmediate,
      clearImmediate: guestTimers.clearImmediate,
      setInterval: guestSetInterval,
      clearInterval: guestTimers.clearInterval,
    }),
  );
  let pendingThreadMessages: Array<Record<string, unknown>> = earlyThreadMessages.splice(0);
  self.onmessage = null;
  self.addEventListener('message', (event: MessageEvent<unknown>) => {
    fsVersion++;
    const message = event.data;
    if (record(message) && message.type === 'thread-message' && message.version === VERSION) {
      if (evaluating) pendingThreadMessages.push(message);
      else threads.handleThreadMessage(message);
      return;
    }
    if (record(message) && message.type === 'terminal-resize' && message.version === VERSION) {
      if (!terminal) return;
      try {
        const size = terminalDimensions(message.dimensions);
        for (const output of [process.stdout, process.stderr]) {
          if (!output.isTTY) continue;
          if (output.columns === size.columns && output.rows === size.rows) continue;
          output.columns = size.columns;
          output.rows = size.rows;
          output.emit('resize');
        }
        terminal = size;
      } catch (error) {
        uncaught(error, 'uncaughtException');
      }
      return;
    }
    if (
      record(message) &&
      message.type === 'signal' &&
      message.version === VERSION &&
      (message.signal === 'SIGTERM' || message.signal === 'SIGINT') &&
      // A terminal interrupt carries a positive id to acknowledge; a parent's
      // ChildProcess#kill('SIGINT') carries none and expects no acknowledgement.
      (message.id === undefined ||
        (message.signal === 'SIGINT' &&
          typeof message.id === 'number' &&
          Number.isSafeInteger(message.id) &&
          message.id > 0))
    ) {
      if (message.signal === 'SIGTERM') handledSigterm++;
      else handledSigint++;
      if (message.id === undefined && pendingSelfSignals > 0) {
        pendingSelfSignals--;
        releaseHandle();
      }
      if (process.listenerCount(message.signal) > 0) {
        try {
          process.emit(message.signal, message.signal, message.signal === 'SIGINT' ? 2 : 15);
        } catch (error) {
          if (message.id !== undefined)
            hostPostMessage({ type: 'signal-ack', version: VERSION, id: message.id });
          uncaught(error, 'uncaughtException');
          return;
        }
        if (message.id !== undefined)
          hostPostMessage({ type: 'signal-ack', version: VERSION, id: message.id });
      } else {
        postExit(message.signal === 'SIGINT' ? 130 : 143, message.signal);
        hostClose();
      }
      return;
    }
    if (record(message) && (message.type === 'http' || message.type === 'upgrade')) {
      const mPort = event.ports[0] instanceof MessagePort ? event.ports[0] : undefined;
      const failBad = () => {
        if (!mPort) return;
        try {
          if (message.type === 'http')
            mPort.postMessage({
              version: VERSION,
              type: 'abort',
              error: { name: 'Error', message: 'Invalid http message', code: 'EPROTO' },
            });
          else mPort.postMessage({ version: VERSION, type: 'error' });
        } catch {
          // Closed below.
        }
        mPort.close();
      };
      if (
        message.version !== VERSION ||
        !mPort ||
        typeof message.id !== 'number' ||
        typeof message.port !== 'number' ||
        typeof message.url !== 'string' ||
        typeof message.method !== 'string' ||
        !record(message.headers) ||
        Array.isArray(message.headers) ||
        !(message.body instanceof Uint8Array)
      ) {
        failBad();
        return;
      }
      const headers: Record<string, string> = Object.create(null);
      for (const [key, value] of Object.entries(message.headers)) {
        const lower = key.toLowerCase();
        if (typeof value !== 'string' || lower === '__proto__' || Object.hasOwn(headers, lower)) {
          failBad();
          return;
        }
        headers[lower] = value;
      }
      const request = {
        id: message.id,
        port: message.port,
        url: message.url,
        method: message.method,
        headers,
        body: message.body,
      };
      if (message.type === 'upgrade') {
        getHttpBuiltins().http.upgrade(request, mPort);
        return;
      }
      // A streamed preview exchange: the body, if any, follows on the port.
      if (
        message.bodyLength !== null &&
        (typeof message.bodyLength !== 'number' ||
          !Number.isSafeInteger(message.bodyLength) ||
          message.bodyLength < 0)
      ) {
        failBad();
        return;
      }
      getHttpBuiltins().http.dispatch({ ...request, bodyLength: message.bodyLength }, mPort);
    }
  });
  const fsBuiltins = createFsBuiltins({
    fs,
    wrapDomainCallback: (cb: (...args: unknown[]) => void) => {
      const dom = (process as { domain?: unknown }).domain != null ? captureDomain() : undefined;
      if (!dom) return cb;
      return function domainFsCallback(this: unknown, ...args: unknown[]) {
        try {
          dom.enter();
          Reflect.apply(cb, this, args);
          dom.exit();
        } catch (error) {
          uncaught(error, 'uncaughtException');
        }
      };
    },
    sys,
    port: boot.port,
    cwd: () => cwd,
    retain: retainHandle,
    release: releaseHandle,
    worked: () => lifecycle.worked(),
    capture: asyncContext?.capture,
    process,
    events: GuestEventEmitter,
    stream: streamBuiltins.stream,
    setTimeout: guestSetTimeout,
    clearTimeout: guestClearTimeout,
    setInterval: guestSetInterval,
    clearInterval: guestTimers.clearInterval,
    setImmediate: guestTimers.setImmediate,
  });
  const threads = createWorkerThreadsBuiltin({
    defaults: () => ({
      cwd,
      env: process.env,
      pid: process.pid,
      execArgv: stripTestRunnerFlag(Array.isArray(process.execArgv) ? process.execArgv : []),
    }),
    retain: retainHandle,
    release: releaseHandle,
    output: emitOutput,
    scope: processScope,
    tidSab: threadIdSab,
    installGlobals: true,
    emitWorker: (worker) => {
      process.emit('worker', worker);
    },
    emitWarning: (msg, type, code) => {
      warnings.emitWarning(msg, type, code);
    },
    emitWorkerMessage: (value, sourceTid) => {
      process.emit('workerMessage', value, sourceTid);
    },
    hasWorkerMessageListeners: () => process.listenerCount('workerMessage') > 0,
    isVmContext: (obj) => (vmIsContext ? vmIsContext(obj) : false),
    context:
      bootThreadRec && bootThreadRec.port instanceof MessagePort && typeof boot.pid === 'number'
        ? {
            port: bootThreadRec.port,
            data: bootThreadRec.data,
            id: logicalThreadId,
            ...(typeof bootThreadRec.parentTid === 'number'
              ? { parentTid: bootThreadRec.parentTid }
              : {}),
            scope: processScope,
            tidSab: threadIdSab,
            ...(typeof bootThreadRec.name === 'string' ? { name: bootThreadRec.name } : {}),
            ...(Array.isArray(bootThreadRec.threadPorts)
              ? {
                  threadPorts: bootThreadRec.threadPorts.filter(
                    (item): item is MessagePort => item instanceof MessagePort,
                  ),
                }
              : {}),
            ...(bootThreadRec.portStates !== undefined
              ? { portStates: bootThreadRec.portStates }
              : {}),
            ...(bootThreadRec.environmentData !== undefined
              ? { environmentData: bootThreadRec.environmentData }
              : {}),
            ...(bootThreadRec.resourceLimits !== undefined
              ? { resourceLimits: bootThreadRec.resourceLimits }
              : {}),
          }
        : undefined,
    process,
    events: GuestEventEmitter,
    stream: streamBuiltins.stream,
    fs: fsBuiltins.fs,
    setTimeout: guestSetTimeout,
    clearTimeout: guestClearTimeout,
    setImmediate: guestTimers.setImmediate,
  });
  if (bootThreadRec) getThreadSent = threads.sentCount;
  const consoleBuiltin = createConsoleBuiltin({ guestConsole, process });
  const childProcessBuiltin = (() => {
    const cp = createChildProcessBuiltin({
      defaults: () => ({
        cwd,
        env: process.env,
        execArgv: Array.isArray(process.execArgv)
          ? stripTestRunnerFlag(process.execArgv)
          : process.execArgv,
      }),
      retain: retainHandle,
      release: releaseHandle,
      emitOutput,
      outputPipes,
      sys,
      fs,
      onPrepareSync: (prepare) => {
        prepareSyncChild = prepare;
      },
      emitWarning: warnings.emitWarning,
    });
    const wrapSync = <T extends (...args: never[]) => unknown>(fn: T): T => {
      const wrapped = function (this: unknown, ...args: Parameters<T>) {
        try {
          return Reflect.apply(fn, this, args);
        } finally {
          fsVersion++;
        }
      };
      Object.defineProperty(wrapped, 'name', { value: fn.name, configurable: true });
      Object.defineProperty(wrapped, 'length', { value: fn.length, configurable: true });
      return wrapped as unknown as T;
    };
    return {
      ...cp,
      spawnSync: wrapSync(cp.spawnSync),
      execSync: wrapSync(cp.execSync),
      execFileSync: wrapSync(cp.execFileSync),
    };
  })();
  const asyncHooksBuiltin = asyncContext?.hooks ?? {
    AsyncLocalStorage,
    AsyncResource,
    createHook: () => {
      throw fault(
        'ENOSYS',
        "Engine async hooks are unsupported; boot with asyncContext: 'experimental' to enable it",
      );
    },
  };
  const getAssertBuiltins = memoizeOnce(() => createAssertBuiltins());
  const getPathBuiltins = memoizeOnce(() => createPathBuiltins(process));
  const getUtilBuiltins = memoizeOnce(() => createUtilBuiltins(process));
  const getReadlineBuiltins = memoizeOnce(() =>
    createReadlineBuiltins({
      process,
      setTimeout: guestSetTimeout,
      clearTimeout: guestClearTimeout,
    }),
  );
  const getOsBuiltin = memoizeOnce(() => createOsBuiltin({ process, advisoryFreeMemory }));
  const getCryptoBuiltin = memoizeOnce(() =>
    createCryptoBuiltin({
      retain: holdHandle,
      setImmediate: (callback) => guestTimers.setImmediate(callback),
      schedule: (callback) => {
        hostSetTimeout(callback, 0);
      },
      process,
      stream: streamBuiltins.stream,
    }),
  );
  const getTtyBuiltin = memoizeOnce(() =>
    createTtyBuiltin({ process, getTerminal: () => terminal }),
  );
  const getDnsBuiltins = memoizeOnce(() => createDnsBuiltins(getNetBuiltin().isIP));
  const getUrlBuiltin = memoizeOnce(() => {
    const mod = require('internal/nodelib/url') as Record<string, unknown>;
    return {
      ...mod,
      URL: globalThis.URL,
      URLPattern: Reflect.get(globalThis, 'URLPattern'),
      URLSearchParams: globalThis.URLSearchParams,
    };
  });
  const builtins = {
    child_process: childProcessBuiltin,
  };
  const createLoaderBuiltins = (): Record<string, unknown> => {
    const target: Record<string, unknown> = {
      'timers/promises': timersBuiltins['timers/promises'],
      fs: fsBuiltins.fs,
      'fs/promises': fsBuiltins['fs/promises'],
      events: GuestEventEmitter,
      timers: timersBuiltins.timers,
      async_hooks: asyncHooksBuiltin,
      ...streamBuiltins,
      process,
      child_process: childProcessBuiltin,
      worker_threads: threads.module,
      console: consoleBuiltin,
    };
    defineLazyProperties(target, {
      assert: () => getAssertBuiltins().assert,
      'assert/strict': () => getAssertBuiltins()['assert/strict'],
      constants: () =>
        createConstantsBuiltin({
          osConstants: getOsBuiltin().constants,
          fsConstants: fsBuiltins.constants,
          cryptoConstants: getCryptoBuiltin().constants,
        }),
      v8: () =>
        createV8Builtin({
          advisoryHeapLimit: boot.advisoryHeapLimit,
          callTimeoutMs: limits.syscall.callTimeoutMs,
          process,
          stream: streamBuiltins.stream,
          fs: fsBuiltins.fs,
          cwd: () => cwd,
        }),
      path: () => getPathBuiltins().path,
      'path/posix': () => getPathBuiltins()['path/posix'],
      'path/win32': () => getPathBuiltins()['path/win32'],
      buffer: () =>
        createBufferBuiltin({
          process,
          retain: holdHandle,
        }),
      util: () => getUtilBuiltins().util,
      'util/types': () => getUtilBuiltins()['util/types'],
      diagnostics_channel: () => createDiagnosticsChannelBuiltin(process),
      inspector: () => getInspectorBuiltins().inspector,
      'inspector/promises': () => getInspectorBuiltins().promises,
      readline: () => getReadlineBuiltins().readline,
      'readline/promises': () => getReadlineBuiltins()['readline/promises'],
      os: getOsBuiltin,
      http: () => getHttpBuiltins().http.module,
      https: () => getHttpBuiltins().https,
      url: getUrlBuiltin,
      querystring: () => createQuerystringBuiltin(),
      string_decoder: () => createStringDecoderBuiltin(),
      crypto: getCryptoBuiltin,
      zlib: () => {
        // Node's zlib captures buffer.kMaxLength when zlib is first loaded.
        const buf = target.buffer;
        const maxLength =
          record(buf) && typeof buf.kMaxLength === 'number' ? buf.kMaxLength : undefined;
        return createZlibBuiltin({
          retain: holdHandle,
          setImmediate: (callback) => guestTimers.setImmediate(callback),
          maxLength,
          process,
        });
      },
      tty: getTtyBuiltin,
      tls: getTlsBuiltin,
      http2: () => createHttp2Builtin(),
      net: getNetBuiltin,
      dns: () => getDnsBuiltins().dns,
      'dns/promises': () => getDnsBuiltins()['dns/promises'],
    });
    return target;
  };
  try {
    if (cwd !== '/') {
      try {
        const st = fs.statSync(cwd);
        if (record(st) && typeof st.isDirectory === 'function' && st.isDirectory()) {
          const rp = fs.realpathSync(cwd);
          if (typeof rp === 'string' && rp.startsWith('/')) cwd = rp;
        } else {
          cwd = path.resolve('/', cwd);
        }
      } catch {
        // Defer missing-cwd failure to entry resolution to preserve prior -e/spawn behavior.
        cwd = path.resolve('/', cwd);
      }
    }
    const runPosixEntry = async (
      name: PosixBuiltinName,
      args: readonly string[],
    ): Promise<number> =>
      await runPosixBuiltin(name, args, {
        cwd,
        env: process.env,
        fs,
        stdin: input.stream,
        writeStdout: (chunk) => {
          output('stdout', chunk);
        },
        writeStderr: (chunk) => {
          output('stderr', chunk);
        },
        setTimeout: (callback, ms) => guestSetTimeout(callback, ms),
        spawn: (cmd, cmdArgs, cmdEnv) =>
          new Promise<number>((resolve) => {
            const child = builtins.child_process.spawn(cmd, cmdArgs, {
              cwd,
              env: cmdEnv,
              stdio: 'inherit',
            });
            child.once('error', (error: Error) => {
              try {
                output('stderr', `env: ${error.message}\n`);
              } catch {
                // Ignore broken stderr pipe.
              }
              resolve(127);
            });
            child.once('close', (code: number | null, signal: string | null) => {
              resolve(code ?? (signal ? 128 : 1));
            });
          }),
      });
    if (boot.command === 'posix') {
      const builtinName = boot.argv[0];
      if (!builtinName || !isPosixBuiltinName(builtinName)) {
        throw fault('ENOSYS', `Unsupported POSIX command: ${String(builtinName)}`);
      }
      process.exitCode = await runPosixEntry(builtinName, boot.argv.slice(1));
      evaluating = false;
      idle();
      return;
    }
    if (boot.command === 'sh' && boot.argv.length === 1 && boot.argv[0] === '-i') {
      if (!process.stdin.isTTY || !process.stderr.isTTY)
        throw fault('ENOTTY', 'Interactive shell requires terminal input and stderr');
      // Prompt Ctrl-C is handled by readline. During command startup/completion
      // the interactive shell survives SIGINT; its foreground tree owns the job.
      process.on('SIGINT', () => {});
      process.exitCode = await runInteractiveShell(
        process.stdin,
        process.stderr,
        typeof process.env.PS1 === 'string' ? process.env.PS1 : '$ ',
        (source) =>
          runShell(
            parseShell(['-c', source]),
            cwd,
            process.env,
            fs,
            builtins.child_process.spawn,
            (text) => output('stderr', text),
            (text) => output('stdout', text),
          ),
        diagnostic,
        () => hostPostMessage({ type: 'terminal-prompt', version: VERSION }),
      );
      evaluating = false;
      idle();
      return;
    }
    const drainStdinSource = (maxBytes: number, tooLargeMessage: string) =>
      new Promise<string>((resolve, reject) => {
        const stream = input.stream;
        const chunks: Uint8Array[] = [];
        let total = 0;
        const finish = (err?: unknown) => {
          stream.removeListener('data', onData);
          stream.removeListener('end', onEnd);
          stream.removeListener('close', onClose);
          stream.removeListener('error', onError);
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve(Buffer.concat(chunks, total).toString('utf8'));
        };
        const onData = (chunk: unknown) => {
          const bytes =
            chunk instanceof Uint8Array
              ? chunk
              : typeof chunk === 'string'
                ? Buffer.from(chunk, 'utf8')
                : Buffer.from(String(chunk), 'utf8');
          total += bytes.byteLength;
          if (total > maxBytes) {
            finish(fault('E2BIG', tooLargeMessage));
            return;
          }
          chunks.push(bytes);
        };
        const onEnd = () => finish();
        const onClose = () => finish();
        const onError = (err: unknown) => finish(err);
        if (stream.readableEnded || stream.destroyed) {
          finish();
          return;
        }
        stream.on('data', onData);
        stream.on('end', onEnd);
        stream.on('close', onClose);
        stream.on('error', onError);
        stream.resume();
      });

    const executeShellLine = async (
      shellArgs: string[],
    ): Promise<{ nodeArgv?: string[]; status?: number }> => {
      const program = parseShell(shellArgs);
      const singleExpanded =
        program.length === 1 && !program[0]?.redirects.length
          ? expandShellWords(program[0]!, process.env)
          : undefined;
      const singleBuiltin = singleExpanded ? runShellBuiltin(singleExpanded) : undefined;
      if (singleBuiltin) {
        if (singleBuiltin.stdout) output('stdout', singleBuiltin.stdout);
        return { status: singleBuiltin.status };
      }
      if (program.length > 1 || program[0]?.redirects.length) {
        return {
          status: await runShell(
            program,
            cwd,
            process.env,
            fs,
            builtins.child_process.spawn,
            (text) => output('stderr', text),
            (text) => output('stdout', text),
          ),
        };
      }
      if (program[0]) {
        const singleTarget = shellTarget(program[0], cwd, process.env, fs, singleExpanded);
        if (singleTarget.kind === 'posix') {
          return { status: await runPosixEntry(singleTarget.name, singleTarget.argv) };
        }
        return { nodeArgv: singleTarget.argv };
      }
      return { status: 0 };
    };

    let shellNodeArgv: string[] | undefined;
    if (boot.command === 'sh') {
      if (boot.argv.length === 0) {
        const script = await drainStdinSource(
          limits.child.shellScriptBytes,
          'Shell script exceeds 64 KiB',
        );
        const lines = script
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !line.startsWith('#'));
        if (lines.length === 0) {
          process.exitCode = 0;
          evaluating = false;
          idle();
          return;
        }
        let lastStatus = 0;
        for (let index = 0; index < lines.length; index++) {
          const res = await executeShellLine(['-c', lines[index]!]);
          if (res.nodeArgv !== undefined) {
            if (index === lines.length - 1) {
              shellNodeArgv = res.nodeArgv;
              break;
            }
            const proc = await new Promise<{ status: number }>((resolve, reject) => {
              const child = builtins.child_process.spawn('/bin/node', res.nodeArgv!, {
                cwd,
                env: { ...process.env },
                stdio: 'inherit',
              });
              child.on('error', reject);
              child.on('close', (code: number | null) => resolve({ status: code ?? 1 }));
            });
            lastStatus = proc.status;
          } else {
            lastStatus = res.status ?? 0;
          }
        }
        if (shellNodeArgv === undefined) {
          process.exitCode = lastStatus;
          evaluating = false;
          idle();
          return;
        }
      } else {
        const res = await executeShellLine(boot.argv);
        if (res.nodeArgv === undefined) {
          process.exitCode = res.status ?? 0;
          evaluating = false;
          idle();
          return;
        }
        shellNodeArgv = res.nodeArgv;
      }
    }
    let argv = shellNodeArgv ?? initialNodeArgv;
    if (boot.command === 'sh' && argv[0]?.startsWith('-')) {
      const split = splitNodeCliArgv(argv);
      try {
        startup = parseExecArgv([...startup.argv, ...split.execArgv]);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        diagnostic(`/bin/node: ${msg}\n`);
        postExit(9);
        hostClose();
        return;
      }
      argv = split.argv;
      process.execArgv = [...startup.argv];
      cliEval = cliEvalFlags(startup.argv);
      disabledWarnings.clear();
      for (const item of cliEval.disableWarnings) disabledWarnings.add(item);
      const refreshed = warningFlags(startup.argv);
      if (refreshed.noDeprecation) Object.assign(process, { noDeprecation: true });
      if (refreshed.throwDeprecation) Object.assign(process, { throwDeprecation: true });
      if (refreshed.traceDeprecation) Object.assign(process, { traceDeprecation: true });
      if (refreshed.traceWarnings) Object.assign(process, { traceProcessWarnings: true });
      if (refreshed.noWarnings || process.env.NODE_NO_WARNINGS === '1') {
        process.removeAllListeners('warning');
      }
    }
    const testRunnerMode = !boot.thread && hasExecArgvFlag(startup.argv, '--test');
    const interactiveReplMode =
      boot.command === 'node' && !boot.thread && !testRunnerMode && cliEval.interactive;
    if (interactiveReplMode && cliEval.inputType !== undefined) {
      diagnostic('Cannot specify --input-type for REPL\n');
      postExit(9);
      hostClose();
      return;
    }
    let rawEvalSource = testRunnerMode
      ? '// child_process\n'
      : record(boot.thread)
        ? typeof boot.thread.evalSource === 'string'
          ? boot.thread.evalSource
          : undefined
        : cliEval.source;
    if (
      boot.command === 'node' &&
      !boot.thread &&
      !testRunnerMode &&
      !interactiveReplMode &&
      rawEvalSource === undefined &&
      (argv.length === 0 || argv[0] === '-')
    ) {
      rawEvalSource = await drainStdinSource(
        limits.modules.sourceBytes,
        'Stdin script exceeds source size limit',
      );
    }
    const entry = argv[0];
    if (
      !testRunnerMode &&
      !interactiveReplMode &&
      rawEvalSource === undefined &&
      typeof entry !== 'string'
    )
      throw fault('EINVAL', 'Missing process entry');
    if (boot.command === 'sh') process.argv = ['/bin/node', ...argv];
    // Node validates NODE_OPTIONS even when a command-line flag takes precedence.
    const environment = nodeOptionsRejectionMode(process.env.NODE_OPTIONS);
    if (environment.problem) {
      diagnostic(`/bin/node: ${environment.problem}\n`);
      postExit(9);
      hostClose();
      return;
    }
    rejectionMode = startup.unhandledRejections ?? environment.mode ?? rejectionMode;
    let evalSource = rawEvalSource;
    let evalIsEsm = false;
    if (evalSource !== undefined && !testRunnerMode) {
      if (bootThreadRec?.dataUrl === true) {
        evalIsEsm = true;
      } else if (cliEval.inputType === 'module') {
        evalIsEsm = true;
      } else if (cliEval.inputType === 'commonjs') {
        evalIsEsm = false;
      } else if (cliEval.inputType === 'module-typescript') {
        evalIsEsm = true;
        if (cliEval.stripTypes) evalSource = stripTypeScriptTypes(evalSource, { mode: 'strip' });
      } else if (cliEval.inputType === 'commonjs-typescript') {
        evalIsEsm = false;
        if (cliEval.stripTypes) evalSource = stripTypeScriptTypes(evalSource, { mode: 'strip' });
      } else {
        if (cliEval.stripTypes) {
          try {
            evalSource = stripTypeScriptTypes(evalSource, { mode: 'strip' });
          } catch {
            // Let loader/engine surface syntax diagnostics verbatim.
          }
        }
        evalIsEsm = detectModuleSyntax(evalSource, '[eval1]');
      }
    }
    const evalPrint = !bootThreadRec && !testRunnerMode && cliEval.print;
    const resolvedEntry = testRunnerMode
      ? path.resolve(cwd, '[test-runner].cjs')
      : evalSource !== undefined
        ? path.resolve(cwd, evalIsEsm ? '[eval1]' : bootThreadRec ? '[worker eval]' : '[eval]')
        : interactiveReplMode && typeof entry !== 'string'
          ? path.resolve(cwd, '[repl]')
          : path.resolve(cwd, entry);
    const wasmEntry =
      evalSource === undefined && !interactiveReplMode && isWasmBinary(fs, resolvedEntry);
    const syncHelperReady = !wasmEntry
      ? prepareSyncChild?.(resolvedEntry, startup.preloads, cwd, evalSource)
      : undefined;
    if (wasmEntry) {
      if (!fs.readFileSync) throw fault('EPROTO', 'Missing filesystem read');
      const rawBytes = fs.readFileSync(resolvedEntry);
      const wasmBytes =
        rawBytes instanceof Uint8Array
          ? Uint8Array.from(rawBytes)
          : Uint8Array.from(Buffer.from(String(rawBytes)));
      const wasiEnv: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) wasiEnv[key] = String(value);
      }
      const WASI = createWasiClass({
        fs,
        sys,
        cwd: () => cwd,
        hrtimeNs,
        exit: (code) => terminate(code),
        getFsEpoch: readFsEpoch,
      });
      const wasi = new WASI({
        version: 'preview1',
        args: argv,
        env: wasiEnv,
        preopens: { '/': '/', '.': cwd },
        stdin: 0,
        stdout: 1,
        stderr: 2,
        returnOnExit: true,
      });
      resetBlock(immediateBlockState);
      allowImmediateSignalExit = true;
      onBlocked(false);
      const wasmModule = new WebAssembly.Module(wasmBytes);
      const wasmInstance = new WebAssembly.Instance(wasmModule, wasi.getImportObject());
      try {
        process.exitCode = wasi.start(wasmInstance);
        onBlocked(false);
      } finally {
        allowImmediateSignalExit = false;
        resetBlock(immediateBlockState);
      }
      evaluating = false;
      ipc?.ready();
      threads.ready();
      idle();
      return;
    }
    const [compileContext] = await Promise.all([
      asyncContext
        ? createContextCompiler(asyncContext.modules, boot.contextCompilerWasmURL)
        : undefined,
      syncHelperReady,
    ]);
    asyncContext?.install();
    // Install perf_hooks eagerly so timerify/eventLoopUtilization/nodeTiming and
    // Node's global PerformanceObserver are present before entry/preloads run,
    // even when node:perf_hooks is never imported.
    const perfHooksBuiltin = createPerfHooksBuiltin({
      setImmediate: (callback) => guestTimers.setImmediate(callback),
      clearImmediate: (timer) => guestTimers.clearImmediate(timer),
      hrtimeNs,
      setTimeout: guestSetTimeout,
      clearTimeout: guestClearTimeout,
      setInterval: guestSetInterval,
      clearInterval: guestTimers.clearInterval,
      process,
      getLoopExit: () => loopExitedAt,
      getLoopStart: () => loopStartedAt,
      getIdleTime: () => loopIdleTimeMs,
      getUvMetricsInfo: () => ({
        loopCount: loopTurnCount,
        events: loopTurnCount,
        eventsWaiting: 0,
      }),
      bootNow: processBootNow,
    });
    Object.defineProperties(globalThis, {
      PerformanceObserver: {
        value: perfHooksBuiltin.PerformanceObserver,
        writable: true,
        enumerable: false,
        configurable: true,
      },
      PerformanceObserverEntryList: {
        value: perfHooksBuiltin.PerformanceObserverEntryList,
        writable: true,
        enumerable: false,
        configurable: true,
      },
    });
    threads.installGlobalChannels();
    let sqliteBuiltin: ReturnType<typeof createSqliteBuiltin> | undefined;
    const loaderBuiltins: Record<string, unknown> = Object.defineProperty(
      Object.assign(createLoaderBuiltins(), { perf_hooks: perfHooksBuiltin }),
      'sqlite',
      {
        enumerable: true,
        configurable: true,
        get: () => {
          if (!sqliteBuiltin) {
            warnings.emitWarning(
              'SQLite is an experimental feature and might change at any time',
              'ExperimentalWarning',
            );
            sqliteBuiltin = createSqliteBuiltin({ fs: fsBuiltins.fs, cwd: () => cwd });
          }
          return sqliteBuiltin;
        },
      },
    );
    Object.defineProperty(loaderBuiltins, 'wasi', {
      enumerable: true,
      configurable: true,
      get: createWasiBuiltin({
        fs,
        sys,
        cwd: () => cwd,
        hrtimeNs,
        exit: (code) => process.exit(code),
        getFsEpoch: readFsEpoch,
        process,
      }),
    });
    const loaderFs: typeof fs =
      evalSource !== undefined
        ? {
            ...fs,
            statSync: ((target: unknown, ...rest: unknown[]) =>
              target === resolvedEntry
                ? { isFile: () => true, isDirectory: () => false }
                : Reflect.apply(fs.statSync, fs, [target, ...rest])) as typeof fs.statSync,
            existsSync: ((target: unknown) =>
              target === resolvedEntry
                ? true
                : fs.existsSync(
                    target as Parameters<typeof fs.existsSync>[0],
                  )) as typeof fs.existsSync,
            realpathSync: ((target: unknown, ...rest: unknown[]) =>
              target === resolvedEntry
                ? resolvedEntry
                : Reflect.apply(fs.realpathSync, fs, [target, ...rest])) as typeof fs.realpathSync,
            readFileSync: ((target: unknown, opts?: unknown) => {
              if (target === resolvedEntry) {
                const enc =
                  typeof opts === 'string'
                    ? opts
                    : record(opts) && typeof opts.encoding === 'string'
                      ? opts.encoding
                      : undefined;
                return enc ? evalSource : Buffer.from(evalSource, 'utf8');
              }
              return Reflect.apply(
                fs.readFileSync,
                fs,
                opts === undefined ? [target] : [target, opts],
              );
            }) as typeof fs.readFileSync,
          }
        : fs;
    const originalBuiltinDescs = new Map<string, PropertyDescriptor>();
    const readOriginalBuiltin = (bare: string): unknown => {
      const desc = originalBuiltinDescs.get(bare);
      if (!desc) return Object.hasOwn(loaderBuiltins, bare) ? loaderBuiltins[bare] : undefined;
      return typeof desc.get === 'function'
        ? Reflect.apply(desc.get, loaderBuiltins, [])
        : desc.value;
    };
    const loader = createLoader(
      loaderFs,
      loaderBuiltins,
      {
        // Node dependencies must not attach browser-worker message handlers to our transport.
        WorkerGlobalScope: undefined,
        Buffer: getGuestBuffer(),
        CompressionStream: webCompression.CompressionStream,
        DecompressionStream: webCompression.DecompressionStream,
        process,
        console: consoleBuiltin,
        ...guestTimers,
      },
      {
        compileContext,
        moduleContext: asyncContext?.modules,
        base: boot.moduleBase,
        cwd: () => cwd,
        getFsVersion: readFsEpoch ?? (() => fsVersion),
        onFsQuery: (active) => {
          loaderFsDepth += active ? 1 : -1;
        },
        getOriginalBuiltin: readOriginalBuiltin,
        ...(fsEpochView
          ? {}
          : {
              scheduleCacheReset: (reset: () => void) => {
                // Microtask invalidation runs before any port.onmessage or timer callback.
                hostQueueMicrotask(reset);
              },
            }),
        retain: holdHandle,
        // Publication has no deadline: the host answers every request, published or
        // failed, when its event loop turns, and a host page busy in synchronous code
        // only delays the import, as a busy disk delays a native one.
        publish: (modules) =>
          new Promise<void>((resolve, reject) => {
            const channel = new NativeMessageChannel();
            channel.port1.onmessage = (event: MessageEvent<unknown>) => {
              channel.port1.close();
              try {
                unwrap(event.data);
                resolve();
              } catch (error) {
                reject(error);
              }
            };
            try {
              hostPostMessage({ type: 'publish-modules', version: VERSION, modules }, [
                channel.port2,
              ]);
            } catch (error) {
              channel.port1.close();
              reject(error);
            }
          }),
        unpublish: (paths) => {
          try {
            hostPostMessage({ type: 'unpublish-modules', version: VERSION, paths });
          } catch {
            // Best-effort wrapper cleanup.
          }
        },
      },
      startup,
    );
    // process.md "process.getBuiltinModule(id)": the builtin `id` names, always the
    // builtin even if require.cache was changed, or undefined for a non-builtin. A
    // Node builtin this runtime lacks fails as require('node:<id>') does (ENOSYS).
    Object.assign(process, {
      getBuiltinModule: (id: unknown) => {
        if (typeof id !== 'string') throw invalidArgType('id', 'of type string', id);
        if (!isBuiltin(id)) return undefined;
        const bare = id.startsWith('node:') ? id.slice(5) : id;
        if (!originalBuiltinDescs.has(bare) && !Object.hasOwn(loaderBuiltins, bare)) {
          throw fault('ENOSYS', `Unsupported builtin node:${bare}`);
        }
        return readOriginalBuiltin(bare);
      },
    });
    registerExtraLibBuiltins(loaderBuiltins, {
      process,
      fs: fsBuiltins.fs,
      cwd: () => cwd,
      setTimeout: guestSetTimeout,
      clearTimeout: guestClearTimeout,
      markDomainLoaded: (stack, clearFn) => lifecycle.markDomainLoaded(stack, clearFn),
      setDomainCapture: (fn) => lifecycle.setDomainUncaughtExceptionCapture(fn),
      setImmediate: guestTimers.setImmediate,
      retain: retainHandle,
      release: releaseHandle,
      get util() {
        return getUtilBuiltins().util;
      },
      events: GuestEventEmitter,
      get readline() {
        return getReadlineBuiltins().readline;
      },
      stream: streamBuiltins.stream,
      get tty() {
        return getTtyBuiltin();
      },
      console: consoleBuiltin,
      asyncHooks: asyncHooksBuiltin,
      get vm() {
        return loaderBuiltins.vm;
      },
      module: loaderBuiltins.module,
    });
    const testRunnerHandle = registerTestRunnerBuiltins(loaderBuiltins, {
      process,
      fs: fsBuiltins.fs,
      cwd: () => cwd,
      setTimeout: guestSetTimeout,
      clearTimeout: guestClearTimeout,
      setInterval: guestSetInterval,
      clearInterval: guestTimers.clearInterval,
      setImmediate: guestTimers.setImmediate,
      clearImmediate: guestTimers.clearImmediate,
      hrtimeNs,
      retain: retainHandle,
      release: releaseHandle,
      loadModule: (id: string, parent?: string) => {
        if (id.startsWith('node:') && isBuiltin(id)) {
          const bare = id.slice(5);
          if (Object.hasOwn(loaderBuiltins, bare)) return loaderBuiltins[bare];
        }
        return loader.load(id, parent);
      },
      importModule: (specifier: string, parent = '/entry.mjs') => loader.import(parent, specifier),
      moduleMocks: loader.moduleMocks,
      events: GuestEventEmitter,
      stream: streamBuiltins.stream,
      get util() {
        return getUtilBuiltins().util;
      },
      asyncHooks: asyncHooksBuiltin,
      isEvaluating: () => evaluating,
      entryFile: evalSource === undefined ? resolvedEntry : undefined,
      exit: (code: number) => process.exit(code),
    });
    for (const key of Object.getOwnPropertyNames(loaderBuiltins)) {
      const desc = Object.getOwnPropertyDescriptor(loaderBuiltins, key);
      if (desc) originalBuiltinDescs.set(key, desc);
    }
    vmIsContext = (obj) => {
      const vm = loaderBuiltins.vm;
      if (!record(vm) || typeof vm.isContext !== 'function') return false;
      try {
        return Boolean(Reflect.apply(vm.isContext, vm, [obj]));
      } catch {
        return false;
      }
    };
    // In Node, `self` and `onmessage` are assignable globals (used by WASI
    // worker shims such as napi-rs/emnapi). Shadow both as plain writable
    // properties so guest code neither hits WorkerGlobalScope's getter-only
    // `self` nor attaches to the host Worker's internal `message` channel.
    try {
      Object.defineProperty(globalThis, 'self', {
        value: globalThis,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    } catch {
      // Keep host descriptor if an engine marks self non-configurable.
    }
    try {
      Object.defineProperty(globalThis, 'onmessage', {
        value: undefined,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    } catch {
      // Keep host descriptor if an engine marks onmessage non-configurable.
    }
    if (boot.thread) hostPostMessage({ type: 'thread-online', version: VERSION });
    let failure: { error: unknown } | undefined;
    let cjsFailed = false;
    try {
      // A CommonJS entry's throw is raised in the turn it happens; returning
      // from `uncaught` means a listener took it and the process goes on.
      if (!interactiveReplMode || evalSource !== undefined || typeof entry === 'string') {
        await loader.run(
          resolvedEntry,
          cwd,
          (error) => {
            cjsFailed = true;
            uncaught(error, 'uncaughtException');
          },
          evalSource !== undefined
            ? {
                isEval: true,
                forceEsm: evalIsEsm,
                ...(evalPrint
                  ? {
                      evalPrint: true,
                      onEvalPrint: (value: unknown) => {
                        const util = getUtilBuiltins().util;
                        const inspectFn = util?.inspect;
                        const text =
                          typeof value === 'string'
                            ? value
                            : typeof inspectFn === 'function'
                              ? String(inspectFn(value, { colors: terminalFds[1] === true }))
                              : String(value);
                        output('stdout', `${text}\n`);
                      },
                    }
                  : {}),
              }
            : undefined,
        );
      }
      if (interactiveReplMode) {
        Object.defineProperty(globalThis, 'console', {
          value: consoleBuiltin,
          writable: true,
          enumerable: false,
          configurable: true,
        });
        const replMod = loaderBuiltins.repl;
        const startFn = record(replMod) ? replMod.start : undefined;
        if (typeof startFn === 'function') {
          output(
            'stdout',
            `Welcome to Node.js ${String(process.version)}.\nType ".help" for more information.\n`,
          );
          Reflect.apply(startFn, replMod, [
            {
              prompt: '> ',
              input: process.stdin,
              output: process.stdout,
              terminal: terminalFds[0] === true && terminalFds[1] === true,
              useGlobal: true,
              ignoreUndefined: false,
            },
          ]);
        }
      }
      if (testRunnerMode && !cjsFailed) {
        const modBuiltin = loaderBuiltins.module;
        if (typeof modBuiltin === 'function' || record(modBuiltin)) {
          const cache = Reflect.get(modBuiltin, '_cache');
          if (record(cache)) Reflect.deleteProperty(cache, resolvedEntry);
        }
        testRunnerHandle.runCli(argv);
      }
    } catch (error) {
      failure = { error };
    }
    // A failed entry has settled, so it is not an unsettled top-level await.
    evaluating = false;
    markLoopWaitStart();
    // Node reports a failed ESM entry as a rejection.
    if (failure) uncaught(failure.error, 'unhandledRejection');
    try {
      ipc?.ready();
    } catch (error) {
      uncaught(error, 'uncaughtException');
    }
    try {
      threads.ready();
    } catch (error) {
      uncaught(error, 'uncaughtException');
    }
    if (pendingThreadMessages.length > 0) {
      const queued = pendingThreadMessages;
      pendingThreadMessages = [];
      for (const msg of queued) threads.handleThreadMessage(msg);
    }
    idle();
  } catch (error) {
    if (error instanceof ShellError) {
      let sigpipe = false;
      try {
        output('stderr', `sh: ${error.code}: ${error.message}\n`);
      } catch (writeError) {
        if (record(writeError) && writeError.code === 'EPIPE') sigpipe = true;
      }
      if (sigpipe) postExit(141, 'SIGPIPE');
      else postExit(error.status);
      hostClose();
    } else fail(error);
  }
};
