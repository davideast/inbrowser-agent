import { parse } from 'acorn';
import type { ImportAttributes } from './module-hooks';

export interface SyncEsmImportBinding {
  kind: 'default' | 'named' | 'namespace';
  /** Imported export name (`'default'` for default, `'*'` for namespace). */
  imported: string;
  /** Local binding identifier. */
  local: string;
}

export interface SyncEsmReexportBinding {
  /** Imported export name, or `null` for `*` (`export *` / `export * as ns`). */
  imported: string | null;
  /** Exported name, or `null` for bare `export * from`. */
  exported: string | null;
}

export interface SyncEsmImport {
  /** Zero-based slot index passed to the factory's import hook. */
  index: number;
  specifier: string;
  attributes: ImportAttributes;
  kind: 'side-effect' | 'import' | 'reexport' | 'reexport-all' | 'reexport-namespace';
  /** Local bindings introduced by an `import` declaration. */
  bindings: SyncEsmImportBinding[];
  /** Exported bindings introduced by a re-export declaration. */
  reexports: SyncEsmReexportBinding[];
}

export interface SyncEsmExportBinding {
  /** Exported name (including `'default'`, `'module.exports'`, or string literals). */
  exported: string;
  /**
   * - `'local'`: declared in this module (`local` is `null` for anonymous/expression default).
   * - `'reexport'`: forwarded from `imports[importIndex]` (`imported` is the source export name).
   * - `'namespace'`: namespace object of `imports[importIndex]`.
   */
  kind: 'local' | 'reexport' | 'namespace';
  local?: string | null;
  importIndex?: number;
  imported?: string;
}

export interface CompileSyncEsmOptions {
  /** Identifier prefix hint for generated runtime bindings (default `'__ib'`). */
  prefix?: string;
  /** Skip factory code generation and return static metadata plus TLA detection only. */
  metadataOnly?: boolean;
}

export type SyncEsmParams = readonly [
  importHook: string,
  exportHook: string,
  notifyHook: string,
  meta: string,
  dynamicImportHook: string,
];

export interface SyncEsmResult {
  hasTopLevelAwait: boolean;
  imports: SyncEsmImport[];
  exportNames: string[];
  exportBindings: SyncEsmExportBinding[];
  starReexports: string[];
  /** True when `"module.exports"` is explicitly exported or explicitly re-exported. */
  hasModuleExports: boolean;
  /** Collision-safe factory parameter names: `[import, export, notify, meta, dynamicImport]`. */
  params: SyncEsmParams;
  /**
   * Synchronous strict-mode factory body, or `null` when `hasTopLevelAwait` or
   * `options.metadataOnly` is true. Invoke the compiled function with `this` set
   * to `undefined`. The import hook receives the `SyncEsmImport.index` and returns
   * that dependency's namespace object. The export hook (omitted when there are no
   * explicit exports) receives a null-prototype map of `name -> () => value` getters
   * before any dependency is imported.
   */
  code: string | null;
}

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

interface Scope {
  parent: Scope | null;
  bindings: Set<string>;
  isVarScope: boolean;
}

interface Edit {
  start: number;
  end: number;
  /** 0 = close insertion (inner-first), 1 = open insertion (outer-first), 2 = replacement. */
  phase: 0 | 1 | 2;
  order: number;
  text: string;
}

interface ImportedBinding {
  importIndex: number;
  /** `null` for namespace imports (`import * as ns`), otherwise the exact imported name. */
  imported: string | null;
}

type Role = 'expr' | 'callee' | 'typeof' | 'mutate' | 'bind';

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const NON_LINE_RE = /[^\r\n\u2028\u2029]/g;
const UNICODE_ESC_RE = /\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g;

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AstNode).type === 'string' &&
    typeof (value as AstNode).start === 'number' &&
    typeof (value as AstNode).end === 'number'
  );
}

function asNodes(value: unknown): AstNode[] {
  return Array.isArray(value) ? (value as AstNode[]) : [];
}

