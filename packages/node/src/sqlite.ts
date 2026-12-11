/*!
 * WebAssembly SQLite engine derived from node-sqlite3-wasm@0.8.61 and SQLite 3.
 *
 * MIT License (node-sqlite3-wasm)
 * Copyright (c) 2022-2024 Tobias Enderle
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * ---
 *
 * SQLite Is Public Domain (https://www.sqlite.org/copyright.html)
 * The authors of SQLite have dedicated the code to the public domain.
 */

import { version as nodeSqlite3WasmVersion } from 'node-sqlite3-wasm/package.json';
import path from 'path-browserify';
import { fileURLToPath } from './file-url';
import { resourceLimits } from './resource-policy';
import {
  SQL_VAL_NULL,
  type SessionHandle,
  type SqlEncodedValue,
  SqliteSessionManager,
} from './sqlite-session';
import { fault, record } from './value-guards';
import { fetchWasmBytesSync, loadWasmModuleSync, readWasmCString } from './wasm-loader';

export const SQLITE_WASM_CACHE_KEY = `node-sqlite3-wasm@${nodeSqlite3WasmVersion}`;

const SQLITE_OK = 0;
const SQLITE_ERROR = 1;
const SQLITE_BUSY = 5;
const SQLITE_DENY = 1;
const SQLITE_IGNORE = 2;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;

const SQLITE_INTEGER = 1;
const SQLITE_FLOAT = 2;
const SQLITE_TEXT = 3;
const SQLITE_BLOB = 4;
const SQLITE_NULL = 5;

const SQLITE_UTF8 = 1;
const SQLITE_DETERMINISTIC = 0x00000800;
const SQLITE_DIRECTONLY = 0x00080000;
const SQLITE_TRANSIENT = -1;

const SQLITE_OPEN_READONLY = 0x00000001;
const SQLITE_OPEN_READWRITE = 0x00000002;
const SQLITE_OPEN_CREATE = 0x00000004;
const SQLITE_OPEN_URI = 0x00000040;
const SQLITE_OPEN_EXCLUSIVE = 0x00000010;

const SQLITE_ACCESS_READWRITE = 1;
const SQLITE_ACCESS_READ = 2;
const SQLITE_LOCK_NONE = 0;

const SQLITE_CANTOPEN = 14;
const SQLITE_CONSTRAINT = 19;
const SQLITE_AUTH = 23;
const SQLITE_IOERR_READ = 266;
const SQLITE_IOERR_SHORT_READ = 522;
const SQLITE_IOERR_WRITE = 778;
const SQLITE_IOERR_FSYNC = 1034;
const SQLITE_IOERR_TRUNCATE = 1546;
const SQLITE_IOERR_FSTAT = 1802;
const SQLITE_IOERR_UNLOCK = 2058;
const SQLITE_IOERR_DELETE = 2570;
const SQLITE_IOERR_LOCK = 3850;
const SQLITE_IOERR_CLOSE = 4106;

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const MAX_IO_CHUNK = 65536;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

const SQLITE_ERROR_STRINGS: ReadonlyMap<number, string> = new Map<number, string>([
  [0, 'not an error'],
  [1, 'SQL logic error'],
  [2, 'internal logic error'],
  [3, 'access permission denied'],
  [4, 'callback requested query abort'],
  [5, 'database is locked'],
  [6, 'database table is locked'],
  [7, 'out of memory'],
  [8, 'attempt to write a readonly database'],
  [9, 'interrupted'],
  [10, 'disk I/O error'],
  [11, 'database disk image is malformed'],
  [12, 'unknown operation'],
  [13, 'database or disk is full'],
  [14, 'unable to open database file'],
  [15, 'locking protocol'],
  [16, 'table contains no data'],
  [17, 'database schema has changed'],
  [18, 'string or blob too big'],
  [19, 'constraint failed'],
  [20, 'datatype mismatch'],
  [21, 'bad parameter or other API misuse'],
  [22, 'large file support is disabled'],
  [23, 'authorization denied'],
  [24, 'auxiliary database format error'],
  [25, 'column index out of range'],
  [26, 'file is not a database'],
  [27, 'notification message'],
  [28, 'warning message'],
]);

export const SQLITE_CONSTANTS = Object.freeze({
  SQLITE_CHANGESET_OMIT: 0,
  SQLITE_CHANGESET_REPLACE: 1,
  SQLITE_CHANGESET_ABORT: 2,
  SQLITE_CHANGESET_DATA: 1,
  SQLITE_CHANGESET_NOTFOUND: 2,
  SQLITE_CHANGESET_CONFLICT: 3,
  SQLITE_CHANGESET_CONSTRAINT: 4,
  SQLITE_CHANGESET_FOREIGN_KEY: 5,
  SQLITE_OK: 0,
  SQLITE_DENY: 1,
  SQLITE_IGNORE: 2,
  SQLITE_CREATE_INDEX: 1,
  SQLITE_CREATE_TABLE: 2,
  SQLITE_CREATE_TEMP_INDEX: 3,
  SQLITE_CREATE_TEMP_TABLE: 4,
  SQLITE_CREATE_TEMP_TRIGGER: 5,
  SQLITE_CREATE_TEMP_VIEW: 6,
  SQLITE_CREATE_TRIGGER: 7,
  SQLITE_CREATE_VIEW: 8,
  SQLITE_DELETE: 9,
  SQLITE_DROP_INDEX: 10,
  SQLITE_DROP_TABLE: 11,
  SQLITE_DROP_TEMP_INDEX: 12,
  SQLITE_DROP_TEMP_TABLE: 13,
  SQLITE_DROP_TEMP_TRIGGER: 14,
  SQLITE_DROP_TEMP_VIEW: 15,
  SQLITE_DROP_TRIGGER: 16,
  SQLITE_DROP_VIEW: 17,
  SQLITE_INSERT: 18,
  SQLITE_PRAGMA: 19,
  SQLITE_READ: 20,
  SQLITE_SELECT: 21,
  SQLITE_TRANSACTION: 22,
  SQLITE_UPDATE: 23,
  SQLITE_ATTACH: 24,
  SQLITE_DETACH: 25,
  SQLITE_ALTER_TABLE: 26,
  SQLITE_REINDEX: 27,
  SQLITE_ANALYZE: 28,
  SQLITE_CREATE_VTABLE: 29,
  SQLITE_DROP_VTABLE: 30,
  SQLITE_FUNCTION: 31,
  SQLITE_SAVEPOINT: 32,
  SQLITE_COPY: 0,
  SQLITE_RECURSIVE: 33,
});

export interface SqliteFs {
  constants: Record<string, unknown>;
  [method: string]: unknown;
}

function callFs(fs: SqliteFs, method: string, ...args: unknown[]): unknown {
  const fn = fs[method];
  if (typeof fn !== 'function') {
    throw fault('ENOSYS', `Missing filesystem method ${method}`);
  }
  return Reflect.apply(fn, fs, args);
}

export interface SqliteDeps {
  fs: SqliteFs;
  cwd: () => string;
}

interface RawSqliteWasmExports {
  memory: WebAssembly.Memory;
  table: WebAssembly.Table;
  initRuntime(): void;
  sqlite3_finalize(stmt: number): number;
  sqlite3_reset(stmt: number): number;
  sqlite3_clear_bindings(stmt: number): number;
  sqlite3_value_blob(val: number): number;
  sqlite3_value_text(val: number): number;
  sqlite3_value_bytes(val: number): number;
  sqlite3_value_double(val: number): number;
  sqlite3_value_int64(val: number): bigint;
  sqlite3_value_type(val: number): number;
  sqlite3_result_blob(ctx: number, ptr: number, len: number, dtor: number): void;
  sqlite3_result_blob64(ctx: number, ptr: number, len: bigint, dtor: number): void;
  sqlite3_result_double(ctx: number, val: number): void;
  sqlite3_result_error(ctx: number, ptr: number, len: number): void;
  sqlite3_result_int(ctx: number, val: number): void;
  sqlite3_result_int64(ctx: number, val: bigint): void;
  sqlite3_result_null(ctx: number): void;
  sqlite3_result_text(ctx: number, ptr: number, len: number, dtor: number): void;
  sqlite3_step(stmt: number): number;
  sqlite3_column_count(stmt: number): number;
  sqlite3_column_blob(stmt: number, col: number): number;
  sqlite3_column_bytes(stmt: number, col: number): number;
  sqlite3_column_double(stmt: number, col: number): number;
  sqlite3_column_int64(stmt: number, col: number): bigint;
  sqlite3_column_text(stmt: number, col: number): number;
  sqlite3_column_type(stmt: number, col: number): number;
  sqlite3_column_name(stmt: number, col: number): number;
  sqlite3_column_table_name(stmt: number, col: number): number;
  sqlite3_bind_blob(stmt: number, idx: number, ptr: number, len: number, dtor: number): number;
  sqlite3_bind_blob64(stmt: number, idx: number, ptr: number, len: bigint, dtor: number): number;
  sqlite3_bind_double(stmt: number, idx: number, val: number): number;
  sqlite3_bind_int(stmt: number, idx: number, val: number): number;
  sqlite3_bind_int64(stmt: number, idx: number, val: bigint): number;
  sqlite3_bind_null(stmt: number, idx: number): number;
  sqlite3_bind_text(stmt: number, idx: number, ptr: number, len: number, dtor: number): number;
  sqlite3_bind_parameter_index(stmt: number, namePtr: number): number;
  sqlite3_exec(db: number, sqlPtr: number, cb: number, arg: number, errmsgPtr: number): number;
  sqlite3_prepare_v2(
    db: number,
    sqlPtr: number,
    nByte: number,
    stmtOutPtr: number,
    tailOutPtr: number,
  ): number;
  sqlite3_errmsg(db: number): number;
  sqlite3_last_insert_rowid(db: number): bigint;
  sqlite3_changes(db: number): number;
  sqlite3_close_v2(db: number): number;
  sqlite3_create_function_v2(
    db: number,
    namePtr: number,
    nArg: number,
    eTextRep: number,
    pApp: number,
    xFunc: number,
    xStep: number,
    xFinal: number,
    xDestroy: number,
  ): number;
  sqlite3_open_v2(filenamePtr: number, dbOutPtr: number, flags: number, vfsPtr: number): number;
  sqlite3_get_autocommit(db: number): number;
  malloc(size: number): number;
  free(ptr: number): void;
}

const SQLITE_WASM_URL = new URL('sqlite.wasm', import.meta.url).href;

function expectFn<T extends (...args: never[]) => unknown>(
  exportsObj: WebAssembly.Exports,
  key: string,
): T {
  const val = exportsObj[key];
  if (typeof val !== 'function') {
    throw fault('EIO', `Missing SQLite WebAssembly export "${key}"`, { kind: 'channel' });
  }
  // Invariant: `val` is verified to be a WebAssembly exported function matching the pinned `node-sqlite3-wasm@0.8.61` binary ABI.
  return val as unknown as T;
}

function narrowSqliteWasmExports(raw: WebAssembly.Exports): RawSqliteWasmExports {
  const memory = raw.y;
  const table = raw.sa;
  if (!(memory instanceof WebAssembly.Memory) || !(table instanceof WebAssembly.Table)) {
    throw fault('EIO', 'Invalid SQLite WebAssembly memory/table exports', { kind: 'channel' });
  }
  return {
    memory,
    table,
    initRuntime: expectFn(raw, 'z'),
    sqlite3_finalize: expectFn(raw, 'A'),
    sqlite3_reset: expectFn(raw, 'B'),
    sqlite3_clear_bindings: expectFn(raw, 'C'),
    sqlite3_value_blob: expectFn(raw, 'D'),
    sqlite3_value_text: expectFn(raw, 'E'),
    sqlite3_value_bytes: expectFn(raw, 'F'),
    sqlite3_value_double: expectFn(raw, 'G'),
    sqlite3_value_int64: expectFn(raw, 'H'),
    sqlite3_value_type: expectFn(raw, 'I'),
    sqlite3_result_blob: expectFn(raw, 'J'),
    sqlite3_result_blob64: expectFn(raw, 'K'),
    sqlite3_result_double: expectFn(raw, 'L'),
    sqlite3_result_error: expectFn(raw, 'M'),
    sqlite3_result_int: expectFn(raw, 'N'),
    sqlite3_result_int64: expectFn(raw, 'O'),
    sqlite3_result_null: expectFn(raw, 'P'),
    sqlite3_result_text: expectFn(raw, 'Q'),
    sqlite3_step: expectFn(raw, 'R'),
    sqlite3_column_count: expectFn(raw, 'S'),
    sqlite3_column_blob: expectFn(raw, 'T'),
    sqlite3_column_bytes: expectFn(raw, 'U'),
    sqlite3_column_double: expectFn(raw, 'V'),
    sqlite3_column_int64: expectFn(raw, 'W'),
    sqlite3_column_text: expectFn(raw, 'X'),
    sqlite3_column_type: expectFn(raw, 'Y'),
    sqlite3_column_name: expectFn(raw, 'Z'),
    sqlite3_column_table_name: expectFn(raw, '_'),
    sqlite3_bind_blob: expectFn(raw, '$'),
    sqlite3_bind_blob64: expectFn(raw, 'aa'),
    sqlite3_bind_double: expectFn(raw, 'ba'),
    sqlite3_bind_int: expectFn(raw, 'ca'),
    sqlite3_bind_int64: expectFn(raw, 'da'),
    sqlite3_bind_null: expectFn(raw, 'ea'),
    sqlite3_bind_text: expectFn(raw, 'fa'),
    sqlite3_bind_parameter_index: expectFn(raw, 'ga'),
    sqlite3_exec: expectFn(raw, 'ha'),
    sqlite3_prepare_v2: expectFn(raw, 'ia'),
    sqlite3_errmsg: expectFn(raw, 'ja'),
    sqlite3_last_insert_rowid: expectFn(raw, 'ka'),
    sqlite3_changes: expectFn(raw, 'la'),
    sqlite3_close_v2: expectFn(raw, 'ma'),
    sqlite3_create_function_v2: expectFn(raw, 'na'),
    sqlite3_open_v2: expectFn(raw, 'oa'),
    sqlite3_get_autocommit: expectFn(raw, 'pa'),
    malloc: expectFn(raw, 'qa'),
    free: expectFn(raw, 'ra'),
  };
}

function sqliteTypeError(code: string, message: string): TypeError {
  return Object.assign(new TypeError(message), { code });
}

function sqliteStateError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_INVALID_STATE' });
}

function sqliteIllegalConstructor(): Error {
  return Object.assign(new Error('Illegal constructor'), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });
}

function sqliteConstructCallRequired(): TypeError {
  return sqliteTypeError('ERR_CONSTRUCT_CALL_REQUIRED', 'Cannot call constructor without `new`');
}

function resolveExtendedErrcode(primaryRc: number, message: string): number {
  const base = primaryRc & 0xff;
  if (primaryRc !== base) return primaryRc;
  if (base === SQLITE_CONSTRAINT) {
    if (message.startsWith('CHECK constraint failed')) return 275;
    if (message.startsWith('FOREIGN KEY constraint failed')) return 787;
    if (message.startsWith('NOT NULL constraint failed')) return 1299;
    if (message.startsWith('PRIMARY KEY must be unique')) return 1555;
    if (message.startsWith('UNIQUE constraint failed')) return 2067;
  }
  return primaryRc;
}

function sqliteErrorFromCode(primaryRc: number, message: string): Error {
  const errcode = resolveExtendedErrcode(primaryRc, message);
  const errstr = SQLITE_ERROR_STRINGS.get(errcode & 0xff) ?? 'unknown error';
  return Object.assign(new Error(message), {
    code: 'ERR_SQLITE_ERROR',
    errcode,
    errstr,
  });
}

function fsConst(fs: SqliteFs, name: string, fallback: number): number {
  const v = fs.constants[name];
  return typeof v === 'number' ? v : fallback;
}

function safeOffset(big: bigint): number {
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Offset out of safe integer range');
  }
  return Number(big);
}

const MONTH_DAYS_REGULAR = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
const MONTH_DAYS_LEAP = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

interface SqlParamOccurrence {
  start: number;
  end: number;
  index: number;
}

interface ParsedSqlParameters {
  maxIndex: number;
  /** 1-based array: `paramNames[i]` is the full named token (`:foo`, `?1`, etc.) or `null` if unnamed `?`. */
  paramNames: Array<string | null>;
  namedToIndex: Map<string, number>;
  occurrences: SqlParamOccurrence[];
}

function isIdentChar(ch: number): boolean {
  return (
    (ch >= 0x30 && ch <= 0x39) ||
    (ch >= 0x41 && ch <= 0x5a) ||
    (ch >= 0x61 && ch <= 0x7a) ||
    ch === 0x5f ||
    ch === 0x24 ||
    ch >= 0x80
  );
}

function isDigitChar(ch: number): boolean {
  return ch >= 0x30 && ch <= 0x39;
}

function parseSqlParameters(sql: string): ParsedSqlParameters {
  let maxIndex = 0;
  const paramNames: Array<string | null> = [null];
  const namedToIndex = new Map<string, number>();
  const occurrences: SqlParamOccurrence[] = [];

  const ensureSlot = (idx: number) => {
    while (paramNames.length <= idx) paramNames.push(null);
    if (idx > maxIndex) maxIndex = idx;
  };

  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql.charCodeAt(i);
    // Single-quoted string literal '...'
    if (ch === 0x27) {
      i += 1;
      while (i < len) {
        if (sql.charCodeAt(i) === 0x27) {
          i += 1;
          if (i < len && sql.charCodeAt(i) === 0x27) {
            i += 1;
            continue;
          }
          break;
        }
        i += 1;
      }
      continue;
    }
    // Double-quoted identifier "..." or backtick `...`
    if (ch === 0x22 || ch === 0x60) {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (sql.charCodeAt(i) === quote) {
          i += 1;
          if (i < len && sql.charCodeAt(i) === quote) {
            i += 1;
            continue;
          }
          break;
        }
        i += 1;
      }
      continue;
    }
    // Bracketed identifier [...]
    if (ch === 0x5b) {
      i += 1;
      while (i < len && sql.charCodeAt(i) !== 0x5d) i += 1;
      if (i < len) i += 1;
      continue;
    }
    // Line comment --...
    if (ch === 0x2d && i + 1 < len && sql.charCodeAt(i + 1) === 0x2d) {
      i += 2;
      while (i < len && sql.charCodeAt(i) !== 0x0a) i += 1;
      continue;
    }
    // Block comment /*...*/
    if (ch === 0x2f && i + 1 < len && sql.charCodeAt(i + 1) === 0x2a) {
      i += 2;
      while (i + 1 < len && !(sql.charCodeAt(i) === 0x2a && sql.charCodeAt(i + 1) === 0x2f)) {
        i += 1;
      }
      i += 2;
      continue;
    }
    // Positional `?` or numbered `?NNN`
    if (ch === 0x3f) {
      const start = i;
      i += 1;
      let numEnd = i;
      while (numEnd < len && isDigitChar(sql.charCodeAt(numEnd))) numEnd += 1;
      if (numEnd > i) {
        const numStr = sql.slice(i, numEnd);
        const idx = Number.parseInt(numStr, 10);
        i = numEnd;
        if (idx >= 1) {
          ensureSlot(idx);
          const tok = `?${numStr}`;
          if (paramNames[idx] === null) paramNames[idx] = tok;
          namedToIndex.set(tok, idx);
          occurrences.push({ start, end: i, index: idx });
        }
      } else {
        const idx = maxIndex + 1;
        ensureSlot(idx);
        occurrences.push({ start, end: i, index: idx });
      }
      continue;
    }
    // Named `:name`, `@name`, `$name`
    if (ch === 0x3a || ch === 0x40 || ch === 0x24) {
      if (
        i + 1 < len &&
        isIdentChar(sql.charCodeAt(i + 1)) &&
        !isDigitChar(sql.charCodeAt(i + 1))
      ) {
        const start = i;
        i += 2;
        while (i < len && isIdentChar(sql.charCodeAt(i))) i += 1;
        const tok = sql.slice(start, i);
        let idx = namedToIndex.get(tok);
        if (idx === undefined) {
          idx = maxIndex + 1;
          ensureSlot(idx);
          paramNames[idx] = tok;
          namedToIndex.set(tok, idx);
        }
        occurrences.push({ start, end: i, index: idx });
        continue;
      }
    }
    i += 1;
  }

  return { maxIndex, paramNames, namedToIndex, occurrences };
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function formatSqlDouble(value: number): string {
  if (Number.isNaN(value)) return 'NULL';
  if (!Number.isFinite(value)) return value > 0 ? 'Inf' : '-Inf';
  if (value === 0) return '0.0';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const [mantRaw, expRaw] = abs.toExponential(14).split('e');
  const exp = Number.parseInt(expRaw!, 10);
  const digits = mantRaw!.replace('.', '').replace(/0+$/, '') || '0';
  if (exp < -4 || exp >= 15) {
    const frac = digits.length > 1 ? digits.slice(1) : '0';
    const expSign = exp >= 0 ? '+' : '-';
    const expAbs = String(Math.abs(exp)).padStart(2, '0');
    return `${sign}${digits[0]}.${frac}e${expSign}${expAbs}`;
  }
  const intDigitsCount = exp + 1;
  if (intDigitsCount <= 0) {
    return `${sign}0.${'0'.repeat(-intDigitsCount)}${digits}`;
  }
  if (intDigitsCount >= digits.length) {
    return `${sign}${digits}${'0'.repeat(intDigitsCount - digits.length)}.0`;
  }
  return `${sign}${digits.slice(0, intDigitsCount)}.${digits.slice(intDigitsCount)}`;
}

function formatSqlLiteral(value: null | number | bigint | string | Uint8Array): string {
  if (value === null) return 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return formatSqlDouble(value);
  if (typeof value === 'string') {
    return `'${value.replaceAll("'", "''")}'`;
  }
  return `x'${bytesToHex(value)}'`;
}

function unquoteSqlIdent(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if (first === '"' && last === '"') return s.slice(1, -1).replaceAll('""', '"');
    if (first === '`' && last === '`') return s.slice(1, -1).replaceAll('``', '`');
    if (first === '[' && last === ']') return s.slice(1, -1);
  }
  return s;
}

function skipSqlQuotedOrComment(sql: string, pos: number): number {
  const len = sql.length;
  const ch = sql.charCodeAt(pos);
  if (ch === 0x27 || ch === 0x22 || ch === 0x60) {
    const q = ch;
    let i = pos + 1;
    while (i < len) {
      if (sql.charCodeAt(i) === q) {
        i += 1;
        if (i < len && sql.charCodeAt(i) === q) {
          i += 1;
          continue;
        }
        break;
      }
      i += 1;
    }
    return i;
  }
  if (ch === 0x5b) {
    let i = pos + 1;
    while (i < len && sql.charCodeAt(i) !== 0x5d) i += 1;
    return i < len ? i + 1 : len;
  }
  if (ch === 0x2d && pos + 1 < len && sql.charCodeAt(pos + 1) === 0x2d) {
    let i = pos + 2;
    while (i < len && sql.charCodeAt(i) !== 0x0a) i += 1;
    return i;
  }
  if (ch === 0x2f && pos + 1 < len && sql.charCodeAt(pos + 1) === 0x2a) {
    let i = pos + 2;
    while (i + 1 < len && !(sql.charCodeAt(i) === 0x2a && sql.charCodeAt(i + 1) === 0x2f)) {
      i += 1;
    }
    return Math.min(len, i + 2);
  }
  return pos;
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  const len = sql.length;
  let start = 0;
  let pos = 0;
  let parenDepth = 0;
  let triggerBlockDepth = 0;
  let caseDepth = 0;
  let seenCreateTrigger = false;
  let prevTopWord = '';

  while (pos < len) {
    const skipped = skipSqlQuotedOrComment(sql, pos);
    if (skipped > pos) {
      pos = skipped;
      continue;
    }
    const ch = sql.charCodeAt(pos);
    if (ch === 0x28) {
      parenDepth += 1;
      pos += 1;
      continue;
    }
    if (ch === 0x29) {
      if (parenDepth > 0) parenDepth -= 1;
      pos += 1;
      continue;
    }
    if (parenDepth === 0 && isIdentChar(ch) && !isDigitChar(ch)) {
      const wStart = pos;
      pos += 1;
      while (pos < len && isIdentChar(sql.charCodeAt(pos))) pos += 1;
      const word = sql.slice(wStart, pos).toUpperCase();
      if (
        word === 'TRIGGER' &&
        (prevTopWord === 'CREATE' || prevTopWord === 'TEMP' || prevTopWord === 'TEMPORARY')
      ) {
        seenCreateTrigger = true;
      } else if (word === 'BEGIN' && seenCreateTrigger) {
        triggerBlockDepth += 1;
      } else if (word === 'CASE' && triggerBlockDepth > 0) {
        caseDepth += 1;
      } else if (word === 'END' && caseDepth > 0) {
        caseDepth -= 1;
      } else if (word === 'END' && triggerBlockDepth > 0) {
        triggerBlockDepth -= 1;
        if (triggerBlockDepth === 0) seenCreateTrigger = false;
      }
      prevTopWord = word;
      continue;
    }
    if (ch === 0x3b && parenDepth === 0 && triggerBlockDepth === 0) {
      statements.push(sql.slice(start, pos + 1));
      pos += 1;
      start = pos;
      seenCreateTrigger = false;
      prevTopWord = '';
      continue;
    }
    pos += 1;
  }
  if (start < len) {
    statements.push(sql.slice(start));
  }
  return statements;
}

const DQS_MISSING_COLUMN_RE =
  /^no such column: "(.*)" - should this be a string literal in single-quotes\?$/s;

