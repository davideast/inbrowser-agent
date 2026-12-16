import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import {
  isPosixBuiltinName,
  posixBuiltinVirtualPath,
  resolvePosixBuiltinCandidate,
  runPosixBuiltin,
} from '../../src/posix-builtins';

type FakeEntry = { kind: 'file'; data: Buffer | string } | { kind: 'dir' };

function createMockFs(entries: Record<string, FakeEntry>) {
  return {
    statSync(target: unknown) {
      const key = String(target);
      const entry = entries[key];
      if (!entry) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${key}'`), {
          code: 'ENOENT',
        });
      }
      return {
        isFile: () => entry.kind === 'file',
        isDirectory: () => entry.kind === 'dir',
      };
    },
    readFileSync(target: unknown) {
      const key = String(target);
      const entry = entries[key];
      if (!entry) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${key}'`), {
          code: 'ENOENT',
        });
      }
      if (entry.kind === 'dir') {
        throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read`), {
          code: 'EISDIR',
        });
      }
      return typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    },
    readdirSync(target: unknown) {
      const key = String(target);
      const prefix = key === '/' ? '/' : `${key}/`;
      const names = new Set<string>();
      for (const pathKey of Object.keys(entries)) {
        if (!pathKey.startsWith(prefix) || pathKey === key) continue;
        const rest = pathKey.slice(prefix.length);
        const slash = rest.indexOf('/');
        names.add(slash === -1 ? rest : rest.slice(0, slash));
      }
      return Array.from(names);
    },
    realpathSync(target: unknown) {
      return String(target);
    },
  } as unknown as Parameters<typeof runPosixBuiltin>[2]['fs'];
}

function collectOutputs() {
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  return {
    writeStdout(chunk: string | Uint8Array) {
      outChunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    },
    writeStderr(chunk: string | Uint8Array) {
      errChunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    },
    stdoutText: () => Buffer.concat(outChunks).toString('utf8'),
    stdoutBytes: () => Buffer.concat(outChunks),
    stderrText: () => Buffer.concat(errChunks).toString('utf8'),
  };
}

describe('posix-builtins', () => {
  it('resolves canonical virtual POSIX builtin paths only', () => {
    expect(isPosixBuiltinName('pwd')).toBe(true);
    expect(isPosixBuiltinName('grep')).toBe(false);
    expect(posixBuiltinVirtualPath('pwd')).toBe('/bin/pwd');
    expect(posixBuiltinVirtualPath('env')).toBe('/usr/bin/env');
    expect(resolvePosixBuiltinCandidate('/bin/pwd')).toBe('pwd');
    expect(resolvePosixBuiltinCandidate('/usr/bin/env')).toBe('env');
    expect(resolvePosixBuiltinCandidate('/bin/cat')).toBe('cat');
    expect(resolvePosixBuiltinCandidate('/usr/bin/ls')).toBe('ls');
    expect(resolvePosixBuiltinCandidate('/tmp/cat')).toBeUndefined();
  });

  it('implements pwd and echo including -n and invalid option checks', async () => {
    const fs = createMockFs({ '/work': { kind: 'dir' } });
    const pwdOut = collectOutputs();
    expect(
      await runPosixBuiltin('pwd', [], {
        cwd: '/work',
        env: {},
        fs,
        ...pwdOut,
      }),
    ).toBe(0);
    expect(pwdOut.stdoutText()).toBe('/work\n');
    expect(pwdOut.stderrText()).toBe('');

    const echoOut = collectOutputs();
    expect(
      await runPosixBuiltin('echo', ['hello', 'world'], {
        cwd: '/work',
        env: {},
        fs,
        ...echoOut,
      }),
    ).toBe(0);
    expect(echoOut.stdoutText()).toBe('hello world\n');

    const echoNoNl = collectOutputs();
    expect(
      await runPosixBuiltin('echo', ['-n', 'raw'], {
        cwd: '/work',
        env: {},
        fs,
        ...echoNoNl,
      }),
    ).toBe(0);
    expect(echoNoNl.stdoutText()).toBe('raw');
  });

  it('implements cat for files, stdin streaming, binary bytes, and missing files', async () => {
    const binData = Uint8Array.from([0x00, 0xff, 0x10, 0x20]);
    const fs = createMockFs({
      '/work': { kind: 'dir' },
      '/work/a.txt': { kind: 'file', data: 'alpha-' },
      '/work/b.bin': { kind: 'file', data: Buffer.from(binData) },
    });

    const fileOut = collectOutputs();
    expect(
      await runPosixBuiltin('cat', ['a.txt', 'b.bin'], {
        cwd: '/work',
        env: {},
        fs,
        ...fileOut,
      }),
    ).toBe(0);
    expect(fileOut.stdoutBytes()).toEqual(
      Buffer.concat([Buffer.from('alpha-'), Buffer.from(binData)]),
    );

    const errOut = collectOutputs();
    expect(
      await runPosixBuiltin('cat', ['missing.txt', 'a.txt'], {
        cwd: '/work',
        env: {},
        fs,
        ...errOut,
      }),
    ).toBe(1);
    expect(errOut.stdoutText()).toBe('alpha-');
    expect(errOut.stderrText()).toContain('cat: missing.txt:');

    const stdin = new EventEmitter();
    const pipeOut = collectOutputs();
    const catPromise = runPosixBuiltin('cat', [], {
      cwd: '/work',
      env: {},
      fs,
      stdin,
      ...pipeOut,
    });
    queueMicrotask(() => {
      stdin.emit('data', Buffer.from('hello '));
      stdin.emit('data', Buffer.from('stdin'));
      stdin.emit('end');
    });
    expect(await catPromise).toBe(0);
    expect(pipeOut.stdoutText()).toBe('hello stdin');
  });

  it('implements env printing, overrides, nested builtin dispatch, and external delegation', async () => {
    const fs = createMockFs({ '/work': { kind: 'dir' } });
    const out1 = collectOutputs();
    expect(
      await runPosixBuiltin('env', ['-u', 'DROP', 'FOO=1', 'KEEP=2'], {
        cwd: '/work',
        env: { PATH: '/bin', DROP: 'gone', KEEP: 'old' },
        fs,
        ...out1,
      }),
    ).toBe(0);
    expect(out1.stdoutText()).toContain('PATH=/bin\n');
    expect(out1.stdoutText()).toContain('FOO=1\n');
    expect(out1.stdoutText()).toContain('KEEP=2\n');
    expect(out1.stdoutText()).not.toContain('DROP=');

    const badOrder = collectOutputs();
    expect(
      await runPosixBuiltin('env', ['FOO=1', '-u', 'DROP'], {
        cwd: '/work',
        env: { PATH: '/bin', DROP: 'gone' },
        fs,
        ...badOrder,
      }),
    ).toBe(127);
    expect(badOrder.stderrText()).toContain("env: '-u':");

    const out2 = collectOutputs();
    expect(
      await runPosixBuiltin('env', ['-i', 'X=9', 'pwd'], {
        cwd: '/work',
        env: { PATH: '/bin', OLD: 'val' },
        fs,
        ...out2,
      }),
    ).toBe(0);
    expect(out2.stdoutText()).toBe('/work\n');

    const spawned: Array<{ cmd: string; args: string[]; env: Record<string, string> }> = [];
    const out3 = collectOutputs();
    expect(
      await runPosixBuiltin('env', ['ADDED=yes', 'node', 'app.js', '--flag'], {
        cwd: '/work',
        env: { PATH: '/bin' },
        fs,
        ...out3,
        spawn: async (cmd, args, env) => {
          spawned.push({ cmd, args, env });
          return 0;
        },
      }),
    ).toBe(0);
    expect(spawned).toEqual([
      { cmd: 'node', args: ['app.js', '--flag'], env: { PATH: '/bin', ADDED: 'yes' } },
    ]);
  });

  it('implements sleep intervals and ls sorting/filtering', async () => {
    const fs = createMockFs({
      '/work': { kind: 'dir' },
      '/work/b.txt': { kind: 'file', data: 'b' },
      '/work/a.txt': { kind: 'file', data: 'a' },
      '/work/.hidden': { kind: 'file', data: 'h' },
    });

    const sleepZero = collectOutputs();
    expect(
      await runPosixBuiltin('sleep', ['0'], {
        cwd: '/work',
        env: {},
        fs,
        ...sleepZero,
      }),
    ).toBe(0);

    const sleepDelays: number[] = [];
    const sleepUnit = collectOutputs();
    expect(
      await runPosixBuiltin('sleep', ['0.25s', '1s'], {
        cwd: '/work',
        env: {},
        fs,
        ...sleepUnit,
        setTimeout: (cb, ms) => {
          sleepDelays.push(ms);
          cb();
          return 1;
        },
      }),
    ).toBe(0);
    expect(sleepDelays).toEqual([1250]);

    const badSleep = collectOutputs();
    expect(
      await runPosixBuiltin('sleep', ['nope'], {
        cwd: '/work',
        env: {},
        fs,
        ...badSleep,
      }),
    ).toBe(1);
    expect(badSleep.stderrText()).toContain('invalid time interval');

    const lsDefault = collectOutputs();
    expect(
      await runPosixBuiltin('ls', [], {
        cwd: '/work',
        env: {},
        fs,
        ...lsDefault,
      }),
    ).toBe(0);
    expect(lsDefault.stdoutText()).toBe('a.txt\nb.txt\n');

    const lsAll = collectOutputs();
    expect(
      await runPosixBuiltin('ls', ['-a'], {
        cwd: '/work',
        env: {},
        fs,
        ...lsAll,
      }),
    ).toBe(0);
    expect(lsAll.stdoutText()).toBe('.\n..\n.hidden\na.txt\nb.txt\n');
  });
});