function stripLeading(source: string): string {
  const clean = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  return clean.startsWith('#!') ? clean.replace(/^#![^\r\n\u2028\u2029]*/, '') : clean;
}

function keepNewlines(source: string, start: number, end: number): string {
  return start >= end ? '' : source.slice(start, end).replace(NON_LINE_RE, '');
}

function strLit(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function memberExpr(obj: string, name: string): string {
  return name !== '__proto__' && IDENT_RE.test(name) ? `${obj}.${name}` : `${obj}[${strLit(name)}]`;
}

function propKey(name: string): string {
  if (name === '__proto__') return '["__proto__"]';
  return IDENT_RE.test(name) ? name : strLit(name);
}

function moduleExportName(node: AstNode): string {
  return node.type === 'Identifier' ? String(node.name) : String(node.value);
}

function unwrapParens(node: AstNode): AstNode {
  let cur = node;
  while (cur.type === 'ParenthesizedExpression' && isNode(cur.expression)) {
    cur = cur.expression;
  }
  return cur;
}

function readAttributes(raw: unknown): ImportAttributes {
  const list = asNodes(raw);
  if (list.length === 0) return {};
  const attrs: ImportAttributes = Object.create(null) as ImportAttributes;
  for (const attr of list) {
    if (isNode(attr.key) && isNode(attr.value)) {
      attrs[moduleExportName(attr.key)] = String(attr.value.value);
    }
  }
  return { ...attrs };
}

function pickPrefix(source: string, base = '__ib'): string {
  if (!IDENT_RE.test(base)) {
    throw new RangeError(`Invalid identifier prefix: ${base}`);
  }
  const hay = source.includes('\\u')
    ? source.replace(UNICODE_ESC_RE, (match, braced: string | undefined, hex: string) => {
        const cp = Number.parseInt(braced ?? hex, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      })
    : source;
  let prefix = base;
  let n = 0;
  while (hay.includes(prefix)) {
    prefix = `${base}${n++}`;
  }
  return prefix;
}

/** Finds the opening `(` of an anonymous `FunctionDeclaration`, skipping comments. */
function findParamParen(source: string, start: number, end: number): number {
  for (let i = start; i < end; i++) {
    const ch = source[i];
    if (ch === '(') return i;
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (
        i < end &&
        source[i] !== '\n' &&
        source[i] !== '\r' &&
        source[i] !== '\u2028' &&
        source[i] !== '\u2029'
      ) {
        i++;
      }
    } else if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close < 0) break;
      i = close + 1;
    }
  }
  throw new SyntaxError('Missing parameter list in default function declaration');
}

function collectPatternNames(node: unknown, out: Set<string>): void {
  if (!isNode(node)) return;
  switch (node.type) {
    case 'Identifier':
      out.add(String(node.name));
      return;
    case 'ArrayPattern':
      for (const el of asNodes(node.elements)) collectPatternNames(el, out);
      return;
    case 'ObjectPattern':
      for (const prop of asNodes(node.properties)) {
        if (prop.type === 'Property') collectPatternNames(prop.value, out);
        else collectPatternNames(prop, out);
      }
      return;
    case 'RestElement':
      collectPatternNames(node.argument, out);
      return;
    case 'AssignmentPattern':
      collectPatternNames(node.left, out);
      return;
  }
}

function collectDeclNames(decl: AstNode, out: Set<string>): void {
  for (const d of asNodes(decl.declarations)) collectPatternNames(d.id, out);
}

function collectLexicals(stmts: readonly AstNode[], out: Set<string>): void {
  for (const stmt of stmts) {
    if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
      collectDeclNames(stmt, out);
    } else if (
      (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') &&
      isNode(stmt.id)
    ) {
      out.add(String(stmt.id.name));
    }
  }
}

