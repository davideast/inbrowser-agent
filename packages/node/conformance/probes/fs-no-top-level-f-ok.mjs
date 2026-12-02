import * as fs from 'node:fs';
console.log(
  JSON.stringify({
    F_OK: typeof fs.F_OK,
    R_OK: typeof fs.R_OK,
    W_OK: typeof fs.W_OK,
    X_OK: typeof fs.X_OK,
    constantsDefined:
      typeof fs.constants.F_OK === 'number' &&
      typeof fs.constants.R_OK === 'number' &&
      typeof fs.constants.W_OK === 'number' &&
      typeof fs.constants.X_OK === 'number',
  }),
);
