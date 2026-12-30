import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';

const root = process.env.CONFORMANCE_ROOT || '/work';
const dir = path.join(root, 'req-esm');
const write = (rel, content) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
};
const urlOf = (rel) => pathToFileURL(path.join(dir, rel)).href;
const req = createRequire(path.join(dir, 'entry.cjs'));
const catchCode = (fn) => {
  try {
    fn();
    return 'ok';
  } catch (err) {
    return err?.code || err?.name || String(err);
  }
};

// 1. require()-first with mutable live bindings, re-export chain, and static/dynamic import().
write(
  'rf-base.mjs',
  [
    'globalThis.__rfRuns = (globalThis.__rfRuns || 0) + 1;',
    'export let count = 1;',
    'export function inc() { return count++; }',
    'export const set = (v) => (count = v);',
  ].join('\n'),
);
write('rf-re.mjs', 'export { count as total, inc } from "./rf-base.mjs";\n');
write(
  'rf-reader.mjs',
  'import { total } from "./rf-re.mjs"; import { count } from "./rf-base.mjs"; export const read = () => [count, total];\n',
);

// 2. import()-first with mutable live bindings and bridge back through require() -> import().
write(
  'if-base.mjs',
  [
    'globalThis.__ifRuns = (globalThis.__ifRuns || 0) + 1;',
    'export let n = 10;',
    'export const bump = () => ++n;',
  ].join('\n'),
);
write('if-bridge.mjs', 'export { n as bridged } from "./if-base.mjs";\n');
write(
  'if-reader.mjs',
  'import { bridged } from "./if-bridge.mjs"; export const read = () => bridged;\n',
);
write(
  'if-def.mjs',
  'export default function() { return 7; }\nexport let k = 1;\nexport const inc = () => ++k;\n',
);

// 3. __esModule interop marker and namespace shape.
write(
  'with-def.mjs',
  'export default function() { return 3; }\nexport let b = 1;\nexport const a = 2;\n',
);
write('def-esmod-false.mjs', 'export default 1;\nexport const __esModule = false;\n');
write('def-esmod-true.mjs', 'export default 1;\nexport const __esModule = true;\n');
write('num-keys.mjs', 'const a = 1, b = 2, c = 3;\nexport { a as "10", b as "2", c as "a" };\n');

// 4. Star, ambiguous, and diamond re-exports + missing export errors.
write('star-a.mjs', 'export const dup = 1;\nexport const onlyA = "a";\nexport default "skip";\n');
write('star-b.mjs', 'export const dup = 2;\nexport const onlyB = "b";\n');
write('star-ambig.mjs', 'export * from "./star-a.mjs";\nexport * from "./star-b.mjs";\n');
write('star-d1.mjs', 'export * from "./star-a.mjs";\n');
write('star-d2.mjs', 'export * from "./star-a.mjs";\n');
write('star-diamond.mjs', 'export * from "./star-d1.mjs";\nexport * from "./star-d2.mjs";\n');
write('imp-missing.mjs', 'import { nope } from "./star-a.mjs";\n');
write('reexp-missing.mjs', 'export { nope } from "./star-a.mjs";\n');
write('imp-ambig.mjs', 'import { dup } from "./star-ambig.mjs";\n');

// 5. "module.exports" (direct, undefined, with default, via export *, via CJS export *, mutated).
write(
  'me-direct.mjs',
  'let v = 1;\nexport default 99;\nexport { v as "module.exports" };\nexport const bump = () => { v = 2; };\n',
);
write('me-undef.mjs', 'const v = undefined;\nexport { v as "module.exports" };\n');
write('me-star.mjs', 'export * from "./me-direct.mjs";\n');
write('cjs-leaf.cjs', 'exports.x = 1;\nexports.y = 2;\n');
write('me-star-cjs.mjs', 'export * from "./cjs-leaf.cjs";\nexport const extra = 9;\n');
write(
  'esm-reads-cjs.mjs',
  'import c, { x, "module.exports" as me } from "./cjs-leaf.cjs";\nexport const get = () => [c.x, x, c === me];\n',
);

