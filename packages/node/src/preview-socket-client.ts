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

/** Outer wrapper supplied by scripts/build.mjs so blob: workers can inline this shim. */
declare const __inbrowserPreviewSocket: ((scriptUrl?: string, scope?: string) => void) | undefined;
declare const __inbrowserScriptUrl: string | undefined;
declare const __inbrowserScope: string | undefined;

/** Where a claimed socket goes: extra message fields and the guest path (no query). */
export interface SocketRoute {
  fields: Record<string, unknown>;
  path: string;
}

/** Routes a same-host ws:/wss: URL to a preview target, or returns undefined to keep it native. */
export type SocketRouter = (url: URL, scope?: string) => SocketRoute | undefined;

/** Mode-specific hooks for propagating the shim into preview Worker and SharedWorker realms. */
export interface PreviewWebSocketOptions {
  /** Fixed same-origin path serving this script (origin mode). */
  defaultScriptPath?: string;
  /** Computes the owning preview scope (for example `/__preview__/<id>/<port>/`). */
  initialScope?: () => string | undefined;
  /** True when a same-origin HTTP(S) worker URL is served and injected by the preview SW. */
  isPreviewWorkerUrl?: (url: URL, scope?: string) => boolean;
  /** Extra guard on same-origin script URLs passed across module-worker boundaries. */
  isAllowedScriptUrl?: (url: URL) => boolean;
}

type SocketDispatcher = (
  parsed: URL,
  route: SocketRoute,
  key: string,
  protocols: string,
  port: MessagePort,
  onFail: () => void,
  isClosed: () => boolean,
) => void;

const INSTALLED_KEY = 'inbrowser.previewSocket.installed';
const INSTALLED_SYM = Symbol.for(INSTALLED_KEY);
const SHARED_REGISTRY_SYM = Symbol.for('inbrowser.previewSocket.shared');
const RELAY_TAG = '__inbrowserPreviewSocketRelay';
const RELAY_WAIT_MS = 5000;
const RELAY_PING_MS = 2000;
const MAX_PENDING_RELAY = 256;
const MAX_SHARED_WRAPPERS = 256;
const fnToString = (() => {}).toString;
const objToString = Object.prototype.toString;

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
    dispatch: SocketDispatcher,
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
    dispatch(
      parsed,
      route,
      key,
      protocols.join(', '),
      channel.port2,
      () => {
        channel.port2.close();
        queueMicrotask(() => this.fail());
      },
      () => this.closed || this.userClosed,
    );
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
interface PendingRelay {
  wsUrl: string;
  key: string;
  protocols: string;
  port: MessagePort;
  onFail: () => void;
  isClosed: () => boolean;
}

interface SharedWrapperEntry {
  wrapperUrl: string;
  blobKey: string;
  revoked: boolean;
}

interface SharedRegistry {
  scope: string;
  blobs: Map<string, Blob>;
  wrappers: Map<string, SharedWrapperEntry>;
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
}

function currentBaseUrl(): string {
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
    return document.baseURI;
  }
  return location.href;
}

/**
 * Returns the host of this realm's origin. In `blob:` workers `location.host`
 * is empty while `location.origin` still carries the creating HTTP(S) origin.
 */
function currentOriginHost(): string {
  if (location.host) return location.host;
  if (!location.origin || location.origin === 'null') return '';
  try {
    return new URL(location.origin).host;
  } catch {
    return '';
  }
}

function isBlobLike(value: unknown): value is Blob {
  if (typeof Blob === 'function' && value instanceof Blob) return true;
  if (typeof value !== 'object' || value === null) return false;
  const tag = objToString.call(value);
  return tag === '[object Blob]' || tag === '[object File]';
}

function stripHash(href: string): string {
  const at = href.indexOf('#');
  return at < 0 ? href : href.slice(0, at);
}

function isRelayInit(data: unknown): boolean {
  return (
    record(data) &&
    data[RELAY_TAG] === 'init' &&
    data.version === VERSION &&
    Object.keys(data).length === 2
  );
}

function readWorkerType(
  opt: unknown,
  allowString: boolean,
): { ok: true; isModule: boolean } | { ok: false } {
  if (opt === undefined || opt === null) return { ok: true, isModule: false };
  if (typeof opt !== 'object' && typeof opt !== 'function') {
    return allowString ? { ok: true, isModule: false } : { ok: false };
  }
  const type = (opt as { type?: unknown }).type;
  if (type === undefined || type === 'classic') return { ok: true, isModule: false };
  if (type === 'module') return { ok: true, isModule: true };
  return { ok: false };
}

