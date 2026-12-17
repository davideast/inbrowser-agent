import { describe, expect, it } from 'vitest';
import { createVm } from '../../src/vm-context';

function makeVm() {
  // biome-ignore lint/security/noGlobalEval: unit test host shim matches process.ts loader
  const indirectEval = eval;
  return createVm({
    compile: (src) => src,
    evaluate: (src) => indirectEval(src),
    nativeEval: indirectEval,
    validateFunction: (args) => {
      new Function(...args);
    },
    evaluateInScope: (thisValue, holder) => {
      const runner = new Function(
        '__vmHolder',
        'with (__vmHolder.scope) { return eval(__vmHolder.source()); }',
      );
      return Reflect.apply(runner, thisValue, [holder]);
    },
    holderName: '__vmHolder',
  });
}

describe('vm parity unit tests', () => {
  it('persists top-level let, const, and class bindings across runInContext without leaking onto sandbox', () => {
    const vm = makeVm();
    const sandbox: Record<string, unknown> = {};
    const ctx = vm.createContext(sandbox);

    vm.runInContext(
      'let count = 1; const factor = 3; class Box { constructor(v) { this.v = v; } }',
      ctx,
    );
    expect(sandbox.count).toBeUndefined();
    expect(sandbox.factor).toBeUndefined();
    expect(sandbox.Box).toBeUndefined();

    expect(vm.runInContext('count += 4; new Box(count * factor).v', ctx)).toBe(15);
    expect(() => vm.runInContext('factor = 9', ctx)).toThrow(TypeError);
    expect(() => vm.runInContext('let count = 2', ctx)).toThrow(SyntaxError);
    expect(vm.runInContext('delete count', ctx)).toBe(false);

    vm.runInContext('const { a, b } = { a: 10, b: 20 };', ctx);
    expect(vm.runInContext('a + b', ctx)).toBe(30);
    expect(sandbox.a).toBeUndefined();
  });

  it('extracts sourceMapURL and validates Script and run options', () => {
    const vm = makeVm();
    expect(new vm.Script('const x = 1;').sourceMapURL).toBeUndefined();
    expect(new vm.Script('// sourceMappingURL=bad.map').sourceMapURL).toBeUndefined();
    expect(new vm.Script('1\n//# sourceMappingURL=good.map').sourceMapURL).toBe('good.map');
    expect(new vm.Script('1\n//@ sourceMappingURL=alt.map').sourceMapURL).toBe('alt.map');

    expect(() => new vm.Script('void 0', { produceCachedData: 1 })).toThrow(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => new vm.Script('void 0', { cachedData: 'nope' })).toThrow(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    const script = new vm.Script('void 0');
    expect(() => script.runInThisContext({ timeout: 0 })).toThrow(
      expect.objectContaining({ name: 'RangeError', code: 'ERR_OUT_OF_RANGE' }),
    );
    expect(() => script.runInThisContext({ timeout: 'bad' })).toThrow(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => script.runInThisContext({ displayErrors: 'bad' })).toThrow(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => script.runInThisContext({ breakOnSigint: 1 })).toThrow(
      expect.objectContaining({ name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => script.runInNewContext.call('not-a-script')).toThrow(
      expect.objectContaining({
        name: 'TypeError',
        message: 'this.runInContext is not a function',
      }),
    );
  });

  it('matches Node non-writable errors, global identity, displayErrors stack formatting, and runInThisContext var non-deletability', () => {
    const vm = makeVm();
    const ctx = vm.createContext() as Record<string, unknown>;
    ctx.window = ctx;
    expect(vm.runInContext('window === this', ctx)).toBe(true);
    expect(vm.runInContext('window', ctx)).not.toBe(ctx);

    Object.defineProperty(ctx, 'ro', { value: 42, writable: false, configurable: false });
    vm.runInContext('ro = 0', ctx);
    expect(ctx.ro).toBe(42);
    expect(() => vm.runInContext('"use strict"; ro = 0', ctx)).toThrow(
      /Cannot assign to read only property 'ro'/,
    );
    const gProxy = vm.runInContext('this', ctx) as Record<string, unknown>;
    expect(() => {
      gProxy.ro = 99;
    }).toThrow(/Cannot redefine property: ro/);
    expect(() =>
      vm.runInContext('"use strict"; Object.defineProperty(this, "ro", { value: 99 })', ctx),
    ).toThrow(/Cannot redefine property: ro/);

    let thrownStack = '';
    try {
      vm.runInContext(' throw new Error("boom")', ctx, {
        filename: 'expected-filename.js',
        lineOffset: 32,
        columnOffset: 123,
      });
    } catch (err) {
      thrownStack = (err as Error).stack ?? '';
    }
    expect(thrownStack).toMatch(/^expected-filename\.js:33\n throw new Error\("boom"\)\n \^\n\n/);
    expect(thrownStack).toMatch(/expected-filename\.js:33:131/);

    let rawStack = '';
    try {
      vm.runInContext(' throw new Error("plain")', ctx, {
        filename: 'plain.js',
        displayErrors: false,
      });
    } catch (err) {
      rawStack = (err as Error).stack ?? '';
    }
    expect(rawStack.startsWith('plain.js:1\n')).toBe(false);

    const varName = `__vmNonDel_${Date.now()}`;
    expect(vm.runInThisContext(`var ${varName} = 7; delete ${varName}; typeof ${varName};`)).toBe(
      'number',
    );
    expect(Reflect.get(globalThis, varName)).toBe(7);
  });
});
