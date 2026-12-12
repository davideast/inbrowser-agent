import { SOCKET_LIMIT, VERSION, record } from './protocol';

// The page side of the preview WebSocket bridge. A page socket never reaches a
// service worker (design section 3.5), so the bridge script replaces the WebSocket
// constructor in preview documents and sends each socket it claims to the
// page's controlling service worker over a MessagePort, as a byte stream the
// host relays into the guest's `upgrade` handler. The two entries differ only in
// which sockets they claim: src/preview-socket.ts (prefix mode) and
// src/preview-origin-socket.ts (per-origin previews).
//
// Implemented strictly over native Web APIs (MessagePort, Uint8Array, DataView,
// TextEncoder/TextDecoder, btoa, and synchronous RFC 3174 SHA-1) so neither
// preview-socket.js nor the script embedded in __inbrowser_preview_sw.js pulls
// in readable-stream, buffer, sha.js, or events polyfills.

/** Where a claimed socket goes: extra message fields and the guest path (no query). */
export interface SocketRoute {
  fields: Record<string, unknown>;
  path: string;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const EMPTY_BYTES = new Uint8Array(0);
const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

// Capture host timer primitives before preview page scripts run.
const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function indexOfCrlfCrlf(bytes: Uint8Array): number {
  const limit = bytes.length - 3;
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

/** Computes RFC 6455 Sec-WebSocket-Accept synchronously via FIPS 180-4 SHA-1. */
export function webSocketAcceptKey(key: string): string {
  const msg = textEncoder.encode(key + WS_GUID);
  const len = msg.length;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(len / 0x20000000), false);
  view.setUint32(paddedLen - 4, (len << 3) >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 80; i++) {
      const t = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (t << 1) | (t >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  const digest = new Uint8Array(20);
  const outView = new DataView(digest.buffer);
  outView.setUint32(0, h0 >>> 0, false);
  outView.setUint32(4, h1 >>> 0, false);
  outView.setUint32(8, h2 >>> 0, false);
  outView.setUint32(12, h3 >>> 0, false);
  outView.setUint32(16, h4 >>> 0, false);
  return toBase64(digest);
}

interface PortChannelHandlers {
  onData(bytes: Uint8Array): void;
  onEnd(): void;
  onError(): void;
  onClose(): void;
}

interface QueuedWrite {
  bytes: Uint8Array;
  done?: (failed: boolean) => void;
}

/**
 * Minimal browser-native peer to `PortSocket` (`src/port-socket.ts`): one
 * acknowledged packet in flight per direction and heartbeat monitoring against
 * the host relay. The relay pushes its effective idle in a `pong` so non-default
 * previewSocketIdleMs overrides are respected here too.
 */
class PortChannel {
  destroyed = false;
  writableLength = 0;
  private sequence = 0;
  private received = 0;
  private ending = false;
  private writableFinished = false;
  private peerEnded = false;
  private idle = 15000;
  private lastPong = Date.now();
  private lastTick = Date.now();
  private heartbeat?: ReturnType<typeof setTimeout>;
  private pending?: { id: number; length: number; done?: (failed: boolean) => void };
  private queue: QueuedWrite[] = [];

  constructor(
    private readonly port: MessagePort,
    private readonly handlers: PortChannelHandlers,
  ) {
    this.schedule();

    port.onmessage = (event: MessageEvent<unknown>) => {
      if (this.destroyed) return;
      const message = event.data;
      if (!record(message) || message.version !== VERSION) {
        this.destroy(true);
        return;
      }
      if (message.type === 'pong') {
        this.lastPong = Date.now();
        if (
          typeof message.idle === 'number' &&
          Number.isSafeInteger(message.idle) &&
          message.idle >= 1500 &&
          message.idle <= 2147483647 &&
          message.idle !== this.idle
        ) {
          this.idle = message.idle;
          this.lastTick = Date.now();
          this.schedule();
        }
        return;
      }
      if (message.type === 'bytes') {
        if (
          this.peerEnded ||
          !(message.bytes instanceof Uint8Array) ||
          message.bytes.byteLength > SOCKET_LIMIT ||
          message.id !== this.received + 1
        ) {
          this.destroy(true);
          return;
        }
        this.received++;
        this.handlers.onData(message.bytes);
        if (!this.destroyed) port.postMessage({ version: VERSION, type: 'ack', id: message.id });
      } else if (message.type === 'ack') {
        const pending = this.pending;
        if (!pending || message.id !== pending.id) {
          this.destroy(true);
          return;
        }
        this.pending = undefined;
        this.writableLength -= pending.length;
        pending.done?.(false);
        this.flush();
      } else if (message.type === 'end') {
        if (this.peerEnded) return;
        this.peerEnded = true;
        this.handlers.onEnd();
        if (!this.destroyed && this.writableFinished) this.destroy(false);
      } else if (message.type === 'close') {
        this.destroy(false);
      } else {
        this.destroy(true);
      }
    };

    port.onmessageerror = () => this.destroy(true);
  }

  /** Restarts grace and liveness on visibility resume. */
  wake(): void {
    if (this.destroyed) return;
    this.lastPong = Date.now();
    this.lastTick = this.lastPong;
    this.port.postMessage({ version: VERSION, type: 'ping' });
  }

  private schedule(): void {
    hostClearTimeout(this.heartbeat);
    if (this.destroyed) return;
    const interval = Math.max(500, Math.min(5000, Math.floor(this.idle / 3)));
    this.heartbeat = hostSetTimeout(() => {
      if (this.destroyed) return;
      const now = Date.now();
      const gap = now - this.lastTick;
      this.lastTick = now;
      // Background-tab timer clamping can delay well past idle; ping instead of dropping HMR.
      if (gap > interval * 2 + 2000) this.lastPong = now;
      if (now - this.lastPong > this.idle) this.destroy(true);
      else {
        this.port.postMessage({ version: VERSION, type: 'ping' });
        this.schedule();
      }
    }, interval);
  }

  write(bytes: Uint8Array, done?: (failed: boolean) => void): boolean {
    if (this.destroyed || this.ending) {
      queueMicrotask(() => done?.(true));
      return false;
    }
    // User vs control budgets are enforced by PreviewWebSocket; this is a last-line bound.
    if (
      bytes.byteLength > SOCKET_LIMIT ||
      this.writableLength + bytes.byteLength > SOCKET_LIMIT + 4096 ||
      this.queue.length >= 4096
    ) {
      queueMicrotask(() => done?.(true));
      this.destroy(true);
      return false;
    }
    this.writableLength += bytes.byteLength;
    this.queue.push({ bytes, done });
    this.flush();
    return true;
  }

  end(): void {
    if (this.destroyed || this.ending) return;
    this.ending = true;
    this.flush();
  }

  destroy(errored = false): void {
    if (this.destroyed) return;
    this.destroyed = true;
    hostClearTimeout(this.heartbeat);
    this.port.onmessage = null;
    this.port.onmessageerror = null;
    const pending = this.pending;
    this.pending = undefined;
    const queued = this.queue;
    this.queue = [];
    this.writableLength = 0;
    try {
      this.port.postMessage({ version: VERSION, type: 'close' });
    } catch {
      // Closed below.
    }
    this.port.close();
    pending?.done?.(true);
    for (let i = 0; i < queued.length; i++) queued[i].done?.(true);
    if (errored) this.handlers.onError();
    this.handlers.onClose();
  }

  private flush(): void {
    if (this.destroyed || this.pending) return;
    const next = this.queue.shift();
    if (next) {
      const id = ++this.sequence;
      this.pending = { id, length: next.bytes.byteLength, done: next.done };
      const copy = new Uint8Array(next.bytes.byteLength);
      copy.set(next.bytes);
      this.port.postMessage({ version: VERSION, type: 'bytes', id, bytes: copy }, [copy.buffer]);
      return;
    }
    if (this.ending && !this.writableFinished) {
      this.writableFinished = true;
      this.port.postMessage({ version: VERSION, type: 'end' });
      if (this.peerEnded) this.destroy(false);
    }
  }
}

const active = new Set<PreviewWebSocket>();
class PreviewWebSocket extends EventTarget {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  binaryType: BinaryType = 'blob';
  readonly extensions = '';
  private state = 0;
  private selected = '';
  private input: Uint8Array = EMPTY_BYTES;
  private fragments: Uint8Array[] = [];
  private fragmentSize = 0;
  private fragmentOpcode = 0;
  private closeCode = 1006;
  private closeReason = '';
  private handshakeDone = false;
  private closeReceived = false;
  private closeSent = false;
  private userClosed = false;
  private failed = false;
  private errorFired = false;
  private closed = false;
  private socket: PortChannel;
  // The closing handshake's deadline; armed once the server has read our close frame.
  private timer?: ReturnType<typeof setTimeout>;
  private buffered = 0;
  private controlBuffered = 0;
  private queuedPackets = 0;
  private sends = Promise.resolve();
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  get readyState() {
    return this.state;
  }
  get protocol() {
    return this.selected;
  }
  get bufferedAmount() {
    return this.state === 3 ? 0 : this.buffered;
  }
  constructor(
    readonly url: string,
    protocols: string[],
    route: SocketRoute,
  ) {
    super();
    const channel = new MessageChannel();
    const parsed = new URL(url);
    const key = toBase64(crypto.getRandomValues(new Uint8Array(16)));
    // The handshake has no deadline: as with a native server, a busy guest answers
    // when its event loop turns. The host relay reports a missing listener or the
    // guest's end, and the heartbeat reports a relay that has gone away.
    this.socket = new PortChannel(channel.port1, {
      onData: (bytes) => {
        try {
          if (this.closeReceived) {
            if (bytes.byteLength > 0) throw new Error('Data after close');
            return;
          }
          // A partial unparsed frame plus the next unaligned <=1 MiB packet can
          // legitimately exceed SOCKET_LIMIT; per-frame and handshake caps below
          // bound retained input and total fragments.
          if (this.input.byteLength + bytes.byteLength > SOCKET_LIMIT * 2 + 16384)
            throw new Error('Socket input limit');
          this.input = this.input.byteLength === 0 ? bytes : concatBytes([this.input, bytes]);
          if (!this.handshakeDone) {
            const end = indexOfCrlfCrlf(this.input);
            if (end < 0) {
              if (this.input.byteLength > 16384) throw new Error('Handshake limit');
              return;
            }
            if (end > 16384) throw new Error('Handshake limit');
            const headBytes = this.input.subarray(0, end);
            for (let i = 0; i < headBytes.length; i++)
              if (
                headBytes[i] > 126 ||
                (headBytes[i] < 32 &&
                  headBytes[i] !== 9 &&
                  headBytes[i] !== 10 &&
                  headBytes[i] !== 13)
              )
                throw new Error('Invalid handshake byte');
            const lines = textDecoder.decode(headBytes).split('\r\n');
            const headers = new Map<string, string>();
            for (let i = 1; i < lines.length; i++) {
              const line = lines[i];
              if (/[\r\n]/.test(line)) throw new Error('Bare line ending');
              const at = line.indexOf(':');
              if (at < 1) throw new Error('Invalid header line');
              const name = line.slice(0, at);
              if (!TOKEN_RE.test(name)) throw new Error('Invalid header name');
              const lower = name.toLowerCase();
              const val = line.slice(at + 1).replace(/^[\t ]+|[\t ]+$/g, '');
              if (headers.has(lower)) {
                if (lower === 'sec-websocket-accept' || lower === 'sec-websocket-protocol')
                  throw new Error('Duplicate header');
                headers.set(lower, `${headers.get(lower)}, ${val}`);
              } else headers.set(lower, val);
            }
            const expected = webSocketAcceptKey(key);
            const selected = headers.get('sec-websocket-protocol') ?? '';
            if (
              !/^HTTP\/1\.1 101(?: [^\r\n]*)?$/.test(lines[0]) ||
              headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
              !headers
                .get('connection')
                ?.toLowerCase()
                .split(',')
                .some((t) => t.trim() === 'upgrade') ||
              headers.get('sec-websocket-accept') !== expected ||
              headers.has('sec-websocket-extensions') ||
              (protocols.length
                ? !protocols.includes(selected)
                : headers.has('sec-websocket-protocol'))
            )
              throw new Error('Invalid handshake');
            this.handshakeDone = true;
            this.input =
              end + 4 === this.input.byteLength ? EMPTY_BYTES : this.input.subarray(end + 4);
            // Queue network-driven transitions per event so bundled later-frame
            // close/failure processing in this packet cannot erase or reorder
            // readyState for open and preceding valid messages.
            queueMicrotask(() => {
              if (this.state !== 0 || this.userClosed) return;
              this.selected = selected;
              this.state = 1;
              this.dispatch(new Event('open'));
            });
          }
          this.frames();
        } catch {
          this.fail();
        }
      },
      onError: () => this.fail(),
      onEnd: () => {
        if (!this.closeReceived) this.fail();
        else {
          this.timer ??= hostSetTimeout(() => this.socket.destroy(false), 5000);
          this.sends = this.sends.then(() => {
            if (!this.socket.destroyed) this.socket.end();
          });
        }
      },
      onClose: () => {
        if (this.closed) return;
        this.closed = true;
        const clean = this.closeReceived && !this.failed;
        if (!clean) {
          this.failed = true;
          if (!this.errorFired) {
            this.errorFired = true;
            queueMicrotask(() => this.dispatch(new Event('error')));
          }
        }
        this.input = EMPTY_BYTES;
        this.fragments = [];
        hostClearTimeout(this.timer);
        active.delete(this);
        const event = new CloseEvent('close', {
          code: clean ? this.closeCode : 1006,
          reason: clean ? this.closeReason : '',
          wasClean: clean,
        });
        queueMicrotask(() => {
          this.state = 3;
          this.dispatch(event);
        });
      },
    });
    active.add(this);
    const controller = navigator.serviceWorker?.controller;
    if (!controller) {
      channel.port2.close();
      queueMicrotask(() => this.fail());
      return;
    }
    try {
      controller.postMessage(
        {
          __inbrowser: 'runtime',
          type: 'socket',
          version: VERSION,
          ...route.fields,
          url: route.path + parsed.search,
          key,
          protocols: protocols.join(', '),
          host: parsed.host,
          origin: location.origin,
        },
        [channel.port2],
      );
    } catch {
      channel.port2.close();
      queueMicrotask(() => this.fail());
    }
  }
  private dispatch(event: Event) {
    this.dispatchEvent(event);
    if (event instanceof CloseEvent) this.onclose?.(event);
    else if (event instanceof MessageEvent) this.onmessage?.(event);
    else if (event.type === 'open') this.onopen?.(event);
    else if (event.type === 'error') this.onerror?.(event);
  }
  private fail() {
    if (this.closed) return;
    this.failed = true;
    if (!this.errorFired) {
      this.errorFired = true;
      queueMicrotask(() => this.dispatch(new Event('error')));
    }
    this.socket.destroy(false);
  }
  private writeFrame(opcode: number, payload: Uint8Array, onDone: (failed: boolean) => void) {
    const length = payload.byteLength;
    const size = length < 126 ? 2 : length <= 65535 ? 4 : 10;
    const frame = new Uint8Array(size + 4 + length);
    frame[0] = 128 | opcode;
    if (length < 126) {
      frame[1] = 128 | length;
    } else if (length <= 65535) {
      frame[1] = 128 | 126;
      frame[2] = (length >> 8) & 255;
      frame[3] = length & 255;
    } else {
      frame[1] = 128 | 127;
      frame[6] = (length >>> 24) & 255;
      frame[7] = (length >>> 16) & 255;
      frame[8] = (length >>> 8) & 255;
      frame[9] = length & 255;
    }
    const mask = crypto.getRandomValues(new Uint8Array(4));
    frame.set(mask, size);
    for (let i = 0; i < length; i++) frame[size + 4 + i] = payload[i] ^ mask[i & 3];
    this.socket.write(frame, onDone);
  }
  private frames() {
    while (this.input.byteLength >= 2) {
      const first = this.input[0];
      const second = this.input[1];
      const opcode = first & 15;
      const final = (first & 128) !== 0;
      if ((first & 112) !== 0 || (second & 128) !== 0) throw new Error('Invalid server frame');
      let length = second & 127;
      let at = 2;
      if (length === 126) {
        if (this.input.byteLength < 4) return;
        length = readUint16BE(this.input, 2);
        at = 4;
      } else if (length === 127) {
        if (this.input.byteLength < 10) return;
        if (readUint32BE(this.input, 2) !== 0) throw new Error('Frame limit');
        length = readUint32BE(this.input, 6);
        at = 10;
      }
      if (length > SOCKET_LIMIT || (opcode >= 8 && (!final || length > 125)))
        throw new Error('Frame limit');
      if (this.input.byteLength < at + length) return;
      const payload = this.input.slice(at, at + length);
      this.input =
        at + length === this.input.byteLength ? EMPTY_BYTES : this.input.subarray(at + length);
      if (opcode === 8) {
        if (this.input.byteLength > 0) throw new Error('Data after close');
        if (length === 1) throw new Error('Invalid close');
        const code = length ? readUint16BE(payload, 0) : 1005;
        if (length && !validClose(code)) throw new Error('Invalid close code');
        this.closeReason = utf8FatalDecoder.decode(payload.subarray(2));
        this.closeCode = code;
        this.closeReceived = true;
        // Route echo/end through `sends` so an in-flight blob or queued close()
        // is not overtaken by half-close. Arm the deadline immediately rather
        // than on echo ack: a server that closes without draining or has paused
        // reads back-pressures the deferred-ack guest socket indefinitely while
        // end() flushes only once pending clears.
        if (!this.userClosed) {
          queueMicrotask(() => {
            if (this.state < 2) this.state = 2;
          });
          this.sends = this.sends.then(() => {
            if (this.socket.destroyed || this.closeSent) return;
            this.closeSent = true;
            // After closeReceived, a transport `close` or end-after-end can race
            // ahead of ack; genuine transport faults surface via onError instead.
            this.writeFrame(8, payload, () => {});
            this.socket.end();
          });
        } else {
          this.sends = this.sends.then(() => {
            if (!this.socket.destroyed) this.socket.end();
          });
        }
        this.timer ??= hostSetTimeout(() => this.socket.destroy(false), 5000);
        return;
      }
      if (opcode === 9) {
        // Control replies use headroom separate from user bufferedAmount; excess pings are coalesced away.
        const cost = payload.byteLength + 6;
        if (this.controlBuffered + cost <= 2048) {
          this.controlBuffered += cost;
          this.sends = this.sends.then(() => {
            if (this.socket.destroyed || this.closeSent || this.closeReceived) {
              this.controlBuffered -= cost;
              return;
            }
            this.writeFrame(10, payload, (failed) => {
              this.controlBuffered -= cost;
              if (failed && !this.closeReceived) this.fail();
            });
          });
        }
        continue;
      }
      if (opcode === 10) continue;
      if (opcode !== 0 && opcode !== 1 && opcode !== 2) throw new Error('Invalid opcode');
      if (opcode === 0 ? !this.fragmentOpcode : this.fragmentOpcode !== 0)
        throw new Error('Invalid continuation');
      if (opcode !== 0) this.fragmentOpcode = opcode;
      this.fragmentSize += length;
      if (this.fragmentSize > SOCKET_LIMIT || this.fragments.length >= 1024)
        throw new Error('Message limit');
      this.fragments.push(payload);
      if (final) {
        const bytes = concatBytes(this.fragments);
        const type = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentSize = 0;
        this.fragmentOpcode = 0;
        const text = type === 1 ? utf8FatalDecoder.decode(bytes) : undefined;
        // As in a browser WebSocket, a message is dropped once close() has
        // started (including from open or an earlier 101-bundled message task):
        // only an open socket dispatches messages.
        queueMicrotask(() => {
          if (this.state !== 1 || this.userClosed) return;
          const data =
            text !== undefined
              ? text
              : this.binaryType === 'arraybuffer'
                ? bytes.buffer
                : new Blob([bytes]);
          this.dispatch(new MessageEvent('message', { data, origin: new URL(this.url).origin }));
        });
      }
    }
  }
  send(value: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (arguments.length < 1)
      throw new TypeError("Failed to execute 'send' on 'WebSocket': 1 argument required");
    if (this.state === 0) throw new DOMException('Socket is connecting', 'InvalidStateError');
    // Normalize inputs outside Blob/BufferSource via USVString coercion as text,
    // matching Web IDL selection on overload union; `new Uint8Array(42)` would
    // otherwise send 42 zero binary bytes for `send(42)`.
    let isText = false;
    let data: Uint8Array | Blob;
    if (typeof value === 'string') {
      isText = true;
      data = textEncoder.encode(value);
    } else if (value instanceof Blob) {
      data = value;
    } else if (ArrayBuffer.isView(value)) {
      data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else if (
      value instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    ) {
      data = new Uint8Array(value);
    } else {
      isText = true;
      data = textEncoder.encode(String(value));
    }
    if (this.state !== 1) return;
    const size = data instanceof Blob ? data.size : data.byteLength;
    const total = size + 14;
    if (
      total > SOCKET_LIMIT ||
      this.buffered + total > SOCKET_LIMIT ||
      this.queuedPackets >= 1024
    ) {
      this.fail();
      return;
    }
    let copy: Uint8Array | Blob;
    if (data instanceof Blob) copy = data;
    else {
      copy = new Uint8Array(data.byteLength);
      copy.set(data);
    }
    this.buffered += total;
    this.queuedPackets++;
    this.sends = this.sends
      .then(async () => {
        let bytes: Uint8Array;
        try {
          bytes = copy instanceof Blob ? new Uint8Array(await copy.arrayBuffer()) : copy;
        } catch (err) {
          this.buffered -= total;
          this.queuedPackets--;
          throw err;
        }
        if (bytes.byteLength !== size) {
          this.buffered -= total;
          this.queuedPackets--;
          throw new Error('Blob size mismatch');
        }
        if (this.socket.destroyed || this.closeSent || this.closeReceived) {
          this.buffered -= total;
          this.queuedPackets--;
          return;
        }
        this.writeFrame(isText ? 1 : 2, bytes, (failed) => {
          this.buffered -= total;
          this.queuedPackets--;
          if (failed && !this.closeReceived) this.fail();
        });
      })
      .catch(() => {
        if (!this.closeReceived) this.fail();
      });
  }
  close(code?: number, reason = '') {
    if (
      code !== undefined &&
      (typeof code !== 'number' ||
        (code !== 1000 && !(code >= 3000 && code <= 4999 && Number.isInteger(code))))
    )
      throw new DOMException('Invalid close code', 'InvalidAccessError');
    const bytes = textEncoder.encode(String(reason));
    if (bytes.byteLength > 123) throw new DOMException('Close reason too long', 'SyntaxError');
    this.userClosed = true;
    if (this.state >= 2) return;
    if (this.state === 0) {
      this.state = 2;
      this.fail();
      return;
    }
    this.state = 2;
    let payload: Uint8Array;
    if (code === undefined) {
      payload = EMPTY_BYTES;
    } else {
      payload = new Uint8Array(2 + bytes.byteLength);
      payload[0] = (code >> 8) & 255;
      payload[1] = code & 255;
      payload.set(bytes, 2);
    }
    // A busy server reads the close frame when its event loop turns, so the wait for
    // its answer starts only then; the deadline bounds a server that has read the
    // close frame and never answers, not one that is busy.
    this.sends = this.sends.then(() => {
      if (this.socket.destroyed || this.closeSent) return;
      this.closeSent = true;
      this.writeFrame(8, payload, (failed) => {
        if (failed) {
          if (!this.closeReceived) this.fail();
        } else if (this.closeReceived) this.socket.end();
        else if (!this.socket.destroyed)
          this.timer = hostSetTimeout(() => this.socket.destroy(!this.closeReceived), 5000);
      });
    });
  }
  wake() {
    this.socket.wake();
  }
  dispose() {
    this.userClosed = true;
    this.errorFired = true;
    this.socket.destroy(false);
  }
}
function validClose(code: number) {
  return (
    (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
    (code >= 3000 && code <= 4999)
  );
}
/**
 * Replaces `WebSocket` so sockets that `route` claims go to the page's service
 * worker as `socket` messages; every other socket stays native.
 */
export function installPreviewWebSocket(route: (url: URL) => SocketRoute | undefined): void {
  const native = globalThis.WebSocket;
  const hasInstance = (inst: unknown) => inst instanceof PreviewWebSocket || inst instanceof native;
  globalThis.WebSocket = new Proxy(native, {
    get(target, prop, receiver) {
      if (prop === Symbol.hasInstance) return hasInstance;
      return Reflect.get(target, prop, receiver);
    },
    construct(target, args) {
      if (args.length < 1) return Reflect.construct(target, args);
      const raw = String(args[0]);
      const url = new URL(raw, location.href);
      if (url.protocol === 'http:') url.protocol = 'ws:';
      if (url.protocol === 'https:') url.protocol = 'wss:';
      const routed =
        url.host === location.host && ['ws:', 'wss:'].includes(url.protocol)
          ? route(url)
          : undefined;
      if (!routed) return Reflect.construct(target, args);
      // `.hash` is empty for a bare trailing `#`, but RFC 6455 and standard
      // implementations still reject any URL with a fragment component.
      if (url.hash || url.href.endsWith('#') || raw.includes('#'))
        throw new DOMException('WebSocket URL has a fragment', 'SyntaxError');
      const protoArg: unknown = args[1];
      let requested: unknown[];
      if (protoArg === undefined) requested = [];
      else if (Array.isArray(protoArg)) requested = protoArg.map((p) => String(p));
      else if (
        typeof protoArg === 'object' &&
        protoArg !== null &&
        typeof Reflect.get(protoArg, Symbol.iterator) === 'function'
      )
        requested = Array.from(protoArg as Iterable<unknown>, (p) => String(p));
      else requested = [String(protoArg)];
      const strings = requested as string[];
      if (
        strings.some((p) => !TOKEN_RE.test(p)) ||
        new Set(strings).size !== strings.length ||
        strings.join(', ').length > 1024 ||
        routed.path.length + url.search.length > 8192
      )
        throw new DOMException('Invalid subprotocol or oversize handshake', 'SyntaxError');
      return new PreviewWebSocket(url.href, strings, routed);
    },
  });
  addEventListener('pagehide', () => {
    for (const socket of active) socket.dispose();
  });
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') for (const socket of active) socket.wake();
    });
  }
}
