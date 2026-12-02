import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import { createOpen } from '../../src/file-handle';
import type { createFs } from '../../src/fs';
import { createGlob } from '../../src/fs-glob';
import { createMisc } from '../../src/fs-misc';
import type { Syscalls } from '../../src/protocol';
import { createReadStreamClass } from '../../src/read-stream';
import { createWatch } from '../../src/watch';

describe('Node 24 fs conformance fixes', () => {
  it('FileHandle extends EventEmitter, supports read overloads, stat, readFile, close event order, and Symbol.asyncDispose', async () => {
    const content = Buffer.from('0123456789abcdef');
    const positions = new Map<number, number>();
    let nextFd = 7;

    const mockFs: Record<string, (...args: unknown[]) => unknown> = {
      openSync() {
        const fd = nextFd++;
        positions.set(fd, 0);
        return fd;
      },
      readSync(fd, target, offset = 0, length?: unknown, position?: unknown) {
        const fdNum = fd as number;
        const pos = position != null ? (position as number) : (positions.get(fdNum) ?? 0);
        const buf = target as Uint8Array;
        const off = offset as number;
        const len = typeof length === 'number' ? length : buf.byteLength - off;
        const avail = Math.max(0, content.byteLength - pos);
        const n = Math.min(len, avail);
        content.copy(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength), off, pos, pos + n);
        if (position == null) positions.set(fdNum, pos + n);
        return n;
      },
      readFileSync(fd, options) {
        const pos = positions.get(fd as number) ?? 0;
        const slice = content.subarray(pos);
        positions.set(fd as number, content.byteLength);
        return options === 'utf8' ? slice.toString('utf8') : Buffer.from(slice);
      },
      fstatSync() {
        return { size: content.byteLength };
      },
      closeSync(fd) {
        positions.delete(fd as number);
      },
    };

    const open = createOpen(mockFs);
    const fh = await open('/work/data.bin', 'r');
    expect(fh).toBeInstanceOf(EventEmitter);

    const optRes = await fh.read({ position: 5, length: 4 });
    expect(optRes.bytesRead).toBe(4);
    expect(Buffer.isBuffer(optRes.buffer)).toBe(true);
    expect((optRes.buffer as Buffer).subarray(0, 4).toString('utf8')).toBe('5678');

    const targetBuf = Buffer.alloc(6, 0x2e);
    const bufOptRes = await fh.read(targetBuf, { offset: 1, length: 3, position: 2 });
    expect(bufOptRes.bytesRead).toBe(3);
    expect(bufOptRes.buffer).toBe(targetBuf);
    expect(targetBuf.toString('utf8')).toBe('.234..');

    const zeroRes = await fh.read();
    expect(zeroRes.bytesRead).toBe(16);
    expect((zeroRes.buffer as Buffer).subarray(0, 16).toString('utf8')).toBe('0123456789abcdef');
    expect(await fh.stat()).toEqual({ size: 16 });

    const order: string[] = [];
    fh.on('close', () => order.push('event'));
    await fh.close().then(() => order.push('resolved'));
    await fh.close();
    expect(order).toEqual(['event', 'resolved']);
    expect(fh.fd).toBe(-1);

    const fh2 = await open('/work/data.bin', 'r');
    await fh2.read(Buffer.alloc(4), 0, 4, null);
    expect(await fh2.readFile('utf8')).toBe('456789abcdef');
    await fh2[Symbol.asyncDispose]();
    await fh2[Symbol.asyncDispose]();
    await expect(fh2.stat()).rejects.toMatchObject({ code: 'EBADF' });
  });

  it('fs.openAsBlob throws ENOENT on missing files and returns NotReadableError Blob for directories', async () => {
    const mockFs: Record<string, (...args: unknown[]) => unknown> = {
      statSync(target) {
        if (target === '/work/missing.txt') {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
        if (target === '/work/dir') {
          return { size: 64, isDirectory: () => true };
        }
        return { size: 3, isDirectory: () => false };
      },
      readFileSync() {
        return Buffer.from('abc');
      },
      linkSync() {},
    };
    const misc = createMisc(
      mockFs,
      () => false,
      () => '/work',
      () => {},
    );

    expect(() => misc.openAsBlob('/work/missing.txt')).toThrowError(
      expect.objectContaining({ code: 'ENOENT', syscall: 'stat' }),
    );

    const dirBlob = await misc.openAsBlob('/work/dir', { type: 'Text/Plain' });
    expect(dirBlob).toBeInstanceOf(Blob);
    expect(dirBlob.type).toBe('Text/Plain');
    expect(dirBlob.size).toBe(64);
    await expect(dirBlob.text()).rejects.toMatchObject({ name: 'NotReadableError' });
    await expect(dirBlob.arrayBuffer()).rejects.toMatchObject({ name: 'NotReadableError' });
    await expect(dirBlob.bytes()).rejects.toMatchObject({ name: 'NotReadableError' });
    await expect(dirBlob.slice(0, 1).text()).rejects.toMatchObject({ name: 'NotReadableError' });
    const reader = dirBlob.stream().getReader();
    await expect(reader.read()).rejects.toMatchObject({ name: 'NotReadableError' });
  });

  it('fs.ReadStream can be invoked with and without new while preserving constructor and pending getter', () => {
    const ReadStream = createReadStreamClass(
      {} as unknown as ReturnType<typeof createFs>,
      () => {},
      () => {},
    );
    const customFs = { open() {}, read() {}, close() {} };
    const withoutNew = (ReadStream as unknown as (p: string, o: object) => object)('/x', {
      fs: customFs,
    });
    expect(withoutNew).toBeInstanceOf(ReadStream);
    expect((withoutNew as { constructor: unknown }).constructor).toBe(ReadStream);
    expect((withoutNew as { pending: boolean }).pending).toBe(true);
    expect(Object.getOwnPropertyDescriptor(ReadStream.prototype, 'pending')?.get).toBeTypeOf(
      'function',
    );
  });

  it('fs.watch validates and closes on AbortSignal (deferred and pre-aborted)', async () => {
    const unwatched: number[] = [];
    let retained = 0;
    const ch = new globalThis.MessageChannel();
    const sys = {
      call(op: string, args: unknown[]) {
        if (op === 'unwatch') unwatched.push(args[0] as number);
        return undefined;
      },
    } as unknown as Syscalls;
    try {
      const watch = createWatch(
        sys,
        ch.port2,
        () => '/work',
        () => {
          retained++;
        },
        () => {
          retained--;
        },
      );
      expect(() => watch('/work', { signal: 123 })).toThrowError(
        expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
      );

      const ac1 = new AbortController();
      let closed1 = 0;
      const w1 = watch('/work', { signal: ac1.signal });
      w1.on('close', () => closed1++);
      ac1.abort();
      await Promise.resolve();
      await Promise.resolve();
      expect(closed1).toBe(1);

      const ac2 = new AbortController();
      ac2.abort();
      let closed2 = 0;
      const w2 = watch('/work', { signal: ac2.signal });
      w2.on('close', () => closed2++);
      await Promise.resolve();
      await Promise.resolve();
      expect(closed2).toBe(1);
      expect(unwatched).toHaveLength(2);
      expect(retained).toBe(0);
    } finally {
      ch.port1.close();
      ch.port2.close();
    }
  });

  it('fs.globSync matches explicit nested dotfiles and dotdirs under ** without leaking hidden files to **/*', () => {
    const tree: Record<string, Array<{ name: string; mode: number }>> = {
      '/work': [{ name: 'src', mode: 0o040755 }],
      '/work/src': [
        { name: 'nested', mode: 0o040755 },
        { name: '.dotdir', mode: 0o040755 },
      ],
      '/work/src/nested': [{ name: '.env', mode: 0o100644 }],
      '/work/src/.dotdir': [{ name: 'secret.txt', mode: 0o100644 }],
    };
    const modes: Record<string, number> = {
      '/work': 0o040755,
      '/work/src': 0o040755,
      '/work/src/nested': 0o040755,
      '/work/src/.dotdir': 0o040755,
      '/work/src/nested/.env': 0o100644,
      '/work/src/.dotdir/secret.txt': 0o100644,
    };
    const mockFs: Record<string, (...args: unknown[]) => unknown> = {
      lstatSync(p) {
        const mode = modes[p as string];
        return mode === undefined ? undefined : { mode };
      },
      readdirSync(p) {
        return tree[p as string] ?? [];
      },
    };
    const { globSync } = createGlob(
      mockFs,
      () => '/work',
      () => {},
    );
    expect(globSync('**/.env', { cwd: '/work' })).toEqual(['src/nested/.env']);
    expect(globSync('**/.dotdir/secret.txt', { cwd: '/work' })).toEqual(['src/.dotdir/secret.txt']);
    expect(globSync('**/secret.txt', { cwd: '/work' })).toEqual([]);
  });
});