function isStandaloneUnaliasedSelectProjection(
  sql: string,
  tokStart: number,
  tokEnd: number,
): boolean {
  let left = tokStart - 1;
  while (left >= 0 && /\s/.test(sql[left]!)) left -= 1;
  if (left < 0) return false;
  let precededBySelectOrComma = false;
  if (sql[left] === ',') {
    // Ensure we are at paren depth 0 inside a SELECT projection list.
    let p = 0;
    let depth = 0;
    let inSelectProj = false;
    while (p <= left) {
      const sk = skipSqlQuotedOrComment(sql, p);
      if (sk > p) {
        p = sk;
        continue;
      }
      const c = sql.charCodeAt(p);
      if (c === 0x28) depth += 1;
      else if (c === 0x29 && depth > 0) depth -= 1;
      else if (depth === 0 && isIdentChar(c) && !isDigitChar(c)) {
        const ws = p;
        p += 1;
        while (p <= left && isIdentChar(sql.charCodeAt(p))) p += 1;
        const kw = sql.slice(ws, p).toUpperCase();
        if (kw === 'SELECT') inSelectProj = true;
        else if (kw === 'FROM' || kw === 'WHERE' || kw === 'VALUES' || kw === 'SET') {
          inSelectProj = false;
        }
        continue;
      }
      p += 1;
    }
    if (inSelectProj && depth === 0) {
      precededBySelectOrComma = true;
    }
  } else {
    const before = sql.slice(0, left + 1);
    if (/(?:^|\s)SELECT(?:\s+(?:DISTINCT|ALL))?$/i.test(before)) {
      precededBySelectOrComma = true;
    }
  }
  if (!precededBySelectOrComma) return false;

  let right = tokEnd;
  while (right < sql.length && /\s/.test(sql[right]!)) right += 1;
  if (right >= sql.length || sql[right] === ',' || sql[right] === ';') return true;
  const rem = sql.slice(right);
  return /^(?:FROM|WHERE|GROUP|HAVING|WINDOW|UNION|INTERSECT|EXCEPT|ORDER|LIMIT)(?:\s|;|$)/i.test(
    rem,
  );
}

function rewriteOneDqsIdentifier(sql: string, missingIdent: string): string | null {
  let pos = 0;
  const len = sql.length;
  while (pos < len) {
    const ch = sql.charCodeAt(pos);
    if (ch === 0x22) {
      const tokStart = pos;
      let i = pos + 1;
      while (i < len) {
        if (sql.charCodeAt(i) === 0x22) {
          i += 1;
          if (i < len && sql.charCodeAt(i) === 0x22) {
            i += 1;
            continue;
          }
          break;
        }
        i += 1;
      }
      const rawTok = sql.slice(tokStart, i);
      const inner = rawTok
        .slice(1, rawTok.endsWith('"') ? -1 : rawTok.length)
        .replaceAll('""', '"');
      let prevNonSpace = tokStart - 1;
      while (prevNonSpace >= 0 && /\s/.test(sql[prevNonSpace]!)) prevNonSpace -= 1;
      const isDotQualified = prevNonSpace >= 0 && sql[prevNonSpace] === '.';
      if (!isDotQualified && inner === missingIdent) {
        const singleLit = `'${inner.replaceAll("'", "''")}'`;
        const replacement = isStandaloneUnaliasedSelectProjection(sql, tokStart, i)
          ? `${singleLit} AS "${rawTok.replaceAll('"', '""')}"`
          : singleLit;
        return sql.slice(0, tokStart) + replacement + sql.slice(i);
      }
      pos = i;
      continue;
    }
    const skipped = skipSqlQuotedOrComment(sql, pos);
    pos = skipped > pos ? skipped : pos + 1;
  }
  return null;
}

interface TableColumnInfo {
  realName: string;
  declType: string | null;
}

interface TableMetaEntry {
  schema: string;
  byLower: Map<string, TableColumnInfo>;
  ordered: TableColumnInfo[];
}

interface ExpandedProjCol {
  alias: string | null;
  originCol: string | null;
}

const IDENT_TOKEN_RE =
  /^(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*)/;

function splitCommaTopLevel(segment: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  let pos = 0;
  const len = segment.length;
  while (pos < len) {
    const sk = skipSqlQuotedOrComment(segment, pos);
    if (sk > pos) {
      pos = sk;
      continue;
    }
    const ch = segment.charCodeAt(pos);
    if (ch === 0x28) depth += 1;
    else if (ch === 0x29 && depth > 0) depth -= 1;
    else if (ch === 0x2c && depth === 0) {
      items.push(segment.slice(start, pos).trim());
      start = pos + 1;
    }
    pos += 1;
  }
  const tail = segment.slice(start).trim();
  if (tail.length > 0) items.push(tail);
  return items;
}

function parseLeadingWithCtes(sql: string): { ctes: Map<string, string>; restSql: string } {
  const ctes = new Map<string, string>();
  const len = sql.length;
  let pos = 0;
  const skipWsAndComments = () => {
    while (pos < len) {
      if (/\s/.test(sql[pos]!)) {
        pos += 1;
        continue;
      }
      const sk = skipSqlQuotedOrComment(sql, pos);
      if (
        sk > pos &&
        sql[pos] !== '"' &&
        sql[pos] !== "'" &&
        sql[pos] !== '`' &&
        sql[pos] !== '['
      ) {
        pos = sk;
        continue;
      }
      break;
    }
  };

  skipWsAndComments();
  if (!/^WITH(?:\s|$)/i.test(sql.slice(pos, pos + 5))) {
    return { ctes, restSql: sql.slice(pos) };
  }
  pos += 4;
  skipWsAndComments();
  if (/^RECURSIVE(?:\s|$)/i.test(sql.slice(pos, pos + 10))) {
    pos += 9;
    skipWsAndComments();
  }

  while (pos < len) {
    skipWsAndComments();
    const idMatch = IDENT_TOKEN_RE.exec(sql.slice(pos));
    if (!idMatch) break;
    const cteName = unquoteSqlIdent(idMatch[0]).toLowerCase();
    pos += idMatch[0].length;
    skipWsAndComments();

    // Optional explicit CTE column list `(col1, col2)`
    if (pos < len && sql[pos] === '(') {
      let d = 1;
      pos += 1;
      while (pos < len && d > 0) {
        const sk = skipSqlQuotedOrComment(sql, pos);
        if (sk > pos) {
          pos = sk;
          continue;
        }
        if (sql[pos] === '(') d += 1;
        else if (sql[pos] === ')') d -= 1;
        pos += 1;
      }
      skipWsAndComments();
    }

    if (!/^AS(?:\s|\()/i.test(sql.slice(pos, pos + 3))) break;
    pos += 2;
    skipWsAndComments();
    if (/^NOT\s+MATERIALIZED(?:\s|\()/i.test(sql.slice(pos, pos + 20))) {
      pos += /^NOT\s+MATERIALIZED/i.exec(sql.slice(pos))![0].length;
      skipWsAndComments();
    } else if (/^MATERIALIZED(?:\s|\()/i.test(sql.slice(pos, pos + 14))) {
      pos += 12;
      skipWsAndComments();
    }

    if (pos >= len || sql[pos] !== '(') break;
    const bodyStart = pos + 1;
    let depth = 1;
    pos += 1;
    while (pos < len && depth > 0) {
      const sk = skipSqlQuotedOrComment(sql, pos);
      if (sk > pos) {
        pos = sk;
        continue;
      }
      if (sql[pos] === '(') depth += 1;
      else if (sql[pos] === ')') depth -= 1;
      pos += 1;
    }
    const bodyEnd = Math.max(bodyStart, pos - 1);
    ctes.set(cteName, sql.slice(bodyStart, bodyEnd));
    skipWsAndComments();
    if (pos < len && sql[pos] === ',') {
      pos += 1;
      continue;
    }
    break;
  }

  return { ctes, restSql: sql.slice(pos) };
}

function extractMainProjectionAndSources(restSql: string): {
  projItems: string[] | null;
  sources: Array<{ target: string; alias: string }>;
} {
  const sources: Array<{ target: string; alias: string }> = [];
  const trimmed = restSql.trimStart();

  if (/^SELECT(?:\s|$)/i.test(trimmed)) {
    const selHeader = /^SELECT\s+(?:DISTINCT\s+|ALL\s+)?/i.exec(trimmed)!;
    let pos = selHeader[0].length;
    const len = trimmed.length;
    let depth = 0;
    let projEnd = len;
    let fromStart = -1;

    while (pos < len) {
      const sk = skipSqlQuotedOrComment(trimmed, pos);
      if (sk > pos) {
        pos = sk;
        continue;
      }
      const ch = trimmed.charCodeAt(pos);
      if (ch === 0x28) depth += 1;
      else if (ch === 0x29 && depth > 0) depth -= 1;
      else if (depth === 0) {
        if (ch === 0x3b) {
          projEnd = pos;
          break;
        }
        if (pos === 0 || /\s|\)/.test(trimmed[pos - 1]!)) {
          const rem = trimmed.slice(pos);
          if (/^FROM(?:\s|$)/i.test(rem)) {
            projEnd = pos;
            fromStart = pos + 4;
            break;
          }
          if (
            /^(?:WHERE|GROUP|HAVING|WINDOW|UNION|INTERSECT|EXCEPT|ORDER|LIMIT)(?:\s|;|$)/i.test(rem)
          ) {
            projEnd = pos;
            break;
          }
        }
      }
      pos += 1;
    }

    if (fromStart >= 0) {
      let fp = fromStart;
      let fEnd = len;
      let fDepth = 0;
      while (fp < len) {
        const sk = skipSqlQuotedOrComment(trimmed, fp);
        if (sk > fp) {
          fp = sk;
          continue;
        }
        const c = trimmed.charCodeAt(fp);
        if (c === 0x28) fDepth += 1;
        else if (c === 0x29 && fDepth > 0) fDepth -= 1;
        else if (fDepth === 0) {
          if (c === 0x3b) {
            fEnd = fp;
            break;
          }
          if (/\s|\)/.test(trimmed[fp - 1]!)) {
            if (
              /^(?:WHERE|GROUP|HAVING|WINDOW|UNION|INTERSECT|EXCEPT|ORDER|LIMIT)(?:\s|;|$)/i.test(
                trimmed.slice(fp),
              )
            ) {
              fEnd = fp;
              break;
            }
          }
        }
        fp += 1;
      }
      const fromClause = trimmed.slice(fromStart, fEnd);
      const joinParts = fromClause.split(
        /\b(?:NATURAL\s+)?(?:LEFT\s+|RIGHT\s+|FULL\s+|INNER\s+|CROSS\s+)?(?:OUTER\s+)?JOIN\b|,/i,
      );
      for (const rawPart of joinParts) {
        const clean = rawPart.replace(/\bON\b[\s\S]*$|\bUSING\b[\s\S]*$/i, '').trim();
        if (!clean || clean.startsWith('(')) continue;
        // Optional schema prefix `schema.tbl [AS] alias`
        const m =
          /^(?:(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*)\s*\.\s*)?("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*)(?:\s+(?:AS\s+)?("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*))?/i.exec(
            clean,
          );
        if (m) {
          const target = unquoteSqlIdent(m[1]!);
          const rawAlias = m[2] ? unquoteSqlIdent(m[2]) : target;
          sources.push({ target, alias: rawAlias });
        }
      }
    }

    return { projItems: splitCommaTopLevel(trimmed.slice(selHeader[0].length, projEnd)), sources };
  }

  // DML with RETURNING: INSERT / REPLACE INTO tbl, UPDATE tbl, DELETE FROM tbl
  const dmlTargetMatch =
    /^(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*)\s*\.\s*)?("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*)(?:\s+AS\s+("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*))?/i.exec(
      trimmed,
    );
  if (dmlTargetMatch) {
    const target = unquoteSqlIdent(dmlTargetMatch[1]!);
    const alias = dmlTargetMatch[2] ? unquoteSqlIdent(dmlTargetMatch[2]) : target;
    sources.push({ target, alias });
  }

  let pos = 0;
  let depth = 0;
  const len = trimmed.length;
  while (pos < len) {
    const sk = skipSqlQuotedOrComment(trimmed, pos);
    if (sk > pos) {
      pos = sk;
      continue;
    }
    const ch = trimmed.charCodeAt(pos);
    if (ch === 0x28) depth += 1;
    else if (ch === 0x29 && depth > 0) depth -= 1;
    else if (depth === 0 && (pos === 0 || /\s|\)/.test(trimmed[pos - 1]!))) {
      if (/^RETURNING(?:\s|$)/i.test(trimmed.slice(pos, pos + 10))) {
        let end = pos + 9;
        let rDepth = 0;
        while (end < len) {
          const rSk = skipSqlQuotedOrComment(trimmed, end);
          if (rSk > end) {
            end = rSk;
            continue;
          }
          if (trimmed[end] === '(') rDepth += 1;
          else if (trimmed[end] === ')' && rDepth > 0) rDepth -= 1;
          else if (trimmed[end] === ';' && rDepth === 0) break;
          end += 1;
        }
        return {
          projItems: splitCommaTopLevel(trimmed.slice(pos + 9, end)),
          sources,
        };
      }
    }
    pos += 1;
  }

  return { projItems: null, sources };
}

function splitExprAndAlias(expr: string): { core: string; alias: string | null } {
  const asMatch =
    /^([\s\S]+?)\s+AS\s+("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*)\s*$/i.exec(
      expr,
    );
  if (asMatch) {
    return { core: asMatch[1]!.trim(), alias: unquoteSqlIdent(asMatch[2]!) };
  }
  return { core: expr.trim(), alias: null };
}

function resolveOriginColumnsForQuery(
  sql: string,
  lookupTable: (tblName: string) => TableMetaEntry | null,
  visitedCtes = new Set<string>(),
): ExpandedProjCol[] | null {
  const { ctes, restSql } = parseLeadingWithCtes(sql);
  const expandSqlWithCtes = (
    subSql: string,
    inheritedCtes: Map<string, string>,
  ): ExpandedProjCol[] | null => {
    const subParsed = parseLeadingWithCtes(subSql);
    const mergedCtes = new Map<string, string>(inheritedCtes);
    for (const [k, v] of subParsed.ctes) mergedCtes.set(k, v);
    const { projItems, sources } = extractMainProjectionAndSources(subParsed.restSql);
    if (!projItems) return null;

    const aliasMap = new Map<string, string>();
    for (const s of sources) {
      aliasMap.set(s.alias.toLowerCase(), s.target);
      aliasMap.set(s.target.toLowerCase(), s.target);
    }

    const getCteCols = (name: string): ExpandedProjCol[] | null => {
      const lower = name.toLowerCase();
      const cteBody = mergedCtes.get(lower);
      if (!cteBody || visitedCtes.has(lower)) return null;
      visitedCtes.add(lower);
      try {
        return expandSqlWithCtes(cteBody, mergedCtes);
      } finally {
        visitedCtes.delete(lower);
      }
    };

    const appendWildcardForTarget = (target: string, out: ExpandedProjCol[]) => {
      const cteCols = getCteCols(target);
      if (cteCols) {
        for (const c of cteCols) out.push(c);
        return;
      }
      const tbl = lookupTable(target);
      if (tbl) {
        for (const col of tbl.ordered) {
          out.push({ alias: col.realName, originCol: col.realName });
        }
      }
    };

    const expanded: ExpandedProjCol[] = [];
    for (const rawItem of projItems) {
      const { core, alias } = splitExprAndAlias(rawItem);
      if (core === '*') {
        for (const s of sources) {
          appendWildcardForTarget(s.target, expanded);
        }
        continue;
      }
      if (core.endsWith('.*')) {
        const qual = unquoteSqlIdent(core.slice(0, -2));
        const target = aliasMap.get(qual.toLowerCase()) ?? qual;
        appendWildcardForTarget(target, expanded);
        continue;
      }
      // Simple `[qual.]col` reference vs general expression
      const dotIdx = core.lastIndexOf('.');
      const qual = dotIdx >= 0 ? unquoteSqlIdent(core.slice(0, dotIdx)) : null;
      const colIdent = unquoteSqlIdent(dotIdx >= 0 ? core.slice(dotIdx + 1) : core);
      let originCol: string | null = colIdent;

      const candidateTarget =
        qual !== null
          ? (aliasMap.get(qual.toLowerCase()) ?? qual)
          : sources.length === 1
            ? sources[0]!.target
            : null;
      if (candidateTarget !== null) {
        const cteCols = getCteCols(candidateTarget);
        if (cteCols) {
          const match = cteCols.find(
            (c) =>
              (c.alias !== null && c.alias.toLowerCase() === colIdent.toLowerCase()) ||
              (c.alias === null &&
                c.originCol !== null &&
                c.originCol.toLowerCase() === colIdent.toLowerCase()),
          );
          if (match) {
            originCol = match.originCol;
          }
        }
      }
      expanded.push({ alias: alias ?? colIdent, originCol });
    }
    return expanded;
  };

  return expandSqlWithCtes(restSql, ctes);
}

type SqliteAuthorizerFn = (
  actionCode: number,
  arg1: string | null,
  arg2: string | null,
  dbName: string | null,
  triggerOrView: string | null,
) => unknown;

interface SqlToken {
  kind: 'word' | 'ident' | 'string' | 'number' | 'punct' | 'param';
  text: string;
  upper: string;
  start: number;
  end: number;
}

interface SqlSchemaQuery {
  queryPragmaRows(sql: string): Array<Record<string, unknown>>;
}

const FTS5_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'] as const;

const SQL_NON_FUNCTION_KEYWORDS = new Set([
  'ADD',
  'ALL',
  'ALTER',
  'AND',
  'AS',
  'ASC',
  'BETWEEN',
  'BY',
  'CASE',
  'CAST',
  'CHECK',
  'COLLATE',
  'COMMIT',
  'CONFLICT',
  'CONSTRAINT',
  'CREATE',
  'CROSS',
  'DEFAULT',
  'DEFERRABLE',
  'DELETE',
  'DESC',
  'DISTINCT',
  'DO',
  'DROP',
  'ELSE',
  'END',
  'ESCAPE',
  'EXCEPT',
  'EXCLUDE',
  'EXISTS',
  'FILTER',
  'FIRST',
  'FOLLOWING',
  'FOREIGN',
  'FROM',
  'FULL',
  'GENERATED',
  'GLOB',
  'GROUP',
  'GROUPS',
  'HAVING',
  'IF',
  'IGNORE',
  'IN',
  'INDEX',
  'INNER',
  'INSERT',
  'INTERSECT',
  'INTO',
  'IS',
  'ISNULL',
  'JOIN',
  'KEY',
  'LAST',
  'LEFT',
  'LIKE',
  'LIMIT',
  'MATCH',
  'MATERIALIZED',
  'NATURAL',
  'NO',
  'NOT',
  'NOTHING',
  'NOTNULL',
  'NULL',
  'NULLS',
  'OFFSET',
  'ON',
  'OR',
  'ORDER',
  'OTHERS',
  'OUTER',
  'OVER',
  'PARTITION',
  'PRAGMA',
  'PRECEDING',
  'PRIMARY',
  'RANGE',
  'RECURSIVE',
  'REFERENCES',
  'REGEXP',
  'REINDEX',
  'RELEASE',
  'RENAME',
  'REPLACE',
  'RESTRICT',
  'RETURNING',
  'RIGHT',
  'ROLLBACK',
  'ROW',
  'ROWS',
  'SAVEPOINT',
  'SELECT',
  'SET',
  'TABLE',
  'TEMP',
  'TEMPORARY',
  'THEN',
  'TIES',
  'TO',
  'TRANSACTION',
  'TRIGGER',
  'UNBOUNDED',
  'UNION',
  'UNIQUE',
  'UPDATE',
  'USING',
  'VALUES',
  'VIEW',
  'VIRTUAL',
  'WHEN',
  'WHERE',
  'WINDOW',
  'WITH',
]);

const SQL_LITERAL_OR_CLAUSE_KEYWORDS = new Set([
  ...SQL_NON_FUNCTION_KEYWORDS,
  'TRUE',
  'FALSE',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'BINARY',
  'NOCASE',
  'RTRIM',
  'ABORT',
  'FAIL',
  'DEFERRED',
  'IMMEDIATE',
  'EXCLUSIVE',
  'AUTOINCREMENT',
  'STORED',
  'INTEGER',
  'INT',
  'TEXT',
  'REAL',
  'BLOB',
  'NUMERIC',
  'VARCHAR',
  'BOOLEAN',
  'FLOAT',
  'DOUBLE',
]);

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql.charCodeAt(i);
    if (ch <= 0x20) {
      i += 1;
      continue;
    }
    if (
      (ch === 0x2d && i + 1 < len && sql.charCodeAt(i + 1) === 0x2d) ||
      (ch === 0x2f && i + 1 < len && sql.charCodeAt(i + 1) === 0x2a)
    ) {
      i = skipSqlQuotedOrComment(sql, i);
      continue;
    }
    if (ch === 0x27) {
      const start = i;
      i = skipSqlQuotedOrComment(sql, i);
      const raw = sql.slice(start + 1, i > start + 1 && sql.charCodeAt(i - 1) === 0x27 ? i - 1 : i);
      const text = raw.replaceAll("''", "'");
      tokens.push({ kind: 'string', text, upper: text.toUpperCase(), start, end: i });
      continue;
    }
    if (ch === 0x22 || ch === 0x60 || ch === 0x5b) {
      const start = i;
      i = skipSqlQuotedOrComment(sql, i);
      const text = unquoteSqlIdent(sql.slice(start, i));
      tokens.push({ kind: 'ident', text, upper: text.toUpperCase(), start, end: i });
      continue;
    }
    if (ch === 0x3f) {
      const start = i;
      i += 1;
      while (i < len && isDigitChar(sql.charCodeAt(i))) i += 1;
      const text = sql.slice(start, i);
      tokens.push({ kind: 'param', text, upper: text, start, end: i });
      continue;
    }
    if (ch === 0x3a || ch === 0x40 || ch === 0x24) {
      const start = i;
      i += 1;
      while (i < len && isIdentChar(sql.charCodeAt(i))) i += 1;
      const text = sql.slice(start, i);
      tokens.push({ kind: 'param', text, upper: text.toUpperCase(), start, end: i });
      continue;
    }
    if (isDigitChar(ch)) {
      const start = i;
      if (
        ch === 0x30 &&
        i + 1 < len &&
        (sql.charCodeAt(i + 1) === 0x78 || sql.charCodeAt(i + 1) === 0x58)
      ) {
        i += 2;
        while (i < len && isIdentChar(sql.charCodeAt(i))) i += 1;
      } else {
        while (i < len && isDigitChar(sql.charCodeAt(i))) i += 1;
        if (i < len && sql.charCodeAt(i) === 0x2e) {
          i += 1;
          while (i < len && isDigitChar(sql.charCodeAt(i))) i += 1;
        }
        if (i < len && (sql.charCodeAt(i) === 0x65 || sql.charCodeAt(i) === 0x45)) {
          i += 1;
          if (i < len && (sql.charCodeAt(i) === 0x2b || sql.charCodeAt(i) === 0x2d)) i += 1;
          while (i < len && isDigitChar(sql.charCodeAt(i))) i += 1;
        }
      }
      const text = sql.slice(start, i);
      tokens.push({ kind: 'number', text, upper: text.toUpperCase(), start, end: i });
      continue;
    }
    if (isIdentChar(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentChar(sql.charCodeAt(i))) i += 1;
      const text = sql.slice(start, i);
      tokens.push({ kind: 'word', text, upper: text.toUpperCase(), start, end: i });
      continue;
    }
    const text = sql[i]!;
    tokens.push({ kind: 'punct', text, upper: text, start: i, end: i + 1 });
    i += 1;
  }

  return tokens;
}

function isNameToken(tok: SqlToken | undefined): tok is SqlToken {
  return tok !== undefined && (tok.kind === 'word' || tok.kind === 'ident');
}

function findMatchingParen(tokens: SqlToken[], openIdx: number, endIdx = tokens.length): number {
  let depth = 0;
  for (let i = openIdx; i < endIdx; i += 1) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && t.text === '(') depth += 1;
    else if (t.kind === 'punct' && t.text === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return endIdx;
}

function parseQualifiedName(
  tokens: SqlToken[],
  idx: number,
  endIdx = tokens.length,
): { schema: string | null; name: string; nextIdx: number } | null {
  const first = tokens[idx];
  if (!isNameToken(first) || idx >= endIdx) return null;
  if (
    idx + 2 < endIdx &&
    tokens[idx + 1]!.kind === 'punct' &&
    tokens[idx + 1]!.text === '.' &&
    isNameToken(tokens[idx + 2])
  ) {
    return { schema: first.text, name: tokens[idx + 2]!.text, nextIdx: idx + 3 };
  }
  return { schema: null, name: first.text, nextIdx: idx + 1 };
}

function skipExplainPrefix(tokens: SqlToken[], startIdx = 0): number {
  let i = startIdx;
  if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'EXPLAIN') {
    i += 1;
    if (
      tokens[i]?.kind === 'word' &&
      tokens[i]!.upper === 'QUERY' &&
      tokens[i + 1]?.kind === 'word' &&
      tokens[i + 1]!.upper === 'PLAN'
    ) {
      i += 2;
    }
  }
  return i;
}

interface ParsedCteSlice {
  name: string;
  bodyStart: number;
  bodyEnd: number;
}

function parseWithClauseTokens(
  tokens: SqlToken[],
  startIdx: number,
  endIdx: number,
): { recursive: boolean; ctes: ParsedCteSlice[]; nextIdx: number } {
  if (
    startIdx >= endIdx ||
    tokens[startIdx]?.kind !== 'word' ||
    tokens[startIdx]!.upper !== 'WITH'
  ) {
    return { recursive: false, ctes: [], nextIdx: startIdx };
  }
  let i = startIdx + 1;
  let recursive = false;
  if (i < endIdx && tokens[i]!.kind === 'word' && tokens[i]!.upper === 'RECURSIVE') {
    recursive = true;
    i += 1;
  }
  const ctes: ParsedCteSlice[] = [];
  while (i < endIdx) {
    const nameTok = tokens[i];
    if (!isNameToken(nameTok)) break;
    i += 1;
    if (i < endIdx && tokens[i]!.kind === 'punct' && tokens[i]!.text === '(') {
      i = findMatchingParen(tokens, i, endIdx) + 1;
    }
    if (i < endIdx && tokens[i]!.kind === 'word' && tokens[i]!.upper === 'AS') {
      i += 1;
    } else {
      break;
    }
    if (i < endIdx && tokens[i]!.kind === 'word' && tokens[i]!.upper === 'NOT') {
      i += 1;
    }
    if (i < endIdx && tokens[i]!.kind === 'word' && tokens[i]!.upper === 'MATERIALIZED') {
      i += 1;
    }
    if (i >= endIdx || tokens[i]!.kind !== 'punct' || tokens[i]!.text !== '(') break;
    const closeIdx = findMatchingParen(tokens, i, endIdx);
    ctes.push({ name: nameTok.text, bodyStart: i + 1, bodyEnd: closeIdx });
    i = closeIdx + 1;
    if (i < endIdx && tokens[i]!.kind === 'punct' && tokens[i]!.text === ',') {
      i += 1;
      continue;
    }
    break;
  }
  return { recursive, ctes, nextIdx: i };
}

