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
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

// Capture host timer primitives before preview page scripts run.
const hostSetInterval = globalThis.setInterval.bind(globalThis);
const hostClearInterval = globalThis.clearInterval.bind(globalThis);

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
 * acknowledged packet in flight per direction, 1 MiB write queue limit, and
 * 5s/15s heartbeat monitoring against the host relay.
 */
class PortChannel {
  destroyed = false;
  writableLength = 0;
  private sequence = 0;
  private received = 0;
  private ending = false;
  private writableFinished = false;
  private peerEnded = false;
  private lastPong = Date.now();
  private heartbeat: ReturnType<typeof setInterval>;
  private pending?: { id: number; length: number; done?: (failed: boolean) => void };
  private queue: QueuedWrite[] = [];

  constructor(
    private readonly port: MessagePort,
    private readonly handlers: PortChannelHandlers,
  ) {
    this.heartbeat = hostSetInterval(() => {
      if (Date.now() - this.lastPong > 15000) this.destroy(true);
      else port.postMessage({ version: VERSION, type: 'ping' });
    }, 5000);

    port.onmessage = (event: MessageEvent<unknown>) => {
      if (this.destroyed) return;
      const message = event.data;
      if (!record(message) || message.version !== VERSION) {
        this.destroy(true);
        return;
      }
      if (message.type === 'pong') {
        this.lastPong = Date.now();
        return;
      }
      if (message.type === 'bytes') {
        if (
          this.peerEnded ||
          !(message.bytes instanceof Uint8Array) ||
          message.bytes.length > SOCKET_LIMIT ||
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

  write(bytes: Uint8Array, done?: (failed: boolean) => void): boolean {
    if (this.destroyed || this.ending) {
      queueMicrotask(() => done?.(true));
      return false;
    }
    if (this.writableLength + bytes.length > SOCKET_LIMIT) {
      queueMicrotask(() => done?.(true));
      this.destroy(true);
      return false;
    }
    this.writableLength += bytes.length;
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
    hostClearInterval(this.heartbeat);
    this.port.onmessage = null;
    this.port.onmessageerror = null;
    const pending = this.pending;
    this.pending = undefined;
    const queued = this.queue;
    this.queue = [];
    this.writableLength = 0;
    this.port.postMessage({ version: VERSION, type: 'close' });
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
      this.pending = { id, length: next.bytes.length, done: next.done };
      this.port.postMessage({
        version: VERSION,
        type: 'bytes',
        id,
        bytes: new Uint8Array(next.bytes),
      });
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
  private closeReceived = false;
  private socket: PortChannel;
  // The closing handshake's deadline; armed once the server has read our close frame.
  private timer?: ReturnType<typeof setTimeout>;
  private queued = 0;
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
    return this.queued + this.socket.writableLength;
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
          if (this.input.length + bytes.length > SOCKET_LIMIT + 16384)
            throw new Error('Socket input limit');
          this.input = this.input.length === 0 ? bytes : concatBytes([this.input, bytes]);
          if (this.state === 0) {
            const end = indexOfCrlfCrlf(this.input);
            if (end < 0) {
              if (this.input.length > 16384) throw new Error('Handshake limit');
              return;
            }
            const lines = textDecoder.decode(this.input.subarray(0, end)).split('\r\n');
            const headers = new Map(
              lines.slice(1).map((line) => {
                const at = line.indexOf(':');
                return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
              }),
            );
            const expected = webSocketAcceptKey(key);
            const selected = headers.get('sec-websocket-protocol') ?? '';
            if (
              !/^HTTP\/1\.1 101(?: |$)/.test(lines[0]) ||
              headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
              !headers
                .get('connection')
                ?.toLowerCase()
                .split(/\s*,\s*/)
                .includes('upgrade') ||
              headers.get('sec-websocket-accept') !== expected ||
              headers.has('sec-websocket-extensions') ||
              (protocols.length ? !protocols.includes(selected) : selected !== '')
            )
              throw new Error('Invalid handshake');
            this.selected = selected;
            this.state = 1;
            this.input = end + 4 === this.input.length ? EMPTY_BYTES : this.input.subarray(end + 4);
            this.emitEvent(new Event('open'));
          }
          this.frames();
        } catch {
          this.fail();
        }
      },
      onError: () => this.fail(),
      onEnd: () => this.socket.end(),
      onClose: () => {
        if (this.state === 3) return;
        this.state = 3;
        clearTimeout(this.timer);
        active.delete(this);
        this.emitEvent(
          new CloseEvent('close', {
            code: this.closeCode,
            reason: this.closeReason,
            wasClean: this.closeReceived,
          }),
        );
      },
    });
    active.add(this);
    const controller = navigator.serviceWorker.controller;
    if (!controller) {
      channel.port2.close();
      queueMicrotask(() => this.fail());
      return;
    }
    controller.postMessage(
      {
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
  }
  private emitEvent(event: Event) {
    queueMicrotask(() => {
      this.dispatchEvent(event);
      if (event instanceof CloseEvent) this.onclose?.(event);
      else if (event instanceof MessageEvent) this.onmessage?.(event);
      else if (event.type === 'open') this.onopen?.(event);
      else if (event.type === 'error') this.onerror?.(event);
    });
  }
  private fail() {
    if (this.state === 3) return;
    if (this.state !== 2) this.emitEvent(new Event('error'));
    this.state = 2;
    this.socket.destroy(false);
  }
  private frame(opcode: number, payload: Uint8Array, done?: () => void) {
    const length = payload.length;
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
    this.socket.write(frame, (failed) => {
      if (failed) this.fail();
      else done?.();
    });
  }
  private frames() {
    while (this.input.length >= 2) {
      const first = this.input[0];
      const second = this.input[1];
      const opcode = first & 15;
      const final = (first & 128) !== 0;
      if ((first & 112) !== 0 || (second & 128) !== 0) throw new Error('Invalid server frame');
      let length = second & 127;
      let at = 2;
      if (length === 126) {
        if (this.input.length < 4) return;
        length = readUint16BE(this.input, 2);
        at = 4;
      } else if (length === 127) {
        if (this.input.length < 10) return;
        if (readUint32BE(this.input, 2) !== 0) throw new Error('Frame limit');
        length = readUint32BE(this.input, 6);
        at = 10;
      }
      if (length > SOCKET_LIMIT || (opcode >= 8 && (!final || length > 125)))
        throw new Error('Frame limit');
      if (this.input.length < at + length) return;
      const payload = this.input.slice(at, at + length);
      this.input =
        at + length === this.input.length ? EMPTY_BYTES : this.input.subarray(at + length);
      if (opcode === 8) {
        if (length === 1) throw new Error('Invalid close');
        const code = length ? readUint16BE(payload, 0) : 1005;
        if (length && !validClose(code)) throw new Error('Invalid close code');
        this.closeCode = code;
        this.closeReason = utf8FatalDecoder.decode(payload.subarray(2));
        this.closeReceived = true;
        if (this.state === 1) {
          this.state = 2;
          this.frame(8, payload, () => this.socket.end());
        } else this.socket.end();
        return;
      }
      if (opcode === 9) {
        this.frame(10, payload);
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
        const data =
          type === 1
            ? utf8FatalDecoder.decode(bytes)
            : this.binaryType === 'arraybuffer'
              ? bytes.buffer
              : new Blob([bytes]);
        // As in a browser WebSocket, a message received once close() has started
        // is dropped: only an open socket dispatches messages.
        if (this.state === 1)
          this.emitEvent(new MessageEvent('message', { data, origin: new URL(this.url).origin }));
      }
    }
  }
  send(value: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (this.state === 0) throw new DOMException('Socket is connecting', 'InvalidStateError');
    if (this.state !== 1) return;
    const data =
      typeof value === 'string'
        ? textEncoder.encode(value)
        : value instanceof Blob
          ? value
          : ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : new Uint8Array(value);
    const size = data instanceof Blob ? data.size : data.byteLength;
    if (
      size + 14 > SOCKET_LIMIT ||
      this.bufferedAmount + size + 14 > SOCKET_LIMIT ||
      this.queuedPackets >= 1024
    ) {
      this.fail();
      return;
    }
    const copy = data instanceof Blob ? data : new Uint8Array(data);
    this.queued += size + 14;
    this.queuedPackets++;
    this.sends = this.sends
      .then(async () => {
        const bytes = copy instanceof Blob ? new Uint8Array(await copy.arrayBuffer()) : copy;
        this.queued -= size + 14;
        this.queuedPackets--;
        if (!this.socket.destroyed && !this.closeReceived)
          this.frame(typeof value === 'string' ? 1 : 2, bytes);
      })
      .catch(() => this.fail());
  }
  close(code?: number, reason = '') {
    if (
      code !== undefined &&
      code !== 1000 &&
      !(code >= 3000 && code <= 4999 && Number.isInteger(code))
    )
      throw new DOMException('Invalid close code', 'InvalidAccessError');
    const bytes = textEncoder.encode(reason);
    if (bytes.length > 123) throw new DOMException('Close reason too long', 'SyntaxError');
    if (this.state >= 2) return;
    if (this.state === 0) {
      this.fail();
      return;
    }
    this.state = 2;
    let payload: Uint8Array;
    if (code === undefined) {
      payload = EMPTY_BYTES;
    } else {
      payload = new Uint8Array(2 + bytes.length);
      payload[0] = (code >> 8) & 255;
      payload[1] = code & 255;
      payload.set(bytes, 2);
    }
    // A busy server reads the close frame when its event loop turns, so the wait for
    // its answer starts only then; the deadline bounds a server that has read the
    // close frame and never answers, not one that is busy.
    this.sends = this.sends.then(() => {
      if (!this.socket.destroyed)
        this.frame(8, payload, () => {
          if (!this.socket.destroyed) this.timer = setTimeout(() => this.socket.destroy(), 5000);
        });
    });
  }
  dispose() {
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
  globalThis.WebSocket = new Proxy(native, {
    construct(target, args) {
      const url = new URL(String(args[0]), location.href);
      if (url.protocol === 'http:') url.protocol = 'ws:';
      if (url.protocol === 'https:') url.protocol = 'wss:';
      const routed =
        url.host === location.host && ['ws:', 'wss:'].includes(url.protocol)
          ? route(url)
          : undefined;
      if (!routed) return Reflect.construct(target, args);
      if (url.hash) throw new DOMException('WebSocket URL has a fragment', 'SyntaxError');
      const requested =
        args[1] === undefined ? [] : typeof args[1] === 'string' ? [args[1]] : args[1];
      if (
        !Array.isArray(requested) ||
        requested.some(
          (p: unknown) => typeof p !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(p),
        ) ||
        new Set(requested).size !== requested.length
      )
        throw new DOMException('Invalid subprotocol', 'SyntaxError');
      return new PreviewWebSocket(url.href, requested, routed);
    },
  });
  addEventListener('pagehide', () => {
    for (const socket of active) socket.dispose();
  });
}
