import type { ImportAttributes } from './module-hooks';
import { nodeError } from './node-errors';

function skipTrivia(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) throw new SyntaxError('Unterminated comment in import attributes');
      i = close + 2;
      continue;
    }
    break;
  }
  return i;
}

function readStringLiteral(text: string, start: number): { value: string; next: number } {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") {
    throw new SyntaxError('Expected string literal in import attributes');
  }
  let out = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i++];
    if (ch === quote) return { value: out, next: i };
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i >= text.length) throw new SyntaxError('Unterminated escape in import attribute');
    const esc = text[i++];
    switch (esc) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'v':
        out += '\v';
        break;
      case '0':
        out += '\0';
        break;
      case 'x': {
        const hex = text.slice(i, i + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new SyntaxError('Invalid hex escape');
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 2;
        break;
      }
      case 'u': {
        if (text[i] === '{') {
          const close = text.indexOf('}', i + 1);
          if (close < 0) throw new SyntaxError('Invalid unicode escape');
          const hex = text.slice(i + 1, close);
          if (!/^[0-9a-fA-F]+$/.test(hex)) throw new SyntaxError('Invalid unicode escape');
          const codePoint = Number.parseInt(hex, 16);
          if (!(codePoint <= 0x10ffff)) throw new SyntaxError('Invalid unicode escape');
          out += String.fromCodePoint(codePoint);
          i = close + 1;
        } else {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new SyntaxError('Invalid unicode escape');
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        }
        break;
      }
      default:
        out += esc;
        break;
    }
  }
  throw new SyntaxError('Unterminated string literal in import attributes');
}

/** Parses the `{ key: "value", ... }` object from a static ESM `with { ... }` clause. */
export function parseStaticImportAttributes(clause: string): ImportAttributes {
  const attrs: ImportAttributes = Object.create(null) as ImportAttributes;
  let i = skipTrivia(clause, 0);
  if (clause[i] !== '{') throw new SyntaxError('Expected "{" in import attributes');
  i = skipTrivia(clause, i + 1);
  while (i < clause.length && clause[i] !== '}') {
    let key: string;
    if (clause[i] === '"' || clause[i] === "'") {
      const parsed = readStringLiteral(clause, i);
      key = parsed.value;
      i = parsed.next;
    } else {
      const start = i;
      while (i < clause.length && /[A-Za-z0-9_$]/.test(clause[i])) i++;
      if (i === start) throw new SyntaxError('Expected attribute key in import attributes');
      key = clause.slice(start, i);
    }
    i = skipTrivia(clause, i);
    if (clause[i] !== ':') throw new SyntaxError('Expected ":" in import attributes');
    i = skipTrivia(clause, i + 1);
    const val = readStringLiteral(clause, i);
    if (Object.hasOwn(attrs, key)) {
      throw new SyntaxError(`Duplicate import attribute "${key}"`);
    }
    attrs[key] = val.value;
    i = skipTrivia(clause, val.next);
    if (clause[i] === ',') {
      i = skipTrivia(clause, i + 1);
    } else if (clause[i] !== '}') {
      throw new SyntaxError('Expected "," or "}" in import attributes');
    }
  }
  if (clause[i] !== '}') throw new SyntaxError('Unterminated import attributes');
  return { ...attrs };
}

/** Validates and extracts `options.with` from dynamic `import(specifier, options)`. */
export function parseDynamicImportOptions(options: unknown): ImportAttributes {
  if (options === undefined) return {};
  if (options === null || (typeof options !== 'object' && typeof options !== 'function')) {
    throw new TypeError('The second argument to import() must be an object');
  }
  const withOption: unknown = Reflect.get(options, 'with');
  if (withOption === undefined) return {};
  if (withOption === null || (typeof withOption !== 'object' && typeof withOption !== 'function')) {
    throw new TypeError("The 'with' option must be an object");
  }
  const attrs: ImportAttributes = Object.create(null) as ImportAttributes;
  for (const key of Object.keys(withOption)) {
    const value: unknown = Reflect.get(withOption, key);
    if (typeof value !== 'string') {
      throw new TypeError('Import attribute value must be a string');
    }
    attrs[key] = value;
  }
  return { ...attrs };
}

/** Validates resolved module format against ESM import attributes (Node v24.23.0 codes). */
export function validateImportAttributes(
  url: string,
  format: string,
  attrs: ImportAttributes,
  cached = false,
): void {
  const attrType = Object.hasOwn(attrs, 'type') ? attrs.type : undefined;
  if (!cached) {
    for (const key of Object.keys(attrs)) {
      if (key !== 'type') {
        throw nodeError(
          TypeError,
          'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED',
          `Import attribute "${key}" with value "${attrs[key]}" is not supported in ${url}`,
        );
      }
    }
  }
  if (attrType !== undefined && attrType !== 'json') {
    throw nodeError(
      TypeError,
      'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED',
      `Import attribute "type" with value "${attrType}" is not supported in ${url}`,
    );
  }
  if (format === 'json') {
    if (attrType !== 'json') {
      throw nodeError(
        TypeError,
        'ERR_IMPORT_ATTRIBUTE_MISSING',
        `Module "${url}" needs an import attribute of "type: json"`,
      );
    }
    return;
  }
  if (attrType === 'json') {
    throw nodeError(
      TypeError,
      'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE',
      `Module "${url}" is not of type "json"`,
    );
  }
}
