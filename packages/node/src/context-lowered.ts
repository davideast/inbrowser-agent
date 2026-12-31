// The compiler lowers each async function to an ordinary function whose body is
// one call to its `__async` (or `__asyncGenerator`) helper. The engine then
// describes that function as a plain Function: its prototype, constructor and
// tag come from Function.prototype and `new` constructs it. This pass finds the
// lowered functions in compiler output and arranges for each one, when it is
// created, to get the prototype a native async function (or async generator)
// has, and for lowered `function` forms to refuse `new`. Only functions the
// compiler lowered are marked: a lowered method's text ends with a comment its
// class or object recognizes. It only inserts text, never on a new line, and
// reports each insertion so stack positions can be mapped back through it.
import { parse } from 'acorn';
import { record } from './protocol';

type Node = Record<string, unknown> & { type: string; start: number; end: number };
function isNode(value: unknown): value is Node {
  return (
    record(value) &&
    typeof value.type === 'string' &&
    typeof value.start === 'number' &&
    typeof value.end === 'number'
  );
}

/** One insertion at an offset of the compiler output. */
interface Edit {
  position: number;
  text: string;
  /** Order at one position: closes, then statements, then opens (outermost first). */
  rank: number;
}

const HELPER_HINT = /^var __async(?:Generator)?\d* = /m;

function collectPatternNames(pattern: unknown, out: Set<string>): void {
  if (!isNode(pattern)) return;
  if (pattern.type === 'Identifier' && typeof pattern.name === 'string') out.add(pattern.name);
  else if (pattern.type === 'ArrayPattern' && Array.isArray(pattern.elements))
    for (const el of pattern.elements) collectPatternNames(el, out);
  else if (pattern.type === 'ObjectPattern' && Array.isArray(pattern.properties))
    for (const prop of pattern.properties)
      collectPatternNames(isNode(prop) && prop.type === 'Property' ? prop.value : prop, out);
  else if (pattern.type === 'AssignmentPattern') collectPatternNames(pattern.left, out);
  else if (pattern.type === 'RestElement') collectPatternNames(pattern.argument, out);
}

/** Top-level bindings declared by `tree`, plus whether it has async/async-generator functions. */
function inputInfo(tree: Node): { declared: Set<string>; hasA: boolean; hasG: boolean } {
  const declared = new Set<string>();
  let hasA = false;
  let hasG = false;
  const walk = (value: unknown, inFn: boolean, top: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, inFn, top);
      return;
    }
    if (!isNode(value)) return;
    const ty = value.type;
    const isFn =
      ty === 'FunctionDeclaration' ||
      ty === 'FunctionExpression' ||
      ty === 'ArrowFunctionExpression';
    if (isFn && value.async === true) {
      if (value.generator === true) hasG = true;
      else hasA = true;
    }
    if (!inFn) {
      if (ty === 'FunctionDeclaration') collectPatternNames(value.id, declared);
      else if (ty === 'VariableDeclaration' && Array.isArray(value.declarations)) {
        if (top || value.kind === 'var')
          for (const d of value.declarations) if (isNode(d)) collectPatternNames(d.id, declared);
      } else if (top && ty === 'ClassDeclaration') collectPatternNames(value.id, declared);
      else if (top && ty === 'ImportDeclaration' && Array.isArray(value.specifiers))
        for (const sp of value.specifiers) if (isNode(sp)) collectPatternNames(sp.local, declared);
    }
    const nextFn = inFn || isFn || ty === 'StaticBlock';
    const nextTop =
      !nextFn &&
      (ty === 'Program' ||
        (top &&
          (ty === 'ExportNamedDeclaration' ||
            ty === 'ExportDefaultDeclaration' ||
            ty === 'LabeledStatement')));
    for (const [k, child] of Object.entries(value))
      if (k !== 'type' && typeof child === 'object' && child !== null) walk(child, nextFn, nextTop);
  };
  walk(tree, false, true);
  return { declared, hasA, hasG };
}

