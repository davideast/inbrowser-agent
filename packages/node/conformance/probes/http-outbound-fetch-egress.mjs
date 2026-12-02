import http from 'node:http';

const target = process.env.CONFORMANCE_HTTP_TARGET;
if (!target) {
  throw new Error('CONFORMANCE_HTTP_TARGET env var is required');
}
const base = new URL(target);

function doRequest(input, options, bodyChunks = []) {
  return new Promise((resolve, reject) => {
    const onResponse = (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          statusCode: res.statusCode,
          statusMessage: res.statusMessage,
          headers: res.headers,
          body: buf.toString('utf8'),
          bodyBytes: buf.length,
        });
      });
    };
    const req =
      options === undefined
        ? http.request(input, onResponse)
        : http.request(input, options, onResponse);
    req.on('error', reject);
    for (const chunk of bodyChunks) {
      req.write(chunk);
    }
    req.end();
  });
}

function doGet(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          statusCode: res.statusCode,
          statusMessage: res.statusMessage,
          headers: res.headers,
          body: buf.toString('utf8'),
          bodyBytes: buf.length,
        });
      });
    });
    req.on('error', reject);
  });
}

function captureError(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err && typeof err === 'object' ? err.code || err.name : String(err);
  }
}

// 1. GET via http.get with URL string and custom header
const getRes = await doGet(`${target}/echo?k=get`, {
  headers: { 'x-probe': 'get-val' },
});
const getJson = JSON.parse(getRes.body);

// 2. HEAD method (bodyless response with headers preserved)
const headRes = await doRequest(`${target}/echo?k=head`, {
  method: 'HEAD',
  headers: { 'x-probe': 'head-val' },
});

// 3. POST method with JSON body, multi-value header, Authorization, and Content-Type
const postPayload = JSON.stringify({ hello: 'world', n: 42 });
const postRes = await doRequest(
  `${target}/echo?k=post`,
  {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-probe': 'post-val',
      'x-multi': ['one', 'two'],
      authorization: 'Bearer tok-1',
    },
  },
  [postPayload],
);
const postJson = JSON.parse(postRes.body);

// 4. PUT method with binary payload
const binaryInput = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
const putRes = await doRequest(
  {
    hostname: base.hostname,
    port: Number(base.port),
    path: '/echo?k=put',
    method: 'PUT',
    headers: {
      'content-type': 'application/octet-stream',
      'x-probe': 'put-bin',
    },
  },
  undefined,
  [binaryInput],
);
const putJson = JSON.parse(putRes.body);

// 5. PATCH method with multi-chunk body
const patchRes = await doRequest(
  `${target}/echo?k=patch`,
  {
    method: 'PATCH',
    headers: { 'content-type': 'text/plain', 'x-probe': 'patch-val' },
  },
  ['alpha-', 'beta'],
);
const patchJson = JSON.parse(patchRes.body);

// 6. DELETE and OPTIONS methods
const delRes = await doRequest(`${target}/echo?k=del`, {
  method: 'DELETE',
  headers: { 'x-probe': 'del-val' },
});
const delJson = JSON.parse(delRes.body);

const optRes = await doRequest(`${target}/echo?k=opt`, {
  method: 'OPTIONS',
  headers: { 'x-probe': 'opt-val' },
});
const optJson = JSON.parse(optRes.body);

// 7. Non-200 status and custom response header
const status201 = await doGet(`${target}/status/201`);

// 8. ClientRequest header mutation APIs before sending
const headerApiResult = await new Promise((resolve, reject) => {
  const req = http.request(`${target}/echo?k=hdr-api`, { method: 'GET' }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    res.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      resolve({
        beforeRemoveHasOptional,
        afterRemoveHasOptional,
        probeHeader,
        hasProbe,
        hasHost,
        rawNamesSorted,
        echoedProbe: parsed.probe,
      });
    });
  });
  req.on('error', reject);
  req.setHeader('X-Probe', 'via-set-header');
  req.setHeader('X-Optional', 'remove-me');
  const beforeRemoveHasOptional = req.hasHeader('x-optional');
  req.removeHeader('x-optional');
  const afterRemoveHasOptional = req.hasHeader('x-optional');
  const probeHeader = req.getHeader('x-probe');
  const hasProbe = req.hasHeader('x-probe');
  const hasHost = req.hasHeader('host');
  const rawNamesSorted = req
    .getRawHeaderNames()
    .map((n) => n.toLowerCase())
    .sort();
  req.end();
});

