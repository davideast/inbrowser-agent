import { tokenizer } from 'acorn';
import { inspect as packageInspect } from 'util/';
import { parseEnv as parseDotenv } from './env-file';
import { invalidArgType } from './node-errors';

// Saved before guest code runs, as Node's primordials are.
const functionToString = Function.prototype.toString;

type GuestFunction = (...args: unknown[]) => unknown;
export type FunctionKind =
  | 'Function'
  | 'AsyncFunction'
  | 'GeneratorFunction'
  | 'AsyncGeneratorFunction';

/**
 * The kind of a function the engine compiled from source, read from the first
 * tokens of its source text: what Node reads from the function's internal slots.
 * Built-in, bound and proxied functions have native-code text and are plain
 * functions here (Node describes a proxy's target; not covered).
 */
function sourceKind(source: string): FunctionKind {
  try {
    const tokens = tokenizer(source, { ecmaVersion: 'latest' });
    const next = () => tokens.getToken();
    const first = next();
    if (first.type.keyword === 'function')
      return next().type.label === '*' ? 'GeneratorFunction' : 'Function';
    if (first.type.label === '*') return 'GeneratorFunction';
    // Compared as written: an escaped `async` is an identifier, not the keyword.
    if (first.type.label !== 'name' || source.slice(first.start, first.end) !== 'async')
      return 'Function';
    const second = next();
    if (second.type.keyword === 'function')
      return next().type.label === '*' ? 'AsyncGeneratorFunction' : 'AsyncFunction';
    if (second.type.label === '*') return 'AsyncGeneratorFunction';
    // `async => value` is an arrow whose parameter is named async.
    if (second.type.label === '=>') return 'Function';
    if (second.type.label === '(') {
      // An async arrow's parameter list is followed by `=>`; a method named
      // async has its body there.
      for (let depth = 1; depth > 0; ) {
        const token = next();
        if (token.type.label === 'eof') return 'Function';
        if (token.type.label === '(') depth++;
        else if (token.type.label === ')') depth--;
      }
      return next().type.label === '=>' ? 'AsyncFunction' : 'Function';
    }
    // `async x => x`, or an async method: `async name() {}`, `async [key]() {}`.
    return 'AsyncFunction';
  } catch {
    return 'Function';
  }
}

let loweredKind: (value: GuestFunction) => FunctionKind | undefined = () => undefined;

/**
 * Experimental async context compiles async functions to ordinary ones before
 * they run; the process tells inspect how to recognize the ones it marked.
 */
export function setLoweredFunctionKind(kind: (value: GuestFunction) => FunctionKind | undefined) {
  loweredKind = kind;
}

/**
 * What Node's internal slots say a function is: util.types and util.inspect
 * both answer from this.
 */
export function functionKind(value: unknown): FunctionKind | undefined {
  if (typeof value !== 'function') return undefined;
  let lowered: FunctionKind | undefined;
  try {
    lowered = loweredKind(value as GuestFunction);
  } catch {
    // Node's answer never throws.
  }
  let source: string;
  try {
    source = Reflect.apply(functionToString, value, []) as string;
  } catch {
    // Revoked function proxy or hostile handler: v24 util.types returns false.
    return lowered ?? 'Function';
  }
  return lowered ?? sourceKind(source);
}

// `util/` is shimmed in the process bundle onto vendored
// `internal/nodelib/util/inspect` (with full v24 handling of bigint/symbol/-0,
// Map/Set/cause/stack, maxArrayLength/sparse truncation and circular/throwing
// guards); unbundled unit tests fall through to util@0.12.
export const inspect = Object.assign(
  function inspect(value?: unknown, options?: unknown): string {
    return Reflect.apply(packageInspect, undefined, arguments) as string;
  },
  packageInspect,
  { custom: Symbol.for('nodejs.util.inspect.custom') },
);
Object.defineProperty(inspect, 'name', { value: 'inspect', configurable: true });

/** util.parseEnv: a plain object of the `.env` text's variables (lib/util.js parseEnv). */
function parseEnv(content: unknown): Record<string, string> {
  if (typeof content !== 'string') throw invalidArgType('content', 'of type string', content);
  const result: Record<string, string> = {};
  // Node's dotenv store is a std::map, so keys arrive in byte order, which is code
  // point order. Plain assignment, as the binding's Set: `__proto__` is not a key.
  const sorted = [...parseDotenv(content)].sort(([a], [b]) => {
    const left = Array.from(a);
    const right = Array.from(b);
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      const delta = (left[i].codePointAt(0) ?? 0) - (right[i].codePointAt(0) ?? 0);
      if (delta !== 0) return delta;
    }
    return left.length - right.length;
  });
  for (const [key, value] of sorted) result[key] = value;
  return result;
}
// Bundling may rename the function; the name is observable.
Object.defineProperty(parseEnv, 'name', { value: 'parseEnv' });
export { parseEnv };
