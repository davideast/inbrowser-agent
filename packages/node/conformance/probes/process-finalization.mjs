import fs from 'node:fs';

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? String(err);
  }
}

const warnings = [];
process.on('warning', (w) => {
  warnings.push({ name: w.name, message: w.message });
});

const events = [];
const keepExit = { tag: 'exit-obj' };
const keepBefore = { tag: 'before-obj' };
const removedByObj = { tag: 'removed-by-obj' };
const removedByFn = { tag: 'removed-by-fn' };

const invalidNull = catchCode(() => process.finalization.register(null, () => {}));
const invalidNum = catchCode(() => process.finalization.registerBeforeExit(42, () => {}));
const invalidArray = catchCode(() => process.finalization.register([], () => {}));
const invalidArrayBefore = catchCode(() => process.finalization.registerBeforeExit([], () => {}));
const unregBeforeInit = catchCode(() => process.finalization.unregister(42));
const unregArray = catchCode(() => process.finalization.unregister([]));

const dispExit = process.finalization.register(keepExit, (obj, evt) => {
  events.push(`${evt}:${obj.tag}`);
});
const dispBefore = process.finalization.registerBeforeExit(keepBefore, (obj, evt) => {
  events.push(`${evt}:${obj.tag}`);
});
process.finalization.register(removedByObj, (obj, evt) => {
  events.push(`unexpected:${evt}:${obj.tag}`);
});
const cancelFn = process.finalization.register(removedByFn, (obj, evt) => {
  events.push(`unexpected:${evt}:${obj.tag}`);
});

const unregPrimitiveActive = catchCode(() => process.finalization.unregister(42));
process.finalization.unregister(removedByObj);
cancelFn();
cancelFn();

process.on('exit', () => {
  // Keep strong references alive until exit callbacks complete.
  void keepExit.tag;
  void keepBefore.tag;
  fs.writeSync(
    1,
    `${JSON.stringify({
      warningCount: warnings.length,
      dispExitType: typeof dispExit,
      dispBeforeType: typeof dispBefore,
      cancelFnType: typeof cancelFn,
      invalidNull,
      invalidNum,
      invalidArray,
      invalidArrayBefore,
      unregBeforeInit,
      unregArray,
      unregPrimitiveActive,
      events,
    })}\n`,
  );
});
