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
const SQLITE_READONLY = 8;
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
const SQLITE_LOCK_SHARED = 1;
const SQLITE_LOCK_RESERVED = 2;
const SQLITE_LOCK_PENDING = 3;
const SQLITE_LOCK_EXCLUSIVE = 4;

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
const SQLITE_MAX_VARIABLE_NUMBER = 32766;

// Pinned wasm32 struct offsets for `node-sqlite3-wasm@0.8.61` (SQLite 3.54.1).
// The binary omits thin setters like sqlite3_set_authorizer / sqlite3_db_config /
// sqlite3_limit / sqlite3_extended_errcode, but keeps the underlying engine code
// reachable through `sqlite3*` and `Vdbe*` fields in linear memory (same pattern
// as the `sqlite3_context` pMem read and VFS sqlite3_file fd read). Open validates
// the default limits table as a guard against ABI drift.
const DB_OFF_FLAGS_LO = 32;
const DB_OFF_ERRCODE = 64;
const DB_OFF_LIMITS = 120;
const DB_OFF_XAUTH = 364;
const DB_OFF_PAUTH_ARG = 368;
const DB_OFF_DEFERRED_CONS = 504;
const DB_OFF_DEFERRED_IMM_CONS = 512;
const STMT_OFF_ACOLNAME = 116;
const STMT_OFF_EXPIRED_BYTE = 152;
const SQLITE_FLAG_DEFENSIVE = 0x10000000;
const SQLITE_FLAG_DQS = 0x60000000; // SQLITE_DqsDDL | SQLITE_DqsDML
const MEM_STRIDE_BYTES = 40;
const MEM_FLAG_NULL = 0x0001;
const MEM_FLAG_STR = 0x0002;
const COLNAME_DECLTYPE = 1;
const COLNAME_DATABASE = 2;
const COLNAME_TABLE = 3;
const COLNAME_COLUMN = 4;

const LIMIT_KEYS = [
  'length',
  'sqlLength',
  'column',
  'exprDepth',
  'compoundSelect',
  'vdbeOp',
  'functionArg',
  'attach',
  'likePatternLength',
  'variableNumber',
  'triggerDepth',
] as const;

type LimitKey = (typeof LIMIT_KEYS)[number];

const LIMIT_DEFAULTS: readonly number[] = [
  1000000000, 1000000000, 2000, 1000, 500, 250000000, 1000, 10, 50000, 32766, 1000,
];

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

const sleepCell: Int32Array | null =
  typeof SharedArrayBuffer === 'function' && typeof Atomics?.wait === 'function'
    ? new Int32Array(new SharedArrayBuffer(4))
    : null;

function backoffSleep(ms: number): void {
  if (!sleepCell) return;
  try {
    Atomics.wait(sleepCell, 0, 0, ms);
  } catch {
    // Atomics.wait may be disallowed outside a Worker or blocking-capable thread.
  }
}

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

const CLEANUP_WASM_METHODS = new Set([
  'sqlite3_finalize',
  'sqlite3_reset',
  'sqlite3_close_v2',
  'free',
]);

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

function sqliteRangeError(message: string): RangeError {
  return Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' });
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

function asciiLower(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c >= 0x41 && c <= 0x5a ? String.fromCharCode(c + 32) : s[i]!;
  }
  return out;
}