function escapeSqlSingleQuoted(value: string): string {
  return value.replaceAll("'", "''");
}

function escapeSqlDoubleQuoted(value: string): string {
  return value.replaceAll('"', '""');
}

function isVirtualTableInDb(db: SqlSchemaQuery, vtabName: string, schema: string | null): boolean {
  const escaped = escapeSqlSingleQuoted(vtabName);
  const schemas = schema
    ? [schema]
    : db
        .queryPragmaRows('PRAGMA database_list')
        .map((r) => (typeof r.name === 'string' ? r.name : 'main'));
  for (const s of schemas) {
    const escapedSchema = escapeSqlDoubleQuoted(s);
    const rows = db.queryPragmaRows(
      `SELECT sql FROM "${escapedSchema}".sqlite_master WHERE type = 'table' AND lower(name) = lower('${escaped}')`,
    );
    for (const r of rows) {
      if (typeof r.sql === 'string' && /^\s*create\s+virtual\s+table\b/i.test(r.sql)) {
        return true;
      }
    }
  }
  return false;
}

function checkDefensiveStatement(db: SqlSchemaQuery, tokens: SqlToken[]): { noop: boolean } {
  const endIdx =
    tokens.length > 0 &&
    tokens[tokens.length - 1]!.kind === 'punct' &&
    tokens[tokens.length - 1]!.text === ';'
      ? tokens.length - 1
      : tokens.length;
  const start = skipExplainPrefix(tokens, 0);
  if (start >= endIdx) return { noop: false };

  const afterWith = parseWithClauseTokens(tokens, start, endIdx).nextIdx;
  if (afterWith >= endIdx) return { noop: false };
  const head = tokens[afterWith]!;
  if (head.kind !== 'word') return { noop: false };

  if (head.upper === 'PRAGMA') {
    const qn = parseQualifiedName(tokens, afterWith + 1, endIdx);
    if (!qn || qn.name.toLowerCase() !== 'writable_schema') return { noop: false };
    let valTok: SqlToken | undefined;
    if (
      qn.nextIdx < endIdx &&
      tokens[qn.nextIdx]!.kind === 'punct' &&
      tokens[qn.nextIdx]!.text === '='
    ) {
      valTok = tokens[qn.nextIdx + 1];
    } else if (
      qn.nextIdx < endIdx &&
      tokens[qn.nextIdx]!.kind === 'punct' &&
      tokens[qn.nextIdx]!.text === '('
    ) {
      valTok = tokens[qn.nextIdx + 1];
    }
    if (!valTok) return { noop: false };
    const v = valTok.upper;
    if (v !== 'OFF' && v !== '0' && v !== 'FALSE' && v !== 'NO' && v !== 'RESET') {
      return { noop: true };
    }
    return { noop: false };
  }

  let target: { schema: string | null; name: string } | null = null;
  if (head.upper === 'INSERT' || head.upper === 'REPLACE') {
    let i = afterWith + 1;
    if (head.upper === 'INSERT' && tokens[i]?.kind === 'word' && tokens[i]!.upper === 'OR') {
      i += 2;
    }
    if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'INTO') {
      i += 1;
    }
    const qn = parseQualifiedName(tokens, i, endIdx);
    if (qn) target = { schema: qn.schema, name: qn.name };
  } else if (head.upper === 'UPDATE') {
    let i = afterWith + 1;
    if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'OR') {
      i += 2;
    }
    const qn = parseQualifiedName(tokens, i, endIdx);
    if (qn) target = { schema: qn.schema, name: qn.name };
  } else if (head.upper === 'DELETE') {
    let i = afterWith + 1;
    if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'FROM') i += 1;
    const qn = parseQualifiedName(tokens, i, endIdx);
    if (qn) target = { schema: qn.schema, name: qn.name };
  } else if (head.upper === 'DROP' && tokens[afterWith + 1]?.upper === 'TABLE') {
    let i = afterWith + 2;
    if (tokens[i]?.upper === 'IF' && tokens[i + 1]?.upper === 'EXISTS') i += 2;
    const qn = parseQualifiedName(tokens, i, endIdx);
    if (qn) target = { schema: qn.schema, name: qn.name };
  } else if (head.upper === 'ALTER' && tokens[afterWith + 1]?.upper === 'TABLE') {
    const qn = parseQualifiedName(tokens, afterWith + 2, endIdx);
    if (qn) target = { schema: qn.schema, name: qn.name };
  } else if (head.upper === 'CREATE') {
    let i = afterWith + 1;
    if (
      tokens[i]?.upper === 'TEMP' ||
      tokens[i]?.upper === 'TEMPORARY' ||
      tokens[i]?.upper === 'UNIQUE'
    ) {
      i += 1;
    }
    if (tokens[i]?.upper === 'INDEX' || tokens[i]?.upper === 'TRIGGER') {
      for (let j = i + 1; j < endIdx; j += 1) {
        if (tokens[j]!.kind === 'word' && tokens[j]!.upper === 'ON') {
          const qn = parseQualifiedName(tokens, j + 1, endIdx);
          if (qn) target = { schema: qn.schema, name: qn.name };
          break;
        }
      }
    }
  }

  if (!target) return { noop: false };
  const lower = target.name.toLowerCase();
  if (lower === 'sqlite_master' || lower === 'sqlite_schema') {
    const label = target.schema?.toLowerCase() === 'temp' ? 'sqlite_temp_master' : 'sqlite_master';
    throw sqliteErrorFromCode(SQLITE_ERROR, `table ${label} may not be modified`);
  }
  if (lower === 'sqlite_temp_master' || lower === 'sqlite_temp_schema') {
    throw sqliteErrorFromCode(SQLITE_ERROR, 'table sqlite_temp_master may not be modified');
  }
  for (const suffix of FTS5_SHADOW_SUFFIXES) {
    if (lower.endsWith(suffix) && target.name.length > suffix.length) {
      const prefix = target.name.slice(0, target.name.length - suffix.length);
      if (isVirtualTableInDb(db, prefix, target.schema)) {
        throw sqliteErrorFromCode(SQLITE_ERROR, `table ${target.name} may not be modified`);
      }
      break;
    }
  }
  return { noop: false };
}

interface AuthReplacement {
  start: number;
  end: number;
  text: string;
}

interface SchemaObjectInfo {
  dbName: string;
  type: string;
  name: string;
  tblName: string | null;
  sql: string | null;
}

interface SelectSourceInfo {
  table: string;
  alias: string;
  dbName: string;
  isCte: boolean;
  isSubquery: boolean;
  isView: boolean;
  viewSql: string | null;
  cols: string[];
}

function invokeSqliteAuthorizer(
  authorizer: SqliteAuthorizerFn,
  actionCode: number,
  arg1: string | null,
  arg2: string | null,
  dbName: string | null,
  triggerOrView: string | null,
): 0 | 2 {
  const res = Reflect.apply(authorizer, undefined, [actionCode, arg1, arg2, dbName, triggerOrView]);
  if (typeof res !== 'number' || !Number.isInteger(res)) {
    throw new TypeError('Authorizer callback must return an integer authorization code');
  }
  if (res !== SQLITE_OK && res !== SQLITE_DENY && res !== SQLITE_IGNORE) {
    throw new RangeError('Authorizer callback returned a invalid authorization code');
  }
  if (res === SQLITE_DENY) {
    if (actionCode === SQLITE_CONSTANTS.SQLITE_READ && arg1 !== null && arg2 !== null) {
      throw sqliteErrorFromCode(SQLITE_AUTH, `access to ${arg1}.${arg2} is prohibited`);
    }
    if (actionCode === SQLITE_CONSTANTS.SQLITE_FUNCTION && arg2 !== null) {
      throw sqliteErrorFromCode(SQLITE_ERROR, `not authorized to use function: ${arg2}`);
    }
    throw sqliteErrorFromCode(SQLITE_AUTH, 'not authorized');
  }
  return res;
}

function applySqlReplacements(sql: string, replacements: AuthReplacement[]): string {
  if (replacements.length === 0) return sql;
  const sorted = [...replacements].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = sql;
  let lastStart = sql.length + 1;
  for (const rep of sorted) {
    if (rep.end > lastStart) continue;
    out = `${out.slice(0, rep.start)}${rep.text}${out.slice(rep.end)}`;
    lastStart = rep.start;
  }
  return out;
}

