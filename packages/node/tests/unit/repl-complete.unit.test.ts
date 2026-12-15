import { describe, expect, it } from 'vitest';
import { completeReplLine } from '../../src/repl-complete';

describe('completeReplLine side-effect-free completion', () => {
  it('completes dot-commands and require specifiers', () => {
    const commands = { break: {}, clear: {}, exit: {}, help: {}, load: {}, save: {} };
    expect(
      completeReplLine('.b', {
        context: {},
        commands,
        builtinModules: ['fs', 'fs/promises', 'path'],
        editorMode: false,
      }),
    ).toEqual([['break'], 'b']);

    expect(
      completeReplLine('..', {
        context: {},
        commands,
        builtinModules: ['fs'],
        editorMode: false,
      }),
    ).toEqual([[], '..']);

    expect(
      completeReplLine('require("f', {
        context: {},
        commands,
        builtinModules: ['fs', 'fs/promises', 'path'],
        editorMode: false,
      }),
    ).toEqual([['fs', 'fs/promises'], 'f']);

    expect(
      completeReplLine('require("node:f', {
        context: {},
        commands,
        builtinModules: ['fs', 'fs/promises', 'path'],
        editorMode: false,
      }),
    ).toEqual([['node:fs', 'node:fs/promises'], 'node:f']);
  });

  it('completes computed properties, optional chains, prototype shadowing, and primitives safely', () => {
    const proto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: 2 });
    const child = Object.assign(Object.create(proto) as Record<string, unknown>, { a: 3, c: 4 });
    const context: Record<string, unknown> = {
      y: child,
      foo: { barBar: 1, BARbuz: 2, barBLA: 3 },
      oneStr: 'one',
      obj: {
        one: 1,
        'inner object': { three: 3 },
        mixed: { 'Hello World': 'abc', '1': 'num', '1a': 'bad', 'hello, world!': 'x' },
      },
      lookupObj: { stringLookup: 'Hello World' },
      empty: {},
    };
    const opts = {
      context,
      commands: {},
      builtinModules: [] as string[],
      editorMode: false,
    };

    expect(completeReplLine('y.', opts)).toEqual([['y.b', '', 'y.a', 'y.c'], 'y.']);
    expect(completeReplLine('foo.b', opts)).toEqual([
      ['foo.BARbuz', 'foo.barBLA', 'foo.barBar'],
      'foo.b',
    ]);
    expect(completeReplLine('obj["one"].toFi', opts)).toEqual([
      ['obj["one"].toFixed'],
      'obj["one"].toFi',
    ]);
    expect(completeReplLine('obj[`one`].toFi', opts)).toEqual([
      ['obj[`one`].toFixed'],
      'obj[`one`].toFi',
    ]);
    expect(completeReplLine('obj[oneStr].toFi', opts)).toEqual([
      ['obj[oneStr].toFixed'],
      'obj[oneStr].toFi',
    ]);
    expect(completeReplLine('obj["inner object"].th', opts)).toEqual([
      ['obj["inner object"].three'],
      'obj["inner object"].th',
    ]);
    expect(completeReplLine('obj.mixed[lookupObj.stringLookup].toLocaleU', opts)).toEqual([
      ['obj.mixed[lookupObj.stringLookup].toLocaleUpperCase'],
      'obj.mixed[lookupObj.stringLookup].toLocaleU',
    ]);
    expect(completeReplLine("obj?.['o' + 'ne']?.toFi", opts)).toEqual([
      ["obj?.['o' + 'ne']?.toFixed"],
      "obj?.['o' + 'ne']?.toFi",
    ]);
    expect(completeReplLine('[].a', opts)[0]).toContain('[].at');
    expect(completeReplLine('"".a', opts)[0]).toContain('"".at');
    expect(completeReplLine('1..toFi', opts)).toEqual([['1..toFixed'], '1..toFi']);
    expect(completeReplLine('{}.a', opts)[0]).toEqual([]);

    const emptyProtoHits = completeReplLine('empty.', opts)[0];
    expect(emptyProtoHits).toContain('empty.__proto__');
    expect(emptyProtoHits).not.toContain('empty.__defineGetter__');
    expect(emptyProtoHits).not.toContain('empty.__defineSetter__');
    const mixedHits = completeReplLine('obj.mixed.', opts)[0];
    expect(mixedHits).not.toContain('obj.mixed.1');
    expect(mixedHits).not.toContain('obj.mixed.1a');
    expect(mixedHits).not.toContain('obj.mixed.hello, world!');
  });

  it('never invokes getters, functions, side-effect operators, or Proxy traps', () => {
    let getterCalls = 0;
    let fnCalls = 0;
    const objWithGetter = {
      ok: { nested: 1 },
      get bad() {
        getterCalls += 1;
        return { secret: 1 };
      },
    };
    const dangerousProxy = new Proxy(
      { ok: 1 },
      {
        ownKeys() {
          throw new Error('ownKeys must not be invoked');
        },
        get() {
          throw new Error('get must not be invoked');
        },
      },
    );
    const context: Record<string, unknown> = {
      counter: 0,
      inc: () => {
        fnCalls += 1;
        return { x: 1 };
      },
      arr: [{ bar: 1 }],
      objWithGetter,
      dangerousProxy,
    };
    const opts = {
      context,
      commands: {},
      builtinModules: [] as string[],
      editorMode: false,
      isProxyFn: (value: unknown) => value === dangerousProxy,
    };

    expect(completeReplLine('objWithGetter.bad.', opts)).toEqual([[], 'objWithGetter.bad.']);
    expect(completeReplLine('objWithGetter["bad"].', opts)).toEqual([[], 'objWithGetter["bad"].']);
    expect(completeReplLine('objWithGetter.ba', opts)).toEqual([
      ['objWithGetter.bad'],
      'objWithGetter.ba',
    ]);
    expect(completeReplLine('dangerousProxy.', opts)).toEqual([[], 'dangerousProxy.']);
    expect(completeReplLine('dangerousProxy.["bad"].', opts)[0]).toEqual([]);
    expect(completeReplLine('inc().', opts)[0]).toEqual([]);
    expect(completeReplLine('arr[inc()].b', opts)[0]).toEqual([]);
    expect(completeReplLine('a=(counter+=1).', opts)[0]).toEqual([]);
    expect(getterCalls).toBe(0);
    expect(fnCalls).toBe(0);
    expect(context.counter).toBe(0);
  });

  it('skips TypedArray index scanning and collapses longest prefix in editorMode', () => {
    const buf = new Uint8Array(1_000_001) as Uint8Array & { biu?: number };
    buf.biu = 1;
    const context: Record<string, unknown> = {
      ele: buf,
      Uint8Array,
      Uint16Array,
      Infinity,
      isFinite,
    };

    const [hits] = completeReplLine('ele.', {
      context,
      commands: {},
      builtinModules: [],
      editorMode: false,
    });
    expect(hits).toContain('ele.biu');
    expect(hits).not.toContain('ele.0');
    expect(hits).not.toContain('ele.1000000');

    expect(
      completeReplLine('Uin', {
        context,
        commands: {},
        builtinModules: [],
        editorMode: true,
      }),
    ).toEqual([['Uint'], 'Uin']);

    expect(
      completeReplLine('I', {
        context,
        commands: {},
        builtinModules: [],
        editorMode: true,
      }),
    ).toEqual([[''], 'I']);
  });
});
