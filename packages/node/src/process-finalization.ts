// `process.finalization`, matching Node 24.23's lib/internal/process/finalization.js:
// callbacks run from the process's own `exit` and `beforeExit` events for registered
// objects that are still alive. WeakRef and FinalizationRegistry drop an entry once
// its object is collected, so registration does not keep the object alive.
import { invalidArgType } from './process-warning';

type Event = 'exit' | 'beforeExit';
type Callback = (obj: object, event: Event) => void;
type Ref = WeakRef<object> & { fn: unknown };

/** The part of the guest `process` object finalization uses. */
export interface FinalizationProcess {
  on(name: string, listener: () => void): unknown;
  removeListener(name: string, listener: () => void): unknown;
  emitWarning?: unknown;
}

export function createFinalization(process: FinalizationProcess) {
  let registry: FinalizationRegistry<Ref> | null = null;
  const refs: Record<Event, Set<Ref>> = { exit: new Set(), beforeExit: new Set() };
  const functions: Record<Event, () => void> = {
    exit: () => callRefsToFree('exit'),
    beforeExit: () => callRefsToFree('beforeExit'),
  };

  function install(event: Event) {
    if (refs[event].size > 0) return;
    process.on(event, functions[event]);
  }

  function uninstall(event: Event) {
    if (refs[event].size > 0) return;
    process.removeListener(event, functions[event]);
    if (refs.exit.size === 0 && refs.beforeExit.size === 0) registry = null;
  }

  function callRefsToFree(event: Event) {
    for (const ref of refs[event]) {
      const obj = ref.deref();
      const fn = ref.fn as Callback;
      if (obj !== undefined) fn(obj, event);
    }
    refs[event].clear();
  }

  function clear(ref: Ref) {
    for (const event of ['exit', 'beforeExit'] as const) {
      if (refs[event].delete(ref)) {
        uninstall(event);
      }
    }
  }

  function validate(obj: unknown): asserts obj is object {
    if (
      obj === null ||
      Array.isArray(obj) ||
      (typeof obj !== 'object' && typeof obj !== 'function')
    )
      throw invalidArgType('obj', 'of type object', obj);
  }

  function addEntry(event: Event, obj: object, fn: unknown): () => void {
    install(event);
    const ref: Ref = Object.assign(new WeakRef(obj), { fn });
    registry ||= new FinalizationRegistry(clear);
    registry.register(obj, ref, ref);
    refs[event].add(ref);

    // Do not capture `obj` so the caller holding this disposer cannot pin it.
    return function unregister(): void {
      if (!refs[event].delete(ref)) return;
      registry?.unregister(ref);
      uninstall(event);
    };
  }

  return {
    register(obj: unknown, fn: unknown): () => void {
      validate(obj);
      return addEntry('exit', obj, fn);
    },
    registerBeforeExit(obj: unknown, fn: unknown): () => void {
      validate(obj);
      return addEntry('beforeExit', obj, fn);
    },
    unregister(obj: unknown): void {
      if (!registry) return;
      for (const event of ['exit', 'beforeExit'] as const) {
        for (const ref of refs[event]) {
          const registered = ref.deref();
          if (!registered || registered === obj) {
            refs[event].delete(ref);
            registry.unregister(ref);
          }
        }
      }
      uninstall('exit');
      uninstall('beforeExit');
    },
  };
}
