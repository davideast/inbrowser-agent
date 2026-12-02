import { fileURLToPath, fileURLToPathBuffer, format, pathToFileURL } from 'node:url';
import { convertProcessSignalToExitCode, getCallSites, types } from 'node:util';

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? String(err);
  }
}

function namedCaller() {
  return getCallSites(2);
}

const u = pathToFileURL('/tmp/hello world/file.txt');
const buf = fileURLToPathBuffer(u);
const rawBuf = fileURLToPathBuffer('file:///a/%80%ff%2fb');
const badPctBuf = fileURLToPathBuffer('file:///a/%ZZ%2');
const frames = namedCaller();

console.log(
  JSON.stringify({
    href: u.href,
    roundtrip: fileURLToPath(u),
    bufLen: fileURLToPathBuffer.length,
    bufIsBuffer: Buffer.isBuffer(buf),
    bufText: buf.toString('utf8'),
    rawBytes: [...rawBuf],
    badPctBytes: [...badPctBuf],
    localhostBuf: fileURLToPathBuffer('file://localhost/tmp/x').toString('utf8'),
    nullOptsBuf: fileURLToPathBuffer('file:///tmp/n', null).toString('utf8'),
    errBadArg: catchCode(() => fileURLToPathBuffer(123)),
    errBadScheme: catchCode(() => fileURLToPathBuffer('https://example.com/a')),
    errBadHost: catchCode(() => fileURLToPathBuffer('file://example.com/a')),
    errInvalidUrl: catchCode(() => fileURLToPathBuffer('not-a-url')),
    sigLen: convertProcessSignalToExitCode.length,
    sigInt: convertProcessSignalToExitCode('SIGINT'),
    sigTerm: convertProcessSignalToExitCode('SIGTERM'),
    sigKill: convertProcessSignalToExitCode('SIGKILL'),
    sigChld: convertProcessSignalToExitCode('SIGCHLD'),
    sigBad: catchCode(() => convertProcessSignalToExitCode('SIGNOPE')),
    sigNum: catchCode(() => convertProcessSignalToExitCode(15)),
    sigUndef: catchCode(() => convertProcessSignalToExitCode()),
    csLen: getCallSites.length,
    csCount: frames.length,
    csProtoNull: Object.getPrototypeOf(frames[0]) === null,
    csKeys: Object.keys(frames[0]),
    csFn: frames[0].functionName,
    csTypes: [
      typeof frames[0].functionName,
      typeof frames[0].scriptId,
      typeof frames[0].scriptName,
      typeof frames[0].lineNumber,
      typeof frames[0].columnNumber,
      frames[0].column === frames[0].columnNumber,
    ],
    csOptsOnly: getCallSites({ sourceMap: false }).length > 0,
    csErrZero: catchCode(() => getCallSites(0)),
    csErrHigh: catchCode(() => getCallSites(201)),
    csErrFloat: catchCode(() => getCallSites(1.5)),
    csErrNull: catchCode(() => getCallSites(null)),
    csErrArr: catchCode(() => getCallSites([])),
    csErrBadSm: catchCode(() => getCallSites({ sourceMap: 'yes' })),
    fmtLen: format.length,
    fmtStripAll: format(new URL('https://u:p@example.com/a?b=1#c'), {
      auth: false,
      fragment: false,
      search: false,
    }),
    fmtBareQ: format(new URL('https://example.com/a?'), { search: false }),
    fmtBareH: format(new URL('https://example.com/a#'), { fragment: false }),
    fmtBareQKeep: format(new URL('https://example.com/a?'), { search: true }),
    fmtBareHKeep: format(new URL('https://example.com/a#'), { fragment: true }),
    fmtUnicode: format(new URL('https://u:p@xn--bcher-kva.example:8443/a?b=1#c'), {
      unicode: true,
    }),
    fmtCustomUnicode: format(new URL('custom://xn--bcher-kva.example:90/xn--bcher-kva.example'), {
      unicode: true,
    }),
    fmtIpv6: format(new URL('https://u:p@[::1]:8080/a?b=1#c'), { auth: false, unicode: true }),
    fmtMailto: format(new URL('mailto:user@example.com?subject=hi#frag'), {
      auth: false,
      search: false,
      fragment: false,
    }),
    fmtNullOpts: format(new URL('https://a.com'), null),
    fmtFalseOpts: format(new URL('https://a.com'), false),
    fmtBadOptsNum: catchCode(() => format(new URL('https://a.com'), 123)),
    fmtBadOptsArr: catchCode(() => format(new URL('https://a.com'), [])),
    typesKeys: Object.keys(types).sort(),
    typesNoWasmMod: 'isWebAssemblyCompiledModule' in types,
    nativeErrReal: types.isNativeError(new Error('x')),
    nativeErrDom: types.isNativeError(new DOMException('x')),
    nativeErrSup: types.isNativeError(new SuppressedError(1, 2, 'x')),
    nativeErrObjCreate: types.isNativeError(Object.create(Error.prototype)),
    nativeErrFakeTag: types.isNativeError({ [Symbol.toStringTag]: 'Error' }),
    nativeErrProxy: types.isNativeError(new Proxy(new Error('p'), {})),
    genSync: types.isGeneratorObject((function* () {})()),
    genAsync: types.isGeneratorObject((async function* () {})()),
    genFakeSync: types.isGeneratorObject({ [Symbol.toStringTag]: 'Generator' }),
    genFakeAsync: types.isGeneratorObject({ [Symbol.toStringTag]: 'AsyncGenerator' }),
    mapIterReal: types.isMapIterator(new Map().entries()),
    mapIterFake: types.isMapIterator({ [Symbol.toStringTag]: 'Map Iterator' }),
    setIterReal: types.isSetIterator(new Set().values()),
    setIterFake: types.isSetIterator({ [Symbol.toStringTag]: 'Set Iterator' }),
  }),
);
