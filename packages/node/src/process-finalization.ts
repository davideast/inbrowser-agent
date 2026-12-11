// `process.finalization`, matching Node 24.23's lib/internal/process/finalization.js:
// callbacks run from the process's own `exit` and `beforeExit` events for registered
// objects that are still alive. WeakRef and FinalizationRegistry drop an entry once
// its object is collected, so registration does not keep the object alive.
import { invalidArgType } from './process-warning';

type Event = 'exit' | 'beforeExit';
type Callback = (obj: object, event: Event) => void;
type Ref = WeakRef<object> & { fn: Callback | null };

/** The part of the guest `process` object finalization uses. */
export interface FinalizationProcess {
  on(name: string, listener: () => void): unknown;
  removeListener(name: string, listener: () => void): unknown;
  emitWarning?: unknown;
}

export function createFinalization(process: FinalizationProcess) {
  let registry: FinalizationRegistry<Ref> | null = null;
  const refs: Record<Event, Set<Ref>> = { exit: new Set(), beforeExit: new Set() };
  const installed: Record<Event, boolean> = { exit: false, beforeExit: false };
  const draining: Record<Event, number> = { exit: 0, beforeExit: 0 };
  const functions: Record<Event, () => void> = {
    exit: () => callRefsToFree('exit'),
    beforeExit: () => callRefsToFree('beforeExit'),
  };

  function install(event: Event) {
    if (installed[event]) return;
    installed[event] = true;
    process.on(event, functions[event]);
  }

  function uninstall(event: Event) {
    if (draining[event] > 0 || refs[event].size > 0 || !installed[event]) return;
    installed[event] = false;
    process.removeListener(event, functions[event]);
    if (
      refs.exit.size === 0 &&
      refs.beforeExit.size === 0 &&
      draining.exit === 0 &&
      draining.beforeExit === 0
    )
      registry = null;
  }

  function callRefsToFree(event: Event) {
    let firstError: { value: unknown } | undefined;
    draining[event]++;
    try {
      // Live Set iteration visits re-entrant additions in the same emission, matching Node.
      for (const ref of refs[event]) {
        refs[event].delete(ref);
        registry?.unregister(ref);
        const obj = ref.deref();
        const fn = ref.fn;
        ref.fn = null;
        if (obj !== undefined && typeof fn === 'function') {
          try {
            fn(obj, event);
          } catch (error) {
            firstError ??= { value: error };
          }
        }
      }
    } finally {
      draining[event]--;
      // Detach once drained even on throw; installed guards against dup re-adds.
      uninstall(event);
    }
    if (firstError) throw firstError.value;
  }

  function clear(ref: Ref) {
    ref.fn = null;
    for (const event of ['exit', 'beforeExit'] as const) {
      if (refs[event].delete(ref)) uninstall(event);
    }
  }

  function validate(obj: unknown, fn: unknown): asserts obj is object {
    if (
      obj === null ||
      Array.isArray(obj) ||
      (typeof obj !== 'object' && typeof obj !== 'function')
    )
      throw invalidArgType('obj', 'of type object', obj);
    if (typeof fn !== 'function') throw invalidArgType('fn', 'of type function', fn);
  }

  // Separate factory: `obj` is never in scope for the returned closure, so a
  // caller retaining unregister cannot pin the target via shared context capture.
  function makeUnregister(event: Event, ref: Ref): () => void {
    return function unregister(): void {
      if (!refs[event].delete(ref)) return;
      ref.fn = null;
      registry?.unregister(ref);
      uninstall(event);
    };
  }

  function addEntry(event: Event, obj: object, fn: Callback): () => void {
    install(event);
    const ref: Ref = Object.assign(new WeakRef(obj), { fn });
    registry ||= new FinalizationRegistry(clear);
    registry.register(obj, ref, ref);
    refs[event].add(ref);
    return makeUnregister(event, ref);
  }

  return {
    register(obj: unknown, fn: unknown): () => void {
      validate(obj, fn);
      return addEntry('exit', obj, fn as Callback);
    },
    registerBeforeExit(obj: unknown, fn: unknown): () => void {
      validate(obj, fn);
      return addEntry('beforeExit', obj, fn as Callback);
    },
    unregister(obj: unknown): void {
      if (!registry) return;
      for (const event of ['exit', 'beforeExit'] as const) {
        for (const ref of refs[event]) {
          const registered = ref.deref();
          if (!registered || registered === obj) {
            refs[event].delete(ref);
            ref.fn = null;
            registry.unregister(ref);
          }
        }
      }
      uninstall('exit');
      uninstall('beforeExit');
    },
  };
}
