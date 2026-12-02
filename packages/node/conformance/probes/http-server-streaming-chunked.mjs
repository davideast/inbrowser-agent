import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';

const port = Number(process.env.CONFORMANCE_PORT || 0);

const stats = {
  streamBeforeWriteHead: null,
  streamAfterWriteHead: null,
  streamFinished: false,
  streamWritableEnded: false,
  postCompleteOnEnd: false,
  postBytes: 0,
  postSha256: '',
};

const pageHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>server-streaming-chunked</title></head>
<body>
<script>
(async () => {
  try {
    const resolveUrl = (rel) => new URL(rel, location.href).href;

    async function sha256Hex(bytes) {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    // 1. Incremental chunked response streaming
    const streamRes = await fetch(resolveUrl('stream'));
    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    let streamedText = '';
    let chunkReads = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunkReads += 1;
      streamedText += decoder.decode(value, { stream: true });
    }
    streamedText += decoder.decode();

    // 2. Implicit Content-Length via setHeader + single end()
    const fixedRes = await fetch(resolveUrl('fixed-implicit'));
    const fixedBody = await fixedRes.text();

    // 3. writeHead + single end() without explicit Content-Length -> chunked
    const whSingleRes = await fetch(resolveUrl('writehead-single'));
    const whSingleBody = await whSingleRes.text();

    // 4. Streaming 96 KiB binary POST request body + streamed binary response
    const postPayload = new Uint8Array(96 * 1024);
    for (let i = 0; i < postPayload.length; i++) {
      postPayload[i] = (i * 29 + 13) & 0xff;
    }
    const expectedPostSha = await sha256Hex(postPayload);
    const postRes = await fetch(resolveUrl('echo-post'), {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: postPayload,
    });
    const echoedBytes = new Uint8Array(await postRes.arrayBuffer());
    const echoedSha = await sha256Hex(echoedBytes);

    // 5. Bodyless responses: HEAD, 204, 304
    const headRes = await fetch(resolveUrl('head-item'), { method: 'HEAD' });
    const headBytes = (await headRes.arrayBuffer()).byteLength;

    const noContentRes = await fetch(resolveUrl('no-content'));
    const noContentBytes = (await noContentRes.arrayBuffer()).byteLength;

    const notModifiedRes = await fetch(resolveUrl('not-modified'));
    const notModifiedBytes = (await notModifiedRes.arrayBuffer()).byteLength;

    // 6. Streamed gzip response decoded transparently
    const gzipRes = await fetch(resolveUrl('gzip'));
    const gzipBody = await gzipRes.text();

    // 7. Server-side stats
    const serverStats = await fetch(resolveUrl('stats')).then((r) => r.json());

    window.__conformanceResult = {
      stream: {
        status: streamRes.status,
        contentType: streamRes.headers.get('content-type'),
        xStream: streamRes.headers.get('x-stream'),
        contentLength: streamRes.headers.get('content-length'),
        transferEncoding: streamRes.headers.get('transfer-encoding'),
        text: streamedText,
        streamedIncrementally: chunkReads >= 2,
      },
      fixedImplicit: {
        status: fixedRes.status,
        contentLength: fixedRes.headers.get('content-length'),
        transferEncoding: fixedRes.headers.get('transfer-encoding'),
        xMulti: fixedRes.headers.get('x-multi'),
        body: fixedBody,
      },
      writeHeadSingle: {
        status: whSingleRes.status,
        contentLength: whSingleRes.headers.get('content-length'),
        transferEncoding: whSingleRes.headers.get('transfer-encoding'),
        body: whSingleBody,
      },
      echoPost: {
        status: postRes.status,
        byteLength: echoedBytes.byteLength,
        shaMatches: echoedSha === expectedPostSha,
        serverShaMatches: serverStats.postSha256 === expectedPostSha,
      },
      head: {
        status: headRes.status,
        contentLength: headRes.headers.get('content-length'),
        xHead: headRes.headers.get('x-head'),
        bytes: headBytes,
      },
      noContent: {
        status: noContentRes.status,
        xEmpty: noContentRes.headers.get('x-empty'),
        bytes: noContentBytes,
      },
      notModified: {
        status: notModifiedRes.status,
        etag: notModifiedRes.headers.get('etag'),
        bytes: notModifiedBytes,
      },
      gzip: {
        status: gzipRes.status,
        bodyLength: gzipBody.length,
        startsCorrectly: gzipBody.startsWith('gzip-stream-payload-'),
        endsCorrectly: gzipBody.endsWith('gzip-stream-payload-'),
      },
      serverStats: {
        streamBeforeWriteHead: serverStats.streamBeforeWriteHead,
        streamAfterWriteHead: serverStats.streamAfterWriteHead,
        streamFinished: serverStats.streamFinished,
        streamWritableEnded: serverStats.streamWritableEnded,
        postCompleteOnEnd: serverStats.postCompleteOnEnd,
        postBytes: serverStats.postBytes,
      },
    };
  } catch (err) {
    window.__conformanceError = err instanceof Error ? err.message : String(err);
  }
})();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
    return;
  }
  if (url === '/stream') {
    stats.streamBeforeWriteHead = res.headersSent;
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'x-stream': 'yes',
    });
    stats.streamAfterWriteHead = res.headersSent;
    res.flushHeaders();
    res.on('finish', () => {
      stats.streamFinished = res.finished;
      stats.streamWritableEnded = res.writableEnded;
    });
    res.write('chunk-1|');
    setTimeout(() => {
      res.write('chunk-2|');
      setTimeout(() => {
        res.end('chunk-3');
      }, 20);
    }, 20);
    return;
  }
  if (url === '/fixed-implicit') {
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('x-multi', ['one', 'two']);
    res.end('fixed-payload');
    return;
  }
  if (url === '/writehead-single') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('chunked-single');
    return;
  }
  if (url === '/echo-post' && req.method === 'POST') {
    const chunks = [];
    const hash = crypto.createHash('sha256');
    req.on('data', (chunk) => {
      chunks.push(chunk);
      hash.update(chunk);
    });
    req.on('end', () => {
      const full = Buffer.concat(chunks);
      stats.postCompleteOnEnd = req.complete;
      stats.postBytes = full.length;
      stats.postSha256 = hash.digest('hex');
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const third = Math.floor(full.length / 3);
      res.write(full.subarray(0, third));
      setTimeout(() => {
        res.write(full.subarray(third, third * 2));
        setTimeout(() => {
          res.end(full.subarray(third * 2));
        }, 10);
      }, 10);
    });
    return;
  }
  if (url === '/head-item' && req.method === 'HEAD') {
    res.setHeader('content-length', '123');
    res.setHeader('x-head', 'ok');
    res.end();
    return;
  }
  if (url === '/no-content') {
    res.writeHead(204, { 'x-empty': 'yes' });
    res.end();
    return;
  }
  if (url === '/not-modified') {
    res.writeHead(304, { etag: '"v1"' });
    res.end();
    return;
  }
  if (url === '/gzip') {
    const gz = zlib.gzipSync(Buffer.from('gzip-stream-payload-'.repeat(20)));
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'content-encoding': 'gzip',
    });
    res.write(gz.subarray(0, 20));
    setTimeout(() => res.end(gz.subarray(20)), 10);
    return;
  }
  if (url === '/stats') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(stats));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  console.log(`READY ${actualPort}`);
});
