const flags = process.allowedNodeEnvironmentFlags;
const beforeSize = flags.size;
const addRet = flags.add('--not-a-real-flag');
const delRet = flags.delete('--unhandled-rejections');
flags.clear();
const afterSize = flags.size;

const iterated = [...flags];
const entriesMatch = [...flags.entries()].every(([k, v]) => k === v);
const forEachSeen = [];
flags.forEach((v, k) => {
  if (v === '--unhandled-rejections' && k === v) forEachSeen.push(v);
});

console.log(
  JSON.stringify({
    isSet: flags instanceof Set,
    frozen: Object.isFrozen(flags),
    ctorName: flags.constructor?.name ?? null,
    exact: flags.has('--unhandled-rejections'),
    underscore: flags.has('--unhandled_rejections'),
    bare: flags.has('unhandled-rejections'),
    bareUnderscore: flags.has('unhandled_rejections'),
    withVal: flags.has('--unhandled-rejections=strict'),
    bareWithVal: flags.has('unhandled-rejections=strict'),
    singleDash: flags.has('-unhandled-rejections'),
    missing: flags.has('--definitely-not-a-flag'),
    nonString: flags.has(123),
    addReturnsSelf: addRet === flags,
    stillMissingFake: !flags.has('--not-a-real-flag'),
    deleteFalse: delRet === false,
    sizeUnchanged: beforeSize === afterSize && beforeSize >= 1,
    containsUnhandledInIter: iterated.includes('--unhandled-rejections'),
    entriesMatch,
    forEachFound: forEachSeen,
    keysEqValues: flags.keys === flags.values,
    iterEqValues: flags[Symbol.iterator] === flags.values,
  }),
);
