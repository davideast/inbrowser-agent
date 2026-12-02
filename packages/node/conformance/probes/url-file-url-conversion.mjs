import { fileURLToPath, fileURLToPathBuffer, pathToFileURL } from 'node:url';
import { convertProcessSignalToExitCode, getCallSites } from 'node:util';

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
  }),
);
