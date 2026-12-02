// Browser-safe `internal/repl/history` shim implementing Node.js v24.23.0
// `ReplHistory` for `lib/internal/readline/interface.js`.
// Retained/adapted under the Node.js MIT license (vendor/node-v24.23.0/LICENSE).

import { codes } from '../errors';

const kHistorySize = 30;

interface HistoryContext {
  line: string;
  historySize?: number;
  _historyPrev?: () => unknown;
  _writeToOutput?: (message: string) => void;
  _refreshLine?: () => void;
  emit(event: string, ...args: unknown[]): boolean;
}

export interface ReplHistoryOptions {
  filePath?: string;
  size?: number;
  history?: string[];
  removeHistoryDuplicates?: boolean;
}

function reverseString(line: string, from = '\r', to = '\r'): string {
  const parts = line.split(from);
  let result = '';
  for (let i = parts.length - 1; i > 0; i--) {
    result += parts[i] + to;
  }
  result += parts[0];
  return result;
}

function writeToOutput(context: HistoryContext, message: string): void {
  if (typeof context._writeToOutput === 'function') {
    context._writeToOutput(message);
    if (typeof context._refreshLine === 'function') {
      context._refreshLine();
    }
  }
}

export class ReplHistory {
  #context: HistoryContext;
  #historyPath: string | undefined;
  #removeHistoryDuplicates: boolean;
  #isFlushing = false;
  #size: number;
  #history: string[];
  #index = -1;
  historyPrev?: () => unknown;

  constructor(context: HistoryContext, options: ReplHistoryOptions = {}) {
    if (options.history !== undefined && !Array.isArray(options.history)) {
      throw new codes.ERR_INVALID_ARG_TYPE('history', 'Array', options.history);
    }
    if (options.size !== undefined) {
      if (typeof options.size !== 'number') {
        throw new codes.ERR_INVALID_ARG_TYPE('size', 'number', options.size);
      }
      if (Number.isNaN(options.size) || options.size < 0) {
        throw new codes.ERR_OUT_OF_RANGE('size', '>= 0', options.size);
      }
    }

    this.#historyPath =
      typeof options.filePath === 'string' ? options.filePath.trim() : options.filePath;
    this.#context = context;
    this.#removeHistoryDuplicates = Boolean(options.removeHistoryDuplicates);
    this.#size = options.size ?? context.historySize ?? kHistorySize;
    this.#history = options.history ?? [];
  }

  initialize(onReadyCallback: (err: Error | null, context: HistoryContext) => void): void {
    this.historyPrev = this.#context._historyPrev;
    this.#context._historyPrev = this.#replHistoryMessage.bind(this);
    if (this.#historyPath !== '') {
      writeToOutput(
        this.#context,
        '\nError: Could not open history file.\nREPL session history will not be persisted.\n',
      );
    }
    onReadyCallback(null, this.#context);
  }

  addHistory(isMultiline: boolean, lastCommandErrored: boolean): string {
    const line = this.#context.line;

    if (line.length === 0) return '';
    if (this.#size === 0) return line;
    if (line.trim().length === 0) return line;

    if (isMultiline && this.#index === -1) {
      this.#history.shift();
    } else if (lastCommandErrored) {
      this.#history.shift();
    }

    const normalizedLine = reverseString(line, '\n', '\r');

    if (this.#history.length === 0 || this.#history[0] !== normalizedLine) {
      if (this.#removeHistoryDuplicates) {
        const dupIndex = this.#history.indexOf(normalizedLine);
        if (dupIndex !== -1) this.#history.splice(dupIndex, 1);
      }

      this.#history.unshift(normalizedLine);

      if (this.#history.length > this.#size) {
        this.#history.pop();
      }
    }

    this.#index = -1;

    const finalLine = isMultiline ? reverseString(this.#history[0]) : this.#history[0];
    this.#context.emit('history', this.#history);
    return finalLine;
  }

  canNavigateToNext(): boolean {
    return this.#index > -1 && this.#history.length > 0;
  }

  navigateToNext(substringSearch?: string | null): string | null {
    if (!this.canNavigateToNext()) {
      return null;
    }
    const search = substringSearch || '';
    let index = this.#index - 1;

    while (
      index >= 0 &&
      (!this.#history[index].startsWith(search) || this.#context.line === this.#history[index])
    ) {
      index--;
    }

    this.#index = index;
    if (index === -1) {
      return search;
    }

    return reverseString(this.#history[index], '\r', '\n');
  }

  canNavigateToPrevious(): boolean {
    return this.#history.length !== this.#index && this.#history.length > 0;
  }

  navigateToPrevious(substringSearch = ''): string | null {
    if (!this.canNavigateToPrevious()) {
      return null;
    }
    const search = substringSearch || '';
    let index = this.#index + 1;

    while (
      index < this.#history.length &&
      (!this.#history[index].startsWith(search) || this.#context.line === this.#history[index])
    ) {
      index++;
    }

    this.#index = index;
    if (index === this.#history.length) {
      return search;
    }

    return reverseString(this.#history[index], '\r', '\n');
  }

  get size(): number {
    return this.#size;
  }

  get isFlushing(): boolean {
    return this.#isFlushing;
  }

  get history(): string[] {
    return this.#history;
  }

  set history(value: string[]) {
    this.#history = value;
  }

  get index(): number {
    return this.#index;
  }

  set index(value: number) {
    this.#index = value;
  }

  #replHistoryMessage(): unknown {
    if (this.#history.length === 0) {
      writeToOutput(
        this.#context,
        '\nPersistent history support disabled. ' +
          'Set the NODE_REPL_HISTORY environment\nvariable to ' +
          'a valid, user-writable path to enable.\n',
      );
    }
    this.#context._historyPrev = this.historyPrev;
    return this.#context._historyPrev?.();
  }
}
