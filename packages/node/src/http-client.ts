import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { Duplex } from 'readable-stream/lib/stream.js';
import { createBrowserHttpClient } from './browser-http';
import { HttpChunks } from './http-chunks';
import {
  INVALID_HEADER_CHAR_REGEXP,
  formatHttpAgentName,
  keepAgentSocketAlive,
  reuseAgentSocket,
} from './http-common';
import type { HttpHeaderPolicy } from './http-header-policy';
import { IncomingMessage } from './http-incoming';
import {
  BaseClientRequest,
  assignOutgoingSocket,
  bindClientRequestConstructor,
  markOutgoingHeadersSent,
  setOutgoingHeaderUnchecked,
} from './http-outgoing';
import { DEFAULT_HTTP_RESPONSE_LIMIT } from './http-response-limit';
import { fault, record } from './protocol';
import { resourceLimits } from './resource-policy';

const schedule = globalThis.setTimeout.bind(globalThis);
const cancel = globalThis.clearTimeout.bind(globalThis);
type Options = {
  host: string;
  port: number;
  path: string;
  method: string;
  headers: Record<string, unknown>;
  agent: Agent;
};
type Connected = (error: Error | null, socket?: Duplex) => void;

export class Agent extends EventEmitter {
  defaultPort = 80;
  protocol = 'http:';
  keepAlive = false;
  keepAliveMsecs = 1000;
  maxSockets = Number.POSITIVE_INFINITY;
  maxFreeSockets = 256;
  maxTotalSockets = Number.POSITIVE_INFINITY;
  freeSockets: Record<string, unknown[]> = Object.create(null);
  sockets: Record<string, unknown[]> = Object.create(null);
  requests: Record<string, unknown[]> = Object.create(null);
  #sockets = new Set<Duplex>();

  constructor(options: unknown = {}) {
    super();
    if (
      !record(options) ||
      Object.keys(options).some((name) => name !== 'keepAlive') ||
      (options.keepAlive !== undefined && options.keepAlive !== false)
    )
      throw fault('ENOSYS', 'Agent supports only nonpersistent custom sockets');
  }

  createConnection(_options: unknown, _done?: Connected): Duplex | undefined {
    throw fault('ENOSYS', 'Default outbound connections are not implemented');
  }

  getName(options: unknown = {}): string {
    return formatHttpAgentName(options);
  }

  keepSocketAlive(socket: unknown): boolean {
    return keepAgentSocketAlive(socket, this.keepAlive, this.keepAliveMsecs);
  }

  reuseSocket(socket: unknown, request: unknown): void {
    reuseAgentSocket(socket, request);
  }

  createSocket(request: BaseClientRequest, options: Options, done: Connected) {
    let settled = false;
    const connected: Connected = (error, socket) => {
      if (settled) return;
      settled = true;
      if (error) return done(error);
      if (!(socket instanceof Duplex))
        return done(fault('EINVAL', 'Agent must supply a Duplex socket'));
      if (request.destroyed) {
        socket.destroy();
        return;
      }
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
      done(null, socket);
    };
    try {
      const socket = this.createConnection(options, connected);
      if (socket) connected(null, socket);
    } catch (error) {
      connected(error instanceof Error ? error : new Error(String(error)));
    }
  }

  addRequest(request: BaseClientRequest, options: Options) {
    this.createSocket(request, options, (error, socket) => {
      if (error) request.destroy(error);
      else if (socket) request.onSocket(socket);
    });
  }

  destroy() {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
  }
}

class Response extends IncomingMessage {
  constructor(
    statusCode: number,
    statusMessage: string,
    headers: Record<string, string | string[] | undefined>,
    rawHeaders: string[] = [],
    minor = 1,
  ) {
    super(null);
    this.statusCode = statusCode;
    this.statusMessage = statusMessage;
    this.httpVersion = `1.${minor}`;
    this.httpVersionMajor = 1;
    this.httpVersionMinor = minor;
    this.rawHeaders = rawHeaders;
    // Lazy getter fold handles set-cookie arrays and joined duplicates when raw populated.
    if (!rawHeaders.length && Object.keys(headers).length) this.headers = headers;
    this.trailers = {};
  }
  /** @internal */ _reqAborted = false;
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if ((event === 'end' || event === 'data') && (this.aborted || this.destroyed)) return false;
    return super.emit(event, ...args);
  }
  override _read() {}
  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    if (!this.complete) {
      this.aborted = true;
      const fromReq = this._reqAborted;
      process.nextTick(() => {
        this.emit('aborted');
        const next =
          error ??
          (fromReq && this.listenerCount('error') > 0
            ? Object.assign(new Error('aborted'), { code: 'ECONNRESET' })
            : null);
        done(next);
      });
      return;
    }
    done(error);
  }
}

