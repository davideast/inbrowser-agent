'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { PassThrough, Readable, Transform, Writable } = require('node:stream');
const { finished, pipeline } = require('node:stream/promises');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;

async function main() {
  const out = {};

  // 1. Readable.from(async generator) consumed via for-await (concurrent).
  async function runReadable(tag) {
    return als.run(tag, async () => {
      async function* gen() {
        for (const n of [1, 2, 3]) {
          await new Promise((r) => setTimeout(r, 2));
          yield n + ':' + cur();
        }
      }
      const r = Readable.from(gen());
      const seen = [];
      for await (const chunk of r) {
        seen.push(chunk + '->' + cur());
      }
      return { seen, after: cur() };
    });
  }
  out.readableFrom = await Promise.all([runReadable('sA'), runReadable('sB')]);

  // 2. stream/promises pipeline with async Transform and Writable.
  out.pipeline = await als.run('pipe', async () => {
    const collected = [];
    const src = Readable.from(['x', 'y'], { objectMode: true });
    const xf = new Transform({
      objectMode: true,
      transform(chunk, _enc, cb) {
        const enter = cur();
        setTimeout(() => cb(null, chunk + ':' + enter + ':' + cur()), 2);
      },
    });
    const sink = new Writable({
      objectMode: true,
      write(chunk, _enc, cb) {
        collected.push(chunk + '->' + cur());
        cb();
      },
    });
    await pipeline(src, xf, sink);
    return { collected, after: cur() };
  });

  // 3. stream/promises finished.
  out.finished = await als.run('fin', async () => {
    const pt = new PassThrough();
    const done = finished(pt);
    pt.resume();
    als.run('writer', () => setTimeout(() => pt.end('bye'), 5));
    await done;
    return cur();
  });

  // 4. Web ReadableStream + Response.text().
  out.webResponse = await als.run('web', async () => {
    const enc = new TextEncoder();
    const rs = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('hi:' + cur()));
        controller.close();
      },
    });
    const text = await new Response(rs).text();
    return { text, after: cur() };
  });

  console.log(JSON.stringify(out));
}

main();
