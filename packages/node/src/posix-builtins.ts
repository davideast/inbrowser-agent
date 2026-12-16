import { Buffer } from 'buffer';
import path from 'path-browserify';
import type { createFs } from './fs';
import { record } from './protocol';

export const POSIX_BUILTIN_NAMES = ['pwd', 'echo', 'cat', 'env', 'sleep', 'ls'] as const;
export type PosixBuiltinName = (typeof POSIX_BUILTIN_NAMES)[number];

const POSIX_BUILTIN_SET: ReadonlySet<string> = new Set(POSIX_BUILTIN_NAMES);

const VIRTUAL_POSIX_PATHS: Readonly<Record<string, PosixBuiltinName>> = {
  '/bin/pwd': 'pwd',
  '/usr/bin/pwd': 'pwd',
  '/bin/echo': 'echo',
  '/usr/bin/echo': 'echo',
  '/bin/cat': 'cat',
  '/usr/bin/cat': 'cat',
  '/bin/env': 'env',
  '/usr/bin/env': 'env',
  '/bin/sleep': 'sleep',
  '/usr/bin/sleep': 'sleep',
  '/bin/ls': 'ls',
  '/usr/bin/ls': 'ls',
};

export function isPosixBuiltinName(name: string): name is PosixBuiltinName {
  return POSIX_BUILTIN_SET.has(name);
}

export function resolvePosixBuiltinCandidate(candidate: string): PosixBuiltinName | undefined {
  return Object.hasOwn(VIRTUAL_POSIX_PATHS, candidate) ? VIRTUAL_POSIX_PATHS[candidate] : undefined;
}

export function posixBuiltinVirtualPath(name: PosixBuiltinName): string {
  return name === 'env' ? '/usr/bin/env' : `/bin/${name}`;
}

export interface PosixStdinStream {
  readableEnded?: boolean;
  destroyed?: boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  resume?: () => unknown;
}

export interface PosixBuiltinDeps {
  cwd: string;
  env: Record<string, string | undefined>;
  fs: ReturnType<typeof createFs>;
  stdin?: PosixStdinStream | null;
  writeStdout: (chunk: string | Uint8Array) => void;
  writeStderr: (chunk: string | Uint8Array) => void;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  spawn?: (cmd: string, args: string[], env: Record<string, string>) => Promise<number>;
}

const SLEEP_UNITS: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && typeof error.message === 'string') {
    return error.message;
  }
  return String(error);
}

function writeOutIgnoreBrokenPipe(
  write: (chunk: string | Uint8Array) => void,
  chunk: string | Uint8Array,
): boolean {
  try {
    write(chunk);
    return true;
  } catch (error) {
    if (record(error) && error.code === 'EPIPE') return false;
    throw error;
  }
}

function detachListener(stream: PosixStdinStream, event: string, fn: (...args: unknown[]) => void) {
  if (typeof stream.off === 'function') stream.off(event, fn);
  else if (typeof stream.removeListener === 'function') stream.removeListener(event, fn);
}

async function pipeStdin(
  stdin: PosixStdinStream | null | undefined,
  writeStdout: (chunk: string | Uint8Array) => void,
  writeStderr: (chunk: string | Uint8Array) => void,
  label: string,
): Promise<number> {
  if (!stdin || stdin.readableEnded || stdin.destroyed) return 0;
  return await new Promise<number>((resolve) => {
    let settled = false;
    let status = 0;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      detachListener(stdin, 'data', onData);
      detachListener(stdin, 'end', onEnd);
      detachListener(stdin, 'close', onClose);
      detachListener(stdin, 'error', onError);
      resolve(code);
    };
    const onData = (chunk: unknown) => {
      const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk), 'utf8');
      if (bytes.byteLength === 0) return;
      if (!writeOutIgnoreBrokenPipe(writeStdout, bytes)) {
        finish(0);
      }
    };
    const onEnd = () => finish(status);
    const onClose = () => finish(status);
    const onError = (error: unknown) => {
      status = 1;
      writeStderr(`${label}: ${errorMessage(error)}\n`);
      finish(1);
    };
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('close', onClose);
    stdin.on('error', onError);
    stdin.resume?.();
  });
}

