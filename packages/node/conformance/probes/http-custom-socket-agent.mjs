import http from 'node:http';
import { Duplex } from 'node:stream';

function makeMockAgent(rawResponse) {
  const captured = [];
  class MockAgent extends http.Agent {
    createConnection(_options, cb) {
      let pushed = false;
      const socket = new Duplex({
        write(chunk, _enc, done) {
          captured.push(Buffer.from(chunk));
          done();
          if (!pushed && Buffer.concat(captured).includes('\r\n\r\n')) {
            // Delay response slightly when sending a chunked request body so all writes flush.
            const raw = Buffer.concat(captured).toString('latin1');
            const isChunkedReq = raw.toLowerCase().includes('transfer-encoding: chunked');
            if (!isChunkedReq || raw.endsWith('0\r\n\r\n')) {
              pushed = true;
              queueMicrotask(() => {
                for (const part of rawResponse) {
                  socket.push(typeof part === 'string' ? Buffer.from(part, 'latin1') : part);
                }
                socket.push(null);
              });
            }
          }
        },
        read() {},
      });
      if (typeof cb === 'function') {
        queueMicrotask(() => cb(null, socket));
        return undefined;
      }
      return socket;
    }
  }
  return { agent: new MockAgent(), captured };
}

function sendRequest(opts, rawResponse, bodyChunks = []) {
  return new Promise((resolve, reject) => {
    const { agent, captured } = makeMockAgent(rawResponse);
    const req = http.request({ host: 'mock.local', port: 80, agent, ...opts }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          statusMessage: res.statusMessage,
          headers: res.headers,
          trailers: res.trailers,
          rawTrailers: res.rawTrailers,
          body: Buffer.concat(chunks).toString('utf8'),
          bodyLen: Buffer.concat(chunks).length,
          reqWire: Buffer.concat(captured).toString('latin1'),
        });
      });
    });
    req.on('error', reject);
    for (const c of bodyChunks) req.write(c);
    req.end();
  });
}

// 1. Chunked POST request + chunked 200 response with trailers split across pushes.
const chunked = await sendRequest(
  {
    method: 'POST',
    path: '/submit?a=1',
    headers: { 'x-test': 'yes' },
  },
  [
    'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: X-Checksum\r\nContent-Type: text/plain\r\n\r\n',
    '5\r\nhello\r\n',
    '6\r\n world\r\n0\r\nX-Checksum: abc123\r\n\r\n',
  ],
  ['part1-', 'part2'],
);

// 2. Content-Length framed response.
const fixed = await sendRequest({ method: 'GET', path: '/fixed' }, [
  'HTTP/1.1 201 Created\r\nContent-Length: 9\r\nX-Kind: fixed\r\n\r\n123456789',
]);

// 3. HEAD response with Content-Length: 100 and no body bytes.
const headRes = await sendRequest({ method: 'HEAD', path: '/item' }, [
  'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n',
]);

// 4. 204 No Content response.
const noContent = await sendRequest({ method: 'DELETE', path: '/item' }, [
  'HTTP/1.1 204 No Content\r\nX-Done: 1\r\n\r\n',
]);

// 5. 304 Not Modified response with Content-Length: 50 and no body.
const notModified = await sendRequest({ method: 'GET', path: '/cached' }, [
  'HTTP/1.1 304 Not Modified\r\nContent-Length: 50\r\nETag: "v1"\r\n\r\n',
]);

// 6. Agent.prototype.getName & header validation error codes.
const agentName = new http.Agent().getName({ host: 'example.com', port: 8080 });
function errCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

console.log(
  JSON.stringify({
    chunked: {
      statusCode: chunked.statusCode,
      statusMessage: chunked.statusMessage,
      contentType: chunked.headers['content-type'],
      transferEncoding: chunked.headers['transfer-encoding'],
      body: chunked.body,
      trailers: chunked.trailers,
      rawTrailers: chunked.rawTrailers,
      reqStartLine: chunked.reqWire.split('\r\n')[0],
      reqHasHost: chunked.reqWire.toLowerCase().includes('host: mock.local\r\n'),
      reqHasCustomHeader: chunked.reqWire.toLowerCase().includes('x-test: yes\r\n'),
      reqHasChunkedBody:
        chunked.reqWire.includes('6\r\npart1-\r\n') &&
        chunked.reqWire.includes('5\r\npart2\r\n') &&
        chunked.reqWire.endsWith('0\r\n\r\n'),
    },
    fixed: {
      statusCode: fixed.statusCode,
      statusMessage: fixed.statusMessage,
      contentLength: fixed.headers['content-length'],
      xKind: fixed.headers['x-kind'],
      body: fixed.body,
    },
    head: {
      statusCode: headRes.statusCode,
      contentLength: headRes.headers['content-length'],
      bodyLen: headRes.bodyLen,
    },
    noContent: {
      statusCode: noContent.statusCode,
      xDone: noContent.headers['x-done'],
      bodyLen: noContent.bodyLen,
    },
    notModified: {
      statusCode: notModified.statusCode,
      contentLength: notModified.headers['content-length'],
      etag: notModified.headers.etag,
      bodyLen: notModified.bodyLen,
    },
    agentName,
    badHeaderName: errCode(() => http.validateHeaderName('Bad Name')),
    badHeaderValue: errCode(() => http.validateHeaderValue('X-Ok', 'bad\r\nval')),
  }),
);