class SocketClientRequest extends BaseClientRequest {
  #socket?: Duplex;
  #body: Buffer[] = [];
  #size = 0;
  #inEnd = false;
  #chunkedWrite = false;
  #ready = false;
  #sent = false;
  #responseBytes: Buffer[] = [];
  #responseSize = 0;
  #expectedSize?: number;
  #chunked?: { decoder: HttpChunks; response: Response };
  #ended = false;
  #interimCount = 0;
  #response?: Response;
  #timer: ReturnType<typeof setTimeout>;
  #release: () => void;

  constructor(
    private options: Options,
    release: () => void,
    callback?: (response: Response) => void,
  ) {
    super({ autoDestroy: false });
    this.#release = release;
    this.method = options.method;
    this.path = options.path;
    this.host = options.host;
    this.protocol = 'http:';
    if (callback) this.once('response', callback);
    for (const [name, value] of Object.entries(options.headers)) this.setHeader(name, value);
    this.#timer = schedule(
      () => this.destroy(fault('ETIMEDOUT', 'HTTP request exceeded 20 seconds')),
      resourceLimits().timers.httpRequestMs,
    );
  }

  override setHeader(name: string, value: unknown) {
    if (this.#sent || this.headersSent)
      throw fault('ERR_HTTP_HEADERS_SENT', 'Request headers already sent');
    if (
      !/^[!#$%&'*+.^_`|~\w-]+$/.test(name) ||
      (typeof value !== 'string' && typeof value !== 'number') ||
      /[\r\n]/.test(String(value))
    )
      throw fault('EINVAL', 'Invalid HTTP header');
    if (name.toLowerCase() === 'connection' && String(value).toLowerCase() !== 'close')
      throw fault('ENOSYS', 'Persistent HTTP connections are not implemented');
    setOutgoingHeaderUnchecked(this, name, String(value));
    return this;
  }

  override _write(chunk: Buffer, _encoding: string, done: (error?: Error | null) => void) {
    if (this.#size + chunk.length > resourceLimits().http.clientBodyBytes) {
      // autoDestroy is off: destroying with the error emits it once and closes.
      const error = fault('E2BIG', 'HTTP request body exceeds 8 MiB');
      this.destroy(error);
      return done(error);
    }
    this.#size += chunk.length;
    this.#body.push(Buffer.from(chunk));
    done();
  }

  override write(...args: unknown[]): boolean {
    if (!this.#inEnd) this.#chunkedWrite = true;
    return Reflect.apply(super.write, this, args) as boolean;
  }

  override end(...args: unknown[]): this {
    this.#inEnd = true;
    try {
      return Reflect.apply(super.end, this, args) as this;
    } finally {
      this.#inEnd = false;
    }
  }

  override _final(done: (error?: Error | null) => void) {
    this.#ready = true;
    this.finished = true;
    try {
      this.#send();
      done();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.destroy(failure);
      done(failure);
    }
  }

  override onSocket(socket: Duplex) {
    this.#socket = socket;
    assignOutgoingSocket(this, socket);
    socket.on('error', (error) => {
      if (!this.destroyed && !this.#ended) this.destroy(error);
    });
    socket.on('data', (chunk: unknown) => {
      if (this.destroyed || this.#ended) return;
      if (!(chunk instanceof Uint8Array)) {
        this.destroy(fault('EPROTO', 'Socket returned nonbinary HTTP data'));
        return;
      }
      this.#responseSize += chunk.byteLength;
      // Headers and chunk metadata add framing overhead; exact body caps are
      // checked in HttpChunks / #receive as well.
      if (
        this.#responseSize >
        resourceLimits().http.clientBodyBytes + resourceLimits().http.headerBytes * 3 + 16
      ) {
        this.destroy(fault('E2BIG', 'HTTP response exceeds limit'));
        return;
      }
      try {
        if (this.#chunked) {
          const result = this.#chunked.decoder.write(chunk);
          if (result)
            this.#complete(
              this.#chunked.response,
              result.body,
              result.trailers,
              result.rawTrailers,
            );
        } else {
          this.#responseBytes.push(Buffer.from(chunk));
          this.#receive(false);
        }
      } catch (error) {
        this.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once('end', () => {
      if (this.destroyed || this.#ended) return;
      try {
        this.#receive(true);
      } catch (error) {
        this.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once('close', () => {
      if (!this.#ended && !this.destroyed)
        this.destroy(fault('ECONNRESET', 'HTTP socket closed before response completion'));
    });
    this.emit('socket', socket);
    try {
      this.#send();
    } catch (error) {
      this.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #send() {
    if (!this.#ready || !this.#socket || this.#sent || this.destroyed) return;
    const { host, port, method, path } = this.options;
    const currentHeaders = this.getHeaders();
    const rawTe = Object.hasOwn(currentHeaders, 'transfer-encoding')
      ? String(currentHeaders['transfer-encoding']).trim().toLowerCase()
      : undefined;
    if (rawTe !== undefined && rawTe !== 'chunked')
      throw fault('ENOSYS', 'Unsupported request transfer encoding');
    const declared =
      currentHeaders['content-length'] !== undefined
        ? String(currentHeaders['content-length'])
        : undefined;
    if (rawTe === 'chunked' && declared !== undefined)
      throw fault('EINVAL', 'Conflicting request content length and transfer encoding');
    if (declared !== undefined && Number(declared) !== this.#size)
      throw fault('EINVAL', 'Request content length does not match body');
    const useChunked = declared === undefined && (rawTe === 'chunked' || this.#chunkedWrite);
    const hostVal =
      currentHeaders.host !== undefined
        ? String(currentHeaders.host)
        : `${host}${port === 80 ? '' : ':' + port}`;
    setOutgoingHeaderUnchecked(this, 'host', hostVal);
    setOutgoingHeaderUnchecked(this, 'connection', 'close');
    if (useChunked) setOutgoingHeaderUnchecked(this, 'transfer-encoding', 'chunked');
    else if (this.#size || declared !== undefined)
      setOutgoingHeaderUnchecked(this, 'content-length', String(this.#size));
    const wireHeaders = this.getHeaders();
    const head =
      `${method} ${path} HTTP/1.1\r\n` +
      Object.entries(wireHeaders)
        .map(([name, value]) => {
          const rendered = Array.isArray(value) ? value.join(', ') : String(value);
          return `${name}: ${rendered}\r\n`;
        })
        .join('') +
      '\r\n';
    if (Buffer.byteLength(head) > resourceLimits().http.headerBytes)
      throw fault('E2BIG', 'HTTP headers exceed 64 KiB');
    this.#sent = true;
    markOutgoingHeadersSent(this, true);
    const bodyFrames = useChunked
      ? [
          ...this.#body.flatMap((part) =>
            part.length > 0
              ? [Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from('\r\n')]
              : [],
          ),
          Buffer.from('0\r\n\r\n'),
        ]
      : this.#body;
    this.#socket.write(Buffer.concat([Buffer.from(head), ...bodyFrames]));
    this.#body = [];
  }

  #receive(eof: boolean) {
    if (this.#chunked) throw fault('EPROTO', 'Incomplete chunked HTTP response');
    // Once headers specify the length, avoid repeatedly assembling a growing body.
    if (!eof && this.#expectedSize !== undefined && this.#responseSize < this.#expectedSize) return;
    const bytes = Buffer.concat(this.#responseBytes);
    const boundary = bytes.indexOf('\r\n\r\n');
    const headerBytes = resourceLimits().http.headerBytes;
    if (boundary < 0 && !eof && bytes.length <= headerBytes) return;
    if (boundary < 0 || boundary > headerBytes)
      throw fault('EPROTO', 'Invalid HTTP response headers');
    const lines = bytes.subarray(0, boundary).toString('latin1').split('\r\n');
    const status = /^HTTP\/1\.([01]) (\d{3})(?: (.*))?$/.exec(lines.shift() ?? '');
    if (!status || INVALID_HEADER_CHAR_REGEXP.test(status[3] ?? ''))
      throw fault('EPROTO', 'Invalid HTTP response status');
    const minor = Number(status[1]);
    const code = Number(status[2]);
    const msg = status[3] ?? '';
    const headers: Record<string, string> = Object.create(null);
    const rawHeaders: string[] = [];
    for (const line of lines) {
      if (INVALID_HEADER_CHAR_REGEXP.test(line))
        throw fault('EPROTO', 'Invalid HTTP response header');
      const at = line.indexOf(':');
      if (at < 1) throw fault('EPROTO', 'Invalid HTTP response header');
      const rawName = line.slice(0, at);
      if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(rawName))
        throw fault('EPROTO', 'Invalid HTTP response header');
      const name = rawName.toLowerCase();
      const val = line.slice(at + 1).replace(/^[\t ]+|[\t ]+$/g, '');
      if (name === 'content-length' && name in headers) {
        if (headers[name] !== val)
          throw fault('EPROTO', 'Conflicting content-length response headers');
      } else if (name !== '__proto__')
        headers[name] = name in headers ? `${headers[name]}, ${val}` : val;
      rawHeaders.push(rawName, val);
    }
    const body = bytes.subarray(boundary + 4);
    if (code >= 100 && code < 200) {
      if (code === 101) throw fault('ENOSYS', 'HTTP upgrade responses are not implemented');
      if (++this.#interimCount > 16) throw fault('EPROTO', 'Too many interim responses');
      const interim = new Response(code, msg, {}, rawHeaders, minor);
      this.emit('information', {
        statusCode: code,
        statusMessage: msg,
        httpVersion: `1.${minor}`,
        httpVersionMajor: 1,
        httpVersionMinor: minor,
        headers: interim.headers,
        rawHeaders,
      });
      if (code === 100) this.emit('continue');
      if (this.destroyed) return;
      this.#responseBytes = body.length ? [Buffer.from(body)] : [];
      this.#responseSize = body.length;
      if (body.length || eof) this.#receive(eof);
      return;
    }
    if (this.options.method === 'HEAD' || code === 204 || code === 304) {
      this.#complete(new Response(code, msg, {}, rawHeaders, minor), Buffer.alloc(0));
      return;
    }
    if (headers['transfer-encoding']) {
      if (headers['content-length'] !== undefined)
        throw fault('EPROTO', 'Conflicting HTTP response framing');
      if (headers['transfer-encoding'].toLowerCase() !== 'chunked')
        throw fault('ENOSYS', 'Unsupported HTTP transfer encoding');
      const decoder = new HttpChunks(
        resourceLimits().http.clientBodyBytes,
        resourceLimits().http.headerBytes,
      );
      const response = new Response(code, msg, {}, rawHeaders, minor);
      this.#chunked = { decoder, response };
      this.#responseBytes = [];
      const result = decoder.write(body);
      if (result) this.#complete(response, result.body, result.trailers, result.rawTrailers);
      else if (eof) throw fault('EPROTO', 'Incomplete chunked HTTP response');
      return;
    }
    const length = headers['content-length'];
    if (length !== undefined && !/^\d+$/.test(length))
      throw fault('EPROTO', 'Invalid response content length');
    const expected = length === undefined ? undefined : Number(length);
    if (
      expected !== undefined &&
      (!Number.isSafeInteger(expected) || expected > resourceLimits().http.clientBodyBytes)
    )
      throw fault('E2BIG', 'HTTP response body exceeds 8 MiB');
    this.#expectedSize =
      expected === undefined ? Number.POSITIVE_INFINITY : boundary + 4 + expected;
    if (!eof && this.#responseSize < this.#expectedSize) return;
    if (body.length > resourceLimits().http.clientBodyBytes)
      throw fault('E2BIG', 'HTTP response body exceeds 8 MiB');
    if (expected !== undefined && expected !== body.length)
      throw fault('EPROTO', 'Incomplete HTTP response body');
    this.#complete(new Response(code, msg, {}, rawHeaders, minor), body);
  }

  #complete(
    response: Response,
    body: Buffer,
    _trailers: Record<string, string> = {},
    rawTrailers: string[] = [],
  ) {
    this.#ended = true;
    this.#responseBytes = [];
    this.#chunked = undefined;
    cancel(this.#timer);
    // Let getters fold raw trailers per standard semantics; fallback if custom.
    response.rawTrailers = rawTrailers.length ? rawTrailers : Object.entries(_trailers).flat();
    response.trailers = undefined as unknown as Record<string, string>;
    response.socket = this.#socket ?? null;
    this.#response = response;
    let consumed = false;
    response.on('newListener', (ev) => {
      if (ev === 'data' || ev === 'readable') consumed = true;
    });
    this.emit('response', response);
    this.#socket?.destroy();
    if (this.destroyed) return;
    if (!response.destroyed && body.length) response.push(body);
    if (!this.destroyed && !response.destroyed) {
      const finish = () => {
        if (!this.destroyed) this.destroy();
      };
      response.prependOnceListener('end', () => {
        this.#responseEnded = true;
        if (!response.aborted) response.complete = true;
        finish();
      });
      response.once('close', finish);
      response.push(null);
      schedule(
        () =>
          schedule(() => {
            if (
              !this.destroyed &&
              !response.destroyed &&
              !this.#responseEnded &&
              !consumed &&
              response.readableFlowing === null &&
              !response.readableDidRead &&
              !response.readableEnded
            ) {
              response.complete = true;
              this.destroy();
            }
            if (!this.#released) {
              this.#released = true;
              this.#release();
            }
          }, 0),
        0,
      );
    } else if (!this.destroyed) {
      this.destroy();
    }
  }

  #responseEnded = false;
  #released = false;

  #abortResponse(response: Response) {
    if (response.destroyed || this.#responseEnded) return;
    response.complete = false;
    response.aborted = true;
    response._reqAborted = true;
    response.pause();
    response.destroy();
  }

  override destroy(error?: Error): this {
    if (this.destroyed && this.#response && !this.#responseEnded && !this.#response.destroyed) {
      this.#abortResponse(this.#response);
      if (error) process.nextTick(() => this.emit('error', error));
      return this;
    }
    super.destroy(error);
    return this;
  }

  override abort() {
    if (!this.aborted && !this.#responseEnded) {
      this.aborted = true;
      if (this.#response && !this.#response.destroyed) this.#response.aborted = true;
      this.emit('abort');
    }
    this.destroy();
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    cancel(this.#timer);
    this.#socket?.destroy();
    if (this.#response && (!this.#response.complete || (error && !this.#responseEnded)))
      this.#abortResponse(this.#response);
    this.#body = [];
    this.#responseBytes = [];
    this.#chunked = undefined;
    if (!this.#released) {
      this.#released = true;
      this.#release();
    }
    done(error);
  }
}

export function createHttpClient(
  retain: () => void,
  release: () => void,
  fetchAgents = false,
  headerPolicy: HttpHeaderPolicy = {},
  responseLimit = DEFAULT_HTTP_RESPONSE_LIMIT,
  getGlobalAgent?: () => unknown,
) {
  if (fetchAgents)
    return createBrowserHttpClient(
      'http:',
      retain,
      release,
      true,
      headerPolicy,
      responseLimit,
      getGlobalAgent,
    );
  const browser = createBrowserHttpClient(
    'http:',
    retain,
    release,
    false,
    headerPolicy,
    responseLimit,
  );
  const request = (
    input: unknown,
    optionsOrCallback?: unknown,
    maybeCallback?: (response: Response) => void,
  ) => {
    if (typeof input === 'string' || input instanceof URL)
      return browser.request(input, optionsOrCallback, maybeCallback);
    if (optionsOrCallback !== undefined && typeof optionsOrCallback !== 'function')
      throw fault('ENOSYS', 'HTTP request option is not implemented');
    const callback =
      typeof optionsOrCallback === 'function'
        ? (optionsOrCallback as (response: Response) => void)
        : maybeCallback;
    if (!record(input) || !(input.agent instanceof Agent))
      throw fault('ENOSYS', 'HTTP requires a custom socket agent');
    if (
      Object.keys(input).some(
        (name) =>
          !['agent', 'hostname', 'host', 'port', 'path', 'method', 'headers'].includes(name),
      )
    )
      throw fault('ENOSYS', 'HTTP request option is not implemented');
    const host = input.hostname ?? input.host;
    const port = input.port ?? 80;
    const path = input.path ?? '/';
    const method = input.method ?? 'GET';
    if (
      typeof host !== 'string' ||
      !/^[\w.-]+$/.test(host) ||
      typeof port !== 'number' ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      /[\s\0]/.test(path) ||
      typeof method !== 'string' ||
      !/^[A-Z]+$/.test(method) ||
      (input.headers !== undefined && !record(input.headers))
    )
      throw fault('EINVAL', 'Invalid HTTP request options');
    const options: Options = {
      host,
      port,
      path,
      method,
      headers: input.headers ?? {},
      agent: input.agent,
    };
    retain();
    let child: SocketClientRequest;
    try {
      child = new SocketClientRequest(options, release, callback);
    } catch (error) {
      release();
      throw error;
    }
    try {
      options.agent.addRequest(child, options);
    } catch (error) {
      child.destroy(error instanceof Error ? error : new Error(String(error)));
    }
    return child;
  };
  const ClientRequest = bindClientRequestConstructor((input, options, cb) =>
    request(
      input,
      options,
      typeof cb === 'function' ? (cb as (response: Response) => void) : undefined,
    ),
  );
  return {
    Agent,
    ClientRequest,
    request,
    get: (
      input: unknown,
      optionsOrCallback?: unknown,
      maybeCallback?: (response: Response) => void,
    ) => {
      const child = request(input, optionsOrCallback, maybeCallback);
      child.end();
      return child;
    },
  };
}