// 9. AbortSignal: pre-aborted and in-flight abort
const preAc = new AbortController();
preAc.abort(new Error('already-aborted'));
const preAborted = await new Promise((resolve) => {
  const req = http.get(`${target}/echo?k=pre-abort`, { signal: preAc.signal }, () => {
    resolve({ aborted: false });
  });
  req.on('error', (err) => {
    resolve({
      aborted: true,
      name: err.name,
      code: err.code,
      causeMessage: err.cause instanceof Error ? err.cause.message : String(err.cause ?? ''),
    });
  });
});

const midAc = new AbortController();
const midAborted = await new Promise((resolve) => {
  const req = http.get(`${target}/delay`, { signal: midAc.signal }, () => {
    resolve({ aborted: false });
  });
  req.on('error', (err) => {
    resolve({
      aborted: true,
      name: err.name,
      code: err.code,
      causeMessage: err.cause instanceof Error ? err.cause.message : String(err.cause ?? ''),
    });
  });
  setTimeout(() => midAc.abort(new Error('mid-flight')), 35);
});

// 10. Agent concurrency & getName
const agent = new http.Agent({ maxSockets: 2 });
const agentName = agent.getName({ host: '127.0.0.1', port: 8080 });
const concurrentStatuses = await Promise.all(
  [1, 2, 3, 4].map((i) =>
    doGet(`${target}/echo?k=pool-${i}`, { agent }).then((r) => ({
      status: r.statusCode,
      url: JSON.parse(r.body).url,
    })),
  ),
);
agent.destroy();

// 11. Header validation error codes
const validationErrors = {
  invalidName: captureError(() => {
    const req = http.request(`${target}/echo`, { headers: { 'Bad Name': '1' } });
    req.destroy();
  }),
  undefinedValue: captureError(() => {
    const req = http.request(`${target}/echo`, { headers: { 'X-Probe': undefined } });
    req.destroy();
  }),
  invalidChar: captureError(() => {
    const req = http.request(`${target}/echo`, { headers: { 'X-Probe': 'bad\r\nval' } });
    req.destroy();
  }),
};

console.log(
  JSON.stringify({
    get: {
      statusCode: getRes.statusCode,
      method: getJson.method,
      url: getJson.url,
      probe: getJson.probe,
      echoHeaderMethod: getRes.headers['x-echo-method'],
      echoHeaderProbe: getRes.headers['x-echo-probe'],
    },
    head: {
      statusCode: headRes.statusCode,
      bodyBytes: headRes.bodyBytes,
      echoHeaderMethod: headRes.headers['x-echo-method'],
      echoHeaderProbe: headRes.headers['x-echo-probe'],
    },
    post: {
      statusCode: postRes.statusCode,
      method: postJson.method,
      probe: postJson.probe,
      multi: postJson.multi,
      auth: postJson.auth,
      bodyText: postJson.bodyText,
      bodyBytes: postJson.bodyBytes,
    },
    put: {
      statusCode: putRes.statusCode,
      method: putJson.method,
      probe: putJson.probe,
      bodyHex: putJson.bodyHex,
      bodyBytes: putJson.bodyBytes,
    },
    patch: {
      statusCode: patchRes.statusCode,
      method: patchJson.method,
      probe: patchJson.probe,
      bodyText: patchJson.bodyText,
    },
    del: {
      statusCode: delRes.statusCode,
      method: delJson.method,
      probe: delJson.probe,
      bodyBytes: delJson.bodyBytes,
    },
    options: {
      statusCode: optRes.statusCode,
      method: optJson.method,
      probe: optJson.probe,
      bodyBytes: optJson.bodyBytes,
    },
    status201: {
      statusCode: status201.statusCode,
      customReply: status201.headers['x-custom-reply'],
      body: status201.body,
    },
    headerApiResult,
    preAborted,
    midAborted,
    agent: {
      maxSockets: agent.maxSockets,
      agentName,
      concurrentStatuses,
    },
    validationErrors,
  }),
);
