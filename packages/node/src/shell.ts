import path from 'path-browserify';
import type { createFs } from './fs';
import {
  type PosixBuiltinName,
  posixBuiltinVirtualPath,
  resolvePosixBuiltinCandidate,
} from './posix-builtins';
import { fault, record } from './protocol';
import { resourceLimits } from './resource-policy';
import { isWasmBinary } from './wasi';

export class ShellError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Redirect = { fd: 0 | 1 | 2; flags: 'r' | 'w' | 'a' };
export type ShellWordPart = { type: 'text'; value: string } | { type: 'var'; name: string };
type ShellWord = {
  value: string;
  parts?: ShellWordPart[];
  quoted?: boolean;
  assignment: boolean;
  operator?: '&&' | '||' | '|';
  redirect?: Redirect;
};
export type ShellCommand = {
  words: ShellWord[];
  when: 'always' | 'success' | 'failure' | 'pipe';
  redirects: Array<
    Redirect & { filename: string; filenameParts?: ShellWordPart[]; quoted?: boolean }
  >;
};

function words(script: string): ShellWord[] {
  if (new TextEncoder().encode(script).byteLength > resourceLimits().child.shellScriptBytes)
    throw new ShellError(2, 'E2BIG', 'Shell script exceeds 64 KiB');
  const result: ShellWord[] = [];
  let word = '';
  let parts: ShellWordPart[] = [];
  let hasVar = false;
  let quoted = false;
  let started = false;
  let quote = '';
  let assignment = false;
  let unquotedName = true;
  const pushText = () => {
    if (!word) return;
    parts.push({ type: 'text', value: word });
    word = '';
  };
  const push = () => {
    if (!started) return;
    if (result.length >= resourceLimits().child.shellWords)
      throw new ShellError(2, 'E2BIG', 'Too many shell arguments');
    pushText();
    const value = parts
      .map((part) => (part.type === 'text' ? part.value : `$${part.name}`))
      .join('');
    result.push({
      value,
      ...(hasVar ? { parts } : {}),
      ...(quoted ? { quoted: true } : {}),
      assignment,
    });
    word = '';
    parts = [];
    hasVar = false;
    quoted = false;
    started = false;
    assignment = false;
    unquotedName = true;
  };
  for (let i = 0; i < script.length; i++) {
    const char = script[i];
    if (char === undefined) break;
    if (quote === "'") {
      if (char === "'") quote = '';
      else word += char;
      continue;
    }
    if (char === '\\') {
      const next = script[++i];
      if (next === undefined) throw new ShellError(2, 'EINVAL', 'Trailing shell escape');
      if (next === '\n') continue;
      if (!assignment) unquotedName = false;
      word += quote === '"' && !'"$`\\'.includes(next) ? '\\' + next : next;
      started = true;
      continue;
    }
    if (char === '`') throw new ShellError(2, 'ENOSYS', 'Shell expansion is unsupported');
    if (char === '$') {
      const next = script[i + 1];
      const pushVar = (name: string) => {
        pushText();
        parts.push({ type: 'var', name });
        hasVar = true;
        started = true;
        unquotedName = false;
      };
      if (next === '{') {
        const close = script.indexOf('}', i + 2);
        if (close === -1)
          throw new ShellError(2, 'EINVAL', 'Unterminated shell parameter expansion');
        const inner = script.slice(i + 2, close);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner))
          throw new ShellError(2, 'ENOSYS', 'Shell expansion is unsupported');
        pushVar(inner);
        i = close;
        continue;
      }
      if (next !== undefined && /[A-Za-z_]/.test(next)) {
        let end = i + 2;
        while (end < script.length && /[A-Za-z0-9_]/.test(script[end] ?? '')) end++;
        pushVar(script.slice(i + 1, end));
        i = end - 1;
        continue;
      }
      if (
        next === '(' ||
        next === "'" ||
        (next !== undefined && '0123456789@*#?-$!'.includes(next))
      ) {
        throw new ShellError(2, 'ENOSYS', 'Shell expansion is unsupported');
      }
      word += char;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = '';
      else word += char;
      continue;
    }
    if (char === ' ' || char === '\t') {
      push();
      continue;
    }
    if (char === "'" || char === '"') {
      if (!assignment) unquotedName = false;
      quoted = true;
      quote = char;
      started = true;
      continue;
    }
    if ((char === '&' || char === '|') && script[i + 1] === char) {
      push();
      if (result.length >= resourceLimits().child.shellWords)
        throw new ShellError(2, 'E2BIG', 'Too many shell arguments');
      const operator = char === '&' ? '&&' : '||';
      result.push({ value: operator, assignment: false, operator });
      i++;
      continue;
    }
    if (char === '|') {
      push();
      if (result.length >= resourceLimits().child.shellWords)
        throw new ShellError(2, 'E2BIG', 'Too many shell arguments');
      result.push({ value: '|', assignment: false, operator: '|' });
      continue;
    }
    if (char === '<' || char === '>') {
      let fd = char === '<' ? 0 : 1;
      if (started && unquotedName && /^\d+$/.test(word)) {
        fd = Number(word);
        word = '';
        started = false;
      }
      if ((char === '<' && fd !== 0) || (char === '>' && fd !== 1 && fd !== 2))
        throw new ShellError(
          2,
          'ENOSYS',
          'Only stdin, stdout and stderr file redirection is supported',
        );
      if (char === '<' && (script[i + 1] === '<' || script[i + 1] === '>'))
        throw new ShellError(
          2,
          'ENOSYS',
          'Here documents and read/write redirection are unsupported',
        );
      push();
      const flags = char === '<' ? 'r' : script[i + 1] === '>' ? 'a' : 'w';
      if (flags === 'a') i++;
      if (result.length >= resourceLimits().child.shellWords)
        throw new ShellError(2, 'E2BIG', 'Too many shell arguments');
      // The direction checks above restrict the descriptor to 0, 1 or 2.
      result.push({ value: char, assignment: false, redirect: { fd: fd as 0 | 1 | 2, flags } });
      continue;
    }
    if ('\n;&|<>()*?[]~'.includes(char) || (char === '#' && !started))
      throw new ShellError(2, 'ENOSYS', 'Shell operators, comments and expansions are unsupported');
    if (char === '=' && unquotedName && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) assignment = true;
    word += char;
    started = true;
  }
  if (quote) throw new ShellError(2, 'EINVAL', 'Unterminated shell quote');
  push();
  return result;
}

