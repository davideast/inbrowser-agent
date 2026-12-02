import { DatabaseSync, StatementSync } from 'node:sqlite';
const dbProto = DatabaseSync.prototype;
const stProto = StatementSync.prototype;
console.log(
  JSON.stringify({
    createTagStore: typeof dbProto.createTagStore,
    enableDefensive: typeof dbProto.enableDefensive,
    setAuthorizer: typeof dbProto.setAuthorizer,
    dbDispose: typeof dbProto[Symbol.dispose],
    columns: typeof stProto.columns,
    setReturnArrays: typeof stProto.setReturnArrays,
  }),
);