function collectVars(node: unknown, out: Set<string>): void {
  if (!isNode(node)) return;
  switch (node.type) {
    case 'VariableDeclaration':
      if (node.kind === 'var') collectDeclNames(node, out);
      return;
    case 'Program':
    case 'BlockStatement':
    case 'StaticBlock':
      for (const stmt of asNodes(node.body)) collectVars(stmt, out);
      return;
    case 'ExportNamedDeclaration':
      collectVars(node.declaration, out);
      return;
    case 'IfStatement':
      collectVars(node.consequent, out);
      collectVars(node.alternate, out);
      return;
    case 'ForStatement':
      collectVars(node.init, out);
      collectVars(node.body, out);
      return;
    case 'ForInStatement':
    case 'ForOfStatement':
      collectVars(node.left, out);
      collectVars(node.body, out);
      return;
    case 'WhileStatement':
    case 'DoWhileStatement':
    case 'LabeledStatement':
      collectVars(node.body, out);
      return;
    case 'SwitchStatement':
      for (const c of asNodes(node.cases)) {
        for (const stmt of asNodes(c.consequent)) collectVars(stmt, out);
      }
      return;
    case 'TryStatement':
      collectVars(node.block, out);
      if (isNode(node.handler)) collectVars(node.handler.body, out);
      collectVars(node.finalizer, out);
      return;
  }
}

function detectTopLevelAwait(value: unknown): boolean {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (detectTopLevelAwait(item)) return true;
    }
    return false;
  }
  if (!isNode(value)) return false;
  switch (value.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'StaticBlock':
    case 'Literal':
    case 'Identifier':
    case 'PrivateIdentifier':
    case 'ImportDeclaration':
    case 'ExportAllDeclaration':
      return false;
    case 'AwaitExpression':
      return true;
    case 'ForOfStatement':
      if (value.await === true) return true;
      break;
    case 'VariableDeclaration':
      if (value.kind === 'await using') return true;
      break;
    case 'PropertyDefinition':
    case 'MethodDefinition':
      return value.computed === true && detectTopLevelAwait(value.key);
  }
  for (const child of Object.values(value)) {
    if (typeof child === 'object' && child !== null && detectTopLevelAwait(child)) return true;
  }
  return false;
}

function makeScope(parent: Scope | null, isVarScope: boolean): Scope {
  return { parent, bindings: new Set(), isVarScope };
}

function nearestVarScope(scope: Scope): Scope {
  let cur = scope;
  while (!cur.isVarScope && cur.parent) cur = cur.parent;
  return cur;
}

/**
 * Builds a trailing ESM snippet that registers a browser-evaluated module's
 * own live namespace object (covering `export default`, string-literal exports,
 * and `export *` re-exports) without shifting any preceding source line.
 */
export function buildEsmNamespaceRegistration(
  source: string,
  selfUrl: string,
  registerExpr: string,
  identity: string,
  prefix?: string,
): string {
  const id = `${pickPrefix(source, prefix)}_self`;
  return `\n;import * as ${id} from ${strLit(selfUrl)};${registerExpr}(${strLit(identity)},${id});`;
}

/**
 * Compiles a strict-mode ES module into static graph metadata and, when free of
 * top-level `await`, a synchronous factory body preserving live bindings, TDZ,
 * hoisted function exports, and original line numbers.
 */