export function parseShell(args: unknown[]): ShellCommand[] {
  if (args.length !== 2 || args[0] !== '-c' || typeof args[1] !== 'string')
    throw new ShellError(2, 'ENOSYS', 'Only sh -c with one command string is supported');
  const program: ShellCommand[] = [];
  let command: ShellCommand = { words: [], when: 'always', redirects: [] };
  const finish = () => {
    if (command.words.length === 0) throw new ShellError(2, 'EINVAL', 'Missing shell command');
    if (command.words.every((word) => word.assignment))
      throw new ShellError(2, 'ENOSYS', 'Assignment-only shell statements are unsupported');
    program.push(command);
  };
  // Parse the entire script before any command can have side effects.
  const tokens = words(args[1]);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token) break;
    if (token.redirect) {
      const filename = tokens[++index];
      if (!filename || filename.operator || filename.redirect)
        throw new ShellError(2, 'EINVAL', 'Missing redirection filename');
      command.redirects.push({
        ...token.redirect,
        filename: filename.value,
        ...(filename.parts ? { filenameParts: filename.parts } : {}),
        ...(filename.quoted ? { quoted: true } : {}),
      });
    } else if (token.operator) {
      finish();
      command = {
        words: [],
        redirects: [],
        when: token.operator === '&&' ? 'success' : token.operator === '||' ? 'failure' : 'pipe',
      };
    } else command.words.push(token);
  }
  finish();
  return program;
}

