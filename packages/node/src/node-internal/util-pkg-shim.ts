import { styleCodes } from '../style-codes';
import { utilTypes } from './util/types';

declare function require(id: string): typeof import('internal/nodelib/util/inspect');

function loadInspect() {
  return require('internal/nodelib/util/inspect');
}

const defaultStyles: Record<string, string> = {
  special: 'cyan',
  number: 'yellow',
  bigint: 'yellow',
  boolean: 'yellow',
  undefined: 'grey',
  null: 'bold',
  string: 'green',
  symbol: 'green',
  date: 'magenta',
  regexp: 'red',
  module: 'underline',
};

export const inspect = Object.assign(
  function inspect(value: unknown, options?: unknown, depth?: unknown, colors?: unknown): string {
    if (arguments.length <= 2) return loadInspect().inspect(value, options);
    const merged: Record<string, unknown> =
      typeof options === 'boolean'
        ? { showHidden: options }
        : options !== null && typeof options === 'object'
          ? { ...(options as Record<string, unknown>) }
          : {};
    if (arguments.length >= 3) merged.depth = depth;
    if (arguments.length >= 4) merged.colors = colors;
    return loadInspect().inspect(value, merged);
  },
  {
    colors: { ...styleCodes },
    styles: { ...defaultStyles },
    custom: Symbol.for('nodejs.util.inspect.custom'),
  },
);
Object.defineProperty(inspect, 'length', { value: 2, configurable: true });

export function format(...args: unknown[]): string {
  return loadInspect().format(...args);
}

export function formatWithOptions(
  inspectOptions: Record<string, unknown>,
  ...args: unknown[]
): string {
  return loadInspect().formatWithOptions(inspectOptions, ...args);
}

export { utilTypes as types };
export default { format, formatWithOptions, inspect, types: utilTypes };