export function compileSyncEsm(source: string, options?: CompileSyncEsmOptions): SyncEsmResult {
  const clean = stripLeading(source);
  const program = parse(clean, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    preserveParens: true,
  }) as unknown as AstNode;
  const body = asNodes(program.body);

  const prefix = pickPrefix(clean, options?.prefix);
  const importId = `${prefix}_import`;
  const exportId = `${prefix}_export`;
  const notifyId = `${prefix}_notify`;
  const metaId = `${prefix}_meta`;
  const dynImportId = `${prefix}_dyn_import`;
  const defaultId = `${prefix}_d`;
  const setId = `${prefix}_set`;
  const roId = `${prefix}_ro`;
  const argsId = `${prefix}_args`;
  const params: SyncEsmParams = [importId, exportId, notifyId, metaId, dynImportId];
  const modVar = (index: number) => `${prefix}_m${index}`;

  const imports: SyncEsmImport[] = [];
  const starReexports: string[] = [];
  const importedBindings = new Map<string, ImportedBinding>();
  const stmtImportIndex = new Map<AstNode, number>();
  const usedImports = new Set<number>();
  const root = makeScope(null, true);
  const topLevelConsts = new Set<string>();

  const recordTopDecl = (decl: unknown) => {
    if (!isNode(decl)) return;
    if (decl.type === 'VariableDeclaration') {
      if (decl.kind !== 'var') collectDeclNames(decl, root.bindings);
      if (decl.kind === 'const' || decl.kind === 'using' || decl.kind === 'await using') {
        collectDeclNames(decl, topLevelConsts);
      }
    } else if (
      (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') &&
      isNode(decl.id)
    ) {
      root.bindings.add(String(decl.id.name));
    }
  };

  // Pass 1: collect static imports in source order plus all top-level bindings
  // so `export { x }` appearing before its `import` or `const` resolves cleanly.
  collectVars(program, root.bindings);
  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration' && isNode(stmt.source)) {
      const index = imports.length;
      const bindings: SyncEsmImportBinding[] = [];
      for (const spec of asNodes(stmt.specifiers)) {
        const local = String((spec.local as AstNode).name);
        root.bindings.add(local);
        if (spec.type === 'ImportDefaultSpecifier') {
          bindings.push({ kind: 'default', imported: 'default', local });
          importedBindings.set(local, { importIndex: index, imported: 'default' });
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          bindings.push({ kind: 'namespace', imported: '*', local });
          importedBindings.set(local, { importIndex: index, imported: null });
        } else if (spec.type === 'ImportSpecifier' && isNode(spec.imported)) {
          const imported = moduleExportName(spec.imported);
          bindings.push({ kind: 'named', imported, local });
          importedBindings.set(local, { importIndex: index, imported });
        }
      }
      if (bindings.length > 0) usedImports.add(index);
      imports.push({
        index,
        specifier: String(stmt.source.value),
        attributes: readAttributes(stmt.attributes),
        kind: bindings.length === 0 ? 'side-effect' : 'import',
        bindings,
        reexports: [],
      });
      stmtImportIndex.set(stmt, index);
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (isNode(stmt.source)) {
        const index = imports.length;
        const reexports: SyncEsmReexportBinding[] = asNodes(stmt.specifiers).map((spec) => ({
          imported: moduleExportName(spec.local as AstNode),
          exported: moduleExportName(spec.exported as AstNode),
        }));
        if (reexports.length > 0) usedImports.add(index);
        imports.push({
          index,
          specifier: String(stmt.source.value),
          attributes: readAttributes(stmt.attributes),
          kind: 'reexport',
          bindings: [],
          reexports,
        });
        stmtImportIndex.set(stmt, index);
      } else {
        recordTopDecl(stmt.declaration);
      }
    } else if (stmt.type === 'ExportAllDeclaration' && isNode(stmt.source)) {
      const index = imports.length;
      const specifier = String(stmt.source.value);
      const exported = isNode(stmt.exported) ? moduleExportName(stmt.exported) : null;
      if (exported === null) starReexports.push(specifier);
      else usedImports.add(index);
      imports.push({
        index,
        specifier,
        attributes: readAttributes(stmt.attributes),
        kind: exported === null ? 'reexport-all' : 'reexport-namespace',
        bindings: [],
        reexports: [{ imported: null, exported }],
      });
      stmtImportIndex.set(stmt, index);
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      recordTopDecl(stmt.declaration);
    } else {
      recordTopDecl(stmt);
    }
  }

  const hasTopLevelAwait = /\bawait\b/.test(clean) && detectTopLevelAwait(program);
  const emitCode = !hasTopLevelAwait && options?.metadataOnly !== true;

  const exportNames: string[] = [];
  const exportBindings: SyncEsmExportBinding[] = [];
  const mutableExportedLocals = new Set<string>();
  const getters: string[] = [];
  const edits: Edit[] = [];
  let seq = 0;
  let anonDefaultFn = false;
  let hasModuleExports = false;

  const addOpen = (pos: number, text: string, id: number) => {
    edits.push({ start: pos, end: pos, phase: 1, order: id, text });
  };
  const addClose = (pos: number, text: string, id: number) => {
    edits.push({ start: pos, end: pos, phase: 0, order: -id, text });
  };
  const addReplace = (start: number, end: number, text: string) => {
    edits.push({ start, end, phase: 2, order: 0, text });
  };
  const blankStmt = (start: number, end: number) => {
    if (emitCode) addReplace(start, end, ';' + keepNewlines(clean, start, end));
  };
  const addExport = (binding: SyncEsmExportBinding, expr: string) => {
    exportNames.push(binding.exported);
    exportBindings.push(binding);
    if (binding.exported === 'module.exports') hasModuleExports = true;
    if (emitCode) getters.push(`${propKey(binding.exported)}:()=>${expr}`);
  };
  const addLocalExport = (exported: string, local: string) => {
    addExport({ exported, kind: 'local', local }, local);
    if (!topLevelConsts.has(local)) mutableExportedLocals.add(local);
  };

  // Pass 2: collect export metadata and emit top-level module-declaration edits.
  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration') {
      blankStmt(stmt.start, stmt.end);
    } else if (stmt.type === 'ExportAllDeclaration') {
      const index = stmtImportIndex.get(stmt)!;
      if (isNode(stmt.exported)) {
        addExport(
          { exported: moduleExportName(stmt.exported), kind: 'namespace', importIndex: index },
          modVar(index),
        );
      }
      blankStmt(stmt.start, stmt.end);
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (isNode(stmt.source)) {
        const index = stmtImportIndex.get(stmt)!;
        for (const spec of asNodes(stmt.specifiers)) {
          const imported = moduleExportName(spec.local as AstNode);
          const exported = moduleExportName(spec.exported as AstNode);
          addExport(
            { exported, kind: 'reexport', importIndex: index, imported },
            memberExpr(modVar(index), imported),
          );
        }
        blankStmt(stmt.start, stmt.end);
      } else if (isNode(stmt.declaration)) {
        const decl = stmt.declaration;
        if (decl.type === 'VariableDeclaration') {
          const names = new Set<string>();
          collectDeclNames(decl, names);
          for (const name of names) addLocalExport(name, name);
        } else if (isNode(decl.id)) {
          const name = String(decl.id.name);
          addLocalExport(name, name);
        }
        blankStmt(stmt.start, decl.start);
      } else {
        for (const spec of asNodes(stmt.specifiers)) {
          const local = moduleExportName(spec.local as AstNode);
          const exported = moduleExportName(spec.exported as AstNode);
          const imp = importedBindings.get(local);
          if (imp) {
            if (imp.imported === null) {
              addExport(
                { exported, kind: 'namespace', importIndex: imp.importIndex },
                modVar(imp.importIndex),
              );
            } else {
              addExport(
                {
                  exported,
                  kind: 'reexport',
                  importIndex: imp.importIndex,
                  imported: imp.imported,
                },
                memberExpr(modVar(imp.importIndex), imp.imported),
              );
            }
          } else {
            addLocalExport(exported, local);
          }
        }
        blankStmt(stmt.start, stmt.end);
      }
    } else if (stmt.type === 'ExportDefaultDeclaration' && isNode(stmt.declaration)) {
      const decl = stmt.declaration;
      if (decl.type === 'FunctionDeclaration') {
        if (isNode(decl.id)) {
          addLocalExport('default', String(decl.id.name));
          blankStmt(stmt.start, decl.start);
        } else {
          anonDefaultFn = true;
          addExport({ exported: 'default', kind: 'local', local: null }, defaultId);
          if (emitCode) {
            blankStmt(stmt.start, decl.start);
            addOpen(findParamParen(clean, decl.start, decl.end), ` ${defaultId}`, ++seq);
          }
        }
      } else if (decl.type === 'ClassDeclaration' && isNode(decl.id)) {
        addLocalExport('default', String(decl.id.name));
        blankStmt(stmt.start, decl.start);
      } else {
        addExport({ exported: 'default', kind: 'local', local: null }, defaultId);
        if (emitCode) {
          const inner = unwrapParens(decl);
          const isAnon =
            inner.type === 'ArrowFunctionExpression' ||
            ((inner.type === 'FunctionExpression' ||
              inner.type === 'ClassExpression' ||
              inner.type === 'ClassDeclaration') &&
              !isNode(inner.id));
          const lead = `;const ${defaultId}=${isAnon ? '{default:' : ''}`;
          const tail = isAnon ? '}.default;' : ';';
          addReplace(stmt.start, decl.start, lead + keepNewlines(clean, stmt.start, decl.start));
          if (decl.end === stmt.end) addClose(decl.end, tail, ++seq);
          else addReplace(decl.end, stmt.end, tail + keepNewlines(clean, decl.end, stmt.end));
        }
      }
    }
  }

  if (!emitCode) {
    return {
      hasTopLevelAwait,
      imports,
      exportNames,
      exportBindings,
      starReexports,
      hasModuleExports,
      params,
      code: null,
    };
  }

  let needsSet = false;
  let needsReadOnly = false;
  let needsNoArgs = false;

  const isShadowed = (name: string, scope: Scope): boolean => {
    for (let s: Scope | null = scope; s && s !== root; s = s.parent) {
      if (s.bindings.has(name)) return true;
    }
    return false;
  };

  const patternMutatesExport = (node: unknown, scope: Scope): boolean => {
    if (!isNode(node) || mutableExportedLocals.size === 0) return false;
    switch (node.type) {
      case 'Identifier': {
        const name = String(node.name);
        return mutableExportedLocals.has(name) && !isShadowed(name, scope);
      }
      case 'ParenthesizedExpression':
        return patternMutatesExport(node.expression, scope);
      case 'ArrayPattern':
        return asNodes(node.elements).some((el) => patternMutatesExport(el, scope));
      case 'ObjectPattern':
        return asNodes(node.properties).some((prop) =>
          patternMutatesExport(prop.type === 'Property' ? prop.value : prop, scope),
        );
      case 'RestElement':
        return patternMutatesExport(node.argument, scope);
      case 'AssignmentPattern':
        return patternMutatesExport(node.left, scope);
      default:
        return false;
    }
  };

  // ExpressionStatements preceded by another statement in a StatementList need a
  // leading `;` if their first token is rewritten to start with `(` (ASI guard).
  const stmtListExprStarts = new Set<number>();
  const visitStmtList = (stmts: readonly AstNode[], scope: Scope) => {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (i > 0 && stmt.type === 'ExpressionStatement') stmtListExprStarts.add(stmt.start);
      visit(stmt, scope, 'expr', false);
    }
  };

  const visit = (value: unknown, scope: Scope, role: Role, shorthand: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, scope, role, false);
      return;
    }
    if (!isNode(value)) return;
    switch (value.type) {
      case 'Literal':
      case 'PrivateIdentifier':
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
        return;
      case 'ExportNamedDeclaration':
        if (isNode(value.declaration)) visit(value.declaration, scope, 'expr', false);
        return;
      case 'ExportDefaultDeclaration':
        visit(value.declaration, scope, 'expr', false);
        return;
      case 'LabeledStatement':
        visit(value.body, scope, 'expr', false);
        return;
      case 'MetaProperty':
        if (
          isNode(value.meta) &&
          value.meta.name === 'import' &&
          isNode(value.property) &&
          value.property.name === 'meta'
        ) {
          addReplace(value.start, value.end, metaId + keepNewlines(clean, value.start, value.end));
        }
        return;
      case 'ImportExpression':
        addReplace(value.start, value.start + 6, dynImportId);
        visit(value.source, scope, 'expr', false);
        if (value.options) visit(value.options, scope, 'expr', false);
        return;
      case 'Identifier': {
        if (role === 'bind') return;
        const name = String(value.name);
        const imp = importedBindings.get(name);
        let text: string | undefined;
        if (imp && !isShadowed(name, scope)) {
          const mv = modVar(imp.importIndex);
          if (imp.imported === null) {
            text = mv;
          } else if (role === 'mutate') {
            needsReadOnly = true;
            text = `${roId}(${mv},${strLit(imp.imported)}).v`;
          } else if (role === 'callee') {
            const guard = stmtListExprStarts.has(value.start) ? ';' : '';
            text = `${guard}(0,${memberExpr(mv, imp.imported)})`;
          } else {
            text = memberExpr(mv, imp.imported);
          }
        } else if (name === 'arguments' && !isShadowed('arguments', scope)) {
          if (role === 'typeof') {
            text = 'globalThis.arguments';
          } else {
            needsNoArgs = true;
            const guard = stmtListExprStarts.has(value.start) ? ';' : '';
            text = `${guard}(${argsId}())`;
          }
        }
        if (text !== undefined) {
          if (shorthand) text = `${clean.slice(value.start, value.end)}:${text}`;
          addReplace(value.start, value.end, text);
        }
        return;
      }
      case 'ParenthesizedExpression':
        visit(value.expression, scope, role, false);
        return;
      case 'CallExpression':
        visit(value.callee, scope, 'callee', false);
        visit(value.arguments, scope, 'expr', false);
        return;
      case 'TaggedTemplateExpression':
        visit(value.tag, scope, 'callee', false);
        visit(value.quasi, scope, 'expr', false);
        return;
      case 'UnaryExpression':
        visit(value.argument, scope, value.operator === 'typeof' ? 'typeof' : 'expr', false);
        return;
      case 'MemberExpression':
        visit(value.object, scope, 'expr', false);
        if (value.computed === true) visit(value.property, scope, 'expr', false);
        return;
      case 'Property':
        if (value.computed === true) visit(value.key, scope, 'expr', false);
        visit(value.value, scope, role, value.shorthand === true);
        return;
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (value.computed === true) visit(value.key, scope, 'expr', false);
        visit(value.value, scope, 'expr', false);
        return;
      case 'VariableDeclarator':
        visit(value.id, scope, 'bind', false);
        visit(value.init, scope, 'expr', false);
        return;
      case 'ArrayPattern':
        visit(value.elements, scope, role, false);
        return;
      case 'ObjectPattern':
        visit(value.properties, scope, role, false);
        return;
      case 'RestElement':
        visit(value.argument, scope, role, false);
        return;
      case 'AssignmentPattern':
        visit(value.left, scope, role, shorthand);
        visit(value.right, scope, 'expr', false);
        return;
      case 'AssignmentExpression':
        if (patternMutatesExport(value.left, scope)) {
          needsSet = true;
          const id = ++seq;
          addOpen(value.start, `${setId}(`, id);
          addClose(value.end, ')', id);
        }
        visit(value.left, scope, 'mutate', false);
        visit(value.right, scope, 'expr', false);
        return;
      case 'UpdateExpression':
        if (patternMutatesExport(value.argument, scope)) {
          needsSet = true;
          const id = ++seq;
          addOpen(value.start, `${setId}(`, id);
          addClose(value.end, ')', id);
        }
        visit(value.argument, scope, 'mutate', false);
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const paramScope = makeScope(scope, false);
        if (value.type === 'FunctionExpression' && isNode(value.id)) {
          paramScope.bindings.add(String(value.id.name));
        }
        if (value.type !== 'ArrowFunctionExpression') {
          paramScope.bindings.add('arguments');
        }
        const fnParams = asNodes(value.params);
        for (const p of fnParams) collectPatternNames(p, paramScope.bindings);
        for (const p of fnParams) visit(p, paramScope, 'bind', false);
        if (isNode(value.body) && value.body.type === 'BlockStatement') {
          const bodyScope = makeScope(paramScope, true);
          const stmts = asNodes(value.body.body);
          collectVars(value.body, bodyScope.bindings);
          collectLexicals(stmts, bodyScope.bindings);
          visitStmtList(stmts, bodyScope);
        } else {
          visit(value.body, paramScope, 'expr', false);
        }
        return;
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        let inner = scope;
        if (isNode(value.id)) {
          inner = makeScope(scope, false);
          inner.bindings.add(String(value.id.name));
        }
        visit(value.superClass, inner, 'expr', false);
        visit(value.body, inner, 'expr', false);
        return;
      }
      case 'StaticBlock': {
        const inner = makeScope(scope, true);
        const stmts = asNodes(value.body);
        collectVars(value, inner.bindings);
        collectLexicals(stmts, inner.bindings);
        visitStmtList(stmts, inner);
        return;
      }
      case 'BlockStatement': {
        const inner = makeScope(scope, false);
        const stmts = asNodes(value.body);
        collectLexicals(stmts, inner.bindings);
        visitStmtList(stmts, inner);
        return;
      }
      case 'SwitchStatement': {
        visit(value.discriminant, scope, 'expr', false);
        const inner = makeScope(scope, false);
        const cases = asNodes(value.cases);
        for (const c of cases) collectLexicals(asNodes(c.consequent), inner.bindings);
        for (const c of cases) {
          visit(c.test, inner, 'expr', false);
          visitStmtList(asNodes(c.consequent), inner);
        }
        return;
      }
      case 'CatchClause': {
        let inner = scope;
        if (isNode(value.param)) {
          inner = makeScope(scope, false);
          collectPatternNames(value.param, inner.bindings);
          visit(value.param, inner, 'bind', false);
        }
        visit(value.body, inner, 'expr', false);
        return;
      }
      case 'ForStatement': {
        let inner = scope;
        if (
          isNode(value.init) &&
          value.init.type === 'VariableDeclaration' &&
          value.init.kind !== 'var'
        ) {
          inner = makeScope(scope, false);
          collectDeclNames(value.init, inner.bindings);
        }
        visit(value.init, inner, 'expr', false);
        visit(value.test, inner, 'expr', false);
        visit(value.update, inner, 'expr', false);
        visit(value.body, inner, 'expr', false);
        return;
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        let inner = scope;
        let mutates = false;
        const left = value.left;
        if (isNode(left) && left.type === 'VariableDeclaration') {
          if (left.kind !== 'var') {
            inner = makeScope(scope, false);
            collectDeclNames(left, inner.bindings);
          } else if (nearestVarScope(scope) === root) {
            mutates = asNodes(left.declarations).some((d) => patternMutatesExport(d.id, inner));
          }
          visit(left, inner, 'expr', false);
        } else {
          mutates = patternMutatesExport(left, inner);
          visit(left, inner, 'mutate', false);
        }
        visit(value.right, inner, 'expr', false);
        if (mutates && isNode(value.body)) {
          const id = ++seq;
          if (value.body.type === 'BlockStatement') {
            addOpen(value.body.start + 1, `${notifyId}();`, id);
          } else {
            addOpen(value.body.start, `{${notifyId}();`, id);
            addClose(value.body.end, '}', id);
          }
        }
        visit(value.body, inner, 'expr', false);
        return;
      }
    }
    for (const child of Object.values(value)) {
      if (typeof child === 'object' && child !== null) visit(child, scope, 'expr', false);
    }
  };

  if (
    importedBindings.size > 0 ||
    mutableExportedLocals.size > 0 ||
    /\b(?:import|arguments)\b|\\u/.test(clean)
  ) {
    visitStmtList(body, root);
  }

  let prologue = "'use strict';";
  if (anonDefaultFn) {
    const objRef = root.bindings.has('Object') ? '({}).constructor' : 'Object';
    prologue += `${objRef}.defineProperty(${defaultId},'name',{value:'default'});`;
  }
  if (needsSet) {
    prologue += `const ${setId}=(v)=>(${notifyId}(),v);`;
  }
  if (needsReadOnly) {
    const setter = root.bindings.has('TypeError')
      ? ''
      : ",set v(_){throw new TypeError('Assignment to constant variable.')}";
    prologue += `const ${roId}=(m,k)=>({get v(){return m[k]}${setter}});`;
  }
  if (needsNoArgs) {
    prologue += `const ${argsId}=()=>{if('arguments' in globalThis)return globalThis.arguments;throw new ReferenceError('arguments is not defined')};`;
  }
  if (getters.length > 0) {
    prologue += `${exportId}({__proto__:null,${getters.join(',')}});`;
  }
  for (const imp of imports) {
    prologue += usedImports.has(imp.index)
      ? `const ${modVar(imp.index)}=${importId}(${imp.index});`
      : `${importId}(${imp.index});`;
  }

  edits.sort((a, b) => a.start - b.start || a.phase - b.phase || a.order - b.order);
  let out = prologue;
  let cur = 0;
  for (const edit of edits) {
    if (edit.start < cur) continue;
    out += clean.slice(cur, edit.start) + edit.text;
    cur = edit.end;
  }
  out += clean.slice(cur) + `\n;${notifyId}();`;

  return {
    hasTopLevelAwait,
    imports,
    exportNames,
    exportBindings,
    starReexports,
    hasModuleExports,
    params,
    code: out,
  };
}
