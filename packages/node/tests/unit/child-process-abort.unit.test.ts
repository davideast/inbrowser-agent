import { describe, expect, it } from 'vitest';
import {
  ChildProcess,
  normalizeSpawnSpec,
  resolveSpawnTarget,
  sanitizeKillSignal,
  validateKillSignal,
} from '../../src/child-process';
import { markHandleStream, normalizeStdio } from '../../src/child-stdio';

const defaults = () => ({ cwd: '/app', env: { PATH: '/bin' }, execArgv: [] as string[] });

describe('child-process AbortSignal and option validation', () => {
  it('accepts valid AbortSignal instances and forwards signal on normalized spawn specs', () => {
    const controller = new AbortController();
    const { spec } = normalizeSpawnSpec('echo', ['hi'], { signal: controller.signal }, defaults);
    expect(spec.signal).toBe(controller.signal);

    const { spec: omitted } = normalizeSpawnSpec('echo', ['hi'], { signal: undefined }, defaults);
    expect(omitted.signal).toBeUndefined();
  });

  it('rejects non-AbortSignal values with ERR_INVALID_ARG_TYPE', () => {
    for (const bad of [{}, () => {}, 'abort', 123, null]) {
      let caught: unknown;
      try {
        normalizeSpawnSpec('echo', ['hi'], { signal: bad }, defaults);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error & { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
    }
  });

  it('validates killSignal names/numbers and rejects invalid detached/windowsHide/uid types', () => {
    expect(validateKillSignal('sigkill')).toBe('SIGKILL');
    expect(validateKillSignal(1)).toBe('SIGHUP');
    expect(validateKillSignal('SIGIOT')).toBe('SIGIOT');
    expect(sanitizeKillSignal('sigterm')).toBe('SIGTERM');
    expect(() => validateKillSignal(0)).toThrow(/Unknown signal/);
    expect(() => validateKillSignal(Number.NaN)).toThrow(/Unknown signal/);
    expect(() => validateKillSignal('SIGNOTREAL')).toThrow(/Unknown signal/);

    expect(
      normalizeSpawnSpec('echo', [], { detached: null, windowsHide: null }, defaults).spec.detached,
    ).toBe(false);
    expect(() => normalizeSpawnSpec('echo', [], { windowsHide: 'no' }, defaults)).toThrowError(
      TypeError,
    );
    for (const badId of [Number.NaN, 1.5, 2 ** 31, '1000']) {
      let err: unknown;
      try {
        normalizeSpawnSpec('echo', [], { uid: badId }, defaults);
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error & { code?: string }).code).toBe('ERR_INVALID_ARG_TYPE');
    }

    const cp = new ChildProcess();
    expect(cp.pid).toBeUndefined();
    expect(cp.kill()).toBe(false);
    const disposeSym =
      typeof Symbol.dispose === 'symbol' ? Symbol.dispose : Symbol.for('nodejs.dispose');
    const disposeMethod = Reflect.get(cp, disposeSym) as (() => void) | undefined;
    expect(typeof disposeMethod).toBe('function');
    disposeMethod?.call(cp);
    expect(cp.killed).toBe(false);
    expect(() => cp.spawn(null)).toThrow(/must be of type object/);
    expect(() =>
      cp.spawn({ envPairs: null, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }),
    ).toThrow(/options\.envPairs/);
    expect(() => cp.spawn({ args: 'bad', file: '/bin/node' })).toThrow(/options\.args/);
  });

  it('validates serialization, emits DEP0190 for shell args, enumerates proto env, and resolves POSIX builtins', () => {
    for (const bad of [null, 42, Number.POSITIVE_INFINITY, 'foo']) {
      let err: unknown;
      try {
        normalizeSpawnSpec('/bin/node', [], { serialization: bad }, defaults);
      } catch (caught) {
        err = caught;
      }
      expect((err as Error & { code?: string }).code).toBe('ERR_INVALID_ARG_VALUE');
      expect((err as Error).message).toContain("The property 'options.serialization'");
    }
    expect(
      normalizeSpawnSpec('/bin/node', [], { serialization: 'advanced' }, defaults).spec
        .serialization,
    ).toBe('advanced');

    let warned = 0;
    const shellWithArgs = normalizeSpawnSpec(
      'echo',
      ['foo'],
      { encoding: 'utf8', shell: true },
      defaults,
      undefined,
      () => {
        warned++;
      },
    );
    expect(warned).toBe(1);
    expect(shellWithArgs.spec.effectiveFile).toBe('/bin/sh');
    expect(shellWithArgs.spec.effectiveArgs).toEqual(['-c', 'echo foo']);

    normalizeSpawnSpec('echo foo', [], { shell: true }, defaults, undefined, () => {
      warned++;
    });
    expect(warned).toBe(1);

    const protoEnv = Object.setPrototypeOf(
      { HELLO: 'world', NULL: null, UNDEF: undefined },
      {
        FOO: 'bar',
      },
    );
    const envSpec = normalizeSpawnSpec('env', [], { env: protoEnv }, defaults);
    expect(envSpec.spec.env).toEqual({ HELLO: 'world', NULL: 'null', FOO: 'bar' });

    const fakeFs = (existing: Set<string>) =>
      ({
        statSync(target: unknown) {
          const p = String(target);
          if (!existing.has(p)) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          return { isFile: () => true, isDirectory: () => false };
        },
        accessSync() {},
        readFileSync: () => '#!/bin/node\n',
      }) as unknown as Parameters<typeof resolveSpawnTarget>[4];

    expect(resolveSpawnTarget('/usr/bin/env', [], '/work', {}, fakeFs(new Set()))).toEqual({
      ok: true,
      command: 'posix',
      args: ['env'],
    });
    expect(resolveSpawnTarget('cat', ['a.txt'], '/work', { PATH: '' }, fakeFs(new Set()))).toEqual({
      ok: false,
      code: 'ENOENT',
      errno: -2,
    });
    expect(
      resolveSpawnTarget('/usr/bin/env', [], '/work', {}, fakeFs(new Set(['/usr/bin/env']))),
    ).toEqual({
      ok: true,
      command: 'node',
      args: ['/usr/bin/env'],
    });

    expect(resolveSpawnTarget('node', [], '/work', {}, fakeFs(new Set()))).toEqual({
      ok: true,
      command: 'node',
      args: [],
    });
    expect(
      resolveSpawnTarget('/bin/node', ['-', '--flag'], '/work', {}, fakeFs(new Set())),
    ).toEqual({
      ok: true,
      command: 'node',
      args: ['-', '--flag'],
    });
    expect(resolveSpawnTarget('sh', [], '/work', {}, fakeFs(new Set()))).toEqual({
      ok: true,
      command: 'sh',
      args: [],
    });
    expect(resolveSpawnTarget('/bin/sh', [], '/work', {}, fakeFs(new Set()))).toEqual({
      ok: true,
      command: 'sh',
      args: [],
    });
  });

  it('normalizes ipc in standard slots and compatible handle streams in slots 0..2', () => {
    const inspect = (v: unknown) => String(v);
    expect(normalizeStdio(['ipc', 'inherit', 'inherit'], inspect)).toEqual({
      slots: ['ignore', 'inherit', 'inherit'],
      pipes: [null, null, null],
      ipc: true,
      entries: 3,
    });
    expect(normalizeStdio(['inherit', 'ipc', 'pipe'], inspect)).toEqual({
      slots: ['inherit', 'ignore', 'pipe'],
      pipes: [null, null, null],
      ipc: true,
      entries: 3,
    });

    const readable = markHandleStream({ pipe: () => {} });
    const writable = markHandleStream({ write: () => true });
    expect(normalizeStdio([readable, writable, writable], inspect)).toEqual({
      slots: ['pipe', 'pipe', 'pipe'],
      pipes: [readable, writable, writable],
      ipc: false,
      entries: 3,
    });

    expect(() => normalizeStdio([writable, 'pipe', 'pipe'], inspect)).toThrow(/pipe stream/);
    expect(() => normalizeStdio(['pipe', readable, 'pipe'], inspect)).toThrow(/pipe stream/);
    expect(() => normalizeStdio(['pipe', 'pipe', 'pipe', readable], inspect)).toThrow(
      /pipe stream/,
    );
  });
});
