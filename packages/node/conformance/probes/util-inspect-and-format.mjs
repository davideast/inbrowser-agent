import util from 'node:util';

const customSym = Symbol.for('nodejs.util.inspect.custom');
const circ = { name: 'root' };
circ.self = circ;

const withCustom = {
  [customSym](depth, opts, inspect) {
    return `Custom(${depth},${inspect({ k: 1 }, opts)})`;
  },
};

const withGetter = {
  get computed() {
    return 7;
  },
};

const withHidden = {};
Object.defineProperty(withHidden, 'secret', { value: 99, enumerable: false });

console.log(
  JSON.stringify({
    nestedDepth1: util.inspect({ a: { b: { c: 1 } } }, { depth: 1, colors: false }),
    sorted: util.inspect({ z: 1, a: 2, m: 3 }, { sorted: true, colors: false }),
    circular: util.inspect(circ, { colors: false }),
    map: util.inspect(
      new Map([
        ['k', 1],
        ['j', 2],
      ]),
      { colors: false },
    ),
    set: util.inspect(new Set([1, 2]), { colors: false }),
    custom: util.inspect(withCustom, { depth: 2, colors: false }),
    numSep: util.inspect({ n: 1000000, b: 1000000n }, { numericSeparator: true, colors: false }),
    getters: util.inspect(withGetter, { getters: true, colors: false }),
    maxArr: util.inspect([1, 2, 3, 4], { maxArrayLength: 2, colors: false }),
    hiddenOff: util.inspect(withHidden, { showHidden: false, colors: false }),
    hiddenOn: util.inspect(withHidden, { showHidden: true, colors: false }),
    fmtBasic: util.format('%s=%d i=%i f=%f %%', 'x', 42, 3.9, 1.5, 'tail'),
    fmtJsonCirc: util.format('%j', circ),
    fmtOpts: util.formatWithOptions({ depth: 0, sorted: true, colors: false }, '%O', {
      b: { c: 1 },
      a: 2,
    }),
    stripAnsi: util.stripVTControlCharacters(
      '\u001b[31mred\u001b[39m plain \u001b[1mbold\u001b[22m',
    ),
    diffResult: util.diff(['a', 'b', 'c'], ['a', 'x', 'c']),
  }),
);