function truncateAtNul(sql: string): string {
  const idx = sql.indexOf('\0');
  return idx === -1 ? sql : sql.slice(0, idx);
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
  /** 1-based array: `paramNames[i]` is the first full named token (`:foo`, `?1`, etc.) or `null` if unnamed `?`. */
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
    if (!Number.isSafeInteger(idx) || idx > SQLITE_MAX_VARIABLE_NUMBER) {
      throw sqliteErrorFromCode(SQLITE_ERROR, 'too many SQL variables');
    }
    while (paramNames.length <= idx) paramNames.push(null);
    if (idx > maxIndex) maxIndex = idx;
  };

  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql.charCodeAt(i);
    if (ch === 0) break;
    // Single-quoted string literal, double-quoted identifier, or backtick identifier.
    if (ch === 0x27 || ch === 0x22 || ch === 0x60) {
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
          if (paramNames[idx] === null) {
            const tok = `?${numStr}`;
            paramNames[idx] = tok;
            namedToIndex.set(tok, idx);
          }
          occurrences.push({ start, end: i, index: idx });
        }
      } else {
        const idx = maxIndex + 1;
        ensureSlot(idx);
        occurrences.push({ start, end: i, index: idx });
      }
      continue;
    }
    // Named `:name`, `@name`, `$name` (SQLite accepts digit-leading names too).
    if (ch === 0x3a || ch === 0x40 || ch === 0x24) {
      if (i + 1 < len && isIdentChar(sql.charCodeAt(i + 1))) {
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
      i += 1;
      continue;
    }
    // Consume full unquoted identifiers and numeric tokens so embedded `$`
    // (e.g. `col$foo`) is not mistaken for a named parameter start.
    if (isIdentChar(ch)) {
      i += 1;
      while (i < len && isIdentChar(sql.charCodeAt(i))) i += 1;
      continue;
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

type BoundSqlValue = null | boolean | number | bigint | string | Uint8Array;
const EMPTY_SQL_BLOB = new Uint8Array(0);

function formatSqlLiteral(value: BoundSqlValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return formatSqlDouble(value);
  if (typeof value === 'string') {
    return `'${value.replaceAll("'", "''")}'`;
  }
  return `x'${bytesToHex(value)}'`;
}

function skipLeadingTriviaBytes(u8: Uint8Array, start: number, end: number): number {
  let p = start;
  while (p < end) {
    const c = u8[p]!;
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0x3b) {
      p += 1;
      continue;
    }
    if (c === 0x2d && p + 1 < end && u8[p + 1] === 0x2d) {
      p += 2;
      while (p < end && u8[p] !== 0x0a) p += 1;
      continue;
    }
    if (c === 0x2f && p + 1 < end && u8[p + 1] === 0x2a) {
      p += 2;
      while (p + 1 < end && !(u8[p] === 0x2a && u8[p + 1] === 0x2f)) p += 1;
      p = Math.min(end, p + 2);
      continue;
    }
    break;
  }
  return p;
}

function isAlterTableBytes(u8: Uint8Array, start: number, end: number): boolean {
  const p = skipLeadingTriviaBytes(u8, start, end);
  if (p + 5 > end) return false;
  if (
    (u8[p]! | 32) !== 0x61 ||
    (u8[p + 1]! | 32) !== 0x6c ||
    (u8[p + 2]! | 32) !== 0x74 ||
    (u8[p + 3]! | 32) !== 0x65 ||
    (u8[p + 4]! | 32) !== 0x72
  ) {
    return false;
  }
  return p + 5 >= end || !isIdentChar(u8[p + 5]!);
}

function isAlterTableSql(sql: string): boolean {
  if (!/alter/i.test(sql)) return false;
  const bytes = utf8Encoder.encode(sql);
  return isAlterTableBytes(bytes, 0, bytes.byteLength);
}

type SqliteAuthorizerFn = (
  actionCode: number,
  arg1: string | null,
  arg2: string | null,
  dbName: string | null,
  triggerOrView: string | null,
) => unknown;

function invokeSqliteAuthorizerRaw(
  authorizer: SqliteAuthorizerFn,
  actionCode: number,
  arg1: string | null,
  arg2: string | null,
  dbName: string | null,
  triggerOrView: string | null,
): 0 | 1 | 2 {
  const res = Reflect.apply(authorizer, undefined, [actionCode, arg1, arg2, dbName, triggerOrView]);
  if (typeof res !== 'number' || !Number.isInteger(res) || res < INT32_MIN || res > INT32_MAX) {
    throw new TypeError('Authorizer callback must return an integer authorization code');
  }
  if (res !== SQLITE_OK && res !== SQLITE_DENY && res !== SQLITE_IGNORE) {
    throw new RangeError('Authorizer callback returned a invalid authorization code');
  }
  return res;
}

interface MemFileEntry {
  data: Uint8Array;
  size: number;
  name?: string;
  openCount: number;
  autoDelete: boolean;
  ownerSet?: Set<string>;
}

interface PathLockState {
  holders: Map<number, number>;
  mkdirHeld: boolean;
  mkdirSkippedRo: boolean;
}

const MEM_FD_BASE = 0x40000000;
const MEM_FILE_MAX_BYTES = 256 * 1024 * 1024;

type RuntimeAuthHandler = (
  actionCode: number,
  a1: number,
  a2: number,
  a3: number,
  a4: number,
) => number;

class SqliteWasmRuntime {
  readonly wasm: RawSqliteWasmExports;
  readonly memPrefix: string;
  poisoned = false;
  onPoison: (() => void) | null = null;
  private readonly fs: SqliteFs;
  private readonly cwd: () => string;
  private cachedBuffer: ArrayBufferLike | null = null;
  private heapU8!: Uint8Array;
  private heap32!: Int32Array;
  private heapU32!: Uint32Array;
  private heap64!: BigInt64Array;
  private readonly freeTableSlots: number[] = [];
  private readonly memFiles = new Map<string, MemFileEntry>();
  private readonly memFds = new Map<number, MemFileEntry>();
  private nextMemFd = MEM_FD_BASE;
  private nextMemId = 0;
  private readonly realFds = new Set<number>();
  private readonly pathLocks = new Map<string, PathLockState>();
  private authSlot = 0;
  private nextAuthId = 1;
  private readonly authHandlers = new Map<number, RuntimeAuthHandler>();

  constructor(deps: SqliteDeps) {
    this.fs = deps.fs;
    this.cwd = deps.cwd;
    const rnd = new Uint8Array(8);
    globalThis.crypto.getRandomValues(rnd);
    this.memPrefix = `/.ibsql_${bytesToHex(rnd)}/`;
    const mod = loadWasmModuleSync(() => fetchWasmBytesSync(SQLITE_WASM_URL), {
      cacheKey: SQLITE_WASM_CACHE_KEY,
    });
    const instance = new WebAssembly.Instance(mod, { a: this.createWasmImports() });
    const raw = narrowSqliteWasmExports(instance.exports);
    this.wasm = this.wrapForTrapRecovery(raw);
    this.refreshViews();
    this.wasm.initRuntime();
  }

  private wrapForTrapRecovery(raw: RawSqliteWasmExports): RawSqliteWasmExports {
    const out: Record<string, unknown> = { memory: raw.memory, table: raw.table };
    const entries = Object.entries(raw) as Array<[string, unknown]>;
    const onPoisoned = (key: string, isCleanup: boolean): unknown => {
      if (isCleanup) return key === 'free' ? undefined : SQLITE_OK;
      throw fault('EIO', 'SQLite WebAssembly runtime trapped and was discarded', {
        kind: 'channel',
      });
    };
    const onCatch = (err: unknown): never => {
      if (err instanceof WebAssembly.RuntimeError) this.poison();
      throw err;
    };
    for (const [key, val] of entries) {
      if (typeof val !== 'function') continue;
      const isCleanup = CLEANUP_WASM_METHODS.has(key);
      const fn = val as (...args: unknown[]) => unknown;
      switch (fn.length) {
        case 0:
          out[key] = (): unknown => {
            if (this.poisoned) return onPoisoned(key, isCleanup);
            try {
              return fn();
            } catch (err) {
              return onCatch(err);
            }
          };
          break;
        case 1:
          out[key] = (a: unknown): unknown => {
            if (this.poisoned) return onPoisoned(key, isCleanup);
            try {
              return fn(a);
            } catch (err) {
              return onCatch(err);
            }
          };
          break;
        case 2:
          out[key] = (a: unknown, b: unknown): unknown => {
            if (this.poisoned) return onPoisoned(key, isCleanup);
            try {
              return fn(a, b);
            } catch (err) {
              return onCatch(err);
            }
          };
          break;
        case 3:
          out[key] = (a: unknown, b: unknown, c: unknown): unknown => {
            if (this.poisoned) return onPoisoned(key, isCleanup);
            try {
              return fn(a, b, c);
            } catch (err) {
              return onCatch(err);
            }
          };
          break;
        case 4:
          out[key] = (a: unknown, b: unknown, c: unknown, d: unknown): unknown => {
            if (this.poisoned) return onPoisoned(key, isCleanup);
            try {
              return fn(a, b, c, d);
            } catch (err) {
              return onCatch(err);
            }
          };
          break;
        case 5:
          out[key] = (a: unknown, b: unknown, c: unknown, d: unknown, e: unknown): unknown => {
            if (this.poisoned) return onPoisoned(key, isCleanup);
            try {
              return fn(a, b, c, d, e);
            } catch (err) {
              return onCatch(err);
            }
          };
          break;
        default:
          out[key] = (...args: unknown[]): unknown => {
            if (this.poisoned) return onPoisoned(key, isCleanup);
            try {
              return Reflect.apply(fn, undefined, args);
            } catch (err) {
              return onCatch(err);
            }
          };
          break;
      }
    }
    return out as unknown as RawSqliteWasmExports;
  }

  poison(): void {
    if (this.poisoned) return;
    this.poisoned = true;
    for (const [p, state] of this.pathLocks) {
      if (state.mkdirHeld) {
        try {
          callFs(this.fs, 'rmdirSync', `${p}.lock`);
        } catch {
          // Best-effort stale lock cleanup.
        }
      }
    }
    this.pathLocks.clear();
    for (const fd of this.realFds) {
      try {
        callFs(this.fs, 'closeSync', fd);
      } catch {
        // Best-effort fd cleanup after wasm trap.
      }
    }
    this.realFds.clear();
    this.memFds.clear();
    this.memFiles.clear();
    this.authHandlers.clear();
    const cb = this.onPoison;
    this.onPoison = null;
    if (cb) cb();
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

  readNullableCString(ptr: number): string | null {
    if (!ptr) return null;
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

  addFunction(
    fn: (...args: number[]) => number | undefined,
    sig: 'viii' | 'vi' | 'iiiiiii',
  ): number {
    const paramCodes =
      sig === 'viii'
        ? [0x7f, 0x7f, 0x7f]
        : sig === 'vi'
          ? [0x7f]
          : [0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f];
    const retCodes = sig === 'iiiiiii' ? [0x01, 0x7f] : [0x00];
    const typeSectionPayload = [0x01, 0x60, paramCodes.length, ...paramCodes, ...retCodes];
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
    if (slot > 0 && !this.poisoned) {
      this.wasm.table.set(slot, null);
      this.freeTableSlots.push(slot);
    }
  }

  private ensureAuthSlot(): number {
    if (this.authSlot !== 0) return this.authSlot;
    this.authSlot = this.addFunction(
      (ud: number, code: number, a1: number, a2: number, a3: number, a4: number): number => {
        const handler = this.authHandlers.get(ud);
        if (!handler) return SQLITE_OK;
        try {
          return handler(code, a1, a2, a3, a4);
        } catch {
          return SQLITE_DENY;
        }
      },
      'iiiiiii',
    );
    return this.authSlot;
  }

  installAuthHandler(dbPtr: number, handler: RuntimeAuthHandler): number {
    const id = this.nextAuthId++;
    if (this.nextAuthId >= INT32_MAX) this.nextAuthId = 1;
    this.authHandlers.set(id, handler);
    const slot = this.ensureAuthSlot();
    const u32 = this.u32();
    u32[(dbPtr + DB_OFF_XAUTH) >>> 2] = slot;
    u32[(dbPtr + DB_OFF_PAUTH_ARG) >>> 2] = id;
    return id;
  }

  uninstallAuthHandler(dbPtr: number, id: number): void {
    this.authHandlers.delete(id);
    if (dbPtr !== 0 && !this.poisoned) {
      const u32 = this.u32();
      u32[(dbPtr + DB_OFF_XAUTH) >>> 2] = 0;
      u32[(dbPtr + DB_OFF_PAUTH_ARG) >>> 2] = 0;
    }
  }

  verifyDbLayout(dbPtr: number): void {
    const u32 = this.u32();
    const base = (dbPtr + DB_OFF_LIMITS) >>> 2;
    if (u32[base] !== LIMIT_DEFAULTS[0] || u32[base + 9] !== LIMIT_DEFAULTS[9]) {
      throw fault('EIO', 'Unexpected SQLite WebAssembly struct layout', { kind: 'channel' });
    }
  }

  setDbFlag(dbPtr: number, mask: number, enabled: boolean): void {
    const u32 = this.u32();
    const idx = (dbPtr + DB_OFF_FLAGS_LO) >>> 2;
    u32[idx] = enabled ? (u32[idx]! | mask) >>> 0 : (u32[idx]! & ~mask) >>> 0;
  }

  getExtendedErrcode(dbPtr: number, primaryRc: number): number {
    if (!dbPtr || this.poisoned) return primaryRc;
    const ext = this.i32()[(dbPtr + DB_OFF_ERRCODE) >>> 2]!;
    if (ext > 0 && (ext & 0xff) === (primaryRc & 0xff)) return ext;
    return primaryRc;
  }

  getLimit(dbPtr: number, index: number): number {
    return this.i32()[((dbPtr + DB_OFF_LIMITS) >>> 2) + index]!;
  }

  setLimit(dbPtr: number, index: number, value: number): number {
    const clamped = Math.min(value, LIMIT_DEFAULTS[index]!);
    this.i32()[((dbPtr + DB_OFF_LIMITS) >>> 2) + index] = clamped;
    return clamped;
  }

  hasDeferredFkViolations(dbPtr: number): boolean {
    const i64 = this.i64();
    return (
      i64[(dbPtr + DB_OFF_DEFERRED_CONS) >>> 3]! > 0n ||
      i64[(dbPtr + DB_OFF_DEFERRED_IMM_CONS) >>> 3]! > 0n
    );
  }

  clearDeferredFkViolations(dbPtr: number): void {
    const i64 = this.i64();
    i64[(dbPtr + DB_OFF_DEFERRED_CONS) >>> 3] = 0n;
    i64[(dbPtr + DB_OFF_DEFERRED_IMM_CONS) >>> 3] = 0n;
  }

  expireStmt(stmtPtr: number): void {
    if (stmtPtr !== 0 && !this.poisoned) {
      const u8 = this.u8();
      u8[(stmtPtr >>> 0) + STMT_OFF_EXPIRED_BYTE]! |= 1;
    }
  }

  readColumnMeta(stmtPtr: number, col: number, colCount: number, use: number): string | null {
    const u32 = this.u32();
    const aColName = u32[((stmtPtr >>> 0) + STMT_OFF_ACOLNAME) >>> 2]!;
    if (!aColName) return null;
    const mp = aColName + (use * colCount + col) * MEM_STRIDE_BYTES;
    const bufLen = this.wasm.memory.buffer.byteLength;
    if (mp + MEM_STRIDE_BYTES > bufLen) return null;
    const flags = u32[(mp + 16) >>> 2]! & 0xffff;
    if ((flags & MEM_FLAG_NULL) !== 0 || (flags & MEM_FLAG_STR) === 0) return null;
    const z = u32[(mp + 8) >>> 2]!;
    const n = u32[(mp + 12) >>> 2]!;
    if (!z || z + n > bufLen) return null;
    if (n === 0) return '';
    return utf8Decoder.decode(this.u8().subarray(z, z + n));
  }

  isMemPath(p: string): boolean {
    return p.startsWith(this.memPrefix);
  }

  createMemPath(initial?: Uint8Array): string {
    this.nextMemId += 1;
    const name = `${this.memPrefix}${this.nextMemId}.db`;
    if (initial !== undefined) {
      if (initial.byteLength > MEM_FILE_MAX_BYTES) {
        throw sqliteErrorFromCode(18, 'string or blob too big');
      }
      const copy = new Uint8Array(initial.byteLength);
      copy.set(initial);
      this.memFiles.set(name, {
        data: copy,
        size: copy.byteLength,
        name,
        openCount: 0,
        autoDelete: false,
      });
    }
    return name;
  }

  setMemAutoDelete(name: string, ownerSet: Set<string> | null): void {
    const entry = this.memFiles.get(name);
    if (!entry) return;
    if (ownerSet) {
      entry.autoDelete = true;
      entry.ownerSet = ownerSet;
    } else {
      entry.autoDelete = false;
      entry.ownerSet = undefined;
    }
  }

  readMemFile(name: string): Uint8Array | null {
    const entry = this.memFiles.get(name);
    if (!entry) return null;
    return entry.data.slice(0, entry.size);
  }

  deleteMemFile(name: string): void {
    this.memFiles.delete(name);
    this.memFiles.delete(`${name}-journal`);
    this.memFiles.delete(`${name}-wal`);
    this.memFiles.delete(`${name}-shm`);
  }

  private growMemFile(entry: MemFileEntry, needed: number): boolean {
    if (needed > MEM_FILE_MAX_BYTES) return false;
    if (needed <= entry.data.byteLength) return true;
    let cap = Math.max(4096, entry.data.byteLength);
    while (cap < needed) cap = Math.min(MEM_FILE_MAX_BYTES, cap * 2);
    const next = new Uint8Array(cap);
    if (entry.size > 0) next.set(entry.data.subarray(0, entry.size), 0);
    entry.data = next;
    return true;
  }

  isPathLocallyLocked(resolvedPath: string): boolean {
    const st = this.pathLocks.get(resolvedPath);
    return st !== undefined && st.holders.size > 0;
  }

  private fileFd(fi: number): number {
    return this.i32()[(fi + 4) >>> 2]!;
  }

  private setFileLockLevel(fi: number, level: number): void {
    this.i32()[(fi + 8) >>> 2] = level;
  }

  private filePath(fi: number): string {
    const pathPtr = this.u32()[(fi + 12) >>> 2]!;
    return this.readCString(pathPtr);
  }

  private tryAcquireMkdirLock(p: string, state: PathLockState, level: number): number {
    if (state.mkdirHeld) return SQLITE_OK;
    if (state.mkdirSkippedRo && level === SQLITE_LOCK_SHARED) return SQLITE_OK;
    try {
      callFs(this.fs, 'mkdirSync', `${p}.lock`);
      state.mkdirHeld = true;
      state.mkdirSkippedRo = false;
      return SQLITE_OK;
    } catch (err) {
      const code = record(err) && typeof err.code === 'string' ? err.code : '';
      if (code === 'EEXIST') {
        backoffSleep(2);
        return SQLITE_BUSY;
      }
      if (
        level === SQLITE_LOCK_SHARED &&
        (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
      ) {
        try {
          callFs(this.fs, 'accessSync', `${p}.lock`, fsConst(this.fs, 'F_OK', 0));
          backoffSleep(2);
          return SQLITE_BUSY;
        } catch {
          state.mkdirSkippedRo = true;
          return SQLITE_OK;
        }
      }
      return SQLITE_IOERR_LOCK;
    }
  }

  private lockFile(fi: number, level: number): number {
    if (this.memFds.has(this.fileFd(fi))) {
      this.setFileLockLevel(fi, level);
      return SQLITE_OK;
    }
    const p = this.filePath(fi);
    let state = this.pathLocks.get(p);
    const cur = state?.holders.get(fi) ?? SQLITE_LOCK_NONE;
    if (cur >= level) return SQLITE_OK;
    if (!state) {
      state = { holders: new Map(), mkdirHeld: false, mkdirSkippedRo: false };
    }

    if (level === SQLITE_LOCK_SHARED) {
      for (const [otherFi, otherLv] of state.holders) {
        if (otherFi !== fi && otherLv >= SQLITE_LOCK_PENDING) {
          backoffSleep(1);
          return SQLITE_BUSY;
        }
      }
      const mrc = this.tryAcquireMkdirLock(p, state, level);
      if (mrc !== SQLITE_OK) return mrc;
      state.holders.set(fi, SQLITE_LOCK_SHARED);
      this.pathLocks.set(p, state);
      this.setFileLockLevel(fi, SQLITE_LOCK_SHARED);
      return SQLITE_OK;
    }

    for (const [otherFi, otherLv] of state.holders) {
      if (otherFi !== fi && otherLv >= SQLITE_LOCK_RESERVED) {
        backoffSleep(1);
        return SQLITE_BUSY;
      }
    }
    const mrc = this.tryAcquireMkdirLock(p, state, level);
    if (mrc !== SQLITE_OK) return mrc;
    this.pathLocks.set(p, state);

    if (level === SQLITE_LOCK_EXCLUSIVE) {
      state.holders.set(fi, SQLITE_LOCK_PENDING);
      this.setFileLockLevel(fi, SQLITE_LOCK_PENDING);
      for (const [otherFi, otherLv] of state.holders) {
        if (otherFi !== fi && otherLv >= SQLITE_LOCK_SHARED) {
          backoffSleep(1);
          return SQLITE_BUSY;
        }
      }
    }
    state.holders.set(fi, level);
    this.setFileLockLevel(fi, level);
    return SQLITE_OK;
  }

  private unlockFile(fi: number, level: number): number {
    if (this.memFds.has(this.fileFd(fi))) {
      this.setFileLockLevel(fi, level);
      return SQLITE_OK;
    }
    const p = this.filePath(fi);
    const state = this.pathLocks.get(p);
    if (!state) {
      this.setFileLockLevel(fi, level);
      return SQLITE_OK;
    }
    const cur = state.holders.get(fi) ?? SQLITE_LOCK_NONE;
    if (cur <= level) return SQLITE_OK;
    if (level === SQLITE_LOCK_NONE) {
      state.holders.delete(fi);
    } else {
      state.holders.set(fi, level);
    }
    this.setFileLockLevel(fi, level);
    if (state.holders.size === 0) {
      this.pathLocks.delete(p);
      if (state.mkdirHeld) {
        try {
          callFs(this.fs, 'rmdirSync', `${p}.lock`);
        } catch (err) {
          if (!record(err) || err.code !== 'ENOENT') return SQLITE_IOERR_UNLOCK;
        }
      }
    }
    return SQLITE_OK;
  }

  private createWasmImports(): WebAssembly.ModuleImports {
    return {
      // _emscripten_get_now
      a: () => performance.now(),
      // _nodejsSync
      b: (fi: number, _flags: number): number => {
        const fd = this.fileFd(fi);
        if (this.memFds.has(fd)) return SQLITE_OK;
        try {
          callFs(this.fs, 'fsyncSync', fd);
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_FSYNC;
        }
      },
      // _nodejsTruncate
      c: (fi: number, size: bigint): number => {
        try {
          const newSize = safeOffset(size);
          const fd = this.fileFd(fi);
          const mf = this.memFds.get(fd);
          if (mf) {
            if (!this.growMemFile(mf, newSize)) return SQLITE_IOERR_TRUNCATE;
            if (newSize > mf.size) mf.data.fill(0, mf.size, newSize);
            mf.size = newSize;
            return SQLITE_OK;
          }
          callFs(this.fs, 'ftruncateSync', fd, newSize);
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
          const mf = this.memFds.get(fd);
          if (mf) {
            const endPos = pos + remaining;
            if (!this.growMemFile(mf, endPos)) return SQLITE_IOERR_WRITE;
            if (pos > mf.size) mf.data.fill(0, mf.size, pos);
            mf.data.set(this.u8().subarray(ptr, ptr + remaining), pos);
            if (endPos > mf.size) mf.size = endPos;
            return SQLITE_OK;
          }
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
          const base = outPtr >>> 0;
          const mf = this.memFds.get(fd);
          if (mf) {
            const avail = pos < mf.size ? Math.min(totalTarget, mf.size - pos) : 0;
            const u8 = this.u8();
            if (avail > 0) u8.set(mf.data.subarray(pos, pos + avail), base);
            if (avail === totalTarget) return SQLITE_OK;
            u8.fill(0, base + avail, base + totalTarget);
            return SQLITE_IOERR_SHORT_READ;
          }
          let totalRead = 0;
          while (totalRead < totalTarget) {
            const chunk = Math.min(
              totalTarget - totalRead,
              MAX_IO_CHUNK,
              resourceLimits().filesystem.descriptorReadBytes,
            );
            const dest = this.u8().subarray(base + totalRead, base + totalRead + chunk);
            const n = callFs(this.fs, 'readSync', fd, dest, 0, chunk, pos + totalRead);
            if (typeof n !== 'number' || n < 0) return SQLITE_IOERR_READ;
            totalRead += n;
            if (n < chunk) break;
          }
          if (totalRead === totalTarget) return SQLITE_OK;
          this.u8().fill(0, base + totalRead, base + totalTarget);
          return SQLITE_IOERR_SHORT_READ;
        } catch {
          return SQLITE_IOERR_READ;
        }
      },
      // _nodejsClose
      f: (fi: number): number => {
        this.unlockFile(fi, SQLITE_LOCK_NONE);
        const fd = this.fileFd(fi);
        const mf = this.memFds.get(fd);
        if (mf) {
          this.memFds.delete(fd);
          mf.openCount = Math.max(0, mf.openCount - 1);
          if (mf.autoDelete && mf.openCount === 0 && mf.name && this.memFiles.get(mf.name) === mf) {
            mf.ownerSet?.delete(mf.name);
            this.deleteMemFile(mf.name);
          }
          return SQLITE_OK;
        }
        this.realFds.delete(fd);
        try {
          callFs(this.fs, 'closeSync', fd);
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
        this.poison();
        throw fault('EIO', `SQLite WebAssembly exited unexpectedly (${code})`, { kind: 'channel' });
      },
      // __emscripten_runtime_keepalive_clear
      l: (): void => {},
      // _nodejsFullPathname
      m: (_vfs: number, relPathPtr: number, sizeFullPath: number, outFullPath: number): number => {
        const rel = this.readCString(relPathPtr);
        const full = this.isMemPath(rel) ? rel : path.resolve(this.cwd(), rel);
        const encodedLen = utf8Encoder.encode(full).byteLength;
        if (encodedLen >= sizeFullPath) return SQLITE_CANTOPEN;
        this.writeUtf8Fixed(full, outFullPath, sizeFullPath);
        return SQLITE_OK;
      },
      // __abort_js
      n: (): never => {
        this.poison();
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
        const fp = this.readCString(filePathPtr);
        if (this.isMemPath(fp)) {
          let entry = this.memFiles.get(fp);
          if (entry && flags & SQLITE_OPEN_EXCLUSIVE && flags & SQLITE_OPEN_CREATE) return -1;
          if (!entry) {
            if (!(flags & SQLITE_OPEN_CREATE)) return -1;
            entry = {
              data: new Uint8Array(4096),
              size: 0,
              name: fp,
              openCount: 0,
              autoDelete: false,
            };
            this.memFiles.set(fp, entry);
          }
          const fd = this.nextMemFd++;
          if (this.nextMemFd >= INT32_MAX) this.nextMemFd = MEM_FD_BASE;
          entry.openCount += 1;
          this.memFds.set(fd, entry);
          return fd;
        }
        let oflags = 0;
        if (flags & SQLITE_OPEN_EXCLUSIVE) oflags |= fsConst(this.fs, 'O_EXCL', 128);
        if (flags & SQLITE_OPEN_CREATE) oflags |= fsConst(this.fs, 'O_CREAT', 64);
        if (flags & SQLITE_OPEN_READONLY) oflags |= fsConst(this.fs, 'O_RDONLY', 0);
        if (flags & SQLITE_OPEN_READWRITE) oflags |= fsConst(this.fs, 'O_RDWR', 2);
        try {
          const fd = callFs(this.fs, 'openSync', fp, oflags, mode);
          if (typeof fd === 'number' && fd >= 0) {
            this.realFds.add(fd);
            return fd;
          }
          return -1;
        } catch {
          return -1;
        }
      },
      // _nodejsCheckReservedLock
      s: (fi: number, outResult: number): number => {
        if (this.memFds.has(this.fileFd(fi))) {
          this.i32()[outResult >>> 2] = 0;
          return SQLITE_OK;
        }
        const p = this.filePath(fi);
        const state = this.pathLocks.get(p);
        if (state && (state.mkdirHeld || state.holders.size > 0)) {
          let reserved = 0;
          for (const lv of state.holders.values()) {
            if (lv >= SQLITE_LOCK_RESERVED) {
              reserved = 1;
              break;
            }
          }
          if (!reserved && state.mkdirSkippedRo) {
            try {
              callFs(this.fs, 'accessSync', `${p}.lock`, fsConst(this.fs, 'F_OK', 0));
              reserved = 1;
            } catch {
              // No external lock directory present.
            }
          }
          this.i32()[outResult >>> 2] = reserved;
          return SQLITE_OK;
        }
        try {
          callFs(this.fs, 'accessSync', `${p}.lock`, fsConst(this.fs, 'F_OK', 0));
          this.i32()[outResult >>> 2] = 1;
        } catch {
          this.i32()[outResult >>> 2] = 0;
        }
        return SQLITE_OK;
      },
      // _nodejsUnlock
      t: (fi: number, level: number): number => this.unlockFile(fi, level),
      // _nodejsLock
      u: (fi: number, level: number): number => this.lockFile(fi, level),
      // _nodejsFileSize
      v: (fi: number, outSize: number): number => {
        const fd = this.fileFd(fi);
        const mf = this.memFds.get(fd);
        if (mf) {
          this.i64()[outSize >>> 3] = BigInt(mf.size);
          return SQLITE_OK;
        }
        try {
          const st = callFs(this.fs, 'fstatSync', fd);
          const size = record(st) && typeof st.size === 'number' ? st.size : 0;
          this.i64()[outSize >>> 3] = BigInt(size);
          return SQLITE_OK;
        } catch {
          return SQLITE_IOERR_FSTAT;
        }
      },
      // _nodejsAccess
      w: (_vfs: number, filePathPtr: number, flags: number, outResult: number): number => {
        const fp = this.readCString(filePathPtr);
        if (this.isMemPath(fp)) {
          this.i32()[outResult >>> 2] = this.memFiles.has(fp) ? 1 : 0;
          return SQLITE_OK;
        }
        let aflags = fsConst(this.fs, 'F_OK', 0);
        if (flags === SQLITE_ACCESS_READWRITE) {
          aflags = fsConst(this.fs, 'R_OK', 4) | fsConst(this.fs, 'W_OK', 2);
        } else if (flags === SQLITE_ACCESS_READ) {
          aflags = fsConst(this.fs, 'R_OK', 4);
        }
        try {
          callFs(this.fs, 'accessSync', fp, aflags);
          this.i32()[outResult >>> 2] = 1;
        } catch {
          this.i32()[outResult >>> 2] = 0;
        }
        return SQLITE_OK;
      },
      // _nodejsDelete
      x: (_vfs: number, filePathPtr: number, dirSync: number): number => {
        const target = this.readCString(filePathPtr);
        if (this.isMemPath(target)) {
          this.memFiles.delete(target);
          return SQLITE_OK;
        }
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

interface IteratorResultObj {
  done: boolean;
  value: unknown;
}

function makeIterResult(done: boolean, value: unknown): IteratorResultObj {
  const res = Object.create(null) as IteratorResultObj;
  res.done = done;
  res.value = value;
  return res;
}

interface StatementIteratorState {
  nextRow: () => IteratorResultObj;
  returnIter: () => IteratorResultObj;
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
    value: function next(this: unknown): IteratorResultObj {
      const st = typeof this === 'object' && this !== null ? iteratorStates.get(this) : undefined;
      if (!st) throw new TypeError('Illegal invocation');
      return st.nextRow();
    },
    writable: true,
    enumerable: true,
    configurable: true,
  },
  return: {
    value: function iterReturn(this: unknown): IteratorResultObj {
      const st = typeof this === 'object' && this !== null ? iteratorStates.get(this) : undefined;
      if (!st) throw new TypeError('Illegal invocation');
      return st.returnIter();
    },
    writable: true,
    enumerable: true,
    configurable: true,
  },
});

const INVALID_PATH_MSG =
  'The "path" argument must be a string, Uint8Array, or URL without null bytes.';

function validateDbPath(input: unknown): string {
  let resolved: string;
  if (typeof input === 'string') {
    resolved = input;
  } else if (input instanceof Uint8Array) {
    if (input.byteLength === 0) {
      resolved = '';
    } else if (
      typeof SharedArrayBuffer === 'function' &&
      input.buffer instanceof SharedArrayBuffer
    ) {
      resolved = utf8Decoder.decode(input.slice());
    } else {
      resolved = utf8Decoder.decode(input);
    }
  } else if (input instanceof URL) {
    if (input.protocol !== 'file:') {
      throw sqliteTypeError('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file:');
    }
    resolved = input.href;
  } else if (typeof input === 'object' && input !== null) {
    const href = (input as { href?: unknown }).href;
    if (typeof href !== 'string') {
      throw sqliteTypeError('ERR_INVALID_ARG_TYPE', INVALID_PATH_MSG);
    }
    let parsed: URL;
    try {
      parsed = new URL(href);
    } catch {
      throw sqliteTypeError('ERR_INVALID_URL', 'Invalid URL');
    }
    if (parsed.protocol !== 'file:') {
      throw sqliteTypeError('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file:');
    }
    resolved = parsed.href;
  } else {
    throw sqliteTypeError('ERR_INVALID_ARG_TYPE', INVALID_PATH_MSG);
  }
  if (resolved.includes('\0')) {
    throw sqliteTypeError('ERR_INVALID_ARG_TYPE', INVALID_PATH_MSG);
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

function isArrayBufferLike(value: unknown): value is ArrayBuffer | SharedArrayBuffer {
  if (value instanceof ArrayBuffer) return true;
  return typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer;
}

function isInt32Number(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX
  );
}

function toOptionRecord(options: unknown, name = 'options'): Record<string, unknown> {
  if ((typeof options !== 'object' && typeof options !== 'function') || options === null) {
    throw sqliteTypeError('ERR_INVALID_ARG_TYPE', `The "${name}" argument must be an object.`);
  }
  return options as Record<string, unknown>;
}

function narrowSafeSqlInt(big: bigint, readBigInts: boolean): bigint | number {
  if (readBigInts) return big;
  if (big < BigInt(Number.MIN_SAFE_INTEGER) || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw sqliteRangeError(`Value is too large to be represented as a JavaScript number: ${big}`);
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
  limits: Array<number | undefined>;
}

function parseDatabaseOptions(options: unknown): DatabaseConfigOptions {
  const emptyLimits = new Array<number | undefined>(LIMIT_KEYS.length);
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
      limits: emptyLimits,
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
      throw sqliteRangeError('The value of "options.timeout" is out of range.');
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
  if (rec.limits !== undefined) {
    const limRec = toOptionRecord(rec.limits, 'options.limits');
    for (let i = 0; i < LIMIT_KEYS.length; i += 1) {
      const k = LIMIT_KEYS[i]!;
      const lv = limRec[k];
      if (lv === undefined) continue;
      if (!isInt32Number(lv)) {
        throw sqliteTypeError(
          'ERR_INVALID_ARG_TYPE',
          `The "options.limits.${k}" argument must be an integer.`,
        );
      }
      if (lv < 0) {
        throw sqliteRangeError(`The "options.limits.${k}" argument must be non-negative.`);
      }
      emptyLimits[i] = lv;
    }
  }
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
    limits: emptyLimits,
  };
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function authBlockedError(): Error {
  return sqliteStateError('database cannot be accessed from an authorizer callback');
}

function stmtExecutingError(): Error {
  return sqliteStateError('statement is already being executed');
}

export function createSqliteModule(deps: SqliteDeps) {
  let runtime: SqliteWasmRuntime | undefined;
  const liveDbStates = new Set<DatabaseState>();

  const getRuntime = (): SqliteWasmRuntime => {
    if (!runtime || runtime.poisoned) {
      const rt = new SqliteWasmRuntime(deps);
      rt.onPoison = () => {
        if (runtime === rt) runtime = undefined;
        for (const dbSt of [...liveDbStates]) {
          invalidateDbStateAfterTrap(dbSt);
        }
        liveDbStates.clear();
      };
      runtime = rt;
    }
    return runtime;
  };

  interface StatementDefaults {
    readBigInts: boolean;
    returnArrays: boolean;
    allowBareNamed: boolean;
    allowUnknownNamed: boolean;
  }

  interface InternalDbContext {
    readonly rt: SqliteWasmRuntime;
    readonly dbState: DatabaseState;
    readonly dbPtr: number;
    readonly stmtDefaults: StatementDefaults;
    consumePendingError(): unknown;
    makeDbError(rc: number): Error;
    throwDbError(rc: number): never;
    clearAggregatesForStmt(stmtPtr: number): void;
    queryPragmaRows(sql: string): Array<Record<string, unknown>>;
    beforeSessionStatement(sql?: string): void;
    afterSessionStatement(): void;
    withSuppressedAuth<T>(fn: () => T): T;
  }

  interface StatementState {
    dbCtx: InternalDbContext | null;
    stmtPtr: number;
    sourceSQL: string;
    parsedParams: ParsedSqlParameters;
    boundValues: BoundSqlValue[];
    allowBareNamed: boolean;
    allowUnknownNamed: boolean;
    readBigInts: boolean;
    returnArrays: boolean;
    stepping: boolean;
    executing: number;
    iterEpoch: number;
    activeIterators: number;
    detachedFromTagStore: boolean;
    gcToken: object | null;
  }

  const stmtStates = new WeakMap<object, StatementState>();

  // Release abandoned WASM statement handles when userland drops wrapper references without close().
  const stmtFinalizer: FinalizationRegistry<StatementState> | null =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<StatementState>((st) => {
          st.gcToken = null;
          if (st.executing > 0 || st.activeIterators > 0) {
            st.detachedFromTagStore = true;
            return;
          }
          if (st.dbCtx && st.stmtPtr !== 0) {
            finalizeStmtState(st, true);
          }
        })
      : null;

  const iterFinalizer: FinalizationRegistry<() => void> | null =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<() => void>((cleanup) => {
          cleanup();
        })
      : null;

  function getStmtState(self: unknown): StatementState {
    if (typeof self !== 'object' || self === null) {
      throw sqliteTypeError('ERR_INVALID_THIS', 'Value of "this" must be of type StatementSync');
    }
    const st = stmtStates.get(self);
    if (!st) {
      throw sqliteTypeError('ERR_INVALID_THIS', 'Value of "this" must be of type StatementSync');
    }
    if (!st.dbCtx || st.stmtPtr === 0 || st.dbCtx.dbState.dbPtr === 0) {
      throw sqliteStateError('statement has been finalized');
    }
    return st;
  }

  function requireStmtRunnable(st: StatementState): void {
    if (!st.dbCtx || st.stmtPtr === 0 || st.dbCtx.dbState.dbPtr === 0) {
      throw sqliteStateError('statement has been finalized');
    }
    if (st.dbCtx.dbState.inAuthorizer > 0) {
      throw authBlockedError();
    }
    if (st.executing > 0) {
      throw stmtExecutingError();
    }
  }

  function finalizeStmtState(st: StatementState, removeFromDb: boolean): void {
    const dbCtx = st.dbCtx;
    if (st.gcToken && stmtFinalizer) {
      stmtFinalizer.unregister(st.gcToken);
      st.gcToken = null;
    }
    st.iterEpoch += 1;
    if (!dbCtx) {
      st.stmtPtr = 0;
      st.stepping = false;
      return;
    }
    if (st.stmtPtr !== 0) {
      const ptr = st.stmtPtr;
      st.stmtPtr = 0;
      if (st.stepping) {
        st.stepping = false;
        dbCtx.clearAggregatesForStmt(ptr);
      }
      if (dbCtx.dbState.dbPtr !== 0 && !dbCtx.rt.poisoned) {
        dbCtx.rt.wasm.sqlite3_finalize(ptr);
      }
    }
    if (removeFromDb) {
      dbCtx.dbState.statements.delete(st);
    }
    st.dbCtx = null;
  }

  function maybeFinalizeDetached(st: StatementState): void {
    if (st.detachedFromTagStore && st.executing === 0 && st.activeIterators === 0 && st.dbCtx) {
      finalizeStmtState(st, true);
    }
  }

  function resetStmt(st: StatementState): void {
    if (!st.dbCtx || st.stmtPtr === 0 || st.dbCtx.dbState.dbPtr === 0) return;
    if (st.stepping) {
      st.stepping = false;
      st.dbCtx.clearAggregatesForStmt(st.stmtPtr);
    }
    st.dbCtx.rt.wasm.sqlite3_reset(st.stmtPtr);
  }

  function bindParameters(st: StatementState, args: unknown[], allowNamedObject = true): void {
    const dbCtx = st.dbCtx!;
    const { rt } = dbCtx;
    st.iterEpoch += 1;
    resetStmt(st);
    rt.wasm.sqlite3_clear_bindings(st.stmtPtr);
    st.boundValues.fill(null);

    const bindBytes = (paramIdx: number, bytes: Uint8Array): number => {
      if (paramIdx <= st.parsedParams.maxIndex) {
        st.boundValues[paramIdx] = bytes.byteLength === 0 ? EMPTY_SQL_BLOB : bytes.slice();
      }
      const ptr = rt.allocBytes(bytes);
      try {
        return bytes.byteLength <= INT32_MAX
          ? rt.wasm.sqlite3_bind_blob(st.stmtPtr, paramIdx, ptr, bytes.byteLength, SQLITE_TRANSIENT)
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
    };

    const dbSt = dbCtx.dbState;
    const ensureLive = (): void => {
      if (!st.dbCtx || st.stmtPtr === 0 || dbSt.dbPtr === 0 || rt.poisoned) {
        throw sqliteStateError('statement has been finalized');
      }
    };

    const bindAtIndex = (paramIdx: number, value: unknown): void => {
      ensureLive();
      let rc: number;
      if (value === null) {
        if (paramIdx <= st.parsedParams.maxIndex) st.boundValues[paramIdx] = null;
        rc = rt.wasm.sqlite3_bind_null(st.stmtPtr, paramIdx);
      } else if (typeof value === 'boolean') {
        if (paramIdx <= st.parsedParams.maxIndex) st.boundValues[paramIdx] = value;
        rc = rt.wasm.sqlite3_bind_int(st.stmtPtr, paramIdx, value ? 1 : 0);
      } else if (typeof value === 'number') {
        if (paramIdx <= st.parsedParams.maxIndex) st.boundValues[paramIdx] = value;
        rc = Number.isNaN(value)
          ? rt.wasm.sqlite3_bind_null(st.stmtPtr, paramIdx)
          : rt.wasm.sqlite3_bind_double(st.stmtPtr, paramIdx, value);
      } else if (typeof value === 'bigint') {
        if (value < INT64_MIN || value > INT64_MAX) {
          throw sqliteTypeError('ERR_INVALID_ARG_VALUE', 'BigInt value is too large to bind.');
        }
        if (paramIdx <= st.parsedParams.maxIndex) st.boundValues[paramIdx] = value;
        rc = rt.wasm.sqlite3_bind_int64(st.stmtPtr, paramIdx, value);
      } else if (typeof value === 'string') {
        if (paramIdx <= st.parsedParams.maxIndex) st.boundValues[paramIdx] = value;
        const { ptr, byteLength } = rt.allocCString(value);
        try {
          rc = rt.wasm.sqlite3_bind_text(st.stmtPtr, paramIdx, ptr, byteLength, SQLITE_TRANSIENT);
        } finally {
          rt.wasm.free(ptr);
        }
      } else if (ArrayBuffer.isView(value)) {
        // Detached typed arrays report byteLength 0; detached DataView throws on
        // byteLength access. Treat either as an empty blob binding.
        let bytes: Uint8Array;
        try {
          bytes =
            value.byteLength === 0
              ? new Uint8Array(0)
              : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        } catch {
          bytes = new Uint8Array(0);
        }
        ensureLive();
        rc = bindBytes(paramIdx, bytes);
      } else if (isArrayBufferLike(value)) {
        let bytes: Uint8Array;
        try {
          bytes = value.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(value);
        } catch {
          bytes = new Uint8Array(0);
        }
        ensureLive();
        rc = bindBytes(paramIdx, bytes);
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

    dbSt.callbackDepth += 1;
    try {
      let anonStart = 0;
      if (
        allowNamedObject &&
        args.length > 0 &&
        typeof args[0] === 'object' &&
        args[0] !== null &&
        !ArrayBuffer.isView(args[0]) &&
        !isArrayBufferLike(args[0])
      ) {
        anonStart = 1;
        let bareToIndex: Map<string, number> | null = null;
        if (st.allowBareNamed) {
          bareToIndex = new Map<string, number>();
          const bareFirstFull = new Map<string, string>();
          for (let p = 1; p <= st.parsedParams.maxIndex; p += 1) {
            const fullName = st.parsedParams.paramNames[p];
            if (!fullName) continue;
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
        const entries = Object.entries(args[0]);
        ensureLive();
        for (const [key, val] of entries) {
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
        while (anonIdx <= st.parsedParams.maxIndex) {
          const nm = st.parsedParams.paramNames[anonIdx];
          if (nm === null || nm === undefined || nm.startsWith('?')) break;
          anonIdx += 1;
        }
        bindAtIndex(anonIdx, args[i]);
        anonIdx += 1;
      }
      ensureLive();
    } finally {
      dbSt.callbackDepth -= 1;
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

  function readColumnNames(rt: SqliteWasmRuntime, stmtPtr: number): string[] {
    const count = rt.wasm.sqlite3_column_count(stmtPtr);
    const colNames = new Array<string>(count);
    for (let i = 0; i < count; i += 1) {
      colNames[i] = rt.readCString(rt.wasm.sqlite3_column_name(stmtPtr, i));
    }
    return colNames;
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

  function stepRawTracked(dbCtx: InternalDbContext, stmtPtr: number): number {
    const dbSt = dbCtx.dbState;
    const savedPending = dbSt.pendingError;
    dbSt.pendingError = NO_PENDING_ERROR;
    dbSt.steppingStack.push(stmtPtr);
    let rc: number;
    try {
      rc = dbCtx.rt.wasm.sqlite3_step(stmtPtr);
    } catch (err) {
      dbSt.steppingStack.pop();
      dbSt.pendingError = savedPending;
      throw err;
    }
    dbSt.steppingStack.pop();
    const pending = dbSt.pendingError;
    dbSt.pendingError = savedPending;
    if (pending !== NO_PENDING_ERROR) {
      dbCtx.clearAggregatesForStmt(stmtPtr);
      dbCtx.rt.wasm.sqlite3_reset(stmtPtr);
      throw pending;
    }
    if (rc !== SQLITE_ROW && rc !== SQLITE_DONE) {
      const err = dbCtx.makeDbError(rc);
      dbCtx.clearAggregatesForStmt(stmtPtr);
      dbCtx.rt.wasm.sqlite3_reset(stmtPtr);
      throw err;
    }
    return rc;
  }

  function stepChecked(st: StatementState): number {
    st.stepping = true;
    try {
      const rc = stepRawTracked(st.dbCtx!, st.stmtPtr);
      if (rc === SQLITE_DONE) st.stepping = false;
      return rc;
    } catch (err) {
      st.stepping = false;
      throw err;
    }
  }

  function StatementSync(
    this: object,
    token?: symbol,
    dbCtx?: InternalDbContext | null,
    stmtPtr?: number,
    sourceSQL?: string,
    overrides?: StatementDefaults,
  ): void {
    if (token !== kInternalStatementConstruct) {
      throw sqliteIllegalConstructor();
    }
    const sqlText = sourceSQL ?? '';
    const parsedParams = parseSqlParameters(sqlText);
    const defaults = overrides ?? dbCtx?.stmtDefaults;
    const activeCtx = stmtPtr ? (dbCtx ?? null) : null;
    const state: StatementState = {
      dbCtx: activeCtx,
      stmtPtr: stmtPtr ?? 0,
      sourceSQL: sqlText,
      parsedParams,
      boundValues: new Array<BoundSqlValue>(parsedParams.maxIndex + 1).fill(null),
      allowBareNamed: defaults?.allowBareNamed ?? true,
      allowUnknownNamed: defaults?.allowUnknownNamed ?? false,
      readBigInts: defaults?.readBigInts ?? false,
      returnArrays: defaults?.returnArrays ?? false,
      stepping: false,
      executing: 0,
      iterEpoch: 0,
      activeIterators: 0,
      detachedFromTagStore: false,
      gcToken: null,
    };
    stmtStates.set(this, state);

    if (state.dbCtx && state.stmtPtr !== 0) {
      state.dbCtx.dbState.statements.add(state);
      if (stmtFinalizer) {
        const gcToken = {};
        state.gcToken = gcToken;
        stmtFinalizer.register(this, state, gcToken);
      }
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
            out += formatSqlLiteral(st.boundValues[occ.index] ?? null);
            cursor = occ.end;
          }
          out += st.sourceSQL.slice(cursor);
          return out;
        },
      },
    });
  }

  function executeStmtRun(
    st: StatementState,
    params: unknown[],
    allowNamedObject: boolean,
  ): { lastInsertRowid: number | bigint; changes: number | bigint } {
    requireStmtRunnable(st);
    const dbCtx = st.dbCtx!;
    st.executing += 1;
    try {
      dbCtx.beforeSessionStatement(st.sourceSQL);
      let ok = false;
      try {
        bindParameters(st, params, allowNamedObject);
        try {
          stepChecked(st);
        } finally {
          resetStmt(st);
        }
        ok = true;
      } finally {
        afterSessionSafe(dbCtx, ok);
      }
      const dbPtr = dbCtx.dbState.dbPtr;
      if (dbPtr === 0) throw sqliteStateError('database is not open');
      const rawRowid = dbCtx.rt.wasm.sqlite3_last_insert_rowid(dbPtr);
      const rawChanges = dbCtx.rt.wasm.sqlite3_changes(dbPtr);
      if (st.readBigInts) {
        return { changes: BigInt(rawChanges), lastInsertRowid: rawRowid };
      }
      return { changes: rawChanges, lastInsertRowid: Number(rawRowid) };
    } finally {
      st.executing -= 1;
      maybeFinalizeDetached(st);
    }
  }

  function executeStmtGet(
    st: StatementState,
    params: unknown[],
    allowNamedObject: boolean,
  ): unknown {
    requireStmtRunnable(st);
    const dbCtx = st.dbCtx!;
    st.executing += 1;
    try {
      dbCtx.beforeSessionStatement(st.sourceSQL);
      let ok = false;
      try {
        bindParameters(st, params, allowNamedObject);
        try {
          const rc = stepChecked(st);
          if (rc !== SQLITE_ROW) {
            ok = true;
            return undefined;
          }
          const colNames = readColumnNames(dbCtx.rt, st.stmtPtr);
          const row = readCurrentRow(st, colNames);
          ok = true;
          return row;
        } finally {
          resetStmt(st);
        }
      } finally {
        afterSessionSafe(dbCtx, ok);
      }
    } finally {
      st.executing -= 1;
      maybeFinalizeDetached(st);
    }
  }

  function executeStmtAll(
    st: StatementState,
    params: unknown[],
    allowNamedObject: boolean,
  ): unknown[] {
    requireStmtRunnable(st);
    const dbCtx = st.dbCtx!;
    st.executing += 1;
    try {
      dbCtx.beforeSessionStatement(st.sourceSQL);
      let ok = false;
      try {
        bindParameters(st, params, allowNamedObject);
        let colNames: string[] | null = null;
        const rows: unknown[] = [];
        try {
          while (stepChecked(st) === SQLITE_ROW) {
            if (colNames === null) colNames = readColumnNames(dbCtx.rt, st.stmtPtr);
            rows.push(readCurrentRow(st, colNames));
          }
          ok = true;
          return rows;
        } finally {
          resetStmt(st);
        }
      } finally {
        afterSessionSafe(dbCtx, ok);
      }
    } finally {
      st.executing -= 1;
      maybeFinalizeDetached(st);
    }
  }

  function makeAbandonedIterCleanup(holder: {
    counted: boolean;
    epoch: number;
    st: StatementState;
  }): () => void {
    return () => {
      if (!holder.counted) return;
      holder.counted = false;
      holder.st.activeIterators = Math.max(0, holder.st.activeIterators - 1);
      if (holder.st.executing === 0 && holder.epoch === holder.st.iterEpoch) {
        resetStmt(holder.st);
      }
      maybeFinalizeDetached(holder.st);
    };
  }

  function afterSessionSafe(dbCtx: InternalDbContext | null | undefined, ok: boolean): void {
    if (!dbCtx) return;
    if (ok) {
      dbCtx.afterSessionStatement();
      return;
    }
    try {
      dbCtx.afterSessionStatement();
    } catch {
      // Preserve the original step/bind/auth failure when unwinding.
    }
  }

  function executeStmtIterate(
    st: StatementState,
    params: unknown[],
    allowNamedObject: boolean,
  ): object {
    requireStmtRunnable(st);
    const dbCtx = st.dbCtx!;
    const isAlter = isAlterTableSql(st.sourceSQL);
    st.executing += 1;
    let myEpoch: number;
    try {
      if (!isAlter) dbCtx.beforeSessionStatement();
      bindParameters(st, params, allowNamedObject);
      myEpoch = st.iterEpoch;
      st.activeIterators += 1;
    } finally {
      st.executing -= 1;
      maybeFinalizeDetached(st);
    }
    let done = false;
    let colNames: string[] | null = null;
    const holder = { counted: true, epoch: myEpoch, st };
    const iterToken = iterFinalizer ? {} : null;
    const uncount = (): void => {
      if (holder.counted) {
        holder.counted = false;
        holder.st.activeIterators = Math.max(0, holder.st.activeIterators - 1);
        if (iterToken && iterFinalizer) iterFinalizer.unregister(iterToken);
      }
    };
    const iter: object = Object.create(statementIteratorProto);
    if (iterFinalizer && iterToken) {
      iterFinalizer.register(iter, makeAbandonedIterCleanup(holder), iterToken);
    }
    iteratorStates.set(iter, {
      returnIter: (): IteratorResultObj => {
        if (done) return makeIterResult(true, null);
        if (!st.dbCtx || st.stmtPtr === 0 || st.dbCtx.dbState.dbPtr === 0) {
          uncount();
          throw sqliteStateError('statement has been finalized');
        }
        if (st.dbCtx.dbState.inAuthorizer > 0) throw authBlockedError();
        if (st.executing > 0) throw stmtExecutingError();
        done = true;
        uncount();
        if (myEpoch === st.iterEpoch) {
          resetStmt(st);
        }
        maybeFinalizeDetached(st);
        return makeIterResult(true, null);
      },
      nextRow: (): IteratorResultObj => {
        if (done) return makeIterResult(true, null);
        if (!st.dbCtx || st.stmtPtr === 0 || st.dbCtx.dbState.dbPtr === 0) {
          uncount();
          throw sqliteStateError('statement has been finalized');
        }
        if (st.dbCtx.dbState.inAuthorizer > 0) throw authBlockedError();
        if (st.executing > 0) throw stmtExecutingError();
        if (myEpoch !== st.iterEpoch) {
          uncount();
          maybeFinalizeDetached(st);
          throw sqliteStateError('iterator was invalidated');
        }
        st.executing += 1;
        const firstStep = !st.stepping;
        try {
          if (firstStep) {
            st.dbCtx.beforeSessionStatement(st.sourceSQL);
            colNames = null;
          }
          let ok = false;
          try {
            const rc = stepChecked(st);
            if (rc === SQLITE_ROW) {
              if (colNames === null) colNames = readColumnNames(st.dbCtx.rt, st.stmtPtr);
              const res = makeIterResult(false, readCurrentRow(st, colNames));
              ok = true;
              return res;
            }
            done = true;
            uncount();
            resetStmt(st);
            ok = true;
            return makeIterResult(true, null);
          } catch (err) {
            resetStmt(st);
            colNames = null;
            throw err;
          } finally {
            if (firstStep) afterSessionSafe(st.dbCtx, ok);
          }
        } finally {
          st.executing -= 1;
          maybeFinalizeDetached(st);
        }
      },
    });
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
    if (st.dbCtx && st.stmtPtr !== 0 && st.dbCtx.dbState.dbPtr !== 0) {
      if (st.executing > 0) throw stmtExecutingError();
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
        const { rt } = st.dbCtx!;
        const count = rt.wasm.sqlite3_column_count(st.stmtPtr);
        const out = new Array<Record<string, string | null>>(count);
        for (let i = 0; i < count; i += 1) {
          const name = rt.readCString(rt.wasm.sqlite3_column_name(st.stmtPtr, i));
          const meta: Record<string, string | null> = Object.create(null);
          meta.column = rt.readColumnMeta(st.stmtPtr, i, count, COLNAME_COLUMN);
          meta.database = rt.readColumnMeta(st.stmtPtr, i, count, COLNAME_DATABASE);
          meta.name = name;
          meta.table = rt.readColumnMeta(st.stmtPtr, i, count, COLNAME_TABLE);
          meta.type = rt.readColumnMeta(st.stmtPtr, i, count, COLNAME_DECLTYPE);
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
        st.allowUnknownNamed = validateBoolArg(enabled, 'enabled');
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
        if (st.executing > 0) throw stmtExecutingError();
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

  function validateTaggedParams(st: StatementState, valuesLen: number): void {
    if (st.parsedParams.maxIndex !== valuesLen) {
      throw sqliteTypeError(
        'ERR_INVALID_ARG_VALUE',
        'SQLite parameters must be bound using template literal placeholders.',
      );
    }
    for (let i = 1; i <= st.parsedParams.maxIndex; i += 1) {
      const nm = st.parsedParams.paramNames[i];
      if (nm !== null && nm !== undefined && !nm.startsWith('?')) {
        throw sqliteTypeError(
          'ERR_INVALID_ARG_VALUE',
          'SQLite parameters must be bound using template literal placeholders.',
        );
      }
    }
  }

  function detachOrFinalizeTagged(st: StatementState): void {
    if (st.executing > 0 || st.activeIterators > 0) {
      st.detachedFromTagStore = true;
    } else {
      finalizeStmtState(st, true);
    }
  }

  function getOrPrepareTaggedStmt(
    store: TagStoreState,
    sql: string,
    valuesLen: number,
  ): StatementState {
    if (store.dbState.dbPtr === 0 || !store.dbState.ctx) {
      throw sqliteStateError('database is not open');
    }
    if (store.dbState.inAuthorizer > 0) {
      throw authBlockedError();
    }
    const existing = store.cache.get(sql);
    if (existing) {
      store.cache.delete(sql);
      store.cache.set(sql, existing);
      const existingState = stmtStates.get(existing);
      if (
        existingState &&
        existingState.dbCtx === store.dbState.ctx &&
        existingState.stmtPtr !== 0
      ) {
        validateTaggedParams(existingState, valuesLen);
        return existingState;
      }
      store.cache.delete(sql);
    }
    const dbCtx = store.dbState.ctx;
    const { stmtPtr, sourceSQL } = prepareSingleStatement(dbCtx, sql);
    if (stmtPtr === 0) {
      throw sqliteTypeError('ERR_INVALID_ARG_VALUE', 'The SQL query contains no statements.');
    }
    let stmtObj: object;
    try {
      stmtObj = Reflect.construct(StatementSync, [
        kInternalStatementConstruct,
        dbCtx,
        stmtPtr,
        sourceSQL,
      ]);
    } catch (err) {
      dbCtx.rt.wasm.sqlite3_finalize(stmtPtr);
      throw err;
    }
    const newState = stmtStates.get(stmtObj)!;
    try {
      validateTaggedParams(newState, valuesLen);
    } catch (err) {
      finalizeStmtState(newState, true);
      throw err;
    }
    if (store.cache.size >= store.capacity) {
      const oldestKey = store.cache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestObj = store.cache.get(oldestKey);
        store.cache.delete(oldestKey);
        if (oldestObj) {
          const oldestState = stmtStates.get(oldestObj);
          if (oldestState) detachOrFinalizeTagged(oldestState);
        }
      }
    }
    store.cache.set(sql, stmtObj);
    return newState;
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

  function invokeTag<T>(
    self: unknown,
    strings: unknown,
    values: unknown[],
    runner: (st: StatementState, vals: unknown[], allowNamed: boolean) => T,
  ): T {
    const store = getTagStoreState(self);
    if (store.dbState.dbPtr === 0 || !store.dbState.ctx) {
      throw sqliteStateError('database is not open');
    }
    if (store.dbState.inAuthorizer > 0) {
      throw authBlockedError();
    }
    const sql = buildTaggedTemplateSql(strings, values);
    const st = getOrPrepareTaggedStmt(store, sql, values.length);
    return runner(st, values, false);
  }

  Object.defineProperties(SQLTagStore.prototype, {
    get: {
      value: function get(this: unknown, strings: unknown, ...values: unknown[]) {
        return invokeTag(this, strings, values, executeStmtGet);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    all: {
      value: function all(this: unknown, strings: unknown, ...values: unknown[]) {
        return invokeTag(this, strings, values, executeStmtAll);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    iterate: {
      value: function iterate(this: unknown, strings: unknown, ...values: unknown[]) {
        return invokeTag(this, strings, values, executeStmtIterate);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    run: {
      value: function run(this: unknown, strings: unknown, ...values: unknown[]) {
        return invokeTag(this, strings, values, executeStmtRun);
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
          if (st) detachOrFinalizeTagged(st);
        }
        store.cache.clear();
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
  });

  interface SessionWrapperState {
    handle: SessionHandle;
    dbState: DatabaseState;
  }

  const sessionHandles = new WeakMap<object, SessionWrapperState>();

  function getSessionWrapper(self: unknown): SessionWrapperState {
    if (typeof self !== 'object' || self === null) {
      throw new TypeError('Illegal invocation');
    }
    const w = sessionHandles.get(self);
    if (!w) {
      throw new TypeError('Illegal invocation');
    }
    return w;
  }

  function Session(this: object, ...args: unknown[]): void {
    const token = args[0];
    const handle = args[1] as SessionHandle | undefined;
    const dbState = args[2] as DatabaseState | undefined;
    if (token !== kInternalSessionConstruct || !handle || !dbState) {
      throw sqliteIllegalConstructor();
    }
    sessionHandles.set(this, { handle, dbState });
  }
  Object.defineProperty(Session, 'name', { value: 'Session', configurable: true });

  function disposeSession(this: unknown): void {
    getSessionWrapper(this).handle.dispose();
  }

  Object.defineProperties(Session.prototype, {
    changeset: {
      value: function changeset(this: unknown): Uint8Array {
        const w = getSessionWrapper(this);
        if (w.dbState.dbPtr !== 0 && w.dbState.inAuthorizer > 0) throw authBlockedError();
        return w.handle.changeset();
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    patchset: {
      value: function patchset(this: unknown): Uint8Array {
        const w = getSessionWrapper(this);
        if (w.dbState.dbPtr !== 0 && w.dbState.inAuthorizer > 0) throw authBlockedError();
        return w.handle.patchset();
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    close: {
      value: function close(this: unknown): void {
        getSessionWrapper(this).handle.close();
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

  interface AggEntry {
    value: unknown;
    ownerStmt: number;
  }

  interface RegisteredUdfEntry {
    name: string;
    nArg: number;
    eTextRep: number;
    scalarSlot: number;
    stepSlot: number;
    finalSlot: number;
    accumulators?: Map<number, AggEntry>;
  }

  interface DatabaseState {
    locationPath: string;
    config: DatabaseConfigOptions;
    defensive: boolean;
    extensionEnabled: boolean;
    authorizer: SqliteAuthorizerFn | null;
    authHandlerId: number;
    suppressAuth: number;
    inAuthorizer: number;
    callbackDepth: number;
    dbPtr: number;
    pendingError: unknown;
    statements: Set<StatementState>;
    steppingStack: number[];
    functionsByKey: Map<string, RegisteredUdfEntry>;
    aggregateMaps: Set<Map<number, AggEntry>>;
    ownedMemPaths: Set<string>;
    mainIsDeserialized: boolean;
    sessionMgr: SqliteSessionManager | null;
    ctx: InternalDbContext | null;
  }

  const dbStates = new WeakMap<object, DatabaseState>();

  function invalidateDbStateAfterTrap(st: DatabaseState): void {
    st.dbPtr = 0;
    for (const stmt of st.statements) {
      if (stmt.gcToken && stmtFinalizer) {
        stmtFinalizer.unregister(stmt.gcToken);
        stmt.gcToken = null;
      }
      stmt.stmtPtr = 0;
      stmt.stepping = false;
      stmt.iterEpoch += 1;
      stmt.dbCtx = null;
    }
    st.statements.clear();
    if (st.sessionMgr) {
      st.sessionMgr.onDbClose();
      st.sessionMgr = null;
    }
    for (const m of st.aggregateMaps) m.clear();
    st.aggregateMaps.clear();
    st.functionsByKey.clear();
    st.ownedMemPaths.clear();
    st.mainIsDeserialized = false;
    st.authorizer = null;
    st.authHandlerId = 0;
    st.ctx = null;
  }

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

  function requireOpenDbNotAuth(self: unknown): DatabaseState {
    const st = requireOpenDb(self);
    if (st.inAuthorizer > 0) throw authBlockedError();
    return st;
  }

  function prepareSingleStatement(
    dbCtx: InternalDbContext,
    rawSql: string,
  ): { stmtPtr: number; sourceSQL: string } {
    const dbSt = dbCtx.dbState;
    const dbPtr = dbSt.dbPtr;
    if (dbPtr === 0) throw sqliteStateError('database is not open');
    const { rt } = dbCtx;
    const effective = truncateAtNul(rawSql);
    const { ptr: sqlPtr, byteLength } = rt.allocCString(effective);
    const stmtOut = rt.wasm.malloc(4);
    const tailOut = rt.wasm.malloc(4);
    if (!stmtOut || !tailOut) {
      if (stmtOut) rt.wasm.free(stmtOut);
      if (tailOut) rt.wasm.free(tailOut);
      rt.wasm.free(sqlPtr);
      throw fault('EIO', 'SQLite WebAssembly malloc failed', { kind: 'channel' });
    }
    const savedPending = dbSt.pendingError;
    dbSt.pendingError = NO_PENDING_ERROR;
    try {
      const rc = rt.wasm.sqlite3_prepare_v2(dbPtr, sqlPtr, byteLength, stmtOut, tailOut);
      const stmtPtr = rt.u32()[stmtOut >>> 2]!;
      const pending = dbSt.pendingError;
      dbSt.pendingError = savedPending;
      if (pending !== NO_PENDING_ERROR) {
        if (stmtPtr) rt.wasm.sqlite3_finalize(stmtPtr);
        throw pending;
      }
      if (rc !== SQLITE_OK) {
        const err = dbCtx.makeDbError(rc);
        if (stmtPtr) rt.wasm.sqlite3_finalize(stmtPtr);
        throw err;
      }
      if (stmtPtr === 0) {
        return { stmtPtr: 0, sourceSQL: '' };
      }
      const tailPtr = rt.u32()[tailOut >>> 2]!;
      const consumedBytes = Math.max(0, Math.min(byteLength, (tailPtr >>> 0) - (sqlPtr >>> 0)));
      const sourceSQL = utf8Decoder.decode(
        rt.u8().subarray(sqlPtr >>> 0, (sqlPtr >>> 0) + consumedBytes),
      );
      return { stmtPtr, sourceSQL };
    } catch (err) {
      dbSt.pendingError = savedPending;
      throw err;
    } finally {
      rt.wasm.free(tailOut);
      rt.wasm.free(stmtOut);
      rt.wasm.free(sqlPtr);
    }
  }

  function expireAllStatements(st: DatabaseState): void {
    if (!st.ctx || st.dbPtr === 0) return;
    const { rt } = st.ctx;
    for (const stmt of st.statements) {
      if (stmt.stmtPtr !== 0) rt.expireStmt(stmt.stmtPtr);
    }
  }

  function installOrClearAuthorizer(st: DatabaseState): void {
    if (!st.ctx || st.dbPtr === 0) return;
    const { rt } = st.ctx;
    if (st.authorizer === null) {
      if (st.authHandlerId !== 0) {
        rt.uninstallAuthHandler(st.dbPtr, st.authHandlerId);
        st.authHandlerId = 0;
      }
      return;
    }
    if (st.authHandlerId !== 0) return;
    st.authHandlerId = rt.installAuthHandler(st.dbPtr, (code, a1, a2, a3, a4) => {
      const cb = st.authorizer;
      if (!cb || st.suppressAuth > 0) return SQLITE_OK;
      if (st.pendingError !== NO_PENDING_ERROR) return SQLITE_DENY;
      const arg4 = rt.readNullableCString(a4);
      const mgr = st.sessionMgr;
      // Skip DML/reads originating from this manager's own installed tracking triggers.
      if (arg4 !== null && mgr?.isInstalledTrigger(arg4)) return SQLITE_OK;
      const arg1 = rt.readNullableCString(a1);
      const arg2 = rt.readNullableCString(a2);
      if (mgr) {
        const pref = mgr.internalPrefix;
        // Block user SQL from forging/dropping/accessing session internals via standard authorizer codes.
        if (code !== SQLITE_CONSTANTS.SQLITE_SAVEPOINT) {
          if (arg1 !== null && asciiLower(arg1).startsWith(pref)) return SQLITE_DENY;
          if (arg2 !== null && asciiLower(arg2).startsWith(pref)) return SQLITE_DENY;
        }
      }
      const arg3 = rt.readNullableCString(a3);
      st.callbackDepth += 1;
      st.inAuthorizer += 1;
      try {
        return invokeSqliteAuthorizerRaw(cb, code, arg1, arg2, arg3, arg4);
      } catch (err) {
        if (st.pendingError === NO_PENDING_ERROR) st.pendingError = err;
        return SQLITE_DENY;
      } finally {
        st.inAuthorizer -= 1;
        st.callbackDepth -= 1;
      }
    });
  }

  function registerDbFunctionSlots(st: DatabaseState, entry: RegisteredUdfEntry): void {
    const dbCtx = st.ctx!;
    const { rt } = dbCtx;
    const newSlots =
      entry.scalarSlot !== 0 ? [entry.scalarSlot] : [entry.stepSlot, entry.finalSlot];
    if (st.sessionMgr && asciiLower(entry.name).startsWith(st.sessionMgr.internalPrefix)) {
      for (const s of newSlots) rt.removeFunction(s);
      throw sqliteErrorFromCode(SQLITE_ERROR, 'unable to override internal session function');
    }
    let namePtr = 0;
    try {
      namePtr = rt.allocCString(entry.name).ptr;
      const rc = rt.wasm.sqlite3_create_function_v2(
        st.dbPtr,
        namePtr,
        entry.nArg,
        entry.eTextRep,
        0,
        entry.scalarSlot,
        entry.stepSlot,
        entry.finalSlot,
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

    const key = `${asciiLower(entry.name)}:${entry.nArg}`;
    const prev = st.functionsByKey.get(key);
    if (prev) {
      const prevSlots = prev.scalarSlot !== 0 ? [prev.scalarSlot] : [prev.stepSlot, prev.finalSlot];
      for (const s of prevSlots) rt.removeFunction(s);
      if (prev.accumulators) {
        prev.accumulators.clear();
        st.aggregateMaps.delete(prev.accumulators);
      }
    }
    if (entry.accumulators) {
      st.aggregateMaps.add(entry.accumulators);
    }
    st.functionsByKey.set(key, entry);
  }

  function openRawDb(rt: SqliteWasmRuntime, location: string, flags: number): number {
    const { ptr: namePtr } = rt.allocCString(location);
    const dbOutPtr = rt.wasm.malloc(4);
    if (!dbOutPtr) {
      rt.wasm.free(namePtr);
      throw fault('EIO', 'SQLite WebAssembly malloc failed', { kind: 'channel' });
    }
    try {
      const rc = rt.wasm.sqlite3_open_v2(namePtr, dbOutPtr, flags, 0);
      const dbPtr = rt.u32()[dbOutPtr >>> 2]!;
      if (rc !== SQLITE_OK) {
        const ext = dbPtr ? rt.getExtendedErrcode(dbPtr, rc) : rc;
        const msg = dbPtr
          ? rt.readCString(rt.wasm.sqlite3_errmsg(dbPtr))
          : 'unable to open database file';
        if (dbPtr) rt.wasm.sqlite3_close_v2(dbPtr);
        throw sqliteErrorFromCode(ext, msg);
      }
      return dbPtr;
    } finally {
      rt.wasm.free(namePtr);
      rt.wasm.free(dbOutPtr);
    }
  }

  function runWithDefaultLimits<T>(rt: SqliteWasmRuntime, dbPtr: number, fn: () => T): T {
    if (dbPtr === 0 || rt.poisoned) return fn();
    let saved: Array<[number, number]> | null = null;
    for (let i = 0; i < LIMIT_DEFAULTS.length; i += 1) {
      const cur = rt.getLimit(dbPtr, i);
      const def = LIMIT_DEFAULTS[i]!;
      if (cur < def) {
        if (saved === null) saved = [];
        saved.push([i, cur]);
        rt.setLimit(dbPtr, i, def);
      }
    }
    if (saved === null) return fn();
    try {
      return fn();
    } finally {
      if (!rt.poisoned) {
        for (const [idx, val] of saved) rt.setLimit(dbPtr, idx, val);
      }
    }
  }

  function execInternalRaw(rt: SqliteWasmRuntime, dbPtr: number, pragmaSql: string): number {
    return runWithDefaultLimits(rt, dbPtr, () => {
      const { ptr } = rt.allocCString(pragmaSql);
      try {
        return rt.wasm.sqlite3_exec(dbPtr, ptr, 0, 0, 0);
      } finally {
        rt.wasm.free(ptr);
      }
    });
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
    const dbPtr = openRawDb(rt, st.locationPath, flags);
    try {
      rt.verifyDbLayout(dbPtr);
    } catch (err) {
      rt.wasm.sqlite3_close_v2(dbPtr);
      throw err;
    }

    st.dbPtr = dbPtr;
    st.defensive = st.config.defensive;
    st.extensionEnabled = st.config.allowExtension;
    st.authorizer = null;
    st.authHandlerId = 0;
    st.suppressAuth = 0;
    st.pendingError = NO_PENDING_ERROR;
    st.mainIsDeserialized = false;
    liveDbStates.add(st);

    if (st.config.timeout > 0) {
      execInternalRaw(rt, dbPtr, `PRAGMA busy_timeout = ${st.config.timeout};`);
    }
    execInternalRaw(
      rt,
      dbPtr,
      `PRAGMA foreign_keys = ${st.config.enableForeignKeyConstraints ? 'ON' : 'OFF'};`,
    );
    if (st.config.enableDoubleQuotedStringLiterals) {
      rt.setDbFlag(dbPtr, SQLITE_FLAG_DQS, true);
    }
    if (st.defensive) {
      rt.setDbFlag(dbPtr, SQLITE_FLAG_DEFENSIVE, true);
    }
    for (let i = 0; i < LIMIT_KEYS.length; i += 1) {
      const lv = st.config.limits[i];
      if (lv !== undefined) rt.setLimit(dbPtr, i, lv);
    }

    const withSuppressedAuth = <T>(fn: () => T): T => {
      st.suppressAuth += 1;
      const curPtr = st.dbPtr;
      let saved: Array<[number, number]> | null = null;
      if (curPtr !== 0 && !rt.poisoned) {
        for (let i = 0; i < LIMIT_DEFAULTS.length; i += 1) {
          const cur = rt.getLimit(curPtr, i);
          const def = LIMIT_DEFAULTS[i]!;
          if (cur < def) {
            if (saved === null) saved = [];
            saved.push([i, cur]);
            rt.setLimit(curPtr, i, def);
          }
        }
      }
      try {
        return fn();
      } finally {
        if (saved !== null && !rt.poisoned && st.dbPtr === curPtr) {
          for (const [idx, val] of saved) rt.setLimit(curPtr, idx, val);
        }
        st.suppressAuth -= 1;
      }
    };

    const ctx: InternalDbContext = {
      rt,
      dbState: st,
      get dbPtr(): number {
        return st.dbPtr;
      },
      stmtDefaults: {
        readBigInts: st.config.readBigInts,
        returnArrays: st.config.returnArrays,
        allowBareNamed: st.config.allowBareNamedParameters,
        allowUnknownNamed: st.config.allowUnknownNamedParameters,
      },
      consumePendingError: () => {
        const err = st.pendingError;
        st.pendingError = NO_PENDING_ERROR;
        return err;
      },
      makeDbError: (rc: number): Error => {
        const ptr = st.dbPtr;
        if (ptr === 0 || rt.poisoned) {
          return sqliteErrorFromCode(rc, SQLITE_ERROR_STRINGS.get(rc & 0xff) ?? 'SQL logic error');
        }
        const ext = rt.getExtendedErrcode(ptr, rc);
        const msg = rt.readCString(rt.wasm.sqlite3_errmsg(ptr));
        return sqliteErrorFromCode(ext, msg || 'SQL logic error');
      },
      throwDbError: (rc: number): never => {
        throw ctx.makeDbError(rc);
      },
      clearAggregatesForStmt: (stmtPtr: number) => {
        for (const map of st.aggregateMaps) {
          if (map.size === 0) continue;
          for (const [pMem, entry] of map) {
            if (entry.ownerStmt === stmtPtr) map.delete(pMem);
          }
        }
      },
      queryPragmaRows: (pragmaSql: string): Array<Record<string, unknown>> =>
        withSuppressedAuth(() => {
          const curDb = st.dbPtr;
          if (curDb === 0 || rt.poisoned) return [];
          const { ptr: sqlPtr, byteLength } = rt.allocCString(pragmaSql);
          const stmtOut = rt.wasm.malloc(4);
          if (!stmtOut) {
            rt.wasm.free(sqlPtr);
            return [];
          }
          let sPtr = 0;
          try {
            const rc = rt.wasm.sqlite3_prepare_v2(curDb, sqlPtr, byteLength, stmtOut, 0);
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
        }),
      beforeSessionStatement: (sql?: string): void => {
        if (!st.sessionMgr || st.dbPtr === 0) return;
        withSuppressedAuth(() => {
          st.sessionMgr?.beforeStatement(sql);
        });
      },
      afterSessionStatement: (): void => {
        if (!st.sessionMgr || st.dbPtr === 0 || rt.poisoned) return;
        withSuppressedAuth(() => {
          st.sessionMgr?.afterStatement();
        });
      },
      withSuppressedAuth,
    };
    st.ctx = ctx;
  }

  function getOrCreateSessionManager(st: DatabaseState): SqliteSessionManager {
    if (st.sessionMgr) return st.sessionMgr;
    const dbCtx = st.ctx!;
    const { rt } = dbCtx;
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
      isDbOpen: () => st.dbPtr !== 0 && !rt.poisoned,
      isReadOnly: () => st.config.readOnly && !st.mainIsDeserialized,
      isInTransaction: () => st.dbPtr !== 0 && rt.wasm.sqlite3_get_autocommit(st.dbPtr) === 0,
      isInAuthorizer: () => st.inAuthorizer > 0,
      withSuppressedAuth: <T>(fn: () => T): T => dbCtx.withSuppressedAuth(fn),
      withCallback: <T>(fn: () => T): T => {
        st.callbackDepth += 1;
        try {
          return fn();
        } finally {
          st.callbackDepth -= 1;
        }
      },
      hasDeferredFkViolations: () => st.dbPtr !== 0 && rt.hasDeferredFkViolations(st.dbPtr),
      clearDeferredFkViolations: () => {
        if (st.dbPtr !== 0) rt.clearDeferredFkViolations(st.dbPtr);
      },
      execRaw: (sql: string): number => {
        if (st.dbPtr === 0) return SQLITE_ERROR;
        return runWithDefaultLimits(rt, st.dbPtr, () => {
          const { ptr } = rt.allocCString(sql);
          const saved = st.pendingError;
          st.pendingError = NO_PENDING_ERROR;
          try {
            const rc = rt.wasm.sqlite3_exec(st.dbPtr, ptr, 0, 0, 0);
            const hadPending = st.pendingError !== NO_PENDING_ERROR;
            st.pendingError = saved;
            if (hadPending && rc === SQLITE_OK) return SQLITE_AUTH;
            return rc;
          } catch (err) {
            st.pendingError = saved;
            throw err;
          } finally {
            rt.wasm.free(ptr);
          }
        });
      },
      errmsg: (): string =>
        st.dbPtr !== 0 ? rt.readCString(rt.wasm.sqlite3_errmsg(st.dbPtr)) : '',
      queryPragmaRows: (sql: string) => dbCtx.queryPragmaRows(sql),
      prepareRaw: (sql: string): { stmtPtr: number; rc: number } => {
        if (st.dbPtr === 0) return { stmtPtr: 0, rc: SQLITE_ERROR };
        return runWithDefaultLimits(rt, st.dbPtr, () => {
          const { ptr: sqlPtr, byteLength } = rt.allocCString(sql);
          const stmtOut = rt.wasm.malloc(4);
          if (!stmtOut) {
            rt.wasm.free(sqlPtr);
            return { stmtPtr: 0, rc: SQLITE_ERROR };
          }
          const saved = st.pendingError;
          st.pendingError = NO_PENDING_ERROR;
          try {
            let rc = rt.wasm.sqlite3_prepare_v2(st.dbPtr, sqlPtr, byteLength, stmtOut, 0);
            let stmtPtr = rt.u32()[stmtOut >>> 2]!;
            const hadPending = st.pendingError !== NO_PENDING_ERROR;
            st.pendingError = saved;
            if (hadPending && rc === SQLITE_OK) {
              if (stmtPtr) rt.wasm.sqlite3_finalize(stmtPtr);
              stmtPtr = 0;
              rc = SQLITE_AUTH;
            }
            return { stmtPtr, rc };
          } catch (err) {
            st.pendingError = saved;
            throw err;
          } finally {
            rt.wasm.free(stmtOut);
            rt.wasm.free(sqlPtr);
          }
        });
      },
      stepRaw: (stmtPtr: number): number => {
        if (st.dbPtr === 0) return SQLITE_ERROR;
        return runWithDefaultLimits(rt, st.dbPtr, () => {
          const saved = st.pendingError;
          st.pendingError = NO_PENDING_ERROR;
          st.steppingStack.push(stmtPtr);
          try {
            const rc = rt.wasm.sqlite3_step(stmtPtr);
            const hadPending = st.pendingError !== NO_PENDING_ERROR;
            st.pendingError = saved;
            if (hadPending && (rc === SQLITE_ROW || rc === SQLITE_DONE || rc === SQLITE_OK)) {
              return SQLITE_AUTH;
            }
            return rc;
          } catch (err) {
            st.pendingError = saved;
            throw err;
          } finally {
            st.steppingStack.pop();
          }
        });
      },
      finalizeRaw: (stmtPtr: number): void => {
        if (stmtPtr !== 0 && st.dbPtr !== 0) {
          dbCtx.clearAggregatesForStmt(stmtPtr);
          rt.wasm.sqlite3_finalize(stmtPtr);
        }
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
            const ptr = rt.allocBytes(val.bytes);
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
            const ptr = rt.allocBytes(val.bytes);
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
        const slot = rt.addFunction((cx, argc, argv) => {
          handler(cx, argc, argv);
          return undefined;
        }, 'viii');
        const { ptr: fnNamePtr } = rt.allocCString(name);
        try {
          const rc = rt.wasm.sqlite3_create_function_v2(
            st.dbPtr,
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
        const ptr = rt.allocBytes(bytes);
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

  function writeUdfBlob(rt: SqliteWasmRuntime, cx: number, bytes: Uint8Array): void {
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
      let bytes: Uint8Array;
      try {
        bytes =
          result.byteLength === 0
            ? new Uint8Array(0)
            : new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
      } catch {
        bytes = new Uint8Array(0);
      }
      writeUdfBlob(rt, cx, bytes);
      return;
    }
    if (isArrayBufferLike(result)) {
      let bytes: Uint8Array;
      try {
        bytes = result.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(result);
      } catch {
        bytes = new Uint8Array(0);
      }
      writeUdfBlob(rt, cx, bytes);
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
    if (rt.poisoned) return;
    const { ptr, byteLength } = rt.allocCString(message);
    try {
      rt.wasm.sqlite3_result_error(cx, ptr, byteLength);
    } finally {
      rt.wasm.free(ptr);
    }
  }

  function createLimitsObject(st: DatabaseState): Record<string, number> {
    const obj: Record<string, number> = {};
    for (let i = 0; i < LIMIT_KEYS.length; i += 1) {
      const key = LIMIT_KEYS[i]!;
      Object.defineProperty(obj, key, {
        enumerable: true,
        configurable: false,
        get: (): number => {
          if (st.dbPtr === 0 || !st.ctx) throw sqliteStateError('database is not open');
          return st.ctx.rt.getLimit(st.dbPtr, i);
        },
        set: (value: unknown): void => {
          if (st.dbPtr === 0 || !st.ctx) throw sqliteStateError('database is not open');
          if (st.inAuthorizer > 0) throw authBlockedError();
          if (value === Number.POSITIVE_INFINITY) {
            st.ctx.rt.setLimit(st.dbPtr, i, LIMIT_DEFAULTS[i]!);
            return;
          }
          if (!isInt32Number(value)) {
            throw sqliteTypeError(
              'ERR_INVALID_ARG_TYPE',
              'Limit value must be a non-negative integer or Infinity.',
            );
          }
          if (value < 0) {
            throw sqliteRangeError('Limit value must be non-negative.');
          }
          st.ctx.rt.setLimit(st.dbPtr, i, value);
        },
      });
    }
    return obj;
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
      extensionEnabled: config.allowExtension,
      authorizer: null,
      authHandlerId: 0,
      suppressAuth: 0,
      inAuthorizer: 0,
      callbackDepth: 0,
      dbPtr: 0,
      pendingError: NO_PENDING_ERROR,
      statements: new Set(),
      steppingStack: [],
      functionsByKey: new Map(),
      aggregateMaps: new Set(),
      ownedMemPaths: new Set(),
      mainIsDeserialized: false,
      sessionMgr: null,
      ctx: null,
    };
    dbStates.set(this, state);
    const limitsObj = createLimitsObject(state);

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
      limits: {
        enumerable: true,
        configurable: false,
        get: () => limitsObj,
      },
      [Symbol.for('sqlite-type')]: {
        value: 'node:sqlite',
        writable: true,
        enumerable: true,
        configurable: true,
      },
    });

    if (config.open) {
      openDatabaseState(state);
    }
  }

  function closeOpenState(st: DatabaseState): void {
    const dbCtx = st.ctx!;
    const { rt } = dbCtx;
    for (const stmt of [...st.statements]) {
      finalizeStmtState(stmt, false);
    }
    st.statements.clear();
    if (st.sessionMgr) {
      st.sessionMgr.onDbClose();
      st.sessionMgr = null;
    }
    for (const map of st.aggregateMaps) map.clear();
    st.aggregateMaps.clear();
    if (st.authHandlerId !== 0) {
      rt.uninstallAuthHandler(st.dbPtr, st.authHandlerId);
      st.authHandlerId = 0;
    }
    st.authorizer = null;
    for (const entry of st.functionsByKey.values()) {
      const slots = entry.scalarSlot !== 0 ? [entry.scalarSlot] : [entry.stepSlot, entry.finalSlot];
      for (const slot of slots) rt.removeFunction(slot);
    }
    st.functionsByKey.clear();
    const rc = rt.wasm.sqlite3_close_v2(st.dbPtr);
    if (rc !== SQLITE_OK) {
      dbCtx.throwDbError(rc);
    }
    st.dbPtr = 0;
    st.ctx = null;
    st.mainIsDeserialized = false;
    liveDbStates.delete(st);
    for (const mp of st.ownedMemPaths) rt.deleteMemFile(mp);
    st.ownedMemPaths.clear();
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

  function findAttachedSchema(
    dbCtx: InternalDbContext,
    name: string,
  ): { name: string; file: string } | null {
    const lowered = asciiLower(name);
    const rows = dbCtx.queryPragmaRows('PRAGMA database_list');
    for (const r of rows) {
      if (typeof r.name === 'string' && asciiLower(r.name) === lowered) {
        return { name: r.name, file: typeof r.file === 'string' ? r.file : '' };
      }
    }
    return null;
  }

  function anyStatementStepping(st: DatabaseState): boolean {
    if (st.steppingStack.length > 0) return true;
    for (const s of st.statements) {
      if (s.stepping) return true;
    }
    return false;
  }

  function anyStatementExecuting(st: DatabaseState): boolean {
    if (st.steppingStack.length > 0) return true;
    for (const s of st.statements) {
      if (s.executing > 0) return true;
    }
    return false;
  }

  // Fallback logical copy used for `temp` and for in-transaction / mid-iteration serialize.
  function logicalCopySchemaToMemFile(
    dbCtx: InternalDbContext,
    schemaName: string,
    destMemPath: string,
    excludeInternalTemp: boolean,
  ): void {
    const { rt } = dbCtx;
    const srcDb = dbCtx.dbState.dbPtr;
    const qSchema = quoteIdent(schemaName);
    const masterRows = dbCtx.queryPragmaRows(
      `SELECT type, name, tbl_name, sql FROM ${qSchema}.sqlite_master ORDER BY rowid ASC`,
    );
    const vtabs = new Set<string>();
    const tables: Array<{ name: string; sql: string; virtual: boolean }> = [];
    const postDdl: string[] = [];
    const internalTempPrefix = excludeInternalTemp
      ? (dbCtx.dbState.sessionMgr?.internalPrefix ?? null)
      : null;
    for (const r of masterRows) {
      const typ = typeof r.type === 'string' ? r.type : '';
      const nm = typeof r.name === 'string' ? r.name : '';
      const sql = typeof r.sql === 'string' ? r.sql : '';
      if (!nm || !sql) continue;
      if (internalTempPrefix !== null && nm.startsWith(internalTempPrefix)) continue;
      if (asciiLower(nm).startsWith('sqlite_')) continue;
      if (typ === 'table') {
        const isVirt = /^\s*create\s+virtual\s+table\b/i.test(sql);
        if (isVirt) vtabs.add(asciiLower(nm));
        tables.push({ name: nm, sql, virtual: isVirt });
      } else if (typ === 'index' || typ === 'view' || typ === 'trigger') {
        postDdl.push(sql);
      }
    }
    const ftsSuffixes = ['_data', '_idx', '_content', '_docsize', '_config'];
    const isShadow = (nm: string): boolean => {
      const ln = asciiLower(nm);
      for (const suf of ftsSuffixes) {
        if (ln.endsWith(suf) && vtabs.has(ln.slice(0, -suf.length))) return true;
      }
      return false;
    };

    const destDb = openRawDb(rt, destMemPath, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    try {
      execInternalRaw(rt, destDb, 'PRAGMA foreign_keys = OFF;');
      const psRows = dbCtx.queryPragmaRows(`PRAGMA ${qSchema}.page_size`);
      const ps = psRows[0]?.page_size;
      if (typeof ps === 'number' && ps > 0) {
        execInternalRaw(rt, destDb, `PRAGMA page_size = ${ps};`);
      }
      const beginRc = execInternalRaw(rt, destDb, 'BEGIN;');
      if (beginRc !== SQLITE_OK) {
        throw sqliteErrorFromCode(beginRc, rt.readCString(rt.wasm.sqlite3_errmsg(destDb)));
      }
      const lowerTableNames = new Set(tables.map((t) => asciiLower(t.name)));
      if (tables.length === 0 && postDdl.length === 0) {
        execInternalRaw(rt, destDb, 'CREATE TABLE __ib_empty(x); DROP TABLE __ib_empty;');
      }
      for (const tbl of tables) {
        if (!tbl.virtual && isShadow(tbl.name)) continue;
        const rc = execInternalRaw(rt, destDb, tbl.sql);
        if (rc !== SQLITE_OK) {
          throw sqliteErrorFromCode(rc, rt.readCString(rt.wasm.sqlite3_errmsg(destDb)));
        }
      }
      for (const tbl of tables) {
        if (!tbl.virtual && isShadow(tbl.name)) continue;
        const info = dbCtx.queryPragmaRows(`PRAGMA ${qSchema}.table_info(${quoteIdent(tbl.name)})`);
        const cols = info.map((c) => c.name).filter((n): n is string => typeof n === 'string');
        if (cols.length === 0) continue;
        const lowerCols = new Set(cols.map((c) => asciiLower(c)));
        let rowidAlias: string | null = null;
        if (!tbl.virtual && !/\bwithout\s+rowid\b/i.test(tbl.sql)) {
          const ipk =
            info.filter((c) => Number(c.pk ?? 0) > 0).length === 1 &&
            info.some(
              (c) =>
                Number(c.pk ?? 0) === 1 &&
                typeof c.type === 'string' &&
                asciiLower(c.type.trim()) === 'integer',
            );
          if (!ipk) {
            for (const cand of ['rowid', '_rowid_', 'oid']) {
              if (!lowerCols.has(cand)) {
                rowidAlias = cand;
                break;
              }
            }
          }
        } else if (tbl.virtual && !lowerCols.has('rowid')) {
          rowidAlias = 'rowid';
        }
        const insCols = rowidAlias !== null ? [rowidAlias, ...cols] : cols;
        const selList = insCols.map((c) => quoteIdent(c)).join(', ');
        const selSql = `SELECT ${selList} FROM ${qSchema}.${quoteIdent(tbl.name)}`;
        const insSql = `INSERT INTO main.${quoteIdent(tbl.name)} (${selList}) VALUES (${new Array<string>(insCols.length).fill('?').join(', ')})`;
        copyRowsBetweenDbs(rt, srcDb, selSql, destDb, insSql, insCols.length);
      }
      // Preserve AUTOINCREMENT counters when present.
      const hasSeq = masterRows.some(
        (r) => typeof r.name === 'string' && asciiLower(r.name) === 'sqlite_sequence',
      );
      if (hasSeq) {
        execInternalRaw(rt, destDb, 'DELETE FROM sqlite_sequence;');
        copyRowsBetweenDbs(
          rt,
          srcDb,
          `SELECT name, seq FROM ${qSchema}.sqlite_sequence`,
          destDb,
          'INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)',
          2,
        );
      }
      for (const ddl of postDdl) {
        const rc = execInternalRaw(rt, destDb, ddl);
        if (rc !== SQLITE_OK) {
          // Temp triggers/views may reference main-db objects absent from isolated output.
          if (
            excludeInternalTemp &&
            lowerTableNames.size >= 0 &&
            /^\s*create\s+(?:trigger|view)\b/i.test(ddl)
          ) {
            continue;
          }
          throw sqliteErrorFromCode(rc, rt.readCString(rt.wasm.sqlite3_errmsg(destDb)));
        }
      }
      const uv = dbCtx.queryPragmaRows(`PRAGMA ${qSchema}.user_version`)[0]?.user_version;
      if (typeof uv === 'number' && Number.isInteger(uv)) {
        execInternalRaw(rt, destDb, `PRAGMA user_version = ${uv};`);
      }
      const aid = dbCtx.queryPragmaRows(`PRAGMA ${qSchema}.application_id`)[0]?.application_id;
      if (typeof aid === 'number' && Number.isInteger(aid)) {
        execInternalRaw(rt, destDb, `PRAGMA application_id = ${aid};`);
      }
      const cmtRc = execInternalRaw(rt, destDb, 'COMMIT;');
      if (cmtRc !== SQLITE_OK) {
        throw sqliteErrorFromCode(cmtRc, rt.readCString(rt.wasm.sqlite3_errmsg(destDb)));
      }
      // Force page 1 materialization for an empty schema.
      execInternalRaw(rt, destDb, 'VACUUM;');
    } finally {
      rt.wasm.sqlite3_close_v2(destDb);
    }
  }

  function copyRowsBetweenDbs(
    rt: SqliteWasmRuntime,
    srcDb: number,
    selSql: string,
    destDb: number,
    insSql: string,
    colCount: number,
  ): void {
    const out = rt.wasm.malloc(4);
    if (!out) throw fault('EIO', 'SQLite WebAssembly malloc failed', { kind: 'channel' });
    let selStmt = 0;
    let insStmt = 0;
    const sel = rt.allocCString(selSql);
    const ins = rt.allocCString(insSql);
    try {
      const src = rt.wasm.sqlite3_prepare_v2(srcDb, sel.ptr, sel.byteLength, out, 0);
      selStmt = rt.u32()[out >>> 2]!;
      if (src !== SQLITE_OK || !selStmt) {
        throw sqliteErrorFromCode(
          src || SQLITE_ERROR,
          rt.readCString(rt.wasm.sqlite3_errmsg(srcDb)),
        );
      }
      const irc = rt.wasm.sqlite3_prepare_v2(destDb, ins.ptr, ins.byteLength, out, 0);
      insStmt = rt.u32()[out >>> 2]!;
      if (irc !== SQLITE_OK || !insStmt) {
        throw sqliteErrorFromCode(
          irc || SQLITE_ERROR,
          rt.readCString(rt.wasm.sqlite3_errmsg(destDb)),
        );
      }
      while (true) {
        const stepRc = rt.wasm.sqlite3_step(selStmt);
        if (stepRc === SQLITE_DONE) break;
        if (stepRc !== SQLITE_ROW) {
          throw sqliteErrorFromCode(stepRc, rt.readCString(rt.wasm.sqlite3_errmsg(srcDb)));
        }
        for (let c = 0; c < colCount; c += 1) {
          const t = rt.wasm.sqlite3_column_type(selStmt, c);
          let brc = SQLITE_OK;
          if (t === SQLITE_NULL) {
            brc = rt.wasm.sqlite3_bind_null(insStmt, c + 1);
          } else if (t === SQLITE_INTEGER) {
            brc = rt.wasm.sqlite3_bind_int64(
              insStmt,
              c + 1,
              rt.wasm.sqlite3_column_int64(selStmt, c),
            );
          } else if (t === SQLITE_FLOAT) {
            brc = rt.wasm.sqlite3_bind_double(
              insStmt,
              c + 1,
              rt.wasm.sqlite3_column_double(selStmt, c),
            );
          } else if (t === SQLITE_TEXT) {
            const p = rt.wasm.sqlite3_column_text(selStmt, c);
            const len = rt.wasm.sqlite3_column_bytes(selStmt, c);
            if (p && len > 0) {
              brc = rt.wasm.sqlite3_bind_text(insStmt, c + 1, p, len, SQLITE_TRANSIENT);
            } else {
              const ep = rt.allocBytes(new Uint8Array(0));
              try {
                brc = rt.wasm.sqlite3_bind_text(insStmt, c + 1, ep, 0, SQLITE_TRANSIENT);
              } finally {
                rt.wasm.free(ep);
              }
            }
          } else if (t === SQLITE_BLOB) {
            const p = rt.wasm.sqlite3_column_blob(selStmt, c);
            const len = rt.wasm.sqlite3_column_bytes(selStmt, c);
            if (p && len > 0) {
              brc = rt.wasm.sqlite3_bind_blob(insStmt, c + 1, p, len, SQLITE_TRANSIENT);
            } else {
              const ep = rt.allocBytes(new Uint8Array(0));
              try {
                brc = rt.wasm.sqlite3_bind_blob(insStmt, c + 1, ep, 0, SQLITE_TRANSIENT);
              } finally {
                rt.wasm.free(ep);
              }
            }
          }
          if (brc !== SQLITE_OK) {
            throw sqliteErrorFromCode(brc, rt.readCString(rt.wasm.sqlite3_errmsg(destDb)));
          }
        }
        const ir = rt.wasm.sqlite3_step(insStmt);
        if (ir !== SQLITE_DONE) {
          throw sqliteErrorFromCode(ir, rt.readCString(rt.wasm.sqlite3_errmsg(destDb)));
        }
        rt.wasm.sqlite3_reset(insStmt);
        rt.wasm.sqlite3_clear_bindings(insStmt);
      }
    } finally {
      if (insStmt) rt.wasm.sqlite3_finalize(insStmt);
      if (selStmt) rt.wasm.sqlite3_finalize(selStmt);
      rt.wasm.free(ins.ptr);
      rt.wasm.free(sel.ptr);
      rt.wasm.free(out);
    }
  }

  function snapshotSchemaBytes(
    st: DatabaseState,
    schemaName: string,
    excludeInternalTemp: boolean,
  ): Uint8Array {
    const dbCtx = st.ctx!;
    const { rt } = dbCtx;
    return dbCtx.withSuppressedAuth(() => {
      const memPath = rt.createMemPath();
      try {
        const isTemp = asciiLower(schemaName) === 'temp';
        const canVacuum =
          !isTemp && rt.wasm.sqlite3_get_autocommit(st.dbPtr) !== 0 && !anyStatementStepping(st);
        if (canVacuum) {
          const prevAttach = rt.getLimit(st.dbPtr, 7);
          if (prevAttach < LIMIT_DEFAULTS[7]!) rt.setLimit(st.dbPtr, 7, LIMIT_DEFAULTS[7]!);
          let rc: number;
          try {
            rc = execInternalRaw(
              rt,
              st.dbPtr,
              `VACUUM ${quoteIdent(schemaName)} INTO ${quoteLiteral(memPath)}`,
            );
          } finally {
            if (prevAttach < LIMIT_DEFAULTS[7]!) rt.setLimit(st.dbPtr, 7, prevAttach);
          }
          if (rc === SQLITE_OK) {
            const bytes = rt.readMemFile(memPath);
            if (bytes && bytes.byteLength > 0) return bytes;
          }
          rt.deleteMemFile(memPath);
        }
        logicalCopySchemaToMemFile(dbCtx, schemaName, memPath, excludeInternalTemp);
        const bytes = rt.readMemFile(memPath);
        if (!bytes || bytes.byteLength === 0) {
          throw sqliteErrorFromCode(SQLITE_ERROR, 'failed to serialize database');
        }
        return bytes;
      } finally {
        rt.deleteMemFile(memPath);
      }
    });
  }

  function parsePrepareOptions(
    options: unknown,
    defaults: StatementDefaults,
  ): StatementDefaults | undefined {
    if (options === undefined) return undefined;
    const rec = toOptionRecord(options);
    return {
      readBigInts: validateBooleanOption(rec, 'readBigInts', defaults.readBigInts),
      returnArrays: validateBooleanOption(rec, 'returnArrays', defaults.returnArrays),
      allowBareNamed: validateBooleanOption(
        rec,
        'allowBareNamedParameters',
        defaults.allowBareNamed,
      ),
      allowUnknownNamed: validateBooleanOption(
        rec,
        'allowUnknownNamedParameters',
        defaults.allowUnknownNamed,
      ),
    };
  }

  function invokeDirectAuthCheck(
    st: DatabaseState,
    actionCode: number,
    arg1: string | null,
    arg2: string | null,
    dbName: string | null,
  ): 0 | 2 {
    const cb = st.authorizer;
    if (!cb || st.suppressAuth > 0) return SQLITE_OK;
    st.callbackDepth += 1;
    st.inAuthorizer += 1;
    let res: 0 | 1 | 2;
    try {
      res = invokeSqliteAuthorizerRaw(cb, actionCode, arg1, arg2, dbName, null);
    } finally {
      st.inAuthorizer -= 1;
      st.callbackDepth -= 1;
    }
    if (res === SQLITE_DENY) {
      throw sqliteErrorFromCode(SQLITE_AUTH, 'not authorized');
    }
    return res;
  }

  function finalizeAllStatements(st: DatabaseState): void {
    for (const stmt of [...st.statements]) {
      finalizeStmtState(stmt, false);
    }
    st.statements.clear();
  }

  function deserializeMain(st: DatabaseState, bytes: Uint8Array): void {
    const dbCtx = st.ctx!;
    const { rt } = dbCtx;
    const oldDbPtr = st.dbPtr;

    // Save non-main, non-temp attached schemas so reopening preserves attachments.
    const dbList = dbCtx.queryPragmaRows('PRAGMA database_list');
    const extras: Array<{ name: string; file: string; owned: boolean }> = [];
    const savedLimits = LIMIT_KEYS.map((_k, i) => rt.getLimit(oldDbPtr, i));
    const fkOn = Number(dbCtx.queryPragmaRows('PRAGMA foreign_keys')[0]?.foreign_keys ?? 1) === 1;
    const timeoutVal = Number(
      dbCtx.queryPragmaRows('PRAGMA busy_timeout')[0]?.timeout ?? st.config.timeout,
    );
    const recTrigOn =
      Number(dbCtx.queryPragmaRows('PRAGMA recursive_triggers')[0]?.recursive_triggers ?? 0) === 1;

    const stagedMemPaths: string[] = [];
    const mainMem = rt.createMemPath(bytes);
    stagedMemPaths.push(mainMem);

    let tempBytes: Uint8Array | null = null;
    try {
      for (const r of dbList) {
        const nm = typeof r.name === 'string' ? r.name : '';
        const lf = asciiLower(nm);
        if (lf === 'main') continue;
        if (lf === 'temp') {
          const sessPrefix = st.sessionMgr?.internalPrefix ?? null;
          const tempRows = dbCtx.queryPragmaRows('SELECT name FROM temp.sqlite_master');
          const hasUserTemp = tempRows.some(
            (tr) =>
              typeof tr.name === 'string' &&
              !asciiLower(tr.name).startsWith('sqlite_') &&
              (sessPrefix === null || !tr.name.startsWith(sessPrefix)),
          );
          if (hasUserTemp) {
            tempBytes = snapshotSchemaBytes(st, 'temp', true);
          }
          continue;
        }
        const file = typeof r.file === 'string' ? r.file : '';
        if (file.length === 0) {
          const snap = snapshotSchemaBytes(st, nm, false);
          const mp = rt.createMemPath(snap);
          stagedMemPaths.push(mp);
          extras.push({ name: nm, file: mp, owned: true });
        } else {
          extras.push({ name: nm, file, owned: rt.isMemPath(file) });
        }
      }
    } catch (err) {
      for (const mp of stagedMemPaths) rt.deleteMemFile(mp);
      throw err;
    }

    // Tear down session state and unhook authorizer on old db.
    if (st.sessionMgr) {
      st.sessionMgr.onDbDeserialize();
    }
    if (st.authHandlerId !== 0) {
      rt.uninstallAuthHandler(oldDbPtr, st.authHandlerId);
      st.authHandlerId = 0;
    }
    for (const map of st.aggregateMaps) map.clear();

    // Unmark auto-delete on preserved owned mem files before close unlinks fds.
    const keepOwned = new Set<string>();
    for (const ex of extras) {
      if (ex.owned) {
        keepOwned.add(ex.file);
        rt.setMemAutoDelete(ex.file, null);
      }
    }

    const closeRc = rt.wasm.sqlite3_close_v2(oldDbPtr);
    if (closeRc !== SQLITE_OK) {
      for (const mp of keepOwned) {
        if (st.ownedMemPaths.has(mp)) rt.setMemAutoDelete(mp, st.ownedMemPaths);
      }
      installOrClearAuthorizer(st);
      for (const mp of stagedMemPaths) rt.deleteMemFile(mp);
      dbCtx.throwDbError(closeRc);
    }
    st.dbPtr = 0;

    // Delete previous unreferenced owned mem files (e.g. from prior deserialize of main).
    for (const oldMp of st.ownedMemPaths) {
      if (!keepOwned.has(oldMp)) rt.deleteMemFile(oldMp);
    }
    st.ownedMemPaths.clear();
    st.ownedMemPaths.add(mainMem);
    for (const k of keepOwned) st.ownedMemPaths.add(k);

    let newDbPtr = 0;
    try {
      newDbPtr = openRawDb(rt, mainMem, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
      st.dbPtr = newDbPtr;
      st.mainIsDeserialized = true;
      if (timeoutVal > 0 && Number.isFinite(timeoutVal)) {
        execInternalRaw(rt, newDbPtr, `PRAGMA busy_timeout = ${Math.trunc(timeoutVal)};`);
      }
      execInternalRaw(rt, newDbPtr, `PRAGMA foreign_keys = ${fkOn ? 'ON' : 'OFF'};`);
      if (recTrigOn) execInternalRaw(rt, newDbPtr, 'PRAGMA recursive_triggers = ON;');
      if (st.config.enableDoubleQuotedStringLiterals) {
        rt.setDbFlag(newDbPtr, SQLITE_FLAG_DQS, true);
      }
      for (const entry of st.functionsByKey.values()) {
        const { ptr: np } = rt.allocCString(entry.name);
        try {
          rt.wasm.sqlite3_create_function_v2(
            newDbPtr,
            np,
            entry.nArg,
            entry.eTextRep,
            0,
            entry.scalarSlot,
            entry.stepSlot,
            entry.finalSlot,
            0,
          );
        } finally {
          rt.wasm.free(np);
        }
      }
      for (const ex of extras) {
        const rc = execInternalRaw(
          rt,
          newDbPtr,
          `ATTACH DATABASE ${quoteLiteral(ex.file)} AS ${quoteIdent(ex.name)};`,
        );
        if (rc !== SQLITE_OK) dbCtx.throwDbError(rc);
      }
      if (tempBytes !== null) {
        restoreTempFromBytes(dbCtx, tempBytes);
      }
      if (st.defensive) rt.setDbFlag(newDbPtr, SQLITE_FLAG_DEFENSIVE, true);
      for (let i = 0; i < savedLimits.length; i += 1) {
        rt.setLimit(newDbPtr, i, savedLimits[i]!);
      }
      installOrClearAuthorizer(st);
      for (const mp of st.ownedMemPaths) rt.setMemAutoDelete(mp, st.ownedMemPaths);
    } catch (err) {
      if (st.dbPtr !== 0) {
        rt.wasm.sqlite3_close_v2(st.dbPtr);
        st.dbPtr = 0;
      }
      st.ctx = null;
      liveDbStates.delete(st);
      for (const entry of st.functionsByKey.values()) {
        const slots =
          entry.scalarSlot !== 0 ? [entry.scalarSlot] : [entry.stepSlot, entry.finalSlot];
        for (const s of slots) rt.removeFunction(s);
      }
      st.functionsByKey.clear();
      st.aggregateMaps.clear();
      if (st.sessionMgr) {
        st.sessionMgr.onDbClose();
        st.sessionMgr = null;
      }
      for (const mp of st.ownedMemPaths) rt.deleteMemFile(mp);
      st.ownedMemPaths.clear();
      throw err;
    }
  }

  function restoreTempFromBytes(dbCtx: InternalDbContext, bytes: Uint8Array): void {
    const { rt } = dbCtx;
    const dbPtr = dbCtx.dbState.dbPtr;
    const mp = rt.createMemPath(bytes);
    const srcDb = openRawDb(rt, mp, SQLITE_OPEN_READONLY);
    try {
      const out = rt.wasm.malloc(4);
      if (!out) return;
      const rows: Array<{ type: string; name: string; sql: string }> = [];
      const ms = rt.allocCString(
        "SELECT type, name, sql FROM main.sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid ASC",
      );
      let msStmt = 0;
      try {
        if (rt.wasm.sqlite3_prepare_v2(srcDb, ms.ptr, ms.byteLength, out, 0) === SQLITE_OK) {
          msStmt = rt.u32()[out >>> 2]!;
          while (msStmt && rt.wasm.sqlite3_step(msStmt) === SQLITE_ROW) {
            const getStr = (c: number) => {
              const p = rt.wasm.sqlite3_column_text(msStmt, c);
              const l = rt.wasm.sqlite3_column_bytes(msStmt, c);
              return p && l > 0 ? utf8Decoder.decode(rt.u8().subarray(p >>> 0, (p >>> 0) + l)) : '';
            };
            rows.push({ type: getStr(0), name: getStr(1), sql: getStr(2) });
          }
        }
      } finally {
        if (msStmt) rt.wasm.sqlite3_finalize(msStmt);
        rt.wasm.free(ms.ptr);
        rt.wasm.free(out);
      }
      for (const r of rows) {
        if (r.type !== 'table') continue;
        const tempSql = r.sql.replace(
          /^\s*create\s+(virtual\s+)?table\b/i,
          (_m, virt: string | undefined) =>
            virt ? `CREATE VIRTUAL TABLE temp.` : 'CREATE TEMP TABLE ',
        );
        // For non-virtual tables temp qualifier is in TEMP keyword; skip vtabs if re-create fails.
        let ddl = tempSql;
        if (/^\s*create\s+virtual\s+table\b/i.test(r.sql)) {
          ddl = r.sql.replace(
            /^\s*create\s+virtual\s+table\s+(?:if\s+not\s+exists\s+)?/i,
            'CREATE VIRTUAL TABLE temp.',
          );
        }
        if (execInternalRaw(rt, dbPtr, ddl) !== SQLITE_OK) continue;
        const info = dbCtx.queryPragmaRows(`PRAGMA temp.table_info(${quoteIdent(r.name)})`);
        const cols = info.map((c) => c.name).filter((n): n is string => typeof n === 'string');
        if (cols.length === 0) continue;
        const selList = cols.map((c) => quoteIdent(c)).join(', ');
        try {
          copyRowsBetweenDbs(
            rt,
            srcDb,
            `SELECT ${selList} FROM main.${quoteIdent(r.name)}`,
            dbPtr,
            `INSERT INTO temp.${quoteIdent(r.name)} (${selList}) VALUES (${new Array<string>(cols.length).fill('?').join(', ')})`,
            cols.length,
          );
        } catch {
          // Best-effort temp restoration on deserialize.
        }
      }
      for (const r of rows) {
        if (r.type === 'table') continue;
        const ddl = r.sql.replace(
          /^\s*create\s+(unique\s+)?(index|view|trigger)\b/i,
          (_m, uniq: string | undefined, kind: string) =>
            `CREATE ${uniq ? 'UNIQUE ' : ''}${asciiLower(kind) === 'index' ? 'INDEX' : `TEMP ${kind.toUpperCase()}`}`,
        );
        execInternalRaw(rt, dbPtr, ddl);
      }
    } finally {
      rt.wasm.sqlite3_close_v2(srcDb);
      rt.deleteMemFile(mp);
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
        if (st.callbackDepth > 0 || anyStatementExecuting(st)) {
          throw sqliteStateError('database cannot be closed while in a callback');
        }
        closeOpenState(st);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    exec: {
      value: function exec(this: unknown, sql: unknown): void {
        const st = requireOpenDbNotAuth(this);
        if (typeof sql !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "sql" argument must be a string.');
        }
        const dbCtx = st.ctx!;
        const { rt } = dbCtx;
        const effective = truncateAtNul(sql);
        if (effective.length === 0) return;
        const { ptr: sqlPtr, byteLength } = rt.allocCString(effective);
        const stmtOut = rt.wasm.malloc(4);
        const tailOut = rt.wasm.malloc(4);
        if (!stmtOut || !tailOut) {
          if (stmtOut) rt.wasm.free(stmtOut);
          if (tailOut) rt.wasm.free(tailOut);
          rt.wasm.free(sqlPtr);
          throw fault('EIO', 'SQLite WebAssembly malloc failed', { kind: 'channel' });
        }
        try {
          const endPtr = (sqlPtr >>> 0) + byteLength;
          let curPtr = sqlPtr >>> 0;
          while (curPtr < endPtr && st.dbPtr !== 0) {
            const needHooks = st.sessionMgr?.needsHooks() ?? false;
            let ranBefore = false;
            if (needHooks) {
              const u8 = rt.u8();
              const nonTrivia = skipLeadingTriviaBytes(u8, curPtr, endPtr);
              if (nonTrivia >= endPtr) break;
              const isAlter = isAlterTableBytes(u8, nonTrivia, endPtr);
              dbCtx.beforeSessionStatement(isAlter ? 'ALTER TABLE' : '');
              ranBefore = true;
            }
            const saved = st.pendingError;
            st.pendingError = NO_PENDING_ERROR;
            let rc: number;
            let stmtPtr = 0;
            let nextPtr = endPtr;
            try {
              rc = rt.wasm.sqlite3_prepare_v2(st.dbPtr, curPtr, endPtr - curPtr, stmtOut, tailOut);
              stmtPtr = rt.u32()[stmtOut >>> 2]!;
              const pending = st.pendingError;
              st.pendingError = saved;
              if (pending !== NO_PENDING_ERROR) {
                if (stmtPtr) rt.wasm.sqlite3_finalize(stmtPtr);
                stmtPtr = 0;
                throw pending;
              }
              if (rc !== SQLITE_OK) {
                const err = dbCtx.makeDbError(rc);
                if (stmtPtr) rt.wasm.sqlite3_finalize(stmtPtr);
                stmtPtr = 0;
                throw err;
              }
              const tail = rt.u32()[tailOut >>> 2]! >>> 0;
              nextPtr = tail > curPtr && tail <= endPtr ? tail : endPtr;
              if (stmtPtr !== 0) {
                try {
                  while (stepRawTracked(dbCtx, stmtPtr) === SQLITE_ROW) {
                    // Drain result rows as sqlite3_exec does.
                  }
                } finally {
                  dbCtx.clearAggregatesForStmt(stmtPtr);
                  rt.wasm.sqlite3_finalize(stmtPtr);
                  stmtPtr = 0;
                }
              }
            } catch (err) {
              st.pendingError = saved;
              if (ranBefore) afterSessionSafe(dbCtx, false);
              throw err;
            }
            if (ranBefore) dbCtx.afterSessionStatement();
            curPtr = nextPtr;
          }
        } finally {
          rt.wasm.free(tailOut);
          rt.wasm.free(stmtOut);
          rt.wasm.free(sqlPtr);
        }
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    prepare: {
      value: function prepare(this: unknown, sql: unknown, options?: unknown) {
        const st = requireOpenDbNotAuth(this);
        if (typeof sql !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "sql" argument must be a string.');
        }
        const dbCtx = st.ctx!;
        const overrides = parsePrepareOptions(options, dbCtx.stmtDefaults);
        if (!isAlterTableSql(sql)) dbCtx.beforeSessionStatement();
        const { stmtPtr, sourceSQL } = prepareSingleStatement(dbCtx, sql);
        if (stmtPtr === 0) {
          throw sqliteTypeError('ERR_INVALID_ARG_VALUE', 'The SQL query contains no statements.');
        }
        try {
          // Invariant: `StatementSync` is invoked as a constructor with the internal token.
          return Reflect.construct(StatementSync, [
            kInternalStatementConstruct,
            dbCtx,
            stmtPtr,
            sourceSQL,
            overrides,
          ]);
        } catch (err) {
          dbCtx.rt.wasm.sqlite3_finalize(stmtPtr);
          throw err;
        }
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    createTagStore: {
      value: function createTagStore(this: unknown, maxSize?: unknown) {
        const st = requireOpenDbNotAuth(this);
        let capacity = 1000;
        if (maxSize !== undefined) {
          if (typeof maxSize !== 'number') {
            throw sqliteTypeError(
              'ERR_INVALID_ARG_TYPE',
              'The "maxSize" argument must be a positive integer.',
            );
          }
          if (!Number.isInteger(maxSize) || maxSize <= 0 || maxSize > INT32_MAX) {
            throw sqliteRangeError('The "maxSize" argument must be a positive integer.');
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
        const found = findAttachedSchema(st.ctx!, target);
        if (!found || found.file.length === 0 || st.ctx!.rt.isMemPath(found.file)) return null;
        return found.file;
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    serialize: {
      value: function serialize(this: unknown, dbName?: unknown): Uint8Array {
        const st = requireOpenDbNotAuth(this);
        const target = dbName === undefined ? 'main' : dbName;
        if (typeof target !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "dbName" argument must be a string.');
        }
        if (asciiLower(target) === 'temp') {
          throw sqliteErrorFromCode(SQLITE_OK, 'not an error');
        }
        const found = findAttachedSchema(st.ctx!, target);
        if (!found) {
          throw sqliteErrorFromCode(SQLITE_OK, 'not an error');
        }
        invokeDirectAuthCheck(st, SQLITE_CONSTANTS.SQLITE_PRAGMA, 'page_count', null, found.name);
        return snapshotSchemaBytes(st, found.name, false);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    deserialize: {
      value: function deserialize(this: unknown, buffer: unknown, options?: unknown): void {
        const st = requireOpenDb(this);
        if (st.callbackDepth > 0 || anyStatementExecuting(st)) {
          throw sqliteStateError('database cannot be deserialized while in a callback');
        }
        if (!(buffer instanceof Uint8Array)) {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "buffer" argument must be a Uint8Array.',
          );
        }
        if (buffer.byteLength === 0) {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_VALUE',
            'The "buffer" argument must not be empty.',
          );
        }
        let target = 'main';
        if (options !== undefined) {
          const rec = toOptionRecord(options);
          if (rec.dbName !== undefined) {
            if (typeof rec.dbName !== 'string') {
              throw sqliteTypeError(
                'ERR_INVALID_ARG_TYPE',
                'The "options.dbName" argument must be a string.',
              );
            }
            target = rec.dbName;
          }
        }
        const lowerTarget = asciiLower(target);
        if (st.dbPtr === 0 || !st.ctx) throw sqliteStateError('database is not open');
        if (lowerTarget === 'temp') {
          throw sqliteErrorFromCode(SQLITE_OK, 'not an error');
        }
        const dbCtx = st.ctx!;
        const found = findAttachedSchema(dbCtx, target);
        if (!found) {
          throw sqliteErrorFromCode(SQLITE_OK, 'not an error');
        }
        finalizeAllStatements(st);
        if (dbCtx.rt.wasm.sqlite3_get_autocommit(st.dbPtr) === 0) {
          throw sqliteErrorFromCode(SQLITE_BUSY, 'database is locked');
        }
        invokeDirectAuthCheck(st, SQLITE_CONSTANTS.SQLITE_ATTACH, 'x', null, null);
        if (buffer.byteLength === 0) {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_VALUE',
            'The "buffer" argument must not be empty.',
          );
        }
        if (lowerTarget === 'main') {
          deserializeMain(st, buffer);
          return;
        }
        const { rt } = dbCtx;
        const mp = rt.createMemPath(buffer);
        dbCtx.withSuppressedAuth(() => {
          if (st.sessionMgr) st.sessionMgr.onDbDeserialize(found.name);
          const drc = execInternalRaw(rt, st.dbPtr, `DETACH DATABASE ${quoteIdent(found.name)};`);
          if (drc !== SQLITE_OK) {
            rt.deleteMemFile(mp);
            dbCtx.throwDbError(drc);
          }
          if (rt.isMemPath(found.file)) {
            st.ownedMemPaths.delete(found.file);
            rt.deleteMemFile(found.file);
          }
          const prevAttach = rt.getLimit(st.dbPtr, 7);
          if (prevAttach < LIMIT_DEFAULTS[7]!) rt.setLimit(st.dbPtr, 7, LIMIT_DEFAULTS[7]!);
          try {
            const arc = execInternalRaw(
              rt,
              st.dbPtr,
              `ATTACH DATABASE ${quoteLiteral(mp)} AS ${quoteIdent(found.name)};`,
            );
            if (arc !== SQLITE_OK) {
              rt.deleteMemFile(mp);
              dbCtx.throwDbError(arc);
            }
            st.ownedMemPaths.add(mp);
            rt.setMemAutoDelete(mp, st.ownedMemPaths);
          } finally {
            if (prevAttach < LIMIT_DEFAULTS[7]!) rt.setLimit(st.dbPtr, 7, prevAttach);
          }
        });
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
        const st = requireOpenDbNotAuth(this);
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
          st.callbackDepth += 1;
          try {
            const jsArgs = decodeUdfArguments(rt, argc, argv, useBigIntArguments);
            const res: unknown = Reflect.apply(fn, undefined, jsArgs);
            writeUdfResult(rt, cx, res);
          } catch (err) {
            if (st.pendingError === NO_PENDING_ERROR) st.pendingError = err;
            signalCError(rt, cx, err instanceof Error ? err.message : 'JavaScript UDF error');
          } finally {
            st.callbackDepth -= 1;
          }
          return undefined;
        }, 'viii');

        let eTextRep = SQLITE_UTF8;
        if (deterministic) eTextRep |= SQLITE_DETERMINISTIC;
        if (directOnly) eTextRep |= SQLITE_DIRECTONLY;
        const nArg = varargs ? -1 : fn.length;
        registerDbFunctionSlots(st, {
          name,
          nArg,
          eTextRep,
          scalarSlot: slot,
          stepSlot: 0,
          finalSlot: 0,
        });
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    aggregate: {
      value: function registerAggregate(this: unknown, name: unknown, options: unknown): void {
        const st = requireOpenDbNotAuth(this);
        if (typeof name !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "name" argument must be a string.');
        }
        const rec = toOptionRecord(options);
        const startOpt = rec.start;
        if (startOpt === undefined) {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.start" property must be a function or a primitive value.',
          );
        }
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
        const accumulators = new Map<number, AggEntry>();

        const initStart = (): unknown =>
          typeof startOpt === 'function' ? Reflect.apply(startOpt, undefined, []) : startOpt;

        const stepSlot = rt.addFunction((cx: number, argc: number, argv: number) => {
          // Word 2 (byte offset 8) of sqlite3_context is `Mem *pMem`, unique per aggregate site/group.
          const pMem = rt.u32()[(cx >>> 2) + 2]!;
          const ownerStmt =
            st.steppingStack.length > 0 ? st.steppingStack[st.steppingStack.length - 1]! : 0;
          st.callbackDepth += 1;
          try {
            const existing = accumulators.get(pMem);
            const acc = existing ? existing.value : initStart();
            const jsArgs = decodeUdfArguments(rt, argc, argv, useBigIntArguments);
            const nextAcc: unknown = Reflect.apply(stepFn, undefined, [acc, ...jsArgs]);
            if (isThenable(nextAcc)) {
              throw sqliteErrorFromCode(
                SQLITE_ERROR,
                'Asynchronous user-defined functions are not supported',
              );
            }
            accumulators.set(pMem, { value: nextAcc, ownerStmt });
          } catch (err) {
            accumulators.delete(pMem);
            if (ownerStmt !== 0) st.ctx?.clearAggregatesForStmt(ownerStmt);
            if (st.pendingError === NO_PENDING_ERROR) st.pendingError = err;
            signalCError(rt, cx, err instanceof Error ? err.message : 'JavaScript aggregate error');
          } finally {
            st.callbackDepth -= 1;
          }
          return undefined;
        }, 'viii');

        const finalSlot = rt.addFunction((cx: number) => {
          const pMem = rt.u32()[(cx >>> 2) + 2]!;
          st.callbackDepth += 1;
          try {
            const existing = pMem !== 0 ? accumulators.get(pMem) : undefined;
            if (pMem !== 0) accumulators.delete(pMem);
            const acc = existing ? existing.value : initStart();
            const out: unknown =
              typeof resultFn === 'function' ? Reflect.apply(resultFn, undefined, [acc]) : acc;
            writeUdfResult(rt, cx, out);
          } catch (err) {
            if (pMem !== 0) accumulators.delete(pMem);
            if (st.pendingError === NO_PENDING_ERROR) st.pendingError = err;
            signalCError(rt, cx, err instanceof Error ? err.message : 'JavaScript aggregate error');
          } finally {
            st.callbackDepth -= 1;
          }
          return undefined;
        }, 'vi');

        let eTextRep = SQLITE_UTF8;
        if (deterministic) eTextRep |= SQLITE_DETERMINISTIC;
        if (directOnly) eTextRep |= SQLITE_DIRECTONLY;
        const nArg = varargs ? -1 : Math.max(0, stepFn.length - 1);
        registerDbFunctionSlots(st, {
          name,
          nArg,
          eTextRep,
          scalarSlot: 0,
          stepSlot,
          finalSlot,
          accumulators,
        });
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    enableLoadExtension: {
      value: function enableLoadExtension(this: unknown, allow: unknown): void {
        const st = requireOpenDbNotAuth(this);
        const allowBool = validateBoolArg(allow, 'allow');
        if (!st.config.allowExtension && allowBool) {
          throw sqliteStateError(
            'Cannot enable extension loading because it is disabled at database creation.',
          );
        }
        st.extensionEnabled = st.config.allowExtension && allowBool;
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    enableDefensive: {
      value: function enableDefensive(this: unknown, active: unknown): void {
        const st = requireOpenDbNotAuth(this);
        st.defensive = validateBoolArg(active, 'active');
        st.ctx!.rt.setDbFlag(st.dbPtr, SQLITE_FLAG_DEFENSIVE, st.defensive);
        expireAllStatements(st);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    setAuthorizer: {
      value: function setAuthorizer(this: unknown, callback: unknown): void {
        const st = requireOpenDbNotAuth(this);
        if (callback !== null && typeof callback !== 'function') {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "callback" argument must be a function or null.',
          );
        }
        if (callback !== null && st.authorizer === null && st.sessionMgr) {
          // Recreate tracking triggers before enabling enforcement in case user
          // code inspected/tampered with temp triggers while unguarded.
          st.sessionMgr.forceReinstallTriggers(st.callbackDepth > 0 || anyStatementStepping(st));
        }
        st.authorizer = callback as SqliteAuthorizerFn | null;
        installOrClearAuthorizer(st);
        expireAllStatements(st);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    loadExtension: {
      value: function loadExtension(this: unknown, extPath: unknown): void {
        const st = requireOpenDb(this);
        if (!st.config.allowExtension || !st.extensionEnabled) {
          throw sqliteStateError('extension loading is not allowed');
        }
        if (st.inAuthorizer > 0) throw authBlockedError();
        if (typeof extPath !== 'string') {
          throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "path" argument must be a string.');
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
        const st = requireOpenDbNotAuth(this);
        const handle = getOrCreateSessionManager(st).createSession(args[0]);
        return Reflect.construct(Session, [kInternalSessionConstruct, handle, st]);
      },
      writable: true,
      enumerable: true,
      configurable: true,
    },
    applyChangeset: {
      value: function applyChangeset(this: unknown, ...args: unknown[]): boolean {
        const st = requireOpenDbNotAuth(this);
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

  interface ParsedBackupDest {
    kind: 'memory' | 'file';
    resolvedPath: string;
    mustExist: boolean;
    readOnly: boolean;
  }

  function parseBackupDestination(destPath: string): ParsedBackupDest {
    if (destPath === ':memory:' || destPath === '') {
      return { kind: 'memory', resolvedPath: '', mustExist: false, readOnly: false };
    }
    if (!destPath.startsWith('file:')) {
      return {
        kind: 'file',
        resolvedPath: path.resolve(deps.cwd(), destPath),
        mustExist: false,
        readOnly: false,
      };
    }
    let rest = destPath.slice(5);
    const hashIdx = rest.indexOf('#');
    if (hashIdx !== -1) rest = rest.slice(0, hashIdx);
    let query = '';
    const qIdx = rest.indexOf('?');
    if (qIdx !== -1) {
      query = rest.slice(qIdx + 1);
      rest = rest.slice(0, qIdx);
    }
    if (rest.startsWith('//')) {
      const slash = rest.indexOf('/', 2);
      const authority = slash === -1 ? rest.slice(2) : rest.slice(2, slash);
      if (authority !== '' && asciiLower(authority) !== 'localhost') {
        throw sqliteErrorFromCode(SQLITE_ERROR, `invalid uri authority: ${authority}`);
      }
      rest = slash === -1 ? '/' : rest.slice(slash);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      throw sqliteErrorFromCode(SQLITE_CANTOPEN, 'unable to open database file');
    }
    if (decoded.includes('\0')) {
      throw sqliteErrorFromCode(SQLITE_CANTOPEN, 'unable to open database file');
    }
    let mode = '';
    let immutable = false;
    if (query.length > 0) {
      const sp = new URLSearchParams(query);
      mode = sp.get('mode') ?? '';
      const imm = sp.get('immutable');
      if (imm === '1' || imm === 'true' || imm === 'yes' || imm === 'on') immutable = true;
    }
    if (mode === 'memory' || decoded === ':memory:' || decoded === '') {
      return { kind: 'memory', resolvedPath: '', mustExist: false, readOnly: false };
    }
    if (mode !== '' && mode !== 'ro' && mode !== 'rw' && mode !== 'rwc') {
      throw sqliteErrorFromCode(SQLITE_CANTOPEN, 'unable to open database file');
    }
    return {
      kind: 'file',
      resolvedPath: path.resolve(deps.cwd(), decoded),
      mustExist: mode === 'rw' || mode === 'ro',
      readOnly: mode === 'ro' || immutable,
    };
  }

  function writeBackupInPlace(
    rt: SqliteWasmRuntime,
    resolvedDest: string,
    bytes: Uint8Array,
    mustExist: boolean,
  ): void {
    if (rt.isPathLocallyLocked(resolvedDest)) {
      throw sqliteErrorFromCode(SQLITE_BUSY, 'database is locked');
    }
    const lockPath = `${resolvedDest}.lock`;
    try {
      callFs(deps.fs, 'mkdirSync', lockPath);
    } catch (err) {
      const code = record(err) && typeof err.code === 'string' ? err.code : '';
      if (code === 'EEXIST') throw sqliteErrorFromCode(SQLITE_BUSY, 'database is locked');
      throw sqliteErrorFromCode(SQLITE_CANTOPEN, 'unable to open database file');
    }
    try {
      let flags = fsConst(deps.fs, 'O_RDWR', 2);
      if (!mustExist) flags |= fsConst(deps.fs, 'O_CREAT', 64);
      let fd: number;
      try {
        const opened = callFs(deps.fs, 'openSync', resolvedDest, flags, 0o666);
        if (typeof opened !== 'number' || opened < 0) {
          throw sqliteErrorFromCode(SQLITE_CANTOPEN, 'unable to open database file');
        }
        fd = opened;
      } catch (err) {
        if (record(err) && err.code === 'ERR_SQLITE_ERROR') throw err;
        throw sqliteErrorFromCode(SQLITE_CANTOPEN, 'unable to open database file');
      }
      try {
        // Bump file-change-counter and schema-cookie so any open destination handle
        // invalidates cached pages and schema on its next statement.
        if (bytes.byteLength >= 100) {
          const hdr = new Uint8Array(100);
          let hdrRead = 0;
          try {
            const n = callFs(deps.fs, 'readSync', fd, hdr, 0, 100, 0);
            if (typeof n === 'number' && n > 0) hdrRead = n;
          } catch {
            hdrRead = 0;
          }
          if (hdrRead >= 100 && hdr[0] === 0x53 && hdr[1] === 0x51) {
            const oldView = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
            const newView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const nextCtr =
              (Math.max(oldView.getUint32(24, false), newView.getUint32(24, false)) + 1) >>> 0 || 1;
            const nextCookie =
              (Math.max(oldView.getUint32(40, false), newView.getUint32(40, false)) + 1) >>> 0 || 1;
            newView.setUint32(24, nextCtr, false);
            newView.setUint32(40, nextCookie, false);
            newView.setUint32(92, nextCtr, false);
          }
        }
        callFs(deps.fs, 'ftruncateSync', fd, 0);
        let pos = 0;
        while (pos < bytes.byteLength) {
          const chunk = Math.min(
            bytes.byteLength - pos,
            MAX_IO_CHUNK,
            resourceLimits().filesystem.descriptorWriteBytes,
          );
          const written = callFs(
            deps.fs,
            'writeSync',
            fd,
            bytes.subarray(pos, pos + chunk),
            0,
            chunk,
            pos,
          );
          if (typeof written !== 'number' || written !== chunk) {
            throw sqliteErrorFromCode(SQLITE_IOERR_WRITE, 'disk I/O error');
          }
          pos += chunk;
        }
        try {
          callFs(deps.fs, 'fsyncSync', fd);
        } catch {
          // Non-fatal if target fs ignores sync.
        }
      } finally {
        try {
          callFs(deps.fs, 'closeSync', fd);
        } catch {
          // Ignore close error on cleanup path.
        }
      }
      for (const suffix of ['-journal', '-wal', '-shm']) {
        try {
          callFs(deps.fs, 'unlinkSync', `${resolvedDest}${suffix}`);
        } catch {
          // Ignore missing stale sidecar files.
        }
      }
    } finally {
      try {
        callFs(deps.fs, 'rmdirSync', lockPath);
      } catch {
        // Best-effort unlock cleanup.
      }
    }
  }

  function backup(sourceDb: unknown, destination: unknown, options?: unknown): Promise<number> {
    if (typeof sourceDb !== 'object' || sourceDb === null || !dbStates.has(sourceDb)) {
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
        if (!isInt32Number(rec.rate)) {
          throw sqliteTypeError(
            'ERR_INVALID_ARG_TYPE',
            'The "options.rate" argument must be an integer.',
          );
        }
        if (rec.rate <= 0) {
          throw sqliteRangeError('The "options.rate" argument must be a positive integer.');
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

    const deferForAuth = st.inAuthorizer > 0;

    return (async () => {
      if (deferForAuth) await Promise.resolve();
      if (st.dbPtr === 0 || !st.ctx) {
        throw sqliteStateError('database is not open');
      }
      const dbCtx = st.ctx;
      const { rt } = dbCtx;

      const lowerSource = asciiLower(sourceName);
      const foundSource = findAttachedSchema(dbCtx, sourceName);
      if (lowerSource !== 'temp' && !foundSource) {
        throw sqliteErrorFromCode(SQLITE_ERROR, `unknown database ${sourceName}`);
      }
      const canonicalSource = lowerSource === 'temp' ? 'temp' : foundSource!.name;
      const lowerTarget = asciiLower(targetName);
      if (lowerTarget !== 'main' && lowerTarget !== 'temp') {
        throw sqliteErrorFromCode(SQLITE_ERROR, `unknown database ${targetName}`);
      }

      const parsedDest = parseBackupDestination(destPath);
      if (parsedDest.kind === 'file' && parsedDest.readOnly) {
        throw sqliteErrorFromCode(SQLITE_READONLY, 'attempt to write a readonly database');
      }
      if (
        parsedDest.kind === 'file' &&
        foundSource &&
        foundSource.file.length > 0 &&
        !rt.isMemPath(foundSource.file) &&
        foundSource.file === parsedDest.resolvedPath &&
        lowerTarget === 'main'
      ) {
        throw sqliteErrorFromCode(SQLITE_ERROR, 'source and destination must be distinct');
      }

      const pageRows = dbCtx.queryPragmaRows(`PRAGMA ${quoteIdent(canonicalSource)}.page_count`);
      let totalPages = typeof pageRows[0]?.page_count === 'number' ? pageRows[0].page_count : 0;

      let stagedBytes: Uint8Array | null = null;
      if (parsedDest.kind === 'file') {
        if (lowerTarget === 'temp') {
          let creatFlags = fsConst(deps.fs, 'O_RDWR', 2);
          if (!parsedDest.mustExist) creatFlags |= fsConst(deps.fs, 'O_CREAT', 64);
          try {
            const fd = callFs(deps.fs, 'openSync', parsedDest.resolvedPath, creatFlags, 0o666);
            if (typeof fd === 'number' && fd >= 0) callFs(deps.fs, 'closeSync', fd);
          } catch {
            throw sqliteErrorFromCode(SQLITE_CANTOPEN, 'unable to open database file');
          }
        } else {
          stagedBytes = snapshotSchemaBytes(st, canonicalSource, lowerSource === 'temp');
          if (stagedBytes.byteLength >= 100) {
            const dv = new DataView(
              stagedBytes.buffer,
              stagedBytes.byteOffset,
              stagedBytes.byteLength,
            );
            const rawPs = dv.getUint16(16, false);
            const pageSize = rawPs === 1 ? 65536 : rawPs;
            if (pageSize > 0 && totalPages === 0) {
              totalPages = Math.ceil(stagedBytes.byteLength / pageSize);
            }
          }
        }
      }

      if (typeof progressFn === 'function' && rate > 0) {
        for (let remainingPages = totalPages - rate; remainingPages > 0; remainingPages -= rate) {
          await Promise.resolve();
          Reflect.apply(progressFn, undefined, [{ totalPages, remainingPages }]);
        }
      }

      if (stagedBytes !== null && parsedDest.kind === 'file') {
        writeBackupInPlace(rt, parsedDest.resolvedPath, stagedBytes, parsedDest.mustExist);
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
        readonly limits: Record<LimitKey, number>;
        open(): void;
        close(): void;
        exec(sql: string): void;
        prepare(
          sql: string,
          options?: Record<string, unknown>,
        ): {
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
        serialize(dbName?: string): Uint8Array;
        deserialize(buffer: Uint8Array, options?: Record<string, unknown>): void;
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
