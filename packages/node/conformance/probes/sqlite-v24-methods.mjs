import { constants, DatabaseSync, StatementSync } from 'node:sqlite';

function captureErr(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return {
      name: err?.name ?? null,
      code: err?.code ?? null,
      errcode: err?.errcode ?? null,
      errstr: err?.errstr ?? null,
    };
  }
}

const dbProto = DatabaseSync.prototype;
const stProto = StatementSync.prototype;

// 1. All 45 sqlite.constants entries (sorted by key for deterministic comparison)
const sortedConstants = Object.fromEntries(
  Object.keys(constants)
    .sort()
    .map((k) => [k, constants[k]]),
);

// 2. SQLTagStore CRUD, null-prototype rows, LRU eviction, clear, and validation
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, secret TEXT);');
const defaultStore = db.createTagStore();
const store = db.createTagStore(2);
const runRes = store.run`INSERT INTO items (name, secret) VALUES (${'alice'}, ${'s1'})`;
store.run`INSERT INTO items (name, secret) VALUES (${'bob'}, ${'s2'})`;
const got = store.get`SELECT id, name FROM items WHERE name = ${'alice'}`;
const gotIsNullProto = Object.getPrototypeOf(got) === null;
const sizeAfter2 = store.size;
const allRows = store.all`SELECT name FROM items ORDER BY id`;
const sizeAfterEvict = store.size;
const iterRows = [...store.iterate`SELECT name FROM items WHERE id = ${2}`];
const tagValidation = {
  zero: captureErr(() => db.createTagStore(0)),
  str: captureErr(() => db.createTagStore('2')),
  directCtor: captureErr(() => new store.constructor()),
  nonArray: captureErr(() => store.get('SELECT 1')),
  empty: captureErr(() => store.get([])),
  objParam: captureErr(() => store.get`SELECT ${{ a: 1 }} AS x`),
};
store.clear();
const sizeAfterClear = store.size;

// 3. StatementSync columns() and setReturnArrays(true)
const colStmt = db.prepare('SELECT id, name AS label FROM items ORDER BY id');
const colMeta = colStmt.columns();
colStmt.setReturnArrays(true);
const arrayRows = colStmt.all();
colStmt.close();

// 4. enableDefensive + options.defensive + FTS5 shadow table guard
const defDb = new DatabaseSync(':memory:');
defDb.exec('CREATE TABLE t (x INT); PRAGMA writable_schema = ON;');
const defWritableInitial = defDb.prepare('PRAGMA writable_schema').get().writable_schema;
const defBlockedMaster = captureErr(() => defDb.exec('DELETE FROM sqlite_schema WHERE 1=0'));
defDb.exec("CREATE VIRTUAL TABLE ft USING fts5(body); INSERT INTO ft VALUES ('hello');");
const defBlockedShadow = captureErr(() => defDb.exec('DELETE FROM ft_data'));
defDb.enableDefensive(false);
defDb.exec('PRAGMA writable_schema = ON;');
const defWritableOff = defDb.prepare('PRAGMA writable_schema').get().writable_schema;
const defAllowedMaster = captureErr(() => defDb.exec('DELETE FROM sqlite_schema WHERE 1=0'));
const defAllowedShadow = captureErr(() => defDb.exec('DELETE FROM ft_data WHERE 1=0'));
defDb.enableDefensive(true);
const defReblockedMaster = captureErr(() => defDb.exec('DELETE FROM sqlite_schema WHERE 1=0'));
const defBadArg = captureErr(() => defDb.enableDefensive(1));
defDb.close();

const optDb = new DatabaseSync(':memory:', { defensive: false });
optDb.exec('PRAGMA writable_schema = ON;');
const optWritable = optDb.prepare('PRAGMA writable_schema').get().writable_schema;
optDb.close();

// 5. setAuthorizer DENY, IGNORE (SELECT/WHERE/INSERT/UPDATE), clear, validation
const seen = [];
db.setAuthorizer((action, arg1, arg2, dbName, view) => {
  seen.push([action, arg1, arg2, dbName, view]);
  if (action === constants.SQLITE_DELETE) return constants.SQLITE_DENY;
  if (action === constants.SQLITE_READ && arg2 === 'secret') return constants.SQLITE_IGNORE;
  return constants.SQLITE_OK;
});
const masked = db
  .prepare('SELECT id, name, secret FROM items WHERE secret IS NULL ORDER BY id')
  .all();
const maskedEq = db.prepare("SELECT id FROM items WHERE secret = 's1'").all();
const denyDelete = captureErr(() => db.prepare('DELETE FROM items WHERE id = 1'));
const denyExec = captureErr(() => db.exec('DELETE FROM items WHERE id = 1'));

db.setAuthorizer((action) =>
  action === constants.SQLITE_INSERT || action === constants.SQLITE_UPDATE
    ? constants.SQLITE_IGNORE
    : constants.SQLITE_OK,
);
db.prepare("INSERT INTO items (name, secret) VALUES ('carol', 's3')").run();
db.prepare("UPDATE items SET name = 'changed' WHERE id = 1").run();
db.setAuthorizer(null);
const afterIgnoreWrites = db.prepare('SELECT id, name, secret FROM items ORDER BY id').all();

const authValidation = {
  undef: captureErr(() => db.setAuthorizer()),
  badReturn: captureErr(() => {
    db.setAuthorizer(() => 99);
    db.prepare('SELECT 1');
  }),
  strReturn: captureErr(() => {
    db.setAuthorizer(() => 'ok');
    db.prepare('SELECT 1');
  }),
  thrown: captureErr(() => {
    db.setAuthorizer(() => {
      throw new Error('auth-boom');
    });
    db.prepare('SELECT 1');
  }),
};
db.setAuthorizer(null);

