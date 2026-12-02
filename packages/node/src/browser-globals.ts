// Minimal ES2022 browser `process` global injected by esbuild in place of
// process@0.11.10 (`process/browser`). Guest processes replace `process` with
// the full Node v24.23.0 guest process object inside `src/process.ts`.

interface QueueItem {
  fn: (...args: unknown[]) => void;
  args: unknown[];
}

const queue: QueueItem[] = [];
let draining = false;
let currentQueue: QueueItem[] | null = null;
let queueIndex = -1;

function cleanUpNextTick(): void {
  if (!draining || !currentQueue) return;
  draining = false;
  if (currentQueue.length > 0) {
    queue.unshift(...currentQueue);
  } else {
    queueIndex = -1;
  }
  if (queue.length > 0) drainQueue();
}

function drainQueue(): void {
  if (draining) return;
  const timeout = setTimeout(cleanUpNextTick, 0);
  draining = true;
  try {
    while (queue.length > 0) {
      currentQueue = queue.splice(0, queue.length);
      queueIndex = -1;
      while (++queueIndex < currentQueue.length) {
        const item = currentQueue[queueIndex];
        if (item) item.fn(...item.args);
      }
    }
    currentQueue = null;
    draining = false;
    clearTimeout(timeout);
  } catch (error) {
    if (currentQueue) {
      currentQueue = currentQueue.slice(queueIndex + 1);
    }
    throw error;
  }
}

const noop = (): void => {};

export const process = {
  title: 'browser',
  browser: true,
  env: {} as Record<string, string | undefined>,
  argv: [] as string[],
  version: '',
  versions: {} as Record<string, string | undefined>,
  nextTick(fn: (...args: unknown[]) => void, ...args: unknown[]): void {
    queue.push({ fn, args });
    if (queue.length === 1 && !draining) {
      setTimeout(drainQueue, 0);
    }
  },
  on: noop,
  addListener: noop,
  once: noop,
  off: noop,
  removeListener: noop,
  removeAllListeners: noop,
  emit: noop,
  prependListener: noop,
  prependOnceListener: noop,
  listeners(_name?: string): never[] {
    return [];
  },
  binding(_name: string): never {
    throw new Error('process.binding is not supported');
  },
  cwd(): string {
    return '/';
  },
  chdir(_dir: string): never {
    throw new Error('process.chdir is not supported');
  },
  umask(): number {
    return 0;
  },
};

export default process;
