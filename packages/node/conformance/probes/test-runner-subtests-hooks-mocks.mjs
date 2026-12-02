import fs from 'node:fs';
import path from 'node:path';
import { mock, run } from 'node:test';

const root = process.env.CONFORMANCE_ROOT || '/work';
const suiteFile = path.join(root, 'sample-suite.test.mjs');
fs.writeFileSync(
  suiteFile,
  [
    "import assert from 'node:assert/strict';",
    "import { after, afterEach, before, beforeEach, describe, it } from 'node:test';",
    'const log = [];',
    "describe('suite', () => {",
    "  before(() => log.push('before'));",
    "  after(() => log.push('after'));",
    "  beforeEach(() => log.push('be'));",
    "  afterEach(() => log.push('ae'));",
    "  it('adds', async (t) => {",
    "    await t.test('sub', () => assert.equal(1 + 1, 2));",
    "    log.push('t1');",
    '  });',
    "  it('checks order', () => {",
    "    assert.deepEqual(log, ['before', 'be', 't1', 'ae', 'be']);",
    '  });',
    "  it.skip('skipped', () => { throw new Error('should not run'); });",
    '});',
  ].join('\n'),
  'utf8',
);

const passed = [];
const failed = [];
const skipped = [];
const stream = run({ files: [suiteFile] });
for await (const event of stream) {
  if (event.type === 'test:pass') {
    if (event.data.skip) skipped.push(event.data.name);
    else passed.push(event.data.name);
  } else if (event.type === 'test:fail') {
    failed.push(event.data.name);
  }
}

// mock.fn, mock.method, mock.timers
const fn = mock.fn((a, b) => a + b);
const r1 = fn(2, 3);
fn.mock.mockImplementationOnce(() => 99);
const r2 = fn(2, 3);
const target = { greet: (name) => `hi ${name}` };
const spy = mock.method(target, 'greet', (name) => `hello ${name}`);
const greeted = target.greet('world');
const spyCalls = spy.mock.callCount();
mock.restoreAll();
const afterRestore = target.greet('world');

mock.timers.enable({ apis: ['setTimeout'] });
const timerHits = [];
setTimeout(() => timerHits.push('a'), 50);
setTimeout(() => timerHits.push('b'), 120);
mock.timers.tick(60);
const midHits = [...timerHits];
mock.timers.tick(60);
mock.timers.reset();

console.log(
  JSON.stringify({
    passed: passed.sort(),
    failed: failed.sort(),
    skipped: skipped.sort(),
    r1,
    r2,
    fnCalls: fn.mock.callCount(),
    greeted,
    spyCalls,
    afterRestore,
    midHits,
    timerHits,
  }),
);