/**
 * Replaces `WebSocket` so sockets that `route` claims go to the page's service
 * worker as `socket` messages; every other socket stays native. Also wraps
 * `Worker` and `SharedWorker` so workers started by a preview document install
 * the same shim and relay their socket `MessagePort`s back through the owning
 * preview document when `navigator.serviceWorker` is unavailable in workers.
 */
export function installPreviewWebSocket(
  route: SocketRouter,
  options: PreviewWebSocketOptions = {},
): void {
  const native = globalThis.WebSocket;
  if (typeof native !== 'function') return;

  const injectedScriptUrl =
    typeof __inbrowserScriptUrl === 'string' && __inbrowserScriptUrl
      ? __inbrowserScriptUrl
      : undefined;
  const injectedScope =
    typeof __inbrowserScope === 'string' && __inbrowserScope ? __inbrowserScope : undefined;

  // Idempotent across a module worker's static-import dependency and its
  // inline entry prelude; allow the entry prelude to fill in url/scope once.
  const existing = Reflect.get(native, INSTALLED_SYM);
  if (typeof existing === 'function') {
    existing(injectedScriptUrl, injectedScope);
    return;
  }

  const selfSource =
    typeof __inbrowserPreviewSocket === 'function'
      ? fnToString.call(__inbrowserPreviewSocket)
      : undefined;

  const isSharedWorkerScope =
    typeof SharedWorkerGlobalScope === 'function' && globalThis instanceof SharedWorkerGlobalScope;
  const isWorkerScope =
    isSharedWorkerScope ||
    (typeof WorkerGlobalScope === 'function' && globalThis instanceof WorkerGlobalScope);

  const hostAddEventListener = globalThis.addEventListener.bind(globalThis);
  const hostRemoveEventListener =
    typeof globalThis.removeEventListener === 'function'
      ? globalThis.removeEventListener.bind(globalThis)
      : undefined;

  const portProto = typeof MessagePort === 'function' ? MessagePort.prototype : undefined;
  const nativePortStart = portProto?.start;
  const nativePortPostMessage = portProto?.postMessage as
    | ((this: MessagePort, message: unknown, transfer?: Transferable[]) => void)
    | undefined;
  const nativePortOnMessageDesc = portProto
    ? Object.getOwnPropertyDescriptor(portProto, 'onmessage')
    : undefined;

  const postPort = (port: MessagePort, message: unknown, transfer?: Transferable[]) => {
    if (nativePortPostMessage) {
      if (transfer) nativePortPostMessage.call(port, message, transfer);
      else nativePortPostMessage.call(port, message);
    } else if (transfer) {
      port.postMessage(message, transfer);
    } else {
      port.postMessage(message);
    }
  };

  const validateScriptUrl = (raw: string): string | undefined => {
    if (!location.origin || location.origin === 'null') return undefined;
    try {
      const parsed = new URL(raw, location.origin);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.origin !== location.origin
      ) {
        return undefined;
      }
      if (options.isAllowedScriptUrl && !options.isAllowedScriptUrl(parsed)) return undefined;
      return parsed.href;
    } catch {
      return undefined;
    }
  };

  let scriptUrl: string | undefined;
  if (options.defaultScriptPath) {
    scriptUrl = validateScriptUrl(options.defaultScriptPath);
  }
  if (!scriptUrl && injectedScriptUrl) {
    scriptUrl = validateScriptUrl(injectedScriptUrl);
  }
  if (!scriptUrl && typeof document !== 'undefined') {
    const current = document.currentScript as { src?: unknown } | null;
    if (current && typeof current.src === 'string' && current.src) {
      scriptUrl = validateScriptUrl(current.src);
    }
  }

  let scope: string | undefined = injectedScope ?? options.initialScope?.();

  const updateConfig = (nextUrl?: unknown, nextScope?: unknown) => {
    if (!scriptUrl && typeof nextUrl === 'string' && nextUrl) {
      const valid = validateScriptUrl(nextUrl);
      if (valid) scriptUrl = valid;
    }
    if (!scope && typeof nextScope === 'string' && nextScope) {
      scope = nextScope;
    }
  };

  // Worker -> parent relay state (used when navigator.serviceWorker is absent,
  // as in Chromium dedicated and shared workers).
  const relayPorts: MessagePort[] = [];
  const pendingRelay: PendingRelay[] = [];
  const pendingPings = new Map<number, (from: MessagePort) => void>();
  let nextPingId = 0;
  let hadRelay = false;
  let awaitingRelay = 0;
  let relayTimer: ReturnType<typeof setTimeout> | undefined;

  const failPendingRelay = () => {
    if (relayTimer !== undefined) {
      hostClearTimeout(relayTimer);
      relayTimer = undefined;
    }
    const items = pendingRelay.splice(0);
    for (let i = 0; i < items.length; i++) {
      if (items[i].isClosed()) items[i].port.close();
      else items[i].onFail();
    }
  };

  const armRelayTimer = () => {
    if (relayTimer !== undefined) return;
    relayTimer = hostSetTimeout(failPendingRelay, RELAY_WAIT_MS);
  };

  const removeRelayPort = (port: MessagePort) => {
    const idx = relayPorts.indexOf(port);
    if (idx >= 0) relayPorts.splice(idx, 1);
    port.onmessage = null;
    try {
      port.close();
    } catch {
      // Already closed.
    }
    if (relayPorts.length === 0 && hadRelay && awaitingRelay === 0 && pendingRelay.length > 0) {
      failPendingRelay();
    }
  };

  const postToRelay = (relay: MessagePort, item: PendingRelay) => {
    if (item.isClosed()) {
      item.port.close();
      return;
    }
    try {
      postPort(
        relay,
        {
          type: 'socket',
          version: VERSION,
          wsUrl: item.wsUrl,
          key: item.key,
          protocols: item.protocols,
        },
        [item.port],
      );
    } catch {
      removeRelayPort(relay);
      item.onFail();
    }
  };

  const sendViaRelay = (item: PendingRelay) => {
    if (item.isClosed()) {
      item.port.close();
      return;
    }
    if (relayPorts.length === 0) {
      if ((hadRelay && awaitingRelay === 0) || pendingRelay.length >= MAX_PENDING_RELAY) {
        item.onFail();
        return;
      }
      pendingRelay.push(item);
      armRelayTimer();
      return;
    }
    if (relayPorts.length === 1) {
      postToRelay(relayPorts[0], item);
      return;
    }
    // A SharedWorker may stay connected to several preview documents; probe
    // them before transferring the socket port so a discarded frame that never
    // fired pagehide cannot swallow it.
    const id = ++nextPingId;
    const candidates = relayPorts.slice().reverse();
    let settled = false;
    const finish = (winner: MessagePort | undefined) => {
      if (settled) return;
      settled = true;
      hostClearTimeout(timer);
      if (!winner) {
        if (item.isClosed()) item.port.close();
        else item.onFail();
        return;
      }
      postToRelay(winner, item);
    };
    const timer = hostSetTimeout(() => {
      pendingPings.delete(id);
      for (let i = 0; i < candidates.length; i++) removeRelayPort(candidates[i]);
      finish(relayPorts[relayPorts.length - 1]);
    }, RELAY_PING_MS);
    pendingPings.set(id, (from) => {
      pendingPings.delete(id);
      finish(from);
    });
    let sent = 0;
    for (let i = 0; i < candidates.length; i++) {
      try {
        postPort(candidates[i], { type: 'ping', version: VERSION, id });
        sent++;
      } catch {
        removeRelayPort(candidates[i]);
      }
    }
    if (sent === 0) {
      pendingPings.delete(id);
      finish(undefined);
    }
  };

  const addRelayPort = (port: MessagePort) => {
    hadRelay = true;
    relayPorts.push(port);
    port.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!record(data) || data.version !== VERSION) return;
      if (data.type === 'bye') {
        removeRelayPort(port);
      } else if (data.type === 'pong' && typeof data.id === 'number') {
        pendingPings.get(data.id)?.(port);
      }
    };
    if (relayTimer !== undefined) {
      hostClearTimeout(relayTimer);
      relayTimer = undefined;
    }
    if (pendingRelay.length > 0) {
      const queued = pendingRelay.splice(0);
      for (let i = 0; i < queued.length; i++) sendViaRelay(queued[i]);
    }
  };

  const dispatchSocket: SocketDispatcher = (
    parsed,
    routed,
    key,
    protocols,
    port,
    onFail,
    isClosed,
  ) => {
    const controller =
      typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : undefined;
    if (controller) {
      try {
        controller.postMessage(
          {
            __inbrowser: 'runtime',
            type: 'socket',
            version: VERSION,
            ...routed.fields,
            url: routed.path + parsed.search,
            key,
            protocols,
            host: parsed.host,
            origin: location.origin,
          },
          [port],
        );
      } catch {
        onFail();
      }
      return;
    }
    if (isWorkerScope) {
      sendViaRelay({ wsUrl: parsed.href, key, protocols, port, onFail, isClosed });
      return;
    }
    onFail();
  };

  // Capture the parent-supplied relay MessagePort before any user listener runs.
  if (isSharedWorkerScope) {
    hostAddEventListener(
      'connect',
      (event: Event) => {
        const port = (event as MessageEvent<unknown>).ports?.[0];
        if (!port || typeof port.addEventListener !== 'function') return;
        awaitingRelay++;
        let handshakeDone = false;
        let userStarted = false;
        let flushing = false;
        let hookedStart = false;
        let hookedOnMessage = false;
        let flushTimer: ReturnType<typeof setTimeout> | undefined;
        const buffered: MessageEvent<unknown>[] = [];

        const finishHandshake = () => {
          if (handshakeDone) return;
          handshakeDone = true;
          if (awaitingRelay > 0) awaitingRelay--;
        };
        const maybeDetach = () => {
          if (handshakeDone && userStarted && buffered.length === 0 && flushTimer === undefined) {
            port.removeEventListener('message', onPortMsg, true);
          }
        };
        const flushBuffered = () => {
          flushTimer = undefined;
          if (buffered.length === 0) {
            maybeDetach();
            return;
          }
          const items = buffered.splice(0);
          flushing = true;
          try {
            for (let i = 0; i < items.length; i++) {
              const ev = items[i];
              port.dispatchEvent(
                new MessageEvent('message', {
                  data: ev.data,
                  origin: ev.origin,
                  lastEventId: ev.lastEventId,
                  source: ev.source,
                  ports: ev.ports ? Array.from(ev.ports) : [],
                }),
              );
            }
          } finally {
            flushing = false;
            maybeDetach();
          }
        };
        const markUserStarted = () => {
          if (userStarted) return;
          userStarted = true;
          const target = port as unknown as Record<string, unknown>;
          if (hookedStart) {
            try {
              delete target.start;
            } catch {
              // Ignore if non-configurable.
            }
          }
          if (hookedOnMessage) {
            try {
              delete target.onmessage;
            } catch {
              // Ignore if non-configurable.
            }
          }
          if (buffered.length > 0 && flushTimer === undefined) {
            flushTimer = hostSetTimeout(flushBuffered, 0);
          } else {
            maybeDetach();
          }
        };
        const onPortMsg = (ev: Event) => {
          if (flushing) return;
          const msg = ev as MessageEvent<unknown>;
          if (!handshakeDone) {
            const relay = msg.ports?.[0];
            if (isRelayInit(msg.data) && relay && msg.ports.length === 1) {
              ev.stopImmediatePropagation();
              finishHandshake();
              addRelayPort(relay);
              maybeDetach();
              return;
            }
            if (ev.isTrusted === false) return;
            finishHandshake();
          }
          if (userStarted && buffered.length === 0 && flushTimer === undefined) {
            maybeDetach();
            return;
          }
          ev.stopImmediatePropagation();
          buffered.push(msg);
          if (userStarted && flushTimer === undefined) {
            flushTimer = hostSetTimeout(flushBuffered, 0);
          }
        };

        port.addEventListener('message', onPortMsg, true);
        if (nativePortStart && !Object.hasOwn(port, 'start')) {
          try {
            Object.defineProperty(port, 'start', {
              configurable: true,
              writable: true,
              enumerable: false,
              value: function start(this: MessagePort) {
                markUserStarted();
                return nativePortStart.call(this);
              },
            });
            hookedStart = true;
          } catch {
            userStarted = true;
          }
        }
        if (
          nativePortOnMessageDesc?.set &&
          nativePortOnMessageDesc.get &&
          !Object.hasOwn(port, 'onmessage')
        ) {
          const getOnMessage = nativePortOnMessageDesc.get;
          const setOnMessage = nativePortOnMessageDesc.set;
          try {
            Object.defineProperty(port, 'onmessage', {
              configurable: true,
              enumerable: false,
              get(this: MessagePort) {
                return getOnMessage.call(this);
              },
              set(
                this: MessagePort,
                value: ((this: MessagePort, ev: MessageEvent) => unknown) | null,
              ) {
                setOnMessage.call(this, value);
                markUserStarted();
              },
            });
            hookedOnMessage = true;
          } catch {
            userStarted = true;
          }
        }
        // Start the port so the relay handshake arrives even when the worker
        // only writes to e.ports[0] without calling start() or setting onmessage;
        // any user messages arriving beforehand are held until the user starts it.
        try {
          if (nativePortStart) nativePortStart.call(port);
          else port.start?.();
        } catch {
          finishHandshake();
        }
      },
      true,
    );
  } else if (isWorkerScope) {
    const onRelayMsg = (event: Event) => {
      const msg = event as MessageEvent<unknown>;
      const relay = msg.ports?.[0];
      if (isRelayInit(msg.data) && relay && msg.ports.length === 1) {
        event.stopImmediatePropagation();
        hostRemoveEventListener?.('message', onRelayMsg, true);
        addRelayPort(relay);
        return;
      }
      if (event.isTrusted === false) return;
      hostRemoveEventListener?.('message', onRelayMsg, true);
    };
    hostAddEventListener('message', onRelayMsg, true);
  }

  // Parent-side relay endpoint: only forwards validated `socket` requests
  // reconstructed through this realm's own `route` and origin.
  const sharedRelayPorts = new Set<MessagePort>();
  const wireParentRelayPort = (port: MessagePort, trackForPagehide: boolean) => {
    if (trackForPagehide) sharedRelayPorts.add(port);
    port.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!record(data) || data.version !== VERSION) {
        event.ports?.[0]?.close();
        return;
      }
      if (data.type === 'ping' && typeof data.id === 'number') {
        try {
          postPort(port, { type: 'pong', version: VERSION, id: data.id });
        } catch {
          // Ignore on closed port.
        }
        return;
      }
      const socketPort = event.ports?.[0];
      if (!socketPort) return;
      const failPort = () => {
        try {
          postPort(socketPort, { version: VERSION, type: 'error' });
        } catch {
          // Ignore on closed port.
        }
        socketPort.close();
      };
      if (
        data.type !== 'socket' ||
        typeof data.wsUrl !== 'string' ||
        typeof data.key !== 'string' ||
        typeof data.protocols !== 'string' ||
        data.protocols.length > 1024
      ) {
        failPort();
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(data.wsUrl);
      } catch {
        failPort();
        return;
      }
      const expectedHost = currentOriginHost();
      if (
        !expectedHost ||
        parsed.host !== expectedHost ||
        (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
      ) {
        failPort();
        return;
      }
      const routed = route(parsed, scope);
      if (!routed || routed.path.length + parsed.search.length > 8192) {
        failPort();
        return;
      }
      dispatchSocket(parsed, routed, data.key, data.protocols, socketPort, failPort, () => false);
    };
  };

  // Wrap URL.createObjectURL/revokeObjectURL and Worker/SharedWorker when this
  // realm can spawn workers.
  const nativeWorker = globalThis.Worker;
  const nativeSharedWorker = globalThis.SharedWorker;
  const canSpawnWorkers =
    typeof nativeWorker === 'function' || typeof nativeSharedWorker === 'function';
  const origCreateObjectURL =
    canSpawnWorkers && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL
      : undefined;
  const origRevokeObjectURL =
    canSpawnWorkers && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
      ? URL.revokeObjectURL
      : undefined;
  const nativeCreateObjectURL = origCreateObjectURL?.bind(URL);
  const nativeRevokeObjectURL = origRevokeObjectURL?.bind(URL);

  if (canSpawnWorkers) {
    const localBlobs = new Map<string, Blob>();
    const localSharedWrappers = new Map<string, SharedWrapperEntry>();
    let registry: SharedRegistry | undefined;

    if (!isWorkerScope && nativeCreateObjectURL && nativeRevokeObjectURL) {
      const ownScope = scope ?? '';
      let ancestor: SharedRegistry | undefined;
      try {
        let w: Window | null = typeof window === 'object' ? window : null;
        for (let depth = 0; depth < 32 && w && w.parent && w.parent !== w; depth++) {
          w = w.parent;
          try {
            if (w.location.origin !== location.origin) continue;
            const candidate = Reflect.get(w, SHARED_REGISTRY_SYM) as SharedRegistry | undefined;
            if (candidate && candidate.scope === ownScope) ancestor = candidate;
          } catch {
            // Cross-origin ancestor frame.
          }
        }
      } catch {
        // Ignore if window hierarchy is inaccessible.
      }
      registry = {
        scope: ownScope,
        blobs: localBlobs,
        wrappers: ancestor ? ancestor.wrappers : localSharedWrappers,
        createObjectURL: ancestor ? ancestor.createObjectURL : nativeCreateObjectURL,
        revokeObjectURL: ancestor ? ancestor.revokeObjectURL : nativeRevokeObjectURL,
      };
      if (typeof window === 'object' && window !== null) {
        try {
          Object.defineProperty(window, SHARED_REGISTRY_SYM, {
            value: registry,
            configurable: true,
            enumerable: false,
            writable: false,
          });
        } catch {
          // Ignore if window is non-extensible.
        }
      }
    }

    const sharedWrappers = registry ? registry.wrappers : localSharedWrappers;
    const createSharedUrl = registry ? registry.createObjectURL : nativeCreateObjectURL;
    const revokeSharedUrl = registry ? registry.revokeObjectURL : nativeRevokeObjectURL;

    const lookupBlob = (blobKey: string): Blob | undefined => {
      const local = localBlobs.get(blobKey);
      if (local) return local;
      if (isWorkerScope || typeof window !== 'object' || window === null) return undefined;
      const ownScope = scope ?? '';
      try {
        let w: Window | null = window;
        for (let depth = 0; depth < 32 && w && w.parent && w.parent !== w; depth++) {
          w = w.parent;
          try {
            if (w.location.origin !== location.origin) continue;
            const candidate = Reflect.get(w, SHARED_REGISTRY_SYM) as SharedRegistry | undefined;
            if (candidate && candidate.scope === ownScope) {
              const found = candidate.blobs.get(blobKey);
              if (found) return found;
            }
          } catch {
            // Cross-origin ancestor frame.
          }
        }
      } catch {
        // Ignore.
      }
      return undefined;
    };

    const revokeSharedWrappersFor = (blobKey: string) => {
      for (const entry of sharedWrappers.values()) {
        if (entry.blobKey === blobKey && !entry.revoked) {
          entry.revoked = true;
          const targetUrl = entry.wrapperUrl;
          if (revokeSharedUrl) hostSetTimeout(() => revokeSharedUrl(targetUrl), 0);
        }
      }
      if (sharedWrappers.size > MAX_SHARED_WRAPPERS) {
        for (const [key, entry] of sharedWrappers) {
          if (sharedWrappers.size <= MAX_SHARED_WRAPPERS) break;
          if (entry.revoked) sharedWrappers.delete(key);
        }
      }
    };

    if (origCreateObjectURL && origRevokeObjectURL) {
      URL.createObjectURL = new Proxy(origCreateObjectURL, {
        apply(target, thisArg, args) {
          const created = Reflect.apply(target, thisArg, args) as string;
          if (typeof created === 'string' && isBlobLike(args[0])) {
            localBlobs.set(created, args[0]);
          }
          return created;
        },
      });
      URL.revokeObjectURL = new Proxy(origRevokeObjectURL, {
        apply(target, thisArg, args) {
          const raw = args.length > 0 && typeof args[0] !== 'symbol' ? String(args[0]) : undefined;
          const result = Reflect.apply(target, thisArg, args);
          if (raw !== undefined) {
            localBlobs.delete(raw);
            revokeSharedWrappersFor(raw);
          }
          return result;
        },
      });
    }

    const makeInlineShim = (): string | undefined => {
      if (selfSource) {
        const callArgs: string[] = [];
        if (scriptUrl || scope) {
          callArgs.push(JSON.stringify(scriptUrl ?? ''));
          if (scope) callArgs.push(JSON.stringify(scope));
        }
        return `;(${selfSource})(${callArgs.join(',')});`;
      }
      if (scriptUrl) return `importScripts(${JSON.stringify(scriptUrl)});`;
      return undefined;
    };

    let fallbackShimBlobUrl: string | undefined;
    const getModuleShimUrl = (): string | undefined => {
      if (scriptUrl) return scriptUrl;
      if (selfSource && nativeCreateObjectURL) {
        if (!fallbackShimBlobUrl) {
          const inline = makeInlineShim();
          if (inline) {
            fallbackShimBlobUrl = nativeCreateObjectURL(
              new Blob([inline], { type: 'text/javascript' }),
            );
          }
        }
        return fallbackShimBlobUrl;
      }
      return undefined;
    };

    const buildBlobWrapper = (
      resolved: URL,
      blobKey: string,
      isModule: boolean,
    ): Blob | undefined => {
      const userBlob = lookupBlob(blobKey);
      if (isModule) {
        const shimUrl = getModuleShimUrl();
        if (!shimUrl) return undefined;
        const syncLine =
          scriptUrl && !options.defaultScriptPath
            ? `globalThis.WebSocket?.[Symbol.for(${JSON.stringify(INSTALLED_KEY)})]?.(${JSON.stringify(scriptUrl)},${JSON.stringify(scope ?? '')});\n`
            : '';
        const header = `import ${JSON.stringify(shimUrl)};\n${syncLine}`;
        return userBlob
          ? new Blob([header, userBlob], { type: userBlob.type })
          : new Blob([`${header}import ${JSON.stringify(resolved.href)};\n`], {
              type: 'text/javascript',
            });
      }
      const inline = makeInlineShim();
      if (!inline) return undefined;
      return userBlob
        ? new Blob([inline, '\n', userBlob], { type: userBlob.type })
        : new Blob([`${inline}\nimportScripts(${JSON.stringify(resolved.href)});\n`], {
            type: 'text/javascript',
          });
    };

    const isPreviewHttpWorker = (parsed: URL): boolean => {
      if (options.isPreviewWorkerUrl) return options.isPreviewWorkerUrl(parsed, scope);
      return route(parsed, scope) !== undefined;
    };

    const parseWorkerTarget = (
      args: unknown[],
      shared: boolean,
    ): { parsed: URL; isModule: boolean } | undefined => {
      if (args.length < 1 || typeof args[0] === 'symbol') return undefined;
      if (!location.origin || location.origin === 'null') return undefined;
      const typeInfo = readWorkerType(args[1], shared);
      if (!typeInfo.ok) return undefined;
      const raw = String(args[0]);
      let parsed: URL;
      try {
        parsed = new URL(raw, currentBaseUrl());
      } catch {
        return undefined;
      }
      if (parsed.origin !== location.origin) return undefined;
      return { parsed, isModule: typeInfo.isModule };
    };

    if (typeof nativeWorker === 'function') {
      const nativeWorkerPostMessage = nativeWorker.prototype?.postMessage as
        | ((this: Worker, message: unknown, transfer?: Transferable[]) => void)
        | undefined;
      globalThis.Worker = new Proxy(nativeWorker, {
        construct(target, args, newTarget) {
          const info = parseWorkerTarget(args, false);
          if (!info) return Reflect.construct(target, args, newTarget);
          const { parsed, isModule } = info;
          let worker: Worker;
          let attachRelay = false;
          if (parsed.protocol === 'blob:' && nativeCreateObjectURL && nativeRevokeObjectURL) {
            const wrapperBlob = buildBlobWrapper(parsed, stripHash(parsed.href), isModule);
            if (!wrapperBlob) return Reflect.construct(target, args, newTarget);
            const wrapperUrl = nativeCreateObjectURL(wrapperBlob);
            try {
              worker = Reflect.construct(
                target,
                [wrapperUrl, ...args.slice(1)],
                newTarget,
              ) as Worker;
            } catch (err) {
              nativeRevokeObjectURL(wrapperUrl);
              throw err;
            }
            // Defer revocation by one task so the browser finishes pinning the
            // wrapper blob URL even for module workers.
            hostSetTimeout(() => nativeRevokeObjectURL(wrapperUrl), 0);
            attachRelay = true;
          } else if (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            isPreviewHttpWorker(parsed)
          ) {
            worker = Reflect.construct(target, args, newTarget) as Worker;
            attachRelay = true;
          } else {
            return Reflect.construct(target, args, newTarget);
          }
          if (attachRelay && typeof nativeWorkerPostMessage === 'function') {
            const channel = new MessageChannel();
            wireParentRelayPort(channel.port1, false);
            try {
              nativeWorkerPostMessage.call(worker, { [RELAY_TAG]: 'init', version: VERSION }, [
                channel.port2,
              ]);
            } catch {
              channel.port1.close();
              channel.port2.close();
            }
          }
          return worker;
        },
      });
    }

    if (typeof nativeSharedWorker === 'function') {
      const nativeSharedPortGet = nativeSharedWorker.prototype
        ? Object.getOwnPropertyDescriptor(nativeSharedWorker.prototype, 'port')?.get
        : undefined;
      globalThis.SharedWorker = new Proxy(nativeSharedWorker, {
        construct(target, args, newTarget) {
          const info = parseWorkerTarget(args, true);
          if (!info) return Reflect.construct(target, args, newTarget);
          const { parsed, isModule } = info;
          let shared: SharedWorker;
          let attachRelay = false;
          if (parsed.protocol === 'blob:' && createSharedUrl && revokeSharedUrl) {
            const key = `${isModule ? 'm' : 'c'}:${parsed.href}`;
            const blobKey = stripHash(parsed.href);
            const cached = sharedWrappers.get(key);
            let wrapperUrl = cached?.wrapperUrl;
            let createdFresh = false;
            if (!wrapperUrl) {
              const wrapperBlob = buildBlobWrapper(parsed, blobKey, isModule);
              if (!wrapperBlob) return Reflect.construct(target, args, newTarget);
              wrapperUrl = createSharedUrl(wrapperBlob);
              createdFresh = true;
            }
            try {
              shared = Reflect.construct(
                target,
                [wrapperUrl, ...args.slice(1)],
                newTarget,
              ) as SharedWorker;
            } catch (err) {
              if (createdFresh) revokeSharedUrl(wrapperUrl);
              throw err;
            }
            if (createdFresh) {
              sharedWrappers.set(key, { wrapperUrl, blobKey, revoked: false });
              if (sharedWrappers.size > MAX_SHARED_WRAPPERS) {
                for (const [oldKey, entry] of sharedWrappers) {
                  if (sharedWrappers.size <= MAX_SHARED_WRAPPERS) break;
                  if (entry.revoked) sharedWrappers.delete(oldKey);
                }
              }
            }
            attachRelay = true;
          } else if (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            isPreviewHttpWorker(parsed)
          ) {
            shared = Reflect.construct(target, args, newTarget) as SharedWorker;
            attachRelay = true;
          } else {
            return Reflect.construct(target, args, newTarget);
          }
          if (attachRelay) {
            const sharedPort = nativeSharedPortGet
              ? (nativeSharedPortGet.call(shared) as MessagePort | undefined)
              : shared.port;
            if (sharedPort) {
              const channel = new MessageChannel();
              wireParentRelayPort(channel.port1, true);
              try {
                postPort(sharedPort, { [RELAY_TAG]: 'init', version: VERSION }, [channel.port2]);
              } catch {
                sharedRelayPorts.delete(channel.port1);
                channel.port1.close();
                channel.port2.close();
              }
            }
          }
          return shared;
        },
      });
    }
  }

  const hasInstance = (inst: unknown) => inst instanceof PreviewWebSocket || inst instanceof native;
  globalThis.WebSocket = new Proxy(native, {
    get(target, prop, receiver) {
      if (prop === Symbol.hasInstance) return hasInstance;
      if (prop === INSTALLED_SYM) return updateConfig;
      return Reflect.get(target, prop, receiver);
    },
    construct(target, args) {
      if (args.length < 1 || typeof args[0] === 'symbol') return Reflect.construct(target, args);
      const raw = String(args[0]);
      let url: URL;
      try {
        url = new URL(raw, currentBaseUrl());
      } catch {
        return Reflect.construct(target, args);
      }
      if (url.protocol === 'http:') url.protocol = 'ws:';
      if (url.protocol === 'https:') url.protocol = 'wss:';
      const expectedHost = currentOriginHost();
      const routed =
        expectedHost !== '' &&
        url.host === expectedHost &&
        (url.protocol === 'ws:' || url.protocol === 'wss:')
          ? route(url, scope)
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
      return new PreviewWebSocket(url.href, strings, routed, dispatchSocket);
    },
  });
  hostAddEventListener('pagehide', () => {
    for (const socket of active) socket.dispose();
    for (const port of sharedRelayPorts) {
      try {
        postPort(port, { type: 'bye', version: VERSION });
      } catch {
        // Ignore on closed port.
      }
      port.onmessage = null;
      port.close();
    }
    sharedRelayPorts.clear();
  });
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') for (const socket of active) socket.wake();
    });
  }
}
