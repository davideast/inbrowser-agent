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
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_CORRUPT = 11;
const SQLITE_CONSTRAINT = 19;
const SQLITE_MISUSE = 21;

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

const INTERNAL_PREFIX = '__inbrowser_sess_';
const LOG_TABLE = '__inbrowser_sess_log';
const FN_ENCODE = '__inbrowser_sess_enc';
const FN_CONCAT = '__inbrowser_sess_cat';
const FN_SEQ = '__inbrowser_sess_seq';
const FN_STMT = '__inbrowser_sess_stmt';
const APPLY_SAVEPOINT = '__inbrowser_sess_apply_sp';

const MAX_UDF_CHUNK_ARGS = 64;
const INT64_TWO_POW_63 = 2 ** 63;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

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
  readonly tableName: string;
  readonly lowerName: string;
  readonly cols: readonly string[];
  readonly pkOrder: readonly number[];
  readonly pkColIndices: readonly number[];
  readonly signature: string;
}

interface InstalledTriggerSet {
  readonly signature: string;
  readonly triggerNames: readonly string[];
}

interface ActiveSession {
  readonly dbName: string;
  readonly tableFilter: string | null;
  readonly tableFilterLower: string | null;
  readonly startSeq: bigint;
  closed: boolean;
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

function sqliteTypeError(code: string, message: string): TypeError {
  return Object.assign(new TypeError(message), { code });
}

function sqliteStateError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_INVALID_STATE' });
}

function sqliteChangesetError(errcode: number, message: string): Error {
  return Object.assign(new Error(message), {
    code: 'ERR_SQLITE_ERROR',
    errcode,
  });
}

function corruptError(): Error {
  return sqliteChangesetError(SQLITE_CORRUPT, 'database disk image is malformed');
}

