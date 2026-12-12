import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { Readable } from 'readable-stream/lib/stream.js';
import { captured } from './context-hook';
import { parseExecArgv } from './exec-argv';
import { nodeError } from './node-errors';
import { VERSION, fault, record } from './protocol';
import { resourceLimits as runtimePolicyLimits } from './resource-policy';
import {
  createThreadMessageChannel,
  createThreadPort,
  prepareThreadTransfer,
  wrapReceivedThreadPorts,
} from './thread-port';
import {
  NativeMessageChannel,
  ensureChannelPrototypes,
  isMarkedAsUntransferable,
  isNativeMessagePort,
  markAsUncloneable,
  markAsUntransferable,
  moveMessagePortToContext,
  receiveMessageOnPort,
} from './worker-threads-marks';

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);

const SHARE_ENV = Symbol.for('nodejs.worker_threads.SHARE_ENV');

const DEFAULT_WORKER_RESOURCE_LIMITS = {
  maxYoungGenerationSizeMb: 48,
  maxOldGenerationSizeMb: 2048,
  codeRangeSizeMb: 0,
  stackSizeMb: 4,
};

interface UtilizationSnapshot {
  idle: number;
  active: number;
  utilization: number;
}

function isUtilizationLike(v: unknown): v is { idle: number; active: number } {
  return record(v) && typeof v.idle === 'number' && typeof v.active === 'number';
}

function computeWorkerElu(startMs: number, util1?: unknown, util2?: unknown): UtilizationSnapshot {
  if (util2 !== undefined) {
    if (!isUtilizationLike(util1) || !isUtilizationLike(util2)) {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "utilization1" and "utilization2" arguments must be eventLoopUtilization objects.',
      );
    }
    const idle = util1.idle - util2.idle;
    const active = util1.active - util2.active;
    const total = idle + active;
    return { idle, active, utilization: total <= 0 ? 0 : active / total };
  }
  const elapsed = Math.max(0, performance.now() - startMs);
  const current = { idle: 0, active: elapsed, utilization: elapsed > 0 ? 1 : 0 };
  if (util1 !== undefined) {
    if (!isUtilizationLike(util1)) {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "utilization1" argument must be an eventLoopUtilization object.',
      );
    }
    const idle = current.idle - util1.idle;
    const active = current.active - util1.active;
    const total = idle + active;
    return { idle, active, utilization: total <= 0 ? 0 : active / total };
  }
  return current;
}

