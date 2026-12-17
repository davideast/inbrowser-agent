import { fault } from './protocol';
import { resourceLimits } from './resource-policy';

export type InputType = 'commonjs' | 'module' | 'commonjs-typescript' | 'module-typescript';
const INPUT_TYPES = new Set<InputType>([
  'commonjs',
  'module',
  'commonjs-typescript',
  'module-typescript',
]);

const EVAL_SPACE_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-pe', '-ep']);
const EVAL_PRINT_FLAGS = new Set(['-p', '--print', '-pe', '-ep']);
const SPACE_VALUE_FLAGS = new Set([
  '--require',
  '-r',
  '--conditions',
  '-C',
  '--input-type',
  '--disable-warning',
  ...EVAL_SPACE_FLAGS,
]);
const BOOL_CLI_FLAGS = new Set([
  '-i',
  '--interactive',
  '--abort-on-uncaught-exception',
  '--abort_on_uncaught_exception',
  '--experimental-strip-types',
  '--no-experimental-strip-types',
  '--pending-deprecation',
]);
const REJECTION_MODES = ['throw', 'strict', 'warn', 'none', 'warn-with-error-code'] as const;
export type UnhandledRejectionsMode = (typeof REJECTION_MODES)[number];
const REJECTION_FLAG = '--unhandled-rejections';

const TEST_BOOL_FLAGS = new Set([
  '--test',
  '--test-only',
  '--test-update-snapshots',
  '--experimental-test-module-mocks',
  '--test-force-exit',
]);

const TEST_VALUE_FLAGS = new Set([
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-timeout',
  '--test-concurrency',
  '--test-shard',
  '--test-isolation',
  '--experimental-test-isolation',
]);

/**
 * Reads `--unhandled-rejections` at `tokens[index]`, joined by `=` or followed
 * by its value. Returns the value and the index of the last token consumed,
 * the message Node refuses to start with, or undefined for any other token.
 */
function rejectionFlag(
  tokens: readonly string[],
  index: number,
): { value: string; last: number } | { problem: string } | undefined {
  const token = tokens[index];
  if (token === REJECTION_FLAG) {
    const value = tokens[index + 1];
    if (value === undefined || value.startsWith('-'))
      return { problem: `${REJECTION_FLAG} requires an argument` };
    return { value, last: index + 1 };
  }
  if (!token.startsWith(REJECTION_FLAG + '=')) return undefined;
  const value = token.slice(REJECTION_FLAG.length + 1);
  return value ? { value, last: index } : { problem: `${REJECTION_FLAG}= requires an argument` };
}

function testValueFlag(
  tokens: readonly string[],
  index: number,
): { flag: string; value: string; last: number } | { problem: string } | undefined {
  const token = tokens[index];
  if (TEST_VALUE_FLAGS.has(token)) {
    const value = tokens[index + 1];
    if (value === undefined) return { problem: `${token} requires an argument` };
    return { flag: token, value, last: index + 1 };
  }
  const eq = token.indexOf('=');
  if (eq <= 0) return undefined;
  const name = token.slice(0, eq);
  if (!TEST_VALUE_FLAGS.has(name)) return undefined;
  const value = token.slice(eq + 1);
  if (value === '' && name !== '--test-name-pattern' && name !== '--test-skip-pattern') {
    return { problem: `${name}= requires an argument` };
  }
  return { flag: name, value, last: index };
}

function equalsValueFlag(
  tokens: readonly string[],
  index: number,
  name: string,
): { flag: string; value: string; last: number } | { problem: string } | undefined {
  const token = tokens[index];
  if (token === name) {
    const value = tokens[index + 1];
    if (value === undefined) return { problem: `Missing argument for ${name}` };
    return { flag: name, value, last: index + 1 };
  }
  const prefix = `${name}=`;
  if (!token.startsWith(prefix)) return undefined;
  const value = token.slice(prefix.length);
  return value ? { flag: name, value, last: index } : { problem: `${name}= requires an argument` };
}

function takesSpaceArg(flag: string): boolean {
  return SPACE_VALUE_FLAGS.has(flag) || flag === REJECTION_FLAG || TEST_VALUE_FLAGS.has(flag);
}