// 6. module-sync export condition + package ordering.
write(
  'node_modules/ms-first/package.json',
  JSON.stringify({
    name: 'ms-first',
    exports: { '.': { 'module-sync': './sync.mjs', import: './imp.mjs', require: './req.cjs' } },
  }),
);
write('node_modules/ms-first/sync.mjs', 'export const which = "module-sync";\n');
write('node_modules/ms-first/imp.mjs', 'export const which = "import";\n');
write('node_modules/ms-first/req.cjs', 'module.exports = { which: "require" };\n');
write(
  'node_modules/req-first/package.json',
  JSON.stringify({
    name: 'req-first',
    exports: { '.': { require: './req.cjs', 'module-sync': './sync.mjs' } },
  }),
);
write('node_modules/req-first/sync.mjs', 'export const which = "module-sync";\n');
write('node_modules/req-first/req.cjs', 'module.exports = { which: "require" };\n');
write('imp-ms.mjs', 'import { which } from "ms-first";\nexport { which };\n');

// 7. ERR_REQUIRE_ASYNC_MODULE (direct, transitive, await using, post-import, TLA-then-import).
write(
  'tla-direct.mjs',
  'globalThis.__tlaRan = true;\nawait Promise.resolve();\nexport const v = 9;\n',
);
write('tla-side.mjs', 'globalThis.__tlaSide = true;\n');
write(
  'tla-parent.mjs',
  'import "./tla-side.mjs";\nimport "./tla-direct.mjs";\nexport const p = 1;\n',
);
write(
  'tla-await-using.mjs',
  'await using r = { [Symbol.asyncDispose]() {} };\nexport const ok = 1;\n',
);
write('tla-settled-leaf.mjs', 'await Promise.resolve();\nexport const z = 3;\n');
write(
  'tla-settled-mid.mjs',
  'import { z } from "./tla-settled-leaf.mjs";\nexport const w = z + 1;\n',
);
write('tla-sync-sib.mjs', 'export const s = 5;\n');
write('tla-settled-both.mjs', 'import "./tla-sync-sib.mjs";\nimport "./tla-settled-leaf.mjs";\n');
write('tla-missing.mjs', 'import "./does-not-exist.mjs";\nawait 1;\n');
write(
  'tla-self.mjs',
  'import { createRequire } from "node:module";\nconst r = createRequire(import.meta.url);\nawait Promise.resolve();\ntry { r("./tla-self.mjs"); } catch (e) { globalThis.__tlaSelf = e.code; }\n',
);

// 8. Cycles: ESM<->ESM (hoisted fn + TDZ), ERR_REQUIRE_CYCLE_MODULE, CJS<->ESM.
write(
  'cyc-a.mjs',
  'import { fromA } from "./cyc-b.mjs";\nexport function hi() { return "hi"; }\nexport let late = 4;\nexport { fromA };\n',
);
write(
  'cyc-b.mjs',
  'import { hi, late } from "./cyc-a.mjs";\nlet tdz = "ok";\ntry { void typeof late; } catch (e) { tdz = e.name; }\nexport const fromA = [hi(), tdz];\n',
);
write(
  'cyc-self.mjs',
  'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("./cyc-self.mjs");\n',
);
write('cyc-cjs-static.cjs', 'exports.a = 1;\nexports.e = require("./cyc-esm-static.mjs");\n');
write('cyc-esm-static.mjs', 'import { a } from "./cyc-cjs-static.cjs";\nexport { a };\n');
write(
  'cyc-cjs-cr.cjs',
  'exports.x = 1;\nexports.e = require("./cyc-esm-cr.mjs");\nexports.y = 2;\n',
);
write(
  'cyc-esm-cr.mjs',
  'import { createRequire } from "node:module";\nconst c = createRequire(import.meta.url)("./cyc-cjs-cr.cjs");\nexport const snap = [c.x, Object.hasOwn(c, "y")];\nexport const later = () => [c.x, c.y];\n',
);
write('cyc-e2c.mjs', 'import "./cyc-e2c-mid.cjs";\nexport const ok = true;\n');
write(
  'cyc-e2c-mid.cjs',
  'try { require("./cyc-e2c.mjs"); } catch (e) { globalThis.__e2c = e.code; }\n',
);
write('cyc-imp-parent.mjs', 'import "./cyc-imp-child.mjs";\nexport const p = 1;\n');
write(
  'cyc-imp-child.mjs',
  'import { createRequire } from "node:module";\nconst r = createRequire(import.meta.url);\ntry { r("./cyc-imp-parent.mjs"); } catch (e) { globalThis.__impParentCyc = e.code; }\ntry { r("./cyc-imp-child.mjs"); } catch (e) { globalThis.__impSelfCyc = e.code; }\n',
);