export function createWorkerThreads(
  defaults: () => { cwd: string; env: Record<string, unknown>; pid: number; execArgv: string[] },
  retain: () => void,
  release: () => void,
  output: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => void,
  context?: {
    port: MessagePort;
    data: unknown;
    id: number;
    name?: string;
    threadPorts?: MessagePort[];
  },
) {
  ensureChannelPrototypes();
  const environmentData = new Map<unknown, unknown>();
  const parent = context ? createThreadPort(context.port, retain, release) : undefined;
  const workerData = context
    ? wrapReceivedThreadPorts(context.data, context.threadPorts, retain, release)
    : null;
  const currentThreadName = context ? (context.name ?? 'WorkerThread') : '';

  function setEnvironmentData(key: unknown, value?: unknown): void {
    if (value === undefined) {
      environmentData.delete(key);
    } else {
      environmentData.set(key, value);
    }
  }

  function getEnvironmentData(key: unknown): unknown {
    return environmentData.get(key);
  }

  async function postMessageToThread(
    threadId: unknown,
    _value: unknown,
    _transferList?: unknown,
    _timeout?: unknown,
  ): Promise<void> {
    if (typeof threadId !== 'number') {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "threadId" argument must be of type number.',
      );
    }
    if (!Number.isInteger(threadId) || threadId < 0 || threadId > 0xffffffff) {
      throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "threadId" is out of range.');
    }
    throw nodeError(
      Error,
      'ERR_WORKER_MESSAGING_FAILED',
      'Cannot find the destination thread or listener',
    );
  }

  class GuestWorker extends EventEmitter {
    #threadId = -1;
    #threadName: string | null = null;
    #stdout: Readable | null;
    #stderr: Readable | null;
    #settled = false;
    #holding = false;
    #startedAt = performance.now();
    #performance: {
      eventLoopUtilization: (u1?: unknown, u2?: unknown) => UtilizationSnapshot;
    };
    #messaging: ReturnType<typeof createThreadPort>;
    #terminate: () => Promise<number | undefined>;

    constructor(filename: unknown, options: unknown = {}) {
      super();
      if (!record(options)) throw fault('EINVAL', 'Invalid Worker arguments');
      if (
        Object.keys(options).some(
          (key) =>
            ![
              'workerData',
              'stdout',
              'stderr',
              'env',
              'execArgv',
              'transferList',
              'eval',
              'name',
            ].includes(key),
        )
      )
        throw fault('ENOSYS', 'Unsupported Worker option');
      const rawName = options.name;
      let workerName = 'WorkerThread';
      if (rawName) {
        if (typeof rawName !== 'string') {
          throw nodeError(
            TypeError,
            'ERR_INVALID_ARG_TYPE',
            'The "options.name" property must be of type string.',
          );
        }
        workerName = rawName.trim();
      }
      if (
        new TextEncoder().encode(workerName).byteLength >
        runtimePolicyLimits().child.threadMessageBytes
      )
        throw fault('E2BIG', 'Worker name exceeds limit');
      const isEval = Boolean(options.eval);
      if (typeof filename !== 'string' || (!isEval && !filename))
        throw fault('EINVAL', 'Invalid Worker arguments');
      if (
        isEval &&
        new TextEncoder().encode(filename).byteLength > runtimePolicyLimits().modules.sourceBytes
      )
        throw fault('E2BIG', 'Worker eval source exceeds limit');
      if (
        (options.stdout !== undefined && typeof options.stdout !== 'boolean') ||
        (options.stderr !== undefined && typeof options.stderr !== 'boolean')
      )
        throw fault('EINVAL', 'Invalid Worker stdio options');
      const inherited = defaults();
      const execArgv = parseExecArgv(
        options.execArgv === undefined ? inherited.execArgv : options.execArgv,
      ).argv;
      const suppliedEnv = options.env;
      if (suppliedEnv === SHARE_ENV)
        throw fault('ENOSYS', 'SHARE_ENV is not supported across browser Workers');
      if (suppliedEnv !== undefined && !record(suppliedEnv))
        throw fault('EINVAL', 'Worker env must be an object');
      const envEntries = Object.entries(suppliedEnv ?? inherited.env);
      if (suppliedEnv !== undefined && envEntries.some(([, value]) => typeof value !== 'string'))
        throw fault('ENOSYS', 'Worker env requires string values');
      // Copy before creating resources or returning to guest code. Explicit env
      // replaces inheritance; neither the parent nor options object is shared.
      const env = Object.fromEntries(
        envEntries
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => [key, String(value)]),
      );
      // Snapshot and validate synchronously before detaching ports or requesting host resources.
      const prepared = prepareThreadTransfer(options.workerData, options.transferList);
      if (prepared.size > runtimePolicyLimits().child.threadMessageBytes)
        throw fault('E2BIG', 'Thread message exceeds limit');
      const { wireValue: data, nativeTransfer, threadPorts } = prepared.commit();
      this.#threadName = workerName;
      const control = new NativeMessageChannel();
      const messages = new NativeMessageChannel();
      this.#messaging = createThreadPort(messages.port1, retain, release, true);
      this.#messaging.api.on('message', (value) => this.emit('message', value));
      const outInfo = {
        stdout: { wants: false, touched: false, unacked: 0 },
        stderr: { wants: false, touched: false, unacked: 0 },
      };
      let untouchedTimer: ReturnType<typeof setTimeout> | undefined;
      const isTouched = (name: 'stdout' | 'stderr', s: Readable) => {
        if (outInfo[name].touched) return true;
        if (s.readableFlowing !== null || s.listenerCount('readable') > 0) {
          outInfo[name].touched = true;
          return true;
        }
        return false;
      };
      const flushAcks = () => {
        if (this.#settled) return;
        if (
          untouchedTimer === undefined &&
          outInfo.stdout.unacked <= 0 &&
          outInfo.stderr.unacked <= 0
        )
          return;
        const limit = runtimePolicyLimits().child.outputBytes;
        let ack = 0;
        for (const name of ['stdout', 'stderr'] as const) {
          const info = outInfo[name];
          if (info.unacked <= 0) continue;
          const s = name === 'stdout' ? this.#stdout : this.#stderr;
          if (
            !s ||
            s.destroyed ||
            (s.readableLength <= limit &&
              (!isTouched(name, s) || info.wants || s.readableLength === 0))
          ) {
            ack += info.unacked;
            info.unacked = 0;
          }
        }
        if (ack > 0) {
          try {
            control.port1.postMessage({ type: 'output-ack', version: VERSION, bytes: ack });
          } catch {
            // Closed.
          }
        }
        const deadlocked = (lim: number) =>
          (['stdout', 'stderr'] as const).some((name) => {
            const s = name === 'stdout' ? this.#stdout : this.#stderr;
            if (!s || s.destroyed || outInfo[name].unacked <= 0 || s.readableLength <= lim)
              return false;
            return !isTouched(name, s) || outInfo[name].wants;
          });
        if (deadlocked(limit)) {
          if (untouchedTimer === undefined) {
            untouchedTimer = hostSetTimeout(
              captured(() => {
                untouchedTimer = undefined;
                if (this.#settled) return;
                if (!deadlocked(runtimePolicyLimits().child.outputBytes)) {
                  flushAcks();
                  return;
                }
                try {
                  control.port1.postMessage({ type: 'kill', version: VERSION });
                } catch {
                  // Closed.
                }
                finish(1, fault('E2BIG', 'Thread output exceeds limit'));
              }),
              500,
            );
          }
        } else if (untouchedTimer !== undefined) {
          hostClearTimeout(untouchedTimer);
          untouchedTimer = undefined;
        }
      };
      const mkPipe = (name: 'stdout' | 'stderr') => {
        const s = new Readable({
          highWaterMark: Math.min(16384, runtimePolicyLimits().child.outputBytes),
          read() {
            outInfo[name].wants = true;
            if (this.readableLength <= runtimePolicyLimits().child.outputBytes) flushAcks();
            if (outInfo[name].unacked > 0 || untouchedTimer !== undefined)
              queueMicrotask(flushAcks);
          },
          destroy(err, cb) {
            cb(err);
            flushAcks();
          },
        });
        s.on('newListener', (ev: string | symbol) => {
          if (ev === 'data' || ev === 'readable')
            queueMicrotask(() => {
              outInfo[name].touched = true;
              flushAcks();
            });
        });
        s.on('resume', () => {
          outInfo[name].touched = true;
          flushAcks();
        });
        return s;
      };
      this.#stdout = options.stdout ? mkPipe('stdout') : null;
      this.#stderr = options.stderr ? mkPipe('stderr') : null;
      this.#performance = {
        eventLoopUtilization: (u1?: unknown, u2?: unknown) =>
          this.#settled
            ? { idle: 0, active: 0, utilization: 0 }
            : computeWorkerElu(this.#startedAt, u1, u2),
      };
      let resolveExit: (code: number) => void = () => {};
      const exit = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      this.#terminate = () => {
        if (this.#settled) return Promise.resolve(undefined);
        control.port1.postMessage({ type: 'kill', version: VERSION });
        return exit;
      };
      this.#holding = true;
      retain();
      const finish = (code: number, error?: Error) => {
        if (this.#settled) return;
        this.#settled = true;
        if (untouchedTimer !== undefined) {
          hostClearTimeout(untouchedTimer);
          untouchedTimer = undefined;
        }
        control.port1.onmessage = null;
        control.port1.close();
        this.#messaging.stop();
        this.#threadId = -1;
        this.#threadName = null;
        if (this.#stdout && !this.#stdout.destroyed) this.#stdout.push(null);
        if (this.#stderr && !this.#stderr.destroyed) this.#stderr.push(null);
        try {
          if (error) this.emit('error', error);
          this.emit('exit', code);
        } finally {
          resolveExit(code);
          if (this.#holding) {
            this.#holding = false;
            release();
          }
        }
      };
      // Startup has no deadline, as in Node. The host answers every start request
      // with 'spawned' or 'error' (its only wait, the kernel attach request, has its
      // own bound), and the thread's exit or failure arrives on this channel.
      // Worker events run in the context that constructed the Worker.
      control.port1.onmessage = captured((event: MessageEvent<unknown>) => {
        const message = event.data;
        if (this.#settled || !record(message) || message.version !== VERSION) return;
        if (message.type === 'spawned' && typeof message.pid === 'number') {
          this.#threadId = message.pid;
        } else if (message.type === 'thread-online') {
          this.emit('online');
        } else if (message.type === 'thread-error' && typeof message.message === 'string') {
          const error = new Error(message.message);
          if (typeof message.name === 'string') error.name = message.name;
          this.emit('error', error);
        } else if (
          message.type === 'output' &&
          (message.stream === 'stdout' || message.stream === 'stderr') &&
          message.bytes instanceof Uint8Array
        ) {
          if (message.bytes.byteLength === 0) return;
          const cost =
            typeof message.cost === 'number' &&
            Number.isSafeInteger(message.cost) &&
            message.cost > 0
              ? message.cost
              : message.bytes.byteLength;
          outInfo[message.stream].unacked += cost;
          try {
            // Only bytes retained in a Readable count; unpiped output continues to the
            // parent's own stream, whose destination owns its bounds.
            const pipe = message.stream === 'stdout' ? this.#stdout : this.#stderr;
            if (!pipe) output(message.stream, message.bytes);
            else if (!pipe.destroyed)
              outInfo[message.stream].wants = pipe.push(Buffer.from(message.bytes));
          } finally {
            flushAcks();
          }
        } else if (message.type === 'exit' && typeof message.code === 'number')
          finish(message.code);
        else if (message.type === 'error' && typeof message.message === 'string')
          finish(
            1,
            fault(typeof message.code === 'string' ? message.code : 'EIO', message.message),
          );
      });
      try {
        self.postMessage(
          {
            type: 'spawn-child',
            version: VERSION,
            command: 'node',
            args: isEval ? ['[worker eval]'] : [filename],
            execArgv,
            options: { cwd: inherited.cwd, env },
            stdinPipe: false,
            stdinInherit: false,
            stdio: [null, this.#stdout ? null : 'inherit', this.#stderr ? null : 'inherit'],
            port: control.port2,
            thread: {
              port: messages.port2,
              data,
              processId: inherited.pid,
              name: workerName,
              ...(isEval ? { evalSource: filename } : {}),
              ...(threadPorts.length ? { threadPorts } : {}),
              ...(nativeTransfer.length ? { transfer: nativeTransfer } : {}),
            },
          },
          [control.port2, messages.port2, ...nativeTransfer],
        );
      } catch (error) {
        messages.port2.close();
        control.port2.close();
        for (const item of nativeTransfer) {
          if (isNativeMessagePort(item)) item.close();
        }
        finish(1, error instanceof Error ? error : fault('EIO', String(error)));
      }
    }

    get threadId(): number {
      return this.#threadId;
    }

    get threadName(): string | null {
      return this.#threadName;
    }

    get stdin(): null {
      return null;
    }

    get stdout(): Readable | null {
      return this.#stdout;
    }

    get stderr(): Readable | null {
      return this.#stderr;
    }

    get resourceLimits(): Record<string, number> {
      return this.#settled ? {} : { ...DEFAULT_WORKER_RESOURCE_LIMITS };
    }

    get performance(): {
      eventLoopUtilization: (u1?: unknown, u2?: unknown) => UtilizationSnapshot;
    } {
      return this.#performance;
    }

    ref(): this {
      if (!this.#settled && !this.#holding) {
        this.#holding = true;
        retain();
      }
      return this;
    }

    unref(): this {
      if (!this.#settled && this.#holding) {
        this.#holding = false;
        release();
      }
      return this;
    }

    terminate() {
      return this.#terminate();
    }

    postMessage(value: unknown, transfer?: unknown) {
      this.#messaging.api.postMessage(value, transfer);
    }

    async [Symbol.asyncDispose](): Promise<void> {
      await this.terminate();
    }
  }

  class GuestMessageChannel {
    readonly port1: ReturnType<typeof createThreadMessageChannel>['port1'];
    readonly port2: ReturnType<typeof createThreadMessageChannel>['port2'];
    constructor() {
      const pair = createThreadMessageChannel(retain, release);
      this.port1 = pair.port1;
      this.port2 = pair.port2;
    }
  }
  Object.defineProperty(GuestMessageChannel, 'name', {
    configurable: true,
    value: 'MessageChannel',
  });

  return {
    module: {
      isInternalThread: false,
      isMainThread: !context,
      MessagePort: globalThis.MessagePort,
      MessageChannel: GuestMessageChannel,
      BroadcastChannel: globalThis.BroadcastChannel,
      markAsUncloneable,
      markAsUntransferable,
      isMarkedAsUntransferable,
      moveMessagePortToContext,
      receiveMessageOnPort,
      resourceLimits: context ? { ...DEFAULT_WORKER_RESOURCE_LIMITS } : {},
      postMessageToThread,
      threadId: context?.id ?? 0,
      threadName: currentThreadName,
      locks: Reflect.get(globalThis, 'navigator')?.locks,
      SHARE_ENV,
      Worker: GuestWorker,
      parentPort: parent?.api ?? null,
      workerData,
      setEnvironmentData,
      getEnvironmentData,
    },
    ready() {
      parent?.ready();
    },
  };
}
