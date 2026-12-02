import fsDefault, * as fsNs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fsCjs = require('node:fs');
const warnings = [];
process.on('warning', (w) => {
  warnings.push({ name: w.name, code: w.code, message: w.message });
});

const names = ['F_OK', 'R_OK', 'W_OK', 'X_OK'];
const nsKeys = Object.keys(fsNs);
const cjsKeys = Object.keys(fsCjs);
const descriptors = Object.fromEntries(
  names.map((k) => {
    const d = Object.getOwnPropertyDescriptor(fsCjs, k);
    return [
      k,
      d
        ? {
            hasGet: typeof d.get === 'function',
            hasSet: d.set !== undefined,
            enumerable: d.enumerable,
            configurable: d.configurable,
          }
        : null,
    ];
  }),
);
const defaultValues = {
  F_OK: fsDefault.F_OK,
  R_OK: fsDefault.R_OK,
  W_OK: fsDefault.W_OK,
  X_OK: fsDefault.X_OK,
};
const cjsValues = {
  F_OK: fsCjs.F_OK,
  R_OK: fsCjs.R_OK,
  W_OK: fsCjs.W_OK,
  X_OK: fsCjs.X_OK,
};

await new Promise((resolve) => setTimeout(resolve, 0));

console.log(
  JSON.stringify({
    F_OK: typeof fsNs.F_OK,
    R_OK: typeof fsNs.R_OK,
    W_OK: typeof fsNs.W_OK,
    X_OK: typeof fsNs.X_OK,
    inNs: names.map((k) => k in fsNs),
    inNsKeys: names.map((k) => nsKeys.includes(k)),
    inCjsKeys: names.map((k) => cjsKeys.includes(k)),
    defaultSameAsCjs: fsDefault === fsCjs,
    descriptors,
    defaultValues,
    cjsValues,
    warnings,
    constantsDefined:
      typeof fsNs.constants.F_OK === 'number' &&
      typeof fsNs.constants.R_OK === 'number' &&
      typeof fsNs.constants.W_OK === 'number' &&
      typeof fsNs.constants.X_OK === 'number',
  }),
);