function tryParse(text: string, module: boolean): Node | undefined {
  try {
    const parsed: unknown = parse(text, {
      ecmaVersion: 'latest',
      sourceType: module ? 'module' : 'script',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: module,
      allowHashBang: true,
    });
    return isNode(parsed) ? parsed : undefined;
  } catch {
    if (module) return undefined;
    // CJS `_compile` and generated bodies are top-level to esbuild but wrapped
    // inside `new Function` by the loader; an unlowered top-level `using` is
    // legal there yet rejected by a script parse, so retry as a module.
    try {
      const parsed: unknown = parse(text, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowReturnOutsideFunction: true,
      });
      return isNode(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
}

/**
 * The helpers the compiler injected into `outputTree`. esbuild renames its own
 * helper around top-level/unbound guest names (and renames shadowed local guest
 * names instead), so matching top-level boilerplate and excluding top-level
 * `input` bindings ignores `__async` inside comments, strings, properties or
 * nested locals that do not rename the helper.
 */
function injectedHelpers(outputTree: Node, input: string, module: boolean): Map<string, 'a' | 'g'> {
  const helpers = new Map<string, 'a' | 'g'>();
  const body = Array.isArray(outputTree.body) ? outputTree.body : [];
  const candidates: [string, 'a' | 'g'][] = [];
  for (const stmt of body) {
    if (!isNode(stmt) || stmt.type !== 'VariableDeclaration' || stmt.kind !== 'var') continue;
    if (!Array.isArray(stmt.declarations) || stmt.declarations.length !== 1) continue;
    const decl = stmt.declarations[0];
    if (!isNode(decl) || !isNode(decl.id) || decl.id.type !== 'Identifier') continue;
    const name = typeof decl.id.name === 'string' ? decl.id.name : '';
    if (!/^__async(?:Generator)?\d*$/.test(name)) continue;
    const init = decl.init;
    if (
      !isNode(init) ||
      init.type !== 'ArrowFunctionExpression' ||
      !Array.isArray(init.params) ||
      init.params.length !== 3 ||
      !isNode(init.body) ||
      init.body.type !== 'BlockStatement'
    )
      continue;
    const pn = init.params.map((p) =>
      isNode(p) && p.type === 'Identifier' && typeof p.name === 'string' ? p.name : '',
    );
    if (
      !/^__this\d*$/.test(pn[0]) ||
      !/^__arguments\d*$/.test(pn[1]) ||
      !/^generator\d*$/.test(pn[2])
    )
      continue;
    candidates.push([name, name.startsWith('__asyncGenerator') ? 'g' : 'a']);
  }
  if (candidates.length === 0) return helpers;
  const inputTree = tryParse(input, module);
  if (inputTree) {
    const info = inputInfo(inputTree);
    for (const [name, kind] of candidates) {
      if (info.declared.has(name)) continue;
      if (kind === 'a' ? info.hasA : info.hasG) helpers.set(name, kind);
    }
    return helpers;
  }
  for (const [name, kind] of candidates)
    if (!new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(input)) helpers.set(name, kind);
  return helpers;
}

/** The comment that ends the text of a lowered method of kind `kind`. */
export const methodMark = (runtime: string, kind: 'a' | 'g') => `/*${runtime}.${kind}*/`;

/**
 * `runtime` names the process global whose `a`, `g`, `k`, `n`, `c`, `o`
 * and `x` members implement the marks. Returns the output unchanged when the compiler
 * lowered nothing or the output does not parse.
 */
export function markLowered(
  output: string,
  input: string,
  runtime: string,
  module: boolean,
): { source: string; insertions: Map<number, number[]> } {
  const unchanged = { source: output, insertions: new Map<number, number[]>() };
  if (!HELPER_HINT.test(output)) return unchanged;
  const tree = tryParse(output, module);
  if (!tree) return unchanged;
  const helpers = injectedHelpers(tree, input, module);
  if (helpers.size === 0) return unchanged;
  const edits: Edit[] = [];
  const open = (node: Node, text: string) =>
    edits.push({ position: node.start, text, rank: 2 + 1 / (1 + node.end - node.start) });
  const close = (node: Node, text: string) =>
    edits.push({ position: node.end, text, rank: (node.end - node.start) / (1 + node.end) });
  const statement = (position: number, text: string) => edits.push({ position, text, rank: 1 });

  /** The helper kind when `node` is a function the compiler lowered. */
  const lowered = (node: Node): 'a' | 'g' | undefined => {
    if (
      node.type !== 'FunctionDeclaration' &&
      node.type !== 'FunctionExpression' &&
      node.type !== 'ArrowFunctionExpression'
    )
      return undefined;
    if (node.async === true || node.generator === true || !isNode(node.body)) return undefined;
    let call: unknown = node.body;
    if (node.body.type === 'BlockStatement') {
      const body = node.body.body;
      if (!Array.isArray(body) || body.length !== 1 || !isNode(body[0])) return undefined;
      if (body[0].type !== 'ReturnStatement') return undefined;
      call = body[0].argument;
    }
    if (!isNode(call) || call.type !== 'CallExpression' || !isNode(call.callee)) return undefined;
    if (call.callee.type !== 'Identifier' || typeof call.callee.name !== 'string') return undefined;
    const kind = helpers.get(call.callee.name);
    const args = call.arguments;
    if (!kind || !Array.isArray(args) || args.length !== 3) return undefined;
    const receiver = args[0];
    const generator = args[2];
    if (
      !isNode(receiver) ||
      !(
        receiver.type === 'ThisExpression' ||
        (receiver.type === 'Literal' && receiver.value === null)
      )
    )
      return undefined;
    if (
      !isNode(generator) ||
      generator.type !== 'FunctionExpression' ||
      generator.generator !== true
    )
      return undefined;
    return kind;
  };

  /** Lowered `function` forms keep their own [[Construct]]; the body refuses it. */
  const guard = (node: Node) => {
    if (node.type === 'ArrowFunctionExpression' || !isNode(node.body)) return;
    edits.push({
      position: node.body.start + 1,
      text: ` if (new.target) ${runtime}.x(new.target);`,
      rank: 1,
    });
  };

  /** The text that names an anonymous function the way its position would have. */
  const inferredName = (node: Node, parent: Node | undefined): string | undefined => {
    if (!parent) return undefined;
    const identifier = (value: unknown) =>
      isNode(value) && value.type === 'Identifier' && typeof value.name === 'string'
        ? value.name
        : undefined;
    switch (parent.type) {
      case 'VariableDeclarator':
        return parent.init === node ? identifier(parent.id) : undefined;
      case 'AssignmentExpression':
        return parent.right === node &&
          (parent.operator === '=' ||
            parent.operator === '||=' ||
            parent.operator === '&&=' ||
            parent.operator === '??=')
          ? identifier(parent.left)
          : undefined;
      case 'AssignmentPattern':
        return parent.right === node ? identifier(parent.left) : undefined;
      case 'ExportDefaultDeclaration':
        return 'default';
      case 'Property':
      case 'PropertyDefinition': {
        if (parent.value !== node) return undefined;
        if (parent.type === 'Property' && (parent.kind !== 'init' || parent.shorthand === true))
          return undefined;
        // Computed instance/static field keys evaluate at class definition, not
        // adjacent to `n()` at instantiation, so k/n tracking is object-literal only.
        if (parent.computed === true) return parent.type === 'Property' ? '' : undefined;
        const key = parent.key;
        if (isNode(key) && key.type === 'PrivateIdentifier' && typeof key.name === 'string')
          return '#' + key.name;
        const name = identifier(key) ?? (isNode(key) && key.type === 'Literal' ? key.value : null);
        // `__proto__: value` in an object literal sets the prototype; it names nothing.
        if (name === '__proto__' && parent.type === 'Property') return undefined;
        return typeof name === 'string' || typeof name === 'number' || typeof name === 'bigint'
          ? String(name)
          : undefined;
      }
      default:
        return undefined;
    }
  };

  // Statements that mark hoisted declarations, by the offset they go at.
  const scopeMarks = new Map<number, string>();
  const needsSemiAt = new Set<number>();
  const scopeStart = (body: Node, statements: unknown[]): number => {
    // A hashbang line stays first; the loader removes it after compilation.
    let position =
      body.type === 'StaticBlock'
        ? output.indexOf('{', body.start) + 1
        : body.type !== 'Program'
          ? body.start + 1
          : output.startsWith('#!')
            ? output.indexOf('\n') + 1
            : body.start;
    let sawDirective = false;
    for (const item of statements)
      if (
        isNode(item) &&
        item.type === 'ExpressionStatement' &&
        typeof item.directive === 'string'
      ) {
        position = item.end;
        sawDirective = true;
      } else break;
    if (sawDirective && position > 0 && output[position - 1] !== ';') needsSemiAt.add(position);
    return position;
  };
  /**
   * The last function declaration of each name in each scope: the binding
   * holds that one when the scope is entered, so only it may be marked there.
   */
  const declared = new Map<Node, Map<string, Node>>();
  const declarations: { node: Node; scope: Node; name: string; at: number; text: string }[] = [];
  /** Class bodies and object literals that define lowered methods, plus private-method marks invisible to ownKeys. */
  const containers = new Map<Node, { pub: boolean; stat: string; inst: string }>();

  const visit = (value: unknown, parent: Node | undefined, scope: Node | undefined) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, parent, scope);
      return;
    }
    if (!isNode(value)) return;
    const node = value;
    const kind = lowered(node);
    if (kind) {
      const mark = `${runtime}.${kind}`;
      if (node.type === 'FunctionDeclaration') {
        guard(node);
        const name = isNode(node.id) && typeof node.id.name === 'string' ? node.id.name : undefined;
        // A declaration is initialized when its scope is entered, so its mark
        // goes first in that scope. An anonymous default export gets a synthetic
        // local binding to preserve hoisting and is renamed back to "default".
        if (
          !name &&
          scope?.type === 'Program' &&
          parent?.type === 'ExportDefaultDeclaration' &&
          output.startsWith('function', node.start)
        ) {
          const synth = `${runtime}_d`;
          edits.push({ position: node.start + 8, text: ` ${synth}`, rank: 1 });
          const statements = Array.isArray(scope.body) ? scope.body : [];
          const at = scopeStart(scope, statements);
          scopeMarks.set(at, (scopeMarks.get(at) ?? '') + `${mark}(${synth}, "default", true);`);
        } else if (name && scope && parent) {
          const statements = Array.isArray(scope.body) ? scope.body : [];
          const text = `${mark}(${name});`;
          if (parent.type === 'SwitchCase')
            declarations.push({ node, scope: parent, name, at: node.start, text });
          else if (
            parent === scope ||
            ((parent.type === 'ExportNamedDeclaration' ||
              parent.type === 'ExportDefaultDeclaration') &&
              scope.type === 'Program')
          )
            declarations.push({ node, scope, name, at: scopeStart(scope, statements), text });
        }
      } else if (
        parent &&
        ((parent.type === 'MethodDefinition' && parent.value === node) ||
          (parent.type === 'Property' && parent.value === node && parent.method === true))
      ) {
        // Methods cannot be wrapped; their class or object marks them once built.
      } else if (!(parent?.type === 'CallExpression' && parent.callee === node)) {
        // A function called where it is written is never observed. Any other is
        // marked as it is created, keeping the name its position gives it.
        guard(node);
        const anonymous = node.type === 'ArrowFunctionExpression' || !isNode(node.id);
        const name = anonymous ? inferredName(node, parent) : undefined;
        // The callee of `new` is parenthesized so `new` applies to the function.
        const callee = parent?.type === 'NewExpression' && parent.callee === node ? '(' : '';
        const end = callee ? ')' : '';
        open(node, `${callee}${mark}(`);
        if (name === undefined) close(node, `)${end}`);
        else if (name === '' && parent && isNode(parent.key)) {
          // Parenthesized: the key may be a comma expression.
          open(parent.key, `${runtime}.k((`);
          close(parent.key, '))');
          close(node, `, ${runtime}.n())${end}`);
        } else close(node, `, ${JSON.stringify(name)})${end}`);
      }
    }
    if (
      node.type === 'FunctionDeclaration' &&
      isNode(node.id) &&
      typeof node.id.name === 'string'
    ) {
      const owner = parent?.type === 'SwitchCase' ? parent : scope;
      if (owner) {
        const names = declared.get(owner) ?? new Map<string, Node>();
        names.set(node.id.name, node);
        declared.set(owner, names);
      }
    }
    if (
      parent &&
      ((node.type === 'MethodDefinition' && node.kind === 'method') ||
        (node.type === 'Property' && node.method === true)) &&
      isNode(node.value)
    ) {
      const kind = lowered(node.value);
      // The method's own text ends with a comment naming this process's marks,
      // which no function the compiler did not lower here can carry.
      if (kind && isNode(node.value.body)) {
        const info = containers.get(parent) ?? { pub: false, stat: '', inst: '' };
        if (
          node.type === 'MethodDefinition' &&
          isNode(node.key) &&
          node.key.type === 'PrivateIdentifier' &&
          typeof node.key.name === 'string'
        ) {
          const call = `${runtime}.${kind}(this.#${node.key.name});`;
          if (node.static === true) info.stat += call;
          else info.inst += call;
        } else {
          edits.push({
            position: node.value.body.end - 1,
            text: methodMark(runtime, kind),
            rank: 1,
          });
          info.pub = true;
        }
        containers.set(parent, info);
      }
    }
    const opensScope =
      node.type === 'Program' || node.type === 'BlockStatement' || node.type === 'StaticBlock';
    for (const [key, child] of Object.entries(node))
      if (key !== 'type' && typeof child === 'object' && child !== null)
        visit(child, node, opensScope ? node : scope);
  };
  visit(tree, undefined, undefined);
  for (const { node, scope, name, at, text } of declarations)
    if (declared.get(scope)?.get(name) === node)
      scopeMarks.set(at, (scopeMarks.get(at) ?? '') + text);
  for (const [position, text] of scopeMarks)
    statement(position, (needsSemiAt.has(position) ? ';' : '') + text);
  for (const [container, info] of containers)
    if (container.type === 'ClassBody') {
      // Methods install before static blocks/fields; inserting at the start of the
      // body marks before any user static or instance initializer can observe them.
      let text = '';
      if (info.pub || info.stat)
        text += ` static { ${info.pub ? `${runtime}.c(this);` : ''}${info.stat} }`;
      if (info.inst) text += ` #${runtime}_pm = (${info.inst.replaceAll(';', ',')} 0);`;
      statement(container.start + 1, text + ' ');
    } else {
      open(container, `${runtime}.o(`);
      close(container, ')');
    }
  if (edits.length === 0) return unchanged;

  edits.sort((a, b) => a.position - b.position || a.rank - b.rank);
  // Line starts of the output, to report each insertion by line and column.
  const lineStarts = [0];
  for (let index = output.indexOf('\n'); index >= 0; index = output.indexOf('\n', index + 1))
    lineStarts.push(index + 1);
  const insertions = new Map<number, number[]>();
  let line = 0;
  let source = '';
  let copied = 0;
  for (const edit of edits) {
    while (line + 1 < lineStarts.length && lineStarts[line + 1] <= edit.position) line++;
    const pairs = insertions.get(line) ?? [];
    const column = edit.position - lineStarts[line];
    // Insertions at one column add up.
    if (pairs.length && pairs[pairs.length - 2] === column)
      pairs[pairs.length - 1] += edit.text.length;
    else pairs.push(column, edit.text.length);
    insertions.set(line, pairs);
    source += output.slice(copied, edit.position) + edit.text;
    copied = edit.position;
  }
  return { source: source + output.slice(copied), insertions };
}

