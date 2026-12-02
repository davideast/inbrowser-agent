import { Readable } from 'node:stream';
import { ReadableStreamTee, ReadableStream as WebReadableStream } from 'node:stream/web';

function errCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? String(err);
  }
}

const web = Readable.toWeb(Readable.from(['one', '-', 'two']));
const back = Readable.fromWeb(web);
let text = '';
for await (const chunk of back) text += chunk;

// Node 24 stream/web ReadableStreamTee
const teeSource = new WebReadableStream({
  start(controller) {
    controller.enqueue('alpha');
    controller.enqueue('beta');
    controller.close();
  },
});
const [branch1, branch2] = ReadableStreamTee(teeSource);
const readAll = async (rs) => {
  const reader = rs.getReader();
  const out = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
  }
  return out;
};
const lockedStream = new WebReadableStream();
lockedStream.getReader();

console.log(
  JSON.stringify({
    text,
    hasReadableFrom: typeof ReadableStream.from === 'function',
    teeLen: ReadableStreamTee.length,
    teeBranchesValid: branch1 instanceof WebReadableStream && branch2 instanceof WebReadableStream,
    teeOut1: await readAll(branch1),
    teeOut2: await readAll(branch2),
    teeBadArg: errCode(() => ReadableStreamTee(123)),
    teeLocked: errCode(() => ReadableStreamTee(lockedStream)),
  }),
);