// 9. delete require.cache, failed evaluation caching, syntax retry, JSON sharing, TS, import.meta.
write(
  'del.mjs',
  'globalThis.__delRuns = (globalThis.__delRuns || 0) + 1;\nexport const c = globalThis.__delRuns;\n',
);
write(
  'fail-req.mjs',
  'globalThis.__fr = (globalThis.__fr || 0) + 1;\nthrow new Error("fr-" + globalThis.__fr);\n',
);
write(
  'fail-imp.mjs',
  'globalThis.__fi = (globalThis.__fi || 0) + 1;\nthrow new Error("fi-" + globalThis.__fi);\n',
);
write('fixable.mjs', 'export const = ;\n');
write('cfg.json', '{"ok":true}\n');
write('json-user.mjs', 'import cfg from "./cfg.json" with { type: "json" };\nexport { cfg };\n');
write('typed.mts', 'export const typed: number = 42;\n');
write('ambig.js', 'export const ambig = "esm";\n');
write(
  'meta.mjs',
  [
    'export const info = {',
    '  urlEnds: import.meta.url.endsWith("/req-esm/meta.mjs"),',
    '  fileEnds: import.meta.filename.endsWith("/req-esm/meta.mjs"),',
    '  dirEnds: import.meta.dirname.endsWith("/req-esm"),',
    '  main: import.meta.main,',
    '  resolvedEnds: import.meta.resolve("./typed.mts").endsWith("/req-esm/typed.mts"),',
    '  topThisUndef: this === undefined,',
    '  argsType: typeof arguments,',
    '};',
  ].join('\n'),
);
write('hook-dep.mjs', 'export const d = 1;\n');
write('hook-root.mjs', 'import { d } from "./hook-dep.mjs";\nexport const r = d + 1;\n');

// Execute checks.
const rfReq = req('./rf-base.mjs');
const rfReReq = req('./rf-re.mjs');
const rfImp = await import(urlOf('rf-base.mjs'));
const rfReader = await import(urlOf('rf-reader.mjs'));
const rfBefore = [rfReq.count, rfReReq.total, rfImp.count, ...rfReader.read()];
const rfIncRet = rfReq.inc();
const rfAfter1 = [rfReq.count, rfReReq.total, rfImp.count, ...rfReader.read()];
rfImp.set(5);
const rfAfter2 = [rfReq.count, rfReReq.total, rfImp.count, ...rfReader.read()];

const ifImp = await import(urlOf('if-base.mjs'));
const ifReq = req('./if-base.mjs');
const ifBridge = req('./if-bridge.mjs');
const ifReader = await import(urlOf('if-reader.mjs'));
const ifBefore = [ifImp.n, ifReq.n, ifBridge.bridged, ifReader.read()];
ifImp.bump();
const ifAfter = [ifImp.n, ifReq.n, ifBridge.bridged, ifReader.read()];

const ifDefImp = await import(urlOf('if-def.mjs'));
const ifDefReq = req('./if-def.mjs');
ifDefImp.inc();