function runPwd(args: readonly string[], deps: PosixBuiltinDeps): number {
  let physical = false;
  let endOpts = false;
  for (const arg of args) {
    if (!endOpts && arg === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && arg.startsWith('-') && arg.length > 1) {
      for (let i = 1; i < arg.length; i++) {
        const ch = arg[i]!;
        if (ch === 'P') physical = true;
        else if (ch === 'L') physical = false;
        else {
          deps.writeStderr(`pwd: -${ch}: invalid option\n`);
          return 2;
        }
      }
      continue;
    }
    break;
  }
  let out = deps.cwd;
  if (physical && deps.fs.realpathSync) {
    try {
      const real = deps.fs.realpathSync(deps.cwd);
      if (typeof real === 'string') out = real;
    } catch {
      // Keep logical cwd when underlying path cannot be canonicalized.
    }
  }
  writeOutIgnoreBrokenPipe(deps.writeStdout, `${out}\n`);
  return 0;
}

function runEcho(args: readonly string[], deps: PosixBuiltinDeps): number {
  let trailingNewline = true;
  let start = 0;
  if (args[0] === '-n') {
    trailingNewline = false;
    start = 1;
  }
  const text = args.slice(start).join(' ') + (trailingNewline ? '\n' : '');
  writeOutIgnoreBrokenPipe(deps.writeStdout, text);
  return 0;
}

async function runCat(args: readonly string[], deps: PosixBuiltinDeps): Promise<number> {
  const files: string[] = [];
  let endOpts = false;
  for (const arg of args) {
    if (!endOpts && arg === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && arg.startsWith('-') && arg.length > 1) {
      for (let i = 1; i < arg.length; i++) {
        const ch = arg[i]!;
        if (ch !== 'u') {
          deps.writeStderr(`cat: invalid option -- '${ch}'\n`);
          return 1;
        }
      }
      continue;
    }
    endOpts = true;
    files.push(arg);
  }
  if (files.length === 0) {
    return await pipeStdin(deps.stdin, deps.writeStdout, deps.writeStderr, 'cat');
  }
  let status = 0;
  for (const file of files) {
    if (file === '-') {
      const stdinStatus = await pipeStdin(deps.stdin, deps.writeStdout, deps.writeStderr, 'cat');
      if (stdinStatus !== 0) status = stdinStatus;
      continue;
    }
    const target = path.posix.resolve(deps.cwd, file);
    try {
      if (deps.fs.statSync) {
        const st = deps.fs.statSync(target);
        if (record(st) && typeof st.isDirectory === 'function' && st.isDirectory()) {
          deps.writeStderr(`cat: ${file}: Is a directory\n`);
          status = 1;
          continue;
        }
      }
      if (!deps.fs.readFileSync) {
        deps.writeStderr(`cat: ${file}: Filesystem read unavailable\n`);
        status = 1;
        continue;
      }
      const raw = deps.fs.readFileSync(target);
      const bytes = raw instanceof Uint8Array ? raw : Buffer.from(String(raw), 'utf8');
      if (bytes.byteLength > 0 && !writeOutIgnoreBrokenPipe(deps.writeStdout, bytes)) {
        return status;
      }
    } catch (error) {
      deps.writeStderr(`cat: ${file}: ${errorMessage(error)}\n`);
      status = 1;
    }
  }
  return status;
}

function findBuiltinInEnv(
  cmd: string,
  cwd: string,
  env: Record<string, string>,
): PosixBuiltinName | undefined {
  if (!cmd) return undefined;
  const search = typeof env.PATH === 'string' ? env.PATH : '/bin';
  const candidates = cmd.includes('/')
    ? [path.posix.resolve(cwd, cmd)]
    : search.split(':').map((dir) => path.posix.resolve(cwd, dir || '.', cmd));
  for (const candidate of candidates) {
    const builtin = resolvePosixBuiltinCandidate(candidate);
    if (builtin) return builtin;
  }
  return undefined;
}

