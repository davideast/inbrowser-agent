/**
 * Pure-JS implementation of Node `node:sqlite` `Session`, binary changeset (`'T'`) /
 * patchset (`'P'`) encoding and decoding, and `DatabaseSync.prototype.applyChangeset()`.
 *
 * The bundled `node-sqlite3-wasm` binary omits SQLite's optional C session extension
 * (`sqlite3session_*` / `sqlite3changeset_*`). This module records row mutations using
 * internal `TEMP` triggers + a `TEMP` log table (so `ROLLBACK` and `SAVEPOINT` semantics
 * are handled natively by SQLite) and reads raw `sqlite3_value` storage classes via an
 * internal scalar UDF registered through `sqlite3_create_function_v2`.
 */

const SQLITE_OK = 0;
const SQLITE_ERROR = 1;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_CORRUPT = 11;
const SQLITE_CONSTRAINT = 19;
const SQLITE_MISUSE = 21;
const SQLITE_AUTH = 23;

const OP_BEFORE_REPLACE = 1;
const OP_DELETE = 9;
const OP_INSERT = 18;
const OP_UPDATE = 23;

const HEADER_CHANGESET = 0x54; // 'T'
const HEADER_PATCHSET = 0x50; // 'P'

const CHANGESET_OMIT = 0;
const CHANGESET_REPLACE = 1;
const CHANGESET_ABORT = 2;

const CONFLICT_DATA = 1;
const CONFLICT_NOTFOUND = 2;
const CONFLICT_CONFLICT = 3;
const CONFLICT_CONSTRAINT = 4;
const CONFLICT_FOREIGN_KEY = 5;

function randomInternalPrefix(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `__inbrowser_sess_${hex}_`;
}

const FTS5_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'] as const;

const MAX_UDF_CHUNK_ARGS = 64;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export type SqlEncodedValue =
  | { readonly tag: 0 }
  | { readonly tag: 1; readonly int64: bigint }
  | { readonly tag: 2; readonly float64: number }
  | { readonly tag: 3; readonly bytes: Uint8Array }
  | { readonly tag: 4; readonly bytes: Uint8Array }
  | { readonly tag: 5 };

export const SQL_VAL_UNDEFINED: SqlEncodedValue = { tag: 0 };
export const SQL_VAL_NULL: SqlEncodedValue = { tag: 5 };

export interface SqliteSessionHost {
  isDbOpen(): boolean;
  isReadOnly(): boolean;
  isInTransaction(): boolean;
  isInAuthorizer(): boolean;
  withSuppressedAuth<T>(fn: () => T): T;
  withCallback<T>(fn: () => T): T;
  hasDeferredFkViolations(): boolean;
  clearDeferredFkViolations(): void;
  execRaw(sql: string): number;
  errmsg(): string;
  queryPragmaRows(sql: string): Array<Record<string, unknown>>;
  prepareRaw(sql: string): { stmtPtr: number; rc: number };
  stepRaw(stmtPtr: number): number;
  finalizeRaw(stmtPtr: number): void;
  bindSqlVal(stmtPtr: number, idx: number, val: SqlEncodedValue): number;
  readColumnSqlVal(stmtPtr: number, col: number): SqlEncodedValue;
  readColumnInt64(stmtPtr: number, col: number): bigint;
  readColumnText(stmtPtr: number, col: number): string;
  readColumnBlob(stmtPtr: number, col: number): Uint8Array;
  registerInternalScalarFn(
    name: string,
    nArg: number,
    handler: (cx: number, argc: number, argv: number) => void,
  ): number;
  removeInternalFnSlot(slot: number): void;
  readArgSqlVal(argv: number, index: number): SqlEncodedValue;
  returnBlob(cx: number, bytes: Uint8Array): void;
  returnInt64(cx: number, value: bigint): void;
}

export interface SessionHandle {
  changeset(): Uint8Array;
  patchset(): Uint8Array;
  close(): void;
  dispose(): void;
}

interface TableSchema {
  readonly dbName: string;
  readonly dbLower: string;
  readonly tableName: string;
  readonly lowerName: string;
  readonly cols: readonly string[];
  readonly pkOrder: readonly number[];
  readonly pkColIndices: readonly number[];
  readonly defaults: ReadonlyArray<string | null>;
  readonly pkSig: string;
  readonly signature: string;
  readonly isVirtualOrShadow: boolean;
}

interface InstalledTriggerSet {
  readonly signature: string;
  readonly triggerNames: readonly string[];
}

interface ActiveSession {
  readonly dbLower: string;
  readonly tableFilter: string | null;
  readonly tableFilterLower: string | null;
  readonly startSeq: bigint;
  closed: boolean;
  invalidated: boolean;
}

type CoalescedChange =
  | { op: 'INSERT'; newRow: SqlEncodedValue[] }
  | { op: 'DELETE'; oldRow: SqlEncodedValue[] }
  | { op: 'UPDATE'; oldRow: SqlEncodedValue[]; newRow: SqlEncodedValue[] };

interface TableBucket {
  readonly schema: TableSchema;
  readonly emitName: string;
  readonly pendingBeforeReplace: Map<string, { stmtId: bigint; oldRow: SqlEncodedValue[] }>;
  readonly changes: Map<string, CoalescedChange>;
  readonly defaultCache: Array<SqlEncodedValue | undefined>;
}

type ParsedRecord =
  | { readonly op: typeof OP_INSERT; readonly newVals: SqlEncodedValue[] }
  | { readonly op: typeof OP_DELETE; readonly oldVals: SqlEncodedValue[] }
  | {
      readonly op: typeof OP_UPDATE;
      readonly oldVals: SqlEncodedValue[] | null;
      readonly newVals: SqlEncodedValue[];
    };

interface ParsedSection {
  readonly isPatchset: boolean;
  readonly nCol: number;
  readonly abPK: Uint8Array;
  readonly pkColIndices: number[];
  readonly tableName: string;
  readonly records: ParsedRecord[];
}

function asciiLower(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c >= 0x41 && c <= 0x5a ? String.fromCharCode(c + 32) : s[i]!;
  }
  return out;
}

function sqliteTypeError(code: string, message: string): TypeError {
  return Object.assign(new TypeError(message), { code });
}

function sqliteStateError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_INVALID_STATE' });
}

function sqliteChangesetError(errcode: number, message: string, errstr?: string): Error {
  const err = Object.assign(new Error(message), {
    code: 'ERR_SQLITE_ERROR',
    errcode,
  }) as Error & { code: string; errcode: number; errstr?: string };
  if (errstr !== undefined) err.errstr = errstr;
  return err;
}

function corruptError(): Error {
  return sqliteChangesetError(SQLITE_CORRUPT, 'database disk image is malformed');
}

function misuseError(): Error {
  return sqliteChangesetError(SQLITE_MISUSE, 'bad parameter or other API misuse');
}

