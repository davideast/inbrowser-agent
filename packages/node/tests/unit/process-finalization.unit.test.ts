import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createFinalization } from '../../src/process-finalization';

describe('process.finalization Node v24.23.0 parity', () => {
  it('emits zero ExperimentalWarning, returns idempotent disposers, and ignores primitive unregister', () => {
    const warnings: unknown[][] = [];
    const emitter = new EventEmitter();
    const fakeProc = {
      on: (name: string, fn: () => void) => emitter.on(name, fn),
      removeListener: (name: string, fn: () => void) => emitter.removeListener(name, fn),
      emitWarning: (...args: unknown[]) => {
        warnings.push(args);
      },
    };
    const finalization = createFinalization(fakeProc);

    const log: string[] = [];
    const a = { id: 'a' };
    const b = { id: 'b' };
    const c = { id: 'c' };
    const d = { id: 'd' };

    expect(() => finalization.register(null, () => {})).toThrow(/ERR_INVALID_ARG_TYPE|object/);
    expect(() => finalization.registerBeforeExit(42, () => {})).toThrow(
      /ERR_INVALID_ARG_TYPE|object/,
    );
    expect(() => finalization.unregister(42)).not.toThrow();

    const dispA = finalization.register(a, (obj: unknown, event: string) => {
      log.push(`${event}:${(obj as { id: string }).id}`);
    });
    const dispB = finalization.registerBeforeExit(b, (obj: unknown, event: string) => {
      log.push(`${event}:${(obj as { id: string }).id}`);
    });
    const dispC = finalization.register(c, () => {
      log.push('unexpected:c');
    });
    finalization.register(d, () => {
      log.push('unexpected:d');
    });

    expect(typeof dispA).toBe('function');
    expect(typeof dispB).toBe('function');
    expect(typeof dispC).toBe('function');

    // Primitive unregister while registry is active must be a no-op (Node v24.23.0).
    expect(() => finalization.unregister(42)).not.toThrow();
    expect(() => finalization.unregister('str')).not.toThrow();

    // Disposer removes only its own entry and is idempotent.
    dispC();
    dispC();
    finalization.unregister(d);

    emitter.emit('beforeExit');
    emitter.emit('exit');

    expect(log).toEqual(['beforeExit:b', 'exit:a']);
    expect(warnings).toEqual([]);
  });

  it('detaches process listeners once all registrations are removed', () => {
    const emitter = new EventEmitter();
    const finalization = createFinalization({
      on: (name, fn) => emitter.on(name, fn),
      removeListener: (name, fn) => emitter.removeListener(name, fn),
    });
    const obj = {};
    const dispose = finalization.register(obj, () => {});
    expect(emitter.listenerCount('exit')).toBe(1);
    dispose();
    expect(emitter.listenerCount('exit')).toBe(0);
  });
});
