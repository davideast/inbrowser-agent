import { describe, expect, it } from 'vitest';
import { AsyncLocalStorage, AsyncResource } from '../../src/async-local-storage';

function catchError(fn: () => unknown): { name?: string; code?: string; message?: string } {
  try {
    fn();
    return {};
  } catch (err) {
    const e = err as { name?: string; code?: string; message?: string };
    return { name: e.name, code: e.code, message: e.message };
  }
}

describe('default-mode AsyncResource and AsyncLocalStorage', () => {
  it('validates AsyncResource constructor type and triggerAsyncId matching Node 24', () => {
    expect(AsyncResource.name).toBe('AsyncResource');
    const r1 = new AsyncResource('TaskA');
    const r2 = new AsyncResource('TaskB', -1);
    const r3 = new AsyncResource('TaskC', 0);
    const r4 = new AsyncResource('TaskD', { triggerAsyncId: 42 });
    const r5 = new AsyncResource('');

    expect(r1.asyncId()).toBeGreaterThanOrEqual(2);
    expect(r2.asyncId()).toBe(r1.asyncId() + 1);
    expect(r1.triggerAsyncId()).toBe(1);
    expect(r2.triggerAsyncId()).toBe(-1);
    expect(r3.triggerAsyncId()).toBe(0);
    expect(r4.triggerAsyncId()).toBe(42);
    expect(r5.triggerAsyncId()).toBe(1);

    expect(catchError(() => new AsyncResource(123))).toMatchObject({
      name: 'TypeError',
      code: 'ERR_INVALID_ARG_TYPE',
    });
    expect(catchError(() => new AsyncResource('X', null))).toMatchObject({
      name: 'TypeError',
      code: undefined,
    });
    expect(new AsyncResource('X', '1').triggerAsyncId()).toBe(1);
    for (const bad of [-2, 1.5, Number.NaN, { triggerAsyncId: '1' }, { triggerAsyncId: -2 }]) {
      expect(catchError(() => new AsyncResource('X', bad))).toMatchObject({
        name: 'RangeError',
        code: 'ERR_INVALID_ASYNC_ID',
      });
    }
  });

  it('invokes callbacks via runInAsyncScope and bind while preserving receiver, args, metadata, and subclassing', () => {
    class CustomResource extends AsyncResource {
      calls = 0;
      override runInAsyncScope(fn: unknown, receiver?: unknown, ...args: unknown[]): unknown {
        this.calls++;
        return super.runInAsyncScope(fn, receiver, ...args);
      }
    }

    const res = new CustomResource('Custom');
    const receiver = { factor: 3 };
    const value = res.runInAsyncScope(
      function (this: { factor: number }, a: number, b: number) {
        return (a + b) * this.factor;
      },
      receiver,
      2,
      5,
    );
    expect(value).toBe(21);
    expect(res.calls).toBe(1);
    expect(res.emitDestroy()).toBe(res);

    const boundDynamic = res.bind(function (this: { factor: number }, x: number) {
      return x * this.factor;
    });
    expect(boundDynamic.name).toBe('bound');
    expect(boundDynamic.length).toBe(1);
    expect(Reflect.get(boundDynamic, 'asyncResource')).toBe(res);
    expect(boundDynamic.call({ factor: 10 }, 4)).toBe(40);
    expect(res.calls).toBe(2);

    const boundFixed = res.bind(
      function (this: { factor: number }, a: number, b: number) {
        return (a + b) * this.factor;
      },
      { factor: 2 },
    );
    expect(boundFixed.name).toBe('bound runInAsyncScope');
    expect(boundFixed.length).toBe(2);
    expect(boundFixed.call({ factor: 99 }, 3, 4)).toBe(14);
    expect(res.calls).toBe(3);

    Reflect.set(boundFixed, 'asyncResource', 'reassigned');
    expect(Reflect.get(boundFixed, 'asyncResource')).toBe('reassigned');

    function namedTarget(a: number) {
      return a + 1;
    }
    const staticBound = AsyncResource.bind(namedTarget);
    expect(staticBound(9)).toBe(10);
    expect(Reflect.get(staticBound, 'asyncResource')).toBeInstanceOf(AsyncResource);

    const subStatic = CustomResource.bind((x: number) => x * 2);
    expect(subStatic(6)).toBe(12);
    expect(Reflect.get(subStatic, 'asyncResource')).toBeInstanceOf(AsyncResource);
    expect(Reflect.get(subStatic, 'asyncResource')).not.toBeInstanceOf(CustomResource);

    expect(catchError(() => res.bind(123))).toMatchObject({
      name: 'TypeError',
      code: 'ERR_INVALID_ARG_TYPE',
    });
    expect(catchError(() => AsyncResource.bind(null))).toMatchObject({
      name: 'TypeError',
      code: undefined,
    });
    expect(catchError(() => AsyncResource.bind(123))).toMatchObject({
      name: 'TypeError',
      code: 'ERR_INVALID_ARG_TYPE',
    });
    expect(
      catchError(() => AsyncResource.prototype.runInAsyncScope.call({}, () => 1)),
    ).toMatchObject({ name: 'TypeError' });
    expect(catchError(() => AsyncResource.prototype.emitDestroy.call({}))).toMatchObject({
      name: 'TypeError',
    });
  });

  it('keeps AsyncLocalStorage activation and capture methods rejecting with ENOSYS', () => {
    const als = new AsyncLocalStorage({ defaultValue: 'fallback', name: 'req' });
    expect(als.name).toBe('req');
    expect(als.getStore()).toBe('fallback');
    als.disable();
    expect(als.getStore()).toBe('fallback');

    for (const fn of [
      () => als.run('x', () => {}),
      () => als.enterWith('x'),
      () => als.exit(() => {}),
      () => als.withScope('x'),
      () => AsyncLocalStorage.bind(() => {}),
      () => AsyncLocalStorage.snapshot(),
    ]) {
      expect(catchError(fn)).toMatchObject({ code: 'ENOSYS' });
    }
  });
});
