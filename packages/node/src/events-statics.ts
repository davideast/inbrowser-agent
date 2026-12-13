// Node-compatible AbortSignal.{abort,timeout,any} and AbortController#abort shims
// (lib/internal/abort_controller.js). EventEmitter/once/addAbortListener are now
// served by vendored v24 `lib/events.js` plus `node-internal/event_target.ts`.
import { invalidArgType, nodeError, validateInteger } from './node-errors';

const savedControllerAbort =
  typeof AbortController === 'function' ? AbortController.prototype.abort : undefined;
const savedSignalAbort = typeof AbortSignal === 'function' ? AbortSignal.abort : undefined;
const savedSignalAny =
  typeof AbortSignal === 'function'
    ? (AbortSignal as typeof AbortSignal & { any?: (signals: AbortSignal[]) => AbortSignal }).any
    : undefined;

/**
 * Aligns global `AbortSignal.{abort,timeout,any}` and `AbortController#abort`
 * with Node 22.18 error codes, default abort reasons, descriptors, and
 * unreferenced guest timer scheduling (preserving AsyncLocalStorage context).
 */
export function installAbortSignalStatics(
  setTimeoutFn: (callback: () => void, delay: number) => { unref(): unknown },
): void {
  if (typeof AbortSignal !== 'function' || typeof AbortController !== 'function') return;

  if (typeof savedControllerAbort === 'function') {
    const controllerAbort = {
      abort(
        this: AbortController,
        reason: unknown = new DOMException('This operation was aborted', 'AbortError'),
      ): void {
        Reflect.apply(savedControllerAbort, this, [reason]);
      },
    }.abort;
    Object.defineProperty(AbortController.prototype, 'abort', {
      value: controllerAbort,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  if (typeof savedSignalAbort === 'function') {
    const signalAbort = {
      abort(
        reason: unknown = new DOMException('This operation was aborted', 'AbortError'),
      ): AbortSignal {
        return Reflect.apply(savedSignalAbort, AbortSignal, [reason]) as AbortSignal;
      },
    }.abort;
    Object.defineProperty(AbortSignal, 'abort', {
      value: signalAbort,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  const signalTimeout = {
    timeout(delay: unknown): AbortSignal {
      validateInteger(delay, 'delay', 0, 4294967295);
      const controller = new AbortController();
      // validateInteger narrowed `delay` to a safe uint32 integer.
      setTimeoutFn(
        () =>
          controller.abort(
            new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
          ),
        delay as number,
      ).unref();
      return controller.signal;
    },
  }.timeout;
  Object.defineProperty(AbortSignal, 'timeout', {
    value: signalTimeout,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  if (typeof savedSignalAny === 'function') {
    const signalAny = {
      any(signals: unknown): AbortSignal {
        // WebIDL sequence conversion in Node's internal/webidl.js requires an Object before Symbol.iterator.
        if ((typeof signals !== 'object' || signals === null) && typeof signals !== 'function') {
          throw nodeError(
            TypeError,
            'ERR_INVALID_ARG_TYPE',
            'Value can not be converted to sequence.',
          );
        }
        // Verified `signals` is an object or function above.
        const iteratorMethod: unknown = Reflect.get(signals, Symbol.iterator);
        if (typeof iteratorMethod !== 'function') {
          throw nodeError(
            TypeError,
            'ERR_INVALID_ARG_TYPE',
            'Value can not be converted to sequence.',
          );
        }
        const rawItems: unknown[] = [];
        // Verified `signals` implements a callable `[Symbol.iterator]` above.
        for (const item of signals as Iterable<unknown>) {
          rawItems.push(item);
        }
        const list: AbortSignal[] = [];
        for (let i = 0; i < rawItems.length; i++) {
          const item = rawItems[i];
          if (!(item instanceof AbortSignal)) {
            throw invalidArgType(`signals[${i}]`, 'AbortSignal', item);
          }
          list.push(item);
        }
        // Native AbortSignal.any returns a composite AbortSignal.
        return Reflect.apply(savedSignalAny, AbortSignal, [list]) as AbortSignal;
      },
    }.any;
    Object.defineProperty(AbortSignal, 'any', {
      value: signalAny,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}