function expandParts(parts: ShellWordPart[], env: Record<string, unknown>): string {
  let out = '';
  for (const part of parts) {
    if (part.type === 'text') out += part.value;
    else {
      const val = env[part.name];
      if (val !== undefined) out += String(val);
    }
  }
  return out;
}

function splitIfsWords(parts: ShellWordPart[], env: Record<string, unknown>): string[] {
  const fields: string[] = [];
  let cur = '';
  let hasCur = false;
  const flushCur = () => {
    if (!hasCur) return;
    fields.push(cur);
    cur = '';
    hasCur = false;
  };
  for (const part of parts) {
    if (part.type === 'text') {
      cur += part.value;
      hasCur = true;
      continue;
    }
    const raw = env[part.name] === undefined ? '' : String(env[part.name]);
    if (!raw) continue;
    let inSpace = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!;
      if (ch === ' ' || ch === '\t' || ch === '\n') {
        if (!inSpace) {
          flushCur();
          inSpace = true;
        }
      } else {
        inSpace = false;
        cur += ch;
        hasCur = true;
      }
    }
    if (inSpace) flushCur();
  }
  flushCur();
  return fields;
}

function expandAssignmentValue(
  token: ShellWord,
  equals: number,
  env: Record<string, unknown>,
): string {
  if (!token.parts) return token.value.slice(equals + 1);
  const rhs: ShellWordPart[] = [];
  let skip = equals + 1;
  for (const part of token.parts) {
    if (skip === 0) {
      rhs.push(part);
      continue;
    }
    if (part.type === 'text') {
      if (part.value.length <= skip) {
        skip -= part.value.length;
      } else {
        rhs.push({ type: 'text', value: part.value.slice(skip) });
        skip = 0;
      }
    } else {
      skip = 0;
      rhs.push(part);
    }
  }
  return expandParts(rhs, env);
}

export function resolveRedirectFilename(
  redirect: ShellCommand['redirects'][number],
  env: Record<string, unknown>,
): string {
  if (!redirect.filenameParts) return redirect.filename;
  if (redirect.quoted) return expandParts(redirect.filenameParts, env);
  const fields = splitIfsWords(redirect.filenameParts, env);
  if (fields.length !== 1) throw new ShellError(2, 'EINVAL', 'Ambiguous redirection filename');
  return fields[0]!;
}

export function expandShellWords(parsed: ShellCommand, env: Record<string, unknown>): string[] {
  const tokens = [...parsed.words];
  while (tokens[0]?.assignment) {
    const token = tokens.shift();
    if (!token) break;
    const equals = token.value.indexOf('=');
    // The environment belongs to this process. Define own properties so names
    // such as __proto__ remain ordinary environment variables.
    Object.defineProperty(env, token.value.slice(0, equals), {
      value: expandAssignmentValue(token, equals, env),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const command: string[] = [];
  for (const token of tokens) {
    if (!token.parts) {
      command.push(token.value);
    } else if (token.quoted) {
      command.push(expandParts(token.parts, env));
    } else {
      command.push(...splitIfsWords(token.parts, env));
    }
  }
  return command;
}

export function runShellBuiltin(argv: string[]): { status: number; stdout: string } | undefined {
  if (argv[0] !== 'ulimit') return undefined;
  let coreFlag = false;
  let limitArg: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!;
        if (flag === 'H' || flag === 'S') continue;
        if (flag === 'c') {
          coreFlag = true;
          continue;
        }
        throw new ShellError(2, 'ENOSYS', `Unsupported ulimit option: -${flag}`);
      }
    } else if (limitArg === undefined) {
      limitArg = arg;
    } else {
      throw new ShellError(2, 'EINVAL', 'Too many arguments to ulimit');
    }
  }
  if (!coreFlag) throw new ShellError(2, 'ENOSYS', 'Unsupported ulimit resource');
  if (limitArg === undefined) return { status: 0, stdout: '0\n' };
  if (limitArg !== '0')
    throw new ShellError(2, 'ENOSYS', `Unsupported ulimit core limit: ${limitArg}`);
  return { status: 0, stdout: '' };
}