function schemaChangedError(): Error {
  return sqliteChangesetError(SQLITE_OK, 'not an error', 'not an error');
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function normalizeFloat(v: number): number {
  return v === 0 ? 0 : v;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function pushVarint(value: number, out: number[]): void {
  if (value < 0x80) {
    out.push(value);
    return;
  }
  const tmp: number[] = [];
  let v = BigInt(value);
  tmp.push(Number(v & 0x7fn));
  v >>= 7n;
  while (v > 0n) {
    tmp.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  for (let i = tmp.length - 1; i >= 0; i -= 1) {
    out.push(tmp[i]!);
  }
}

function readVarint(buf: Uint8Array, offset: number): { value: number; next: number } {
  if (offset >= buf.byteLength) throw corruptError();
  const first = buf[offset]!;
  if ((first & 0x80) === 0) {
    return { value: first, next: offset + 1 };
  }
  let acc = BigInt(first & 0x7f);
  let pos = offset + 1;
  for (let i = 1; i < 8; i += 1) {
    if (pos >= buf.byteLength) throw corruptError();
    const b = buf[pos++]!;
    acc = (acc << 7n) | BigInt(b & 0x7f);
    if ((b & 0x80) === 0) {
      if (acc > BigInt(Number.MAX_SAFE_INTEGER)) throw corruptError();
      return { value: Number(acc), next: pos };
    }
  }
  if (pos >= buf.byteLength) throw corruptError();
  const last = buf[pos++]!;
  acc = (acc << 8n) | BigInt(last);
  if (acc > BigInt(Number.MAX_SAFE_INTEGER)) throw corruptError();
  return { value: Number(acc), next: pos };
}

const scratch8 = new Uint8Array(8);
const scratch8View = new DataView(scratch8.buffer);

function pushSqlVal(val: SqlEncodedValue, out: number[]): void {
  out.push(val.tag);
  switch (val.tag) {
    case 0:
    case 5:
      return;
    case 1:
      scratch8View.setBigInt64(0, val.int64, false);
      for (let i = 0; i < 8; i += 1) out.push(scratch8[i]!);
      return;
    case 2:
      scratch8View.setFloat64(0, normalizeFloat(val.float64), false);
      for (let i = 0; i < 8; i += 1) out.push(scratch8[i]!);
      return;
    case 3:
    case 4:
      pushVarint(val.bytes.byteLength, out);
      for (let i = 0; i < val.bytes.byteLength; i += 1) out.push(val.bytes[i]!);
      return;
  }
}

function readSqlVal(
  buf: Uint8Array,
  offset: number,
  allowUndefined: boolean,
): { val: SqlEncodedValue; next: number } {
  if (offset >= buf.byteLength) throw corruptError();
  const tag = buf[offset++]!;
  switch (tag) {
    case 0:
      if (!allowUndefined) throw corruptError();
      return { val: SQL_VAL_UNDEFINED, next: offset };
    case 1: {
      if (offset + 8 > buf.byteLength) throw corruptError();
      for (let i = 0; i < 8; i += 1) scratch8[i] = buf[offset + i]!;
      return { val: { tag: 1, int64: scratch8View.getBigInt64(0, false) }, next: offset + 8 };
    }
    case 2: {
      if (offset + 8 > buf.byteLength) throw corruptError();
      for (let i = 0; i < 8; i += 1) scratch8[i] = buf[offset + i]!;
      return {
        val: { tag: 2, float64: normalizeFloat(scratch8View.getFloat64(0, false)) },
        next: offset + 8,
      };
    }
    case 3:
    case 4: {
      const { value: len, next } = readVarint(buf, offset);
      if (next + len > buf.byteLength) throw corruptError();
      const bytes = buf.slice(next, next + len);
      return { val: tag === 3 ? { tag: 3, bytes } : { tag: 4, bytes }, next: next + len };
    }
    case 5:
      return { val: SQL_VAL_NULL, next: offset };
    default:
      throw corruptError();
  }
}

function encodeValueTuple(vals: readonly SqlEncodedValue[]): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < vals.length; i += 1) {
    pushSqlVal(vals[i]!, out);
  }
  return Uint8Array.from(out);
}

function decodeValueTupleWithLen(
  buf: Uint8Array,
  expectedCount: number,
): { vals: SqlEncodedValue[]; rawLen: number } {
  const vals: SqlEncodedValue[] = [];
  let pos = 0;
  while (pos < buf.byteLength) {
    const res = readSqlVal(buf, pos, false);
    vals.push(res.val);
    pos = res.next;
  }
  const rawLen = vals.length;
  while (vals.length < expectedCount) {
    vals.push(SQL_VAL_NULL);
  }
  return { vals, rawLen };
}

function sqlValIdentical(a: SqlEncodedValue, b: SqlEncodedValue): boolean {
  if (a.tag !== b.tag) return false;
  switch (a.tag) {
    case 0:
    case 5:
      return true;
    case 1:
      return a.int64 === (b as { tag: 1; int64: bigint }).int64;
    case 2:
      return Object.is(
        normalizeFloat(a.float64),
        normalizeFloat((b as { tag: 2; float64: number }).float64),
      );
    case 3:
    case 4:
      return bytesEqual(a.bytes, (b as { bytes: Uint8Array }).bytes);
  }
}

function rowsIdentical(a: readonly SqlEncodedValue[], b: readonly SqlEncodedValue[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sqlValIdentical(a[i]!, b[i]!)) return false;
  }
  return true;
}