const wdReq = req('./with-def.mjs');
const wdImp = await import(urlOf('with-def.mjs'));
const defFalseReq = req('./def-esmod-false.mjs');
const defTrueReq = req('./def-esmod-true.mjs');
const defTrueImp = await import(urlOf('def-esmod-true.mjs'));

const me1 = req('./me-direct.mjs');
const meStar = req('./me-star.mjs');
(await import(urlOf('me-direct.mjs'))).bump();
const meCached = req('./me-direct.mjs');
delete req.cache[path.join(dir, 'me-direct.mjs')];
const meAfterDel = req('./me-direct.mjs');
const meUndef = req('./me-undef.mjs');
const meStarCjs = req('./me-star-cjs.mjs');
const erc = req('./esm-reads-cjs.mjs');
const ercBefore = erc.get();
req('./cjs-leaf.cjs').x = 99;
const ercAfter = erc.get();

const tlaParentErr = catchCode(() => req('./tla-parent.mjs'));
const tlaSideRan = Boolean(globalThis.__tlaSide);
const tlaRan = Boolean(globalThis.__tlaRan);
const tlaDirectErr = catchCode(() => req('./tla-direct.mjs'));
const tlaAwaitUsingErr = catchCode(() => req('./tla-await-using.mjs'));
const tlaMissingErr = catchCode(() => req('./tla-missing.mjs'));
const tlaThenImp = (await import(urlOf('tla-direct.mjs'))).v;
await import(urlOf('tla-settled-mid.mjs'));
await import(urlOf('tla-settled-both.mjs'));
await import(urlOf('tla-self.mjs'));
const tlaSettledLeafErr = catchCode(() => req('./tla-settled-leaf.mjs'));
const tlaSettledMidErr = catchCode(() => req('./tla-settled-mid.mjs'));
const tlaSyncSib = req('./tla-sync-sib.mjs').s;

const cycA = req('./cyc-a.mjs');
const cycSelfErr = catchCode(() => req('./cyc-self.mjs'));
const cycCjsStaticErr = catchCode(() => req('./cyc-cjs-static.cjs'));
const cycCjsCr = req('./cyc-cjs-cr.cjs');
req('./cyc-e2c.mjs');
await import(urlOf('cyc-imp-parent.mjs'));

const del1 = req('./del.mjs').c;
delete req.cache[path.join(dir, 'del.mjs')];
const del2 = req('./del.mjs').c;

let fr1;
let fr2;
let fr3;
try {
  req('./fail-req.mjs');
} catch (e) {
  fr1 = e;
}
try {
  req('./fail-req.mjs');
} catch (e) {
  fr2 = e;
}
try {
  await import(urlOf('fail-req.mjs'));
} catch (e) {
  fr3 = e;
}

let fi1;
let fi2;
try {
  await import(urlOf('fail-imp.mjs'));
} catch (e) {
  fi1 = e;
}
try {
  req('./fail-imp.mjs');
} catch (e) {
  fi2 = e;
}

const fix1 = catchCode(() => req('./fixable.mjs'));
write('fixable.mjs', 'export const fixed = 1;\n');
const fix2 = req('./fixable.mjs').fixed;

const jsonUser = req('./json-user.mjs');
const jsonImp = await import(urlOf('cfg.json'), { with: { type: 'json' } });

const hookEvents = [];
const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('/hook-root.mjs') || url.endsWith('/hook-dep.mjs')) {
      hookEvents.push([
        path.basename(url),
        ctx.conditions.includes('require'),
        ctx.conditions.includes('import'),
        ctx.conditions.includes('module-sync'),
      ]);
    }
    return next(url, ctx);
  },
});
const hookVal = req('./hook-root.mjs').r;
hook.deregister();