export type ShellEntryTarget =
  | { kind: 'node'; argv: string[] }
  | { kind: 'posix'; name: PosixBuiltinName; argv: string[] };

export function shellTarget(
  parsed: ShellCommand,
  cwd: string,
  env: Record<string, unknown>,
  fs: ReturnType<typeof createFs>,
  preExpanded?: string[],
): ShellEntryTarget {
  const command = preExpanded ? [...preExpanded] : expandShellWords(parsed, env);
  const executable = command.shift();
  if (executable === undefined || executable === '')
    throw new ShellError(2, 'ENOSYS', 'Empty shell commands are unsupported');
  const search = typeof env.PATH === 'string' ? env.PATH : '/bin';
  const find = (name: string): { filename: string; virtual: 'node' | PosixBuiltinName | null } => {
    const candidates = name.includes('/')
      ? [path.resolve(cwd, name)]
      : search.split(':').map((directory) => path.resolve(cwd, directory || '.', name));
    let denied = false;
    for (const filename of candidates) {
      if (!fs.statSync) throw fault('EPROTO', 'Missing filesystem stat');
      try {
        const stat = fs.statSync(filename);
        if (!record(stat) || typeof stat.isFile !== 'function')
          throw fault('EPROTO', 'Invalid file stat');
        if (stat.isFile()) {
          // POSIX shells run a file only when the owner execute bit is set: PATH
          // search skips a candidate without it, and if none qualifies the command
          // fails with 126 (permission denied) instead of 127 (not found).
          if (!fs.accessSync) throw fault('EPROTO', 'Missing filesystem access');
          try {
            fs.accessSync(filename, 1);
            return { filename, virtual: null };
          } catch (error) {
            if (!record(error) || error.code !== 'EACCES') throw error;
            if (isWasmBinary(fs, filename)) return { filename, virtual: null };
            denied = true;
            continue;
          }
        }
      } catch (error) {
        if (!record(error) || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
      }
      if (filename === '/bin/node') return { filename, virtual: 'node' };
      const builtin = resolvePosixBuiltinCandidate(filename);
      if (builtin) return { filename, virtual: builtin };
    }
    if (denied) throw new ShellError(126, 'EACCES', `Permission denied: ${name}`);
    throw new ShellError(127, 'ENOENT', `Command not found: ${name}`);
  };
  const target = find(executable);
  if (target.virtual === 'node') {
    if (!command[0]) throw new ShellError(2, 'ENOSYS', 'Node shell commands require an entry file');
    return { kind: 'node', argv: command };
  }
  if (target.virtual !== null) {
    return { kind: 'posix', name: target.virtual, argv: command };
  }
  if (isWasmBinary(fs, target.filename))
    return { kind: 'node', argv: [target.filename, ...command] };
  if (!fs.readFileSync) throw fault('EPROTO', 'Missing filesystem read');
  const source = fs.readFileSync(target.filename, 'utf8');
  if (typeof source !== 'string') throw fault('EPROTO', 'Invalid executable source');
  const header = source.split('\n', 1)[0]?.trim();
  const interpreter =
    header === '#!/usr/bin/env node' ? 'node' : header === '#!/bin/node' ? '/bin/node' : undefined;
  if (!interpreter || find(interpreter).virtual !== 'node')
    throw new ShellError(126, 'ENOSYS', `Unsupported executable interpreter: ${target.filename}`);
  return { kind: 'node', argv: [target.filename, ...command] };
}

export function shellEntry(
  parsed: ShellCommand,
  cwd: string,
  env: Record<string, unknown>,
  fs: ReturnType<typeof createFs>,
  preExpanded?: string[],
): string[] {
  const target = shellTarget(parsed, cwd, env, fs, preExpanded);
  return target.kind === 'node'
    ? target.argv
    : [posixBuiltinVirtualPath(target.name), ...target.argv];
}
