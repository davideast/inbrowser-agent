import { Readable } from 'node:stream';
const web = Readable.toWeb(Readable.from(['one', '-', 'two']));
const back = Readable.fromWeb(web);
let text = '';
for await (const chunk of back) text += chunk;
console.log(
  JSON.stringify({
    text,
    hasReadableFrom: typeof ReadableStream.from === 'function',
  }),
);
