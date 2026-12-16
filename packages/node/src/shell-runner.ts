import type { createChildProcess } from './child-process';
import type { createFs } from './fs';
import { OS_SIGNALS } from './node-internal/uv-errmap';
import { posixBuiltinVirtualPath } from './posix-builtins';
import { record } from './protocol';
import {
  type ShellCommand,
  ShellError,
  expandShellWords,
  resolveRedirectFilename,
  runShellBuiltin,
  shellTarget,
} from './shell';

export async function runShell(
  program: ShellCommand[],
  cwd: string,
  environment: Record<string, unknown>,
  fs: ReturnType<typeof createFs>,
  spawn: ReturnType<typeof createChildProcess>['spawn'],
  stderr: (text: string) => void,
  stdout?: (text: string) => void,
): Promise<number> {
  const diagnostic = (error: ShellError, write = stderr) => {
    try {
      write(`sh: ${error.code}: ${error.message}\n`);
      return error.status;
    } catch (writeError) {
      if (record(writeError) && writeError.code === 'EPIPE') return 141;
      if (record(writeError) && typeof writeError.code === 'string') return error.status;
      throw writeError;
    }
  };
  let code = 0;
  for (let index = 0; index < program.length; ) {
    const first = program[index++];
    if (!first) break;
    const pipeline = [first];
    while (program[index]?.when === 'pipe') {
      const stage = program[index++];
      if (stage) pipeline.push(stage);
    }
    if (first.when === 'success' && code !== 0) continue;
    if (first.when === 'failure' && code === 0) continue;
    type SpawnedChild = ReturnType<typeof spawn>;
    type StageSlot = {
      child: SpawnedChild | null;
      exited: Promise<number>;
      closed: Promise<void>;
      cleanup: () => void;
    };
    const children: StageSlot[] = [];
    try {
      const launchChild = (
        commandFile: string,
        argv: string[],
        env: Record<string, unknown>,
        stdio: Array<string | number>,
        closeFiles: () => void,
      ): StageSlot => {
        let child: SpawnedChild;
        try {
          child = spawn(commandFile, argv, { cwd, env, stdio });
        } catch (error) {
          closeFiles();
          throw error;
        }
        let finished = false;
        // The host's spawn acknowledgement follows kernel attachment. The
        // child now owns its aliases, so the shell can close its originals.
        child.once('spawn', closeFiles);
        let markClosed!: () => void;
        const closed = new Promise<void>((resolve) => {
          markClosed = resolve;
        });
        const exited = new Promise<number>((resolve, reject) => {
          child.once('error', (error) => {
            finished = true;
            closeFiles();
            reject(error);
          });
          child.stdin?.on('error', (error) => {
            // A reader may exit before the producer finishes. Its exit status
            // still belongs to this stage; closure is propagated to the writer.
            if (!record(error) || error.code !== 'EPIPE') reject(error);
          });
          child.stdout?.on('error', reject);
          child.once('close', (status: number | null, signal: string | null) => {
            finished = true;
            closeFiles();
            markClosed();
            resolve(
              status ??
                (signal && Object.hasOwn(OS_SIGNALS, signal) ? 128 + OS_SIGNALS[signal]! : 143),
            );
          });
        });
        // Prevent unhandled rejections if a sibling rejection or sync throw
        // aborts before Promise.all or before this child's own exit arrives.
        exited.catch(() => undefined);
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          closeFiles();
          if (!finished && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Child may already have exited.
            }
          }
          try {
            child.stdout?.destroy();
          } catch {
            // Ignore.
          }
          try {
            child.stdin?.destroy();
          } catch {
            // Ignore.
          }
        };
        return { child, exited, closed, cleanup };
      };
      for (let stage = 0; stage < pipeline.length; stage++) {
        const command = pipeline[stage]!;
        const env = { ...environment };
        const stdio: Array<string | number> = [
          stage === 0 ? 'inherit' : 'pipe',
          stage === pipeline.length - 1 ? 'inherit' : 'pipe',
          'inherit',
        ];
        const opened: number[] = [];
        const closeFiles = () => {
          if (opened.length === 0) return;
          if (!fs.closeSync) throw new ShellError(1, 'EPROTO', 'Missing filesystem close');
          for (const fd of opened.splice(0)) {
            try {
              fs.closeSync(fd);
            } catch {
              // Descriptor may already be closed.
            }
          }
        };
        const writeDiagnostic = (text: string) => {
          if (typeof stdio[2] !== 'number') stderr(text);
          else {
            if (!fs.writeSync) throw new ShellError(1, 'EPROTO', 'Missing filesystem write');
            fs.writeSync(stdio[2], text);
          }
        };
        let spawnFile = 'node';
        let argv: string[];
        let builtinResult: { status: number; stdout: string } | undefined;
        try {
          const expanded = expandShellWords(command, env);
          for (const redirect of command.redirects) {
            if (!fs.openSync) throw new ShellError(1, 'EPROTO', 'Missing filesystem open');
            let fd: unknown;
            try {
              const target = resolveRedirectFilename(redirect, env);
              fd = fs.openSync(target, redirect.flags);
            } catch (error) {
              if (!record(error) || typeof error.code !== 'string') throw error;
              throw new ShellError(1, error.code, String(error.message));
            }
            if (typeof fd !== 'number')
              throw new ShellError(1, 'EPROTO', 'Invalid open descriptor');
            opened.push(fd);
            stdio[redirect.fd] = fd;
          }
          builtinResult = runShellBuiltin(expanded);
          if (builtinResult) {
            if (builtinResult.stdout) {
              if (typeof stdio[1] !== 'number') stdout?.(builtinResult.stdout);
              else {
                if (!fs.writeSync) throw new ShellError(1, 'EPROTO', 'Missing filesystem write');
                fs.writeSync(stdio[1], builtinResult.stdout);
              }
            }
            closeFiles();
            children.push({
              child: null,
              exited: Promise.resolve(builtinResult.status),
              closed: Promise.resolve(),
              cleanup: closeFiles,
            });
            continue;
          }
          const target = shellTarget(command, cwd, env, fs, expanded);
          if (target.kind === 'posix') {
            spawnFile = posixBuiltinVirtualPath(target.name);
          }
          argv = target.argv;
        } catch (error) {
          try {
            if (!(error instanceof ShellError)) throw error;
            children.push({
              child: null,
              exited: Promise.resolve(diagnostic(error, writeDiagnostic)),
              closed: Promise.resolve(),
              cleanup: closeFiles,
            });
            continue;
          } finally {
            closeFiles();
          }
        }
        // Piped stdin is fed and backpressured through the kernel and output
        // through host flow control; downstream WASI `_start` blocks on reads
        // and streams too, so no deferred whole-pipe buffering is required.
        children.push(launchChild(spawnFile, argv, env, stdio, closeFiles));
      }
      for (let stage = 1; stage < children.length; stage++) {
        const output = children[stage - 1]?.child?.stdout;
        const nextSlot = children[stage];
        const input = nextSlot?.child?.stdin;
        if (output && input) {
          input.once('error', () => output.destroy());
          nextSlot?.child?.once('close', () => output.destroy());
          output.pipe(input);
        } else if (input) input.end();
        else if (output) output.destroy();
      }
      const statuses = await Promise.all(children.map((child) => child.exited));
      code = statuses[statuses.length - 1] ?? 0;
    } catch (error) {
      for (const slot of children) slot.cleanup();
      await Promise.allSettled(children.map((slot) => slot.closed));
      if (!(error instanceof ShellError)) throw error;
      code = diagnostic(error);
    }
  }
  return code;
}
