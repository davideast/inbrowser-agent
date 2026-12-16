import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import {
  ShellError,
  expandShellWords,
  parseShell,
  resolveRedirectFilename,
  runShellBuiltin,
  shellEntry,
  shellTarget,
} from '../../src/shell';
import { runShell } from '../../src/shell-runner';

const fakeFs = (files: Record<string, { content?: string; mode?: number }> = {}) =>
  ({
    statSync(filename: string) {
      if (!Object.hasOwn(files, filename)) {
        throw Object.assign(new Error(`ENOENT: ${filename}`), { code: 'ENOENT' });
      }
      return {
        isFile: () => true,
        isDirectory: () => false,
      };
    },
    accessSync(filename: string) {
      const entry = files[filename];
      if (!entry) throw Object.assign(new Error(`ENOENT: ${filename}`), { code: 'ENOENT' });
      if (((entry.mode ?? 0o755) & 0o100) === 0) {
        throw Object.assign(new Error(`EACCES: ${filename}`), { code: 'EACCES' });
      }
    },
    readFileSync(filename: string) {
      return files[filename]?.content ?? '';
    },
  }) as unknown as Parameters<typeof shellEntry>[3];

describe('shell parameter expansion and ulimit parity', () => {
  it('expands $VAR and ${VAR} across unquoted and double-quoted words while preserving single quotes', () => {
    const program = parseShell([
      '-c',
      '"${BIN}" --abort-on-uncaught-exception "${SCRIPT}" $EMPTY $MULTI "a\\$NO" \'${LITERAL}\' "$EMPTY"',
    ]);
    const expanded = expandShellWords(program[0]!, {
      BIN: '/bin/node',
      SCRIPT: '/work/space path/test.js',
      EMPTY: '',
      MULTI: 'one  two\tthree',
      NO: 'nope',
      LITERAL: 'ignored',
    });
    expect(expanded).toEqual([
      '/bin/node',
      '--abort-on-uncaught-exception',
      '/work/space path/test.js',
      'one',
      'two',
      'three',
      'a$NO',
      '${LITERAL}',
      '',
    ]);
  });

  it('expands assignments left-to-right and keeps assignment RHS free of field splitting', () => {
    const env: Record<string, unknown> = { PATH: '/bin', SRC: 'a  b' };
    const program = parseShell(['-c', 'COPY=$SRC OUT="${COPY}!" /bin/node "${OUT}"']);
    const argv = shellEntry(program[0]!, '/app', env, fakeFs());
    expect(env.COPY).toBe('a  b');
    expect(env.OUT).toBe('a  b!');
    expect(argv).toEqual(['a  b!']);
  });

  it('expands redirect targets and rejects ambiguous unquoted redirects', () => {
    const program = parseShell(['-c', '/bin/node app.js > "$OUT_FILE" 2> $ERR_MULTI']);
    expect(resolveRedirectFilename(program[0]!.redirects[0]!, { OUT_FILE: '/tmp/a b.log' })).toBe(
      '/tmp/a b.log',
    );
    expect(() =>
      resolveRedirectFilename(program[0]!.redirects[1]!, { ERR_MULTI: 'x y' }),
    ).toThrowError(ShellError);
    expect(() => resolveRedirectFilename(program[0]!.redirects[1]!, {})).toThrowError(ShellError);
  });

  it('keeps rejecting unsupported expansions and unterminated braces', () => {
    for (const bad of ['echo $(id)', 'echo `id`', 'echo $1', 'echo $?', 'echo ${FOO:-bar}']) {
      expect(() => parseShell(['-c', bad])).toThrowError(ShellError);
    }
    expect(() => parseShell(['-c', 'echo ${UNCLOSED'])).toThrow(/Unterminated/);
  });

  it('supports ulimit -c 0 builtin forms and rejects unsupported flags', () => {
    expect(runShellBuiltin(['ulimit', '-c', '0'])).toEqual({ status: 0, stdout: '' });
    expect(runShellBuiltin(['ulimit', '-H', '-c', '0'])).toEqual({ status: 0, stdout: '' });
    expect(runShellBuiltin(['ulimit', '-Sc', '0'])).toEqual({ status: 0, stdout: '' });
    expect(runShellBuiltin(['ulimit', '-c'])).toEqual({ status: 0, stdout: '0\n' });
    expect(runShellBuiltin(['/bin/node', 'a.js'])).toBeUndefined();
    expect(() => runShellBuiltin(['ulimit', '-v', '1024'])).toThrowError(ShellError);
    expect(() => runShellBuiltin(['ulimit', '-c', 'unlimited'])).toThrowError(ShellError);
  });

  it('executes ulimit -c 0 && escaped child and maps SIGABRT close signal to exit 134', async () => {
    const program = parseShell(['-c', 'ulimit -c 0 && "${ESCAPED_0}" "${ESCAPED_1}" child']);
    const spawnedCalls: Array<{ file: string; args: unknown[] }> = [];
    const stubSpawn = ((file: string, args: unknown[]) => {
      spawnedCalls.push({ file, args });
      const child = Object.assign(new EventEmitter(), {
        stdin: null,
        stdout: null,
        stderr: null,
        exitCode: null as number | null,
        signalCode: null as string | null,
        kill: () => true,
      });
      queueMicrotask(() => {
        child.signalCode = 'SIGABRT';
        child.emit('spawn');
        child.emit('close', null, 'SIGABRT');
      });
      return child;
    }) as unknown as Parameters<typeof runShell>[4];

    const status = await runShell(
      program,
      '/work',
      { PATH: '/bin', ESCAPED_0: '/bin/node', ESCAPED_1: '/work/test.js' },
      fakeFs(),
      stubSpawn,
      () => {},
    );
    expect(status).toBe(134);
    expect(spawnedCalls).toEqual([{ file: 'node', args: ['/work/test.js', 'child'] }]);
  });

  it('resolves POSIX builtins in shellTarget and spawns builtin virtual paths in pipelines', async () => {
    const program = parseShell(['-c', 'echo bar | cat']);
    expect(shellTarget(program[0]!, '/work', { PATH: '/bin' }, fakeFs())).toEqual({
      kind: 'posix',
      name: 'echo',
      argv: ['bar'],
    });
    expect(shellTarget(program[1]!, '/work', { PATH: '/bin' }, fakeFs())).toEqual({
      kind: 'posix',
      name: 'cat',
      argv: [],
    });

    const spawned: Array<{ file: string; args: unknown[] }> = [];
    const stubSpawn = ((file: string, args: unknown[]) => {
      spawned.push({ file, args });
      const child = Object.assign(new EventEmitter(), {
        stdin: Object.assign(new EventEmitter(), { write: () => true, end: () => {} }),
        stdout: Object.assign(new EventEmitter(), { pipe: () => {}, destroy: () => {} }),
        stderr: Object.assign(new EventEmitter(), { destroy: () => {} }),
        exitCode: null as number | null,
        signalCode: null as string | null,
        kill: () => true,
      });
      queueMicrotask(() => {
        child.exitCode = 0;
        child.emit('spawn');
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as Parameters<typeof runShell>[4];

    const exit = await runShell(program, '/work', { PATH: '/bin' }, fakeFs(), stubSpawn, () => {});
    expect(exit).toBe(0);
    expect(spawned).toEqual([
      { file: '/bin/echo', args: ['bar'] },
      { file: '/bin/cat', args: [] },
    ]);
  });
});
