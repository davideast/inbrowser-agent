import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import Fastify from 'fastify';

const rawPort = process.argv[2] ?? process.env.PORT ?? '3000';
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`Invalid port: ${rawPort}`);
}

const PAYLOAD_BYTES = 64 * 1024;
const PAYLOAD_LINE = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n';
const PAYLOAD = Buffer.from(PAYLOAD_LINE.repeat(PAYLOAD_BYTES / PAYLOAD_LINE.length), 'ascii');
if (PAYLOAD.byteLength !== PAYLOAD_BYTES) {
  throw new Error(`Expected ${PAYLOAD_BYTES}-byte payload, got ${PAYLOAD.byteLength}`);
}

const INDEX_HTML =
  '<!doctype html><meta charset="utf-8"><title>fastify-http</title><h1>fastify-http ready</h1>\n';

const ECHO_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['seq', 'kind', 'tags', 'meta', 'note'],
  properties: {
    seq: { type: 'integer', minimum: 0 },
    kind: { type: 'string', minLength: 1, maxLength: 32 },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 },
    meta: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'version', 'active'],
      properties: {
        source: { type: 'string' },
        version: { type: 'integer' },
        active: { type: 'boolean' },
      },
    },
    note: { type: 'string', minLength: 1, maxLength: 2048 },
  },
};

const requestContext = new AsyncLocalStorage();
const app = Fastify({ logger: false });

function readReqId() {
  const store = requestContext.getStore();
  return store ? store.reqId : null;
}

app.addHook('onRequest', (request, _reply, done) => {
  const header = request.headers['x-bench-req-id'];
  const reqId = typeof header === 'string' && header.length > 0 ? header : String(request.id);
  requestContext.run({ reqId }, done);
});

app.get('/', async (_request, reply) => {
  await Promise.resolve();
  const reqId = readReqId();
  reply.header('cache-control', 'no-store');
  if (reqId !== null) reply.header('x-bench-req-id', reqId);
  reply.type('text/html; charset=utf-8');
  return INDEX_HTML;
});

app.get('/json', async (_request, reply) => {
  await Promise.resolve();
  const reqId = readReqId();
  reply.header('cache-control', 'no-store');
  reply.header('x-bench-req-id', reqId ?? '');
  return {
    ok: true,
    reqId,
    route: 'json',
    service: 'fastify-http',
    items: [1, 2, 3, 4],
  };
});

app.post(
  '/echo',
  {
    schema: {
      body: ECHO_BODY_SCHEMA,
    },
  },
  async (request, reply) => {
    await Promise.resolve();
    const reqId = readReqId();
    reply.code(201);
    reply.header('cache-control', 'no-store');
    reply.header('x-bench-req-id', reqId ?? '');
    return {
      ok: true,
      reqId,
      echo: request.body,
    };
  },
);

app.get('/payload', async (_request, reply) => {
  await Promise.resolve();
  const reqId = readReqId();
  reply.header('cache-control', 'no-store');
  reply.header('x-bench-req-id', reqId ?? '');
  reply.type('application/octet-stream');
  return PAYLOAD;
});

const shutdown = () => {
  app
    .close()
    .catch(() => {})
    .finally(() => process.exit(0));
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

await app.listen({ port, host: '127.0.0.1' });
console.log(`LISTENING http://127.0.0.1:${port}`);