// 6. Regression checks: trigger with CASE..END, policy re-prepare on cached/prepared statements,
//    leading semicolon in prepare(), and column-deny error message.
db.exec('CREATE TABLE trig_log (v INT);');
db.exec(
  'CREATE TRIGGER tr_case AFTER INSERT ON items BEGIN SELECT CASE WHEN 1 THEN 1 END; INSERT INTO trig_log VALUES (NEW.id); END;',
);
db.exec("INSERT INTO items (name, secret) VALUES ('dave', 's4');");
const trigLogRows = db.prepare('SELECT v FROM trig_log ORDER BY v').all();
db.exec("DELETE FROM items WHERE name = 'dave'; DROP TRIGGER tr_case; DROP TABLE trig_log;");

const cachedStmt = db.prepare('SELECT name, secret FROM items WHERE id = 1');
const preAuthRow = cachedStmt.get();
const cachedTagBefore = store.get`SELECT name FROM items WHERE id = ${1}`;
db.setAuthorizer((action, arg1, arg2) => {
  if (action === constants.SQLITE_READ && arg1 === 'items' && arg2 === 'secret') {
    return constants.SQLITE_DENY;
  }
  return constants.SQLITE_OK;
});
let colDenyMsg = null;
try {
  cachedStmt.get();
} catch (err) {
  colDenyMsg = {
    code: err?.code ?? null,
    errcode: err?.errcode ?? null,
    msg: err?.message ?? null,
  };
}
db.setAuthorizer(() => constants.SQLITE_DENY);
const cachedTagDenied = captureErr(() => store.get`SELECT name FROM items WHERE id = ${1}`);
db.setAuthorizer((action, _a1, arg2) =>
  action === constants.SQLITE_READ && arg2 === 'secret'
    ? constants.SQLITE_IGNORE
    : constants.SQLITE_OK,
);
const cachedStmtIgnored = cachedStmt.get();
db.setAuthorizer(null);
const cachedStmtRestored = cachedStmt.get();
cachedStmt.close();

// Pre-prepared sqlite_master statement expires when enableDefensive(true) is called
const defExpDb = new DatabaseSync(':memory:', { defensive: false });
defExpDb.exec('CREATE TABLE t (x INT); PRAGMA writable_schema = ON;');
const preMasterStmt = defExpDb.prepare('DELETE FROM sqlite_schema WHERE 1=0');
defExpDb.enableDefensive(true);
const preMasterBlocked = captureErr(() => preMasterStmt.run());
defExpDb.close();

// Leading semicolon in prepare()
const semiStmt = db.prepare('; SELECT 1 AS x');
const leadingSemi = { src: semiStmt.sourceSQL, row: semiStmt.get() };
semiStmt.close();

// 7. StatementSync close / Symbol.dispose and DatabaseSync Symbol.dispose + closed tag store
const stmt = db.prepare('SELECT 1 AS one');
stmt[Symbol.dispose]();
stmt[Symbol.dispose]();
const afterStmtDispose = captureErr(() => stmt.get());
db[Symbol.dispose]();
const isOpenAfterDispose = db.isOpen;
db[Symbol.dispose]();
const closedStoreGet = captureErr(() => store.get`SELECT 1`);
const closedCreateTagStore = captureErr(() => db.createTagStore());
const closedEnableDefensive = captureErr(() => db.enableDefensive(true));
const closedSetAuthorizer = captureErr(() => db.setAuthorizer(null));

console.log(
  JSON.stringify({
    createTagStore: typeof dbProto.createTagStore,
    enableDefensive: typeof dbProto.enableDefensive,
    setAuthorizer: typeof dbProto.setAuthorizer,
    dbDispose: typeof dbProto[Symbol.dispose],
    columns: typeof stProto.columns,
    setReturnArrays: typeof stProto.setReturnArrays,
    stmtClose: typeof stProto.close,
    stmtDispose: typeof stProto[Symbol.dispose],
    constantsCount: Object.keys(sortedConstants).length,
    constants: sortedConstants,
    tagStore: {
      defaultCap: defaultStore.capacity,
      cap: store.capacity,
      sameDb: store.db === db,
      runRes,
      got,
      gotIsNullProto,
      sizeAfter2,
      allRows,
      sizeAfterEvict,
      iterRows,
      sizeAfterClear,
      tagValidation,
    },
    statement: {
      colMeta,
      arrayRows,
    },
    defensive: {
      defWritableInitial,
      defBlockedMaster,
      defBlockedShadow,
      defWritableOff,
      defAllowedMaster,
      defAllowedShadow,
      defReblockedMaster,
      defBadArg,
      optWritable,
    },
    authorizer: {
      masked,
      maskedEq,
      denyDelete,
      denyExec,
      afterIgnoreWrites,
      hasSelect: seen.some((e) => e[0] === constants.SQLITE_SELECT),
      hasReadSecret: seen.some(
        (e) =>
          e[0] === constants.SQLITE_READ &&
          e[1] === 'items' &&
          e[2] === 'secret' &&
          e[3] === 'main',
      ),
      hasDelete: seen.some((e) => e[0] === constants.SQLITE_DELETE && e[1] === 'items'),
      authValidation,
    },
    regressions: {
      trigLogRows,
      preAuthRow,
      cachedTagBefore,
      colDenyMsg,
      cachedTagDenied,
      cachedStmtIgnored,
      cachedStmtRestored,
      preMasterBlocked,
      leadingSemi,
    },
    dispose: {
      afterStmtDispose,
      isOpenAfterDispose,
      closedStoreGet,
      closedCreateTagStore,
      closedEnableDefensive,
      closedSetAuthorizer,
    },
  }),
);
