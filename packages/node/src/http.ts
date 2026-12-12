import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { message as statusMessages } from 'statuses';
import { Server as NetServer } from './builtins/net';
import { captured } from './context-hook';
import { createHttpClient } from './http-client';
import {
  HTTP_METHODS,
  HTTP_TOKEN_REGEXP,
  INVALID_HEADER_CHAR_REGEXP,
  MAX_HEADER_SIZE,
  isValidHeaderName,
  isValidHeaderValue,
  setMaxIdleHTTPParsers,
  validateHeaderName,
  validateHeaderValue,
} from './http-common';
import type { HttpHeaderPolicy } from './http-header-policy';
import {
  type Exchange,
  type HttpRequest,
  IncomingMessage,
  detachedExchange,
} from './http-incoming';
import {
  OutgoingMessage,
  type OutgoingSocketLike,
  assignOutgoingSocket,
  markOutgoingHeadersSent,
  setOutgoingHeaderUnchecked,
} from './http-outgoing';
import { DEFAULT_HTTP_RESPONSE_LIMIT } from './http-response-limit';
import { validatePort } from './net-address';
import { invalidArgType, invalidArgValue, nodeError, validateObject } from './node-errors';
import { PortSocket } from './port-socket';
import {
  FrameSender,
  PREVIEW_CHUNK_BYTES,
  type PreviewHeaders,
  WindowMeter,
  readFrame,
} from './preview-stream';
import type { Syscalls } from './protocol';
import { VERSION, errorRecord, fault } from './protocol';
import { offerUncaught } from './uncaught-hook';

export { HTTP_LIMIT, HTTP_RESPONSE_LIMIT } from './http-limits';
export { IncomingMessage, type HttpRequest };
import { resourceLimits } from './resource-policy';

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);