/** Node validates the last value given, so an earlier unknown one is harmless. */
function rejectionMode(value: string): UnhandledRejectionsMode | { problem: string } {
  return (
    REJECTION_MODES.find((mode) => mode === value) ?? {
      problem: `invalid value for ${REJECTION_FLAG}`,
    }
  );
}

/**
 * Node's NODE_OPTIONS splitting: spaces separate, `"` groups, a backslash
 * escapes inside quotes. A value Node cannot split is the message it exits with.
 */
export function nodeOptionTokens(value: string): string[] | { problem: string } {
  const tokens: string[] = [];
  let quoted = false;
  let fresh = true;
  for (let index = 0; index < value.length; index++) {
    let character = value[index];
    if (character === '\\' && quoted) {
      if (index + 1 === value.length)
        return { problem: 'invalid value for NODE_OPTIONS (invalid escape)' };
      character = value[++index];
    } else if (character === ' ' && !quoted) {
      fresh = true;
      continue;
    } else if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (fresh) {
      tokens.push(character);
      fresh = false;
    } else tokens[tokens.length - 1] += character;
  }
  return quoted ? { problem: 'invalid value for NODE_OPTIONS (unterminated string)' } : tokens;
}

/**
 * The `--unhandled-rejections` mode named by NODE_OPTIONS, or the message Node
 * refuses to start with. Every other token is ignored: the variable is not a
 * general option channel in this runtime.
 */
export function nodeOptionsRejectionMode(value: unknown): {
  mode?: UnhandledRejectionsMode;
  problem?: string;
} {
  if (typeof value !== 'string') return {};
  const tokens = nodeOptionTokens(value);
  if (!Array.isArray(tokens)) return tokens;
  let named: string | undefined;
  for (let index = 0; index < tokens.length; index++) {
    const flag = rejectionFlag(tokens, index);
    if (!flag) continue;
    if ('problem' in flag) return flag;
    named = flag.value;
    index = flag.last;
  }
  if (named === undefined) return {};
  const mode = rejectionMode(named);
  return typeof mode === 'string' ? { mode } : mode;
}

/** Parse the supported startup subset before any child resources or guest effects. */
export function parseExecArgv(value: unknown = []) {
  if (!Array.isArray(value)) throw fault('EINVAL', 'execArgv must be an array');
  if (value.length > resourceLimits().child.execArgvCount)
    throw fault('E2BIG', 'Too many startup arguments');
  const argv: string[] = [];
  let bytes = 0;
  for (const arg of value) {
    if (typeof arg !== 'string' || arg.includes('\0'))
      throw fault('EINVAL', 'Startup arguments must be strings without NUL');
    bytes += new TextEncoder().encode(arg).byteLength;
    if (bytes > resourceLimits().child.execArgvBytes)
      throw fault('E2BIG', 'Startup arguments exceed limit');
    if (arg === '--') break;
    argv.push(arg);
  }
  const preloads: string[] = [];
  const conditions: string[] = [];
  let importMetaResolve = false;
  let rejections: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const rejection = rejectionFlag(argv, index);
    if (rejection) {
      if ('problem' in rejection) throw fault('EINVAL', rejection.problem);
      rejections = rejection.value;
      index = rejection.last;
      continue;
    }
    const testOpt = testValueFlag(argv, index);
    if (testOpt) {
      if ('problem' in testOpt) throw fault('EINVAL', testOpt.problem);
      if (
        (testOpt.flag === '--test-isolation' || testOpt.flag === '--experimental-test-isolation') &&
        testOpt.value !== 'process' &&
        testOpt.value !== 'none'
      ) {
        throw fault('EINVAL', `invalid value for ${testOpt.flag}`);
      }
      index = testOpt.last;
      continue;
    }
    if (Object.hasOwn(WARNING_FLAGS, flag) || TEST_BOOL_FLAGS.has(flag) || BOOL_CLI_FLAGS.has(flag))
      continue;
    if (flag === '--experimental-import-meta-resolve') importMetaResolve = true;
    else if (EVAL_SPACE_FLAGS.has(flag)) {
      if (index + 1 >= argv.length) throw fault('EINVAL', `Missing argument for ${flag}`);
      index++;
    } else if (flag.startsWith('--eval=') || flag.startsWith('--print=')) {
      // Inline eval/print expression (may be empty).
    } else if (flag === '-r' || flag === '--require' || flag === '-C' || flag === '--conditions') {
      const argument = argv[++index];
      if (!argument) throw fault('EINVAL', `Missing argument for ${flag}`);
      (flag === '-r' || flag === '--require' ? preloads : conditions).push(argument);
    } else if (flag.startsWith('--require=')) {
      const argument = flag.slice('--require='.length);
      if (!argument) throw fault('EINVAL', `Missing argument for --require`);
      preloads.push(argument);
    } else if (flag.startsWith('--conditions=')) {
      const argument = flag.slice('--conditions='.length);
      if (!argument) throw fault('EINVAL', `Missing argument for --conditions`);
      conditions.push(argument);
    } else {
      const inputOpt = equalsValueFlag(argv, index, '--input-type');
      if (inputOpt) {
        if ('problem' in inputOpt) throw fault('EINVAL', inputOpt.problem);
        if (!INPUT_TYPES.has(inputOpt.value as InputType))
          throw fault('EINVAL', `invalid value for --input-type`);
        index = inputOpt.last;
        continue;
      }
      const warnOpt = equalsValueFlag(argv, index, '--disable-warning');
      if (warnOpt) {
        if ('problem' in warnOpt) throw fault('EINVAL', warnOpt.problem);
        index = warnOpt.last;
        continue;
      }
      throw fault('ENOSYS', `Unsupported startup option ${flag}`);
    }
  }
  const unhandledRejections = rejections === undefined ? undefined : rejectionMode(rejections);
  if (typeof unhandledRejections === 'object') throw fault('EINVAL', unhandledRejections.problem);
  return { argv, preloads, conditions, importMetaResolve, unhandledRejections };
}

