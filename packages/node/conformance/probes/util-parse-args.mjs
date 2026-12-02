import { parseArgs } from 'node:util';

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? String(err);
  }
}

const full = parseArgs({
  args: ['-ab', '--name=alice', '-t', 'x', '-t', 'y', '--no-color', 'pos1', '--', '--not-a-flag'],
  options: {
    alpha: { type: 'boolean', short: 'a' },
    beta: { type: 'boolean', short: 'b' },
    gamma: { type: 'boolean', default: true },
    name: { type: 'string', short: 'n' },
    tag: { type: 'string', short: 't', multiple: true },
    color: { type: 'boolean', default: true },
  },
  allowNegative: true,
  allowPositionals: true,
  tokens: true,
});

const flipBack = parseArgs({
  args: ['--no-color', '--color'],
  options: { color: { type: 'boolean', default: false } },
  allowNegative: true,
});

const loose = parseArgs({
  args: ['--unknown', 'value', '-z', 'tail'],
  strict: false,
});

console.log(
  JSON.stringify({
    values: full.values,
    positionals: full.positionals,
    tokenKinds: full.tokens.map((t) => ({
      kind: t.kind,
      name: t.name ?? null,
      value: t.value ?? null,
      inlineValue: t.inlineValue ?? null,
      index: t.index,
    })),
    flipBack: flipBack.values.color,
    looseValues: loose.values,
    loosePos: loose.positionals,
    errUnknown: catchCode(() => parseArgs({ args: ['--nope'], options: {} })),
    errPositional: catchCode(() => parseArgs({ args: ['pos'], options: {} })),
    errMissingVal: catchCode(() =>
      parseArgs({ args: ['--name'], options: { name: { type: 'string' } } }),
    ),
    errBadArgsType: catchCode(() => parseArgs({ args: 'not-array' })),
  }),
);
