import { Readable } from 'node:stream';

const mk = (items) => ({
  async *[Symbol.asyncIterator]() {
    for (const item of items) yield item;
  },
});

const captureErr = async (fn) => {
  try {
    return { ok: await fn() };
  } catch (err) {
    return { err: err?.name ?? null, code: err?.code ?? null };
  }
};

const rStr = new Response(mk(['<h1>', 'hi', '</h1>']));
const str = { text: await rStr.text(), ct: rStr.headers.get('content-type') };

const rHtml = new Response(mk(['<p>ok</p>']), { headers: { 'content-type': 'text/html' } });
const explicitCt = { text: await rHtml.text(), ct: rHtml.headers.get('content-type') };

const rEmpty = new Response(mk([]));
const empty = { text: await rEmpty.text(), isStream: rEmpty.body instanceof ReadableStream };

const emptyChunks = await new Response(mk(['', 'a', new Uint8Array(0), 'b'])).text();

const u8 = new Uint8Array([65, 66, 67]);
const sab = new SharedArrayBuffer(2);
new Uint8Array(sab).set([68, 69]);
const ab = new Uint8Array([70]).buffer;
const u16 = new Uint16Array([0x4847]);
const dv = new DataView(new Uint8Array([73, 74]).buffer);
const mixed = {
  text: await new Response(
    mk([u8.subarray(1, 3), Buffer.from('!'), new Uint8Array(sab), ab, u16, dv, [75, 76]]),
  ).text(),
  u8Len: u8.byteLength,
  abLen: ab.byteLength,
};

const rReadable = new Response(Readable.from(['hello', ' ', Buffer.from('world')]));
const readableFrom = {
  text: await rReadable.text(),
  ct: rReadable.headers.get('content-type'),
};

async function* gen() {
  yield '1';
  yield '2';
}
const asyncGen = await new Response(gen()).text();

const fnBody = () => {};
fnBody[Symbol.asyncIterator] = async function* () {
  yield 'fn-iter';
};
const fnIter = await new Response(fnBody).text();

const rClone = new Response(mk(['x', 'y']));
const cloned = rClone.clone();
const clone = await Promise.all([rClone.text(), cloned.text()]);

const rTypes = new Response(mk(['hi', new Uint8Array([65]), Buffer.from('B')]));
const typesReader = rTypes.body.getReader();
const chunkTypes = [];
for (let i = 0; i < 3; i++) {
  const { value } = await typesReader.read();
  chunkTypes.push([value instanceof Uint8Array, Buffer.isBuffer(value)]);
}

const rByob = new Response(mk(['hi']));
const byobRead = await rByob.body.getReader({ mode: 'byob' }).read(new Uint8Array(4));
const byob = Buffer.from(byobRead.value).toString();

let opened = false;
let nexts = 0;
let returned = false;
let returnReason = 'unset';
const rLazy = new Response({
  [Symbol.asyncIterator]() {
    opened = true;
    return {
      async next() {
        nexts++;
        return { value: 'v', done: false };
      },
      async return(reason) {
        returned = true;
        returnReason = reason === undefined ? 'undefined' : String(reason);
        return { done: true };
      },
    };
  },
});
const n0 = nexts;
await Promise.resolve();
await Promise.resolve();
const n1 = nexts;
const lazyReader = rLazy.body.getReader();
const firstLazy = Buffer.from((await lazyReader.read()).value).toString();
const n2 = nexts;
await lazyReader.cancel('stop');
const lifecycle = { opened, n0, n1, n2, firstLazy, returned, returnReason };

let s204Called = false;
let s204Nexts = 0;
let s204Err = null;
try {
  new Response(
    {
      [Symbol.asyncIterator]() {
        s204Called = true;
        return {
          async next() {
            s204Nexts++;
            return { done: true };
          },
        };
      },
    },
    { status: 204 },
  );
} catch (err) {
  s204Err = err?.name ?? null;
}

let ctorThrow = 'none';
try {
  new Response({
    [Symbol.asyncIterator]() {
      throw new Error('boom-ctor');
    },
  });
} catch (err) {
  ctorThrow = `${err?.name}:${err?.message}`;
}

let nextThrow = 'none';
try {
  await new Response({
    async *[Symbol.asyncIterator]() {
      yield 'a';
      throw new Error('boom-next');
    },
  }).text();
} catch (err) {
  nextThrow = `${err?.name}:${err?.message}`;
}

const badChunks = {
  num: await captureErr(() => new Response(mk([123])).text()),
  nil: await captureErr(() => new Response(mk([null])).text()),
  undef: await captureErr(() => new Response(mk([undefined])).text()),
};

const nonAsync = {
  nullSym: await new Response({ [Symbol.asyncIterator]: null }).text(),
  undefSym: await new Response({ [Symbol.asyncIterator]: undefined }).text(),
  numSym: (await captureErr(() => new Response({ [Symbol.asyncIterator]: 42 }).text())).err ?? null,
  syncIter: await new Response({
    *[Symbol.iterator]() {
      yield 'x';
    },
  }).text(),
};

const attach = (obj) => {
  obj[Symbol.asyncIterator] = async function* () {
    yield 'iter';
  };
  return obj;
};
const fd = new FormData();
fd.append('a', '1');
const precedence = {
  blob: await new Response(attach(new Blob(['blob']))).text(),
  u8: await new Response(attach(new Uint8Array([65]))).text(),
  ab: await new Response(attach(new Uint8Array([65]).buffer)).text(),
  usp: await new Response(attach(new URLSearchParams({ a: '1' }))).text(),
  fd: new Response(attach(fd)).headers.get('content-type')?.split(';')[0] ?? null,
};

const probeReqErr = (input, init) => {
  let called = false;
  let err = null;
  try {
    new Request(input, {
      ...init,
      body: {
        [Symbol.asyncIterator]() {
          called = true;
          return {
            async next() {
              return { done: true };
            },
          };
        },
      },
    });
  } catch (e) {
    err = e?.name ?? null;
  }
  return { err, called };
};

const reqPost = new Request(
  'http://x.test/',
  Object.freeze({
    method: 'POST',
    duplex: 'half',
    headers: { 'x-a': '1' },
    body: mk(['hi', '!']),
  }),
);
const reqFromPost = new Request(new Request('http://x.test/', { method: 'POST' }), {
  duplex: 'half',
  body: mk(['ok']),
});
const request = {
  get: probeReqErr('http://x.test/', { method: 'GET', duplex: 'half' }),
  head: probeReqErr('http://x.test/', { method: 'head', duplex: 'half' }),
  fromGet: probeReqErr(new Request('http://x.test/'), { duplex: 'half' }),
  noDuplex: probeReqErr('http://x.test/', { method: 'POST' }),
  post: {
    text: await reqPost.text(),
    ct: reqPost.headers.get('content-type'),
    header: reqPost.headers.get('x-a'),
  },
  fromPost: await reqFromPost.text(),
};

console.log(
  JSON.stringify({
    str,
    explicitCt,
    empty,
    emptyChunks,
    mixed,
    readableFrom,
    asyncGen,
    fnIter,
    clone,
    chunkTypes,
    byob,
    lifecycle,
    status204: { err: s204Err, called: s204Called, nexts: s204Nexts },
    ctorThrow,
    nextThrow,
    badChunks,
    nonAsync,
    precedence,
    request,
  }),
);
