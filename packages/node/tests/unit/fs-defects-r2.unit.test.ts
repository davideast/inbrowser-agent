import { describe, expect, it } from 'vitest';
import { createOpen } from '../../src/file-handle';
import { createFs } from '../../src/fs';
import type { Syscalls } from '../../src/protocol';

function mockSyscalls(fn: (op: string, args: unknown[]) => unknown): Syscalls {
  return {
    call(op: string, args: unknown[] = []) {
      return fn(op, args);
    },
  } as unknown as Syscalls;
}

describe('Node 24 fs defect fixes and FileHandle methods', () => {
  it('returns false from existsSync for non-path inputs without issuing syscalls', () => {
    const calls: Array<[string, unknown[]]> = [];
    const sys = mockSyscalls((op, args) => {
      calls.push([op, args]);
      return op === 'fs.existsSync' && args[0] === '/work/ok.txt';
    });
    const fs = createFs(sys, () => '/work');
    expect(fs.existsSync(123)).toBe(false);
    expect(fs.existsSync(null)).toBe(false);
    expect(fs.existsSync(undefined)).toBe(false);
    expect(fs.existsSync({})).toBe(false);
    expect(fs.existsSync('')).toBe(false);
    expect(fs.existsSync('/work/ok\0.txt')).toBe(false);
    expect(fs.existsSync(new URL('https://example.com/ok.txt'))).toBe(false);
    expect(fs.existsSync(new URL('file:///work/a%00b'))).toBe(false);
    expect(calls).toHaveLength(0);

    expect(fs.existsSync('ok.txt')).toBe(true);
    expect(fs.existsSync(Buffer.from('ok.txt'))).toBe(true);
    expect(fs.existsSync(new TextEncoder().encode('ok.txt'))).toBe(true);
    expect(fs.existsSync(new URL('file:///work/ok.txt'))).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it('preserves per-entry parentPath on recursive readdirSync and maps relative prefixes', () => {
    const sys = mockSyscalls((op) => {
      if (op === 'fs.readdirSync') {
        return [
          { name: 'a.txt', mode: 0o100644, parentPath: '/work/g' },
          { name: 'b.txt', mode: 0o100644, parentPath: '/work/g/sub' },
          { name: 'c.txt', mode: 0o100644, parentPath: '/work/g/sub/deep' },
        ];
      }
      return undefined;
    });
    const fs = createFs(sys, () => '/work');
    const abs = fs.readdirSync('/work/g', { recursive: true, withFileTypes: true }) as Array<{
      name: string;
      parentPath: string;
    }>;
    expect(abs.map((e) => [e.name, e.parentPath])).toEqual([
      ['a.txt', '/work/g'],
      ['b.txt', '/work/g/sub'],
      ['c.txt', '/work/g/sub/deep'],
    ]);

    const rel = fs.readdirSync('g', { recursive: true, withFileTypes: true }) as Array<{
      name: string;
      parentPath: string;
    }>;
    expect(rel.map((e) => [e.name, e.parentPath])).toEqual([
      ['a.txt', 'g'],
      ['b.txt', 'g/sub'],
      ['c.txt', 'g/sub/deep'],
    ]);

    const trail = fs.readdirSync('g/', { recursive: true, withFileTypes: true }) as Array<{
      name: string;
      parentPath: string;
    }>;
    expect(trail.map((e) => [e.name, e.parentPath])).toEqual([
      ['a.txt', 'g/'],
      ['b.txt', 'g/sub'],
      ['c.txt', 'g/sub/deep'],
    ]);
  });

  it('maps recursive mkdirSync first-created path back to relative caller prefixes', () => {
    const returns: Record<string, string | undefined> = {
      '/work/r1/r2/r3': '/work/r1',
      '/work/./d1/./d2': '/work/./d1',
      '/work/r1/../dd1/dd2': '/work/r1/../dd1',
      '/work/abs/sub/': '/work/abs',
      '/work/existing': undefined,
    };
    const sys = mockSyscalls((op, args) => {
      if (op === 'fs.statSync') return { mode: 0o040755 };
      if (op === 'fs.mkdirSync') return returns[String(args[0])];
      return undefined;
    });
    const fs = createFs(sys, () => '/work');
    expect(fs.mkdirSync('r1/r2/r3', { recursive: true })).toBe('r1');
    expect(fs.mkdirSync('./d1/./d2', { recursive: true })).toBe('./d1');
    expect(fs.mkdirSync('r1/../dd1/dd2', { recursive: true })).toBe('r1/../dd1');
    expect(fs.mkdirSync('/work/abs/sub/', { recursive: true })).toBe('/work/abs');
    expect(fs.mkdirSync('existing', { recursive: true })).toBeUndefined();
  });

  it('implements FileHandle write, writeFile, appendFile, chmod, chown, utimes, sync, and datasync', async () => {
    const log: Array<[string, unknown[]]> = [];
    let closed = false;
    const mockFs: Record<string, (...args: unknown[]) => unknown> = {
      openSync: () => 7,
      closeSync: () => {
        closed = true;
      },
      writeSync: (...args) => {
        log.push(['writeSync', args]);
        return typeof args[1] === 'string' ? args[1].length : Number(args[3]);
      },
      writeFileSync: (...args) => {
        log.push(['writeFileSync', args]);
      },
      appendFileSync: (...args) => {
        log.push(['appendFileSync', args]);
      },
      fchmodSync: (...args) => {
        log.push(['fchmodSync', args]);
      },
      fchownSync: (...args) => {
        log.push(['fchownSync', args]);
      },
      futimesSync: (...args) => {
        log.push(['futimesSync', args]);
      },
      fsyncSync: (...args) => {
        log.push(['fsyncSync', args]);
      },
      fdatasyncSync: (...args) => {
        log.push(['fdatasyncSync', args]);
      },
    };
    const open = createOpen(mockFs);
    const fh = await open('/work/file.txt', 'w+');

    const buf = Buffer.from('abcdef');
    const r1 = await fh.write(buf, { offset: 1, length: 3, position: 2 });
    expect(Object.getPrototypeOf(r1)).toBeNull();
    expect(r1).toEqual({ bytesWritten: 3, buffer: buf });

    const r2 = await fh.write(buf, 2, null, null);
    expect(r2.bytesWritten).toBe(4);

    const r3 = await fh.write('hi', 0, 'utf8');
    expect(Object.getPrototypeOf(r3)).toBeNull();
    expect(r3).toEqual({ bytesWritten: 2, buffer: 'hi' });

    await expect(fh.write(123)).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_TYPE' });

    await fh.writeFile('data', 'utf8');
    await fh.appendFile('more');
    await fh.chmod(0o640);
    await fh.chown(1000, 1000);
    await fh.utimes(10, 20);
    await fh.sync();
    await fh.datasync();
    await fh.close();
    expect(closed).toBe(true);

    // Node's FileHandle writeFile/appendFile encode and chunk through fd writes.
    expect(log.map(([op]) => op)).toEqual([
      'writeSync',
      'writeSync',
      'writeSync',
      'writeSync',
      'writeSync',
      'fchmodSync',
      'fchownSync',
      'futimesSync',
      'fsyncSync',
      'fdatasyncSync',
    ]);
    expect(Buffer.from(log[3]![1][1] as Uint8Array).toString('utf8')).toBe('data');
    expect(Buffer.from(log[4]![1][1] as Uint8Array).toString('utf8')).toBe('more');

    await expect(fh.write(buf)).rejects.toMatchObject({ code: 'EBADF', syscall: 'write' });
    await expect(fh.writeFile('x')).rejects.toMatchObject({ code: 'EBADF', syscall: 'writeFile' });
    await expect(fh.appendFile('x')).rejects.toMatchObject({ code: 'EBADF', syscall: 'writeFile' });
    await expect(fh.chmod(0o644)).rejects.toMatchObject({ code: 'EBADF', syscall: 'fchmod' });
    await expect(fh.chown(0, 0)).rejects.toMatchObject({ code: 'EBADF', syscall: 'fchown' });
    await expect(fh.utimes(1, 2)).rejects.toMatchObject({ code: 'EBADF', syscall: 'futimes' });
    await expect(fh.sync()).rejects.toMatchObject({ code: 'EBADF', syscall: 'fsync' });
    await expect(fh.datasync()).rejects.toMatchObject({ code: 'EBADF', syscall: 'fdatasync' });
  });
});