function isKnownFlagToken(token: string, allowShort = false): boolean {
  if (
    token === REJECTION_FLAG ||
    token.startsWith(`${REJECTION_FLAG}=`) ||
    token === '--require' ||
    token.startsWith('--require=') ||
    token === '--conditions' ||
    token.startsWith('--conditions=') ||
    token === '--eval' ||
    token.startsWith('--eval=') ||
    token === '--print' ||
    token.startsWith('--print=') ||
    token === '--input-type' ||
    token.startsWith('--input-type=') ||
    token === '--disable-warning' ||
    token.startsWith('--disable-warning=') ||
    token === '--experimental-import-meta-resolve' ||
    BOOL_CLI_FLAGS.has(token) ||
    Object.hasOwn(WARNING_FLAGS, token) ||
    TEST_BOOL_FLAGS.has(token) ||
    TEST_VALUE_FLAGS.has(token)
  ) {
    return true;
  }
  if (allowShort && SPACE_VALUE_FLAGS.has(token)) return true;
  const eq = token.indexOf('=');
  return eq > 0 && TEST_VALUE_FLAGS.has(token.slice(0, eq));
}

function splitArgvInternal(
  argv: readonly string[],
  allowShort: boolean,
): { execArgv: string[]; argv: string[] } {
  const execArgv: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (typeof token !== 'string' || !token.startsWith(allowShort ? '-' : '--')) break;
    if (token === '--') {
      index++;
      break;
    }
    if (!isKnownFlagToken(token, allowShort)) break;
    execArgv.push(token);
    if (takesSpaceArg(token) && index + 1 < argv.length) {
      const next = argv[index + 1];
      if (token !== REJECTION_FLAG || !next.startsWith('-')) {
        execArgv.push(next);
        index += 2;
        continue;
      }
    }
    index++;
  }
  return { execArgv, argv: argv.slice(index) };
}

/**
 * Splits leading supported `--*` node flags off a node-style argv list. A bare
 * `--` ends flag scanning. Unknown flags are left in argv to preserve legacy
 * single-entry handling for unimplemented startup options.
 */
export function splitNodeArgv(argv: readonly string[]): { execArgv: string[]; argv: string[] } {
  return splitArgvInternal(argv, false);
}

/**
 * Splits leading supported Node CLI flags (including short flags such as `-e`,
 * `-p`, `-r`, `-C`, and `--*`) off a command argv list.
 */
export function splitNodeCliArgv(argv: readonly string[]): { execArgv: string[]; argv: string[] } {
  return splitArgvInternal(argv, true);
}

