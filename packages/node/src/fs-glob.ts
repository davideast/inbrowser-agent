// fs.globSync, fs.glob and fs.promises.glob (Node v24 lib/internal/fs/glob.js port).
//
// Ported onto the guest fs primitives, with the pattern engine in glob-match.ts
// standing in for minimatch (see its header). Every directory read and stat goes
// through the kernel's syscalls and its owner-bit permission policy. This file is
// a derivative work of Node.js, retained under the Node.js license:
//
//   Copyright Node.js contributors. All rights reserved.
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to
//   deal in the Software without restriction, including without limitation the
//   rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
//   sell copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in
//   all copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
//   FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
//   IN THE SOFTWARE.
//
// Result ordering follows filesystem listing and queue order; compare as sets.
import path from 'path-browserify';
import { invalidArgType } from './arg-errors';
import { fileURLToPath } from './file-url';
import { Dirent as SharedDirent } from './fs-stats';
import { GLOBSTAR, Matcher, type Segment } from './glob-match';

type Fs = Record<string, (...args: unknown[]) => unknown>;

/** A Dirent whose `name` is narrowed to `string` and without deprecated own `path`. */
class DirentFromStats extends SharedDirent {
  declare name: string;
  constructor(name: string, mode: number, parent: string) {
    super(name, mode, parent);
    Reflect.deleteProperty(this, 'path');
  }
}

type Entry = SharedDirent & { name: string };
type ExcludeFn = ((value: unknown) => unknown) | undefined;

function cloneEntry(entry: Entry, name: string): Entry {
  let mode = 0;
  if (entry.isDirectory()) mode = 0o040000;
  else if (entry.isSymbolicLink()) mode = 0o120000;
  else if (entry.isFile()) mode = 0o100000;
  else if (entry.isFIFO()) mode = 0o010000;
  else if (entry.isSocket()) mode = 0o140000;
  else if (entry.isCharacterDevice()) mode = 0o020000;
  else if (entry.isBlockDevice()) mode = 0o060000;
  return new DirentFromStats(name, mode, entry.parentPath);
}

function toCwdPath(value: unknown): string {
  if (value === undefined || value === null) return '.';
  if (typeof value === 'string') return value;
  if (value instanceof URL) return fileURLToPath(value);
  if (
    typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object URL]' &&
    typeof Reflect.get(value, 'href') === 'string'
  ) {
    return fileURLToPath(Reflect.get(value, 'href') as string);
  }
  throw invalidArgType('options.cwd', 'of type string or an instance of URL', value);
}

class Pattern {
  readonly #pattern: Segment[];
  readonly #globStrings: string[];
  readonly indexes: Set<number>;
  readonly symlinks: Set<number>;
  readonly realpaths: Set<string>;
  readonly last: number;