/**
 * The members compiled output calls (`a`, `g`, `k`, `n`, `c`, `o`, `x`). The
 * prototypes are the engine's, read before guest code runs; their
 * `constructor` is whatever the loader installed there. Every built-in the
 * marks use is captured here too, before guest code runs, and called
 * uncurried: a guest that replaces Function.prototype.toString or a Reflect
 * method neither breaks marking nor observes a call native would not make.
 */
export function createLoweredMarks(
  runtime: string,
  onMark?: (fn: object, kind: 'AsyncFunction' | 'AsyncGeneratorFunction') => void,
) {
  // call.bind(call)(method, self, ...args) is method.call(self, ...args); the
  // type only states that.
  const uncurry = Function.prototype.call.bind(Function.prototype.call) as <T>(
    method: (this: T, ...args: never[]) => unknown,
    self: T,
    ...args: unknown[]
  ) => unknown;
  const sourceOf = Function.prototype.toString;
  const endsWith = String.prototype.endsWith;
  const description = Reflect.getOwnPropertyDescriptor(Symbol.prototype, 'description')?.get;
  const { ownKeys, getOwnPropertyDescriptor, getPrototypeOf, setPrototypeOf, defineProperty } =
    Reflect;
  const functionPrototype = Function.prototype;
  const create = Object.create;
  const hasOwn = Object.hasOwn;
  /**
   * The value of an own data property, read without calling anything: a
   * descriptor of an accessor has no own `value`, and an inherited one could be
   * a guest getter.
   */
  const ownValue = (target: object, property: PropertyKey): unknown => {
    const descriptor = getOwnPropertyDescriptor(target, property);
    return descriptor && hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  };
  const NativeTypeError = TypeError;
  const prototypes = {
    a: getPrototypeOf(async () => {}) as object,
    g: getPrototypeOf(async function* () {}) as object,
  };
  const dataDescriptor = (value: string | number): PropertyDescriptor => {
    const descriptor: PropertyDescriptor = create(null);
    descriptor.configurable = true;
    descriptor.value = value;
    return descriptor;
  };
  const mark =
    (prototype: object, label: 'AsyncFunction' | 'AsyncGeneratorFunction') =>
    (fn: unknown, name?: string, force?: boolean, length?: number): unknown => {
      if (typeof fn === 'function') {
        setPrototypeOf(fn, prototype);
        onMark?.(fn, label);
        // A function's own `name` is a data property; reading it calls nothing.
        // The descriptor has no prototype, so inherited `get`/`set` are not read.
        if (name !== undefined && (force === true || fn.name === ''))
          defineProperty(fn, 'name', dataDescriptor(name));
        if (length !== undefined) defineProperty(fn, 'length', dataDescriptor(length));
      }
      return fn;
    };
  // ToPropertyKey, exactly: the engine converts the key of a literal. A
  // computed key accepts any value; the type only describes the result.
  const toKey = (value: unknown): PropertyKey => ownKeys({ [value as PropertyKey]: 0 })[0];
  // The key of the computed property being defined; nothing runs between
  // `k` and the `n` that reads it.
  let key: PropertyKey = '';
  const endings = { a: methodMark(runtime, 'a') + '}', g: methodMark(runtime, 'g') + '}' };
  /** Marks the own methods of `target` whose text ends with this process's mark. */
  const methods = (target: unknown) => {
    if ((typeof target !== 'object' && typeof target !== 'function') || target === null) return;
    const keys = ownKeys(target);
    for (let index = 0; index < keys.length; index++) {
      const fn = ownValue(target, keys[index]);
      if (typeof fn !== 'function' || getPrototypeOf(fn) !== functionPrototype) continue;
      const text = uncurry(sourceOf, fn);
      if (uncurry(endsWith, text, endings.a)) {
        setPrototypeOf(fn, prototypes.a);
        onMark?.(fn, 'AsyncFunction');
      } else if (uncurry(endsWith, text, endings.g)) {
        setPrototypeOf(fn, prototypes.g);
        onMark?.(fn, 'AsyncGeneratorFunction');
      }
    }
  };
  return {
    a: mark(prototypes.a, 'AsyncFunction'),
    g: mark(prototypes.g, 'AsyncGeneratorFunction'),
    rn: (fn: unknown, name: string): unknown => {
      if (typeof fn === 'function') defineProperty(fn, 'name', dataDescriptor(name));
      return fn;
    },
    k: (value: unknown): PropertyKey => (key = toKey(value)),
    n: (): string => {
      // ownKeys yields only strings and symbols.
      if (typeof key !== 'symbol') return key as string;
      const text = description ? uncurry(description, key) : undefined;
      return typeof text === 'string' ? '[' + text + ']' : '';
    },
    c: (cls: unknown) => {
      methods(cls);
      if (typeof cls === 'function') methods(ownValue(cls, 'prototype'));
    },
    o: (object: unknown) => {
      methods(object);
      return object;
    },
    x: (target: unknown) => {
      // The engine names the callee expression, which is not known here.
      // Only a plain own string: a `name` getter on new.target is never called.
      const own = typeof target === 'function' ? ownValue(target, 'name') : undefined;
      const name = typeof own === 'string' ? own : '';
      throw new NativeTypeError((name || '(intermediate value)') + ' is not a constructor');
    },
  };
}
