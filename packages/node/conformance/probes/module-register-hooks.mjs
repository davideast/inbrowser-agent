import fs from 'node:fs';
import * as mod from 'node:module';
import path from 'node:path';

const { registerHooks, createRequire } = mod;
const root = process.env.CONFORMANCE_ROOT || '/work';
const req = createRequire(import.meta.url);

function catchCode(fn) {
  try {
    fn();
    return 'ok';
  } catch (err) {
    return err?.code || err?.name || String(err);
  }
}

const noArgErr = catchCode(() => registerHooks());
const nullErr = catchCode(() => registerHooks(null));
const badResolveErr = catchCode(() => registerHooks({ resolve: 123 }));
const badLoadErr = catchCode(() => registerHooks({ load: 'x' }));
const falsyResolveOk = catchCode(() => {
  const h = registerHooks({ resolve: false });
  h.deregister();
});

const emptyHook = registerHooks({});
const hookShape = {
  frozen: Object.isFrozen(emptyHook),
  keys: Object.keys(emptyHook),
  ctorName: Object.getPrototypeOf(emptyHook)?.constructor?.name ?? null,
  deregType: typeof emptyHook.deregister,
};
emptyHook.deregister();
emptyHook.deregister();

// shortCircuit enforcement
const badShortCircuit = registerHooks({
  resolve(spec) {
    if (spec === 'virtual:missing-sc') return { url: 'virtual:missing-sc' };
    return { url: spec, shortCircuit: true };
  },
});
const missingShortCircuitErr = catchCode(() => req('virtual:missing-sc'));
badShortCircuit.deregister();

// Write a real ESM file to exercise nextResolve / nextLoad source transform chaining.
const realEsmPath = path.join(root, 'hook-target.mjs');
fs.writeFileSync(realEsmPath, 'export const label = "__PLACEHOLDER__";\n', 'utf8');

const lifoOrder = [];
let builtinLoadCount = 0;
let esmDefaultSourceIsBuffer = null;
const h1 = registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'virtual:cjs') {
      lifoOrder.push('h1');
      return { url: 'virtual:cjs', shortCircuit: true };
    }
    if (spec === 'virtual:esm') {
      return { url: 'virtual:esm', shortCircuit: true };
    }
    if (spec === 'virtual:esm-cjs') {
      return { url: 'virtual:esm-cjs', shortCircuit: true };
    }
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url === 'node:querystring') {
      builtinLoadCount++;
    }
    if (url === 'virtual:cjs') {
      return {
        format: 'commonjs',
        source: new TextEncoder().encode('module.exports = { answer: 42 };'),
        shortCircuit: true,
      };
    }
    if (url === 'virtual:esm') {
      return {
        format: 'module',
        source:
          'export const answer = 99; export const metaUrl = import.meta.url; export const metaFile = import.meta.filename;',
        shortCircuit: true,
      };
    }
    if (url === 'virtual:esm-cjs') {
      return {
        format: 'commonjs',
        source: 'exports.named = "from-cjs";',
        shortCircuit: true,
      };
    }
    const loaded = next(url, ctx);
    if (url.endsWith('/hook-target.mjs')) {
      esmDefaultSourceIsBuffer = Buffer.isBuffer(loaded.source);
      const text =
        typeof loaded.source === 'string'
          ? loaded.source
          : Buffer.from(loaded.source).toString('utf8');
      return {
        ...loaded,
        source: text.replace('__PLACEHOLDER__', 'transformed'),
      };
    }
    return loaded;
  },
});
const h2 = registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'virtual:cjs') {
      lifoOrder.push('h2');
    }
    return next(spec, ctx);
  },
});

const cjsMod = req('virtual:cjs');
const cjsResolved = req.resolve('virtual:cjs');
const esmMod = await import('virtual:esm');
const esmCjsMod = await import('virtual:esm-cjs');
const transformedEsm = await import('./hook-target.mjs');
await import('node:querystring');

h1.deregister();
h2.deregister();

const afterDeregErr = catchCode(() => req('virtual:after-dereg'));

// Builtin load hook override (CJS + ESM) and mid-chain deregister error code
const hBuiltin = registerHooks({
  load(url, ctx, next) {
    if (url === 'node:punycode') {
      return {
        format: 'commonjs',
        source: 'module.exports = { mocked: "cjs" };',
        shortCircuit: true,
      };
    }
    if (url === 'node:string_decoder') {
      return { format: 'module', source: 'export const mocked = "esm";', shortCircuit: true };
    }
    return next(url, ctx);
  },
});
const mockedBuiltinCjs = req('node:punycode');
const mockedBuiltinEsm = await import('node:string_decoder');
hBuiltin.deregister();

const hMid = registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'virtual:mid-dereg') {
      hMid.deregister();
      return { url: 'virtual:mid-dereg', shortCircuit: true };
    }
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    return next(url, ctx);
  },
});
const midDeregErr = catchCode(() => req('virtual:mid-dereg'));
hMid.deregister();

console.log(
  JSON.stringify({
    registerHooks: typeof registerHooks,
    fnName: registerHooks.name,
    fnLength: registerHooks.length,
    noArgErr,
    nullErr,
    badResolveErr,
    badLoadErr,
    falsyResolveOk,
    hookShape,
    missingShortCircuitErr,
    lifoOrder,
    cjsMod,
    cjsResolved,
    esmAnswer: esmMod.answer,
    esmMetaUrl: esmMod.metaUrl,
    esmMetaFileType: typeof esmMod.metaFile,
    esmCjsNamed: esmCjsMod.named,
    esmCjsDefault: esmCjsMod.default,
    transformedLabel: transformedEsm.label,
    esmDefaultSourceIsBuffer,
    builtinLoadCount,
    afterDeregErr,
    mockedBuiltinCjs,
    mockedBuiltinEsm: mockedBuiltinEsm.mocked,
    midDeregErr,
  }),
);