class VirtualSocket extends EventEmitter {
  remoteAddress = '127.0.0.1';
  writable = true;
  readable = true;
  destroyed = false;
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.writable = false;
    this.readable = false;
    this.emit('close');
  }
}
export class ServerResponse extends OutgoingMessage {
  declare statusCode: number;
  declare statusMessage: string | undefined;
  finished = false;
  sendDate = true;
  strictContentLength = false;
  // Internal state is private by language, not by convention: middleware adds
  // its own properties to responses (compression assigns `flush`), and Node's
  // ServerResponse leaves these names free for it.
  #size = 0;
  // Head frame posted. `headersSent` turns true earlier, at writeHead, as in Node.
  #flushed = false;
  #wrote = false;
  #ending = false;
  #single?: number;
  #headStatus?: number;
  #headHeaders?: PreviewHeaders;
  #disconnected = false;
  #closeEmitted = false;
  #pendingWrites = new Set<(error?: Error | null) => void>();
  #exchange: Exchange;
  constructor(
    readonly req: IncomingMessage,
    exchange: Exchange = detachedExchange,
  ) {
    // Node 22's default highWaterMark. 'close' is emitted by this class so a
    // client disconnect can report it in the same turn, as Node does.
    super({ highWaterMark: PREVIEW_CHUNK_BYTES, autoDestroy: true, emitClose: false });
    this.#exchange = exchange;
    if (exchange !== detachedExchange && req?.socket) {
      assignOutgoingSocket(this, req.socket);
    }
  }
  static {
    this.prototype.statusCode = 200;
    this.prototype.statusMessage = undefined;
    // `writableEnded` follows this response's own end(), as Node's OutgoingMessage does.
    Object.defineProperty(this.prototype, 'writableEnded', {
      configurable: true,
      get(this: ServerResponse) {
        return this.#ending;
      },
    });
  }
  assignSocket(socket: OutgoingSocketLike): void {
    assignOutgoingSocket(this, socket);
    this.emit('socket', socket);
  }
  detachSocket(_socket: OutgoingSocketLike): void {
    assignOutgoingSocket(this, null);
  }
  writeContinue(callback?: () => void): void {
    if (typeof callback === 'function') process.nextTick(callback);
  }
  writeProcessing(callback?: () => void): void {
    if (typeof callback === 'function') process.nextTick(callback);
  }
  writeEarlyHints(hints: unknown, callback?: () => void): void {
    validateObject(hints, 'hints');
    if (callback !== undefined && typeof callback !== 'function') {
      throw invalidArgType('cb', 'Function', callback);
    }
    if (callback) process.nextTick(callback);
  }
  writeHead(
    status: number,
    messageOrHeaders?: string | Record<string, string | string[] | number> | unknown[],
    headers?: Record<string, string | string[] | number> | unknown[],
  ) {
    if (this.headersSent || this.#flushed)
      throw nodeError(
        Error,
        'ERR_HTTP_HEADERS_SENT',
        'Cannot write headers after they are sent to the client',
      );
    const code = (status as number) | 0;
    if (code < 100 || code > 999)
      throw nodeError(
        RangeError,
        'ERR_HTTP_INVALID_STATUS_CODE',
        `Invalid status code: ${String(status)}`,
      );
    if (code < 200 || code > 599)
      throw fault('ENOSYS', 'Preview supports final HTTP statuses 200-599');
    let msg: string | undefined;
    let obj: unknown = headers;
    if (typeof messageOrHeaders === 'string') {
      msg = messageOrHeaders;
    } else {
      msg =
        typeof this.statusMessage === 'string' && this.statusMessage
          ? this.statusMessage
          : (statusMessages[code] ?? 'unknown');
      obj ??= messageOrHeaders;
    }
    if (INVALID_HEADER_CHAR_REGEXP.test(msg))
      throw nodeError(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in statusMessage');
    // Pre-validate/unroll flat `[k, v, ...]` and nested `[[k, v], ...]` arrays and objects
    // before mutating status or kOutHeaders.
    const pairs: Array<[string, unknown, boolean]> = [];
    if (Array.isArray(obj)) {
      if (obj.length > 0 && Array.isArray(obj[0])) {
        for (const entry of obj) {
          if (!Array.isArray(entry) || entry.length !== 2) throw invalidArgValue('headers', obj);
          validateHeaderName(entry[0]);
          validateHeaderValue(entry[0], entry[1]);
          pairs.push([entry[0] as string, entry[1], true]);
        }
      } else {
        if (obj.length % 2 !== 0) throw invalidArgValue('headers', obj);
        for (let i = 0; i < obj.length; i += 2) {
          validateHeaderName(obj[i]);
          validateHeaderValue(obj[i], obj[i + 1]);
          pairs.push([obj[i] as string, obj[i + 1], true]);
        }
      }
    } else if (typeof obj === 'object' && obj !== null) {
      for (const [key, value] of Object.entries(obj)) {
        if (!key) continue;
        validateHeaderName(key);
        validateHeaderValue(key, value);
        pairs.push([key, value, false]);
      }
    }
    this.statusCode = code;
    this.statusMessage = msg;
    const cleared = new Set<string>();
    for (const [key, value, dup] of pairs) {
      if (dup) {
        const lower = key.toLowerCase();
        if (!cleared.has(lower)) {
          cleared.add(lower);
          this.removeHeader(key);
          this.setHeader(key, value);
        } else this.appendHeader(key, value);
      } else this.setHeader(key, value);
    }
    this.#headHeaders = this.#buildHead(code);
    this.#headStatus = code;
    markOutgoingHeadersSent(this, true);
    return this;
  }
  writeHeader(
    status: number,
    messageOrHeaders?: string | Record<string, string | string[] | number> | unknown[],
    headers?: Record<string, string | string[] | number> | unknown[],
  ) {
    return this.writeHead(status, messageOrHeaders, headers);
  }
  _implicitHeader() {
    this.writeHead(this.statusCode);
  }
  override flushHeaders() {
    if (!this.headersSent) this._implicitHeader();
    this.#flush();
  }
  #bodyless() {
    const code = this.#headStatus ?? this.statusCode;
    return this.req?.method === 'HEAD' || code === 204 || code === 205 || code === 304;
  }
  #previewHeaders(): PreviewHeaders {
    const raw = this.getHeaders();
    const out: PreviewHeaders = Object.create(null);
    for (const key of Object.keys(raw)) {
      if (key === '__proto__' || !HTTP_TOKEN_REGEXP.test(key)) continue;
      const val = raw[key];
      if (Array.isArray(val)) {
        if (val.length === 0) continue;
        const arr: string[] = [];
        for (let i = 0; i < val.length; i++) {
          const s = String(val[i]);
          if (INVALID_HEADER_CHAR_REGEXP.test(s))
            throw nodeError(
              TypeError,
              'ERR_INVALID_CHAR',
              `Invalid character in header content ["${key}"]`,
            );
          arr.push(s);
        }
        out[key] = arr;
      } else {
        const s = String(val);
        if (INVALID_HEADER_CHAR_REGEXP.test(s))
          throw nodeError(
            TypeError,
            'ERR_INVALID_CHAR',
            `Invalid character in header content ["${key}"]`,
          );
        out[key] = s;
      }
    }
    return out;
  }
  #buildHead(code: number): PreviewHeaders {
    const headers = this.#previewHeaders();
    const bodyless = this.req?.method === 'HEAD' || code === 204 || code === 205 || code === 304;
    if (this.sendDate && headers.date === undefined) headers.date = new Date().toUTCString();
    if (
      !bodyless &&
      headers['content-length'] === undefined &&
      headers['transfer-encoding'] === undefined
    ) {
      // A response ended in one call without prior writeHead/flushHeaders has a
      // known length; after writeHead or any write(), HTTP/1.1 sends chunked.
      if (this.#single !== undefined) headers['content-length'] = String(this.#single);
      else headers['transfer-encoding'] = 'chunked';
    } else if (code === 205 && headers['content-length'] === undefined) {
      headers['content-length'] = '0';
    }
    return headers;
  }
  /** Posts the head frame once, with the framing header Node would have chosen. */
  #flush() {
    if (this.#flushed) {
      markOutgoingHeadersSent(this, true);
      return;
    }
    let code = this.#headStatus;
    let headers = this.#headHeaders;
    if (code === undefined || headers === undefined) {
      code = (this.statusCode as number) | 0;
      if (code < 200 || code > 599)
        throw nodeError(
          RangeError,
          'ERR_HTTP_INVALID_STATUS_CODE',
          `Invalid status code: ${String(this.statusCode)}`,
        );
      this.statusCode = code;
      headers = this.#buildHead(code);
      this.#headStatus = code;
      this.#headHeaders = headers;
    }
    markOutgoingHeadersSent(this, true);
    this.#flushed = true;
    this.#exchange.head(code, headers);
  }
  #validateChunk(chunk: unknown, encoding: unknown): BufferEncoding | undefined {
    if (typeof chunk === 'string') {
      if (encoding === undefined || encoding === null) return undefined;
      if (typeof encoding !== 'string' || !Buffer.isEncoding(encoding))
        throw nodeError(TypeError, 'ERR_UNKNOWN_ENCODING', `Unknown encoding: ${String(encoding)}`);
      return encoding;
    }
    if (chunk instanceof Uint8Array) return undefined;
    throw invalidArgType('chunk', ['string', 'Buffer', 'Uint8Array'], chunk);
  }
  #strictLength(): number | undefined {
    if (!this.strictContentLength || this.#bodyless()) return undefined;
    if (this.getHeader('transfer-encoding') !== undefined) return undefined;
    const raw = this.getHeader('content-length');
    if (raw === undefined || Array.isArray(raw)) return undefined;
    const s = String(raw).trim();
    if (!/^\d+$/.test(s)) return undefined;
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  #checkStrict(actual: number, end: boolean) {
    const expected = this.#strictLength();
    if (expected === undefined) return;
    if (end ? actual !== expected : actual > expected)
      throw nodeError(
        Error,
        'ERR_HTTP_CONTENT_LENGTH_MISMATCH',
        `Response body's content-length of ${actual} byte(s) does not match the content-length of ${expected} byte(s) set in header`,
      );
  }
  write(
    chunk: unknown,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean {
    const done = typeof encoding === 'function' ? encoding : callback;
    if (this.destroyed) {
      // Node reports a write after disconnect to the callback only.
      const error = fault('ERR_STREAM_DESTROYED', 'Cannot call write after a stream was destroyed');
      process.nextTick(() => done?.(error));
      return false;
    }
    if (this.#ending) {
      const error = nodeError(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end');
      process.nextTick(() => {
        done?.(error);
        this.emit('error', error);
      });
      return false;
    }
    const enc = this.#validateChunk(chunk, typeof encoding === 'function' ? undefined : encoding);
    if (!this.headersSent) this._implicitHeader();
    const length =
      typeof chunk === 'string' ? Buffer.byteLength(chunk, enc) : (chunk as Uint8Array).byteLength;
    this.#checkStrict(this.#size + length, false);
    // Counted when accepted, not when sent, so a guest that ignores `false`
    // cannot queue more than the budget in its own Writable.
    const limit = resourceLimits().preview.responseBytes;
    if (this.#size + length > limit) {
      const error = fault(
        'E2BIG',
        limit % (1024 * 1024) === 0
          ? `HTTP response exceeds ${limit / (1024 * 1024)} MiB`
          : `HTTP response exceeds ${limit} bytes`,
        { limit, actual: this.#size + length },
      );
      if (typeof done === 'function') process.nextTick(() => done(error));
      this.destroy(error);
      return false;
    }
    this.#wrote = true;
    this.#size += length;
    let wrapped: ((error?: Error | null) => void) | undefined;
    if (typeof done === 'function') {
      let called = false;
      wrapped = (err) => {
        if (called) return;
        called = true;
        this.#pendingWrites.delete(wrapped!);
        done(err ?? null);
      };
      this.#pendingWrites.add(wrapped);
    }
    try {
      // Writable.write accepts (chunk, cb) and (chunk, encoding, cb). Empty
      // string/buffer bypasses _write but must still flush the chunked head.
      const ret =
        enc !== undefined
          ? (super.write as (...args: unknown[]) => boolean)(chunk, enc, wrapped)
          : (super.write as (...args: unknown[]) => boolean)(chunk, wrapped);
      if (length === 0 && !this.writableCorked) this.#flush();
      return ret;
    } catch (err) {
      if (wrapped) this.#pendingWrites.delete(wrapped);
      this.#size -= length;
      throw err;
    }
  }
  end(...args: unknown[]): this {
    const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    const chunk = typeof args[0] === 'function' ? undefined : args[0];
    const hasChunk = chunk !== undefined && chunk !== null;
    if (this.destroyed || this.#ending) {
      if (hasChunk)
        this.write(
          chunk,
          typeof args[1] === 'string' ? (args[1] as BufferEncoding) : undefined,
          callback as ((e?: Error | null) => void) | undefined,
        );
      else if (callback) process.nextTick(callback);
      return this;
    }
    const encArg = typeof args[1] === 'function' ? undefined : args[1];
    const enc = hasChunk ? this.#validateChunk(chunk, encArg) : undefined;
    const setSingle = !this.headersSent && !this.#flushed && !this.#wrote;
    const endLen = !hasChunk
      ? 0
      : typeof chunk === 'string'
        ? Buffer.byteLength(chunk, enc)
        : (chunk as Uint8Array).byteLength;
    if (setSingle) this.#single = endLen;
    try {
      if (!this.headersSent) this._implicitHeader();
      this.#checkStrict(this.#size + endLen, true);
      // Writable.end's chunk bypasses this.write(), so route through write()
      // where the response budget and E2BIG are enforced.
      if (hasChunk) this.write(chunk, enc);
    } catch (err) {
      if (setSingle && !this.headersSent && !this.#flushed) this.#single = undefined;
      throw err;
    }
    if (this.destroyed) {
      if (callback) process.nextTick(callback);
      return this;
    }
    this.#ending = true;
    return (super.end as (...args: unknown[]) => this)(...(callback ? [callback] : []));
  }
  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    try {
      if (!this.headersSent) this._implicitHeader();
      this.#flush();
    } catch (err) {
      done(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (this.#bodyless()) {
      done();
      return;
    }
    this.#exchange.data(chunk, done);
  }
  _final(done: (error?: Error | null) => void) {
    try {
      if (!this.headersSent) this._implicitHeader();
      this.#flush();
    } catch (err) {
      done(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    this.finished = true;
    this.#exchange.end();
    done();
  }
  /** The client went away: Node closes the response in the same turn. */
  _disconnect() {
    this.#disconnected = true;
    this.destroy();
  }
  _destroy(error: Error | null, done: (error?: Error | null) => void) {
    this.#exchange.fail(error ?? undefined);
    const pending = [...this.#pendingWrites];
    this.#pendingWrites.clear();
    if (pending.length) {
      const cbErr =
        error ??
        Object.assign(new Error('write ECANCELED'), { code: 'ECANCELED', syscall: 'write' });
      if (this.#disconnected) for (const fn of pending) fn(cbErr);
      else
        process.nextTick(() => {
          for (const fn of pending) fn(cbErr);
        });
    }
    // Node's res.destroy(err) forwards to the socket without emitting on res;
    // write-after-end emits explicitly in write(). Avoid crashing a guest whose
    // handler has no res error listener (or hit an unthrottled E2BIG abort).
    done(
      error && (this.#exchange === detachedExchange || this.listenerCount('error') > 0)
        ? error
        : null,
    );
    const close = () => {
      if (this.#closeEmitted) return;
      this.#closeEmitted = true;
      this.emit('close');
    };
    if (this.#disconnected) close();
    else process.nextTick(close);
  }
}
export function createHttp(
  sys: Syscalls,
  retain: () => void,
  release: () => void,
  fetchAgents = false,
  headerPolicy: HttpHeaderPolicy = {},
  responseLimit = DEFAULT_HTTP_RESPONSE_LIMIT,
  BaseServerClass: typeof NetServer = NetServer,
) {
  const servers = new Map<number, Server>();
  const serverAborts = new WeakMap<object, Set<() => void>>();
  const trackAbort = (server: object, abort: () => void) => {
    let set = serverAborts.get(server);
    if (!set) {
      set = new Set();
      serverAborts.set(server, set);
    }
    set.add(abort);
    return () => set.delete(abort);
  };
  type RequestListener = (req: IncomingMessage, res: ServerResponse) => void;
  class Server extends EventEmitter {
    timeout = 0;
    headersTimeout = 60000;
    keepAliveTimeout = 5000;
    requestTimeout = 300000;
    maxHeadersCount: number | null = null;
    maxRequestsPerSocket = 0;
    #listening = false;
    #listenGen = 0;
    private port = 0;
    activeRequests = 0;
    private closing = false;
    private closeCallback?: (err?: Error) => void;
    /**
     * Runs connection work in the async context that called listen(), which is
     * where Node dispatches requests from. Identity outside experimental mode.
     */
    enter: (run: () => void) => void = (run) => run();
    constructor(optionsOrListener?: unknown, maybeListener?: RequestListener) {
      super();
      if (typeof optionsOrListener === 'function') {
        this.on('request', (...args: unknown[]) => {
          Reflect.apply(optionsOrListener, this, args);
        });
      } else {
        if (optionsOrListener !== undefined) {
          validateObject(optionsOrListener, 'options');
        }
        if (typeof maybeListener === 'function') {
          this.on('request', maybeListener);
        }
      }
    }
    get listening(): boolean {
      return this.#listening;
    }
    listen(...args: unknown[]) {
      if (this.#listening || this.closing)
        throw fault('ERR_SERVER_ALREADY_LISTEN', 'Server is already listening');
      let raw: unknown = 0;
      let label = 'Port';
      const first = args[0];
      if (first !== null && typeof first === 'object' && !Array.isArray(first)) {
        if (Reflect.get(first, 'path') !== undefined || Reflect.get(first, 'fd') !== undefined) {
          throw fault('ENOSYS', 'UNIX path and fd listen handles are not supported');
        }
        const optPort = Reflect.get(first, 'port');
        if (optPort !== undefined && optPort !== null) {
          raw = optPort;
          label = 'options.port';
        }
      } else if (typeof first === 'string' && !(Number(first) >= 0)) {
        throw fault('ENOSYS', 'UNIX path and fd listen handles are not supported');
      } else if (typeof first === 'number' || typeof first === 'string') {
        raw = first;
      } else if (first !== undefined && first !== null && typeof first !== 'function') {
        throw invalidArgValue('options', first);
      }
      const port = validatePort(raw, label);
      let result: unknown;
      try {
        result = sys.call('listen', [port]);
      } catch (error) {
        if (
          error instanceof Error &&
          (Reflect.get(error, 'code') === 'EADDRINUSE' || Reflect.get(error, 'code') === 'EACCES')
        ) {
          Object.assign(error, { syscall: 'listen', address: '127.0.0.1', port });
          const run = captured(() => {
            this.emit('error', error);
          });
          retain();
          queueMicrotask(() => {
            try {
              run();
            } finally {
              release();
            }
          });
          return this;
        }
        throw error;
      }
      if (typeof result !== 'number') throw fault('EPROTO', 'Invalid port reply');
      this.port = result;
      this.#listening = true;
      servers.set(result, this);
      this.enter = captured((run: () => void) => run());
      const gen = ++this.#listenGen;
      retain();
      const callback = args.find((arg) => typeof arg === 'function');
      queueMicrotask(() => {
        if (this.#listenGen !== gen || !this.#listening) return;
        this.emit('listening');
        if (typeof callback === 'function') callback();
      });
      return this;
    }
    address() {
      return this.#listening ? { address: '127.0.0.1', family: 'IPv4', port: this.port } : null;
    }
    close(callback?: (err?: Error) => void) {
      if (!this.#listening) throw fault('ERR_SERVER_NOT_RUNNING', 'Server is not running');
      this.#listenGen++;
      sys.call('closeServer', [this.port]);
      servers.delete(this.port);
      this.#listening = false;
      this.closing = true;
      this.closeCallback = callback;
      this.maybeClose();
      return this;
    }
    setTimeout(msecs = 0, callback?: () => void): this {
      this.timeout = msecs;
      if (typeof callback === 'function') {
        this.on('timeout', callback);
      }
      return this;
    }
    closeAllConnections(): void {
      const set = serverAborts.get(this);
      if (set) for (const abort of [...set]) abort();
    }
    closeIdleConnections(): void {
      // Connections are per-exchange over MessagePorts with no keep-alive pooling.
    }
    async [Symbol.asyncDispose](): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        this.close((err?: Error) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
    maybeClose() {
      if (!this.closing || this.activeRequests !== 0) return;
      this.closing = false;
      const callback = this.closeCallback;
      this.closeCallback = undefined;
      release();
      queueMicrotask(() => {
        this.emit('close');
        callback?.();
      });
    }
  }
  Object.defineProperty(Server, 'name', { configurable: true, value: 'Server' });
  Object.setPrototypeOf(Server.prototype, BaseServerClass.prototype);
  Object.setPrototypeOf(Server, BaseServerClass);
  /**
   * Serves one preview request over its own port. The guest holds at most one
   * request window of unread frames and has at most one response window of
   * posted frames outstanding; see docs/reference/architecture.md, "Preview HTTP".
   */
  function dispatch(request: HttpRequest, port: MessagePort) {
    const limits = resourceLimits().preview;
    const post = (frame: Record<string, unknown>, transfer: Transferable[] = []) =>
      port.postMessage({ version: VERSION, ...frame }, transfer);
    const reply = (status: number, text: string) => {
      post({ type: 'head', status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      const cap = Math.min(PREVIEW_CHUNK_BYTES, limits.responseWindowBytes, limits.responseBytes);
      const bytes = new TextEncoder().encode(text).slice(0, cap);
      if (bytes.byteLength) post({ type: 'data', bytes });
      post({ type: 'end' });
    };
    const server = servers.get(request.port);
    if (!server) {
      reply(503, 'Server closed');
      port.close();
      return;
    }
    server.activeRequests++;
    let open = true;
    let flushed = false;
    let requestEnded = request.bodyLength === 0;
    const inbound = new WindowMeter(limits.requestWindowBytes);
    const outbound = new FrameSender(limits.responseWindowBytes, (bytes) =>
      post({ type: 'data', bytes }, [bytes.buffer]),
    );
    let disconnectFn: (notify: boolean) => void = () => {};
    const untrack = trackAbort(server, () => disconnectFn(true));
    const close = () => {
      if (!open) return false;
      open = false;
      untrack();
      outbound.close();
      port.onmessage = null;
      port.onmessageerror = null;
      port.close();
      server.activeRequests--;
      server.maybeClose();
      return true;
    };
    const exchange: Exchange = {
      consumed(bytes) {
        if (!open || !inbound.remove(bytes)) return;
        post({ type: 'credit', bytes });
      },
      head(status, headers) {
        if (!open) return;
        flushed = true;
        post({ type: 'head', status, headers });
      },
      data(chunk, done) {
        if (!open) return;
        outbound.send(chunk, done);
      },
      end() {
        if (!open) return;
        post({ type: 'end' });
        close();
      },
      fail(error) {
        if (!open) return;
        const code =
          error && typeof error === 'object' && typeof Reflect.get(error, 'code') === 'string'
            ? (Reflect.get(error, 'code') as string)
            : undefined;
        // Do not leak String(error) to the preview page; abort propagates
        // sanitized E2BIG into relay lastFailure and surfaces as 502.
        if (!flushed && error !== undefined && code !== 'E2BIG')
          reply(500, 'Internal Server Error');
        else if (error !== undefined) {
          const safe =
            code === 'E2BIG'
              ? errorRecord(error)
              : { name: 'Error', message: 'Guest response failed', code: code ?? 'EIO' };
          post({ type: 'abort', error: safe });
        } else post({ type: 'abort' });
        close();
      },
    };
    const socket = new VirtualSocket();
    const req = new IncomingMessage(request, socket, exchange);
    const res = new ServerResponse(req, exchange);
    let uncaught: { value: unknown } | undefined;
    const step = (fn: () => void) => {
      try {
        fn();
      } catch (err) {
        if (!offerUncaught(err)) uncaught ??= { value: err };
      }
    };
    const disconnect = (notify: boolean) => {
      if (!open) return;
      if (notify) post({ type: 'abort' });
      close();
      step(() => req._abort());
      step(() => res._disconnect());
      step(() => socket.destroy());
      if (uncaught) {
        const err = uncaught.value;
        uncaught = undefined;
        throw err;
      }
    };
    disconnectFn = disconnect;
    const enter = server.enter;
    const receive = (event: MessageEvent<unknown>) => {
      if (!open) return;
      const frame = readFrame(event.data);
      if (frame?.type === 'data' && !requestEnded && inbound.add(frame.bytes.byteLength)) {
        try {
          req._receive(frame.bytes);
        } catch (err) {
          if (!offerUncaught(err)) throw err;
        }
        return;
      }
      if (frame?.type === 'end' && !requestEnded) {
        requestEnded = true;
        try {
          req._receiveEnd();
        } catch (err) {
          if (!offerUncaught(err)) throw err;
        }
        return;
      }
      if (frame?.type === 'credit') {
        let ok = false;
        try {
          ok = outbound.credit(frame.bytes);
        } catch (err) {
          if (!offerUncaught(err)) throw err;
          return;
        }
        if (ok) return;
      }
      // The client aborted, or the peer broke the protocol: either way the
      // connection is gone and the guest sees a disconnect.
      disconnect(frame?.type !== 'abort');
    };
    port.onmessage = (event: MessageEvent<unknown>) => enter(() => receive(event));
    port.onmessageerror = () => enter(() => disconnect(true));
    // A guest that destroys the connection ends the exchange, as in Node.
    socket.once('close', () => {
      exchange.fail();
      if (!res.finished) res._disconnect();
    });
    res.once('close', () => {
      if (res.finished) req._finish();
      else if (!req.destroyed) req._abort();
      socket.destroy();
    });
    enter(() => {
      let thrown: { value: unknown } | undefined;
      try {
        server.emit('request', req, res);
      } catch (error) {
        // Node raises a handler's throw as an uncaught exception and leaves the
        // exchange open (reapable via closeAllConnections or relay timeout).
        // Unabsorbed throws terminate the guest and the host tears down the relay.
        if (!offerUncaught(error)) thrown = { value: error };
      }
      if (request.bodyLength === 0 && !req.destroyed) {
        try {
          req._receiveEnd();
        } catch (err) {
          if (!offerUncaught(err)) thrown ??= { value: err };
        }
      }
      if (thrown) throw thrown.value;
    });
  }
  let currentGlobalAgent: unknown;
  const client = createHttpClient(
    retain,
    release,
    fetchAgents,
    headerPolicy,
    responseLimit,
    () => currentGlobalAgent,
  );
  currentGlobalAgent = new client.Agent();
  const httpModule = {
    Server,
    IncomingMessage,
    OutgoingMessage,
    ServerResponse,
    STATUS_CODES: { ...statusMessages },
    METHODS: [...HTTP_METHODS],
    createServer: (optionsOrListener?: unknown, maybeListener?: RequestListener) =>
      new Server(optionsOrListener, maybeListener),
    setMaxIdleHTTPParsers,
    isValidHeaderName,
    isValidHeaderValue,
    validateHeaderName,
    validateHeaderValue,
    WebSocket: Reflect.get(globalThis, 'WebSocket'),
    CloseEvent: Reflect.get(globalThis, 'CloseEvent'),
    MessageEvent: Reflect.get(globalThis, 'MessageEvent'),
    ...client,
    maxHeaderSize: MAX_HEADER_SIZE,
    globalAgent: currentGlobalAgent,
  };
  Reflect.deleteProperty(httpModule, 'maxHeaderSize');
  Object.defineProperty(httpModule, 'maxHeaderSize', {
    get: () => MAX_HEADER_SIZE,
    enumerable: true,
    configurable: true,
  });
  Reflect.deleteProperty(httpModule, 'globalAgent');
  Object.defineProperty(httpModule, 'globalAgent', {
    get: () => currentGlobalAgent,
    set: (value: unknown) => {
      currentGlobalAgent = value;
    },
    enumerable: true,
    configurable: true,
  });
  return {
    dispatch,
    upgrade(request: HttpRequest, port: MessagePort) {
      const socket = new PortSocket(port);
      socket.on('error', () => {});
      const server = servers.get(request.port);
      if (!server || server.listenerCount('upgrade') === 0) {
        socket.destroy(fault('ECONNREFUSED', 'No upgrade listener'));
        return;
      }
      retain();
      server.activeRequests++;
      const untrack = trackAbort(server, () => socket.destroy());
      // Guard against ignored upgrades leaking a retain and relay slot forever.
      const guard = hostSetTimeout(
        () => socket.destroy(fault('ETIMEDOUT', 'Upgrade response timed out')),
        resourceLimits().timers.previewHostRequestMs,
      );
      let finishGuard: ReturnType<typeof setTimeout> | undefined;
      socket.once('finish', () => {
        if (socket.destroyed) return;
        finishGuard = hostSetTimeout(
          () => socket.destroy(),
          Math.max(10000, resourceLimits().timers.previewSocketIdleMs),
        );
      });
      const origWrite = socket._write.bind(socket);
      socket._write = (c, e, cb) => {
        hostClearTimeout(guard);
        socket._write = origWrite;
        origWrite(c, e, cb);
      };
      socket.once('close', () => {
        hostClearTimeout(guard);
        hostClearTimeout(finishGuard);
        untrack();
        server.activeRequests--;
        server.maybeClose();
        release();
      });
      server.enter(() => {
        try {
          server.emit('upgrade', new IncomingMessage(request, socket), socket, Buffer.alloc(0));
        } catch (error) {
          // As for a request listener: with no consumer the throw is fatal.
          if (!offerUncaught(error)) throw error;
          socket.destroy(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    module: httpModule,
  };
}
