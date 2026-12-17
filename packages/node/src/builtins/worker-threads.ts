import type { EventEmitter } from 'events';
import { type CreateWorkerThreadsContext, createWorkerThreads } from '../worker-threads';

export type WorkerThreadsContext = CreateWorkerThreadsContext;

export interface WorkerThreadsBuiltinDeps {
  defaults: () => { cwd: string; env: Record<string, unknown>; pid: number; execArgv: string[] };
  retain: () => void;
  release: () => void;
  output: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => void;
  context?: WorkerThreadsContext;
  scope?: string;
  tidSab?: SharedArrayBuffer;
  isVmContext?: (obj: object) => boolean;
  installGlobals?: boolean;
  emitWorker?: (worker: object) => void;
  emitWarning?: (message: string, type?: string, code?: string) => void;
  emitWorkerMessage?: (value: unknown, sourceTid: number) => void;
  hasWorkerMessageListeners?: () => boolean;
  process?: EventEmitter;
  events?: unknown;
  stream?: unknown;
  fs?: Record<string, unknown>;
  setTimeout?: (fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => unknown;
  clearTimeout?: (timer: unknown) => void;
  setImmediate?: (fn: (...args: unknown[]) => void, ...args: unknown[]) => unknown;
}

export function createWorkerThreadsBuiltin({
  defaults,
  retain,
  release,
  output,
  context,
  scope,
  tidSab,
  isVmContext,
  installGlobals,
  emitWorker,
  emitWarning,
  emitWorkerMessage,
  hasWorkerMessageListeners,
}: WorkerThreadsBuiltinDeps) {
  return createWorkerThreads(defaults, retain, release, output, context, {
    scope,
    tidSab,
    isVmContext,
    installGlobals,
    emitWorker,
    emitWarning,
    emitWorkerMessage,
    hasWorkerMessageListeners,
  });
}