export interface CliEvalFlags {
  source: string | undefined;
  print: boolean;
  interactive: boolean;
  inputType: InputType | undefined;
  stripTypes: boolean;
  disableWarnings: string[];
  pendingDeprecation: boolean;
}

/** Extracts `-e`/`-p`, `-i`/`--interactive`, `--input-type`, `--disable-warning`, strip-types, and deprecation options. */
export function cliEvalFlags(argv: readonly string[]): CliEvalFlags {
  let source: string | undefined;
  let print = false;
  let interactive = false;
  let inputType: InputType | undefined;
  let stripTypes = true;
  let pendingDeprecation = false;
  const disableWarnings: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (EVAL_SPACE_FLAGS.has(token)) {
      if (index + 1 < argv.length) {
        source = argv[++index];
        print = EVAL_PRINT_FLAGS.has(token);
      }
    } else if (token === '-i' || token === '--interactive') {
      interactive = true;
    } else if (token.startsWith('--eval=')) {
      source = token.slice('--eval='.length);
      print = false;
    } else if (token.startsWith('--print=')) {
      source = token.slice('--print='.length);
      print = true;
    } else if (token === '--input-type' && index + 1 < argv.length) {
      inputType = argv[++index] as InputType;
    } else if (token.startsWith('--input-type=')) {
      inputType = token.slice('--input-type='.length) as InputType;
    } else if (token === '--disable-warning' && index + 1 < argv.length) {
      disableWarnings.push(argv[++index]);
    } else if (token.startsWith('--disable-warning=')) {
      disableWarnings.push(token.slice('--disable-warning='.length));
    } else if (token === '--experimental-strip-types') {
      stripTypes = true;
    } else if (token === '--no-experimental-strip-types') {
      stripTypes = false;
    } else if (token === '--pending-deprecation') {
      pendingDeprecation = true;
    } else if (takesSpaceArg(token)) {
      index++;
    }
  }
  return { source, print, interactive, inputType, stripTypes, disableWarnings, pendingDeprecation };
}

/** Drops `--test` from inherited execArgv without misreading value arguments. */
export function stripTestRunnerFlag(argv: readonly string[]): string[] {
  if (!argv.includes('--test')) return [...argv];
  const out: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--test') continue;
    out.push(flag);
    if (takesSpaceArg(flag) && index + 1 < argv.length) {
      out.push(argv[++index]);
    }
  }
  return out;
}

/** Collects values for a flag supplied as `--flag=val` or `--flag val`. */
export function getExecArgvValues(argv: readonly string[], name: string): string[] {
  const prefix = `${name}=`;
  const out: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === name) {
      const next = argv[index + 1];
      if (next !== undefined) {
        out.push(next);
        index++;
      }
    } else if (token.startsWith(prefix)) {
      out.push(token.slice(prefix.length));
    } else if (takesSpaceArg(token)) {
      index++;
    }
  }
  return out;
}

/** Checks whether a boolean flag is present in execArgv (not as another flag's value). */
export function hasExecArgvFlag(argv: readonly string[], name: string): boolean {
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === name) return true;
    if (takesSpaceArg(token)) index++;
  }
  return false;
}

/** The warning flags process.emitWarning and the `warning` reporter honor. */
const WARNING_FLAGS = {
  '--no-warnings': 'noWarnings',
  '--no-deprecation': 'noDeprecation',
  '--throw-deprecation': 'throwDeprecation',
  '--trace-warnings': 'traceWarnings',
  '--trace-deprecation': 'traceDeprecation',
} as const;
export type WarningFlags = Record<(typeof WARNING_FLAGS)[keyof typeof WARNING_FLAGS], boolean>;

/** Which warning flags a parsed `argv` (from parseExecArgv) gives. */
export function warningFlags(argv: readonly string[]): WarningFlags {
  const flags: WarningFlags = {
    noWarnings: false,
    noDeprecation: false,
    throwDeprecation: false,
    traceWarnings: false,
    traceDeprecation: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    // Skip the argument values parseExecArgv consumed, which are not flags.
    if (takesSpaceArg(flag)) index++;
    // Checked as an own key of WARNING_FLAGS on the same line.
    else if (Object.hasOwn(WARNING_FLAGS, flag))
      flags[WARNING_FLAGS[flag as keyof typeof WARNING_FLAGS]] = true;
  }
  return flags;
}