function hasVfsEntry(
  cmd: string,
  cwd: string,
  env: Record<string, string>,
  fs: PosixBuiltinDeps['fs'],
): boolean {
  if (!fs.statSync) return false;
  const search = typeof env.PATH === 'string' ? env.PATH : '/bin';
  const candidates = cmd.includes('/')
    ? [path.posix.resolve(cwd, cmd)]
    : search.split(':').map((dir) => path.posix.resolve(cwd, dir || '.', cmd));
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (record(st) && typeof st.isFile === 'function' && st.isFile()) return true;
    } catch {
      // Ignore missing candidates.
    }
  }
  return false;
}

async function runEnv(args: readonly string[], deps: PosixBuiltinDeps): Promise<number> {
  const working: Record<string, string> = {};
  for (const [key, value] of Object.entries(deps.env)) {
    if (value !== undefined && key !== '__proto__') {
      Object.defineProperty(working, key, {
        value: String(value),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  let nullDelim = false;
  let index = 0;
  let endOpts = false;
  while (index < args.length) {
    const arg = args[index]!;
    if (!endOpts && arg === '--') {
      endOpts = true;
      index++;
      break;
    }
    if (!endOpts && (arg === '-i' || arg === '--ignore-environment' || arg === '-')) {
      for (const k of Object.keys(working)) delete working[k];
      index++;
      continue;
    }
    if (!endOpts && (arg === '-0' || arg === '--null')) {
      nullDelim = true;
      index++;
      continue;
    }
    if (!endOpts && arg === '-u') {
      const name = args[index + 1];
      if (name === undefined) {
        deps.writeStderr("env: option requires an argument -- 'u'\n");
        return 125;
      }
      delete working[name];
      index += 2;
      continue;
    }
    if (!endOpts && arg.startsWith('--unset=')) {
      delete working[arg.slice('--unset='.length)];
      index++;
      continue;
    }
    if (!endOpts && arg.startsWith('-u') && arg.length > 2) {
      delete working[arg.slice(2)];
      index++;
      continue;
    }
    if (!endOpts && arg.startsWith('-') && arg.length > 1) {
      deps.writeStderr(`env: invalid option -- '${arg.slice(1)}'\n`);
      return 125;
    }
    break;
  }

  while (index < args.length) {
    const arg = args[index]!;
    const eq = arg.indexOf('=');
    if (eq <= 0) break;
    const key = arg.slice(0, eq);
    if (key !== '__proto__') {
      Object.defineProperty(working, key, {
        value: arg.slice(eq + 1),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    index++;
  }

  if (index >= args.length) {
    const eol = nullDelim ? '\0' : '\n';
    let output = '';
    for (const [key, value] of Object.entries(working)) {
      output += `${key}=${value}${eol}`;
    }
    if (output) writeOutIgnoreBrokenPipe(deps.writeStdout, output);
    return 0;
  }

  if (nullDelim) {
    deps.writeStderr('env: cannot specify --null (-0) with command\n');
    return 125;
  }

  const cmd = args[index]!;
  const cmdArgs = args.slice(index + 1);
  if (!hasVfsEntry(cmd, deps.cwd, working, deps.fs)) {
    const nestedBuiltin = findBuiltinInEnv(cmd, deps.cwd, working);
    if (nestedBuiltin) {
      return await runPosixBuiltin(nestedBuiltin, cmdArgs, { ...deps, env: working });
    }
  }
  if (deps.spawn) {
    return await deps.spawn(cmd, cmdArgs, working);
  }
  deps.writeStderr(`env: '${cmd}': No such file or directory\n`);
  return 127;
}

async function runSleep(args: readonly string[], deps: PosixBuiltinDeps): Promise<number> {
  const operands: string[] = [];
  let endOpts = false;
  for (const arg of args) {
    if (!endOpts && arg === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && arg.startsWith('-') && arg.length > 1) {
      deps.writeStderr(`sleep: invalid option -- '${arg.slice(1)}'\n`);
      return 1;
    }
    operands.push(arg);
  }
  if (operands.length === 0) {
    deps.writeStderr('sleep: missing operand\n');
    return 1;
  }
  let totalMs = 0;
  for (const arg of operands) {
    const match = /^(\d+(?:\.\d*)?|\.\d+)([smhd])?$/.exec(arg);
    if (!match) {
      deps.writeStderr(`sleep: invalid time interval '${arg}'\n`);
      return 1;
    }
    const base = Number(match[1]);
    const unit = match[2] ?? 's';
    const mult = SLEEP_UNITS[unit] ?? 1;
    const ms = base * mult * 1000;
    if (!Number.isFinite(ms) || ms < 0) {
      deps.writeStderr(`sleep: invalid time interval '${arg}'\n`);
      return 1;
    }
    totalMs += ms;
  }
  if (totalMs <= 0) return 0;
  const schedule = deps.setTimeout ?? globalThis.setTimeout.bind(globalThis);
  await new Promise<void>((resolve) => {
    schedule(resolve, Math.ceil(totalMs));
  });
  return 0;
}

function runLs(args: readonly string[], deps: PosixBuiltinDeps): number {
  let showAll = false;
  let showAlmostAll = false;
  const operands: string[] = [];
  let endOpts = false;
  for (const arg of args) {
    if (!endOpts && arg === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && arg.startsWith('-') && arg.length > 1) {
      for (let i = 1; i < arg.length; i++) {
        const ch = arg[i]!;
        if (ch === 'a') showAll = true;
        else if (ch === 'A') showAlmostAll = true;
        else if (ch === '1' || ch === 'l' || ch === 'F') {
          // Accepted formatting flags for script parity.
        } else {
          deps.writeStderr(`ls: invalid option -- '${ch}'\n`);
          return 2;
        }
      }
      continue;
    }
    operands.push(arg);
  }
  const targets = operands.length > 0 ? operands : ['.'];
  let status = 0;
  const multi = targets.length > 1;
  let wroteBlock = false;
  for (const operand of targets) {
    const resolved = path.posix.resolve(deps.cwd, operand);
    try {
      const stat = deps.fs.statSync?.(resolved);
      if (record(stat) && typeof stat.isDirectory === 'function' && stat.isDirectory()) {
        const rawEntries = deps.fs.readdirSync?.(resolved);
        const names = (Array.isArray(rawEntries) ? rawEntries : []).map((entry: unknown) =>
          typeof entry === 'string'
            ? entry
            : record(entry) && typeof entry.name === 'string'
              ? entry.name
              : String(entry),
        );
        const filtered = names.filter((name) => {
          if (showAll) return true;
          if (showAlmostAll) return name !== '.' && name !== '..';
          return !name.startsWith('.');
        });
        filtered.sort(compareLex);
        const listed = showAll ? ['.', '..', ...filtered] : filtered;
        let block = '';
        if (multi) block += `${wroteBlock ? '\n' : ''}${operand}:\n`;
        for (const entry of listed) block += `${entry}\n`;
        if (block) writeOutIgnoreBrokenPipe(deps.writeStdout, block);
        wroteBlock = true;
      } else {
        writeOutIgnoreBrokenPipe(deps.writeStdout, `${operand}\n`);
        wroteBlock = true;
      }
    } catch (error) {
      deps.writeStderr(`ls: cannot access '${operand}': ${errorMessage(error)}\n`);
      status = 2;
    }
  }
  return status;
}

export async function runPosixBuiltin(
  name: PosixBuiltinName,
  args: readonly string[],
  deps: PosixBuiltinDeps,
): Promise<number> {
  switch (name) {
    case 'pwd':
      return runPwd(args, deps);
    case 'echo':
      return runEcho(args, deps);
    case 'cat':
      return await runCat(args, deps);
    case 'env':
      return await runEnv(args, deps);
    case 'sleep':
      return await runSleep(args, deps);
    case 'ls':
      return runLs(args, deps);
  }
}