  constructor(
    pattern: Segment[],
    globStrings: string[],
    indexes: Set<number>,
    symlinks: Set<number>,
    realpaths: Set<string> = new Set(),
  ) {
    this.#pattern = pattern;
    this.#globStrings = globStrings;
    this.indexes = indexes;
    this.symlinks = symlinks;
    this.realpaths = realpaths;
    this.last = pattern.length - 1;
  }
  isLast(isDirectory: boolean) {
    return (
      this.indexes.has(this.last) ||
      (this.at(-1) === '' &&
        isDirectory &&
        this.indexes.has(this.last - 1) &&
        this.at(-2) === GLOBSTAR)
    );
  }
  isFirst() {
    return this.indexes.has(0);
  }
  get hasSeenSymlinks() {
    return Array.from(this.indexes).some((index) => !this.symlinks.has(index));
  }
  at(index: number): Segment | undefined {
    return this.#pattern.at(index);
  }
  child(
    indexes: Set<number>,
    symlinks: Set<number> = new Set(),
    realpaths: Set<string> = this.realpaths,
  ) {
    return new Pattern(this.#pattern, this.#globStrings, indexes, symlinks, realpaths);
  }
  test(index: number, name: string) {
    if (index > this.#pattern.length) return false;
    const pattern = this.#pattern[index];
    if (pattern === GLOBSTAR) return true;
    if (typeof pattern === 'string') return pattern === name;
    if (typeof pattern?.test === 'function') return pattern.test(name);
    return false;
  }
  cacheKey(index: number) {
    let key = '';
    for (let i = index; i < this.#globStrings.length; i++) {
      key += this.#globStrings[i];
      if (i !== this.#globStrings.length - 1) key += '/';
    }
    return key;
  }
}

/** The results in insertion order; a value is refused when the exclusion matches it. */
class ResultSet {
  readonly #values = new Set<string>();
  #root = '.';
  #isExcluded: (value: string) => boolean = () => false;
  resolve: (root: string, value: string) => string = (_root, value) => value;

  setup(root: string, isExcluded: (value: string) => boolean) {
    this.#root = root;
    this.#isExcluded = isExcluded;
  }
  has(value: string) {
    return this.#values.has(value);
  }
  add(value: string) {
    if (this.#isExcluded(this.resolve(this.#root, value))) return false;
    this.#values.add(value);
    return true;
  }
  [Symbol.iterator]() {
    return this.#values.values();
  }
}

interface Queued {
  path: string;
  patterns: Pattern[];
}

export function createGlob(
  fs: Fs,
  cwd: () => string,
  /** Told when a callback or promise operation starts: Node counts it as event loop work. */
  worked: () => void,
) {
  // path.resolve with Node's argument checks, against the guest working directory.
  const resolve = (...parts: unknown[]) => {
    parts.forEach((part, index) => {
      if (typeof part !== 'string') throw invalidArgType(`paths[${index}]`, 'of type string', part);
    });
    return path.resolve(cwd(), ...(parts as string[]));
  };
  const { join, basename, dirname } = path;

  const getDirentSync = (target: string): Entry | null => {
    let stat: unknown;
    try {
      stat = fs.lstatSync(target, { throwIfNoEntry: false });
    } catch {
      return null;
    }
    if (typeof stat !== 'object' || stat === null) return null;
    const mode: unknown = Reflect.get(stat, 'mode');
    if (typeof mode !== 'number') return null;
    return new DirentFromStats(basename(target), mode, dirname(target));
  };
  const listing = (target: string): Entry[] => {
    const entries = fs.readdirSync(target, { withFileTypes: true });
    if (!Array.isArray(entries)) throw new TypeError('Invalid directory listing');
    return entries.map((entry: unknown): Entry => {
      if (entry instanceof SharedDirent) {
        entry.name = String(entry.name);
        entry.parentPath = target;
        Reflect.deleteProperty(entry, 'path');
        // Narrowed: entry is a SharedDirent whose `name` was coerced to string above.
        return entry as Entry;
      }
      // Fallback for unit-test stubs returning raw `{ name, mode }` records.
      const raw = entry as { name: string; mode: number };
      return new DirentFromStats(String(raw.name), raw.mode, target);
    });
  };

  class Cache {
    readonly #cache = new Map<string, Set<string>>();
    readonly #statsCache = new Map<string, Entry | null>();
    readonly #followDirCache = new Map<string, boolean>();
    readonly #readdirCache = new Map<string, Entry[]>();
    readonly #realpathCache = new Map<string, string | null>();

    statSync(target: string): Entry | null {
      if (this.#statsCache.has(target)) return this.#statsCache.get(target) ?? null;
      const value = getDirentSync(target);
      this.#statsCache.set(target, value);
      return value;
    }
    async stat(target: string): Promise<Entry | null> {
      return this.statSync(target);
    }
    followIsDirSync(target: string): boolean {
      const cached = this.#followDirCache.get(target);
      if (cached !== undefined) return cached;
      let isDir = false;
      try {
        const statFn = fs.statSync;
        const val: unknown =
          typeof statFn === 'function' ? statFn(target, { throwIfNoEntry: false }) : undefined;
        if (typeof val === 'object' && val !== null) {
          const check: unknown = Reflect.get(val, 'isDirectory');
          if (typeof check === 'function') {
            isDir = Boolean(Reflect.apply(check, val, []));
          } else {
            const mode: unknown = Reflect.get(val, 'mode');
            if (typeof mode === 'number') isDir = (mode & 0o170000) === 0o040000;
          }
        }
      } catch {
        isDir = false;
      }
      this.#followDirCache.set(target, isDir);
      return isDir;
    }
    async followIsDir(target: string): Promise<boolean> {
      return this.followIsDirSync(target);
    }
    realpathSync(target: string): string | null {
      if (this.#realpathCache.has(target)) return this.#realpathCache.get(target) ?? null;
      let val: string | null = null;
      try {
        const rpFn = fs.realpathSync;
        if (typeof rpFn === 'function') {
          const res: unknown = rpFn(target);
          if (typeof res === 'string') val = res;
        }
      } catch {
        val = null;
      }
      this.#realpathCache.set(target, val);
      return val;
    }
    async realpath(target: string): Promise<string | null> {
      return this.realpathSync(target);
    }
    addToStatCache(target: string, value: Entry) {
      this.#statsCache.set(target, value);
    }
    readdirSync(target: string): Entry[] {
      const cached = this.#readdirCache.get(target);
      if (cached) return cached;
      let value: Entry[];
      try {
        value = listing(target);
      } catch {
        value = [];
      }
      this.#readdirCache.set(target, value);
      return value;
    }
    async readdir(target: string): Promise<Entry[]> {
      return this.readdirSync(target);
    }
    add(target: string, pattern: Pattern): boolean {
      let cache = this.#cache.get(target);
      if (!cache) {
        cache = new Set();
        this.#cache.set(target, cache);
      }
      const originalSize = cache.size;
      for (const index of pattern.indexes) {
        cache.add(pattern.cacheKey(index));
      }
      return cache.size !== originalSize + pattern.indexes.size;
    }
    addUnseen(target: string, pattern: Pattern): Set<number> {
      let cache = this.#cache.get(target);
      if (!cache) {
        cache = new Set();
        this.#cache.set(target, cache);
      }
      const unseen = new Set<number>();
      for (const index of pattern.indexes) {
        const key = pattern.cacheKey(index);
        if (!cache.has(key)) {
          cache.add(key);
          unseen.add(index);
        }
      }
      return unseen;
    }
    seen(target: string, pattern: Pattern, index: number) {
      return this.#cache.get(target)?.has(pattern.cacheKey(index));
    }
  }

  const validateStringArrayOrFunction = (value: unknown, name: string) => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; ++i)
        if (typeof value[i] !== 'string')
          throw invalidArgType(`${name}[${i}]`, 'of type string', value[i]);
      return;
    }
    if (typeof value !== 'function')
      throw invalidArgType(name, 'of type function or string[]', value);
  };

  class Glob {
    readonly #root: string;
    #exclude: ExcludeFn;
    readonly #cache = new Cache();
    readonly #results = new ResultSet();
    readonly #queue: Queued[] = [];
    readonly #subpatterns = new Map<string, Pattern[]>();
    readonly #patterns: Pattern[];
    readonly #withFileTypes: boolean;
    readonly #followSymlinks: boolean;
    #isExcluded: (value: string) => boolean = () => false;

    constructor(pattern: unknown, options: unknown = {}) {
      if (options === null || Array.isArray(options) || typeof options !== 'object')
        throw invalidArgType('options', 'of type object', options);
      const {
        exclude,
        cwd: directory,
        followSymlinks,
        withFileTypes,
      } = options as Record<string, unknown>;
      this.#root = resolve(toCwdPath(directory));
      if (followSymlinks != null) {
        if (typeof followSymlinks !== 'boolean')
          throw invalidArgType('options.followSymlinks', 'of type boolean', followSymlinks);
        this.#followSymlinks = followSymlinks;
      } else {
        this.#followSymlinks = false;
      }
      this.#withFileTypes = !!withFileTypes;
      this.#results.resolve = (root, value) => path.resolve(root, value);
      if (exclude != null) {
        validateStringArrayOrFunction(exclude, 'options.exclude');
        if (Array.isArray(exclude)) {
          const matchers = (exclude as string[])
            .map((entry) => path.resolve(this.#root, entry))
            .map((entry) => new Matcher(entry));
          this.#isExcluded = (value) => matchers.some((matcher) => matcher.match(value));
          this.#results.setup(this.#root, this.#isExcluded);
        } else {
          this.#exclude = exclude as ExcludeFn;
        }
      }
      let patterns: string[];
      if (typeof pattern === 'object') {
        if (!Array.isArray(pattern))
          throw invalidArgType('patterns', 'an instance of Array', pattern);
        for (let i = 0; i < pattern.length; i++)
          if (typeof pattern[i] !== 'string')
            throw invalidArgType(`patterns[${i}]`, 'of type string', pattern[i]);
        patterns = pattern as string[];
      } else {
        if (typeof pattern !== 'string')
          throw invalidArgType('patterns', 'of type string', pattern);
        patterns = [pattern];
      }
      this.#patterns = patterns
        .map((entry) => new Matcher(entry))
        .flatMap((matcher) =>
          matcher.set.map(
            (segments, i) =>
              new Pattern(segments, matcher.globParts[i], new Set<number>().add(0), new Set()),
          ),
        );
    }

    globSync(): unknown[] {
      this.#queue.push({ path: '.', patterns: this.#patterns });
      while (this.#queue.length > 0) {
        const item = this.#queue.pop() as Queued;
        for (let i = 0; i < item.patterns.length; i++)
          this.#addSubpatterns(item.path, item.patterns[i]);
        this.#subpatterns.forEach((patterns, target) =>
          this.#queue.push({ path: target, patterns }),
        );
        this.#subpatterns.clear();
      }
      const withFileTypes = this.#withFileTypes;
      return Array.from(this.#results, (target): unknown =>
        withFileTypes ? this.#cache.statSync(path.resolve(this.#root, target)) : target,
      );
    }

    #isDirectorySync(fullpath: string, stat: Entry | null, pattern: Pattern): boolean {
      if (stat?.isDirectory()) return true;
      if (!stat?.isSymbolicLink()) return false;
      if (this.#followSymlinks) return this.#cache.followIsDirSync(fullpath);
      return pattern.hasSeenSymlinks;
    }

    async #isDirectory(fullpath: string, stat: Entry | null, pattern: Pattern): Promise<boolean> {
      if (stat?.isDirectory()) return true;
      if (!stat?.isSymbolicLink()) return false;
      if (this.#followSymlinks) return await this.#cache.followIsDir(fullpath);
      return pattern.hasSeenSymlinks;
    }

    #nextRealpathsSync(fullpath: string, isDirectory: boolean, pattern: Pattern): Set<string> {
      if (!this.#followSymlinks || !isDirectory) return pattern.realpaths;
      const real = this.#cache.realpathSync(fullpath);
      if (real === null) return pattern.realpaths;
      const next = new Set(pattern.realpaths);
      next.add(real);
      return next;
    }

    async #nextRealpaths(
      fullpath: string,
      isDirectory: boolean,
      pattern: Pattern,
    ): Promise<Set<string>> {
      if (!this.#followSymlinks || !isDirectory) return pattern.realpaths;
      const real = await this.#cache.realpath(fullpath);
      if (real === null) return pattern.realpaths;
      const next = new Set(pattern.realpaths);
      next.add(real);
      return next;
    }

    #isCyclicSync(fullpath: string, isDirectory: boolean, pattern: Pattern): boolean {
      if (!this.#followSymlinks || !isDirectory) return false;
      const real = this.#cache.realpathSync(fullpath);
      return real !== null && pattern.realpaths.has(real);
    }

    async #isCyclic(fullpath: string, isDirectory: boolean, pattern: Pattern): Promise<boolean> {
      if (!this.#followSymlinks || !isDirectory) return false;
      const real = await this.#cache.realpath(fullpath);
      return real !== null && pattern.realpaths.has(real);
    }

    #addSubpattern(target: string, pattern: Pattern) {
      const fullpath = path.resolve(this.#root, target);
      if (this.#isExcluded(fullpath)) return;
      // If path is a directory, add trailing slash and test patterns again.
      if (this.#isExcluded(`${fullpath}/`)) {
        const st = this.#cache.statSync(fullpath);
        if (
          st?.isDirectory() ||
          (this.#followSymlinks && st?.isSymbolicLink() && this.#cache.followIsDirSync(fullpath))
        )
          return;
      }
      if (this.#exclude) {
        if (this.#withFileTypes) {
          const stat = this.#cache.statSync(fullpath);
          if (stat !== null && this.#exclude(stat)) return;
        } else if (this.#exclude(target)) {
          return;
        }
      }
      const existing = this.#subpatterns.get(target);
      if (!existing) this.#subpatterns.set(target, [pattern]);
      else existing.push(pattern);
    }

    #addSubpatterns(target: string, origPattern: Pattern) {
      const unseen = this.#cache.addUnseen(target, origPattern);
      if (unseen.size === 0) return;
      const pattern =
        unseen.size === origPattern.indexes.size
          ? origPattern
          : origPattern.child(unseen, origPattern.symlinks, origPattern.realpaths);
      const fullpath = path.resolve(this.#root, target);
      const stat = this.#cache.statSync(fullpath);
      const last = pattern.last;
      const isDirectory = this.#isDirectorySync(fullpath, stat, pattern);
      const isLast = pattern.isLast(isDirectory);
      const isFirst = pattern.isFirst();

      if (this.#isExcluded(fullpath)) return;
      if (isFirst && pattern.at(0) === '') {
        this.#addSubpattern('/', pattern.child(new Set<number>().add(1)));
        return;
      }
      if (isFirst && pattern.at(0) === '..') {
        this.#addSubpattern('../', pattern.child(new Set<number>().add(1)));
        return;
      }
      if (isFirst && pattern.at(0) === '.') {
        this.#addSubpattern('.', pattern.child(new Set<number>().add(1)));
        return;
      }

      if (isLast && typeof pattern.at(-1) === 'string') {
        const p = pattern.at(-1) as string;
        const found = this.#cache.statSync(join(fullpath, p));
        if (found && (p || isDirectory)) this.#results.add(join(target, p));
        if (pattern.indexes.size === 1 && pattern.indexes.has(last)) return;
      } else if (
        isLast &&
        pattern.at(-1) === GLOBSTAR &&
        (target !== '.' || pattern.at(0) === '.' || (last === 0 && stat))
      ) {
        this.#results.add(target);
      }

      if (!isDirectory || this.#isCyclicSync(fullpath, isDirectory, pattern)) return;

      const nextRealpaths = this.#nextRealpathsSync(fullpath, isDirectory, pattern);

      let children: Entry[];
      const firstPattern =
        pattern.indexes.size === 1 && pattern.at(pattern.indexes.values().next().value as number);
      if (typeof firstPattern === 'string') {
        const found = this.#cache.statSync(join(fullpath, firstPattern));
        if (found) {
          children = [found.name === firstPattern ? found : cloneEntry(found, firstPattern)];
        } else {
          return;
        }
      } else {
        children = this.#cache.readdirSync(fullpath);
      }

      for (let i = 0; i < children.length; i++) {
        const entry = children[i];
        const entryPath = join(target, entry.name);
        const entryFullpath = join(fullpath, entry.name);
        if (entry.name !== '.' && entry.name !== '..')
          this.#cache.addToStatCache(entryFullpath, entry);
        const entryIsDirectory =
          entry.isDirectory() ||
          (this.#followSymlinks &&
            entry.isSymbolicLink() &&
            this.#cache.followIsDirSync(entryFullpath));

        const subPatterns = new Set<number>();
        const nSymlinks = new Set<number>();
        for (const index of pattern.indexes) {
          const current = pattern.at(index);
          const nextIndex = index + 1;
          const next = pattern.at(nextIndex);
          const fromSymlink = !this.#followSymlinks && pattern.symlinks.has(index);

          if (current === GLOBSTAR) {
            const isDot = entry.name[0] === '.';
            const nextMatches = pattern.test(nextIndex, entry.name);
            let nextNonGlobIndex = nextIndex;
            while (pattern.at(nextNonGlobIndex) === GLOBSTAR) {
              nextNonGlobIndex++;
            }
            const matchesDot = isDot && pattern.test(nextNonGlobIndex, entry.name);
            if (
              (isDot && !matchesDot) ||
              (this.#exclude && this.#exclude(this.#withFileTypes ? entry : entry.name))
            )
              continue;
            if (!fromSymlink && entryIsDirectory) {
              subPatterns.add(index);
            } else if (!fromSymlink && index === last) {
              this.#results.add(entryPath);
            }

            if (nextMatches && nextIndex === last && !isLast) {
              this.#results.add(entryPath);
            } else if (nextMatches && entryIsDirectory) {
              subPatterns.add(index + 2);
            }
            if ((nextMatches || pattern.at(0) === '.') && entryIsDirectory && !fromSymlink) {
              subPatterns.add(nextIndex);
            }

            if (!this.#followSymlinks && entry.isSymbolicLink()) nSymlinks.add(index);

            if (next === '..' && entryIsDirectory) {
              const parent = join(target, '..');
              if (nextIndex < last) {
                if (
                  !this.#subpatterns.has(target) &&
                  !this.#cache.seen(target, pattern, nextIndex + 1)
                )
                  this.#subpatterns.set(target, [
                    pattern.child(new Set<number>().add(nextIndex + 1)),
                  ]);
                if (
                  !this.#subpatterns.has(parent) &&
                  !this.#cache.seen(parent, pattern, nextIndex + 1)
                )
                  this.#subpatterns.set(parent, [
                    pattern.child(new Set<number>().add(nextIndex + 1)),
                  ]);
              } else {
                if (!this.#cache.seen(target, pattern, nextIndex)) {
                  this.#cache.add(target, pattern.child(new Set<number>().add(nextIndex)));
                  this.#results.add(target);
                }
                if (
                  !this.#cache.seen(target, pattern, nextIndex) ||
                  !this.#cache.seen(parent, pattern, nextIndex)
                ) {
                  this.#cache.add(parent, pattern.child(new Set<number>().add(nextIndex)));
                  this.#results.add(parent);
                }
              }
            }
          }
          if (typeof current === 'string') {
            if (pattern.test(index, entry.name) && index !== last) {
              subPatterns.add(nextIndex);
            } else if (current === '.' && pattern.test(nextIndex, entry.name)) {
              if (nextIndex === last) this.#results.add(entryPath);
              else subPatterns.add(nextIndex + 1);
            }
          }
          if (typeof current === 'object' && pattern.test(index, entry.name)) {
            if (index === last) this.#results.add(entryPath);
            else if (entryIsDirectory) subPatterns.add(nextIndex);
          }
        }
        if (subPatterns.size > 0) {
          this.#addSubpattern(entryPath, pattern.child(subPatterns, nSymlinks, nextRealpaths));
        }
      }
    }

    async *glob(): AsyncGenerator<unknown> {
      this.#queue.push({ path: '.', patterns: this.#patterns });
      while (this.#queue.length > 0) {
        const item = this.#queue.pop() as Queued;
        for (let i = 0; i < item.patterns.length; i++)
          yield* this.#iterateSubpatterns(item.path, item.patterns[i]);
        this.#subpatterns.forEach((patterns, target) =>
          this.#queue.push({ path: target, patterns }),
        );
        this.#subpatterns.clear();
      }
    }

    async *#iterateSubpatterns(target: string, origPattern: Pattern): AsyncGenerator<unknown> {
      const unseen = this.#cache.addUnseen(target, origPattern);
      if (unseen.size === 0) return;
      const pattern =
        unseen.size === origPattern.indexes.size
          ? origPattern
          : origPattern.child(unseen, origPattern.symlinks, origPattern.realpaths);
      const fullpath = path.resolve(this.#root, target);
      const stat = await this.#cache.stat(fullpath);
      const last = pattern.last;
      const isDirectory = await this.#isDirectory(fullpath, stat, pattern);
      const isLast = pattern.isLast(isDirectory);
      const isFirst = pattern.isFirst();

      if (this.#isExcluded(fullpath)) return;
      if (isFirst && pattern.at(0) === '') {
        this.#addSubpattern('/', pattern.child(new Set<number>().add(1)));
        return;
      }
      if (isFirst && pattern.at(0) === '..') {
        this.#addSubpattern('../', pattern.child(new Set<number>().add(1)));
        return;
      }
      if (isFirst && pattern.at(0) === '.') {
        this.#addSubpattern('.', pattern.child(new Set<number>().add(1)));
        return;
      }

      if (isLast && typeof pattern.at(-1) === 'string') {
        const p = pattern.at(-1) as string;
        const found = await this.#cache.stat(join(fullpath, p));
        if (found && (p || isDirectory)) {
          const result = join(target, p);
          if (!this.#results.has(result) && this.#results.add(result))
            yield this.#withFileTypes ? found : result;
        }
        if (pattern.indexes.size === 1 && pattern.indexes.has(last)) return;
      } else if (
        isLast &&
        pattern.at(-1) === GLOBSTAR &&
        (target !== '.' || pattern.at(0) === '.' || (last === 0 && stat))
      ) {
        if (!this.#results.has(target) && this.#results.add(target))
          yield this.#withFileTypes ? stat : target;
      }

      if (!isDirectory || (await this.#isCyclic(fullpath, isDirectory, pattern))) return;

      const nextRealpaths = await this.#nextRealpaths(fullpath, isDirectory, pattern);

      let children: Entry[];
      const firstPattern =
        pattern.indexes.size === 1 && pattern.at(pattern.indexes.values().next().value as number);
      if (typeof firstPattern === 'string') {
        const found = await this.#cache.stat(join(fullpath, firstPattern));
        if (found) {
          children = [found.name === firstPattern ? found : cloneEntry(found, firstPattern)];
        } else {
          return;
        }
      } else {
        children = (await this.#cache.readdir(fullpath)) ?? [];
      }

      for (let i = 0; i < children.length; i++) {
        const entry = children[i];
        const entryPath = join(target, entry.name);
        const entryFullpath = join(fullpath, entry.name);
        if (entry.name !== '.' && entry.name !== '..')
          this.#cache.addToStatCache(entryFullpath, entry);
        const entryIsDirectory =
          entry.isDirectory() ||
          (this.#followSymlinks &&
            entry.isSymbolicLink() &&
            (await this.#cache.followIsDir(entryFullpath)));

        const subPatterns = new Set<number>();
        const nSymlinks = new Set<number>();
        for (const index of pattern.indexes) {
          const current = pattern.at(index);
          const nextIndex = index + 1;
          const next = pattern.at(nextIndex);
          const fromSymlink = !this.#followSymlinks && pattern.symlinks.has(index);

          if (current === GLOBSTAR) {
            const isDot = entry.name[0] === '.';
            const nextMatches = pattern.test(nextIndex, entry.name);
            let nextNonGlobIndex = nextIndex;
            while (pattern.at(nextNonGlobIndex) === GLOBSTAR) {
              nextNonGlobIndex++;
            }
            const matchesDot = isDot && pattern.test(nextNonGlobIndex, entry.name);
            if (
              (isDot && !matchesDot) ||
              (this.#exclude && this.#exclude(this.#withFileTypes ? entry : entry.name))
            )
              continue;
            if (!fromSymlink && entryIsDirectory) {
              subPatterns.add(index);
            } else if (!fromSymlink && index === last) {
              if (!this.#results.has(entryPath) && this.#results.add(entryPath))
                yield this.#withFileTypes ? entry : entryPath;
            }

            if (nextMatches && nextIndex === last && !isLast) {
              if (!this.#results.has(entryPath) && this.#results.add(entryPath))
                yield this.#withFileTypes ? entry : entryPath;
            } else if (nextMatches && entryIsDirectory) {
              subPatterns.add(index + 2);
            }
            if ((nextMatches || pattern.at(0) === '.') && entryIsDirectory && !fromSymlink) {
              subPatterns.add(nextIndex);
            }

            if (!this.#followSymlinks && entry.isSymbolicLink()) nSymlinks.add(index);

            if (next === '..' && entryIsDirectory) {
              const parent = join(target, '..');
              if (nextIndex < last) {
                if (
                  !this.#subpatterns.has(target) &&
                  !this.#cache.seen(target, pattern, nextIndex + 1)
                )
                  this.#subpatterns.set(target, [
                    pattern.child(new Set<number>().add(nextIndex + 1)),
                  ]);
                if (
                  !this.#subpatterns.has(parent) &&
                  !this.#cache.seen(parent, pattern, nextIndex + 1)
                )
                  this.#subpatterns.set(parent, [
                    pattern.child(new Set<number>().add(nextIndex + 1)),
                  ]);
              } else {
                if (!this.#cache.seen(target, pattern, nextIndex)) {
                  this.#cache.add(target, pattern.child(new Set<number>().add(nextIndex)));
                  if (!this.#results.has(target) && this.#results.add(target))
                    yield this.#withFileTypes ? this.#cache.statSync(fullpath) : target;
                }
                if (
                  !this.#cache.seen(target, pattern, nextIndex) ||
                  !this.#cache.seen(parent, pattern, nextIndex)
                ) {
                  this.#cache.add(parent, pattern.child(new Set<number>().add(nextIndex)));
                  if (!this.#results.has(parent) && this.#results.add(parent))
                    yield this.#withFileTypes
                      ? this.#cache.statSync(path.resolve(this.#root, parent))
                      : parent;
                }
              }
            }
          }
          if (typeof current === 'string') {
            if (pattern.test(index, entry.name) && index !== last) {
              subPatterns.add(nextIndex);
            } else if (current === '.' && pattern.test(nextIndex, entry.name)) {
              if (nextIndex === last) {
                if (!this.#results.has(entryPath) && this.#results.add(entryPath))
                  yield this.#withFileTypes ? this.#cache.statSync(entryFullpath) : entryPath;
              } else {
                subPatterns.add(nextIndex + 1);
              }
            }
          }
          if (typeof current === 'object' && pattern.test(index, entry.name)) {
            if (index === last) {
              if (!this.#results.has(entryPath) && this.#results.add(entryPath))
                yield this.#withFileTypes ? entry : entryPath;
            } else if (entryIsDirectory) {
              subPatterns.add(nextIndex);
            }
          }
        }
        if (subPatterns.size > 0) {
          this.#addSubpattern(entryPath, pattern.child(subPatterns, nSymlinks, nextRealpaths));
        }
      }
    }
  }

  function globSync(pattern: unknown, options?: unknown): unknown[] {
    return new Glob(pattern, options).globSync();
  }

  function glob(pattern: unknown, options?: unknown, callback?: unknown): void {
    if (typeof options === 'function') {
      callback = options;
      options = undefined;
    }
    if (typeof callback !== 'function') throw invalidArgType('cb', 'of type function', callback);
    const done = callback as (error: unknown, value?: unknown) => void;
    const iter = new Glob(pattern, options).glob();
    worked();
    (async () => {
      let res: unknown[];
      try {
        res = [];
        for await (const entry of iter) res.push(entry);
      } catch (error) {
        queueMicrotask(() => done(error));
        return;
      }
      queueMicrotask(() => done(null, res));
    })();
  }

  async function* globPromise(pattern: unknown, options?: unknown): AsyncGenerator<unknown> {
    worked();
    yield* new Glob(pattern, options).glob();
  }

  return { globSync, glob, globPromise };
}
