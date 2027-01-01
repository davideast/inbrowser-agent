'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const out = {};

  // Per ECMAScript, direct eval('await 1') inside an async function is a SyntaxError
  // (await is not allowed at top level of EvalScript), while eval of a nested async fn works.
  out.directAwaitInAsync = await als.run('da', async () => {
    try {
      // biome-ignore lint/security/noGlobalEval: intentionally tests direct eval of await
      const v = eval('await 1');
      return { ok: true, v };
    } catch (err) {
      return { ok: false, name: err?.name ?? null, store: cur() };
    }
  });

  // Direct eval with multiple arguments and non-string argument.
  out.multiAndNonString = await als.run('ms', async () => {
    let multi;
    try {
      // Nested in eval so a compile-time error on multi-arg eval does not abort the whole probe.
      // biome-ignore lint/security/noGlobalEval: intentionally tests multi-arg eval
      multi = { ok: true, v: eval("eval('1 + 2', 'ignored')") };
    } catch (err) {
      multi = { ok: false, name: err?.name ?? null, code: err?.code ?? null };
    }
    // biome-ignore lint/security/noGlobalEval: intentionally tests non-string eval
    const nonStr = eval(42);
    return { multi, nonStr, store: cur() };
  });

  // Direct eval inside an async function reading `this` and `als` after await.
  out.afterAwait = await als.run('aa', async () => {
    await null;
    const x = 7;
    // biome-ignore lint/security/noGlobalEval: intentionally tests direct eval after await
    return eval('x + ":" + cur()');
  });

  console.log(JSON.stringify(out));
}

main();
