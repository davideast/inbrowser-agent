import { describe, expect, it } from 'vitest';
import { createFs } from '../../src/fs';
import { createMisc } from '../../src/fs-misc';
import { createHttp } from '../../src/http';
import { isValidHeaderName, isValidHeaderValue } from '../../src/http-common';
import type { Syscalls } from '../../src/protocol';

describe('Node v24.23.0 fs and http parity polish', () => {
  it('mkdtempDisposableSync and mkdtempDisposable match prototype, chdir cleanup, hex encoding, and buffer rejection', async () => {
    const created: string[] = [];
    const removed: Array<{ target: unknown; opts: unknown }> = [];
    let currentCwd = '/work';
    const mockFs: Record<string, (...args: unknown[]) => unknown> = {
      mkdirSync: (target: unknown) => {
        created.push(String(target));
      },
      rmSync: (target: unknown, opts: unknown) => {
        removed.push({ target, opts });
      },
      ftruncateSync: () => {},
    };
    const misc = createMisc(
      mockFs,
      () => false,
      () => currentCwd,
      () => {},
    );

    const syncDir = misc.mkdtempDisposableSync('rel-');
    expect(Object.getPrototypeOf(syncDir)).toBe(Object.prototype);
    expect(syncDir.path.startsWith('rel-')).toBe(true);
    expect(syncDir.remove).not.toBe(syncDir[Symbol.dispose]);
    currentCwd = '/elsewhere';
    const { remove: detachedSync } = syncDir;
    expect(detachedSync()).toBeUndefined();
    expect(syncDir[Symbol.dispose]()).toBeUndefined();
    expect(removed[0]).toEqual({
      target: `/work/${syncDir.path}`,
      opts: { recursive: true, force: true },
    });

    // Non-utf8 encoding still removes the raw directory name.
    currentCwd = '/work';
    const hexDir = misc.mkdtempDisposableSync('hx-', 'hex');
    const rawHex = created[created.length - 1];
    expect(hexDir.path).toBe(Buffer.from(rawHex!).toString('hex'));
    hexDir.remove();
    expect(removed[removed.length - 1]?.target).toBe(`/work/${rawHex}`);

    // 'buffer' encoding rejects before calling mkdirSync.
    const countBefore = created.length;
    expect(() => misc.mkdtempDisposableSync('buf-', 'buffer')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    await expect(
      misc.promises.mkdtempDisposable('buf-', { encoding: 'buffer' }),
    ).rejects.toMatchObject({
      code: 'ERR_INVALID_ARG_TYPE',
    });
    expect(created.length).toBe(countBefore);

    const asyncDir = (await misc.promises.mkdtempDisposable('arel-')) as {
      path: string;
      remove(): Promise<void>;
      [Symbol.asyncDispose](): Promise<void>;
    };
    expect(Object.getPrototypeOf(asyncDir)).toBeNull();
    expect(asyncDir.remove).not.toBe(asyncDir[Symbol.asyncDispose]);
    currentCwd = '/moved';
    await expect(asyncDir[Symbol.asyncDispose]()).resolves.toBeUndefined();
    expect(removed[removed.length - 1]).toEqual({
      target: `/work/${asyncDir.path}`,
      opts: { recursive: true, force: true },
    });
  });

  it('openAsBlob on directory normalizes slice contentType and clamps slice size per File API', async () => {
    const mockFs: Record<string, (...args: unknown[]) => unknown> = {
      statSync: () => ({ isDirectory: () => true, size: 4096 }),
      ftruncateSync: () => {},
    };
    const misc = createMisc(
      mockFs,
      () => false,
      () => '/work',
      () => {},
    );
    const blob = await misc.openAsBlob('/work/dir', { type: 'Text/Plain' });
    expect(blob.type).toBe('Text/Plain');
    expect(blob.size).toBe(4096);

    const sl = blob.slice(0, 1, 'App/X');
    expect(sl.type).toBe('app/x');
    expect(sl.size).toBe(1);
    await expect(sl.text()).rejects.toMatchObject({ name: 'NotReadableError' });

    expect(blob.slice(-10, 4096, 'TEXT/HTML').size).toBe(10);
    expect(blob.slice(-10, 4096, 'TEXT/HTML').type).toBe('text/html');
    expect(blob.slice(-10, 100).size).toBe(0);
    expect(blob.slice(10, 5).size).toBe(0);
    expect(blob.slice(0, 2, 'bad\x01type').type).toBe('');
    expect(blob.slice().size).toBe(4096);
    expect(blob.slice().type).toBe('');
  });

  it('readFileSync on directory path or fd throws EISDIR with syscall read and no path', () => {
    let closed = 0;
    const sys = {
      call: (op: string) => {
        if (op === 'fs.readFileSync') {
          throw Object.assign(new Error('EISDIR: illegal operation on a directory, read'), {
            code: 'EISDIR',
            errno: -21,
            syscall: 'read',
          });
        }
        if (op === 'fs.fstatSync') return { mode: 0o040755, size: 4096 };
        if (op === 'fs.closeSync') {
          closed++;
          return undefined;
        }
        throw new Error(`unexpected ${op}`);
      },
    } as unknown as Syscalls;
    const fs = createFs(sys, () => '/work');
    for (const target of ['/work/dir', 7]) {
      let caught: (Error & { code?: string; syscall?: string }) | undefined;
      try {
        fs.readFileSync(target);
      } catch (err) {
        caught = err as Error & { code?: string; syscall?: string };
      }
      expect(caught?.code).toBe('EISDIR');
      expect(caught?.syscall).toBe('read');
      expect(caught && 'path' in caught).toBe(false);
    }
    expect(closed).toBe(0);
  });

  it('http.isValidHeaderName, http.isValidHeaderValue, and WebSocket/event globals match Node 24', () => {
    expect(isValidHeaderName.length).toBe(1);
    expect(isValidHeaderValue.length).toBe(2);

    expect(isValidHeaderName('Content-Type')).toBe(true);
    expect(isValidHeaderName('!')).toBe(true);
    expect(isValidHeaderName('')).toBe(false);
    expect(isValidHeaderName('bad space')).toBe(false);
    expect(isValidHeaderName('bad:colon')).toBe(false);
    expect(isValidHeaderName(123)).toBe(false);
    expect(isValidHeaderName(Symbol('s'))).toBe(false);

    expect(isValidHeaderValue('hello')).toBe(true);
    expect(isValidHeaderValue('a\tb')).toBe(true);
    expect(isValidHeaderValue('latin\xff')).toBe(true);
    expect(isValidHeaderValue(123)).toBe(true);
    expect(isValidHeaderValue(null)).toBe(true);
    expect(isValidHeaderValue(undefined)).toBe(false);
    expect(isValidHeaderValue(Symbol('s'))).toBe(false);
    expect(isValidHeaderValue('a\r\nb')).toBe(false);
    expect(isValidHeaderValue('a\x01b')).toBe(false);
    expect(isValidHeaderValue('a\x7fb')).toBe(false);
    expect(isValidHeaderValue('uni\u0100')).toBe(false);

    expect(isValidHeaderValue('a\x01b', { httpValidation: 'relaxed' })).toBe(true);
    expect(isValidHeaderValue('a\x7fb', { httpValidation: 'relaxed' })).toBe(true);
    expect(isValidHeaderValue('a\x00b', { httpValidation: 'relaxed' })).toBe(false);
    expect(isValidHeaderValue('a\nb', { httpValidation: 'relaxed' })).toBe(false);
    expect(isValidHeaderValue('a\rb', { httpValidation: 'relaxed' })).toBe(false);
    expect(isValidHeaderValue('uni\u0100', { httpValidation: 'relaxed' })).toBe(false);

    expect(() => isValidHeaderValue('ok', 'bad')).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => isValidHeaderValue('ok', { httpValidation: 'nope' })).toThrowError(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );

    const httpMod = createHttp(
      { call: () => 0 } as unknown as Syscalls,
      () => {},
      () => {},
    ).module;
    expect(httpMod.isValidHeaderName).toBe(isValidHeaderName);
    expect(httpMod.isValidHeaderValue).toBe(isValidHeaderValue);
    expect(httpMod.WebSocket).toBe(Reflect.get(globalThis, 'WebSocket'));
    expect(httpMod.CloseEvent).toBe(Reflect.get(globalThis, 'CloseEvent'));
    expect(httpMod.MessageEvent).toBe(Reflect.get(globalThis, 'MessageEvent'));
  });
});