console.log(
  JSON.stringify({
    feature: process.features.require_module,
    extensions: Object.keys(req.extensions),
    noExtMjs: catchCode(() => req('./rf-base')),
    rf: {
      runs: globalThis.__rfRuns,
      sameRef: rfReq === rfImp,
      before: rfBefore,
      incRet: rfIncRet,
      after1: rfAfter1,
      after2: rfAfter2,
      inCache: req.cache[path.join(dir, 'rf-base.mjs')]?.exports === rfReq,
      hasEsModule: '__esModule' in rfReq,
      isNs: types.isModuleNamespaceObject(rfReq),
      isProxy: types.isProxy(rfReq),
      protoNull: Object.getPrototypeOf(rfReq) === null,
      extensible: Object.isExtensible(rfReq),
      sealed: Object.isSealed(rfReq),
      frozen: Object.isFrozen(rfReq),
      desc: Object.getOwnPropertyDescriptor(rfReq, 'count'),
      setOk: Reflect.set(rfReq, 'count', 99),
    },
    ifFirst: {
      runs: globalThis.__ifRuns,
      sameRef: ifReq === ifImp,
      before: ifBefore,
      after: ifAfter,
      defSameRef: ifDefReq === ifDefImp,
      defKeys: Object.keys(ifDefReq),
      defK: ifDefReq.k,
      defName: ifDefReq.default.name,
    },
    esModule: {
      wdKeys: Object.keys(wdReq),
      wdSame: wdReq === wdImp,
      wdImpHas: '__esModule' in wdImp,
      wdDefName: wdReq.default.name,
      wdDesc: Object.getOwnPropertyDescriptor(wdReq, '__esModule'),
      defFalse: defFalseReq.__esModule,
      defTrueSame: defTrueReq === defTrueImp,
      numKeys: Object.keys(req('./num-keys.mjs')),
    },
    stars: {
      ambigKeys: Object.keys(req('./star-ambig.mjs')),
      diamondKeys: Object.keys(req('./star-diamond.mjs')),
      missing: catchCode(() => req('./imp-missing.mjs')),
      reexpMissing: catchCode(() => req('./reexp-missing.mjs')),
      ambigImport: catchCode(() => req('./imp-ambig.mjs')),
    },
    moduleExports: {
      me1,
      meStar,
      meCached,
      meAfterDel,
      meUndefIsUndef: meUndef === undefined,
      meStarCjsSame: meStarCjs === req('./cjs-leaf.cjs'),
      ercBefore,
      ercAfter,
    },
    moduleSync: {
      msFirstReq: req('ms-first').which,
      msFirstImp: (await import(urlOf('imp-ms.mjs'))).which,
      reqFirst: req('req-first').which,
    },
    tla: {
      tlaParentErr,
      tlaSideRan,
      tlaRan,
      tlaDirectErr,
      tlaAwaitUsingErr,
      tlaMissingErr,
      tlaThenImp,
      tlaSettledLeafErr,
      tlaSettledMidErr,
      tlaSelf: globalThis.__tlaSelf,
      tlaSyncSib,
    },
    cycles: {
      esm: [cycA.fromA, cycA.late],
      self: cycSelfErr,
      cjsStatic: cycCjsStaticErr,
      cjsCr: [cycCjsCr.e.snap, cycCjsCr.e.later()],
      e2c: globalThis.__e2c,
      impParent: globalThis.__impParentCyc,
      impSelf: globalThis.__impSelfCyc,
    },
    cacheAndErrors: {
      del: [del1, del2],
      fr: [
        fr1?.message,
        fr1 === fr2,
        fr1 === fr3,
        globalThis.__fr,
        Boolean(req.cache[path.join(dir, 'fail-req.mjs')]),
      ],
      fi: [fi1?.message, fi1 === fi2, globalThis.__fi],
      fix: [fix1, fix2],
      jsonShared: jsonUser.cfg === jsonImp.default,
    },
    formats: {
      typed: req('./typed.mts').typed,
      ambig: req('./ambig.js').ambig,
    },
    meta: req('./meta.mjs').info,
    hooks: { hookVal, hookEvents },
  }),
);
