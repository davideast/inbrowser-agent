declare function require(id: string): typeof import('internal/nodelib/util/inspect');

export default function stripAnsi(str: string): string {
  return require('internal/nodelib/util/inspect').stripVTControlCharacters(str);
}