function misuseError(): Error {
  return sqliteChangesetError(SQLITE_MISUSE, 'bad parameter or other API misuse');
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
  while (pos < buf.byteLength && vals.length < expectedCount) {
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

function int64EqualsFloat64(i: bigint, f: number): boolean {
  if (!Number.isFinite(f) || Math.trunc(f) !== f) return false;
  if (f < -INT64_TWO_POW_63 || f >= INT64_TWO_POW_63) return false;
  return BigInt(f) === i;
}

/**
 * Matches SQLite's `sqlite3MemCompare` equality used during changeset `DATA` conflict checks:
 * NULL equals NULL, integer 1 equals real 1.0, and cross-class text/blob/number never match.
 */
function sqlValMatchesForApply(expected: SqlEncodedValue, actual: SqlEncodedValue): boolean {
  if (expected.tag === 5 || actual.tag === 5) {
    return expected.tag === 5 && actual.tag === 5;
  }
  if (expected.tag === 1 && actual.tag === 1) return expected.int64 === actual.int64;
  if (expected.tag === 2 && actual.tag === 2) return expected.float64 === actual.float64;
  if (expected.tag === 1 && actual.tag === 2) {
    return int64EqualsFloat64(expected.int64, actual.float64);
  }
  if (expected.tag === 2 && actual.tag === 1) {
    return int64EqualsFloat64(actual.int64, expected.float64);
  }
  if (expected.tag === 3 && actual.tag === 3) return bytesEqual(expected.bytes, actual.bytes);
  if (expected.tag === 4 && actual.tag === 4) return bytesEqual(expected.bytes, actual.bytes);
  return false;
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

function buildEncodeExpr(cols: readonly string[], qualifier: string): string {
  const refs = cols.map((c) => (qualifier ? `${qualifier}.${quoteIdent(c)}` : quoteIdent(c)));
  if (refs.length <= MAX_UDF_CHUNK_ARGS) {
    return `${quoteIdent(FN_ENCODE)}(${refs.join(', ')})`;
  }
  const chunks: string[] = [];
  for (let i = 0; i < refs.length; i += MAX_UDF_CHUNK_ARGS) {
    chunks.push(`${quoteIdent(FN_ENCODE)}(${refs.slice(i, i + MAX_UDF_CHUNK_ARGS).join(', ')})`);
  }
  let expr = chunks[0]!;
  for (let i = 1; i < chunks.length; i += 1) {
    expr = `${quoteIdent(FN_CONCAT)}(${expr}, ${chunks[i]!})`;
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

function applyRawUpdate(
  bucket: TableBucket,
  oldRow: SqlEncodedValue[],
  newRow: SqlEncodedValue[],
): void {
  const { pkColIndices } = bucket.schema;
  const oldPk = buildPkKey(oldRow, pkColIndices);
  const newPk = buildPkKey(newRow, pkColIndices);
  if (oldPk === null && newPk === null) return;
  if (oldPk === null && newPk !== null) {
    applyRawInsert(bucket, newPk, newRow);
    return;
  }
  if (oldPk !== null && newPk === null) {
    applyRawDelete(bucket, oldPk, oldRow);
    return;
  }
  if (oldPk !== newPk) {
    applyRawDelete(bucket, oldPk!, oldRow);
    applyRawInsert(bucket, newPk!, newRow);
    return;
  }
  const pk = oldPk!;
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

function serializeFkRow(row: Record<string, unknown>): string {
  return `${String(row.table)}|${String(row.rowid)}|${String(row.parent)}|${String(row.fkid)}`;
}

function countNewFkViolations(
  before: ReadonlyArray<Record<string, unknown>>,
  after: ReadonlyArray<Record<string, unknown>>,
): number {
  if (after.length === 0) return 0;
  if (before.length === 0) return after.length;
  const counts = new Map<string, number>();
  for (const r of before) {
    const k = serializeFkRow(r);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let added = 0;
  for (const r of after) {
    const k = serializeFkRow(r);
    const prev = counts.get(k) ?? 0;
    if (prev > 0) {
      counts.set(k, prev - 1);
    } else {
      added += 1;
    }
  }
  return added;
}

export class SqliteSessionManager {
  private readonly host: SqliteSessionHost;
  private readonly sessions = new Set<ActiveSession>();
  private readonly installedTriggers = new Map<string, InstalledTriggerSet>();
  private readonly cachedSchemas = new Map<string, TableSchema>();
  private readonly lastSchemaVersions = new Map<string, number>();
  private lastTempSchemaVersion = -1;
  private lastDbListKey = '';
  private internalFnSlots: number[] = [];
  private logTableCreated = false;
  private nextSeq = 0n;
  private currentStmtId = 0n;
  private triggerSeq = 0;
  private disposed = false;

  constructor(host: SqliteSessionHost) {
    this.host = host;
  }

  hasActiveSessions(): boolean {
    return this.sessions.size > 0;
  }

  bumpStmtId(): void {
    this.currentStmtId += 1n;
  }

  beforeStatement(): void {
    if (this.sessions.size === 0 || this.disposed) return;
    this.syncTriggers(false);
    this.currentStmtId += 1n;
  }

  createSession(options: unknown): SessionHandle {
    const { dbName, tableFilter } = parseCreateSessionOptions(options);
    const session: ActiveSession = {
      dbName,
      tableFilter,
      tableFilterLower: tableFilter !== null ? tableFilter.toLowerCase() : null,
      startSeq: this.nextSeq,
      closed: false,
    };
    this.sessions.add(session);
    this.syncTriggers(true);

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
      if (this.sessions.size === 0 && this.host.isDbOpen() && !this.disposed) {
        this.teardownTempObjects();
      } else if (this.host.isDbOpen() && !this.disposed) {
        this.syncTriggers(true);
      }
    };

    return {
      changeset: (): Uint8Array => {
        requireOpenSession();
        return this.buildBytes(session, false);
      },
      patchset: (): Uint8Array => {
        requireOpenSession();
        return this.buildBytes(session, true);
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

  onDbClose(): void {
    this.disposed = true;
    for (const s of this.sessions) {
      s.closed = true;
    }
    this.sessions.clear();
    this.installedTriggers.clear();
    this.cachedSchemas.clear();
    this.lastSchemaVersions.clear();
    this.logTableCreated = false;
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

    if (this.sessions.size > 0) {
      this.syncTriggers(false);
    }

    const fkRows = this.host.queryPragmaRows('PRAGMA foreign_keys');
    const fkWasOn = Number(fkRows[0]?.foreign_keys ?? 0) === 1;
    const inTx = this.host.isInTransaction();
    let deferWasOn = false;
    let preExistingFk: Array<Record<string, unknown>> = [];

    if (fkWasOn) {
      preExistingFk = this.host.queryPragmaRows('PRAGMA foreign_key_check');
      if (!inTx) {
        this.host.execRaw('PRAGMA foreign_keys = OFF;');
      } else {
        const dRows = this.host.queryPragmaRows('PRAGMA defer_foreign_keys');
        deferWasOn = Number(dRows[0]?.defer_foreign_keys ?? 0) === 1;
        if (!deferWasOn) {
          this.host.execRaw('PRAGMA defer_foreign_keys = ON;');
        }
      }
    }

    const spRc = this.host.execRaw(`SAVEPOINT ${quoteIdent(APPLY_SAVEPOINT)};`);
    if (spRc !== SQLITE_OK) {
      this.restoreFkSettings(fkWasOn, inTx, deferWasOn);
      throw sqliteChangesetError(spRc, this.host.errmsg() || 'SQL logic error');
    }

    let rolledBack = false;
    const rollbackSp = (): void => {
      if (rolledBack) return;
      rolledBack = true;
      this.host.execRaw(
        `ROLLBACK TO ${quoteIdent(APPLY_SAVEPOINT)}; RELEASE ${quoteIdent(APPLY_SAVEPOINT)};`,
      );
    };

    const resolveConflict = (kind: number, allowReplace: boolean): number => {
      if (!onConflict) {
        if (kind === CONFLICT_FOREIGN_KEY) {
          throw sqliteChangesetError(SQLITE_CONSTRAINT, 'constraint failed');
        }
        return CHANGESET_ABORT;
      }
      const res = onConflict(kind);
      if (kind === CONFLICT_FOREIGN_KEY) {
        if (res === CHANGESET_OMIT) return CHANGESET_OMIT;
        throw sqliteChangesetError(SQLITE_CONSTRAINT, 'constraint failed');
      }
      if (res === CHANGESET_OMIT) return CHANGESET_OMIT;
      if (res === CHANGESET_ABORT) return CHANGESET_ABORT;
      if (res === CHANGESET_REPLACE && allowReplace) return CHANGESET_REPLACE;
      throw misuseError();
    };

    const filterDecisions = new Map<string, boolean>();
    const mainSchemas = this.loadDbTableSchemas('main');

    try {
      for (const section of sections) {
        if (filter !== null) {
          const cacheKey = section.tableName.toLowerCase();
          let allowed = filterDecisions.get(cacheKey);
          if (allowed === undefined) {
            allowed = Boolean(filter(section.tableName));
            filterDecisions.set(cacheKey, allowed);
          }
          if (!allowed) continue;
        }

        const target = mainSchemas.get(section.tableName.toLowerCase());
        if (!target || !isCompatibleTargetSchema(section, target)) {
          continue;
        }

        const qTable = `main.${quoteIdent(target.tableName)}`;
        const pkWhere = target.pkColIndices
          .map((idx) => `${quoteIdent(target.cols[idx]!)} IS ?`)
          .join(' AND ');
        const selectCols = target.cols
          .slice(0, section.nCol)
          .map((c) => quoteIdent(c))
          .join(', ');
        const selectSql = `SELECT ${selectCols} FROM ${qTable} WHERE ${pkWhere}`;

        for (const rec of section.records) {
          this.currentStmtId += 1n;
          if (rec.op === OP_INSERT) {
            const pkVals = target.pkColIndices.map((idx) => rec.newVals[idx]!);
            const existing = this.fetchSingleRow(selectSql, pkVals, section.nCol);
            if (existing !== null) {
              const action = resolveConflict(CONFLICT_CONFLICT, true);
              if (action === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              if (action === CHANGESET_OMIT) continue;
              // REPLACE existing row's non-PK columns
              const setCols: string[] = [];
              const bindVals: SqlEncodedValue[] = [];
              for (let i = 0; i < section.nCol; i += 1) {
                if (section.abPK[i]! === 0) {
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
                if (rc !== SQLITE_OK) {
                  throw sqliteChangesetError(rc, this.host.errmsg() || 'SQL logic error');
                }
              }
            } else {
              const placeholders = new Array<string>(section.nCol).fill('?').join(', ');
              const insSql = `INSERT INTO ${qTable} (${selectCols}) VALUES (${placeholders})`;
              const rc = this.execBoundMutation(insSql, rec.newVals);
              if ((rc & 0xff) === SQLITE_CONSTRAINT) {
                const ca = resolveConflict(CONFLICT_CONSTRAINT, false);
                if (ca === CHANGESET_ABORT) {
                  rollbackSp();
                  return false;
                }
                continue;
              }
              if (rc !== SQLITE_OK) {
                throw sqliteChangesetError(rc, this.host.errmsg() || 'SQL logic error');
              }
            }
          } else if (rec.op === OP_DELETE) {
            const pkVals = target.pkColIndices.map((idx) => rec.oldVals[idx]!);
            const existing = this.fetchSingleRow(selectSql, pkVals, section.nCol);
            if (existing === null) {
              const action = resolveConflict(CONFLICT_NOTFOUND, false);
              if (action === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              continue;
            }
            if (!section.isPatchset) {
              let dataConflict = false;
              for (let i = 0; i < section.nCol; i += 1) {
                if (!sqlValMatchesForApply(rec.oldVals[i]!, existing[i]!)) {
                  dataConflict = true;
                  break;
                }
              }
              if (dataConflict) {
                const action = resolveConflict(CONFLICT_DATA, true);
                if (action === CHANGESET_ABORT) {
                  rollbackSp();
                  return false;
                }
                if (action === CHANGESET_OMIT) continue;
              }
            }
            const delSql = `DELETE FROM ${qTable} WHERE ${pkWhere}`;
            const rc = this.execBoundMutation(delSql, pkVals);
            if ((rc & 0xff) === SQLITE_CONSTRAINT) {
              const ca = resolveConflict(CONFLICT_CONSTRAINT, false);
              if (ca === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              continue;
            }
            if (rc !== SQLITE_OK) {
              throw sqliteChangesetError(rc, this.host.errmsg() || 'SQL logic error');
            }
          } else {
            // OP_UPDATE
            const pkSource = section.isPatchset ? rec.newVals : rec.oldVals!;
            const pkVals = target.pkColIndices.map((idx) => pkSource[idx]!);
            const existing = this.fetchSingleRow(selectSql, pkVals, section.nCol);
            if (existing === null) {
              const action = resolveConflict(CONFLICT_NOTFOUND, false);
              if (action === CHANGESET_ABORT) {
                rollbackSp();
                return false;
              }
              continue;
            }
            if (!section.isPatchset && rec.oldVals !== null) {
              let dataConflict = false;
              for (let i = 0; i < section.nCol; i += 1) {
                const exp = rec.oldVals[i]!;
                if (exp.tag !== 0 && !sqlValMatchesForApply(exp, existing[i]!)) {
                  dataConflict = true;
                  break;
                }
              }
              if (dataConflict) {
                const action = resolveConflict(CONFLICT_DATA, true);
                if (action === CHANGESET_ABORT) {
                  rollbackSp();
                  return false;
                }
                if (action === CHANGESET_OMIT) continue;
              }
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
              if (rc !== SQLITE_OK) {
                throw sqliteChangesetError(rc, this.host.errmsg() || 'SQL logic error');
              }
            }
          }
        }
      }

      if (fkWasOn) {
        const afterFk = this.host.queryPragmaRows('PRAGMA foreign_key_check');
        if (countNewFkViolations(preExistingFk, afterFk) > 0) {
          resolveConflict(CONFLICT_FOREIGN_KEY, false);
        }
      }

      const relRc = this.host.execRaw(`RELEASE ${quoteIdent(APPLY_SAVEPOINT)};`);
      if (relRc !== SQLITE_OK) {
        throw sqliteChangesetError(relRc, this.host.errmsg() || 'SQL logic error');
      }
      return true;
    } catch (err) {
      rollbackSp();
      throw err;
    } finally {
      this.restoreFkSettings(fkWasOn, inTx, deferWasOn);
    }
  }

  private restoreFkSettings(fkWasOn: boolean, inTx: boolean, deferWasOn: boolean): void {
    if (!fkWasOn) return;
    if (!inTx) {
      this.host.execRaw('PRAGMA foreign_keys = ON;');
    } else if (!deferWasOn) {
      this.host.execRaw('PRAGMA defer_foreign_keys = OFF;');
    }
  }

  private ensureInternalFunctions(): void {
    if (this.internalFnSlots.length > 0) return;
    const encSlot = this.host.registerInternalScalarFn(FN_ENCODE, -1, (cx, argc, argv) => {
      const vals = new Array<SqlEncodedValue>(argc);
      for (let i = 0; i < argc; i += 1) {
        vals[i] = this.host.readArgSqlVal(argv, i);
      }
      this.host.returnBlob(cx, encodeValueTuple(vals));
    });
    const catSlot = this.host.registerInternalScalarFn(FN_CONCAT, 2, (cx, _argc, argv) => {
      const a = this.host.readArgSqlVal(argv, 0);
      const b = this.host.readArgSqlVal(argv, 1);
      const ab = a.tag === 4 ? a.bytes : new Uint8Array(0);
      const bb = b.tag === 4 ? b.bytes : new Uint8Array(0);
      const out = new Uint8Array(ab.byteLength + bb.byteLength);
      out.set(ab, 0);
      out.set(bb, ab.byteLength);
      this.host.returnBlob(cx, out);
    });
    const seqSlot = this.host.registerInternalScalarFn(FN_SEQ, 0, (cx) => {
      this.nextSeq += 1n;
      this.host.returnInt64(cx, this.nextSeq);
    });
    const stmtSlot = this.host.registerInternalScalarFn(FN_STMT, 0, (cx) => {
      this.host.returnInt64(cx, this.currentStmtId);
    });
    this.internalFnSlots.push(encSlot, catSlot, seqSlot, stmtSlot);
  }

  private ensureLogTable(): boolean {
    if (this.logTableCreated) {
      const rows = this.host.queryPragmaRows(
        `SELECT 1 AS ok FROM temp.sqlite_master WHERE type = 'table' AND name = ${quoteLiteral(LOG_TABLE)}`,
      );
      if (rows.length > 0) return true;
      // Transaction rollback removed the temp log table and triggers.
      this.logTableCreated = false;
      this.installedTriggers.clear();
    }
    const rc = this.host.execRaw(
      `CREATE TEMP TABLE IF NOT EXISTS ${quoteIdent(LOG_TABLE)} (` +
        'seq INTEGER PRIMARY KEY, ' +
        'stmt_id INTEGER NOT NULL, ' +
        'db_name TEXT NOT NULL, ' +
        'tbl_name TEXT NOT NULL, ' +
        'op INTEGER NOT NULL, ' +
        'old_vals BLOB, ' +
        'new_vals BLOB' +
        ');',
    );
    if (rc !== SQLITE_OK) return false;
    this.logTableCreated = true;
    return true;
  }

  private teardownTempObjects(): void {
    for (const entry of this.installedTriggers.values()) {
      for (const name of entry.triggerNames) {
        this.host.execRaw(`DROP TRIGGER IF EXISTS temp.${quoteIdent(name)};`);
      }
    }
    this.installedTriggers.clear();
    if (this.logTableCreated) {
      this.host.execRaw(`DROP TABLE IF EXISTS temp.${quoteIdent(LOG_TABLE)};`);
      this.logTableCreated = false;
    }
    this.lastSchemaVersions.clear();
    this.lastTempSchemaVersion = -1;
    this.lastDbListKey = '';
  }

  private getSchemaVersion(dbName: string): number {
    const rows = this.host.queryPragmaRows(`PRAGMA ${quoteIdent(dbName)}.schema_version`);
    const v = rows[0]?.schema_version;
    return typeof v === 'number' ? v : -1;
  }

  private getAttachedDbNames(): Set<string> {
    const rows = this.host.queryPragmaRows('PRAGMA database_list');
    const names = new Set<string>();
    for (const r of rows) {
      if (typeof r.name === 'string') names.add(r.name);
    }
    return names;
  }

  private syncTriggers(force: boolean): void {
    if (this.sessions.size === 0 || this.disposed || !this.host.isDbOpen()) return;
    if (this.host.isReadOnly()) {
      // Read-only main database cannot receive writes; still allow attached writable DBs.
      const onlyMain = [...this.sessions].every((s) => s.dbName === 'main');
      if (onlyMain) return;
    }

    const attached = this.getAttachedDbNames();
    const dbListKey = [...attached].sort().join('\0');
    const tempVer = this.getSchemaVersion('temp');

    // Collect tracked DBs and per-DB table filter sets (null = track all tables).
    const wantedByDb = new Map<string, Set<string> | null>();
    for (const s of this.sessions) {
      if (!attached.has(s.dbName)) continue;
      if (this.host.isReadOnly() && s.dbName === 'main') continue;
      const cur = wantedByDb.get(s.dbName);
      if (s.tableFilterLower === null) {
        wantedByDb.set(s.dbName, null);
      } else if (cur === undefined) {
        wantedByDb.set(s.dbName, new Set([s.tableFilterLower]));
      } else if (cur !== null) {
        cur.add(s.tableFilterLower);
      }
    }

    let changed =
      force || dbListKey !== this.lastDbListKey || tempVer !== this.lastTempSchemaVersion;
    if (!changed) {
      for (const dbName of wantedByDb.keys()) {
        if (this.getSchemaVersion(dbName) !== this.lastSchemaVersions.get(dbName)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;

    if (wantedByDb.size === 0) {
      this.lastDbListKey = dbListKey;
      this.lastTempSchemaVersion = tempVer;
      return;
    }

    this.ensureInternalFunctions();
    if (!this.ensureLogTable()) return;

    const neededKeys = new Set<string>();

    for (const [dbName, filterSet] of wantedByDb.entries()) {
      const schemas = this.loadDbTableSchemas(dbName);
      for (const [lowerName, schema] of schemas.entries()) {
        if (filterSet !== null && !filterSet.has(lowerName)) continue;
        const key = `${dbName}\0${lowerName}`;
        neededKeys.add(key);
        this.cachedSchemas.set(key, schema);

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
      this.lastSchemaVersions.set(dbName, this.getSchemaVersion(dbName));
    }

    for (const [key, entry] of this.installedTriggers.entries()) {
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
    const masterTable =
      dbName === 'temp' ? 'temp.sqlite_master' : `${quoteIdent(dbName)}.sqlite_master`;
    const tables = this.host.queryPragmaRows(
      `SELECT name FROM ${masterTable} WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    );
    for (const row of tables) {
      const tableName = row.name;
      if (typeof tableName !== 'string') continue;
      if (dbName === 'temp' && tableName.startsWith(INTERNAL_PREFIX)) continue;

      const info = this.host.queryPragmaRows(
        `PRAGMA ${quoteIdent(dbName)}.table_info(${quoteIdent(tableName)})`,
      );
      if (info.length === 0) continue;

      const cols: string[] = [];
      const pkOrder: number[] = [];
      const pkPairs: Array<{ idx: number; order: number }> = [];
      for (let i = 0; i < info.length; i += 1) {
        const colName = info[i]!.name;
        const pk = Number(info[i]!.pk ?? 0);
        if (typeof colName !== 'string') continue;
        cols.push(colName);
        pkOrder.push(pk);
        if (pk > 0) pkPairs.push({ idx: cols.length - 1, order: pk });
      }
      if (pkPairs.length === 0) continue;
      pkPairs.sort((a, b) => a.order - b.order);
      const pkColIndices = pkPairs.map((p) => p.idx);
      const signature = `${tableName}\0${cols.join('\x1f')}\0${pkOrder.join(',')}`;
      const lowerName = tableName.toLowerCase();
      result.set(lowerName, {
        dbName,
        tableName,
        lowerName,
        cols,
        pkOrder,
        pkColIndices,
        signature,
      });
    }
    return result;
  }

  private installTableTriggers(schema: TableSchema): InstalledTriggerSet | null {
    const id = ++this.triggerSeq;
    const trBi = `${INTERNAL_PREFIX}tr_${id}_bi`;
    const trAi = `${INTERNAL_PREFIX}tr_${id}_ai`;
    const trAd = `${INTERNAL_PREFIX}tr_${id}_ad`;
    const trAu = `${INTERNAL_PREFIX}tr_${id}_au`;

    const qTarget = `${quoteIdent(schema.dbName)}.${quoteIdent(schema.tableName)}`;
    const qLog = `temp.${quoteIdent(LOG_TABLE)}`;
    const dbLit = quoteLiteral(schema.dbName);
    const tblLit = quoteLiteral(schema.tableName);
    const seqExpr = `${quoteIdent(FN_SEQ)}()`;
    const stmtExpr = `${quoteIdent(FN_STMT)}()`;
    const bareEnc = buildEncodeExpr(schema.cols, '');
    const newEnc = buildEncodeExpr(schema.cols, 'NEW');
    const oldEnc = buildEncodeExpr(schema.cols, 'OLD');

    const pkNotNullWhen = schema.pkColIndices
      .map((idx) => `NEW.${quoteIdent(schema.cols[idx]!)} IS NOT NULL`)
      .join(' AND ');
    const pkMatchWhere = schema.pkColIndices
      .map((idx) => `${quoteIdent(schema.cols[idx]!)} IS NEW.${quoteIdent(schema.cols[idx]!)}`)
      .join(' AND ');

    const stmts = [
      `CREATE TEMP TRIGGER ${quoteIdent(trBi)} BEFORE INSERT ON ${qTarget} WHEN ${pkNotNullWhen} BEGIN ` +
        `INSERT INTO ${qLog}(seq, stmt_id, db_name, tbl_name, op, old_vals, new_vals) ` +
        `SELECT ${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_BEFORE_REPLACE}, ${bareEnc}, NULL ` +
        `FROM ${qTarget} WHERE ${pkMatchWhere}; END;`,
      `CREATE TEMP TRIGGER ${quoteIdent(trAi)} AFTER INSERT ON ${qTarget} BEGIN ` +
        `INSERT INTO ${qLog}(seq, stmt_id, db_name, tbl_name, op, old_vals, new_vals) ` +
        `VALUES (${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_INSERT}, NULL, ${newEnc}); END;`,
      `CREATE TEMP TRIGGER ${quoteIdent(trAd)} AFTER DELETE ON ${qTarget} BEGIN ` +
        `INSERT INTO ${qLog}(seq, stmt_id, db_name, tbl_name, op, old_vals, new_vals) ` +
        `VALUES (${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_DELETE}, ${oldEnc}, NULL); END;`,
      `CREATE TEMP TRIGGER ${quoteIdent(trAu)} AFTER UPDATE ON ${qTarget} BEGIN ` +
        `INSERT INTO ${qLog}(seq, stmt_id, db_name, tbl_name, op, old_vals, new_vals) ` +
        `VALUES (${seqExpr}, ${stmtExpr}, ${dbLit}, ${tblLit}, ${OP_UPDATE}, ${oldEnc}, ${newEnc}); END;`,
    ];

    const created: string[] = [];
    const names = [trBi, trAi, trAd, trAu];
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

  private buildBytes(session: ActiveSession, isPatchset: boolean): Uint8Array {
    if (!this.logTableCreated) return new Uint8Array(0);
    const exists = this.host.queryPragmaRows(
      `SELECT 1 AS ok FROM temp.sqlite_master WHERE type = 'table' AND name = ${quoteLiteral(LOG_TABLE)}`,
    );
    if (exists.length === 0) return new Uint8Array(0);

    const attached = this.getAttachedDbNames();
    const liveSchemas = attached.has(session.dbName)
      ? this.loadDbTableSchemas(session.dbName)
      : new Map<string, TableSchema>();

    const sql =
      `SELECT stmt_id, tbl_name, op, old_vals, new_vals FROM temp.${quoteIdent(LOG_TABLE)} ` +
      `WHERE seq > ? AND db_name = ? ORDER BY seq ASC`;
    const { stmtPtr, rc: prepRc } = this.host.prepareRaw(sql);
    if (prepRc !== SQLITE_OK || stmtPtr === 0) {
      return new Uint8Array(0);
    }

    const buckets = new Map<string, TableBucket>();
    try {
      this.host.bindSqlVal(stmtPtr, 1, { tag: 1, int64: session.startSeq });
      this.host.bindSqlVal(stmtPtr, 2, { tag: 3, bytes: utf8Encoder.encode(session.dbName) });

      while (this.host.stepRaw(stmtPtr) === SQLITE_ROW) {
        const stmtId = this.host.readColumnInt64(stmtPtr, 0);
        const tblName = this.host.readColumnText(stmtPtr, 1);
        const lowerName = tblName.toLowerCase();
        if (session.tableFilterLower !== null && lowerName !== session.tableFilterLower) {
          continue;
        }
        const schema =
          liveSchemas.get(lowerName) ?? this.cachedSchemas.get(`${session.dbName}\0${lowerName}`);
        if (!schema) continue;

        let bucket = buckets.get(lowerName);
        if (!bucket) {
          bucket = {
            schema,
            emitName: session.tableFilter !== null ? session.tableFilter : schema.tableName,
            pendingBeforeReplace: new Map(),
            changes: new Map(),
          };
          buckets.set(lowerName, bucket);
        }

        const op = Number(this.host.readColumnInt64(stmtPtr, 2));
        const nCol = schema.cols.length;
        const fillAddedCols = (row: SqlEncodedValue[], rawLen: number): void => {
          if (rawLen >= nCol || !liveSchemas.has(lowerName)) return;
          const pkVals = schema.pkColIndices.map((idx) => row[idx]!);
          if (pkVals.some((v) => v.tag === 5 || v.tag === 0)) return;
          const qTable = `${quoteIdent(schema.dbName)}.${quoteIdent(schema.tableName)}`;
          const pkWhere = schema.pkColIndices
            .map((idx) => `${quoteIdent(schema.cols[idx]!)} IS ?`)
            .join(' AND ');
          const selCols = schema.cols.map((c) => quoteIdent(c)).join(', ');
          const live = this.fetchSingleRow(
            `SELECT ${selCols} FROM ${qTable} WHERE ${pkWhere}`,
            pkVals,
            nCol,
          );
          if (live) {
            for (let i = rawLen; i < nCol; i += 1) {
              row[i] = live[i]!;
            }
          }
        };
        if (op === OP_BEFORE_REPLACE) {
          const { vals: oldRow, rawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 3),
            nCol,
          );
          fillAddedCols(oldRow, rawLen);
          const pk = buildPkKey(oldRow, schema.pkColIndices);
          if (pk !== null) {
            bucket.pendingBeforeReplace.set(pk, { stmtId, oldRow });
          }
        } else if (op === OP_INSERT) {
          const { vals: newRow, rawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 4),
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
          const { vals: oldRow } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 3),
            nCol,
          );
          const pk = buildPkKey(oldRow, schema.pkColIndices);
          if (pk !== null) {
            bucket.pendingBeforeReplace.delete(pk);
            applyRawDelete(bucket, pk, oldRow);
          }
        } else if (op === OP_UPDATE) {
          const { vals: oldRow, rawLen: oldRawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 3),
            nCol,
          );
          const { vals: newRow, rawLen: newRawLen } = decodeValueTupleWithLen(
            this.host.readColumnBlob(stmtPtr, 4),
            nCol,
          );
          fillAddedCols(oldRow, oldRawLen);
          fillAddedCols(newRow, newRawLen);
          const oldPk = buildPkKey(oldRow, schema.pkColIndices);
          const newPk = buildPkKey(newRow, schema.pkColIndices);
          if (oldPk !== null) bucket.pendingBeforeReplace.delete(oldPk);
          if (newPk !== null) bucket.pendingBeforeReplace.delete(newPk);
          applyRawUpdate(bucket, oldRow, newRow);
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

  private fetchSingleRow(
    sql: string,
    pkVals: readonly SqlEncodedValue[],
    nCol: number,
  ): SqlEncodedValue[] | null {
    const { stmtPtr, rc } = this.host.prepareRaw(sql);
    if (rc !== SQLITE_OK || stmtPtr === 0) {
      throw sqliteChangesetError(rc, this.host.errmsg() || 'SQL logic error');
    }
    try {
      for (let i = 0; i < pkVals.length; i += 1) {
        const brc = this.host.bindSqlVal(stmtPtr, i + 1, pkVals[i]!);
        if (brc !== SQLITE_OK) {
          throw sqliteChangesetError(brc, this.host.errmsg() || 'SQL logic error');
        }
      }
      const src = this.host.stepRaw(stmtPtr);
      if (src === SQLITE_DONE) return null;
      if (src !== SQLITE_ROW) {
        throw sqliteChangesetError(src, this.host.errmsg() || 'SQL logic error');
      }
      const row = new Array<SqlEncodedValue>(nCol);
      for (let i = 0; i < nCol; i += 1) {
        row[i] = this.host.readColumnSqlVal(stmtPtr, i);
      }
      return row;
    } finally {
      this.host.finalizeRaw(stmtPtr);
    }
  }

  private execBoundMutation(sql: string, vals: readonly SqlEncodedValue[]): number {
    const { stmtPtr, rc } = this.host.prepareRaw(sql);
    if (rc !== SQLITE_OK || stmtPtr === 0) return rc;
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
  if (target.cols.length < section.nCol) return false;
  for (let i = 0; i < section.nCol; i += 1) {
    if (target.pkOrder[i]! !== section.abPK[i]!) return false;
  }
  for (let i = section.nCol; i < target.cols.length; i += 1) {
    if (target.pkOrder[i]! > 0) return false;
  }
  return true;
}