function buildPkKey(
  row: readonly SqlEncodedValue[],
  pkColIndices: readonly number[],
): string | null {
  const parts: number[] = [];
  for (let i = 0; i < pkColIndices.length; i += 1) {
    const val = row[pkColIndices[i]!]!;
    if (val.tag === 5 || val.tag === 0) return null;
    pushSqlVal(val, parts);
  }
  let hex = '';
  for (let i = 0; i < parts.length; i += 1) {
    hex += parts[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function parseChangesetBuffer(buf: Uint8Array): ParsedSection[] {
  const sections: ParsedSection[] = [];
  let offset = 0;

  while (offset < buf.byteLength) {
    const header = buf[offset++]!;
    if (header !== HEADER_CHANGESET && header !== HEADER_PATCHSET) {
      throw corruptError();
    }
    const isPatchset = header === HEADER_PATCHSET;

    const colVar = readVarint(buf, offset);
    const nCol = colVar.value;
    offset = colVar.next;
    if (nCol <= 0 || offset + nCol > buf.byteLength) {
      throw corruptError();
    }
    const abPK = buf.slice(offset, offset + nCol);
    offset += nCol;

    const pkPairs: Array<{ idx: number; order: number }> = [];
    for (let i = 0; i < nCol; i += 1) {
      const ord = abPK[i]!;
      if (ord > 0) pkPairs.push({ idx: i, order: ord });
    }
    if (pkPairs.length === 0) throw corruptError();
    pkPairs.sort((a, b) => a.order - b.order);
    const pkColIndices = pkPairs.map((p) => p.idx);

    const nulIdx = buf.indexOf(0, offset);
    if (nulIdx === -1 || nulIdx === offset) throw corruptError();
    const tableName = utf8Decoder.decode(buf.subarray(offset, nulIdx));
    offset = nulIdx + 1;

    const records: ParsedRecord[] = [];
    while (offset < buf.byteLength) {
      const peek = buf[offset]!;
      if (peek === HEADER_CHANGESET || peek === HEADER_PATCHSET) break;
      const op = buf[offset++]!;
      if (offset >= buf.byteLength) throw corruptError();
      const _indirect = buf[offset++]!;

      if (op === OP_INSERT) {
        const newVals = new Array<SqlEncodedValue>(nCol);
        for (let i = 0; i < nCol; i += 1) {
          const r = readSqlVal(buf, offset, false);
          newVals[i] = r.val;
          offset = r.next;
        }
        records.push({ op: OP_INSERT, newVals });
      } else if (op === OP_DELETE) {
        const oldVals = new Array<SqlEncodedValue>(nCol).fill(SQL_VAL_UNDEFINED);
        if (isPatchset) {
          for (let i = 0; i < nCol; i += 1) {
            if (abPK[i]! > 0) {
              const r = readSqlVal(buf, offset, false);
              oldVals[i] = r.val;
              offset = r.next;
            }
          }
        } else {
          for (let i = 0; i < nCol; i += 1) {
            const r = readSqlVal(buf, offset, false);
            oldVals[i] = r.val;
            offset = r.next;
          }
        }
        records.push({ op: OP_DELETE, oldVals });
      } else if (op === OP_UPDATE) {
        if (isPatchset) {
          const newVals = new Array<SqlEncodedValue>(nCol);
          for (let i = 0; i < nCol; i += 1) {
            const r = readSqlVal(buf, offset, abPK[i]! === 0);
            newVals[i] = r.val;
            offset = r.next;
          }
          records.push({ op: OP_UPDATE, oldVals: null, newVals });
        } else {
          const oldVals = new Array<SqlEncodedValue>(nCol);
          for (let i = 0; i < nCol; i += 1) {
            const r = readSqlVal(buf, offset, abPK[i]! === 0);
            oldVals[i] = r.val;
            offset = r.next;
          }
          const newVals = new Array<SqlEncodedValue>(nCol);
          for (let i = 0; i < nCol; i += 1) {
            const r = readSqlVal(buf, offset, true);
            newVals[i] = r.val;
            offset = r.next;
          }
          records.push({ op: OP_UPDATE, oldVals, newVals });
        }
      } else {
        throw corruptError();
      }
    }

    sections.push({ isPatchset, nCol, abPK, pkColIndices, tableName, records });
  }

  return sections;
}

function buildEncodeExpr(
  cols: readonly string[],
  qualifier: string,
  fnEncode: string,
  fnConcat: string,
): string {
  const refs = cols.map((c) => (qualifier ? `${qualifier}.${quoteIdent(c)}` : quoteIdent(c)));
  if (refs.length <= MAX_UDF_CHUNK_ARGS) {
    return `${quoteIdent(fnEncode)}(${refs.join(', ')})`;
  }
  const chunks: string[] = [];
  for (let i = 0; i < refs.length; i += MAX_UDF_CHUNK_ARGS) {
    chunks.push(`${quoteIdent(fnEncode)}(${refs.slice(i, i + MAX_UDF_CHUNK_ARGS).join(', ')})`);
  }
  let expr = chunks[0]!;
  for (let i = 1; i < chunks.length; i += 1) {
    expr = `${quoteIdent(fnConcat)}(${expr}, ${chunks[i]!})`;
  }
  return expr;
}

function applyRawDelete(bucket: TableBucket, pk: string, oldRow: SqlEncodedValue[]): void {
  const existing = bucket.changes.get(pk);
  if (!existing) {
    bucket.changes.set(pk, { op: 'DELETE', oldRow });
  } else if (existing.op === 'INSERT') {
    bucket.changes.delete(pk);
  } else if (existing.op === 'UPDATE') {
    bucket.changes.set(pk, { op: 'DELETE', oldRow: existing.oldRow });
  }
}

function applyRawInsert(bucket: TableBucket, pk: string, newRow: SqlEncodedValue[]): void {
  const existing = bucket.changes.get(pk);
  if (!existing) {
    bucket.changes.set(pk, { op: 'INSERT', newRow });
  } else if (existing.op === 'DELETE') {
    if (rowsIdentical(existing.oldRow, newRow)) {
      bucket.changes.delete(pk);
    } else {
      bucket.changes.set(pk, { op: 'UPDATE', oldRow: existing.oldRow, newRow });
    }
  } else if (existing.op === 'INSERT') {
    bucket.changes.set(pk, { op: 'INSERT', newRow });
  } else {
    if (rowsIdentical(existing.oldRow, newRow)) {
      bucket.changes.delete(pk);
    } else {
      bucket.changes.set(pk, { op: 'UPDATE', oldRow: existing.oldRow, newRow });
    }
  }
}

function applyRawUpdateSamePk(
  bucket: TableBucket,
  pk: string,
  oldRow: SqlEncodedValue[],
  newRow: SqlEncodedValue[],
): void {
  const existing = bucket.changes.get(pk);
  if (!existing) {
    if (!rowsIdentical(oldRow, newRow)) {
      bucket.changes.set(pk, { op: 'UPDATE', oldRow, newRow });
    }
  } else if (existing.op === 'INSERT') {
    bucket.changes.set(pk, { op: 'INSERT', newRow });
  } else if (existing.op === 'UPDATE') {
    if (rowsIdentical(existing.oldRow, newRow)) {
      bucket.changes.delete(pk);
    } else {
      bucket.changes.set(pk, { op: 'UPDATE', oldRow: existing.oldRow, newRow });
    }
  } else {
    applyRawInsert(bucket, pk, newRow);
  }
}

function encodeBucket(bucket: TableBucket, isPatchset: boolean, out: number[]): void {
  if (bucket.changes.size === 0) return;
  const { cols, pkOrder } = bucket.schema;
  const nCol = cols.length;

  out.push(isPatchset ? HEADER_PATCHSET : HEADER_CHANGESET);
  pushVarint(nCol, out);
  for (let i = 0; i < nCol; i += 1) {
    out.push(pkOrder[i]! & 0xff);
  }
  const nameBytes = utf8Encoder.encode(bucket.emitName);
  for (let i = 0; i < nameBytes.byteLength; i += 1) {
    out.push(nameBytes[i]!);
  }
  out.push(0);

  for (const change of bucket.changes.values()) {
    if (change.op === 'INSERT') {
      out.push(OP_INSERT, 0);
      for (let i = 0; i < nCol; i += 1) {
        pushSqlVal(change.newRow[i]!, out);
      }
    } else if (change.op === 'DELETE') {
      out.push(OP_DELETE, 0);
      if (isPatchset) {
        for (let i = 0; i < nCol; i += 1) {
          if (pkOrder[i]! > 0) pushSqlVal(change.oldRow[i]!, out);
        }
      } else {
        for (let i = 0; i < nCol; i += 1) {
          pushSqlVal(change.oldRow[i]!, out);
        }
      }
    } else {
      out.push(OP_UPDATE, 0);
      if (isPatchset) {
        for (let i = 0; i < nCol; i += 1) {
          if (pkOrder[i]! > 0 || !sqlValIdentical(change.oldRow[i]!, change.newRow[i]!)) {
            pushSqlVal(change.newRow[i]!, out);
          } else {
            out.push(0);
          }
        }
      } else {
        const changed = new Array<boolean>(nCol);
        for (let i = 0; i < nCol; i += 1) {
          changed[i] = !sqlValIdentical(change.oldRow[i]!, change.newRow[i]!);
          if (pkOrder[i]! > 0 || changed[i]) {
            pushSqlVal(change.oldRow[i]!, out);
          } else {
            out.push(0);
          }
        }
        for (let i = 0; i < nCol; i += 1) {
          if (pkOrder[i]! === 0 && changed[i]) {
            pushSqlVal(change.newRow[i]!, out);
          } else {
            out.push(0);
          }
        }
      }
    }
  }
}

function parseCreateSessionOptions(options: unknown): {
  dbName: string;
  tableFilter: string | null;
} {
  if (options === undefined) {
    return { dbName: 'main', tableFilter: null };
  }
  if ((typeof options !== 'object' && typeof options !== 'function') || options === null) {
    throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "options" argument must be an object.');
  }
  const rec = options as Record<string, unknown>;
  let tableFilter: string | null = null;
  if (Object.hasOwn(rec, 'table')) {
    if (typeof rec.table !== 'string') {
      throw sqliteTypeError(
        'ERR_INVALID_ARG_TYPE',
        'The "options.table" argument must be a string.',
      );
    }
    tableFilter = rec.table;
  }
  let dbName = 'main';
  if (Object.hasOwn(rec, 'db')) {
    if (typeof rec.db !== 'string') {
      throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "options.db" argument must be a string.');
    }
    dbName = rec.db;
  }
  return { dbName, tableFilter };
}

function parseApplyChangesetOptions(options: unknown): {
  filter: ((tableName: string) => unknown) | null;
  onConflict: ((conflictType: number) => unknown) | null;
} {
  if (options === undefined) {
    return { filter: null, onConflict: null };
  }
  if ((typeof options !== 'object' && typeof options !== 'function') || options === null) {
    throw sqliteTypeError('ERR_INVALID_ARG_TYPE', 'The "options" argument must be an object.');
  }
  const rec = options as Record<string, unknown>;
  let filter: ((tableName: string) => unknown) | null = null;
  if (Object.hasOwn(rec, 'filter')) {
    if (typeof rec.filter !== 'function') {
      throw sqliteTypeError(
        'ERR_INVALID_ARG_TYPE',
        'The "options.filter" argument must be a function.',
      );
    }
    filter = rec.filter as (tableName: string) => unknown;
  }
  let onConflict: ((conflictType: number) => unknown) | null = null;
  if (Object.hasOwn(rec, 'onConflict')) {
    if (typeof rec.onConflict !== 'function') {
      throw sqliteTypeError(
        'ERR_INVALID_ARG_TYPE',
        'The "options.onConflict" argument must be a function.',
      );
    }
    onConflict = rec.onConflict as (conflictType: number) => unknown;
  }
  return { filter, onConflict };
}

function sqlStartsWithAlter(sql: string): boolean {
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const c = sql.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0x3b) {
      i += 1;
      continue;
    }
    if (c === 0x2d && i + 1 < len && sql.charCodeAt(i + 1) === 0x2d) {
      i += 2;
      while (i < len && sql.charCodeAt(i) !== 0x0a) i += 1;
      continue;
    }
    if (c === 0x2f && i + 1 < len && sql.charCodeAt(i + 1) === 0x2a) {
      i += 2;
      while (i + 1 < len && !(sql.charCodeAt(i) === 0x2a && sql.charCodeAt(i + 1) === 0x2f)) {
        i += 1;
      }
      i += 2;
      continue;
    }
    break;
  }
  return /^alter(?![A-Za-z0-9_$])/i.test(sql.slice(i, i + 6));
}

function isPkSigCompatible(pkSig: string, schema: TableSchema, rawLen: number): boolean {
  if (rawLen > schema.cols.length) return false;
  const parts = pkSig.length === 0 ? [] : pkSig.split(',');
  if (parts.length !== rawLen) return false;
  for (let i = 0; i < rawLen; i += 1) {
    if (Number.parseInt(parts[i]!, 10) !== schema.pkOrder[i]!) return false;
  }
  for (let i = rawLen; i < schema.cols.length; i += 1) {
    if (schema.pkOrder[i]! !== 0) return false;
  }
  return true;
}

function hasNullPk(vals: readonly SqlEncodedValue[]): boolean {
  for (let i = 0; i < vals.length; i += 1) {
    const t = vals[i]!.tag;
    if (t === 5 || t === 0) return true;
  }
  return false;
}

export class SqliteSessionManager {
  readonly internalPrefix: string;
  private readonly triggerPrefix: string;
  private readonly logTable: string;
  private readonly fnEncode: string;
  private readonly fnConcat: string;
  private readonly fnSeq: string;
  private readonly fnStmt: string;
  private readonly applySavepoint: string;
  private readonly rowSavepoint: string;
  private readonly host: SqliteSessionHost;
  private readonly sessions = new Set<ActiveSession>();
  private readonly installedTriggers = new Map<string, InstalledTriggerSet>();
  private readonly lastSchemaVersions = new Map<string, number>();
  private lastTempSchemaVersion = -1;
  private lastDbListKey = '';
  private internalFnSlots: number[] = [];
  private logTableCreated = false;
  private nextSeq = 0n;
  private currentStmtId = 0n;
  private triggerSeq = 0;
  private disposed = false;
  private dirtyAfterTxClose = false;
  private lastOrphanCheckTempVer = -1;
  private pendingResync = false;
  private reinstallPending = false;
  private readonly alterStack: boolean[] = [];

  constructor(host: SqliteSessionHost) {
    this.host = host;
    const prefix = randomInternalPrefix();
    this.internalPrefix = prefix;
    this.triggerPrefix = `${prefix}tr_`;
    this.logTable = `${prefix}log`;
    this.fnEncode = `${prefix}enc`;
    this.fnConcat = `${prefix}cat`;
    this.fnSeq = `${prefix}seq`;
    this.fnStmt = `${prefix}stmt`;
    this.applySavepoint = `${prefix}apply_sp`;
    this.rowSavepoint = `${prefix}row_sp`;
  }

  hasActiveSessions(): boolean {
    return this.sessions.size > 0;
  }

  isInstalledTrigger(name: string): boolean {
    if (this.sessions.size === 0 || !name.startsWith(this.triggerPrefix)) return false;
    for (const entry of this.installedTriggers.values()) {
      if (entry.triggerNames.includes(name)) return true;
    }
    return false;
  }

  forceReinstallTriggers(defer: boolean): void {
    if (this.disposed || !this.host.isDbOpen()) return;
    if (this.sessions.size === 0 && !this.dirtyAfterTxClose && !this.pendingResync) return;
    if (defer || this.alterStack.some(Boolean)) {
      this.reinstallPending = true;
      this.pendingResync = true;
      return;
    }
    this.host.withSuppressedAuth(() => {
      this.reinstallPending = false;
      if (this.sessions.size === 0) {
        this.teardownTempObjects();
      } else {
        this.dropAllTrackedTriggers();
        this.syncTriggers(true);
        this.pendingResync = false;
      }
    });
  }

  needsHooks(): boolean {
    return this.sessions.size > 0 || this.dirtyAfterTxClose || this.pendingResync;
  }

  beforeStatement(sql?: string): void {
    if (this.disposed || !this.host.isDbOpen()) return;
    if (this.sessions.size === 0) {
      if (this.dirtyAfterTxClose || this.pendingResync) {
        this.cleanupOrphansIfNeeded();
      }
      if (sql !== undefined) this.alterStack.push(false);
      return;
    }
    if (sql !== undefined && sql.length > 0 && sqlStartsWithAlter(sql)) {
      // Drop our triggers before ALTER TABLE DROP/RENAME COLUMN/TABLE so trigger re-parse does not abort DDL.
      this.pendingResync = true;
      this.dropAllTrackedTriggers();
      this.alterStack.push(true);
      this.currentStmtId += 1n;
      return;
    }
    this.syncTriggers(this.pendingResync);
    this.pendingResync = false;
    if (sql !== undefined) this.alterStack.push(false);
    this.currentStmtId += 1n;
  }

  afterStatement(): void {
    if (this.disposed || !this.host.isDbOpen()) {
      this.alterStack.length = 0;
      return;
    }
    const wasAlter = this.alterStack.length > 0 ? this.alterStack.pop()! : false;
    if (this.sessions.size === 0) {
      if (this.dirtyAfterTxClose || this.pendingResync) {
        this.cleanupOrphansIfNeeded();
      }
      return;
    }
    if ((wasAlter || this.pendingResync) && !this.alterStack.some(Boolean)) {
      this.syncTriggers(true);
      this.pendingResync = false;
    }
  }

  createSession(options: unknown): SessionHandle {
    const { dbName, tableFilter } = parseCreateSessionOptions(options);
    if (this.disposed || !this.host.isDbOpen()) {
      throw sqliteStateError('database is not open');
    }
    const dbLower = asciiLower(dbName);
    const tableFilterLower = tableFilter !== null ? asciiLower(tableFilter) : null;
    const session: ActiveSession = {
      dbLower,
      tableFilter,
      tableFilterLower,
      startSeq: this.nextSeq,
      closed: false,
      invalidated: false,
    };
    this.host.withSuppressedAuth(() => {
      if (tableFilterLower !== null) {
        const attached = this.getAttachedDbMap();
        const canonical = attached.get(dbLower);
        if (canonical !== undefined) {
          const schema = this.loadDbTableSchemas(canonical).get(tableFilterLower);
          if (schema?.isVirtualOrShadow) {
            throw sqliteChangesetError(
              SQLITE_ERROR,
              'session tracking is not supported for virtual or shadow tables in this runtime',
            );
          }
        }
      }
      this.sessions.add(session);
      try {
        this.syncTriggers(true);
        this.pendingResync = false;
      } catch (err) {
        session.closed = true;
        this.sessions.delete(session);
        if (this.sessions.size === 0 && this.host.isDbOpen() && !this.disposed) {
          try {
            this.teardownTempObjects();
          } catch {
            // Preserve the original sync failure.
          }
        }
        throw err;
      }
    });

    const requireOpenSession = (): void => {
      if (!this.host.isDbOpen()) {
        throw sqliteStateError('database is not open');
      }
      if (this.disposed || session.closed) {
        throw sqliteStateError('session is not open');
      }
    };

    const closeInternal = (): void => {
      session.closed = true;
      this.sessions.delete(session);
      if (!this.host.isDbOpen() || this.disposed) return;
      if (this.host.isInAuthorizer()) {
        this.dirtyAfterTxClose = true;
        this.pendingResync = true;
        this.lastOrphanCheckTempVer = -1;
        return;
      }
      this.host.withSuppressedAuth(() => {
        if (this.host.isInTransaction()) {
          this.dirtyAfterTxClose = true;
          this.lastOrphanCheckTempVer = -1;
        }
        if (this.sessions.size === 0) {
          this.teardownTempObjects();
        } else {
          this.syncTriggers(true);
        }
      });
    };

    return {
      changeset: (): Uint8Array => {
        requireOpenSession();
        return this.host.withSuppressedAuth(() => this.buildBytes(session, false));
      },
      patchset: (): Uint8Array => {
        requireOpenSession();
        return this.host.withSuppressedAuth(() => this.buildBytes(session, true));
      },
      close: (): void => {
        requireOpenSession();
        closeInternal();
      },
      dispose: (): void => {
        if (!this.host.isDbOpen() || this.disposed || session.closed) {
          session.closed = true;
          this.sessions.delete(session);
          return;
        }
        closeInternal();
      },
    };
  }

  onDbDeserialize(targetDbName?: string): void {
    const mainReplaced = targetDbName === undefined;
    const targetLower = targetDbName !== undefined ? asciiLower(targetDbName) : 'main';
    for (const s of this.sessions) {
      if (mainReplaced || s.dbLower === targetLower) s.invalidated = true;
    }
    if (mainReplaced) {
      this.installedTriggers.clear();
      this.lastSchemaVersions.clear();
      this.lastTempSchemaVersion = -1;
      this.lastDbListKey = '';
      this.logTableCreated = false;
      this.dirtyAfterTxClose = false;
      this.pendingResync = this.sessions.size > 0;
      for (const slot of this.internalFnSlots) {
        this.host.removeInternalFnSlot(slot);
      }
      this.internalFnSlots = [];
    } else {
      this.dropAllTrackedTriggers();
      this.pendingResync = this.sessions.size > 0;
    }
  }

  onDbClose(): void {
    this.disposed = true;
    for (const s of this.sessions) {
      s.closed = true;
    }
    this.sessions.clear();
    this.installedTriggers.clear();
    this.lastSchemaVersions.clear();
    this.logTableCreated = false;
    this.dirtyAfterTxClose = false;
    this.pendingResync = false;
    this.reinstallPending = false;
    this.alterStack.length = 0;
    for (const slot of this.internalFnSlots) {
      this.host.removeInternalFnSlot(slot);
    }
    this.internalFnSlots = [];
  }

  applyChangeset(changeset: unknown, options: unknown): boolean {
    if (!(changeset instanceof Uint8Array)) {
      throw sqliteTypeError(
        'ERR_INVALID_ARG_TYPE',
        'The "changeset" argument must be a Uint8Array.',
      );
    }
    const { filter, onConflict } = parseApplyChangesetOptions(options);
    if (changeset.byteLength === 0) {
      return true;
    }

    const sections = parseChangesetBuffer(changeset);
    if (sections.length === 0) {
      return true;
    }

    this.host.withSuppressedAuth(() => {
      if (this.sessions.size > 0) {
        this.syncTriggers(this.pendingResync);
        this.pendingResync = false;
      } else if (this.dirtyAfterTxClose || this.pendingResync) {
        this.cleanupOrphansIfNeeded();
      }
    });

    const fkRows = this.host.queryPragmaRows('PRAGMA foreign_keys');
    const fkWasOn = Number(fkRows[0]?.foreign_keys ?? 0) === 1;
    let deferWasOn = false;
    if (fkWasOn) {
      const dRows = this.host.queryPragmaRows('PRAGMA defer_foreign_keys');
      deferWasOn = Number(dRows[0]?.defer_foreign_keys ?? 0) === 1;
    }

    const spRc = this.host.execRaw(`SAVEPOINT ${quoteIdent(this.applySavepoint)};`);
    if (spRc !== SQLITE_OK) {
      throw this.applyError(spRc);
    }

    let rolledBack = false;
    const rollbackSp = (): void => {
      if (rolledBack || !this.host.isDbOpen()) return;
      rolledBack = true;
      this.host.withSuppressedAuth(() => {
        this.host.execRaw(
          `ROLLBACK TO ${quoteIdent(this.applySavepoint)}; RELEASE ${quoteIdent(this.applySavepoint)};`,
        );
      });
    };

    const resolveConflict = (kind: number, allowReplace: boolean): number => {
      if (!onConflict) {
        if (kind === CONFLICT_FOREIGN_KEY) {
          throw sqliteChangesetError(SQLITE_CONSTRAINT, 'constraint failed');
        }
        return CHANGESET_ABORT;
      }
      const res = this.host.withCallback(() => onConflict(kind));
      if (!this.host.isDbOpen()) {
        throw sqliteStateError('database is not open');
      }
      if (kind === CONFLICT_FOREIGN_KEY) {
        if (res === CHANGESET_OMIT) return CHANGESET_OMIT;
        throw sqliteChangesetError(SQLITE_CONSTRAINT, 'constraint failed');
      }
      if (res === CHANGESET_OMIT) return CHANGESET_OMIT;
      if (res === CHANGESET_ABORT) return CHANGESET_ABORT;
      if (res === CHANGESET_REPLACE && allowReplace) return CHANGESET_REPLACE;
      throw misuseError();
    };

    try {
      if (fkWasOn && !deferWasOn) {
        const drc = this.host.execRaw('PRAGMA defer_foreign_keys = 1;');
        if (drc !== SQLITE_OK) throw this.applyError(drc);
      }

      const filterDecisions = new Map<string, boolean>();
      const mainSchemas = this.loadDbTableSchemas('main');

      for (const section of sections) {
        if (filter !== null) {
          const cacheKey = asciiLower(section.tableName);
          let allowed = filterDecisions.get(cacheKey);
          if (allowed === undefined) {
            allowed = Boolean(this.host.withCallback(() => filter(section.tableName)));
            if (!this.host.isDbOpen()) {
              throw sqliteStateError('database is not open');
            }
            filterDecisions.set(cacheKey, allowed);
          }
          if (!allowed) continue;
        }

        const target = mainSchemas.get(asciiLower(section.tableName));
        if (!target || !isCompatibleTargetSchema(section, target)) {
          continue;
        }

        const qTable = `main.${quoteIdent(target.tableName)}`;
        const pkWhere = target.pkColIndices
          .map((idx) => `${quoteIdent(target.cols[idx]!)} = ?`)
          .join(' AND ');
        const selectCols = target.cols
          .slice(0, section.nCol)
          .map((c) => quoteIdent(c))
          .join(', ');
        const existsSql = `SELECT 1 FROM ${qTable} WHERE ${pkWhere}`;
        const delSql = `DELETE FROM ${qTable} WHERE ${pkWhere}`;
        const placeholders = new Array<string>(section.nCol).fill('?').join(', ');
        const insSql = `INSERT INTO ${qTable} (${selectCols}) VALUES (${placeholders})`;

        for (const rec of section.records) {
          this.currentStmtId += 1n;
          if (rec.op === OP_INSERT) {
            const pkVals = target.pkColIndices.map((idx) => rec.newVals[idx]!);
            const exists = !hasNullPk(pkVals) && this.rowExists(existsSql, pkVals);
            if (exists) {
              const action = resolveConflict(CONFLICT_CONFLICT, true);
              if (action === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              if (action === CHANGESET_OMIT) continue;
              // REPLACE via DELETE+INSERT restores defaults on extra target columns,
              // updates NOCASE PK spelling, and fires delete/insert triggers and cascades.
              const rc = this.execReplace(delSql, pkVals, insSql, rec.newVals);
              if ((rc & 0xff) === SQLITE_CONSTRAINT) {
                const ca = resolveConflict(CONFLICT_CONSTRAINT, false);
                if (ca === CHANGESET_ABORT) {
                  rollbackSp();
                  return false;
                }
                continue;
              }
              if (rc !== SQLITE_OK) throw this.applyError(rc);
            } else {
              const rc = this.execBoundMutation(insSql, rec.newVals);
              if ((rc & 0xff) === SQLITE_CONSTRAINT) {
                const ca = resolveConflict(CONFLICT_CONSTRAINT, false);
                if (ca === CHANGESET_ABORT) {
                  rollbackSp();
                  return false;
                }
                continue;
              }
              if (rc !== SQLITE_OK) throw this.applyError(rc);
            }
          } else if (rec.op === OP_DELETE) {
            const pkVals = target.pkColIndices.map((idx) => rec.oldVals[idx]!);
            const exists = !hasNullPk(pkVals) && this.rowExists(existsSql, pkVals);
            if (!exists) {
              const action = resolveConflict(CONFLICT_NOTFOUND, false);
              if (action === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              continue;
            }
            if (
              !section.isPatchset &&
              !this.dataMatches(qTable, target, section, pkVals, rec.oldVals)
            ) {
              const action = resolveConflict(CONFLICT_DATA, true);
              if (action === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              if (action === CHANGESET_OMIT) continue;
            }
            const rc = this.execBoundMutation(delSql, pkVals);
            if ((rc & 0xff) === SQLITE_CONSTRAINT) {
              const ca = resolveConflict(CONFLICT_CONSTRAINT, false);
              if (ca === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              continue;
            }
            if (rc !== SQLITE_OK) throw this.applyError(rc);
          } else {
            const pkSource = section.isPatchset ? rec.newVals : rec.oldVals!;
            const pkVals = target.pkColIndices.map((idx) => pkSource[idx]!);
            const exists = !hasNullPk(pkVals) && this.rowExists(existsSql, pkVals);
            if (!exists) {
              const action = resolveConflict(CONFLICT_NOTFOUND, false);
              if (action === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              continue;
            }
            if (
              !section.isPatchset &&
              rec.oldVals !== null &&
              !this.dataMatches(qTable, target, section, pkVals, rec.oldVals)
            ) {
              const action = resolveConflict(CONFLICT_DATA, true);
              if (action === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              if (action === CHANGESET_OMIT) continue;
            }
            const setCols: string[] = [];
            const bindVals: SqlEncodedValue[] = [];
            for (let i = 0; i < section.nCol; i += 1) {
              if (section.abPK[i]! === 0 && rec.newVals[i]!.tag !== 0) {
                setCols.push(`${quoteIdent(target.cols[i]!)} = ?`);
                bindVals.push(rec.newVals[i]!);
              }
            }
            if (setCols.length > 0) {
              for (const pv of pkVals) bindVals.push(pv);
              const updSql = `UPDATE ${qTable} SET ${setCols.join(', ')} WHERE ${pkWhere}`;
              const rc = this.execBoundMutation(updSql, bindVals);
              if ((rc & 0xff) === SQLITE_CONSTRAINT) {
                const ca = resolveConflict(CONFLICT_CONSTRAINT, false);
                if (ca === CHANGESET_ABORT) {
                  rollbackSp();
                  return false;
                }
                continue;
              }
              if (rc !== SQLITE_OK) throw this.applyError(rc);
            }
          }
        }
      }

      if (fkWasOn && this.host.hasDeferredFkViolations()) {
        resolveConflict(CONFLICT_FOREIGN_KEY, false);
        this.host.clearDeferredFkViolations();
      }

      if (fkWasOn && !deferWasOn) {
        const drc = this.host.execRaw('PRAGMA defer_foreign_keys = 0;');
        if (drc !== SQLITE_OK) throw this.applyError(drc);
      }

      const relRc = this.host.execRaw(`RELEASE ${quoteIdent(this.applySavepoint)};`);
      if (relRc !== SQLITE_OK) throw this.applyError(relRc);
      rolledBack = true;
      return true;
    } catch (err) {
      rollbackSp();
      throw err;
    } finally {
      if (fkWasOn && !deferWasOn && this.host.isDbOpen()) {
        this.host.withSuppressedAuth(() => {
          this.host.execRaw('PRAGMA defer_foreign_keys = 0;');
        });
      }
    }
  }

  private applyError(rc: number): Error {
    const base = rc & 0xff;
    if (base === SQLITE_AUTH) {
      return sqliteChangesetError(SQLITE_AUTH, 'authorization denied', 'authorization denied');
    }
    return sqliteChangesetError(rc, this.host.errmsg() || 'SQL logic error');
  }

  private dataMatches(
    qTable: string,
    target: TableSchema,
    section: ParsedSection,
    pkVals: readonly SqlEncodedValue[],
    oldVals: readonly SqlEncodedValue[],
  ): boolean {
    const clauses: string[] = [];
    const binds: SqlEncodedValue[] = [];
    for (let k = 0; k < target.pkColIndices.length; k += 1) {
      clauses.push(`${quoteIdent(target.cols[target.pkColIndices[k]!]!)} = ?`);
      binds.push(pkVals[k]!);
    }
    let hasNonPk = false;
    for (let i = 0; i < section.nCol; i += 1) {
      if (section.abPK[i]! !== 0) continue;
      const exp = oldVals[i]!;
      if (exp.tag === 0) continue;
      hasNonPk = true;
      clauses.push(`${quoteIdent(target.cols[i]!)} IS ?`);
      binds.push(exp);
    }
    if (!hasNonPk) return true;
    return this.rowExists(`SELECT 1 FROM ${qTable} WHERE ${clauses.join(' AND ')}`, binds);
  }

  private execReplace(
    delSql: string,
    pkVals: readonly SqlEncodedValue[],
    insSql: string,
    newVals: readonly SqlEncodedValue[],
  ): number {
    const spRc = this.host.withSuppressedAuth(() =>
      this.host.execRaw(`SAVEPOINT ${quoteIdent(this.rowSavepoint)};`),
    );
    if (spRc !== SQLITE_OK) return spRc;
    const drc = this.execBoundMutation(delSql, pkVals);
    if (drc !== SQLITE_OK) {
      const err = (drc & 0xff) === SQLITE_CONSTRAINT ? null : this.applyError(drc);
      this.host.withSuppressedAuth(() =>
        this.host.execRaw(
          `ROLLBACK TO ${quoteIdent(this.rowSavepoint)}; RELEASE ${quoteIdent(this.rowSavepoint)};`,
        ),
      );
      if (err) throw err;
      return drc;
    }
    const irc = this.execBoundMutation(insSql, newVals);
    if (irc !== SQLITE_OK) {
      const err = (irc & 0xff) === SQLITE_CONSTRAINT ? null : this.applyError(irc);
      this.host.withSuppressedAuth(() =>
        this.host.execRaw(
          `ROLLBACK TO ${quoteIdent(this.rowSavepoint)}; RELEASE ${quoteIdent(this.rowSavepoint)};`,
        ),
      );
      if (err) throw err;
      return irc;
    }
    return this.host.withSuppressedAuth(() =>
      this.host.execRaw(`RELEASE ${quoteIdent(this.rowSavepoint)};`),
    );
  }

  private ensureInternalFunctions(): void {
    if (this.internalFnSlots.length > 0) return;
    const encSlot = this.host.registerInternalScalarFn(this.fnEncode, -1, (cx, argc, argv) => {
      const vals = new Array<SqlEncodedValue>(argc);
      for (let i = 0; i < argc; i += 1) {
        vals[i] = this.host.readArgSqlVal(argv, i);
      }
      this.host.returnBlob(cx, encodeValueTuple(vals));
    });
    const catSlot = this.host.registerInternalScalarFn(this.fnConcat, 2, (cx, _argc, argv) => {
      const a = this.host.readArgSqlVal(argv, 0);
      const b = this.host.readArgSqlVal(argv, 1);
      const ab = a.tag === 4 ? a.bytes : new Uint8Array(0);
      const bb = b.tag === 4 ? b.bytes : new Uint8Array(0);
      const out = new Uint8Array(ab.byteLength + bb.byteLength);
      out.set(ab, 0);
      out.set(bb, ab.byteLength);
      this.host.returnBlob(cx, out);
    });
    const seqSlot = this.host.registerInternalScalarFn(this.fnSeq, 0, (cx) => {
      this.nextSeq += 1n;
      this.host.returnInt64(cx, this.nextSeq);
    });
    const stmtSlot = this.host.registerInternalScalarFn(this.fnStmt, 0, (cx) => {
      this.host.returnInt64(cx, this.currentStmtId);
    });
    this.internalFnSlots.push(encSlot, catSlot, seqSlot, stmtSlot);
  }

  private ensureLogTable(): boolean {
    if (this.logTableCreated) {
      const rows = this.host.queryPragmaRows(
        `SELECT 1 AS ok FROM temp.sqlite_master WHERE type = 'table' AND name = ${quoteLiteral(this.logTable)}`,
      );
      if (rows.length > 0) return true;
      this.logTableCreated = false;
      this.installedTriggers.clear();
    }
    const rc = this.host.execRaw(
      `CREATE TEMP TABLE IF NOT EXISTS ${quoteIdent(this.logTable)} (` +
        'seq INTEGER PRIMARY KEY, ' +
        'stmt_id INTEGER NOT NULL, ' +
        'db_name TEXT NOT NULL, ' +
        'tbl_name TEXT NOT NULL, ' +
        'op INTEGER NOT NULL, ' +
        'pk_sig TEXT NOT NULL, ' +
        'old_vals BLOB, ' +
        'new_vals BLOB' +
        ');',
    );
    if (rc !== SQLITE_OK) return false;
    this.logTableCreated = true;
    return true;
  }

  private queryExistingInternalTriggers(): Set<string> {
    const out = new Set<string>();
    const rows = this.host.queryPragmaRows(
      "SELECT name FROM temp.sqlite_master WHERE type = 'trigger'",
    );
    for (const r of rows) {
      if (typeof r.name === 'string' && r.name.startsWith(this.triggerPrefix)) {
        out.add(r.name);
      }
    }
    return out;
  }

  private dropAllTrackedTriggers(): void {
    const live = this.queryExistingInternalTriggers();
    for (const name of live) {
      this.host.execRaw(`DROP TRIGGER IF EXISTS temp.${quoteIdent(name)};`);
    }
    this.installedTriggers.clear();
    this.lastSchemaVersions.clear();
    this.lastTempSchemaVersion = -1;
    this.lastDbListKey = '';
  }

  private teardownTempObjects(): void {
    this.dropAllTrackedTriggers();
    this.host.execRaw(`DROP TABLE IF EXISTS temp.${quoteIdent(this.logTable)};`);
    this.logTableCreated = false;
    this.lastOrphanCheckTempVer = this.getSchemaVersion('temp');
    if (!this.host.isInTransaction()) {
      this.dirtyAfterTxClose = false;
      this.pendingResync = false;
    }
  }

  private cleanupOrphansIfNeeded(): void {
    const inTx = this.host.isInTransaction();
    const tempVer = this.getSchemaVersion('temp');
    if (
      this.pendingResync ||
      tempVer !== this.lastOrphanCheckTempVer ||
      this.installedTriggers.size > 0
    ) {
      this.teardownTempObjects();
    }
    if (!inTx) {
      this.dirtyAfterTxClose = false;
      this.pendingResync = false;
    }
  }

  private getSchemaVersion(dbName: string): number {
    const rows = this.host.queryPragmaRows(`PRAGMA ${quoteIdent(dbName)}.schema_version`);
    const v = rows[0]?.schema_version;
    return typeof v === 'number' ? v : -1;
  }

  private getAttachedDbMap(): Map<string, string> {
    const rows = this.host.queryPragmaRows('PRAGMA database_list');
    const map = new Map<string, string>();
    for (const r of rows) {
      if (typeof r.name === 'string') map.set(asciiLower(r.name), r.name);
    }
    return map;
  }

  private syncTriggers(force: boolean): void {
    if (this.sessions.size === 0 || this.disposed || !this.host.isDbOpen()) return;
    if (this.reinstallPending) {
      this.dropAllTrackedTriggers();
      this.reinstallPending = false;
      force = true;
    }
    if (this.host.isReadOnly()) {
      const onlyMain = [...this.sessions].every((s) => s.dbLower === 'main');
      if (onlyMain) return;
    }

    const attached = this.getAttachedDbMap();
    const dbListKey = [...attached.keys()].sort().join('\0');
    const tempVer = this.getSchemaVersion('temp');

    // Collect tracked DBs (canonical name) and per-DB table filter sets (null = all tables).
    const wantedByDb = new Map<string, { canonical: string; filters: Set<string> | null }>();
    for (const s of this.sessions) {
      if (s.invalidated) continue;
      const canonical = attached.get(s.dbLower);
      if (canonical === undefined) continue;
      if (this.host.isReadOnly() && s.dbLower === 'main') continue;
      const cur = wantedByDb.get(s.dbLower);
      if (s.tableFilterLower === null) {
        wantedByDb.set(s.dbLower, { canonical, filters: null });
      } else if (cur === undefined) {
        wantedByDb.set(s.dbLower, { canonical, filters: new Set([s.tableFilterLower]) });
      } else if (cur.filters !== null) {
        cur.filters.add(s.tableFilterLower);
      }
    }

    let changed =
      force || dbListKey !== this.lastDbListKey || tempVer !== this.lastTempSchemaVersion;
    if (!changed) {
      for (const [lower, info] of wantedByDb.entries()) {
        if (this.getSchemaVersion(info.canonical) !== this.lastSchemaVersions.get(lower)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;

    // Reconcile against actual temp.sqlite_master so rolled-back installs or closes are corrected.
    const liveTriggers = this.queryExistingInternalTriggers();
    const claimedTriggers = new Set<string>();
    for (const [key, entry] of [...this.installedTriggers.entries()]) {
      let complete = true;
      for (const name of entry.triggerNames) {
        if (!liveTriggers.has(name)) {
          complete = false;
          break;
        }
      }
      if (complete) {
        for (const name of entry.triggerNames) claimedTriggers.add(name);
      } else {
        this.installedTriggers.delete(key);
      }
    }
    for (const name of liveTriggers) {
      if (!claimedTriggers.has(name)) {
        this.host.execRaw(`DROP TRIGGER IF EXISTS temp.${quoteIdent(name)};`);
      }
    }

    if (wantedByDb.size === 0) {
      for (const entry of this.installedTriggers.values()) {
        for (const name of entry.triggerNames) {
          this.host.execRaw(`DROP TRIGGER IF EXISTS temp.${quoteIdent(name)};`);
        }
      }
      this.installedTriggers.clear();
      this.lastDbListKey = dbListKey;
      this.lastTempSchemaVersion = this.getSchemaVersion('temp');
      return;
    }

    this.ensureInternalFunctions();
    if (!this.ensureLogTable()) return;

    const neededKeys = new Set<string>();

    for (const [dbLower, info] of wantedByDb.entries()) {
      const schemas = this.loadDbTableSchemas(info.canonical);
      for (const [lowerName, schema] of schemas.entries()) {
        if (info.filters !== null && !info.filters.has(lowerName)) continue;
        // Installing temp triggers on FTS5 shadow tables corrupts sqlite internals and traps wasm.
        if (schema.isVirtualOrShadow) continue;
        const key = `${dbLower}\0${lowerName}`;
        neededKeys.add(key);

        const existing = this.installedTriggers.get(key);
        if (existing && existing.signature === schema.signature) continue;

        if (existing) {
          for (const trName of existing.triggerNames) {
            this.host.execRaw(`DROP TRIGGER IF EXISTS temp.${quoteIdent(trName)};`);
          }
          this.installedTriggers.delete(key);
        }
        const installed = this.installTableTriggers(schema);
        if (installed) {
          this.installedTriggers.set(key, installed);
        }
      }
      this.lastSchemaVersions.set(dbLower, this.getSchemaVersion(info.canonical));
    }

    for (const [key, entry] of [...this.installedTriggers.entries()]) {
      if (!neededKeys.has(key)) {
        for (const trName of entry.triggerNames) {
          this.host.execRaw(`DROP TRIGGER IF EXISTS temp.${quoteIdent(trName)};`);
        }
        this.installedTriggers.delete(key);
      }
    }

    this.lastDbListKey = dbListKey;
    this.lastTempSchemaVersion = this.getSchemaVersion('temp');
  }

  private loadDbTableSchemas(dbName: string): Map<string, TableSchema> {
    const result = new Map<string, TableSchema>();
    const dbLower = asciiLower(dbName);
    const masterTable =
      dbLower === 'temp' ? 'temp.sqlite_master' : `${quoteIdent(dbName)}.sqlite_master`;
    const tables = this.host.queryPragmaRows(
      `SELECT name, sql FROM ${masterTable} WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`,
    );
    const vtabs = new Set<string>();
    for (const row of tables) {
      if (
        typeof row.name === 'string' &&
        typeof row.sql === 'string' &&
        /^\s*create\s+virtual\s+table\b/i.test(row.sql)
      ) {
        vtabs.add(asciiLower(row.name));
      }
    }
    const isShadow = (lower: string): boolean => {
      for (const suf of FTS5_SHADOW_SUFFIXES) {
        if (lower.endsWith(suf) && vtabs.has(lower.slice(0, -suf.length))) return true;
      }
      return false;
    };

    for (const row of tables) {
      const tableName = row.name;
      if (typeof tableName !== 'string') continue;
      if (dbLower === 'temp' && tableName.startsWith(this.internalPrefix)) continue;

      const info = this.host.queryPragmaRows(
        `PRAGMA ${quoteIdent(dbName)}.table_info(${quoteIdent(tableName)})`,
      );
      if (info.length === 0) continue;

      const cols: string[] = [];
      const pkOrder: number[] = [];
      const defaults: Array<string | null> = [];
      const pkPairs: Array<{ idx: number; order: number }> = [];
      for (let i = 0; i < info.length; i += 1) {
        const colName = info[i]!.name;
        const pk = Number(info[i]!.pk ?? 0);
        if (typeof colName !== 'string') continue;
        cols.push(colName);
        pkOrder.push(pk);
        const dv = info[i]!.dflt_value;
        defaults.push(typeof dv === 'string' ? dv : null);
        if (pk > 0) pkPairs.push({ idx: cols.length - 1, order: pk });
      }
      const lowerName = asciiLower(tableName);
      const isVirtualOrShadow = vtabs.has(lowerName) || isShadow(lowerName);
      if (pkPairs.length === 0 && !vtabs.has(lowerName)) continue;
      pkPairs.sort((a, b) => a.order - b.order);
      const pkColIndices = pkPairs.map((p) => p.idx);
      const pkSig = pkOrder.join(',');
      const signature = `${tableName}\0${cols.join('\x1f')}\0${pkSig}`;
      result.set(lowerName, {
        dbName,
        dbLower,
        tableName,
        lowerName,
        cols,
        pkOrder,
        pkColIndices,
        defaults,
        pkSig,
        signature,
        isVirtualOrShadow,
      });
    }
    return result;
  }

  private installTableTriggers(schema: TableSchema): InstalledTriggerSet | null {
    if (schema.pkColIndices.length === 0) return null;
    const id = ++this.triggerSeq;
    const trBi = `${this.triggerPrefix}${id}_bi`;
    const trBu = `${this.triggerPrefix}${id}_bu`;
    const trAi = `${this.triggerPrefix}${id}_ai`;
    const trAd = `${this.triggerPrefix}${id}_ad`;
    const trAu = `${this.triggerPrefix}${id}_au`;

    const qTarget = `${quoteIdent(schema.dbName)}.${quoteIdent(schema.tableName)}`;
    const qLog = `temp.${quoteIdent(this.logTable)}`;
    const dbLit = quoteLiteral(schema.dbLower);
    const tblLit = quoteLiteral(schema.tableName);
    const pkSigLit = quoteLiteral(schema.pkSig);
    const seqExpr = `${quoteIdent(this.fnSeq)}()`;
    const stmtExpr = `${quoteIdent(this.fnStmt)}()`;
    const bareEnc = buildEncodeExpr(schema.cols, '', this.fnEncode, this.fnConcat);
    const newEnc = buildEncodeExpr(schema.cols, 'NEW', this.fnEncode, this.fnConcat);
    const oldEnc = buildEncodeExpr(schema.cols, 'OLD', this.fnEncode, this.fnConcat);

    const pkNotNullWhen = schema.pkColIndices
      .map((idx) => `NEW.${quoteIdent(schema.cols[idx]!)} IS NOT NULL`)
      .join(' AND ');
    const pkMatchWhere = schema.pkColIndices
      .map((idx) => `${quoteIdent(schema.cols[idx]!)} IS NEW.${quoteIdent(schema.cols[idx]!)}`)
      .join(' AND ');
    const pkChangedWhen = schema.pkColIndices
      .map(
        (idx) => `NEW.${quoteIdent(schema.cols[idx]!)} IS NOT OLD.${quoteIdent(schema.cols[idx]!)}`,
      )
      .join(' OR ');
    const pkIsOldWhere = schema.pkColIndices
      .map((idx) => `${quoteIdent(schema.cols[idx]!)} IS OLD.${quoteIdent(schema.cols[idx]!)}`)
      .join(' AND ');
    const pkColList = schema.pkColIndices.map((idx) => quoteIdent(schema.cols[idx]!)).join(', ');

    const logCols = '(seq, stmt_id, db_name, tbl_name, op, pk_sig, old_vals, new_vals)';
    const stmts = [
      `CREATE TEMP TRIGGER ${quoteIdent(trBi)} BEFORE INSERT ON ${qTarget} WHEN ${pkNotNullWhen} BEGIN ` +
        `INSERT INTO ${qLog}${logCols} ` +
        `SELECT ${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_BEFORE_REPLACE}, ${pkSigLit}, ${bareEnc}, NULL ` +
        `FROM ${qTarget} WHERE ${pkMatchWhere}; END;`,
      `CREATE TEMP TRIGGER ${quoteIdent(trBu)} BEFORE UPDATE OF ${pkColList} ON ${qTarget} WHEN (${pkNotNullWhen}) AND (${pkChangedWhen}) BEGIN ` +
        `INSERT INTO ${qLog}${logCols} ` +
        `SELECT ${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_BEFORE_REPLACE}, ${pkSigLit}, ${bareEnc}, NULL ` +
        `FROM ${qTarget} WHERE (${pkMatchWhere}) AND NOT (${pkIsOldWhere}); END;`,
      `CREATE TEMP TRIGGER ${quoteIdent(trAi)} AFTER INSERT ON ${qTarget} BEGIN ` +
        `INSERT INTO ${qLog}${logCols} ` +
        `VALUES (${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_INSERT}, ${pkSigLit}, NULL, ${newEnc}); END;`,
      `CREATE TEMP TRIGGER ${quoteIdent(trAd)} AFTER DELETE ON ${qTarget} BEGIN ` +
        `INSERT INTO ${qLog}${logCols} ` +
        `VALUES (${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_DELETE}, ${pkSigLit}, ${oldEnc}, NULL); END;`,
      `CREATE TEMP TRIGGER ${quoteIdent(trAu)} AFTER UPDATE ON ${qTarget} BEGIN ` +
        `INSERT INTO ${qLog}${logCols} ` +
        `VALUES (${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_UPDATE}, ${pkSigLit}, ${oldEnc}, ${newEnc}); END;`,
    ];

    const created: string[] = [];
    const names = [trBi, trBu, trAi, trAd, trAu];
    for (let i = 0; i < stmts.length; i += 1) {
      const rc = this.host.execRaw(stmts[i]!);
      if (rc !== SQLITE_OK) {
        for (const name of created) {
          this.host.execRaw(`DROP TRIGGER IF EXISTS temp.${quoteIdent(name)};`);
        }
        return null;
      }
      created.push(names[i]!);
    }
    return { signature: schema.signature, triggerNames: created };
  }

  private evalDefault(bucket: TableBucket, colIdx: number): SqlEncodedValue {
    const cached = bucket.defaultCache[colIdx];
    if (cached !== undefined) return cached;
    const expr = bucket.schema.defaults[colIdx];
    let val: SqlEncodedValue = SQL_VAL_NULL;
    if (expr !== null && expr !== undefined) {
      const { stmtPtr, rc } = this.host.prepareRaw(`SELECT ${expr}`);
      if (rc === SQLITE_OK && stmtPtr !== 0) {
        try {
          if (this.host.stepRaw(stmtPtr) === SQLITE_ROW) {
            val = this.host.readColumnSqlVal(stmtPtr, 0);
          }
        } finally {
          this.host.finalizeRaw(stmtPtr);
        }
      } else if (stmtPtr !== 0) {
        this.host.finalizeRaw(stmtPtr);
      }
    }
    bucket.defaultCache[colIdx] = val;
    return val;
  }

  private buildBytes(session: ActiveSession, isPatchset: boolean): Uint8Array {
    if (session.invalidated) throw schemaChangedError();
    if (!this.logTableCreated) return new Uint8Array(0);
    const exists = this.host.queryPragmaRows(
      `SELECT 1 AS ok FROM temp.sqlite_master WHERE type = 'table' AND name = ${quoteLiteral(this.logTable)}`,
    );
    if (exists.length === 0) return new Uint8Array(0);

    const attached = this.getAttachedDbMap();
    const canonical = attached.get(session.dbLower);
    const liveSchemas =
      canonical !== undefined ? this.loadDbTableSchemas(canonical) : new Map<string, TableSchema>();

    const sql =
      `SELECT stmt_id, tbl_name, op, pk_sig, old_vals, new_vals FROM temp.${quoteIdent(this.logTable)} ` +
      `WHERE seq > ? AND db_name = ? ORDER BY seq ASC`;
    const { stmtPtr, rc: prepRc } = this.host.prepareRaw(sql);
    if (prepRc !== SQLITE_OK || stmtPtr === 0) {
      if (stmtPtr !== 0) this.host.finalizeRaw(stmtPtr);
      return new Uint8Array(0);
    }

    const buckets = new Map<string, TableBucket>();
    try {
      this.host.bindSqlVal(stmtPtr, 1, { tag: 1, int64: session.startSeq });
      this.host.bindSqlVal(stmtPtr, 2, { tag: 3, bytes: utf8Encoder.encode(session.dbLower) });

      while (this.host.stepRaw(stmtPtr) === SQLITE_ROW) {
        const stmtId = this.host.readColumnInt64(stmtPtr, 0);
        const tblName = this.host.readColumnText(stmtPtr, 1);
        const lowerName = asciiLower(tblName);
        if (session.tableFilterLower !== null && lowerName !== session.tableFilterLower) {
          continue;
        }
        const op = Number(this.host.readColumnInt64(stmtPtr, 2));
        const schema = liveSchemas.get(lowerName);
        if (!schema || schema.pkColIndices.length === 0) {
          if (op === OP_BEFORE_REPLACE) continue;
          throw schemaChangedError();
        }
        const pkSig = this.host.readColumnText(stmtPtr, 3);

        let bucket = buckets.get(lowerName);
        if (!bucket) {
          bucket = {
            schema,
            emitName: session.tableFilter !== null ? session.tableFilter : schema.tableName,
            pendingBeforeReplace: new Map(),
            changes: new Map(),
            defaultCache: new Array<SqlEncodedValue | undefined>(schema.cols.length),
          };
          buckets.set(lowerName, bucket);
        }

        const nCol = schema.cols.length;
        const fillAddedCols = (row: SqlEncodedValue[], rawLen: number): void => {
          if (!isPkSigCompatible(pkSig, schema, rawLen)) {
            throw schemaChangedError();
          }
          for (let i = rawLen; i < nCol; i += 1) {
            row[i] = this.evalDefault(bucket!, i);
          }
        };

        if (op === OP_BEFORE_REPLACE) {
          const { vals: oldRow, rawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 4),
            nCol,
          );
          if (!isPkSigCompatible(pkSig, schema, rawLen)) continue;
          fillAddedCols(oldRow, rawLen);
          const pk = buildPkKey(oldRow, schema.pkColIndices);
          if (pk !== null) {
            bucket.pendingBeforeReplace.set(pk, { stmtId, oldRow });
          }
        } else if (op === OP_INSERT) {
          const { vals: newRow, rawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 5),
            nCol,
          );
          fillAddedCols(newRow, rawLen);
          const pk = buildPkKey(newRow, schema.pkColIndices);
          if (pk !== null) {
            const br = bucket.pendingBeforeReplace.get(pk);
            bucket.pendingBeforeReplace.delete(pk);
            if (br && br.stmtId === stmtId) {
              applyRawDelete(bucket, pk, br.oldRow);
            }
            applyRawInsert(bucket, pk, newRow);
          }
        } else if (op === OP_DELETE) {
          const { vals: oldRow, rawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 4),
            nCol,
          );
          fillAddedCols(oldRow, rawLen);
          const pk = buildPkKey(oldRow, schema.pkColIndices);
          if (pk !== null) {
            bucket.pendingBeforeReplace.delete(pk);
            applyRawDelete(bucket, pk, oldRow);
          }
        } else if (op === OP_UPDATE) {
          const { vals: oldRow, rawLen: oldRawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 4),
            nCol,
          );
          const { vals: newRow, rawLen: newRawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 5),
            nCol,
          );
          fillAddedCols(oldRow, oldRawLen);
          fillAddedCols(newRow, newRawLen);
          const oldPk = buildPkKey(oldRow, schema.pkColIndices);
          const newPk = buildPkKey(newRow, schema.pkColIndices);
          if (oldPk !== null) bucket.pendingBeforeReplace.delete(oldPk);
          if (oldPk === null && newPk === null) continue;
          if (oldPk !== null && newPk !== null && oldPk === newPk) {
            applyRawUpdateSamePk(bucket, oldPk, oldRow, newRow);
            continue;
          }
          if (oldPk !== null) {
            applyRawDelete(bucket, oldPk, oldRow);
          }
          if (newPk !== null) {
            const br = bucket.pendingBeforeReplace.get(newPk);
            bucket.pendingBeforeReplace.delete(newPk);
            if (br && br.stmtId === stmtId) {
              applyRawDelete(bucket, newPk, br.oldRow);
            }
            applyRawInsert(bucket, newPk, newRow);
          }
        }
      }
    } finally {
      this.host.finalizeRaw(stmtPtr);
    }

    const out: number[] = [];
    for (const bucket of buckets.values()) {
      encodeBucket(bucket, isPatchset, out);
    }
    return Uint8Array.from(out);
  }

  private rowExists(sql: string, vals: readonly SqlEncodedValue[]): boolean {
    const { stmtPtr, rc } = this.host.prepareRaw(sql);
    if (rc !== SQLITE_OK || stmtPtr === 0) {
      if (stmtPtr !== 0) this.host.finalizeRaw(stmtPtr);
      throw this.applyError(rc || SQLITE_ERROR);
    }
    try {
      for (let i = 0; i < vals.length; i += 1) {
        const brc = this.host.bindSqlVal(stmtPtr, i + 1, vals[i]!);
        if (brc !== SQLITE_OK) throw this.applyError(brc);
      }
      const src = this.host.stepRaw(stmtPtr);
      if (src === SQLITE_ROW) return true;
      if (src === SQLITE_DONE) return false;
      throw this.applyError(src);
    } finally {
      this.host.finalizeRaw(stmtPtr);
    }
  }

  private execBoundMutation(sql: string, vals: readonly SqlEncodedValue[]): number {
    const { stmtPtr, rc } = this.host.prepareRaw(sql);
    if (rc !== SQLITE_OK || stmtPtr === 0) {
      if (stmtPtr !== 0) this.host.finalizeRaw(stmtPtr);
      return rc || SQLITE_ERROR;
    }
    try {
      for (let i = 0; i < vals.length; i += 1) {
        const brc = this.host.bindSqlVal(stmtPtr, i + 1, vals[i]!);
        if (brc !== SQLITE_OK) return brc;
      }
      const src = this.host.stepRaw(stmtPtr);
      return src === SQLITE_DONE || src === SQLITE_ROW ? SQLITE_OK : src;
    } finally {
      this.host.finalizeRaw(stmtPtr);
    }
  }
}

function isCompatibleTargetSchema(section: ParsedSection, target: TableSchema): boolean {
  if (target.pkColIndices.length === 0) return false;
  if (target.cols.length < section.nCol) return false;
  for (let i = 0; i < section.nCol; i += 1) {
    if (target.pkOrder[i]! !== section.abPK[i]!) return false;
  }
  for (let i = section.nCol; i < target.cols.length; i += 1) {
    if (target.pkOrder[i]! > 0) return false;
  }
  return true;
}