function authorizeSqlStatement(
  db: SqlSchemaQuery,
  rawSql: string,
  tokens: SqlToken[],
  authorizer: SqliteAuthorizerFn,
): { sql: string; noop: boolean } {
  const endIdx =
    tokens.length > 0 &&
    tokens[tokens.length - 1]!.kind === 'punct' &&
    tokens[tokens.length - 1]!.text === ';'
      ? tokens.length - 1
      : tokens.length;
  const start = skipExplainPrefix(tokens, 0);
  if (start >= endIdx) return { sql: rawSql, noop: false };

  const replacements: AuthReplacement[] = [];
  let cachedSchemas: string[] | null = null;
  const colsCache = new Map<string, string[]>();
  const objCache = new Map<string, SchemaObjectInfo | null>();

  const getSchemas = (): string[] => {
    if (cachedSchemas) return cachedSchemas;
    const rows = db.queryPragmaRows('PRAGMA database_list');
    const names = rows.map((r) => (typeof r.name === 'string' ? r.name : 'main'));
    // SQLite resolves unqualified names in temp first, then main, then attached schemas.
    cachedSchemas = [];
    if (names.includes('temp')) cachedSchemas.push('temp');
    else cachedSchemas.push('temp');
    for (const n of names) {
      if (!cachedSchemas.includes(n)) cachedSchemas.push(n);
    }
    return cachedSchemas;
  };

  const lookupObject = (
    explicitSchema: string | null,
    name: string,
    objType?: string,
  ): SchemaObjectInfo | null => {
    const key = `${explicitSchema ?? '*'}|${objType ?? '*'}|${name.toLowerCase()}`;
    const cached = objCache.get(key);
    if (cached !== undefined) return cached;
    const lower = name.toLowerCase();
    if (lower === 'sqlite_master' || lower === 'sqlite_schema') {
      const info: SchemaObjectInfo = {
        dbName: explicitSchema ?? 'main',
        type: 'table',
        name: 'sqlite_master',
        tblName: 'sqlite_master',
        sql: null,
      };
      objCache.set(key, info);
      return info;
    }
    if (lower === 'sqlite_temp_master' || lower === 'sqlite_temp_schema') {
      const info: SchemaObjectInfo = {
        dbName: 'temp',
        type: 'table',
        name: 'sqlite_temp_master',
        tblName: 'sqlite_temp_master',
        sql: null,
      };
      objCache.set(key, info);
      return info;
    }
    const schemas = explicitSchema ? [explicitSchema] : getSchemas();
    const escName = escapeSqlSingleQuoted(name);
    const typeFilter = objType ? ` AND type = '${escapeSqlSingleQuoted(objType)}'` : '';
    for (const s of schemas) {
      const escSchema = escapeSqlDoubleQuoted(s);
      const rows = db.queryPragmaRows(
        `SELECT type, name, tbl_name, sql FROM "${escSchema}".sqlite_master WHERE lower(name) = lower('${escName}')${typeFilter} LIMIT 1`,
      );
      if (rows.length > 0) {
        const r = rows[0]!;
        const info: SchemaObjectInfo = {
          dbName: s,
          type: typeof r.type === 'string' ? r.type : 'table',
          name: typeof r.name === 'string' ? r.name : name,
          tblName: typeof r.tbl_name === 'string' ? r.tbl_name : null,
          sql: typeof r.sql === 'string' ? r.sql : null,
        };
        objCache.set(key, info);
        return info;
      }
    }
    objCache.set(key, null);
    return null;
  };

  const getTableCols = (dbName: string, tableName: string): string[] => {
    const key = `${dbName.toLowerCase()}|${tableName.toLowerCase()}`;
    const cached = colsCache.get(key);
    if (cached) return cached;
    const lower = tableName.toLowerCase();
    if (
      lower === 'sqlite_master' ||
      lower === 'sqlite_schema' ||
      lower === 'sqlite_temp_master' ||
      lower === 'sqlite_temp_schema'
    ) {
      const cols = ['type', 'name', 'tbl_name', 'rootpage', 'sql'];
      colsCache.set(key, cols);
      return cols;
    }
    const rows = db.queryPragmaRows(
      `PRAGMA "${escapeSqlDoubleQuoted(dbName)}".table_info("${escapeSqlDoubleQuoted(tableName)}")`,
    );
    const cols = rows
      .map((r) => (typeof r.name === 'string' ? r.name : ''))
      .filter((c) => c.length > 0);
    colsCache.set(key, cols);
    return cols;
  };

  const resolveColumnInSource = (src: SelectSourceInfo, colName: string): string | null => {
    const lower = colName.toLowerCase();
    for (const c of src.cols) {
      if (c.toLowerCase() === lower) return c;
    }
    if (lower === 'rowid' || lower === '_rowid_' || lower === 'oid') {
      return 'ROWID';
    }
    return null;
  };

  const callAuth = (
    actionCode: number,
    arg1: string | null,
    arg2: string | null,
    dbName: string | null,
    triggerOrView: string | null,
  ): 0 | 2 => invokeSqliteAuthorizer(authorizer, actionCode, arg1, arg2, dbName, triggerOrView);

  const authorizeExprRange = (
    exprTokens: SqlToken[],
    fromIdx: number,
    toIdx: number,
    sources: SelectSourceInfo[],
    outerCtes: Set<string>,
    triggerOrView: string | null,
    allowRewrite: boolean,
    isProjectionList: boolean,
    visitedViews: Set<string>,
  ): void => {
    const scanSlice = (sIdx: number, eIdx: number, standaloneProj: boolean): void => {
      let i = sIdx;
      while (i < eIdx) {
        const tok = exprTokens[i]!;
        if (tok.kind === 'punct' && tok.text === '(') {
          const closeIdx = findMatchingParen(exprTokens, i, eIdx);
          const innerFirst = exprTokens[i + 1];
          if (
            innerFirst &&
            innerFirst.kind === 'word' &&
            (innerFirst.upper === 'SELECT' ||
              innerFirst.upper === 'WITH' ||
              innerFirst.upper === 'VALUES')
          ) {
            authorizeQueryTokens(
              exprTokens,
              i + 1,
              closeIdx,
              outerCtes,
              triggerOrView,
              allowRewrite,
              visitedViews,
            );
          } else {
            scanSlice(i + 1, closeIdx, false);
          }
          i = closeIdx + 1;
          continue;
        }
        if (tok.kind === 'word' && tok.upper === 'AS') {
          i += 2;
          continue;
        }
        if (tok.kind === 'punct' && tok.text === '*' && isProjectionList && standaloneProj) {
          if (sources.length > 0) {
            const expandedParts: string[] = [];
            let anyIgnored = false;
            for (const src of sources) {
              if (src.isCte || src.isSubquery) {
                for (const c of src.cols) {
                  expandedParts.push(`"${escapeSqlDoubleQuoted(c)}"`);
                }
                continue;
              }
              for (const c of src.cols) {
                const rc = callAuth(
                  SQLITE_CONSTANTS.SQLITE_READ,
                  src.table,
                  c,
                  src.dbName,
                  triggerOrView,
                );
                if (rc === SQLITE_IGNORE) {
                  anyIgnored = true;
                  expandedParts.push(`NULL AS "${escapeSqlDoubleQuoted(c)}"`);
                } else if (sources.length > 1) {
                  expandedParts.push(
                    `"${escapeSqlDoubleQuoted(src.alias)}"."${escapeSqlDoubleQuoted(c)}"`,
                  );
                } else {
                  expandedParts.push(`"${escapeSqlDoubleQuoted(c)}"`);
                }
              }
            }
            if (anyIgnored && allowRewrite && expandedParts.length > 0) {
              replacements.push({
                start: tok.start,
                end: tok.end,
                text: expandedParts.join(', '),
              });
            }
          }
          i += 1;
          continue;
        }
        if (
          tok.kind === 'word' &&
          i + 1 < eIdx &&
          exprTokens[i + 1]!.kind === 'punct' &&
          exprTokens[i + 1]!.text === '('
        ) {
          const closeIdx = findMatchingParen(exprTokens, i + 1, eIdx);
          if (!SQL_NON_FUNCTION_KEYWORDS.has(tok.upper)) {
            callAuth(SQLITE_CONSTANTS.SQLITE_FUNCTION, null, tok.text, null, triggerOrView);
          }
          scanSlice(i + 2, closeIdx, false);
          i = closeIdx + 1;
          continue;
        }
        if (
          isNameToken(tok) &&
          i + 2 < eIdx &&
          exprTokens[i + 1]!.kind === 'punct' &&
          exprTokens[i + 1]!.text === '.'
        ) {
          const rhs = exprTokens[i + 2]!;
          const qualLower = tok.text.toLowerCase();
          const src = sources.find(
            (s) => s.alias.toLowerCase() === qualLower || s.table.toLowerCase() === qualLower,
          );
          if (rhs.kind === 'punct' && rhs.text === '*') {
            if (src && !src.isCte && !src.isSubquery) {
              const parts: string[] = [];
              let anyIgnored = false;
              for (const c of src.cols) {
                const rc = callAuth(
                  SQLITE_CONSTANTS.SQLITE_READ,
                  src.table,
                  c,
                  src.dbName,
                  triggerOrView,
                );
                if (rc === SQLITE_IGNORE) {
                  anyIgnored = true;
                  parts.push(`NULL AS "${escapeSqlDoubleQuoted(c)}"`);
                } else {
                  parts.push(`"${escapeSqlDoubleQuoted(tok.text)}"."${escapeSqlDoubleQuoted(c)}"`);
                }
              }
              if (anyIgnored && allowRewrite && parts.length > 0) {
                replacements.push({
                  start: tok.start,
                  end: rhs.end,
                  text: parts.join(', '),
                });
              }
            }
            i += 3;
            continue;
          }
          if (isNameToken(rhs)) {
            if (src && !src.isCte && !src.isSubquery) {
              const realCol = resolveColumnInSource(src, rhs.text) ?? rhs.text;
              const rc = callAuth(
                SQLITE_CONSTANTS.SQLITE_READ,
                src.table,
                realCol,
                src.dbName,
                triggerOrView,
              );
              if (rc === SQLITE_IGNORE && allowRewrite) {
                const keepAlias = standaloneProj && i === sIdx && i + 3 === eIdx;
                replacements.push({
                  start: tok.start,
                  end: rhs.end,
                  text: keepAlias ? `NULL AS "${escapeSqlDoubleQuoted(rhs.text)}"` : 'NULL',
                });
              }
            }
            i += 3;
            continue;
          }
        }
        if (isNameToken(tok)) {
          if (tok.kind === 'word' && SQL_LITERAL_OR_CLAUSE_KEYWORDS.has(tok.upper)) {
            i += 1;
            continue;
          }
          // Skip implicit trailing alias in SELECT projection items like `SELECT id user_id`.
          if (standaloneProj && i === eIdx - 1 && i > sIdx) {
            const prev = exprTokens[i - 1]!;
            if (
              prev.kind === 'word' ||
              prev.kind === 'ident' ||
              prev.kind === 'number' ||
              prev.kind === 'string' ||
              (prev.kind === 'punct' && prev.text === ')')
            ) {
              if (!(prev.kind === 'word' && SQL_LITERAL_OR_CLAUSE_KEYWORDS.has(prev.upper))) {
                i += 1;
                continue;
              }
            }
          }
          for (const src of sources) {
            if (src.isCte || src.isSubquery) continue;
            const realCol = resolveColumnInSource(src, tok.text);
            if (realCol !== null) {
              const rc = callAuth(
                SQLITE_CONSTANTS.SQLITE_READ,
                src.table,
                realCol,
                src.dbName,
                triggerOrView,
              );
              if (rc === SQLITE_IGNORE && allowRewrite) {
                const keepAlias = standaloneProj && i === sIdx && i + 1 === eIdx;
                replacements.push({
                  start: tok.start,
                  end: tok.end,
                  text: keepAlias ? `NULL AS "${escapeSqlDoubleQuoted(tok.text)}"` : 'NULL',
                });
              }
              break;
            }
          }
        }
        i += 1;
      }
    };

    if (!isProjectionList) {
      scanSlice(fromIdx, toIdx, false);
      return;
    }

    let itemStart = fromIdx;
    let depth = 0;
    for (let i = fromIdx; i <= toIdx; i += 1) {
      const t = i < toIdx ? exprTokens[i]! : null;
      if (t && t.kind === 'punct' && t.text === '(') {
        depth += 1;
      } else if (t && t.kind === 'punct' && t.text === ')') {
        if (depth > 0) depth -= 1;
      } else if (t === null || (depth === 0 && t.kind === 'punct' && t.text === ',')) {
        if (i > itemStart) {
          scanSlice(itemStart, i, true);
        }
        itemStart = i + 1;
      }
    }
  };

  const parseFromSources = (
    qTokens: SqlToken[],
    fromIdx: number,
    toIdx: number,
    cteNames: Set<string>,
    triggerOrView: string | null,
    allowRewrite: boolean,
    visitedViews: Set<string>,
  ): { sources: SelectSourceInfo[]; onRanges: Array<[number, number]> } => {
    const sources: SelectSourceInfo[] = [];
    const onRanges: Array<[number, number]> = [];
    const joinStopWords = new Set([
      'INNER',
      'LEFT',
      'RIGHT',
      'FULL',
      'CROSS',
      'NATURAL',
      'OUTER',
      'JOIN',
      'ON',
      'USING',
      'WHERE',
      'GROUP',
      'HAVING',
      'WINDOW',
      'ORDER',
      'LIMIT',
      'UNION',
      'INTERSECT',
      'EXCEPT',
      'SET',
      'RETURNING',
    ]);
    let i = fromIdx;
    while (i < toIdx) {
      const tok = qTokens[i]!;
      if (tok.kind === 'punct' && tok.text === ',') {
        i += 1;
        continue;
      }
      if (tok.kind === 'word') {
        if (
          tok.upper === 'NATURAL' ||
          tok.upper === 'LEFT' ||
          tok.upper === 'RIGHT' ||
          tok.upper === 'FULL' ||
          tok.upper === 'INNER' ||
          tok.upper === 'OUTER' ||
          tok.upper === 'CROSS' ||
          tok.upper === 'JOIN'
        ) {
          i += 1;
          continue;
        }
        if (tok.upper === 'ON') {
          const onStart = i + 1;
          let depth = 0;
          i += 1;
          while (i < toIdx) {
            const ct = qTokens[i]!;
            if (ct.kind === 'punct' && ct.text === '(') depth += 1;
            else if (ct.kind === 'punct' && ct.text === ')') depth -= 1;
            else if (
              depth === 0 &&
              ((ct.kind === 'punct' && ct.text === ',') ||
                (ct.kind === 'word' && joinStopWords.has(ct.upper) && ct.upper !== 'ON'))
            ) {
              break;
            }
            i += 1;
          }
          onRanges.push([onStart, i]);
          continue;
        }
        if (tok.upper === 'USING') {
          i += 1;
          if (i < toIdx && qTokens[i]!.kind === 'punct' && qTokens[i]!.text === '(') {
            const closeIdx = findMatchingParen(qTokens, i, toIdx);
            onRanges.push([i + 1, closeIdx]);
            i = closeIdx + 1;
          }
          continue;
        }
      }
      if (tok.kind === 'punct' && tok.text === '(') {
        const closeIdx = findMatchingParen(qTokens, i, toIdx);
        const innerFirst = qTokens[i + 1];
        if (
          innerFirst &&
          innerFirst.kind === 'word' &&
          (innerFirst.upper === 'SELECT' ||
            innerFirst.upper === 'WITH' ||
            innerFirst.upper === 'VALUES')
        ) {
          authorizeQueryTokens(
            qTokens,
            i + 1,
            closeIdx,
            cteNames,
            triggerOrView,
            allowRewrite,
            visitedViews,
          );
        }
        i = closeIdx + 1;
        let alias = '';
        if (i < toIdx && qTokens[i]!.kind === 'word' && qTokens[i]!.upper === 'AS') {
          i += 1;
          if (isNameToken(qTokens[i])) {
            alias = qTokens[i]!.text;
            i += 1;
          }
        } else if (
          i < toIdx &&
          isNameToken(qTokens[i]) &&
          !(qTokens[i]!.kind === 'word' && joinStopWords.has(qTokens[i]!.upper))
        ) {
          alias = qTokens[i]!.text;
          i += 1;
        }
        sources.push({
          table: alias,
          alias,
          dbName: 'main',
          isCte: false,
          isSubquery: true,
          isView: false,
          viewSql: null,
          cols: [],
        });
        continue;
      }
      const qn = parseQualifiedName(qTokens, i, toIdx);
      if (!qn) {
        i += 1;
        continue;
      }
      i = qn.nextIdx;
      // Table-valued function call like pragma_table_info('t') or json_each(x)
      if (i < toIdx && qTokens[i]!.kind === 'punct' && qTokens[i]!.text === '(') {
        const closeIdx = findMatchingParen(qTokens, i, toIdx);
        onRanges.push([i + 1, closeIdx]);
        i = closeIdx + 1;
      }
      let alias = qn.name;
      if (i < toIdx && qTokens[i]!.kind === 'word' && qTokens[i]!.upper === 'AS') {
        i += 1;
        if (isNameToken(qTokens[i])) {
          alias = qTokens[i]!.text;
          i += 1;
        }
      } else if (
        i < toIdx &&
        isNameToken(qTokens[i]) &&
        !(qTokens[i]!.kind === 'word' && joinStopWords.has(qTokens[i]!.upper))
      ) {
        alias = qTokens[i]!.text;
        i += 1;
      }
      const isCte = qn.schema === null && cteNames.has(qn.name.toLowerCase());
      if (isCte) {
        sources.push({
          table: qn.name,
          alias,
          dbName: 'main',
          isCte: true,
          isSubquery: false,
          isView: false,
          viewSql: null,
          cols: [],
        });
      } else {
        const obj = lookupObject(qn.schema, qn.name);
        const dbName = obj?.dbName ?? qn.schema ?? 'main';
        const tableName = obj?.name ?? qn.name;
        const isView = obj?.type === 'view';
        const cols = getTableCols(dbName, tableName);
        sources.push({
          table: tableName,
          alias,
          dbName,
          isCte: false,
          isSubquery: false,
          isView,
          viewSql: isView ? obj!.sql : null,
          cols,
        });
      }
    }
    return { sources, onRanges };
  };

  const authorizeSingleSelect = (
    qTokens: SqlToken[],
    fromIdx: number,
    toIdx: number,
    cteNames: Set<string>,
    triggerOrView: string | null,
    allowRewrite: boolean,
    visitedViews: Set<string>,
  ): void => {
    if (fromIdx >= toIdx) return;
    const first = qTokens[fromIdx]!;
    if (first.kind === 'word' && first.upper === 'VALUES') {
      callAuth(SQLITE_CONSTANTS.SQLITE_SELECT, null, null, null, triggerOrView);
      authorizeExprRange(
        qTokens,
        fromIdx + 1,
        toIdx,
        [],
        cteNames,
        triggerOrView,
        allowRewrite,
        false,
        visitedViews,
      );
      return;
    }
    if (first.kind !== 'word' || first.upper !== 'SELECT') return;
    callAuth(SQLITE_CONSTANTS.SQLITE_SELECT, null, null, null, triggerOrView);

    let projStart = fromIdx + 1;
    if (
      projStart < toIdx &&
      qTokens[projStart]!.kind === 'word' &&
      (qTokens[projStart]!.upper === 'DISTINCT' || qTokens[projStart]!.upper === 'ALL')
    ) {
      projStart += 1;
    }

    let fromClauseIdx = -1;
    let fromEndIdx = toIdx;
    const tailRanges: Array<[number, number]> = [];
    let depth = 0;
    const postFromKeywords = new Set(['WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT']);
    for (let i = projStart; i < toIdx; i += 1) {
      const t = qTokens[i]!;
      if (t.kind === 'punct' && t.text === '(') depth += 1;
      else if (t.kind === 'punct' && t.text === ')') depth -= 1;
      else if (depth === 0 && t.kind === 'word') {
        if (t.upper === 'FROM' && fromClauseIdx === -1) {
          fromClauseIdx = i;
        } else if (postFromKeywords.has(t.upper)) {
          if (fromClauseIdx !== -1 && fromEndIdx === toIdx) {
            fromEndIdx = i;
          }
          tailRanges.push([i, toIdx]);
          break;
        }
      }
    }

    const projEnd =
      fromClauseIdx !== -1 ? fromClauseIdx : tailRanges.length > 0 ? tailRanges[0]![0] : toIdx;

    let sources: SelectSourceInfo[] = [];
    let onRanges: Array<[number, number]> = [];
    if (fromClauseIdx !== -1) {
      const parsed = parseFromSources(
        qTokens,
        fromClauseIdx + 1,
        fromEndIdx,
        cteNames,
        triggerOrView,
        allowRewrite,
        visitedViews,
      );
      sources = parsed.sources;
      onRanges = parsed.onRanges;
    }

    for (const src of sources) {
      if (src.isView && src.viewSql && !visitedViews.has(src.table.toLowerCase())) {
        const nextVisited = new Set(visitedViews);
        nextVisited.add(src.table.toLowerCase());
        const viewTokens = tokenizeSql(src.viewSql);
        const asIdx = viewTokens.findIndex((t) => t.kind === 'word' && t.upper === 'AS');
        if (asIdx !== -1) {
          authorizeQueryTokens(
            viewTokens,
            asIdx + 1,
            viewTokens.length,
            new Set<string>(),
            src.table,
            false,
            nextVisited,
          );
        }
      }
    }

    authorizeExprRange(
      qTokens,
      projStart,
      projEnd,
      sources,
      cteNames,
      triggerOrView,
      allowRewrite,
      true,
      visitedViews,
    );
    for (const [os, oe] of onRanges) {
      authorizeExprRange(
        qTokens,
        os,
        oe,
        sources,
        cteNames,
        triggerOrView,
        allowRewrite,
        false,
        visitedViews,
      );
    }
    for (const [ts, te] of tailRanges) {
      authorizeExprRange(
        qTokens,
        ts,
        te,
        sources,
        cteNames,
        triggerOrView,
        allowRewrite,
        false,
        visitedViews,
      );
    }
  };

  const authorizeQueryTokens = (
    qTokens: SqlToken[],
    fromIdx: number,
    toIdx: number,
    outerCtes: Set<string>,
    triggerOrView: string | null,
    allowRewrite: boolean,
    visitedViews: Set<string>,
  ): void => {
    const cteNames = new Set(outerCtes);
    const withParsed = parseWithClauseTokens(qTokens, fromIdx, toIdx);
    if (withParsed.recursive) {
      callAuth(SQLITE_CONSTANTS.SQLITE_RECURSIVE, null, null, null, triggerOrView);
    }
    for (const cte of withParsed.ctes) {
      if (withParsed.recursive) cteNames.add(cte.name.toLowerCase());
      authorizeQueryTokens(
        qTokens,
        cte.bodyStart,
        cte.bodyEnd,
        cteNames,
        triggerOrView,
        allowRewrite,
        visitedViews,
      );
      cteNames.add(cte.name.toLowerCase());
    }

    let branchStart = withParsed.nextIdx;
    let depth = 0;
    for (let i = withParsed.nextIdx; i <= toIdx; i += 1) {
      const t = i < toIdx ? qTokens[i]! : null;
      if (t && t.kind === 'punct' && t.text === '(') depth += 1;
      else if (t && t.kind === 'punct' && t.text === ')') depth -= 1;
      else if (
        t === null ||
        (depth === 0 &&
          t.kind === 'word' &&
          (t.upper === 'UNION' || t.upper === 'INTERSECT' || t.upper === 'EXCEPT'))
      ) {
        authorizeSingleSelect(
          qTokens,
          branchStart,
          i,
          cteNames,
          triggerOrView,
          allowRewrite,
          visitedViews,
        );
        if (t && t.upper === 'UNION' && qTokens[i + 1]?.upper === 'ALL') {
          i += 1;
        }
        branchStart = i + 1;
      }
    }
  };

  const withTop = parseWithClauseTokens(tokens, start, endIdx);
  const topCtes = new Set<string>();
  if (withTop.recursive) {
    callAuth(SQLITE_CONSTANTS.SQLITE_RECURSIVE, null, null, null, null);
  }
  for (const cte of withTop.ctes) {
    if (withTop.recursive) topCtes.add(cte.name.toLowerCase());
    authorizeQueryTokens(
      tokens,
      cte.bodyStart,
      cte.bodyEnd,
      topCtes,
      null,
      true,
      new Set<string>(),
    );
    topCtes.add(cte.name.toLowerCase());
  }

  const mainIdx = withTop.nextIdx;
  if (mainIdx >= endIdx) return { sql: rawSql, noop: false };
  const head = tokens[mainIdx]!;
  if (head.kind !== 'word') return { sql: rawSql, noop: false };

  if (head.upper === 'SELECT' || head.upper === 'VALUES') {
    authorizeQueryTokens(tokens, mainIdx, endIdx, topCtes, null, true, new Set<string>());
    return { sql: applySqlReplacements(rawSql, replacements), noop: false };
  }

  if (head.upper === 'INSERT' || head.upper === 'REPLACE') {
    let i = mainIdx + 1;
    if (head.upper === 'INSERT' && tokens[i]?.kind === 'word' && tokens[i]!.upper === 'OR') {
      i += 2;
    }
    if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'INTO') i += 1;
    const qn = parseQualifiedName(tokens, i, endIdx);
    if (qn) {
      const obj = lookupObject(qn.schema, qn.name);
      const dbName = obj?.dbName ?? qn.schema ?? 'main';
      const tblName = obj?.name ?? qn.name;
      const rc = callAuth(SQLITE_CONSTANTS.SQLITE_INSERT, tblName, null, dbName, null);
      if (rc === SQLITE_IGNORE) return { sql: rawSql, noop: true };

      i = qn.nextIdx;
      if (i < endIdx && tokens[i]!.kind === 'word' && tokens[i]!.upper === 'AS') i += 2;
      if (i < endIdx && tokens[i]!.kind === 'punct' && tokens[i]!.text === '(') {
        i = findMatchingParen(tokens, i, endIdx) + 1;
      }
      let returningIdx = -1;
      let depth = 0;
      for (let j = i; j < endIdx; j += 1) {
        const ct = tokens[j]!;
        if (ct.kind === 'punct' && ct.text === '(') depth += 1;
        else if (ct.kind === 'punct' && ct.text === ')') depth -= 1;
        else if (depth === 0 && ct.kind === 'word' && ct.upper === 'RETURNING') {
          returningIdx = j;
          break;
        }
      }
      const bodyEnd = returningIdx !== -1 ? returningIdx : endIdx;
      if (
        i < bodyEnd &&
        tokens[i]!.kind === 'word' &&
        (tokens[i]!.upper === 'SELECT' || tokens[i]!.upper === 'WITH')
      ) {
        authorizeQueryTokens(tokens, i, bodyEnd, topCtes, null, true, new Set<string>());
      } else if (i < bodyEnd) {
        authorizeExprRange(tokens, i, bodyEnd, [], topCtes, null, true, false, new Set<string>());
      }
      if (returningIdx !== -1) {
        const tblSrc: SelectSourceInfo = {
          table: tblName,
          alias: tblName,
          dbName,
          isCte: false,
          isSubquery: false,
          isView: false,
          viewSql: null,
          cols: getTableCols(dbName, tblName),
        };
        authorizeExprRange(
          tokens,
          returningIdx + 1,
          endIdx,
          [tblSrc],
          topCtes,
          null,
          true,
          true,
          new Set<string>(),
        );
      }
    }
    return { sql: applySqlReplacements(rawSql, replacements), noop: false };
  }

  if (head.upper === 'UPDATE') {
    let i = mainIdx + 1;
    if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'OR') i += 2;
    const qn = parseQualifiedName(tokens, i, endIdx);
    if (qn) {
      const obj = lookupObject(qn.schema, qn.name);
      const dbName = obj?.dbName ?? qn.schema ?? 'main';
      const tblName = obj?.name ?? qn.name;
      const cols = getTableCols(dbName, tblName);
      i = qn.nextIdx;
      let alias = tblName;
      if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'AS' && isNameToken(tokens[i + 1])) {
        alias = tokens[i + 1]!.text;
        i += 2;
      } else if (isNameToken(tokens[i]) && tokens[i]!.upper !== 'SET') {
        alias = tokens[i]!.text;
        i += 1;
      }
      const setIdx =
        i < endIdx && tokens[i]!.kind === 'word' && tokens[i]!.upper === 'SET' ? i : -1;
      if (setIdx !== -1) {
        let fromIdx = -1;
        let whereIdx = -1;
        let returningIdx = -1;
        let depth = 0;
        for (let j = setIdx + 1; j < endIdx; j += 1) {
          const ct = tokens[j]!;
          if (ct.kind === 'punct' && ct.text === '(') depth += 1;
          else if (ct.kind === 'punct' && ct.text === ')') depth -= 1;
          else if (depth === 0 && ct.kind === 'word') {
            if (ct.upper === 'FROM' && fromIdx === -1 && whereIdx === -1) fromIdx = j;
            else if (ct.upper === 'WHERE' && whereIdx === -1) whereIdx = j;
            else if (ct.upper === 'RETURNING' && returningIdx === -1) returningIdx = j;
          }
        }
        const setEnd =
          fromIdx !== -1
            ? fromIdx
            : whereIdx !== -1
              ? whereIdx
              : returningIdx !== -1
                ? returningIdx
                : endIdx;

        const sources: SelectSourceInfo[] = [
          {
            table: tblName,
            alias,
            dbName,
            isCte: false,
            isSubquery: false,
            isView: false,
            viewSql: null,
            cols,
          },
        ];
        if (fromIdx !== -1) {
          const fromEnd = whereIdx !== -1 ? whereIdx : returningIdx !== -1 ? returningIdx : endIdx;
          const parsed = parseFromSources(
            tokens,
            fromIdx + 1,
            fromEnd,
            topCtes,
            null,
            true,
            new Set<string>(),
          );
          sources.push(...parsed.sources);
        }

        const assignments: Array<{
          start: number;
          end: number;
          ignored: boolean;
          rhsStart: number;
        }> = [];
        let aStart = setIdx + 1;
        depth = 0;
        for (let j = setIdx + 1; j <= setEnd; j += 1) {
          const ct = j < setEnd ? tokens[j]! : null;
          if (ct && ct.kind === 'punct' && ct.text === '(') depth += 1;
          else if (ct && ct.kind === 'punct' && ct.text === ')') depth -= 1;
          else if (ct === null || (depth === 0 && ct.kind === 'punct' && ct.text === ',')) {
            if (j > aStart) {
              const targetCols: string[] = [];
              let eqIdx = -1;
              if (tokens[aStart]!.kind === 'punct' && tokens[aStart]!.text === '(') {
                const closeP = findMatchingParen(tokens, aStart, j);
                for (let k = aStart + 1; k < closeP; k += 1) {
                  if (isNameToken(tokens[k])) targetCols.push(tokens[k]!.text);
                }
                if (tokens[closeP + 1]?.kind === 'punct' && tokens[closeP + 1]!.text === '=') {
                  eqIdx = closeP + 1;
                }
              } else if (isNameToken(tokens[aStart])) {
                targetCols.push(tokens[aStart]!.text);
                if (tokens[aStart + 1]?.kind === 'punct' && tokens[aStart + 1]!.text === '=') {
                  eqIdx = aStart + 1;
                }
              }
              let ignored = false;
              for (const tc of targetCols) {
                const realCol = resolveColumnInSource(sources[0]!, tc) ?? tc;
                const rc = callAuth(SQLITE_CONSTANTS.SQLITE_UPDATE, tblName, realCol, dbName, null);
                if (rc === SQLITE_IGNORE) ignored = true;
              }
              assignments.push({
                start: aStart,
                end: j,
                ignored,
                rhsStart: eqIdx !== -1 ? eqIdx + 1 : j,
              });
            }
            aStart = j + 1;
          }
        }

        if (assignments.length > 0 && assignments.every((a) => a.ignored)) {
          return { sql: rawSql, noop: true };
        }
        for (const a of assignments) {
          if (!a.ignored && a.rhsStart < a.end) {
            authorizeExprRange(
              tokens,
              a.rhsStart,
              a.end,
              sources,
              topCtes,
              null,
              true,
              false,
              new Set<string>(),
            );
          }
        }
        if (whereIdx !== -1) {
          const whereEnd = returningIdx !== -1 ? returningIdx : endIdx;
          authorizeExprRange(
            tokens,
            whereIdx + 1,
            whereEnd,
            sources,
            topCtes,
            null,
            true,
            false,
            new Set<string>(),
          );
        }
        if (returningIdx !== -1) {
          authorizeExprRange(
            tokens,
            returningIdx + 1,
            endIdx,
            sources,
            topCtes,
            null,
            true,
            true,
            new Set<string>(),
          );
        }
        if (assignments.some((a) => a.ignored)) {
          const keptSql = assignments
            .filter((a) => !a.ignored)
            .map((a) => rawSql.slice(tokens[a.start]!.start, tokens[a.end - 1]!.end))
            .join(', ');
          replacements.push({
            start: tokens[setIdx + 1]!.start,
            end: tokens[setEnd - 1]!.end,
            text: keptSql,
          });
        }
      }
    }
    return { sql: applySqlReplacements(rawSql, replacements), noop: false };
  }

  if (head.upper === 'DELETE') {
    let i = mainIdx + 1;
    if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'FROM') i += 1;
    const qn = parseQualifiedName(tokens, i, endIdx);
    if (qn) {
      const obj = lookupObject(qn.schema, qn.name);
      const dbName = obj?.dbName ?? qn.schema ?? 'main';
      const tblName = obj?.name ?? qn.name;
      callAuth(SQLITE_CONSTANTS.SQLITE_DELETE, tblName, null, dbName, null);
      i = qn.nextIdx;
      let alias = tblName;
      if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'AS' && isNameToken(tokens[i + 1])) {
        alias = tokens[i + 1]!.text;
        i += 2;
      } else if (
        isNameToken(tokens[i]) &&
        tokens[i]!.upper !== 'WHERE' &&
        tokens[i]!.upper !== 'RETURNING' &&
        tokens[i]!.upper !== 'ORDER' &&
        tokens[i]!.upper !== 'LIMIT'
      ) {
        alias = tokens[i]!.text;
        i += 1;
      }
      const tblSrc: SelectSourceInfo = {
        table: tblName,
        alias,
        dbName,
        isCte: false,
        isSubquery: false,
        isView: false,
        viewSql: null,
        cols: getTableCols(dbName, tblName),
      };
      if (i < endIdx) {
        authorizeExprRange(
          tokens,
          i,
          endIdx,
          [tblSrc],
          topCtes,
          null,
          true,
          false,
          new Set<string>(),
        );
      }
    }
    return { sql: applySqlReplacements(rawSql, replacements), noop: false };
  }

  if (head.upper === 'CREATE') {
    let i = mainIdx + 1;
    let isTemp = false;
    if (tokens[i]?.upper === 'TEMP' || tokens[i]?.upper === 'TEMPORARY') {
      isTemp = true;
      i += 1;
    }
    if (tokens[i]?.upper === 'UNIQUE') i += 1;
    const kindTok = tokens[i];
    if (!kindTok || kindTok.kind !== 'word') return { sql: rawSql, noop: false };

    if (kindTok.upper === 'VIRTUAL' && tokens[i + 1]?.upper === 'TABLE') {
      i += 2;
      if (
        tokens[i]?.upper === 'IF' &&
        tokens[i + 1]?.upper === 'NOT' &&
        tokens[i + 2]?.upper === 'EXISTS'
      ) {
        i += 3;
      }
      const qn = parseQualifiedName(tokens, i, endIdx);
      if (qn) {
        const dbName = qn.schema ?? (isTemp ? 'temp' : 'main');
        let modName: string | null = null;
        if (tokens[qn.nextIdx]?.upper === 'USING' && isNameToken(tokens[qn.nextIdx + 1])) {
          modName = tokens[qn.nextIdx + 1]!.text;
        }
        const rc = callAuth(SQLITE_CONSTANTS.SQLITE_CREATE_VTABLE, qn.name, modName, dbName, null);
        if (rc === SQLITE_IGNORE) return { sql: rawSql, noop: true };
      }
      return { sql: rawSql, noop: false };
    }

    if (kindTok.upper === 'TABLE' || kindTok.upper === 'VIEW') {
      i += 1;
      if (
        tokens[i]?.upper === 'IF' &&
        tokens[i + 1]?.upper === 'NOT' &&
        tokens[i + 2]?.upper === 'EXISTS'
      ) {
        i += 3;
      }
      const qn = parseQualifiedName(tokens, i, endIdx);
      if (qn) {
        const tempFlag = isTemp || qn.schema?.toLowerCase() === 'temp';
        const dbName = qn.schema ?? (tempFlag ? 'temp' : 'main');
        const master = tempFlag ? 'sqlite_temp_master' : 'sqlite_master';
        if (
          callAuth(SQLITE_CONSTANTS.SQLITE_INSERT, master, null, dbName, null) === SQLITE_IGNORE
        ) {
          return { sql: rawSql, noop: true };
        }
        const code =
          kindTok.upper === 'TABLE'
            ? tempFlag
              ? SQLITE_CONSTANTS.SQLITE_CREATE_TEMP_TABLE
              : SQLITE_CONSTANTS.SQLITE_CREATE_TABLE
            : tempFlag
              ? SQLITE_CONSTANTS.SQLITE_CREATE_TEMP_VIEW
              : SQLITE_CONSTANTS.SQLITE_CREATE_VIEW;
        if (callAuth(code, qn.name, null, dbName, null) === SQLITE_IGNORE) {
          return { sql: rawSql, noop: true };
        }
        if (kindTok.upper === 'TABLE' && tokens[qn.nextIdx]?.upper === 'AS') {
          authorizeQueryTokens(
            tokens,
            qn.nextIdx + 1,
            endIdx,
            topCtes,
            null,
            true,
            new Set<string>(),
          );
        }
      }
      return { sql: applySqlReplacements(rawSql, replacements), noop: false };
    }

    if (kindTok.upper === 'INDEX' || kindTok.upper === 'TRIGGER') {
      i += 1;
      if (
        tokens[i]?.upper === 'IF' &&
        tokens[i + 1]?.upper === 'NOT' &&
        tokens[i + 2]?.upper === 'EXISTS'
      ) {
        i += 3;
      }
      const qn = parseQualifiedName(tokens, i, endIdx);
      if (qn) {
        let onTable: string | null = null;
        for (let j = qn.nextIdx; j < endIdx; j += 1) {
          if (
            tokens[j]!.kind === 'word' &&
            tokens[j]!.upper === 'ON' &&
            isNameToken(tokens[j + 1])
          ) {
            onTable = tokens[j + 1]!.text;
            break;
          }
        }
        const parentObj = onTable ? lookupObject(qn.schema, onTable) : null;
        const tempFlag =
          isTemp || qn.schema?.toLowerCase() === 'temp' || parentObj?.dbName === 'temp';
        const dbName = qn.schema ?? parentObj?.dbName ?? (tempFlag ? 'temp' : 'main');
        const master = tempFlag ? 'sqlite_temp_master' : 'sqlite_master';
        if (
          callAuth(SQLITE_CONSTANTS.SQLITE_INSERT, master, null, dbName, null) === SQLITE_IGNORE
        ) {
          return { sql: rawSql, noop: true };
        }
        const code =
          kindTok.upper === 'INDEX'
            ? tempFlag
              ? SQLITE_CONSTANTS.SQLITE_CREATE_TEMP_INDEX
              : SQLITE_CONSTANTS.SQLITE_CREATE_INDEX
            : tempFlag
              ? SQLITE_CONSTANTS.SQLITE_CREATE_TEMP_TRIGGER
              : SQLITE_CONSTANTS.SQLITE_CREATE_TRIGGER;
        if (callAuth(code, qn.name, onTable, dbName, null) === SQLITE_IGNORE) {
          return { sql: rawSql, noop: true };
        }
      }
      return { sql: rawSql, noop: false };
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'DROP') {
    const kindTok = tokens[mainIdx + 1];
    if (!kindTok || kindTok.kind !== 'word') return { sql: rawSql, noop: false };
    let i = mainIdx + 2;
    if (tokens[i]?.upper === 'IF' && tokens[i + 1]?.upper === 'EXISTS') i += 2;
    const qn = parseQualifiedName(tokens, i, endIdx);
    if (!qn) return { sql: rawSql, noop: false };
    const objType = kindTok.upper.toLowerCase();
    const obj = lookupObject(qn.schema, qn.name, objType);
    const dbName = obj?.dbName ?? qn.schema ?? 'main';
    const tempFlag = dbName.toLowerCase() === 'temp';
    const master = tempFlag ? 'sqlite_temp_master' : 'sqlite_master';
    if (callAuth(SQLITE_CONSTANTS.SQLITE_DELETE, master, null, dbName, null) === SQLITE_IGNORE) {
      return { sql: rawSql, noop: true };
    }
    if (kindTok.upper === 'TABLE') {
      const isVtab =
        obj?.sql !== null &&
        obj?.sql !== undefined &&
        /^\s*create\s+virtual\s+table\b/i.test(obj.sql);
      if (isVtab) {
        const modMatch = /\busing\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(obj.sql!);
        const rc = callAuth(
          SQLITE_CONSTANTS.SQLITE_DROP_VTABLE,
          obj.name,
          modMatch ? modMatch[1]! : null,
          dbName,
          null,
        );
        if (rc === SQLITE_IGNORE) return { sql: rawSql, noop: true };
      } else {
        const code = tempFlag
          ? SQLITE_CONSTANTS.SQLITE_DROP_TEMP_TABLE
          : SQLITE_CONSTANTS.SQLITE_DROP_TABLE;
        if (callAuth(code, obj?.name ?? qn.name, null, dbName, null) === SQLITE_IGNORE) {
          return { sql: rawSql, noop: true };
        }
      }
    } else if (kindTok.upper === 'INDEX') {
      const code = tempFlag
        ? SQLITE_CONSTANTS.SQLITE_DROP_TEMP_INDEX
        : SQLITE_CONSTANTS.SQLITE_DROP_INDEX;
      if (
        callAuth(code, obj?.name ?? qn.name, obj?.tblName ?? null, dbName, null) === SQLITE_IGNORE
      ) {
        return { sql: rawSql, noop: true };
      }
    } else if (kindTok.upper === 'VIEW') {
      const code = tempFlag
        ? SQLITE_CONSTANTS.SQLITE_DROP_TEMP_VIEW
        : SQLITE_CONSTANTS.SQLITE_DROP_VIEW;
      if (callAuth(code, obj?.name ?? qn.name, null, dbName, null) === SQLITE_IGNORE) {
        return { sql: rawSql, noop: true };
      }
    } else if (kindTok.upper === 'TRIGGER') {
      const code = tempFlag
        ? SQLITE_CONSTANTS.SQLITE_DROP_TEMP_TRIGGER
        : SQLITE_CONSTANTS.SQLITE_DROP_TRIGGER;
      if (
        callAuth(code, obj?.name ?? qn.name, obj?.tblName ?? null, dbName, null) === SQLITE_IGNORE
      ) {
        return { sql: rawSql, noop: true };
      }
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'ALTER' && tokens[mainIdx + 1]?.upper === 'TABLE') {
    const qn = parseQualifiedName(tokens, mainIdx + 2, endIdx);
    if (qn) {
      const obj = lookupObject(qn.schema, qn.name, 'table');
      const dbName = obj?.dbName ?? qn.schema ?? 'main';
      if (
        callAuth(SQLITE_CONSTANTS.SQLITE_ALTER_TABLE, dbName, obj?.name ?? qn.name, null, null) ===
        SQLITE_IGNORE
      ) {
        return { sql: rawSql, noop: true };
      }
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'PRAGMA') {
    const qn = parseQualifiedName(tokens, mainIdx + 1, endIdx);
    if (qn) {
      let arg2: string | null = null;
      if (
        qn.nextIdx < endIdx &&
        tokens[qn.nextIdx]!.kind === 'punct' &&
        (tokens[qn.nextIdx]!.text === '=' || tokens[qn.nextIdx]!.text === '(')
      ) {
        const valTok = tokens[qn.nextIdx + 1];
        if (valTok) arg2 = valTok.text;
      }
      if (
        callAuth(SQLITE_CONSTANTS.SQLITE_PRAGMA, qn.name, arg2, qn.schema, null) === SQLITE_IGNORE
      ) {
        return { sql: rawSql, noop: true };
      }
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'BEGIN' || head.upper === 'COMMIT' || head.upper === 'END') {
    const op = head.upper === 'END' ? 'COMMIT' : head.upper;
    if (callAuth(SQLITE_CONSTANTS.SQLITE_TRANSACTION, op, null, null, null) === SQLITE_IGNORE) {
      return { sql: rawSql, noop: true };
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'ROLLBACK') {
    let i = mainIdx + 1;
    if (tokens[i]?.upper === 'TRANSACTION') i += 1;
    if (tokens[i]?.upper === 'TO') {
      i += 1;
      if (tokens[i]?.upper === 'SAVEPOINT') i += 1;
      const spName = isNameToken(tokens[i]) ? tokens[i]!.text : null;
      if (
        callAuth(SQLITE_CONSTANTS.SQLITE_SAVEPOINT, 'ROLLBACK', spName, null, null) ===
        SQLITE_IGNORE
      ) {
        return { sql: rawSql, noop: true };
      }
      return { sql: rawSql, noop: false };
    }
    if (
      callAuth(SQLITE_CONSTANTS.SQLITE_TRANSACTION, 'ROLLBACK', null, null, null) === SQLITE_IGNORE
    ) {
      return { sql: rawSql, noop: true };
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'SAVEPOINT') {
    const spName = isNameToken(tokens[mainIdx + 1]) ? tokens[mainIdx + 1]!.text : null;
    if (
      callAuth(SQLITE_CONSTANTS.SQLITE_SAVEPOINT, 'BEGIN', spName, null, null) === SQLITE_IGNORE
    ) {
      return { sql: rawSql, noop: true };
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'RELEASE') {
    let i = mainIdx + 1;
    if (tokens[i]?.upper === 'SAVEPOINT') i += 1;
    const spName = isNameToken(tokens[i]) ? tokens[i]!.text : null;
    if (
      callAuth(SQLITE_CONSTANTS.SQLITE_SAVEPOINT, 'RELEASE', spName, null, null) === SQLITE_IGNORE
    ) {
      return { sql: rawSql, noop: true };
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'ATTACH') {
    let i = mainIdx + 1;
    if (tokens[i]?.upper === 'DATABASE') i += 1;
    const fileArg = tokens[i]?.kind === 'string' ? tokens[i]!.text : null;
    if (callAuth(SQLITE_CONSTANTS.SQLITE_ATTACH, fileArg, null, null, null) === SQLITE_IGNORE) {
      return { sql: rawSql, noop: true };
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'DETACH') {
    let i = mainIdx + 1;
    if (tokens[i]?.upper === 'DATABASE') i += 1;
    const schemaName = isNameToken(tokens[i]) ? tokens[i]!.text : null;
    if (callAuth(SQLITE_CONSTANTS.SQLITE_DETACH, schemaName, null, null, null) === SQLITE_IGNORE) {
      return { sql: rawSql, noop: true };
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'REINDEX') {
    const qn = parseQualifiedName(tokens, mainIdx + 1, endIdx);
    if (
      callAuth(
        SQLITE_CONSTANTS.SQLITE_REINDEX,
        qn ? qn.name : null,
        null,
        qn ? (qn.schema ?? 'main') : null,
        null,
      ) === SQLITE_IGNORE
    ) {
      return { sql: rawSql, noop: true };
    }
    return { sql: rawSql, noop: false };
  }

  if (head.upper === 'ANALYZE') {
    const qn = parseQualifiedName(tokens, mainIdx + 1, endIdx);
    if (
      callAuth(
        SQLITE_CONSTANTS.SQLITE_ANALYZE,
        qn ? qn.name : null,
        null,
        qn ? (qn.schema ?? 'main') : 'main',
        null,
      ) === SQLITE_IGNORE
    ) {
      return { sql: rawSql, noop: true };
    }
    return { sql: rawSql, noop: false };
  }

  return { sql: rawSql, noop: false };
}

class SqliteWasmRuntime {
  readonly wasm: RawSqliteWasmExports;
  private readonly fs: SqliteFs;
  private readonly cwd: () => string;
  private cachedBuffer: ArrayBufferLike | null = null;
  private heapU8!: Uint8Array;
  private heap32!: Int32Array;
  private heapU32!: Uint32Array;
  private heap64!: BigInt64Array;
  private readonly freeTableSlots: number[] = [];

  constructor(deps: SqliteDeps) {
    this.fs = deps.fs;
    this.cwd = deps.cwd;
    const mod = loadWasmModuleSync(() => fetchWasmBytesSync(SQLITE_WASM_URL), {
      cacheKey: SQLITE_WASM_CACHE_KEY,
    });
    const instance = new WebAssembly.Instance(mod, { a: this.createWasmImports() });
    this.wasm = narrowSqliteWasmExports(instance.exports);
    this.refreshViews();
    this.wasm.initRuntime();
  }

  private refreshViews(): void {
    const buf = this.wasm.memory.buffer;
    if (buf !== this.cachedBuffer) {
      this.cachedBuffer = buf;
      this.heapU8 = new Uint8Array(buf);
      this.heap32 = new Int32Array(buf);
      this.heapU32 = new Uint32Array(buf);
      this.heap64 = new BigInt64Array(buf);
    }
  }

  u8(): Uint8Array {
    this.refreshViews();
    return this.heapU8;
  }

  i32(): Int32Array {
    this.refreshViews();
    return this.heap32;
  }

  u32(): Uint32Array {
    this.refreshViews();
    return this.heapU32;
  }

  i64(): BigInt64Array {
    this.refreshViews();
    return this.heap64;
  }

  readCString(ptr: number): string {
    if (!ptr) return '';
    return readWasmCString(this.wasm.memory, ptr, '');
  }

  writeUtf8Fixed(str: string, outPtr: number, maxBytes: number): number {
    if (maxBytes <= 0) return 0;
    const bytes = utf8Encoder.encode(str);
    const u8 = this.u8();
    const base = outPtr >>> 0;
    const copyLen = Math.min(bytes.byteLength, maxBytes - 1);
    u8.set(bytes.subarray(0, copyLen), base);
    u8[base + copyLen] = 0;
    return copyLen;
  }

  allocCString(str: string): { ptr: number; byteLength: number } {
    const bytes = utf8Encoder.encode(str);
    const ptr = this.wasm.malloc(bytes.byteLength + 1);
    if (!ptr) throw fault('EIO', 'SQLite WebAssembly malloc failed', { kind: 'channel' });
    const u8 = this.u8();
    const base = ptr >>> 0;
    u8.set(bytes, base);
    u8[base + bytes.byteLength] = 0;
    return { ptr, byteLength: bytes.byteLength };
  }

  allocBytes(bytes: Uint8Array): number {
    const len = Math.max(1, bytes.byteLength);
    const ptr = this.wasm.malloc(len);
    if (!ptr) throw fault('EIO', 'SQLite WebAssembly malloc failed', { kind: 'channel' });
    if (bytes.byteLength > 0) {
      this.u8().set(bytes, ptr >>> 0);
    }
    return ptr;
  }

  addFunction(fn: (...args: number[]) => void, sig: 'viii' | 'vi'): number {
    const paramCodes = sig === 'viii' ? [0x7f, 0x7f, 0x7f] : [0x7f];
    const typeSectionPayload = [0x01, 0x60, paramCodes.length, ...paramCodes, 0x00];
    const wrapperBytes = Uint8Array.of(
      0x00,
      0x61,
      0x73,
      0x6d,
      0x01,
      0x00,
      0x00,
      0x00,
      0x01,
      typeSectionPayload.length,
      ...typeSectionPayload,
      0x02,
      0x07,
      0x01,
      0x01,
      0x65,
      0x01,
      0x66,
      0x00,
      0x00,
      0x07,
      0x05,
      0x01,
      0x01,
      0x66,
      0x00,
      0x00,
    );
    const wrapperMod = new WebAssembly.Module(wrapperBytes);
    const wrapperInst = new WebAssembly.Instance(wrapperMod, { e: { f: fn } });
    const exportedFn = wrapperInst.exports.f;
    const slot =
      this.freeTableSlots.length > 0 ? this.freeTableSlots.pop()! : this.wasm.table.grow(1);
    this.wasm.table.set(slot, exportedFn);
    return slot;
  }

  removeFunction(slot: number): void {
    if (slot > 0) {
      this.wasm.table.set(slot, null);
      this.freeTableSlots.push(slot);
    }
  }

  private fileFd(fi: number): number {
    return this.i32()[(fi + 4) >>> 2]!;
  }

  private fileIsLocked(fi: number): boolean {
    return this.i32()[(fi + 8) >>> 2] !== 0;
  }

  private setFileLocked(fi: number, locked: boolean): void {
    this.i32()[(fi + 8) >>> 2] = locked ? 1 : 0;
  }

  private filePath(fi: number): string {
    const pathPtr = this.u32()[(fi + 12) >>> 2]!;
    return this.readCString(pathPtr);
  }

  private unlockFile(fi: number, level: number): number {
    if (level === SQLITE_LOCK_NONE && this.fileIsLocked(fi)) {
      try {
        callFs(this.fs, 'rmdirSync', `${this.filePath(fi)}.lock`);
      } catch (err) {
        if (!record(err) || err.code !== 'ENOENT') return SQLITE_IOERR_UNLOCK;
      }
      this.setFileLocked(fi, false);
    }
    return SQLITE_OK;
  }

  private createWasmImports(): WebAssembly.ModuleImports {
    return {
      // _emscripten_get_now
      a: () => performance.now(),
      // _nodejsSync
      b: (fi: number, _flags: number): number => {
        try {
          callFs(this.fs, 'fsyncSync', this.fileFd(fi));
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_FSYNC;
        }
      },
      // _nodejsTruncate
      c: (fi: number, size: bigint): number => {
        try {
          callFs(this.fs, 'ftruncateSync', this.fileFd(fi), safeOffset(size));
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_TRUNCATE;
        }
      },
      // _nodejsWrite
      d: (fi: number, bufPtr: number, bytes: number, offset: bigint): number => {
        try {
          const fd = this.fileFd(fi);
          let pos = safeOffset(offset);
          let remaining = bytes >>> 0;
          let ptr = bufPtr >>> 0;
          while (remaining > 0) {
            const chunk = Math.min(
              remaining,
              MAX_IO_CHUNK,
              resourceLimits().filesystem.descriptorWriteBytes,
            );
            const sub = this.u8().subarray(ptr, ptr + chunk);
            const written = callFs(this.fs, 'writeSync', fd, sub, 0, chunk, pos);
            if (typeof written !== 'number' || written !== chunk) return SQLITE_IOERR_WRITE;
            ptr += chunk;
            pos += chunk;
            remaining -= chunk;
          }
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_WRITE;
        }
      },
      // _nodejsRead
      e: (fi: number, outPtr: number, bytes: number, offset: bigint): number => {
        try {
          const fd = this.fileFd(fi);
          const pos = safeOffset(offset);
          const totalTarget = bytes >>> 0;
          let totalRead = 0;
          while (totalRead < totalTarget) {
            const chunk = Math.min(
              totalTarget - totalRead,
              MAX_IO_CHUNK,
              resourceLimits().filesystem.descriptorReadBytes,
            );
            const dest = this.u8().subarray(
              (outPtr >>> 0) + totalRead,
              (outPtr >>> 0) + totalRead + chunk,
            );
            const n = callFs(this.fs, 'readSync', fd, dest, 0, chunk, pos + totalRead);
            if (typeof n !== 'number' || n < 0) return SQLITE_IOERR_READ;
            totalRead += n;
            if (n < chunk) break;
          }
          if (totalRead === totalTarget) return SQLITE_OK;
          this.u8().fill(0, (outPtr >>> 0) + totalRead, (outPtr >>> 0) + totalTarget);
          return SQLITE_IOERR_SHORT_READ;
        } catch {
          return SQLITE_IOERR_READ;
        }
      },
      // _nodejsClose
      f: (fi: number): number => {
        this.unlockFile(fi, SQLITE_LOCK_NONE);
        try {
          callFs(this.fs, 'closeSync', this.fileFd(fi));
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_CLOSE;
        }
      },
      // _nodejs_max_path_length
      g: (): number => 4096,
      // _nodejsRandomness
      h: (_vfs: number, bytes: number, outPtr: number): number => {
        const len = bytes >>> 0;
        const view = this.u8().subarray(outPtr >>> 0, (outPtr >>> 0) + len);
        for (let off = 0; off < len; off += MAX_IO_CHUNK) {
          globalThis.crypto.getRandomValues(view.subarray(off, Math.min(off + MAX_IO_CHUNK, len)));
        }
        return len;
      },
      // __setitimer_js
      i: (): number => 0,
      // _emscripten_resize_heap
      j: (requestedSize: number): number => {
        const req = requestedSize >>> 0;
        const maxHeap = 2147483648;
        if (req > maxHeap) return 0;
        const oldSize = this.wasm.memory.buffer.byteLength;
        const overGrown = Math.min(oldSize * 1.2, req + 100663296);
        const aligned = Math.min(maxHeap, Math.ceil(Math.max(req, overGrown) / 65536) * 65536);
        const pages = Math.max(1, ((aligned - oldSize + 65535) / 65536) | 0);
        try {
          this.wasm.memory.grow(pages);
          this.refreshViews();
          return 1;
        } catch {
          return 0;
        }
      },
      // _proc_exit
      k: (code: number): never => {
        throw fault('EIO', `SQLite WebAssembly exited unexpectedly (${code})`, { kind: 'channel' });
      },
      // __emscripten_runtime_keepalive_clear
      l: (): void => {},
      // _nodejsFullPathname
      m: (_vfs: number, relPathPtr: number, sizeFullPath: number, outFullPath: number): number => {
        const rel = this.readCString(relPathPtr);
        const full = path.resolve(this.cwd(), rel);
        const encodedLen = utf8Encoder.encode(full).byteLength;
        if (encodedLen >= sizeFullPath) return SQLITE_CANTOPEN;
        this.writeUtf8Fixed(full, outFullPath, sizeFullPath);
        return SQLITE_OK;
      },
      // __abort_js
      n: (): never => {
        throw fault('EIO', 'SQLite WebAssembly aborted', { kind: 'channel' });
      },
      // __localtime_js
      o: (time: bigint, tmPtr: number): number => {
        const secs = Number(time);
        if (!Number.isFinite(secs)) return 1;
        const date = new Date(secs * 1000);
        if (Number.isNaN(date.getTime())) return 1;
        const i32 = this.i32();
        const base = tmPtr >>> 2;
        i32[base] = date.getSeconds();
        i32[base + 1] = date.getMinutes();
        i32[base + 2] = date.getHours();
        i32[base + 3] = date.getDate();
        i32[base + 4] = date.getMonth();
        i32[base + 5] = date.getFullYear() - 1900;
        i32[base + 6] = date.getDay();
        const table = isLeapYear(date.getFullYear()) ? MONTH_DAYS_LEAP : MONTH_DAYS_REGULAR;
        i32[base + 7] = (table[date.getMonth()] ?? 0) + date.getDate() - 1;
        const winterOffset = new Date(date.getFullYear(), 0, 1).getTimezoneOffset();
        const summerOffset = new Date(date.getFullYear(), 6, 1).getTimezoneOffset();
        const dst =
          summerOffset !== winterOffset &&
          date.getTimezoneOffset() === Math.min(winterOffset, summerOffset)
            ? 1
            : 0;
        i32[base + 8] = dst;
        i32[base + 9] = -(date.getTimezoneOffset() * 60);
        return 0;
      },
      // __tzset_js
      p: (timezone: number, daylight: number, stdName: number, dstName: number): void => {
        const year = new Date().getFullYear();
        const winter = new Date(year, 0, 1).getTimezoneOffset();
        const summer = new Date(year, 6, 1).getTimezoneOffset();
        this.u32()[timezone >>> 2] = Math.max(winter, summer) * 60;
        this.i32()[daylight >>> 2] = winter !== summer ? 1 : 0;
        const fmt = (off: number) => {
          const sign = off >= 0 ? '-' : '+';
          const abs = Math.abs(off);
          return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`;
        };
        const wName = fmt(winter);
        const sName = fmt(summer);
        if (summer < winter) {
          this.writeUtf8Fixed(wName, stdName, 17);
          this.writeUtf8Fixed(sName, dstName, 17);
        } else {
          this.writeUtf8Fixed(wName, dstName, 17);
          this.writeUtf8Fixed(sName, stdName, 17);
        }
      },
      // _emscripten_date_now
      q: (): number => Date.now(),
      // _nodejs_open
      r: (filePathPtr: number, flags: number, mode: number): number => {
        let oflags = 0;
        if (flags & SQLITE_OPEN_EXCLUSIVE) oflags |= fsConst(this.fs, 'O_EXCL', 128);
        if (flags & SQLITE_OPEN_CREATE) oflags |= fsConst(this.fs, 'O_CREAT', 64);
        if (flags & SQLITE_OPEN_READONLY) oflags |= fsConst(this.fs, 'O_RDONLY', 0);
        if (flags & SQLITE_OPEN_READWRITE) oflags |= fsConst(this.fs, 'O_RDWR', 2);
        try {
          const fd = callFs(this.fs, 'openSync', this.readCString(filePathPtr), oflags, mode);
          return typeof fd === 'number' ? fd : -1;
        } catch {
          return -1;
        }
      },
      // _nodejsCheckReservedLock
      s: (fi: number, outResult: number): number => {
        try {
          callFs(this.fs, 'accessSync', `${this.filePath(fi)}.lock`, fsConst(this.fs, 'F_OK', 0));
          this.i32()[outResult >>> 2] = 1;
        } catch {
          this.i32()[outResult >>> 2] = 0;
        }
        return SQLITE_OK;
      },
      // _nodejsUnlock
      t: (fi: number, level: number): number => this.unlockFile(fi, level),
      // _nodejsLock
      u: (fi: number, _level: number): number => {
        if (!this.fileIsLocked(fi)) {
          try {
            callFs(this.fs, 'mkdirSync', `${this.filePath(fi)}.lock`);
          } catch (err) {
            return record(err) && err.code === 'EEXIST' ? SQLITE_BUSY : SQLITE_IOERR_LOCK;
          }
          this.setFileLocked(fi, true);
        }
        return SQLITE_OK;
      },
      // _nodejsFileSize
      v: (fi: number, outSize: number): number => {
        try {
          const st = callFs(this.fs, 'fstatSync', this.fileFd(fi));
          const size = record(st) && typeof st.size === 'number' ? st.size : 0;
          this.i64()[outSize >>> 3] = BigInt(size);
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_FSTAT;
        }
      },
      // _nodejsAccess
      w: (_vfs: number, filePathPtr: number, flags: number, outResult: number): number => {
        let aflags = fsConst(this.fs, 'F_OK', 0);
        if (flags === SQLITE_ACCESS_READWRITE) {
          aflags = fsConst(this.fs, 'R_OK', 4) | fsConst(this.fs, 'W_OK', 2);
        } else if (flags === SQLITE_ACCESS_READ) {
          aflags = fsConst(this.fs, 'R_OK', 4);
        }
        try {
          callFs(this.fs, 'accessSync', this.readCString(filePathPtr), aflags);
          this.i32()[outResult >>> 2] = 1;
        } catch {
          this.i32()[outResult >>> 2] = 0;
        }
        return SQLITE_OK;
      },
      // _nodejsDelete
      x: (_vfs: number, filePathPtr: number, dirSync: number): number => {
        const target = this.readCString(filePathPtr);
        try {
          callFs(this.fs, 'unlinkSync', target);
        } catch (err) {
          if (!record(err) || err.code !== 'ENOENT') return SQLITE_IOERR_DELETE;
        }
        if (dirSync) {
          try {
            callFs(this.fs, 'accessSync', path.dirname(target), fsConst(this.fs, 'F_OK', 0));
          } catch {
            return SQLITE_IOERR_FSYNC;
          }
        }
        return SQLITE_OK;
      },
    };
  }
}

const NO_PENDING_ERROR = Symbol('no-pending-error');
const kInternalStatementConstruct = Symbol('kInternalStatementConstruct');
const kInternalTagStoreConstruct = Symbol('kInternalTagStoreConstruct');
const kInternalSessionConstruct = Symbol('kInternalSessionConstruct');

const IteratorPrototype: object = Object.getPrototypeOf(
  Object.getPrototypeOf([][Symbol.iterator]()),
);

interface StatementIteratorState {
  nextRow: () => { value: unknown; done: boolean };
  finish: () => void;
  done: boolean;
}

const iteratorStates = new WeakMap<object, StatementIteratorState>();

function StatementIteratorConstructor(): void {
  throw sqliteIllegalConstructor();
}

const statementIteratorProto: object = Object.create(IteratorPrototype, {
  constructor: {
    value: StatementIteratorConstructor,
    writable: true,
    enumerable: false,
    configurable: true,
  },
  next: {
    value: function next(this: object): { value: unknown; done: boolean } {
      const st = iteratorStates.get(this);
      if (!st || st.done) return { value: undefined, done: true };
      return st.nextRow();
    },
    writable: true,
    enumerable: true,
    configurable: true,
  },
  return: {
    value: function iterReturn(this: object, value?: unknown): { value: unknown; done: true } {
      const st = iteratorStates.get(this);
      if (st && !st.done) {
        st.done = true;
        st.finish();
      }
      return { value, done: true };
    },
    writable: true,
    enumerable: true,
    configurable: true,
  },
});

function validateDbPath(input: unknown): string {
  let resolved: string;
  if (typeof input === 'string') {
    resolved = input;
  } else if (input instanceof Uint8Array) {
    resolved = utf8Decoder.decode(input);
  } else if (input instanceof URL) {
    resolved = fileURLToPath(input);
  } else {
    throw sqliteTypeError(
      'ERR_INVALID_ARG_TYPE',
      'The "path" argument must be a string, Uint8Array, or URL without null bytes.',
    );
  }
  if (resolved.includes('\0')) {
    throw sqliteTypeError(
      'ERR_INVALID_ARG_TYPE',
      'The "path" argument must be a string, Uint8Array, or URL without null bytes.',
    );
  }
  return resolved;
}

function validateBooleanOption(
  obj: Record<string, unknown>,
  key: string,
  defaultVal: boolean,
): boolean {
  const val = obj[key];
  if (val === undefined) return defaultVal;
  if (typeof val !== 'boolean') {
    throw sqliteTypeError(
      'ERR_INVALID_ARG_TYPE',
      `The "options.${key}" argument must be a boolean.`,
    );
  }
  return val;
}

function validateBoolArg(val: unknown, name: string): boolean {
  if (typeof val !== 'boolean') {
    throw sqliteTypeError('ERR_INVALID_ARG_TYPE', `The "${name}" argument must be a boolean.`);
  }
  return val;
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === 'object' &&
      value !== null &&
      typeof Reflect.get(value, 'then') === 'function') ||
    (typeof value === 'function' && typeof Reflect.get(value, 'then') === 'function')
  );
}

function toOptionRecord(options: unknown): Record<string, unknown> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "options" argument must be an object.');
  }
  const rec: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(options)) rec[k] = v;
  return rec;
}

function narrowSafeSqlInt(big: bigint, readBigInts: boolean): bigint | number {
  if (readBigInts) return big;
  if (big < BigInt(Number.MIN_SAFE_INTEGER) || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw Object.assign(
      new RangeError(`Value is too large to be represented as a JavaScript number: ${big}`),
      { code: 'ERR_OUT_OF_RANGE' },
    );
  }
  return Number(big);
}

interface DatabaseConfigOptions {
  open: boolean;
  readOnly: boolean;
  enableForeignKeyConstraints: boolean;
  enableDoubleQuotedStringLiterals: boolean;
  allowExtension: boolean;
  timeout: number;
  readBigInts: boolean;
  returnArrays: boolean;
  allowBareNamedParameters: boolean;
  allowUnknownNamedParameters: boolean;
  defensive: boolean;
}

function parseDatabaseOptions(options: unknown): DatabaseConfigOptions {
  if (options === undefined) {
    return {
      open: true,
      readOnly: false,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
      timeout: 0,
      readBigInts: false,
      returnArrays: false,
      allowBareNamedParameters: true,
      allowUnknownNamedParameters: false,
      defensive: true,
    };
  }
  const rec = toOptionRecord(options);

  const open = validateBooleanOption(rec, 'open', true);
  const readOnly = validateBooleanOption(rec, 'readOnly', false);
  const enableForeignKeyConstraints = validateBooleanOption(
    rec,
    'enableForeignKeyConstraints',
    true,
  );
  const enableDoubleQuotedStringLiterals = validateBooleanOption(
    rec,
    'enableDoubleQuotedStringLiterals',
    false,
  );
  const allowExtension = validateBooleanOption(rec, 'allowExtension', false);
  let timeout = 0;
  if (rec.timeout !== undefined) {
    if (typeof rec.timeout !== 'number' || !Number.isInteger(rec.timeout)) {
      throw sqliteTypeError(
        'ERR_INVALID_ARG_TYPE',
        'The "options.timeout" argument must be an integer.',
      );
    }
    if (rec.timeout < 0 || rec.timeout > INT32_MAX) {
      throw Object.assign(new RangeError('The value of "options.timeout" is out of range.'), {
        code: 'ERR_OUT_OF_RANGE',
      });
    }
    timeout = rec.timeout;
  }
  const readBigInts = validateBooleanOption(rec, 'readBigInts', false);
  const returnArrays = validateBooleanOption(rec, 'returnArrays', false);
  const allowBareNamedParameters = validateBooleanOption(rec, 'allowBareNamedParameters', true);
  const allowUnknownNamedParameters = validateBooleanOption(
    rec,
    'allowUnknownNamedParameters',
    false,
  );
  const defensive = validateBooleanOption(rec, 'defensive', true);
  return {
    open,
    readOnly,
    enableForeignKeyConstraints,
    enableDoubleQuotedStringLiterals,
    allowExtension,
    timeout,
    readBigInts,
    returnArrays,
    allowBareNamedParameters,
    allowUnknownNamedParameters,
    defensive,
  };
}

export function createSqliteModule(deps: SqliteDeps) {
  let runtime: SqliteWasmRuntime | undefined;

  const getRuntime = (): SqliteWasmRuntime => {
    if (!runtime) {
      runtime = new SqliteWasmRuntime(deps);
    }
    return runtime;
  };

  interface InternalStatementHandle {
    finalizeFromDbClose(): void;
  }

  interface StatementDefaults {
    readBigInts: boolean;
    returnArrays: boolean;
    allowBareNamed: boolean;
    allowUnknownNamed: boolean;
  }

  interface InternalDbContext {
    readonly rt: SqliteWasmRuntime;
    readonly dbPtr: number;
    readonly dqsEnabled: boolean;
    readonly stmtDefaults: StatementDefaults;
    isDefensive(): boolean;
    getAuthorizer(): SqliteAuthorizerFn | null;
    getPolicyEpoch(): number;
    consumePendingError(): unknown;
    throwDbError(rc: number): never;
    registerStatement(stmt: InternalStatementHandle): void;
    unregisterStatement(stmt: InternalStatementHandle): void;
    clearAggregates(): void;
    queryPragmaRows(sql: string): Array<Record<string, unknown>>;
    beforeSessionStatement(): void;
  }

  interface StatementState {
    dbCtx: InternalDbContext | null;
    stmtPtr: number;
    ignoredNoop: boolean;
    preparedEpoch: number;
    handle: InternalStatementHandle | null;
    sourceSQL: string;
    parsedParams: ParsedSqlParameters;
    boundLiterals: Array<string | null>;
    allowBareNamed: boolean;
    allowUnknownNamed: boolean;
    readBigInts: boolean;
    returnArrays: boolean;
    stepping: boolean;
  }

  const stmtStates = new WeakMap<object, StatementState>();

  function getStmtState(self: unknown): StatementState {
    if (typeof self !== 'object' || self === null) {
      throw sqliteTypeError('ERR_INVALID_THIS', 'Value of "this" must be of type StatementSync');
    }
    const st = stmtStates.get(self);
    if (!st) {
      throw sqliteTypeError('ERR_INVALID_THIS', 'Value of "this" must be of type StatementSync');
    }
    if (!st.dbCtx || (st.stmtPtr === 0 && !st.ignoredNoop)) {
      throw sqliteStateError('statement has been finalized');
    }
    return st;
  }

  function finalizeStmtState(st: StatementState, removeFromDb: boolean): void {
    const dbCtx = st.dbCtx;
    if (!dbCtx) return;
    if (st.stmtPtr !== 0) {
      if (st.stepping) {
        st.stepping = false;
        dbCtx.clearAggregates();
      }
      dbCtx.rt.wasm.sqlite3_finalize(st.stmtPtr);
      st.stmtPtr = 0;
    }
    st.ignoredNoop = false;
    if (removeFromDb && st.handle) {
      dbCtx.unregisterStatement(st.handle);
    }
    st.handle = null;
    st.dbCtx = null;
  }

  function resetStmt(st: StatementState): void {
    if (!st.dbCtx || st.stmtPtr === 0) return;
    if (st.stepping) {
      st.stepping = false;
      st.dbCtx.clearAggregates();
    }
    st.dbCtx.rt.wasm.sqlite3_reset(st.stmtPtr);
  }

  function bindParameters(st: StatementState, args: unknown[], allowNamedObject = true): void {
    const dbCtx = st.dbCtx!;
    const { rt } = dbCtx;
    if (st.ignoredNoop) return;
    resetStmt(st);
    rt.wasm.sqlite3_clear_bindings(st.stmtPtr);
    st.boundLiterals = new Array<string | null>(st.parsedParams.maxIndex + 1).fill(null);

    const bindAtIndex = (paramIdx: number, value: unknown): void => {
      let rc: number;
      if (value === null) {
        if (paramIdx <= st.parsedParams.maxIndex) st.boundLiterals[paramIdx] = 'NULL';
        rc = rt.wasm.sqlite3_bind_null(st.stmtPtr, paramIdx);
      } else if (typeof value === 'number') {
        if (paramIdx <= st.parsedParams.maxIndex)
          st.boundLiterals[paramIdx] = formatSqlLiteral(value);
        rc = Number.isNaN(value)
          ? rt.wasm.sqlite3_bind_null(st.stmtPtr, paramIdx)
          : rt.wasm.sqlite3_bind_double(st.stmtPtr, paramIdx, value);
      } else if (typeof value === 'bigint') {
        if (value < INT64_MIN || value > INT64_MAX) {
          throw sqliteTypeError('ERR_INVALID_ARG_VALUE', 'BigInt value is too large to bind.');
        }
        if (paramIdx <= st.parsedParams.maxIndex)
          st.boundLiterals[paramIdx] = formatSqlLiteral(value);
        rc = rt.wasm.sqlite3_bind_int64(st.stmtPtr, paramIdx, value);
      } else if (typeof value === 'string') {
        if (paramIdx <= st.parsedParams.maxIndex)
          st.boundLiterals[paramIdx] = formatSqlLiteral(value);
        const { ptr, byteLength } = rt.allocCString(value);
        try {
          rc = rt.wasm.sqlite3_bind_text(st.stmtPtr, paramIdx, ptr, byteLength, SQLITE_TRANSIENT);
        } finally {
          rt.wasm.free(ptr);
        }
      } else if (ArrayBuffer.isView(value)) {
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        if (paramIdx <= st.parsedParams.maxIndex)
          st.boundLiterals[paramIdx] = formatSqlLiteral(bytes);
        const ptr = rt.allocBytes(bytes);
        try {
          rc =
            bytes.byteLength <= INT32_MAX
              ? rt.wasm.sqlite3_bind_blob(
                  st.stmtPtr,
                  paramIdx,
                  ptr,
                  bytes.byteLength,
                  SQLITE_TRANSIENT,
                )
              : rt.wasm.sqlite3_bind_blob64(
                  st.stmtPtr,
                  paramIdx,
                  ptr,
                  BigInt(bytes.byteLength),
                  SQLITE_TRANSIENT,
                );
        } finally {
          rt.wasm.free(ptr);
        }
      } else {
        throw sqliteTypeError(
          'ERR_INVALID_ARG_TYPE',
          `Provided value cannot be bound to SQLite parameter ${paramIdx}.`,
        );
      }
      if (rc !== SQLITE_OK) {
        dbCtx.throwDbError(rc);
      }
    };

    let anonStart = 0;
    if (
      allowNamedObject &&
      args.length > 0 &&
      typeof args[0] === 'object' &&
      args[0] !== null &&
      !ArrayBuffer.isView(args[0])
    ) {
      anonStart = 1;
      let bareToIndex: Map<string, number> | null = null;
      if (st.allowBareNamed) {
        bareToIndex = new Map<string, number>();
        const bareFirstFull = new Map<string, string>();
        for (let p = 1; p <= st.parsedParams.maxIndex; p += 1) {
          const fullName = st.parsedParams.paramNames[p];
          if (!fullName || fullName.startsWith('?')) continue;
          const bare = fullName.slice(1);
          const existingFull = bareFirstFull.get(bare);
          if (existingFull !== undefined && existingFull !== fullName) {
            throw sqliteStateError(
              `Cannot create bare named parameter '${bare}' because of conflicting names '${existingFull}' and '${fullName}'.`,
            );
          }
          bareFirstFull.set(bare, fullName);
          bareToIndex.set(bare, p);
        }
      }
      for (const [key, val] of Object.entries(args[0])) {
        let idx = st.parsedParams.namedToIndex.get(key);
        if (idx === undefined && bareToIndex !== null) {
          idx = bareToIndex.get(key);
        }
        if (idx === undefined) {
          if (st.allowUnknownNamed) continue;
          throw sqliteStateError(`Unknown named parameter '${key}'`);
        }
        bindAtIndex(idx, val);
      }
    }

    let anonIdx = 1;
    for (let i = anonStart; i < args.length; i += 1) {
      while (anonIdx <= st.parsedParams.maxIndex && st.parsedParams.paramNames[anonIdx] !== null) {
        anonIdx += 1;
      }
      bindAtIndex(anonIdx, args[i]);
      anonIdx += 1;
    }
  }

  function readColumnValue(st: StatementState, col: number): unknown {
    const { rt } = st.dbCtx!;
    const colType = rt.wasm.sqlite3_column_type(st.stmtPtr, col);
    switch (colType) {
      case SQLITE_NULL:
        return null;
      case SQLITE_INTEGER:
        return narrowSafeSqlInt(rt.wasm.sqlite3_column_int64(st.stmtPtr, col), st.readBigInts);
      case SQLITE_FLOAT:
        return rt.wasm.sqlite3_column_double(st.stmtPtr, col);
      case SQLITE_TEXT: {
        const ptr = rt.wasm.sqlite3_column_text(st.stmtPtr, col);
        const byteLen = rt.wasm.sqlite3_column_bytes(st.stmtPtr, col);
        if (!ptr || byteLen <= 0) return '';
        return utf8Decoder.decode(rt.u8().subarray(ptr >>> 0, (ptr >>> 0) + byteLen));
      }
      case SQLITE_BLOB: {
        const ptr = rt.wasm.sqlite3_column_blob(st.stmtPtr, col);
        const byteLen = rt.wasm.sqlite3_column_bytes(st.stmtPtr, col);
        if (!ptr || byteLen <= 0) return new Uint8Array(0);
        return rt.u8().slice(ptr >>> 0, (ptr >>> 0) + byteLen);
      }
      default:
        return null;
    }
  }

  function readCurrentRow(st: StatementState, colNames: string[]): unknown {
    if (st.returnArrays) {
      const arr = new Array<unknown>(colNames.length);
      for (let i = 0; i < colNames.length; i += 1) {
        arr[i] = readColumnValue(st, i);
      }
      return arr;
    }
    const row: Record<string, unknown> = Object.create(null);
    for (let i = 0; i < colNames.length; i += 1) {
      row[colNames[i]!] = readColumnValue(st, i);
    }
    return row;
  }

  function stepChecked(st: StatementState): number {
    const dbCtx = st.dbCtx!;
    st.stepping = true;
    const rc = dbCtx.rt.wasm.sqlite3_step(st.stmtPtr);
    const pending = dbCtx.consumePendingError();
    if (pending !== NO_PENDING_ERROR) {
      st.stepping = false;
      dbCtx.clearAggregates();
      dbCtx.rt.wasm.sqlite3_reset(st.stmtPtr);
      throw pending;
    }
    if (rc !== SQLITE_ROW && rc !== SQLITE_DONE) {
      st.stepping = false;
      dbCtx.clearAggregates();
      dbCtx.rt.wasm.sqlite3_reset(st.stmtPtr);
      dbCtx.throwDbError(rc);
    }
    if (rc === SQLITE_DONE) {
      st.stepping = false;
    }
    return rc;
  }

  function StatementSync(
    this: object,
    token?: symbol,
    dbCtx?: InternalDbContext | null,
    stmtPtr?: number,
    sourceSQL?: string,
    ignoredNoop?: boolean,
  ): void {
    if (token !== kInternalStatementConstruct) {
      throw sqliteIllegalConstructor();
    }
    const sqlText = sourceSQL ?? '';
    const parsedParams = parseSqlParameters(sqlText);
    const defaults = dbCtx?.stmtDefaults;
    const isNoop = Boolean(ignoredNoop);
    const activeCtx = stmtPtr || isNoop ? (dbCtx ?? null) : null;
    const state: StatementState = {
      dbCtx: activeCtx,
      stmtPtr: stmtPtr ?? 0,
      ignoredNoop: isNoop,
      preparedEpoch: activeCtx ? activeCtx.getPolicyEpoch() : 0,
      handle: null,
      sourceSQL: sqlText,
      parsedParams,
      boundLiterals: new Array<string | null>(parsedParams.maxIndex + 1).fill(null),
      allowBareNamed: defaults?.allowBareNamed ?? true,
      allowUnknownNamed: defaults?.allowUnknownNamed ?? false,
      readBigInts: defaults?.readBigInts ?? false,
      returnArrays: defaults?.returnArrays ?? false,
      stepping: false,
    };
    stmtStates.set(this, state);

    if (state.dbCtx && (state.stmtPtr !== 0 || state.ignoredNoop)) {
      const handle: InternalStatementHandle = {
        finalizeFromDbClose: () => {
          finalizeStmtState(state, false);
        },
      };
      state.handle = handle;
      state.dbCtx.registerStatement(handle);
    }

    Object.defineProperties(this, {
      sourceSQL: {
        enumerable: true,
        configurable: true,
        get: () => getStmtState(this).sourceSQL,
      },
      expandedSQL: {
        enumerable: true,
        configurable: true,
        get: () => {
          const st = getStmtState(this);
          const { occurrences } = st.parsedParams;
          if (occurrences.length === 0) return st.sourceSQL;
          let out = '';
          let cursor = 0;
          for (const occ of occurrences) {
            out += st.sourceSQL.slice(cursor, occ.start);
            out += st.boundLiterals[occ.index] ?? 'NULL';
            cursor = occ.end;
          }
          out += st.sourceSQL.slice(cursor);
          return out;
        },
      },
    });
  }

  function ensureStatementPolicyCurrent(st: StatementState): void {
    const dbCtx = st.dbCtx!;
    const currentEpoch = dbCtx.getPolicyEpoch();
    if (st.preparedEpoch === currentEpoch) return;
    // Re-prepare before mutating `st` so a denied re-authorization leaves the
    // handle usable if policy is later relaxed (matching SQLite's expire/reprepare).
    const next = prepareSingleStatementWithDqs(dbCtx, st.sourceSQL);
    if (st.stmtPtr !== 0) {
      if (st.stepping) {
        st.stepping = false;
        dbCtx.clearAggregates();
      }
      dbCtx.rt.wasm.sqlite3_finalize(st.stmtPtr);
    }
    st.stmtPtr = next.stmtPtr;
    st.ignoredNoop = next.ignoredNoop;
    st.preparedEpoch = currentEpoch;
  }

  function executeStmtRun(
    st: StatementState,
    params: unknown[],
    allowNamedObject: boolean,
  ): { lastInsertRowid: number | bigint; changes: number | bigint } {
    ensureStatementPolicyCurrent(st);
    const dbCtx = st.dbCtx!;
    if (!st.ignoredNoop) {
      dbCtx.beforeSessionStatement();
      bindParameters(st, params, allowNamedObject);
      try {
        stepChecked(st);
      } finally {
        resetStmt(st);
      }
    }
    const rawRowid = dbCtx.rt.wasm.sqlite3_last_insert_rowid(dbCtx.dbPtr);
    const rawChanges = dbCtx.rt.wasm.sqlite3_changes(dbCtx.dbPtr);
    if (st.readBigInts) {
      return {
        changes: BigInt(rawChanges),
        lastInsertRowid: rawRowid,
      };
    }
    return {
      changes: rawChanges,
      lastInsertRowid: Number(rawRowid),
    };
  }

  function executeStmtGet(
    st: StatementState,
    params: unknown[],
    allowNamedObject: boolean,
  ): unknown {
    ensureStatementPolicyCurrent(st);
    if (st.ignoredNoop) return undefined;
    st.dbCtx!.beforeSessionStatement();
    const { rt } = st.dbCtx!;
    bindParameters(st, params, allowNamedObject);
    try {
      const rc = stepChecked(st);
      if (rc !== SQLITE_ROW) return undefined;
      const count = rt.wasm.sqlite3_column_count(st.stmtPtr);
      const colNames = new Array<string>(count);
      for (let i = 0; i < count; i += 1) {
        colNames[i] = rt.readCString(rt.wasm.sqlite3_column_name(st.stmtPtr, i));
      }
      return readCurrentRow(st, colNames);
    } finally {
      resetStmt(st);
    }
  }

  function executeStmtAll(
    st: StatementState,
    params: unknown[],
    allowNamedObject: boolean,
  ): unknown[] {
    ensureStatementPolicyCurrent(st);
    if (st.ignoredNoop) return [];
    st.dbCtx!.beforeSessionStatement();
    const { rt } = st.dbCtx!;
    bindParameters(st, params, allowNamedObject);
    const count = rt.wasm.sqlite3_column_count(st.stmtPtr);
    const colNames = new Array<string>(count);
    for (let i = 0; i < count; i += 1) {
      colNames[i] = rt.readCString(rt.wasm.sqlite3_column_name(st.stmtPtr, i));
    }
    const rows: unknown[] = [];
    try {
      while (stepChecked(st) === SQLITE_ROW) {
        rows.push(readCurrentRow(st, colNames));
      }
      return rows;
    } finally {
      resetStmt(st);
    }
  }

  function executeStmtIterate(
    st: StatementState,
    params: unknown[],
    allowNamedObject: boolean,
  ): object {
    ensureStatementPolicyCurrent(st);
    const iter: object = Object.create(statementIteratorProto);
    if (st.ignoredNoop) {
      iteratorStates.set(iter, {
        done: true,
        finish: () => {},
        nextRow: () => ({ value: undefined, done: true }),
      });
      return iter;
    }
    st.dbCtx!.beforeSessionStatement();
    const { rt } = st.dbCtx!;
    bindParameters(st, params, allowNamedObject);
    const count = rt.wasm.sqlite3_column_count(st.stmtPtr);
    const colNames = new Array<string>(count);
    for (let i = 0; i < count; i += 1) {
      colNames[i] = rt.readCString(rt.wasm.sqlite3_column_name(st.stmtPtr, i));
    }
    const iterState: StatementIteratorState = {
      done: false,
      finish: () => {
        resetStmt(st);
      },
      nextRow: () => {
        if (!st.dbCtx || st.stmtPtr === 0) {
          iterState.done = true;
          throw sqliteStateError('statement has been finalized');
        }
        try {
          const rc = stepChecked(st);
          if (rc === SQLITE_ROW) {
            return { value: readCurrentRow(st, colNames), done: false };
          }
          iterState.done = true;
          resetStmt(st);
          return { value: undefined, done: true };
        } catch (err) {
          iterState.done = true;
          resetStmt(st);
          throw err;
        }
      },
    };
    iteratorStates.set(iter, iterState);
    return iter;
  }

  function disposeStatement(this: unknown): void {
    if (typeof this !== 'object' || this === null) {
      throw sqliteTypeError('ERR_INVALID_THIS', 'Value of "this" must be of type StatementSync');
    }
    const st = stmtStates.get(this);
    if (!st) {
      throw sqliteTypeError('ERR_INVALID_THIS', 'Value of "this" must be of type StatementSync');
    }
    if (st.dbCtx && (st.stmtPtr !== 0 || st.ignoredNoop)) {
      finalizeStmtState(st, true);
    }
  }

  Object.defineProperties(StatementSync.prototype, {
    run: {
      value: function run(this: unknown, ...anonymousParameters: unknown[]) {
        return executeStmtRun(getStmtState(this), anonymousParameters, true);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    get: {
      value: function get(this: unknown, ...anonymousParameters: unknown[]) {
        return executeStmtGet(getStmtState(this), anonymousParameters, true);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    all: {
      value: function all(this: unknown, ...anonymousParameters: unknown[]) {
        return executeStmtAll(getStmtState(this), anonymousParameters, true);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    iterate: {
      value: function iterate(this: unknown, ...anonymousParameters: unknown[]) {
        return executeStmtIterate(getStmtState(this), anonymousParameters, true);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    columns: {
      value: function columns(this: unknown) {
        const st = getStmtState(this);
        ensureStatementPolicyCurrent(st);
        if (st.ignoredNoop) return [];
        const dbCtx = st.dbCtx!;
        const { rt } = dbCtx;
        const count = rt.wasm.sqlite3_column_count(st.stmtPtr);
        const dbSchemas = dbCtx
          .queryPragmaRows('PRAGMA database_list')
          .map((r) => (typeof r.name === 'string' ? r.name : 'main'));

        const tableMetaCache = new Map<string, TableMetaEntry | null>();

        const lookupTable = (tblName: string): TableMetaEntry | null => {
          const cached = tableMetaCache.get(tblName);
          if (cached !== undefined) return cached;
          const escapedTbl = tblName.replaceAll('"', '""');
          for (const schema of dbSchemas) {
            const escapedSchema = schema.replaceAll('"', '""');
            const infoRows = dbCtx.queryPragmaRows(
              `PRAGMA "${escapedSchema}".table_info("${escapedTbl}")`,
            );
            if (infoRows.length > 0) {
              const byLower = new Map<string, TableColumnInfo>();
              const ordered: TableColumnInfo[] = [];
              for (const r of infoRows) {
                const colNameStr = typeof r.name === 'string' ? r.name : '';
                const rawType = typeof r.type === 'string' ? r.type : '';
                const info: TableColumnInfo = {
                  realName: colNameStr,
                  declType: rawType.length > 0 ? rawType : null,
                };
                byLower.set(colNameStr.toLowerCase(), info);
                ordered.push(info);
              }
              const entry: TableMetaEntry = { schema, byLower, ordered };
              tableMetaCache.set(tblName, entry);
              return entry;
            }
          }
          tableMetaCache.set(tblName, null);
          return null;
        };

        const expandedProj = resolveOriginColumnsForQuery(st.sourceSQL, lookupTable);

        const out = new Array<Record<string, string | null>>(count);
        for (let i = 0; i < count; i += 1) {
          const name = rt.readCString(rt.wasm.sqlite3_column_name(st.stmtPtr, i));
          const tblPtr = rt.wasm.sqlite3_column_table_name(st.stmtPtr, i);
          const tblName = tblPtr ? rt.readCString(tblPtr) : '';
          const meta: Record<string, string | null> = Object.create(null);
          if (!tblName) {
            meta.column = null;
            meta.database = null;
            meta.name = name;
            meta.table = null;
            meta.type = null;
          } else {
            const tblInfo = lookupTable(tblName);
            const candidate = expandedProj?.[i]?.originCol ?? name;
            const colInfo =
              tblInfo?.byLower.get(candidate.toLowerCase()) ??
              tblInfo?.byLower.get(name.toLowerCase()) ??
              null;
            meta.column = colInfo ? colInfo.realName : candidate;
            meta.database = tblInfo ? tblInfo.schema : 'main';
            meta.name = name;
            meta.table = tblName;
            meta.type = colInfo ? colInfo.declType : null;
          }
          out[i] = meta;
        }
        return out;
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    setAllowBareNamedParameters: {
      value: function setAllowBareNamedParameters(this: unknown, enabled: unknown): void {
        const st = getStmtState(this);
        st.allowBareNamed = validateBoolArg(enabled, 'allowBareNamedParameters');
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    setAllowUnknownNamedParameters: {
      value: function setAllowUnknownNamedParameters(this: unknown, enabled: unknown): void {
        const st = getStmtState(this);
        st.allowUnknownNamed = validateBoolArg(enabled, 'allowUnknownNamedParameters');
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    setReadBigInts: {
      value: function setReadBigInts(this: unknown, enabled: unknown): void {
        const st = getStmtState(this);
        st.readBigInts = validateBoolArg(enabled, 'readBigInts');
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    setReturnArrays: {
      value: function setReturnArrays(this: unknown, enabled: unknown): void {
        const st = getStmtState(this);
        st.returnArrays = validateBoolArg(enabled, 'returnArrays');
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    close: {
      value: function close(this: unknown): void {
        const st = getStmtState(this);
        finalizeStmtState(st, true);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
  });

  if (typeof Symbol.dispose === 'symbol') {
    Object.defineProperty(StatementSync.prototype, Symbol.dispose, {
      value: disposeStatement,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  interface TagStoreState {
    db: object;
    dbState: DatabaseState;
    capacity: number;
    cache: Map<string, object>;
  }

  const tagStoreStates = new WeakMap<object, TagStoreState>();

  function getTagStoreState(self: unknown): TagStoreState {
    if (typeof self !== 'object' || self === null) {
      throw new TypeError('Illegal invocation');
    }
    const st = tagStoreStates.get(self);
    if (!st) {
      throw new TypeError('Illegal invocation');
    }
    return st;
  }

  function buildTaggedTemplateSql(strings: unknown, values: unknown[]): string {
    if (!Array.isArray(strings)) {
      throw sqliteTypeError(
        'ERR_INVALID_ARG_TYPE',
        'First argument must be an array of strings (template literal).',
      );
    }
    if (strings.length === 0) {
      throw sqliteTypeError('ERR_INVALID_ARG_VALUE', 'The SQL query contains no statements.');
    }
    for (let i = 0; i < strings.length; i += 1) {
      if (typeof strings[i] !== 'string') {
        throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'Template literal parts must be strings.');
      }
    }
    if (values.length > strings.length) {
      throw sqliteTypeError(
        'ERR_INVALID_ARG_VALUE',
        'SQLite parameters must be bound using template literal placeholders.',
      );
    }
    let sql = '';
    for (let i = 0; i < strings.length; i += 1) {
      sql += strings[i] as string;
      if (i < values.length) {
        sql += '?';
      }
    }
    return sql;
  }

  function getOrPrepareTaggedStmt(store: TagStoreState, sql: string): StatementState {
    if (store.dbState.dbPtr === 0 || !store.dbState.ctx) {
      throw sqliteStateError('database is not open');
    }
    const existing = store.cache.get(sql);
    if (existing) {
      store.cache.delete(sql);
      store.cache.set(sql, existing);
      const existingState = stmtStates.get(existing);
      if (
        existingState &&
        existingState.dbCtx === store.dbState.ctx &&
        (existingState.stmtPtr !== 0 || existingState.ignoredNoop)
      ) {
        return existingState;
      }
      store.cache.delete(sql);
    }
    const dbCtx = store.dbState.ctx;
    const { stmtPtr, sourceSQL, ignoredNoop } = prepareSingleStatementWithDqs(dbCtx, sql);
    if (stmtPtr === 0 && !ignoredNoop) {
      throw sqliteTypeError('ERR_INVALID_ARG_VALUE', 'The SQL query contains no statements.');
    }
    const stmtObj: object = Reflect.construct(StatementSync, [
      kInternalStatementConstruct,
      dbCtx,
      stmtPtr,
      sourceSQL,
      ignoredNoop,
    ]);
    if (store.cache.size >= store.capacity) {
      const oldestKey = store.cache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestObj = store.cache.get(oldestKey);
        store.cache.delete(oldestKey);
        if (oldestObj) {
          const oldestState = stmtStates.get(oldestObj);
          if (oldestState) finalizeStmtState(oldestState, true);
        }
      }
    }
    store.cache.set(sql, stmtObj);
    return stmtStates.get(stmtObj)!;
  }

  function SQLTagStore(
    this: object,
    token?: symbol,
    db?: object,
    dbState?: DatabaseState,
    capacity?: number,
  ): void {
    if (token !== kInternalTagStoreConstruct || !db || !dbState || capacity === undefined) {
      throw sqliteIllegalConstructor();
    }
    tagStoreStates.set(this, {
      db,
      dbState,
      capacity,
      cache: new Map<string, object>(),
    });
    Object.defineProperties(this, {
      capacity: {
        enumerable: true,
        configurable: false,
        get: function capacityGetter(this: unknown): number {
          return getTagStoreState(this).capacity;
        },
      },
      db: {
        enumerable: true,
        configurable: false,
        get: function dbGetter(this: unknown): object {
          return getTagStoreState(this).db;
        },
      },
      size: {
        enumerable: true,
        configurable: false,
        get: function sizeGetter(this: unknown): number {
          return getTagStoreState(this).cache.size;
        },
      },
    });
  }

  Object.defineProperties(SQLTagStore.prototype, {
    get: {
      value: function get(this: unknown, strings: unknown, ...values: unknown[]) {
        const store = getTagStoreState(this);
        const sql = buildTaggedTemplateSql(strings, values);
        const st = getOrPrepareTaggedStmt(store, sql);
        return executeStmtGet(st, values, false);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    all: {
      value: function all(this: unknown, strings: unknown, ...values: unknown[]) {
        const store = getTagStoreState(this);
        const sql = buildTaggedTemplateSql(strings, values);
        const st = getOrPrepareTaggedStmt(store, sql);
        return executeStmtAll(st, values, false);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    iterate: {
      value: function iterate(this: unknown, strings: unknown, ...values: unknown[]) {
        const store = getTagStoreState(this);
        const sql = buildTaggedTemplateSql(strings, values);
        const st = getOrPrepareTaggedStmt(store, sql);
        return executeStmtIterate(st, values, false);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    run: {
      value: function run(this: unknown, strings: unknown, ...values: unknown[]) {
        const store = getTagStoreState(this);
        const sql = buildTaggedTemplateSql(strings, values);
        const st = getOrPrepareTaggedStmt(store, sql);
        return executeStmtRun(st, values, false);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    clear: {
      value: function clear(this: unknown): void {
        const store = getTagStoreState(this);
        for (const stmtObj of store.cache.values()) {
          const st = stmtStates.get(stmtObj);
          if (st) finalizeStmtState(st, true);
        }
        store.cache.clear();
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
  });

  const sessionHandles = new WeakMap<object, SessionHandle>();

  function getSessionHandle(self: unknown): SessionHandle {
    if (typeof self !== 'object' || self === null) {
      throw new TypeError('Illegal invocation');
    }
    const handle = sessionHandles.get(self);
    if (!handle) {
      throw new TypeError('Illegal invocation');
    }
    return handle;
  }

  function Session(this: object, ...args: unknown[]): void {
    const token = args[0];
    const handle = args[1] as SessionHandle | undefined;
    if (token !== kInternalSessionConstruct || !handle) {
      throw sqliteIllegalConstructor();
    }
    sessionHandles.set(this, handle);
  }
  Object.defineProperty(Session, 'name', { value: 'Session', configurable: true });

  function disposeSession(this: unknown): void {
    getSessionHandle(this).dispose();
  }

  Object.defineProperties(Session.prototype, {
    changeset: {
      value: function changeset(this: unknown): Uint8Array {
        return getSessionHandle(this).changeset();
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    patchset: {
      value: function patchset(this: unknown): Uint8Array {
        return getSessionHandle(this).patchset();
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    close: {
      value: function close(this: unknown): void {
        getSessionHandle(this).close();
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
  });

  if (typeof Symbol.dispose === 'symbol') {
    Object.defineProperty(Session.prototype, Symbol.dispose, {
      value: disposeSession,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  interface RegisteredUdfEntry {
    slots: number[];
    accumulators?: Map<number, unknown>;
  }

  interface DatabaseState {
    locationPath: string;
    config: DatabaseConfigOptions;
    defensive: boolean;
    authorizer: SqliteAuthorizerFn | null;
    policyEpoch: number;
    dbPtr: number;
    pendingError: unknown;
    statements: Set<InternalStatementHandle>;
    functionsByKey: Map<string, RegisteredUdfEntry>;
    aggregateMaps: Set<Map<number, unknown>>;
    sessionMgr: SqliteSessionManager | null;
    ctx: InternalDbContext | null;
  }

  const dbStates = new WeakMap<object, DatabaseState>();

  function getDbState(self: unknown): DatabaseState {
    if (typeof self !== 'object' || self === null) {
      throw sqliteTypeError('ERR_INVALID_THIS', 'Value of "this" must be of type DatabaseSync');
    }
    const st = dbStates.get(self);
    if (!st) {
      throw sqliteTypeError('ERR_INVALID_THIS', 'Value of "this" must be of type DatabaseSync');
    }
    return st;
  }

  function requireOpenDb(self: unknown): DatabaseState {
    const st = getDbState(self);
    if (st.dbPtr === 0 || !st.ctx) {
      throw sqliteStateError('database is not open');
    }
    return st;
  }

  function prepareSingleStatementWithDqs(
    dbCtx: InternalDbContext,
    rawSql: string,
  ): { stmtPtr: number; sourceSQL: string; ignoredNoop: boolean } {
    const { rt, dbPtr, dqsEnabled } = dbCtx;
    const authorizer = dbCtx.getAuthorizer();
    const defensive = dbCtx.isDefensive();

    let effectiveSql = rawSql;
    let originalSourceOverride: string | null = null;
    if (authorizer !== null || defensive) {
      const parts = splitSqlStatements(rawSql);
      let prefix = '';
      let firstPart = '';
      let toks: SqlToken[] = [];
      for (const part of parts) {
        const candidateToks = tokenizeSql(part);
        const isStmt =
          candidateToks.length > 0 &&
          !(
            candidateToks.length === 1 &&
            candidateToks[0]!.kind === 'punct' &&
            candidateToks[0]!.text === ';'
          );
        if (isStmt) {
          firstPart = part;
          toks = candidateToks;
          break;
        }
        prefix += part;
      }
      if (firstPart.length === 0) {
        return { stmtPtr: 0, sourceSQL: '', ignoredNoop: false };
      }
      const fullSource = `${prefix}${firstPart}`;
      if (authorizer !== null) {
        const authRes = authorizeSqlStatement(dbCtx, firstPart, toks, authorizer);
        if (authRes.noop) {
          return { stmtPtr: 0, sourceSQL: fullSource, ignoredNoop: true };
        }
        if (authRes.sql !== firstPart) {
          effectiveSql = authRes.sql;
          originalSourceOverride = fullSource;
        }
      }
      if (defensive) {
        const defRes = checkDefensiveStatement(dbCtx, toks);
        if (defRes.noop) {
          return { stmtPtr: 0, sourceSQL: fullSource, ignoredNoop: true };
        }
      }
      if (prefix.length > 0 && originalSourceOverride === null) {
        effectiveSql = firstPart;
        originalSourceOverride = fullSource;
      }
    }

    const tryPrepareOnce = (
      candidateSql: string,
    ): {
      rc: number;
      stmtPtr: number;
      consumedBytes: number;
      byteLength: number;
      sqlPtr: number;
    } => {
      const { ptr: sqlPtr, byteLength } = rt.allocCString(candidateSql);
      const stmtOut = rt.wasm.malloc(4);
      const tailOut = rt.wasm.malloc(4);
      if (!stmtOut || !tailOut) {
        if (stmtOut) rt.wasm.free(stmtOut);
        if (tailOut) rt.wasm.free(tailOut);
        rt.wasm.free(sqlPtr);
        throw fault('EIO', 'SQLite WebAssembly malloc failed', { kind: 'channel' });
      }
      try {
        const rc = rt.wasm.sqlite3_prepare_v2(dbPtr, sqlPtr, byteLength, stmtOut, tailOut);
        const stmtPtr = rt.u32()[stmtOut >>> 2]!;
        if (rc !== SQLITE_OK) {
          if (stmtPtr) rt.wasm.sqlite3_finalize(stmtPtr);
          rt.wasm.free(sqlPtr);
          return { rc, stmtPtr: 0, consumedBytes: 0, byteLength: 0, sqlPtr: 0 };
        }
        const tailPtr = rt.u32()[tailOut >>> 2]!;
        const consumedBytes =
          stmtPtr !== 0 ? Math.max(0, Math.min(byteLength, (tailPtr >>> 0) - (sqlPtr >>> 0))) : 0;
        return { rc, stmtPtr, consumedBytes, byteLength, sqlPtr };
      } finally {
        rt.wasm.free(tailOut);
        rt.wasm.free(stmtOut);
      }
    };

    const firstAttempt = tryPrepareOnce(effectiveSql);
    if (firstAttempt.rc === SQLITE_OK) {
      try {
        const sourceSQL =
          firstAttempt.stmtPtr !== 0
            ? (originalSourceOverride ??
              utf8Decoder.decode(
                rt
                  .u8()
                  .subarray(
                    firstAttempt.sqlPtr >>> 0,
                    (firstAttempt.sqlPtr >>> 0) + firstAttempt.consumedBytes,
                  ),
              ))
            : '';
        return { stmtPtr: firstAttempt.stmtPtr, sourceSQL, ignoredNoop: false };
      } finally {
        if (firstAttempt.sqlPtr) rt.wasm.free(firstAttempt.sqlPtr);
      }
    }

    if (!dqsEnabled) {
      dbCtx.throwDbError(firstAttempt.rc);
    }

    const parts = splitSqlStatements(effectiveSql);
    const originalFirstStmt = originalSourceOverride ?? parts[0] ?? rawSql;
    let currentSql = parts[0] ?? effectiveSql;
    let lastRc = firstAttempt.rc;

    for (let iter = 0; iter < 64; iter += 1) {
      const errmsg = rt.readCString(rt.wasm.sqlite3_errmsg(dbPtr));
      const m = DQS_MISSING_COLUMN_RE.exec(errmsg);
      if (!m) {
        dbCtx.throwDbError(lastRc);
      }
      const rewritten = rewriteOneDqsIdentifier(currentSql, m[1]!);
      if (rewritten === null || rewritten === currentSql) {
        dbCtx.throwDbError(lastRc);
      }
      currentSql = rewritten;
      const attempt = tryPrepareOnce(currentSql);
      if (attempt.rc === SQLITE_OK) {
        if (attempt.sqlPtr) rt.wasm.free(attempt.sqlPtr);
        return {
          stmtPtr: attempt.stmtPtr,
          sourceSQL: attempt.stmtPtr !== 0 ? originalFirstStmt : '',
          ignoredNoop: false,
        };
      }
      lastRc = attempt.rc;
    }

    dbCtx.throwDbError(lastRc);
  }

  function registerDbFunctionSlots(
    st: DatabaseState,
    name: string,
    nArg: number,
    eTextRep: number,
    scalarSlot: number,
    stepSlot: number,
    finalSlot: number,
    accumulators?: Map<number, unknown>,
  ): void {
    const dbCtx = st.ctx!;
    const { rt } = dbCtx;
    const newSlots = scalarSlot !== 0 ? [scalarSlot] : [stepSlot, finalSlot];
    let namePtr = 0;
    try {
      namePtr = rt.allocCString(name).ptr;
      const rc = rt.wasm.sqlite3_create_function_v2(
        st.dbPtr,
        namePtr,
        nArg,
        eTextRep,
        0,
        scalarSlot,
        stepSlot,
        finalSlot,
        0,
      );
      if (rc !== SQLITE_OK) {
        dbCtx.throwDbError(rc);
      }
    } catch (err) {
      for (const s of newSlots) rt.removeFunction(s);
      throw err;
    } finally {
      if (namePtr) rt.wasm.free(namePtr);
    }

    const key = `${name.toLowerCase()}:${nArg}`;
    const prev = st.functionsByKey.get(key);
    if (prev) {
      for (const s of prev.slots) rt.removeFunction(s);
      if (prev.accumulators) {
        prev.accumulators.clear();
        st.aggregateMaps.delete(prev.accumulators);
      }
    }
    if (accumulators) {
      st.aggregateMaps.add(accumulators);
    }
    st.functionsByKey.set(key, { slots: newSlots, accumulators });
  }

  function openDatabaseState(st: DatabaseState): void {
    if (st.dbPtr !== 0) {
      throw sqliteStateError('database is already open');
    }
    const rt = getRuntime();
    let flags = SQLITE_OPEN_URI;
    if (st.config.readOnly) {
      flags |= SQLITE_OPEN_READONLY;
    } else {
      flags |= SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    }
    const { ptr: namePtr } = rt.allocCString(st.locationPath);
    const dbOutPtr = rt.wasm.malloc(4);
    if (!dbOutPtr) {
      rt.wasm.free(namePtr);
      throw fault('EIO', 'SQLite WebAssembly malloc failed', { kind: 'channel' });
    }
    let dbPtr = 0;
    try {
      const rc = rt.wasm.sqlite3_open_v2(namePtr, dbOutPtr, flags, 0);
      dbPtr = rt.u32()[dbOutPtr >>> 2]!;
      if (rc !== SQLITE_OK) {
        const msg = dbPtr
          ? rt.readCString(rt.wasm.sqlite3_errmsg(dbPtr))
          : 'unable to open database file';
        if (dbPtr) rt.wasm.sqlite3_close_v2(dbPtr);
        throw sqliteErrorFromCode(rc, msg);
      }
    } finally {
      rt.wasm.free(namePtr);
      rt.wasm.free(dbOutPtr);
    }

    st.dbPtr = dbPtr;
    st.defensive = st.config.defensive;
    st.authorizer = null;
    st.policyEpoch += 1;
    st.pendingError = NO_PENDING_ERROR;

    const execInternal = (pragmaSql: string): void => {
      const { ptr } = rt.allocCString(pragmaSql);
      try {
        rt.wasm.sqlite3_exec(dbPtr, ptr, 0, 0, 0);
      } finally {
        rt.wasm.free(ptr);
      }
    };

    if (st.config.timeout > 0) {
      execInternal(`PRAGMA busy_timeout = ${st.config.timeout};`);
    }
    execInternal(`PRAGMA foreign_keys = ${st.config.enableForeignKeyConstraints ? 'ON' : 'OFF'};`);

    st.ctx = {
      rt,
      dbPtr,
      dqsEnabled: st.config.enableDoubleQuotedStringLiterals,
      stmtDefaults: {
        readBigInts: st.config.readBigInts,
        returnArrays: st.config.returnArrays,
        allowBareNamed: st.config.allowBareNamedParameters,
        allowUnknownNamed: st.config.allowUnknownNamedParameters,
      },
      isDefensive: () => st.defensive,
      getAuthorizer: () => st.authorizer,
      getPolicyEpoch: () => st.policyEpoch,
      consumePendingError: () => {
        const err = st.pendingError;
        st.pendingError = NO_PENDING_ERROR;
        return err;
      },
      throwDbError: (rc: number): never => {
        const msg = rt.readCString(rt.wasm.sqlite3_errmsg(dbPtr));
        throw sqliteErrorFromCode(rc, msg || 'SQL logic error');
      },
      registerStatement: (stmt) => {
        st.statements.add(stmt);
      },
      unregisterStatement: (stmt) => {
        st.statements.delete(stmt);
      },
      clearAggregates: () => {
        for (const map of st.aggregateMaps) {
          map.clear();
        }
      },
      queryPragmaRows: (pragmaSql: string): Array<Record<string, unknown>> => {
        const { ptr: sqlPtr, byteLength } = rt.allocCString(pragmaSql);
        const stmtOut = rt.wasm.malloc(4);
        if (!stmtOut) {
          rt.wasm.free(sqlPtr);
          return [];
        }
        let sPtr = 0;
        try {
          const rc = rt.wasm.sqlite3_prepare_v2(dbPtr, sqlPtr, byteLength, stmtOut, 0);
          sPtr = rt.u32()[stmtOut >>> 2]!;
          if (rc !== SQLITE_OK || !sPtr) return [];
          const colCount = rt.wasm.sqlite3_column_count(sPtr);
          const names = new Array<string>(colCount);
          for (let i = 0; i < colCount; i += 1) {
            names[i] = rt.readCString(rt.wasm.sqlite3_column_name(sPtr, i));
          }
          const rows: Array<Record<string, unknown>> = [];
          while (rt.wasm.sqlite3_step(sPtr) === SQLITE_ROW) {
            const row: Record<string, unknown> = {};
            for (let i = 0; i < colCount; i += 1) {
              const t = rt.wasm.sqlite3_column_type(sPtr, i);
              if (t === SQLITE_INTEGER) {
                row[names[i]!] = Number(rt.wasm.sqlite3_column_int64(sPtr, i));
              } else if (t === SQLITE_TEXT) {
                const p = rt.wasm.sqlite3_column_text(sPtr, i);
                const len = rt.wasm.sqlite3_column_bytes(sPtr, i);
                row[names[i]!] =
                  p && len > 0
                    ? utf8Decoder.decode(rt.u8().subarray(p >>> 0, (p >>> 0) + len))
                    : '';
              } else {
                row[names[i]!] = null;
              }
            }
            rows.push(row);
          }
          return rows;
        } finally {
          if (sPtr) rt.wasm.sqlite3_finalize(sPtr);
          rt.wasm.free(stmtOut);
          rt.wasm.free(sqlPtr);
        }
      },
      beforeSessionStatement: (): void => {
        st.sessionMgr?.beforeStatement();
      },
    };
  }

  function getOrCreateSessionManager(st: DatabaseState): SqliteSessionManager {
    if (st.sessionMgr) return st.sessionMgr;
    const dbCtx = st.ctx!;
    const { rt, dbPtr } = dbCtx;
    const readValPtr = (valPtr: number): SqlEncodedValue => {
      const t = rt.wasm.sqlite3_value_type(valPtr);
      switch (t) {
        case SQLITE_INTEGER:
          return { tag: 1, int64: rt.wasm.sqlite3_value_int64(valPtr) };
        case SQLITE_FLOAT:
          return { tag: 2, float64: rt.wasm.sqlite3_value_double(valPtr) };
        case SQLITE_TEXT: {
          const p = rt.wasm.sqlite3_value_text(valPtr);
          const len = rt.wasm.sqlite3_value_bytes(valPtr);
          return {
            tag: 3,
            bytes: p && len > 0 ? rt.u8().slice(p >>> 0, (p >>> 0) + len) : new Uint8Array(0),
          };
        }
        case SQLITE_BLOB: {
          const p = rt.wasm.sqlite3_value_blob(valPtr);
          const len = rt.wasm.sqlite3_value_bytes(valPtr);
          return {
            tag: 4,
            bytes: p && len > 0 ? rt.u8().slice(p >>> 0, (p >>> 0) + len) : new Uint8Array(0),
          };
        }
        default:
          return SQL_VAL_NULL;
      }
    };
    const mgr = new SqliteSessionManager({
      isDbOpen: () => st.dbPtr !== 0,
      isReadOnly: () => st.config.readOnly,
      isInTransaction: () => st.dbPtr !== 0 && rt.wasm.sqlite3_get_autocommit(dbPtr) === 0,
      execRaw: (sql: string): number => {
        const { ptr } = rt.allocCString(sql);
        try {
          return rt.wasm.sqlite3_exec(dbPtr, ptr, 0, 0, 0);
        } finally {
          rt.wasm.free(ptr);
        }
      },
      errmsg: (): string => rt.readCString(rt.wasm.sqlite3_errmsg(dbPtr)),
      queryPragmaRows: (sql: string) => dbCtx.queryPragmaRows(sql),
      prepareRaw: (sql: string): { stmtPtr: number; rc: number } => {
        const { ptr: sqlPtr, byteLength } = rt.allocCString(sql);
        const stmtOut = rt.wasm.malloc(4);
        if (!stmtOut) {
          rt.wasm.free(sqlPtr);
          return { stmtPtr: 0, rc: SQLITE_ERROR };
        }
        try {
          const rc = rt.wasm.sqlite3_prepare_v2(dbPtr, sqlPtr, byteLength, stmtOut, 0);
          const stmtPtr = rt.u32()[stmtOut >>> 2]!;
          return { stmtPtr, rc };
        } finally {
          rt.wasm.free(stmtOut);
          rt.wasm.free(sqlPtr);
        }
      },
      stepRaw: (stmtPtr: number): number => rt.wasm.sqlite3_step(stmtPtr),
      finalizeRaw: (stmtPtr: number): void => {
        rt.wasm.sqlite3_finalize(stmtPtr);
      },
      bindSqlVal: (stmtPtr: number, idx: number, val: SqlEncodedValue): number => {
        switch (val.tag) {
          case 0:
          case 5:
            return rt.wasm.sqlite3_bind_null(stmtPtr, idx);
          case 1:
            return rt.wasm.sqlite3_bind_int64(stmtPtr, idx, val.int64);
          case 2:
            return rt.wasm.sqlite3_bind_double(stmtPtr, idx, val.float64);
          case 3: {
            const ptr = val.bytes.byteLength === 0 ? rt.wasm.malloc(1) : rt.allocBytes(val.bytes);
            try {
              return rt.wasm.sqlite3_bind_text(
                stmtPtr,
                idx,
                ptr,
                val.bytes.byteLength,
                SQLITE_TRANSIENT,
              );
            } finally {
              rt.wasm.free(ptr);
            }
          }
          case 4: {
            const ptr = val.bytes.byteLength === 0 ? rt.wasm.malloc(1) : rt.allocBytes(val.bytes);
            try {
              return val.bytes.byteLength <= INT32_MAX
                ? rt.wasm.sqlite3_bind_blob(
                    stmtPtr,
                    idx,
                    ptr,
                    val.bytes.byteLength,
                    SQLITE_TRANSIENT,
                  )
                : rt.wasm.sqlite3_bind_blob64(
                    stmtPtr,
                    idx,
                    ptr,
                    BigInt(val.bytes.byteLength),
                    SQLITE_TRANSIENT,
                  );
            } finally {
              rt.wasm.free(ptr);
            }
          }
        }
      },
      readColumnSqlVal: (stmtPtr: number, col: number): SqlEncodedValue => {
        const t = rt.wasm.sqlite3_column_type(stmtPtr, col);
        switch (t) {
          case SQLITE_INTEGER:
            return { tag: 1, int64: rt.wasm.sqlite3_column_int64(stmtPtr, col) };
          case SQLITE_FLOAT:
            return { tag: 2, float64: rt.wasm.sqlite3_column_double(stmtPtr, col) };
          case SQLITE_TEXT: {
            const p = rt.wasm.sqlite3_column_text(stmtPtr, col);
            const len = rt.wasm.sqlite3_column_bytes(stmtPtr, col);
            return {
              tag: 3,
              bytes: p && len > 0 ? rt.u8().slice(p >>> 0, (p >>> 0) + len) : new Uint8Array(0),
            };
          }
          case SQLITE_BLOB: {
            const p = rt.wasm.sqlite3_column_blob(stmtPtr, col);
            const len = rt.wasm.sqlite3_column_bytes(stmtPtr, col);
            return {
              tag: 4,
              bytes: p && len > 0 ? rt.u8().slice(p >>> 0, (p >>> 0) + len) : new Uint8Array(0),
            };
          }
          default:
            return SQL_VAL_NULL;
        }
      },
      readColumnInt64: (stmtPtr: number, col: number): bigint =>
        rt.wasm.sqlite3_column_int64(stmtPtr, col),
      readColumnText: (stmtPtr: number, col: number): string => {
        const p = rt.wasm.sqlite3_column_text(stmtPtr, col);
        const len = rt.wasm.sqlite3_column_bytes(stmtPtr, col);
        return p && len > 0 ? utf8Decoder.decode(rt.u8().subarray(p >>> 0, (p >>> 0) + len)) : '';
      },
      readColumnBlob: (stmtPtr: number, col: number): Uint8Array => {
        const p = rt.wasm.sqlite3_column_blob(stmtPtr, col);
        const len = rt.wasm.sqlite3_column_bytes(stmtPtr, col);
        return p && len > 0 ? rt.u8().slice(p >>> 0, (p >>> 0) + len) : new Uint8Array(0);
      },
      registerInternalScalarFn: (name, nArg, handler): number => {
        const slot = rt.addFunction(handler, 'viii');
        const { ptr: fnNamePtr } = rt.allocCString(name);
        try {
          const rc = rt.wasm.sqlite3_create_function_v2(
            dbPtr,
            fnNamePtr,
            nArg,
            SQLITE_UTF8,
            0,
            slot,
            0,
            0,
            0,
          );
          if (rc !== SQLITE_OK) {
            rt.removeFunction(slot);
            dbCtx.throwDbError(rc);
          }
        } finally {
          rt.wasm.free(fnNamePtr);
        }
        return slot;
      },
      removeInternalFnSlot: (slot: number): void => {
        rt.removeFunction(slot);
      },
      readArgSqlVal: (argv: number, index: number): SqlEncodedValue => {
        const valPtr = rt.u32()[(argv >>> 2) + index]!;
        return readValPtr(valPtr);
      },
      returnBlob: (cx: number, bytes: Uint8Array): void => {
        const ptr = bytes.byteLength === 0 ? rt.wasm.malloc(1) : rt.allocBytes(bytes);
        try {
          rt.wasm.sqlite3_result_blob(cx, ptr, bytes.byteLength, SQLITE_TRANSIENT);
        } finally {
          rt.wasm.free(ptr);
        }
      },
      returnInt64: (cx: number, value: bigint): void => {
        rt.wasm.sqlite3_result_int64(cx, value);
      },
    });
    st.sessionMgr = mgr;
    return mgr;
  }

  function decodeUdfArguments(
    rt: SqliteWasmRuntime,
    argc: number,
    argv: number,
    useBigIntArguments: boolean,
  ): unknown[] {
    const args = new Array<unknown>(argc);
    for (let i = 0; i < argc; i += 1) {
      const valPtr = rt.u32()[(argv >>> 2) + i]!;
      const t = rt.wasm.sqlite3_value_type(valPtr);
      switch (t) {
        case SQLITE_NULL:
          args[i] = null;
          break;
        case SQLITE_INTEGER:
          args[i] = narrowSafeSqlInt(rt.wasm.sqlite3_value_int64(valPtr), useBigIntArguments);
          break;
        case SQLITE_FLOAT:
          args[i] = rt.wasm.sqlite3_value_double(valPtr);
          break;
        case SQLITE_TEXT: {
          const p = rt.wasm.sqlite3_value_text(valPtr);
          const len = rt.wasm.sqlite3_value_bytes(valPtr);
          args[i] =
            p && len > 0 ? utf8Decoder.decode(rt.u8().subarray(p >>> 0, (p >>> 0) + len)) : '';
          break;
        }
        case SQLITE_BLOB: {
          const p = rt.wasm.sqlite3_value_blob(valPtr);
          const len = rt.wasm.sqlite3_value_bytes(valPtr);
          args[i] = p && len > 0 ? rt.u8().slice(p >>> 0, (p >>> 0) + len) : new Uint8Array(0);
          break;
        }
        default:
          args[i] = null;
      }
    }
    return args;
  }

  function writeUdfResult(rt: SqliteWasmRuntime, cx: number, result: unknown): void {
    if (result === null || result === undefined) {
      rt.wasm.sqlite3_result_null(cx);
      return;
    }
    if (typeof result === 'number') {
      rt.wasm.sqlite3_result_double(cx, result);
      return;
    }
    if (typeof result === 'bigint') {
      if (result < INT64_MIN || result > INT64_MAX) {
        throw sqliteTypeError('ERR_INVALID_ARG_VALUE', 'BigInt value is too large to bind.');
      }
      rt.wasm.sqlite3_result_int64(cx, result);
      return;
    }
    if (typeof result === 'string') {
      const { ptr, byteLength } = rt.allocCString(result);
      try {
        rt.wasm.sqlite3_result_text(cx, ptr, byteLength, SQLITE_TRANSIENT);
      } finally {
        rt.wasm.free(ptr);
      }
      return;
    }
    if (ArrayBuffer.isView(result)) {
      const bytes = new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
      const ptr = rt.allocBytes(bytes);
      try {
        if (bytes.byteLength <= INT32_MAX) {
          rt.wasm.sqlite3_result_blob(cx, ptr, bytes.byteLength, SQLITE_TRANSIENT);
        } else {
          rt.wasm.sqlite3_result_blob64(cx, ptr, BigInt(bytes.byteLength), SQLITE_TRANSIENT);
        }
      } finally {
        rt.wasm.free(ptr);
      }
      return;
    }
    if (isThenable(result)) {
      throw sqliteErrorFromCode(
        SQLITE_ERROR,
        'Asynchronous user-defined functions are not supported',
      );
    }
    throw sqliteErrorFromCode(
      SQLITE_ERROR,
      'Returned JavaScript value cannot be converted to a SQLite value',
    );
  }

  function signalCError(rt: SqliteWasmRuntime, cx: number, message: string): void {
    const { ptr, byteLength } = rt.allocCString(message);
    try {
      rt.wasm.sqlite3_result_error(cx, ptr, byteLength);
    } finally {
      rt.wasm.free(ptr);
    }
  }

  function DatabaseSync(this: object, location?: unknown, options?: unknown): void {
    if (!new.target) {
      throw sqliteConstructCallRequired();
    }
    const locationPath = validateDbPath(location);
    const config = parseDatabaseOptions(options);
    const state: DatabaseState = {
      locationPath,
      config,
      defensive: config.defensive,
      authorizer: null,
      policyEpoch: 0,
      dbPtr: 0,
      pendingError: NO_PENDING_ERROR,
      statements: new Set(),
      functionsByKey: new Map(),
      aggregateMaps: new Set(),
      sessionMgr: null,
      ctx: null,
    };
    dbStates.set(this, state);

    Object.defineProperties(this, {
      isOpen: {
        enumerable: true,
        configurable: true,
        get: () => getDbState(this).dbPtr !== 0,
      },
      isTransaction: {
        enumerable: true,
        configurable: true,
        get: () => {
          const st = requireOpenDb(this);
          return st.ctx!.rt.wasm.sqlite3_get_autocommit(st.dbPtr) === 0;
        },
      },
    });

    if (config.open) {
      openDatabaseState(state);
    }
  }

  function disposeDatabase(this: unknown): void {
    const st = getDbState(this);
    if (st.dbPtr !== 0) {
      try {
        Reflect.apply(DatabaseSync.prototype.close, this, []);
      } catch {
        // Node's DatabaseSync[Symbol.dispose] ignores close errors during disposal.
      }
    }
  }

  const nodejsDisposeSymbol = Symbol.for('nodejs.dispose');

  Object.defineProperties(DatabaseSync.prototype, {
    open: {
      value: function open(this: unknown): void {
        const st = getDbState(this);
        openDatabaseState(st);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    close: {
      value: function close(this: unknown): void {
        const st = requireOpenDb(this);
        const dbCtx = st.ctx!;
        const { rt } = dbCtx;
        for (const stmt of st.statements) {
          stmt.finalizeFromDbClose();
        }
        st.statements.clear();
        if (st.sessionMgr) {
          st.sessionMgr.onDbClose();
          st.sessionMgr = null;
        }
        dbCtx.clearAggregates();
        st.aggregateMaps.clear();
        for (const entry of st.functionsByKey.values()) {
          for (const slot of entry.slots) {
            rt.removeFunction(slot);
          }
        }
        st.functionsByKey.clear();
        st.authorizer = null;
        const rc = rt.wasm.sqlite3_close_v2(st.dbPtr);
        if (rc !== SQLITE_OK) {
          dbCtx.throwDbError(rc);
        }
        st.dbPtr = 0;
        st.ctx = null;
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    exec: {
      value: function exec(this: unknown, sql: unknown): void {
        const st = requireOpenDb(this);
        if (typeof sql !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "sql" argument must be a string.');
        }
        const dbCtx = st.ctx!;
        const { rt } = dbCtx;
        const hasSessions = st.sessionMgr?.hasActiveSessions() ?? false;
        if (
          !dbCtx.dqsEnabled &&
          !dbCtx.isDefensive() &&
          dbCtx.getAuthorizer() === null &&
          !hasSessions
        ) {
          const { ptr } = rt.allocCString(sql);
          try {
            const rc = rt.wasm.sqlite3_exec(st.dbPtr, ptr, 0, 0, 0);
            const pending = dbCtx.consumePendingError();
            if (pending !== NO_PENDING_ERROR) {
              dbCtx.clearAggregates();
              throw pending;
            }
            if (rc !== SQLITE_OK) {
              dbCtx.clearAggregates();
              dbCtx.throwDbError(rc);
            }
          } finally {
            rt.wasm.free(ptr);
          }
          return;
        }

        for (const stmtSql of splitSqlStatements(sql)) {
          if (stmtSql.trim().length === 0) continue;
          dbCtx.beforeSessionStatement();
          const { stmtPtr, ignoredNoop } = prepareSingleStatementWithDqs(dbCtx, stmtSql);
          if (ignoredNoop || stmtPtr === 0) continue;
          try {
            while (true) {
              const rc = rt.wasm.sqlite3_step(stmtPtr);
              const pending = dbCtx.consumePendingError();
              if (pending !== NO_PENDING_ERROR) {
                dbCtx.clearAggregates();
                throw pending;
              }
              if (rc === SQLITE_ROW) continue;
              if (rc === SQLITE_DONE) break;
              dbCtx.clearAggregates();
              dbCtx.throwDbError(rc);
            }
          } finally {
            rt.wasm.sqlite3_finalize(stmtPtr);
          }
        }
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    prepare: {
      value: function prepare(this: unknown, sql: unknown) {
        const st = requireOpenDb(this);
        if (typeof sql !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "sql" argument must be a string.');
        }
        const dbCtx = st.ctx!;
        dbCtx.beforeSessionStatement();
        const { stmtPtr, sourceSQL, ignoredNoop } = prepareSingleStatementWithDqs(dbCtx, sql);
        // Invariant: `StatementSync` is invoked as a constructor with the internal token.
        return Reflect.construct(StatementSync, [
          kInternalStatementConstruct,
          dbCtx,
          stmtPtr,
          sourceSQL,
          ignoredNoop,
        ]);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    createTagStore: {
      value: function createTagStore(this: unknown, maxSize?: unknown) {
        const st = requireOpenDb(this);
        let capacity = 1000;
        if (maxSize !== undefined) {
          if (typeof maxSize !== 'number') {
            throw sqliteTypeError(
              'ERR_INVALID_ARG_TYPE',
              'The "maxSize" argument must be a positive integer.',
            );
          }
          if (!Number.isInteger(maxSize) || maxSize <= 0 || maxSize > INT32_MAX) {
            throw Object.assign(
              new RangeError('The "maxSize" argument must be a positive integer.'),
              { code: 'ERR_OUT_OF_RANGE' },
            );
          }
          capacity = maxSize;
        }
        return Reflect.construct(SQLTagStore, [kInternalTagStoreConstruct, this, st, capacity]);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    location: {
      value: function location(this: unknown, dbName?: unknown): string | null {
        const st = requireOpenDb(this);
        const target = dbName === undefined ? 'main' : dbName;
        if (typeof target !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "dbName" argument must be a string.');
        }
        const rows = st.ctx!.queryPragmaRows('PRAGMA database_list');
        for (const r of rows) {
          if (r.name === target) {
            return typeof r.file === 'string' && r.file.length > 0 ? r.file : null;
          }
        }
        return null;
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    function: {
      value: function registerFunction(
        this: unknown,
        name: unknown,
        optionsOrFn: unknown,
        maybeFn?: unknown,
      ): void {
        const st = requireOpenDb(this);
        if (typeof name !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "name" argument must be a string.');
        }
        let fn: unknown = optionsOrFn;
        let rawOpts: unknown;
        if (maybeFn !== undefined) {
          rawOpts = optionsOrFn;
          fn = maybeFn;
        }
        let deterministic = false;
        let directOnly = false;
        let useBigIntArguments = false;
        let varargs = false;
        if (rawOpts !== undefined) {
          const rec = toOptionRecord(rawOpts);
          deterministic = validateBooleanOption(rec, 'deterministic', false);
          directOnly = validateBooleanOption(rec, 'directOnly', false);
          useBigIntArguments = validateBooleanOption(rec, 'useBigIntArguments', false);
          varargs = validateBooleanOption(rec, 'varargs', false);
        }
        if (typeof fn !== 'function') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "function" argument must be a function.',
          );
        }

        const { rt } = st.ctx!;
        const slot = rt.addFunction((cx: number, argc: number, argv: number) => {
          try {
            const jsArgs = decodeUdfArguments(rt, argc, argv, useBigIntArguments);
            const res: unknown = Reflect.apply(fn, undefined, jsArgs);
            writeUdfResult(rt, cx, res);
          } catch (err) {
            if (st.pendingError === NO_PENDING_ERROR) st.pendingError = err;
            signalCError(rt, cx, err instanceof Error ? err.message : 'JavaScript UDF error');
          }
        }, 'viii');

        let eTextRep = SQLITE_UTF8;
        if (deterministic) eTextRep |= SQLITE_DETERMINISTIC;
        if (directOnly) eTextRep |= SQLITE_DIRECTONLY;
        const nArg = varargs ? -1 : fn.length;
        registerDbFunctionSlots(st, name, nArg, eTextRep, slot, 0, 0);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    aggregate: {
      value: function registerAggregate(this: unknown, name: unknown, options: unknown): void {
        const st = requireOpenDb(this);
        if (typeof name !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "name" argument must be a string.');
        }
        const rec = toOptionRecord(options);
        if (!Object.hasOwn(rec, 'start')) {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.start" property must be a function or a primitive value.',
          );
        }
        const startOpt = rec.start;
        const stepFn = rec.step;
        const resultFn = rec.result;
        const inverseFn = rec.inverse;
        if (typeof stepFn !== 'function') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.step" property must be a function.',
          );
        }
        if (resultFn !== undefined && typeof resultFn !== 'function') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.result" property must be a function.',
          );
        }
        if (inverseFn !== undefined && typeof inverseFn !== 'function') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.inverse" argument must be a function.',
          );
        }
        const deterministic = validateBooleanOption(rec, 'deterministic', false);
        const directOnly = validateBooleanOption(rec, 'directOnly', false);
        const useBigIntArguments = validateBooleanOption(rec, 'useBigIntArguments', false);
        const varargs = validateBooleanOption(rec, 'varargs', false);

        if (typeof inverseFn === 'function') {
          throw fault(
            'ENOSYS',
            'SQLite window aggregate functions (options.inverse) are not supported by the bundled SQLite WASM build',
          );
        }

        const { rt } = st.ctx!;
        const accumulators = new Map<number, unknown>();

        const initStart = (): unknown =>
          typeof startOpt === 'function' ? Reflect.apply(startOpt, undefined, []) : startOpt;

        const stepSlot = rt.addFunction((cx: number, argc: number, argv: number) => {
          try {
            // Word 2 (byte offset 8) of sqlite3_context is `Mem *pMem`, unique per aggregate site/group.
            const pMem = rt.u32()[(cx >>> 2) + 2]!;
            const acc = accumulators.has(pMem) ? accumulators.get(pMem) : initStart();
            const jsArgs = decodeUdfArguments(rt, argc, argv, useBigIntArguments);
            const nextAcc: unknown = Reflect.apply(stepFn, undefined, [acc, ...jsArgs]);
            if (isThenable(nextAcc)) {
              throw sqliteErrorFromCode(
                SQLITE_ERROR,
                'Asynchronous user-defined functions are not supported',
              );
            }
            accumulators.set(pMem, nextAcc);
          } catch (err) {
            accumulators.clear();
            if (st.pendingError === NO_PENDING_ERROR) st.pendingError = err;
            signalCError(rt, cx, err instanceof Error ? err.message : 'JavaScript aggregate error');
          }
        }, 'viii');

        const finalSlot = rt.addFunction((cx: number) => {
          const pMem = rt.u32()[(cx >>> 2) + 2]!;
          try {
            const acc = pMem !== 0 && accumulators.has(pMem) ? accumulators.get(pMem) : initStart();
            if (pMem !== 0) accumulators.delete(pMem);
            const out: unknown =
              typeof resultFn === 'function' ? Reflect.apply(resultFn, undefined, [acc]) : acc;
            writeUdfResult(rt, cx, out);
          } catch (err) {
            if (pMem !== 0) accumulators.delete(pMem);
            if (st.pendingError === NO_PENDING_ERROR) st.pendingError = err;
            signalCError(rt, cx, err instanceof Error ? err.message : 'JavaScript aggregate error');
          }
        }, 'vi');

        let eTextRep = SQLITE_UTF8;
        if (deterministic) eTextRep |= SQLITE_DETERMINISTIC;
        if (directOnly) eTextRep |= SQLITE_DIRECTONLY;
        const nArg = varargs ? -1 : Math.max(0, stepFn.length - 1);
        registerDbFunctionSlots(st, name, nArg, eTextRep, 0, stepSlot, finalSlot, accumulators);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    enableLoadExtension: {
      value: function enableLoadExtension(this: unknown, allow: unknown): void {
        const st = requireOpenDb(this);
        const allowBool = validateBoolArg(allow, 'allow');
        if (!st.config.allowExtension && allowBool) {
          throw sqliteStateError(
            'Cannot enable extension loading because it is disabled at database creation.',
          );
        }
        if (allowBool) {
          throw fault(
            'ENOSYS',
            'Dynamic SQLite native extensions are not supported in browser Workers',
          );
        }
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    enableDefensive: {
      value: function enableDefensive(this: unknown, active: unknown): void {
        const st = requireOpenDb(this);
        st.defensive = validateBoolArg(active, 'active');
        st.policyEpoch += 1;
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    setAuthorizer: {
      value: function setAuthorizer(this: unknown, callback: unknown): void {
        const st = requireOpenDb(this);
        if (callback !== null && typeof callback !== 'function') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "callback" argument must be a function or null.',
          );
        }
        st.authorizer = callback as SqliteAuthorizerFn | null;
        st.policyEpoch += 1;
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    loadExtension: {
      value: function loadExtension(this: unknown, extPath: unknown): void {
        const st = requireOpenDb(this);
        if (typeof extPath !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "path" argument must be a string.');
        }
        if (!st.config.allowExtension) {
          throw sqliteStateError('Extension loading is not allowed.');
        }
        throw fault(
          'ENOSYS',
          'Dynamic SQLite native extensions are not supported in browser Workers',
        );
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    createSession: {
      value: function createSession(this: unknown, ...args: unknown[]) {
        const st = requireOpenDb(this);
        const handle = getOrCreateSessionManager(st).createSession(args[0]);
        return Reflect.construct(Session, [kInternalSessionConstruct, handle]);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    applyChangeset: {
      value: function applyChangeset(this: unknown, ...args: unknown[]): boolean {
        const st = requireOpenDb(this);
        return getOrCreateSessionManager(st).applyChangeset(args[0], args[1]);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    [nodejsDisposeSymbol]: {
      value: disposeDatabase,
      writable: true,
      enumerable: true,
      configurable: true,
    },
  });

  if (typeof Symbol.dispose === 'symbol' && !Object.is(Symbol.dispose, nodejsDisposeSymbol)) {
    Object.defineProperty(DatabaseSync.prototype, Symbol.dispose, {
      value: disposeDatabase,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  let backupSeq = 0;

  function backup(sourceDb: unknown, destination: unknown, options?: unknown): Promise<number> {
    if (typeof sourceDb !== 'object' || sourceDb === null) {
      throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "sourceDb" argument must be an object.');
    }
    const st = requireOpenDb(sourceDb);
    const destPath = validateDbPath(destination);

    let rate = 100;
    let sourceName = 'main';
    let targetName = 'main';
    let progressFn: unknown;

    if (options !== undefined) {
      const rec = toOptionRecord(options);
      if (rec.rate !== undefined) {
        if (
          typeof rec.rate !== 'number' ||
          !Number.isInteger(rec.rate) ||
          rec.rate < INT32_MIN ||
          rec.rate > INT32_MAX
        ) {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.rate" argument must be an integer.',
          );
        }
        if (rec.rate <= 0) {
          throw Object.assign(
            new RangeError('The "options.rate" argument must be a positive integer.'),
            {
              code: 'ERR_OUT_OF_RANGE',
            },
          );
        }
        rate = rec.rate;
      }
      if (rec.source !== undefined) {
        if (typeof rec.source !== 'string') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.source" argument must be a string.',
          );
        }
        sourceName = rec.source;
      }
      if (rec.target !== undefined) {
        if (typeof rec.target !== 'string') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.target" argument must be a string.',
          );
        }
        targetName = rec.target;
      }
      if (rec.progress !== undefined) {
        if (typeof rec.progress !== 'function') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.progress" argument must be a function.',
          );
        }
        progressFn = rec.progress;
      }
    }

    return (async () => {
      if (st.dbPtr === 0 || !st.ctx) {
        throw sqliteStateError('database is not open');
      }
      const dbCtx = st.ctx;
      const { rt } = dbCtx;

      const attachedNames = dbCtx
        .queryPragmaRows('PRAGMA database_list')
        .map((r) => (typeof r.name === 'string' ? r.name : ''));
      if (sourceName !== 'temp' && !attachedNames.includes(sourceName)) {
        throw sqliteErrorFromCode(SQLITE_ERROR, `unknown database ${sourceName}`);
      }
      if (targetName !== 'main' && targetName !== 'temp') {
        throw sqliteErrorFromCode(SQLITE_ERROR, `unknown database ${targetName}`);
      }

      const escapedSource = sourceName.replaceAll('"', '""');
      const pageRows = dbCtx.queryPragmaRows(`PRAGMA "${escapedSource}".page_count`);
      const totalPages = typeof pageRows[0]?.page_count === 'number' ? pageRows[0].page_count : 0;

      if (destPath !== ':memory:') {
        const resolvedDest = path.resolve(deps.cwd(), destPath);
        if (targetName === 'temp') {
          const creatFlags = fsConst(deps.fs, 'O_CREAT', 64) | fsConst(deps.fs, 'O_RDWR', 2);
          const fd = callFs(deps.fs, 'openSync', resolvedDest, creatFlags, 0o666);
          if (typeof fd === 'number' && fd >= 0) {
            callFs(deps.fs, 'closeSync', fd);
          }
        } else {
          backupSeq += 1;
          const stagePath = `${resolvedDest}.bkp-${Date.now()}-${backupSeq}.tmp`;
          try {
            callFs(deps.fs, 'unlinkSync', stagePath);
          } catch {
            // Ignore ENOENT before staging.
          }
          const escapedStage = stagePath.replaceAll("'", "''");
          const { ptr: vacPtr } = rt.allocCString(
            `VACUUM "${escapedSource}" INTO '${escapedStage}'`,
          );
          try {
            const rc = rt.wasm.sqlite3_exec(st.dbPtr, vacPtr, 0, 0, 0);
            if (rc !== SQLITE_OK) {
              dbCtx.throwDbError(rc);
            }
            callFs(deps.fs, 'renameSync', stagePath, resolvedDest);
          } catch (err) {
            try {
              callFs(deps.fs, 'unlinkSync', stagePath);
            } catch {
              // Best-effort cleanup of staging file.
            }
            throw err;
          } finally {
            rt.wasm.free(vacPtr);
          }
        }
      }

      if (typeof progressFn === 'function' && rate > 0) {
        for (let remainingPages = totalPages - rate; remainingPages > 0; remainingPages -= rate) {
          await Promise.resolve();
          Reflect.apply(progressFn, undefined, [{ totalPages, remainingPages }]);
        }
      }

      return totalPages;
    })();
  }

  return {
    // Invariant: DatabaseSync is a callable constructor function validated via new.target that constructs DatabaseSync instances.
    DatabaseSync: DatabaseSync as unknown as {
      new (
        location: string | Uint8Array | URL,
        options?: Record<string, unknown>,
      ): {
        readonly isOpen: boolean;
        readonly isTransaction: boolean;
        open(): void;
        close(): void;
        exec(sql: string): void;
        prepare(sql: string): {
          readonly sourceSQL: string;
          readonly expandedSQL: string;
          run(...params: unknown[]): { lastInsertRowid: number | bigint; changes: number | bigint };
          get(...params: unknown[]): Record<string, unknown> | unknown[] | undefined;
          all(...params: unknown[]): Array<Record<string, unknown> | unknown[]>;
          iterate(...params: unknown[]): IterableIterator<Record<string, unknown> | unknown[]>;
          columns(): Array<Record<string, string | null>>;
          setAllowBareNamedParameters(enabled: boolean): void;
          setAllowUnknownNamedParameters(enabled: boolean): void;
          setReadBigInts(enabled: boolean): void;
          setReturnArrays(enabled: boolean): void;
          close(): void;
        };
        createTagStore(maxSize?: number): {
          readonly capacity: number;
          readonly db: unknown;
          readonly size: number;
          get(strings: TemplateStringsArray | string[], ...values: unknown[]): unknown;
          all(strings: TemplateStringsArray | string[], ...values: unknown[]): unknown[];
          iterate(
            strings: TemplateStringsArray | string[],
            ...values: unknown[]
          ): IterableIterator<unknown>;
          run(
            strings: TemplateStringsArray | string[],
            ...values: unknown[]
          ): { lastInsertRowid: number | bigint; changes: number | bigint };
          clear(): void;
        };
        enableDefensive(active: boolean): void;
        setAuthorizer(callback: SqliteAuthorizerFn | null): void;
        createSession(options?: Record<string, unknown>): {
          changeset(): Uint8Array;
          patchset(): Uint8Array;
          close(): void;
        };
        applyChangeset(changeset: Uint8Array, options?: Record<string, unknown>): boolean;
        location(dbName?: string): string | null;
        function(name: string, optionsOrFn: unknown, maybeFn?: unknown): void;
        aggregate(name: string, options: Record<string, unknown>): void;
      };
    },
    Session,
    StatementSync,
    constants: SQLITE_CONSTANTS,
    backup,
  };
}
